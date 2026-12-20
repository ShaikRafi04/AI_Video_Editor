import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AveError } from '@ave/schema';
import type { EnergyMap, ProbeResult } from '@ave/media';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MANIFEST_FILE,
  cachedEnergyMap,
  cachedProbe,
  canonicalJson,
  createProgressTracker,
  energyParamsHash,
  fingerprintSource,
  probeParamsHash,
  type PipelineProgressEvent,
} from '../src/index';

const FP = '5'.repeat(64);
const OTHER_FP = '6'.repeat(64);

const PROBE: ProbeResult = {
  container: 'mov,mp4,m4a,3gp,3g2,mj2',
  durationUs: 60_000_000,
  video: {
    width: 1280,
    height: 720,
    fps: { num: 30, den: 1 },
    rotationDeg: 0,
    isVfr: false,
    codec: 'h264',
    pixFmt: 'yuv420p',
  },
  audio: { sampleRate: 48_000, channels: 2, codec: 'aac' },
  warnings: [],
};

const ENERGY: EnergyMap = { sampleRate: 8000, windowMs: 10, values: [0, -600, -1200] };

const tempDirs: string[] = [];

const makeTempDir = async (): Promise<string> => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ave cached test-'));
  tempDirs.push(root);
  return root;
};

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

const errorOf = async (action: () => Promise<unknown>): Promise<AveError> => {
  try {
    await action();
  } catch (error) {
    if (error instanceof AveError) return error;
    throw error;
  }
  throw new Error('expected an AveError');
};

const assertMonotonic = (events: readonly PipelineProgressEvent[]): void => {
  const last = new Map<string, number>();
  for (const event of events) {
    expect(event.progress).toBeGreaterThanOrEqual(0);
    expect(event.progress).toBeLessThanOrEqual(1);
    expect(event.progress).toBeGreaterThanOrEqual(last.get(event.stage) ?? 0);
    last.set(event.stage, event.progress);
  }
};

describe('fingerprintSource', () => {
  it('wraps the injectable fingerprint with monotonic progress', async () => {
    const events: PipelineProgressEvent[] = [];
    let calls = 0;
    const value = await fingerprintSource('clip with spaces.mp4', {
      fingerprint: async () => {
        calls += 1;
        return FP;
      },
      onProgress: (event) => events.push(event),
    });
    expect(value).toBe(FP);
    expect(calls).toBe(1);
    expect(events.map((event) => event.status)).toEqual(['start', 'progress', 'done']);
    expect(events[0]?.progress).toBe(0);
    expect(events.at(-1)?.progress).toBe(1);
    assertMonotonic(events);
  });

  it('maps generic failures and AbortError failures without leaking secrets', async () => {
    const sentinel = 'C:\\Users\\private\\clip.mp4 sk-secret transcript words';
    const failure = await errorOf(() =>
      fingerprintSource('clip.mp4', {
        fingerprint: async () => {
          throw new Error(sentinel);
        },
      }),
    );
    expect(failure.code).toBe('E_INTERNAL');
    expect(failure.reason).toBe('fingerprint failed');
    expect(failure.message).not.toContain(sentinel);
    expect(failure.message).not.toContain('private');

    const controller = new AbortController();
    const aborted = await errorOf(() =>
      fingerprintSource('clip.mp4', {
        signal: controller.signal,
        fingerprint: async () => {
          controller.abort();
          return FP;
        },
      }),
    );
    expect(aborted.code).toBe('E_CANCELLED');
  });

  it('rejects an invalid fingerprint shape and invalid options with fixed errors', async () => {
    const bad = await errorOf(() =>
      fingerprintSource('clip.mp4', { fingerprint: async () => 'NOT-A-HASH' }),
    );
    expect(bad.code).toBe('E_INTERNAL');
    expect(bad.reason).toBe('invalid fingerprint');
    expect(bad.message).not.toContain('NOT-A-HASH');

    const secret = 'C:\\private\\sk-secret';
    const invalidOptions = await errorOf(() =>
      fingerprintSource('clip.mp4', {
        fingerprint: secret as unknown as () => Promise<string>,
      }),
    );
    expect(invalidOptions.code).toBe('E_INTERNAL');
    expect(invalidOptions.reason).toBe('invalid options');
    expect(invalidOptions.message).not.toContain(secret);
  });

  it('rejects a pre-aborted signal before invoking injected work', async () => {
    const controller = new AbortController();
    controller.abort();
    let called = false;
    const error = await errorOf(() =>
      fingerprintSource('clip.mp4', {
        signal: controller.signal,
        fingerprint: async () => {
          called = true;
          return FP;
        },
      }),
    );
    expect(error.code).toBe('E_CANCELLED');
    expect(called).toBe(false);
  });
});

describe('cachedProbe', () => {
  it('publishes a canonically validated probe artifact and serves a zero-work second hit', async () => {
    const outDir = await makeTempDir();
    const progress: PipelineProgressEvent[] = [];
    let fingerprintCalls = 0;
    let probeCalls = 0;
    const first = await cachedProbe('source clip.mp4', {
      outDir,
      fingerprint: async () => {
        fingerprintCalls += 1;
        return FP;
      },
      probe: async () => {
        probeCalls += 1;
        return PROBE;
      },
      onProgress: (event) => progress.push(event),
    });
    expect(first).toEqual(PROBE);
    expect(fingerprintCalls).toBe(1);
    expect(probeCalls).toBe(1);
    assertMonotonic(progress);
    expect(progress.some((event) => event.stage === 'fingerprint' && event.status === 'done')).toBe(
      true,
    );
    expect(progress.some((event) => event.stage === 'probe' && event.status === 'done')).toBe(true);

    const dir = path.join(outDir, `${FP}.probe.${probeParamsHash(FP)}`);
    const rawManifest = await readFile(path.join(dir, MANIFEST_FILE), 'utf8');
    const manifest = JSON.parse(rawManifest) as {
      assetFingerprint: string;
      dependencies: string[];
      files: { bytes: number; name: string }[];
      formatVersion: number;
      kind: string;
      paramsHash: string;
    };
    expect(manifest.assetFingerprint).toBe(FP);
    expect(manifest.kind).toBe('probe');
    expect(manifest.paramsHash).toBe(probeParamsHash(FP));
    expect(manifest.dependencies).toEqual([]);
    expect(manifest.files).toEqual([{ name: 'probe.json', bytes: expect.any(Number) }]);
    expect(rawManifest).toBe(canonicalJson(manifest));
    expect(manifest.files[0]?.bytes).toBe(
      Buffer.byteLength(await readFile(path.join(dir, 'probe.json'), 'utf8')),
    );
    expect(await readFile(path.join(dir, 'probe.json'), 'utf8')).toBe(canonicalJson(PROBE));
    expect(rawManifest).not.toContain(outDir);
    expect(rawManifest).not.toContain('source clip.mp4');

    const secondProgress: PipelineProgressEvent[] = [];
    let forbiddenCalls = 0;
    const second = await cachedProbe('source clip.mp4', {
      outDir,
      assetFingerprint: FP,
      fingerprint: async () => {
        forbiddenCalls += 1;
        throw new Error('fingerprint should not run');
      },
      probe: async () => {
        forbiddenCalls += 1;
        throw new Error('probe should not run');
      },
      onProgress: (event) => secondProgress.push(event),
    });
    expect(second).toEqual(PROBE);
    expect(forbiddenCalls).toBe(0);
    expect(secondProgress).toEqual([
      { stage: 'probe', status: 'start', progress: 0 },
      { stage: 'probe', status: 'reused', progress: 1 },
    ]);
    expect(await readdir(outDir)).toEqual([`${FP}.probe.${probeParamsHash(FP)}`]);
  });

  it('recomputes when the cached payload fails schema validation without changing file size', async () => {
    const outDir = await makeTempDir();
    await cachedProbe('clip.mp4', {
      outDir,
      assetFingerprint: FP,
      probe: async () => PROBE,
    });
    const dir = path.join(outDir, `${FP}.probe.${probeParamsHash(FP)}`);
    const payloadPath = path.join(dir, 'probe.json');
    const raw = await readFile(payloadPath, 'utf8');
    const corrupted = raw.replace('"rotationDeg":0', '"rotationDeg":1');
    expect(corrupted.length).toBe(raw.length);
    expect(corrupted).not.toBe(raw);
    await writeFile(payloadPath, corrupted, 'utf8');

    let calls = 0;
    const result = await cachedProbe('clip.mp4', {
      outDir,
      assetFingerprint: FP,
      probe: async () => {
        calls += 1;
        return PROBE;
      },
    });
    expect(calls).toBe(1);
    expect(result).toEqual(PROBE);
    expect(await readFile(payloadPath, 'utf8')).toBe(raw);
  });

  it('honors pre-abort and mid-probe abort with no published artifact or temp residue', async () => {
    const outDir = await makeTempDir();
    const pre = new AbortController();
    pre.abort();
    let calls = 0;
    const preError = await errorOf(() =>
      cachedProbe('clip.mp4', {
        outDir,
        assetFingerprint: FP,
        signal: pre.signal,
        probe: async () => {
          calls += 1;
          return PROBE;
        },
      }),
    );
    expect(preError.code).toBe('E_CANCELLED');
    expect(calls).toBe(0);
    expect(await readdir(outDir)).toEqual([]);

    const mid = new AbortController();
    const midError = await errorOf(() =>
      cachedProbe('clip.mp4', {
        outDir,
        assetFingerprint: FP,
        signal: mid.signal,
        probe: async () => {
          mid.abort();
          return PROBE;
        },
      }),
    );
    expect(midError.code).toBe('E_CANCELLED');
    expect(await readdir(outDir)).toEqual([]);
  });

  it('maps injected probe errors safely and rejects invalid probe results', async () => {
    const outDir = await makeTempDir();
    const sentinel = 'C:\\private\\clip.mp4 sk-secret Bearer abc transcript';
    const failure = await errorOf(() =>
      cachedProbe('clip.mp4', {
        outDir,
        assetFingerprint: FP,
        probe: async () => {
          throw new Error(sentinel);
        },
      }),
    );
    expect(failure.code).toBe('E_INTERNAL');
    expect(failure.reason).toBe('probe failed');
    expect(failure.message).not.toContain(sentinel);
    expect(failure.message).not.toContain('sk-secret');
    expect(await readdir(outDir)).toEqual([]);

    let calls = 0;
    const invalid = await errorOf(() =>
      cachedProbe('clip.mp4', {
        outDir,
        assetFingerprint: FP,
        probe: async () => {
          calls += 1;
          return { ...PROBE, durationUs: -1 } as unknown as ProbeResult;
        },
      }),
    );
    expect(invalid.code).toBe('E_INTERNAL');
    expect(invalid.reason).toBe('invalid probe result');
    expect(calls).toBe(1);
    expect(await readdir(outDir)).toEqual([]);
  });

  it('validates options without echoing paths or secrets', async () => {
    const sentinel = 'C:\\private\\sk-secret';
    const failures = await Promise.all(
      [
        () => cachedProbe('clip.mp4', null as never),
        () => cachedProbe('clip.mp4', { outDir: '' }),
        () => cachedProbe('clip.mp4', { outDir: sentinel, assetFingerprint: sentinel }),
        () => cachedProbe('', { outDir: sentinel }),
        () => cachedProbe('clip.mp4', { outDir: sentinel, probe: sentinel as never }),
      ].map((action) => errorOf(action)),
    );
    for (const failure of failures) {
      expect(failure.code).toBe('E_INTERNAL');
      expect(failure.reason).toBe('invalid options');
      expect(failure.message).not.toContain(sentinel);
      expect(failure.message).not.toContain('sk-secret');
    }
  });
});

describe('cachedEnergyMap', () => {
  it('uses a shared progress tracker, validates energy payloads and avoids a second media call', async () => {
    const outDir = await makeTempDir();
    const events: PipelineProgressEvent[] = [];
    const tracker = createProgressTracker((event) => events.push(event));
    let fingerprintCalls = 0;
    let energyCalls = 0;
    let receivedProbe: ProbeResult | undefined;
    const controller = new AbortController();
    const first = await cachedEnergyMap('audio source.mp4', {
      outDir,
      probe: PROBE,
      signal: controller.signal,
      progress: tracker,
      fingerprint: async () => {
        fingerprintCalls += 1;
        return FP;
      },
      computeEnergyMap: async (_source, options) => {
        energyCalls += 1;
        receivedProbe = options?.probe;
        expect(options?.signal).toBe(controller.signal);
        return ENERGY;
      },
    });
    expect(first).toEqual(ENERGY);
    expect(receivedProbe).toBe(PROBE);
    expect(fingerprintCalls).toBe(1);
    expect(energyCalls).toBe(1);
    assertMonotonic(events);
    expect(events.some((event) => event.stage === 'energy' && event.status === 'done')).toBe(true);

    const dir = path.join(outDir, `${FP}.energy.${energyParamsHash(FP)}`);
    expect(await readFile(path.join(dir, 'energy.json'), 'utf8')).toBe(canonicalJson(ENERGY));
    const rawManifest = await readFile(path.join(dir, MANIFEST_FILE), 'utf8');
    expect(rawManifest).toBe(canonicalJson(JSON.parse(rawManifest)));
    expect(JSON.parse(rawManifest).paramsHash).toBe(energyParamsHash(FP));

    const hitEvents: PipelineProgressEvent[] = [];
    let forbidden = 0;
    const second = await cachedEnergyMap('audio source.mp4', {
      outDir,
      assetFingerprint: FP,
      probe: PROBE,
      onProgress: (event) => hitEvents.push(event),
      fingerprint: async () => {
        forbidden += 1;
        throw new Error('fingerprint should not run');
      },
      computeEnergyMap: async () => {
        forbidden += 1;
        throw new Error('energy should not run');
      },
    });
    expect(second).toEqual(ENERGY);
    expect(forbidden).toBe(0);
    expect(hitEvents).toEqual([
      { stage: 'energy', status: 'start', progress: 0 },
      { stage: 'energy', status: 'reused', progress: 1 },
    ]);
  });

  it('regenerates invalid cached energy JSON of the exact same byte size', async () => {
    const outDir = await makeTempDir();
    await cachedEnergyMap('clip.mp4', {
      outDir,
      assetFingerprint: FP,
      computeEnergyMap: async () => ENERGY,
    });
    const dir = path.join(outDir, `${FP}.energy.${energyParamsHash(FP)}`);
    const payloadPath = path.join(dir, 'energy.json');
    const raw = await readFile(payloadPath, 'utf8');
    const corrupted = raw.replace('"sampleRate":8000', '"sampleRate":8001');
    expect(corrupted.length).toBe(raw.length);
    await writeFile(payloadPath, corrupted, 'utf8');

    let calls = 0;
    const result = await cachedEnergyMap('clip.mp4', {
      outDir,
      assetFingerprint: FP,
      computeEnergyMap: async () => {
        calls += 1;
        return ENERGY;
      },
    });
    expect(calls).toBe(1);
    expect(result).toEqual(ENERGY);
    expect(await readFile(payloadPath, 'utf8')).toBe(raw);
  });

  it('rejects invalid computed energy maps and accidental extra keys', async () => {
    const outDir = await makeTempDir();
    const cases = [
      { ...ENERGY, sampleRate: 8001 },
      { ...ENERGY, windowMs: 20 },
      { ...ENERGY, values: [0, -1201] },
      { ...ENERGY, values: [0, 1.5] },
      { ...ENERGY, values: [0, Number.NaN] },
      { ...ENERGY, extra: 'secret' },
    ];
    for (const bad of cases) {
      const error = await errorOf(() =>
        cachedEnergyMap('clip.mp4', {
          outDir,
          assetFingerprint: FP,
          computeEnergyMap: async () => bad as unknown as EnergyMap,
        }),
      );
      expect(error.code).toBe('E_INTERNAL');
      expect(error.reason).toBe('invalid energy map');
      expect(error.message).not.toContain('secret');
    }
    expect(await readdir(outDir)).toEqual([]);
  });

  it('honors pre-abort and mid-compute abort without publishing artifacts', async () => {
    const outDir = await makeTempDir();
    const pre = new AbortController();
    pre.abort();
    let calls = 0;
    const preError = await errorOf(() =>
      cachedEnergyMap('clip.mp4', {
        outDir,
        assetFingerprint: FP,
        signal: pre.signal,
        computeEnergyMap: async () => {
          calls += 1;
          return ENERGY;
        },
      }),
    );
    expect(preError.code).toBe('E_CANCELLED');
    expect(calls).toBe(0);

    const mid = new AbortController();
    const midError = await errorOf(() =>
      cachedEnergyMap('clip.mp4', {
        outDir,
        assetFingerprint: FP,
        signal: mid.signal,
        computeEnergyMap: async () => {
          mid.abort();
          return ENERGY;
        },
      }),
    );
    expect(midError.code).toBe('E_CANCELLED');
    expect(await readdir(outDir)).toEqual([]);
  });

  it('maps ENOSPC and generic failures without leaking paths or secrets', async () => {
    const outDir = await makeTempDir();
    const full = new Error('C:\\private\\sk-secret') as NodeJS.ErrnoException;
    full.code = 'ENOSPC';
    const disk = await errorOf(() =>
      cachedEnergyMap('clip.mp4', {
        outDir,
        assetFingerprint: FP,
        computeEnergyMap: async () => {
          throw full;
        },
      }),
    );
    expect(disk.code).toBe('E_DISK_SPACE');
    expect(disk.message).not.toContain('sk-secret');

    const generic = await errorOf(() =>
      cachedEnergyMap('clip.mp4', {
        outDir,
        assetFingerprint: FP,
        computeEnergyMap: async () => {
          throw new Error('C:\\private\\sk-secret');
        },
      }),
    );
    expect(generic.code).toBe('E_INTERNAL');
    expect(generic.reason).toBe('energy analysis failed');
    expect(generic.message).not.toContain('sk-secret');
  });

  it('accepts a different asset fingerprint with the same source path as a separate cache key', async () => {
    const outDir = await makeTempDir();
    let calls = 0;
    await cachedEnergyMap('clip.mp4', {
      outDir,
      assetFingerprint: FP,
      computeEnergyMap: async () => {
        calls += 1;
        return ENERGY;
      },
    });
    const other = await cachedEnergyMap('clip.mp4', {
      outDir,
      assetFingerprint: OTHER_FP,
      computeEnergyMap: async () => {
        calls += 1;
        return { sampleRate: 8000, windowMs: 10, values: [-1200] };
      },
    });
    expect(calls).toBe(2);
    expect(other.values).toEqual([-1200]);
    expect((await readdir(outDir)).filter((name) => name.startsWith('.tmp-'))).toEqual([]);
  });
});
