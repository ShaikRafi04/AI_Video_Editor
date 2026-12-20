import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AveError, isId } from '@ave/schema';
import type {
  AudioAnalysisOptions,
  EnergyMap,
  MakeProxyOptions,
  MakeThumbnailsOptions,
  NormalizeCfrOptions,
  NormalizeCfrResult,
  ProbeOptions,
  ProbeResult,
  Thumbnail,
  Waveform,
} from '@ave/media';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MANIFEST_FILE,
  canonicalJson,
  deriveAssetId,
  energyParamsHash,
  normalizeParamsHash,
  prepareAsset,
  probeParamsHash,
  proxyParamsHash,
  thumbnailsParamsHash,
  waveformParamsHash,
  type PipelineProgressEvent,
  type PrepareAssetOptions,
} from '../src/index';

const FP = 'a'.repeat(64);
const SENTINEL = 'C:\\private\\clip नमस्ते.mp4 sk-secret raw stderr';
const SOURCE = 'source clip नमस्ते.mp4';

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
const PROBE_VFR: ProbeResult = {
  ...PROBE,
  video: PROBE.video === null ? null : { ...PROBE.video, isVfr: true },
};
const PROBE_VFR_ROTATED: ProbeResult = {
  ...PROBE,
  video: {
    width: 1920,
    height: 1080,
    fps: { num: 1000, den: 1 },
    rotationDeg: 90,
    isVfr: true,
    codec: 'hevc',
    pixFmt: 'yuv420p10le',
  },
};
const PROBE_VIDEO_ONLY: ProbeResult = { ...PROBE, audio: null };
const PROBE_AUDIO_ONLY: ProbeResult = { ...PROBE, video: null };
const PROBE_NO_STREAMS: ProbeResult = { ...PROBE, video: null, audio: null };
const ENERGY: EnergyMap = { sampleRate: 8000, windowMs: 10, values: [0, -600, -1200] };
const WAVEFORM: Waveform = {
  sampleRate: 8000,
  levels: [
    { windowMs: 10, min: [0, -0.5], max: [0.5, 0] },
    { windowMs: 100, min: [0], max: [0.5] },
  ],
};

const tempDirs: string[] = [];

const makeTempDir = async (): Promise<string> => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ave prepare test-नमस्ते '));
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

const makeStubs = (probeResult: ProbeResult = PROBE) => {
  const calls: string[] = [];
  const seen: {
    normalize?: {
      sourcePath: string;
      outPath: string;
      options: NormalizeCfrOptions | undefined;
    };
    proxy?: { sourcePath: string; outPath: string; options: MakeProxyOptions | undefined };
    thumbnails?: {
      sourcePath: string;
      outDir: string;
      options: MakeThumbnailsOptions | undefined;
    };
    waveform?: { sourcePath: string; outPath: string; options: AudioAnalysisOptions | undefined };
    energy?: { sourcePath: string; options: AudioAnalysisOptions | undefined };
    probeOptions?: ProbeOptions | undefined;
  } = {};

  return {
    calls,
    seen,
    fingerprint: async (): Promise<string> => {
      calls.push('fingerprint');
      return FP;
    },
    probe: async (_filePath: string, options?: ProbeOptions): Promise<ProbeResult> => {
      calls.push('probe');
      seen.probeOptions = options;
      return probeResult;
    },
    normalizeCfr: async (
      sourcePath: string,
      outPath: string,
      options?: NormalizeCfrOptions,
    ): Promise<NormalizeCfrResult> => {
      calls.push('normalize');
      seen.normalize = { sourcePath, outPath, options };
      options?.onProgress?.(0.5);
      await writeFile(outPath, 'normalized-video-bytes', 'utf8');
      return {
        path: outPath,
        fps: { num: 30, den: 1 },
        warning: 'Normalized to constant frame rate',
      };
    },
    makeProxy: async (
      sourcePath: string,
      outPath: string,
      options?: MakeProxyOptions,
    ): Promise<ProbeResult> => {
      calls.push('proxy');
      seen.proxy = { sourcePath, outPath, options };
      options?.onProgress?.(0.5);
      await writeFile(outPath, 'proxy-video-bytes', 'utf8');
      return probeResult;
    },
    makeThumbnails: async (
      sourcePath: string,
      outDir: string,
      options?: MakeThumbnailsOptions,
    ): Promise<Thumbnail[]> => {
      calls.push('thumbnails');
      seen.thumbnails = { sourcePath, outDir, options };
      options?.onProgress?.(0.5);
      const thumbnails: Thumbnail[] = [];
      for (let index = 1; index <= 2; index += 1) {
        const name = `t_${String(index).padStart(5, '0')}.jpg`;
        const filePath = path.join(outDir, name);
        await writeFile(filePath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
        thumbnails.push({ path: filePath, timeUs: (index - 1) * 10_000_000 });
      }
      return thumbnails;
    },
    makeWaveform: async (
      sourcePath: string,
      outPath: string,
      options?: AudioAnalysisOptions,
    ): Promise<Waveform> => {
      calls.push('waveform');
      seen.waveform = { sourcePath, outPath, options };
      await writeFile(outPath, JSON.stringify(WAVEFORM), 'utf8');
      return WAVEFORM;
    },
    computeEnergyMap: async (
      sourcePath: string,
      options?: AudioAnalysisOptions,
    ): Promise<EnergyMap> => {
      calls.push('energy');
      seen.energy = { sourcePath, options };
      return ENERGY;
    },
  };
};

type Stubs = ReturnType<typeof makeStubs>;

const optionsFor = (
  outDir: string,
  stubs: Stubs,
  extra: Partial<PrepareAssetOptions> = {},
): PrepareAssetOptions => ({
  outDir,
  fingerprint: stubs.fingerprint,
  probe: stubs.probe,
  normalizeCfr: stubs.normalizeCfr,
  makeProxy: stubs.makeProxy,
  makeThumbnails: stubs.makeThumbnails,
  makeWaveform: stubs.makeWaveform,
  computeEnergyMap: stubs.computeEnergyMap,
  ...extra,
});

const forbidden = async (): Promise<never> => {
  throw new Error(SENTINEL);
};

const snapshotDir = async (
  outDir: string,
): Promise<Record<string, { mtimeMs: number; size: number; bytes: string }>> => {
  const snapshot: Record<string, { mtimeMs: number; size: number; bytes: string }> = {};
  for (const entry of await readdir(outDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(outDir, entry.name);
    for (const name of (await readdir(dir)).sort()) {
      const filePath = path.join(dir, name);
      const info = await stat(filePath);
      snapshot[`${entry.name}/${name}`] = {
        mtimeMs: info.mtimeMs,
        size: info.size,
        bytes: (await readFile(filePath)).toString('base64'),
      };
    }
  }
  return snapshot;
};

const readManifest = async (dir: string) => {
  return JSON.parse(await readFile(path.join(dir, MANIFEST_FILE), 'utf8')) as {
    dependencies: string[];
    files: { bytes: number; name: string }[];
    paramsHash: string;
  };
};

describe('prepareAsset main flow', () => {
  it('prepares and caches every CFR video+audio stage in deterministic order', async () => {
    const outDir = await makeTempDir();
    const stubs = makeStubs();
    const progress: PipelineProgressEvent[] = [];
    const result = await prepareAsset(
      SOURCE,
      optionsFor(outDir, stubs, {
        onProgress: (event) => progress.push(event),
      }),
    );

    const probeHash = probeParamsHash(FP);
    expect(result.assetId).toBe(deriveAssetId(FP));
    expect(isId('ast', result.assetId)).toBe(true);
    expect(result.fingerprint).toBe(FP);
    expect(result.probe).toEqual(PROBE);
    expect(result.normalize).toBeNull();
    expect(stubs.calls).toEqual([
      'fingerprint',
      'probe',
      'proxy',
      'thumbnails',
      'waveform',
      'energy',
    ]);

    expect(result.probeArtifact).toMatchObject({
      paramsHash: probeHash,
      dir: path.join(outDir, `${FP}.probe.${probeHash}`),
      reused: false,
    });
    expect(result.probeArtifact?.files).toEqual([
      path.join(outDir, `${FP}.probe.${probeHash}`, 'probe.json'),
    ]);

    const expectedHandle = (
      kind: 'proxy' | 'thumbnails' | 'waveform' | 'energy',
      paramsHash: string,
    ) => ({
      paramsHash,
      dir: path.join(outDir, `${FP}.${kind}.${paramsHash}`),
      reused: false,
    });
    expect(result.proxy).toMatchObject(expectedHandle('proxy', proxyParamsHash(FP)));
    expect(result.thumbnails).toMatchObject(
      expectedHandle('thumbnails', thumbnailsParamsHash(FP, 10)),
    );
    expect(result.waveform).toMatchObject(expectedHandle('waveform', waveformParamsHash(FP)));
    expect(result.energy).toMatchObject(expectedHandle('energy', energyParamsHash(FP)));

    expect(stubs.seen.proxy?.sourcePath).toBe(SOURCE);
    expect(stubs.seen.thumbnails?.sourcePath).toBe(SOURCE);
    expect(stubs.seen.thumbnails?.options?.intervalSec).toBe(10);
    expect(stubs.seen.waveform?.sourcePath).toBe(SOURCE);
    expect(stubs.seen.energy?.sourcePath).toBe(SOURCE);
    expect(stubs.seen.waveform?.options?.probe).toEqual(PROBE);
    expect(stubs.seen.energy?.options?.probe).toEqual(PROBE);
    expect(result.proxy?.filePath).toBe(
      path.join(outDir, `${FP}.proxy.${proxyParamsHash(FP)}`, 'proxy.mp4'),
    );
    expect(result.proxy?.filePath && (await readFile(result.proxy.filePath, 'utf8'))).toBe(
      'proxy-video-bytes',
    );
    expect(result.thumbnails?.files).toEqual([
      path.join(outDir, `${FP}.thumbnails.${thumbnailsParamsHash(FP, 10)}`, 't_00001.jpg'),
      path.join(outDir, `${FP}.thumbnails.${thumbnailsParamsHash(FP, 10)}`, 't_00002.jpg'),
    ]);
    expect(result.waveform?.filePath && (await readFile(result.waveform.filePath, 'utf8'))).toBe(
      canonicalJson(WAVEFORM),
    );
    expect(result.energy?.filePath && (await readFile(result.energy.filePath, 'utf8'))).toBe(
      canonicalJson(ENERGY),
    );

    expect((await readManifest(result.proxy!.dir)).dependencies).toEqual([probeHash]);
    expect((await readManifest(result.thumbnails!.dir)).dependencies).toEqual([probeHash]);
    expect((await readManifest(result.waveform!.dir)).dependencies).toEqual([probeHash]);
    expect((await readManifest(result.waveform!.dir)).files).toEqual([
      { name: 'waveform.json', bytes: Buffer.byteLength(canonicalJson(WAVEFORM)) },
    ]);
    expect(await readdir(outDir)).not.toContainEqual(expect.stringMatching(/^\.tmp-/));
    assertMonotonic(progress);
    for (const stage of ['fingerprint', 'probe', 'proxy', 'thumbnails', 'waveform', 'energy']) {
      expect(progress.some((event) => event.stage === stage && event.status === 'start')).toBe(
        true,
      );
      expect(progress.some((event) => event.stage === stage && event.status === 'done')).toBe(true);
    }
  }, 20_000);

  it('normalizes VFR video, keeps original audio paths and records exact dependencies', async () => {
    const outDir = await makeTempDir();
    const stubs = makeStubs(PROBE_VFR);
    const controller = new AbortController();
    const progress: PipelineProgressEvent[] = [];
    const result = await prepareAsset(
      SOURCE,
      optionsFor(outDir, stubs, {
        signal: controller.signal,
        onProgress: (event) => progress.push(event),
      }),
    );

    const probeHash = probeParamsHash(FP);
    const normalizeHash = normalizeParamsHash(FP);
    expect(result.normalize).toMatchObject({
      paramsHash: normalizeHash,
      dir: path.join(outDir, `${FP}.normalize.${normalizeHash}`),
      reused: false,
    });
    const normalizedPath = path.join(outDir, `${FP}.normalize.${normalizeHash}`, 'normalized.mp4');
    expect(result.normalize?.filePath).toBe(normalizedPath);
    expect(await readFile(normalizedPath, 'utf8')).toBe('normalized-video-bytes');

    expect(stubs.seen.normalize?.sourcePath).toBe(SOURCE);
    expect(stubs.seen.proxy?.sourcePath).toBe(normalizedPath);
    expect(stubs.seen.thumbnails?.sourcePath).toBe(normalizedPath);
    expect(stubs.seen.waveform?.sourcePath).toBe(SOURCE);
    expect(stubs.seen.energy?.sourcePath).toBe(SOURCE);
    expect(stubs.seen.probeOptions?.signal).toBe(controller.signal);
    expect(stubs.seen.normalize?.options?.signal).toBe(controller.signal);
    expect(stubs.seen.proxy?.options?.signal).toBe(controller.signal);
    expect(stubs.seen.thumbnails?.options?.signal).toBe(controller.signal);
    expect(stubs.seen.waveform?.options?.signal).toBe(controller.signal);
    expect(stubs.seen.energy?.options?.signal).toBe(controller.signal);
    expect(stubs.calls).toEqual([
      'fingerprint',
      'probe',
      'normalize',
      'proxy',
      'thumbnails',
      'waveform',
      'energy',
    ]);
    assertMonotonic(progress);
    expect(
      progress.filter((event) => event.stage === 'normalize').map((event) => event.status),
    ).toEqual(['start', 'progress', 'done']);

    expect(result.proxy?.paramsHash).toBe(proxyParamsHash(FP, normalizeHash));
    expect(result.thumbnails?.paramsHash).toBe(thumbnailsParamsHash(FP, 10, normalizeHash));
    expect(result.waveform?.paramsHash).toBe(waveformParamsHash(FP));
    expect(result.energy?.paramsHash).toBe(energyParamsHash(FP));

    expect((await readManifest(result.normalize!.dir)).dependencies).toEqual([probeHash]);
    expect((await readManifest(result.proxy!.dir)).dependencies).toEqual(
      [probeHash, normalizeHash].sort(),
    );
    expect((await readManifest(result.thumbnails!.dir)).dependencies).toEqual(
      [probeHash, normalizeHash].sort(),
    );
    expect((await readManifest(result.waveform!.dir)).dependencies).toEqual([probeHash]);
    expect((await readManifest(result.energy!.dir)).dependencies).not.toContain(normalizeHash);
  }, 20_000);

  it('derives a CFR video probe for VFR proxy and thumbnail stages', async () => {
    const outDir = await makeTempDir();
    const stubs = makeStubs(PROBE_VFR_ROTATED);
    const result = await prepareAsset(SOURCE, optionsFor(outDir, stubs));

    const normalizeHash = normalizeParamsHash(FP);
    const normalizedPath = path.join(outDir, `${FP}.normalize.${normalizeHash}`, 'normalized.mp4');
    const expectedVideoProbe: ProbeResult = {
      ...PROBE_VFR_ROTATED,
      video: {
        width: 1080,
        height: 1920,
        fps: { num: 60, den: 1 },
        rotationDeg: 0,
        isVfr: false,
        codec: 'h264',
        pixFmt: 'yuv420p',
      },
    };

    expect(stubs.seen.normalize?.sourcePath).toBe(SOURCE);
    expect(stubs.seen.normalize?.options?.probe).toEqual(PROBE_VFR_ROTATED);
    expect(stubs.seen.proxy?.sourcePath).toBe(normalizedPath);
    expect(stubs.seen.proxy?.options?.probe).toEqual(expectedVideoProbe);
    expect(stubs.seen.thumbnails?.sourcePath).toBe(normalizedPath);
    expect(stubs.seen.thumbnails?.options?.probe).toEqual(expectedVideoProbe);
    expect(stubs.seen.waveform?.sourcePath).toBe(SOURCE);
    expect(stubs.seen.waveform?.options?.probe).toEqual(PROBE_VFR_ROTATED);
    expect(stubs.seen.energy?.sourcePath).toBe(SOURCE);
    expect(stubs.seen.energy?.options?.probe).toEqual(PROBE_VFR_ROTATED);
    expect(result.probe).toEqual(PROBE_VFR_ROTATED);
  }, 20_000);

  it('honors custom thumbnail interval in hash, options and cache directory', async () => {
    const outDir = await makeTempDir();
    const stubs = makeStubs();
    const result = await prepareAsset(
      SOURCE,
      optionsFor(outDir, stubs, { thumbnailIntervalSec: 5 }),
    );
    expect(stubs.seen.thumbnails?.options?.intervalSec).toBe(5);
    expect(result.thumbnails?.paramsHash).toBe(thumbnailsParamsHash(FP, 5));
    expect(result.thumbnails?.paramsHash).not.toBe(thumbnailsParamsHash(FP, 10));
  }, 20_000);

  it('follows video-only, audio-only and no-stream policies', async () => {
    const videoOut = await makeTempDir();
    const videoStubs = makeStubs(PROBE_VIDEO_ONLY);
    const videoResult = await prepareAsset(SOURCE, optionsFor(videoOut, videoStubs));
    expect(videoResult.waveform).toBeNull();
    expect(videoResult.energy).toBeNull();
    expect(videoResult.proxy).not.toBeNull();
    expect(videoResult.thumbnails).not.toBeNull();
    expect(videoStubs.calls).toEqual(['fingerprint', 'probe', 'proxy', 'thumbnails']);
    expect((await readdir(videoOut)).some((name) => name.includes('.waveform.'))).toBe(false);
    expect((await readdir(videoOut)).some((name) => name.includes('.energy.'))).toBe(false);

    const audioOut = await makeTempDir();
    const audioStubs = makeStubs(PROBE_AUDIO_ONLY);
    const audioResult = await prepareAsset(SOURCE, optionsFor(audioOut, audioStubs));
    expect(audioResult.normalize).toBeNull();
    expect(audioResult.proxy).toBeNull();
    expect(audioResult.thumbnails).toBeNull();
    expect(audioResult.waveform).not.toBeNull();
    expect(audioResult.energy).not.toBeNull();
    expect(audioStubs.calls).toEqual(['fingerprint', 'probe', 'waveform', 'energy']);
    expect(audioStubs.seen.waveform?.sourcePath).toBe(SOURCE);
    expect(audioStubs.seen.energy?.sourcePath).toBe(SOURCE);

    const noneOut = await makeTempDir();
    const noneStubs = makeStubs(PROBE_NO_STREAMS);
    const noneError = await errorOf(() => prepareAsset(SOURCE, optionsFor(noneOut, noneStubs)));
    expect(noneError.code).toBe('E_MEDIA_UNSUPPORTED');
    expect(noneError.reason).toBe('no media streams');
    expect(noneError.message).not.toContain(SENTINEL);
    expect(noneStubs.calls).toEqual(['fingerprint', 'probe']);
    expect(await readdir(noneOut)).not.toContainEqual(expect.stringMatching(/^\.tmp-/));
  }, 20_000);
});

describe('prepareAsset cache reuse and regeneration', () => {
  it('does zero work and preserves bytes/mtimes on a fully cached rerun', async () => {
    const outDir = await makeTempDir();
    const firstStubs = makeStubs(PROBE_VFR);
    const first = await prepareAsset(SOURCE, optionsFor(outDir, firstStubs));
    const before = await snapshotDir(outDir);
    expect(first.normalize?.reused).toBe(false);

    const progress: PipelineProgressEvent[] = [];
    const second = await prepareAsset(SOURCE, {
      outDir,
      assetFingerprint: FP,
      fingerprint: forbidden,
      probe: forbidden,
      normalizeCfr: forbidden,
      makeProxy: forbidden,
      makeThumbnails: forbidden,
      makeWaveform: forbidden,
      computeEnergyMap: forbidden,
      onProgress: (event) => progress.push(event),
    });
    expect(second.assetId).toBe(first.assetId);
    expect(second.probeArtifact?.reused).toBe(true);
    expect(second.normalize?.reused).toBe(true);
    expect(second.proxy?.reused).toBe(true);
    expect(second.thumbnails?.reused).toBe(true);
    expect(second.waveform?.reused).toBe(true);
    expect(second.energy?.reused).toBe(true);
    expect(await snapshotDir(outDir)).toEqual(before);
    assertMonotonic(progress);
    for (const stage of ['probe', 'normalize', 'proxy', 'thumbnails', 'waveform', 'energy']) {
      expect(
        progress
          .filter((event) => event.stage === stage)
          .map((event) => [event.status, event.progress]),
      ).toEqual([
        ['start', 0],
        ['reused', 1],
      ]);
    }

    const fingerprintOnly: PipelineProgressEvent[] = [];
    const another = await prepareAsset(SOURCE, {
      outDir,
      fingerprint: async () => FP,
      probe: forbidden,
      normalizeCfr: forbidden,
      makeProxy: forbidden,
      makeThumbnails: forbidden,
      makeWaveform: forbidden,
      computeEnergyMap: forbidden,
      onProgress: (event) => fingerprintOnly.push(event),
    });
    expect(another.normalize?.reused).toBe(true);
    expect(await snapshotDir(outDir)).toEqual(before);
    expect(fingerprintOnly.some((event) => event.stage === 'fingerprint')).toBe(true);
    expect(await readdir(outDir)).not.toContainEqual(expect.stringMatching(/^\.tmp-/));
  }, 20_000);

  it('recomputes only a deleted artifact or corrupt waveform payload on a partial miss', async () => {
    const outDir = await makeTempDir();
    const firstStubs = makeStubs();
    const first = await prepareAsset(SOURCE, optionsFor(outDir, firstStubs));
    const initial = await snapshotDir(outDir);

    await rm(first.proxy!.dir, { recursive: true, force: true });
    const proxyStubs = makeStubs();
    const afterProxy = await prepareAsset(SOURCE, {
      outDir,
      assetFingerprint: FP,
      probe: forbidden,
      normalizeCfr: forbidden,
      makeProxy: proxyStubs.makeProxy,
      makeThumbnails: forbidden,
      makeWaveform: forbidden,
      computeEnergyMap: forbidden,
    });
    expect(proxyStubs.calls).toEqual(['proxy']);
    expect(afterProxy.probeArtifact?.reused).toBe(true);
    expect(afterProxy.proxy?.reused).toBe(false);
    expect(afterProxy.thumbnails?.reused).toBe(true);
    expect(afterProxy.waveform?.reused).toBe(true);
    expect(afterProxy.energy?.reused).toBe(true);
    const afterProxySnapshot = await snapshotDir(outDir);
    expect(afterProxySnapshot[`${path.basename(first.thumbnails!.dir)}/t_00001.jpg`]).toEqual(
      initial[`${path.basename(first.thumbnails!.dir)}/t_00001.jpg`],
    );
    expect(afterProxySnapshot[`${path.basename(first.waveform!.dir)}/waveform.json`]).toEqual(
      initial[`${path.basename(first.waveform!.dir)}/waveform.json`],
    );

    await rm(first.thumbnails!.dir, { recursive: true, force: true });
    const thumbStubs = makeStubs();
    const afterThumbs = await prepareAsset(SOURCE, {
      outDir,
      assetFingerprint: FP,
      fingerprint: forbidden,
      probe: forbidden,
      normalizeCfr: forbidden,
      makeProxy: forbidden,
      makeThumbnails: thumbStubs.makeThumbnails,
      makeWaveform: forbidden,
      computeEnergyMap: forbidden,
    });
    expect(thumbStubs.calls).toEqual(['thumbnails']);
    expect(afterThumbs.proxy?.reused).toBe(true);
    expect(afterThumbs.thumbnails?.reused).toBe(false);
    expect(afterThumbs.waveform?.reused).toBe(true);
    expect(afterThumbs.energy?.reused).toBe(true);

    const waveformFile = path.join(first.waveform!.dir, 'waveform.json');
    const rawWaveform = await readFile(waveformFile, 'utf8');
    const corrupted = rawWaveform.replace('"sampleRate":8000', '"sampleRate":8001');
    expect(corrupted.length).toBe(rawWaveform.length);
    expect(corrupted).not.toBe(rawWaveform);
    await writeFile(waveformFile, corrupted, 'utf8');
    const beforeWaveformFix = await snapshotDir(outDir);
    const waveStubs = makeStubs();
    const afterWaveform = await prepareAsset(SOURCE, {
      outDir,
      assetFingerprint: FP,
      fingerprint: forbidden,
      probe: forbidden,
      normalizeCfr: forbidden,
      makeProxy: forbidden,
      makeThumbnails: forbidden,
      makeWaveform: waveStubs.makeWaveform,
      computeEnergyMap: forbidden,
    });
    expect(waveStubs.calls).toEqual(['waveform']);
    expect(afterWaveform.waveform?.reused).toBe(false);
    expect(afterWaveform.proxy?.reused).toBe(true);
    expect(afterWaveform.thumbnails?.reused).toBe(true);
    expect(afterWaveform.energy?.reused).toBe(true);
    expect(await readFile(waveformFile, 'utf8')).toBe(rawWaveform);
    const afterWaveformFix = await snapshotDir(outDir);
    expect(afterWaveformFix[`${path.basename(first.proxy!.dir)}/proxy.mp4`]).toEqual(
      beforeWaveformFix[`${path.basename(first.proxy!.dir)}/proxy.mp4`],
    );
    expect(await readdir(outDir)).not.toContainEqual(expect.stringMatching(/^\.tmp-/));
  }, 20_000);
});

describe('prepareAsset cancellation, validation and errors', () => {
  it('honors pre-abort and mid-stage abort without partial targets or temp residue', async () => {
    const preOut = await makeTempDir();
    const preController = new AbortController();
    preController.abort();
    const preStubs = makeStubs();
    const preError = await errorOf(() =>
      prepareAsset(
        SOURCE,
        optionsFor(preOut, preStubs, {
          assetFingerprint: FP,
          signal: preController.signal,
        }),
      ),
    );
    expect(preError.code).toBe('E_CANCELLED');
    expect(preError.message).not.toContain(SENTINEL);
    expect(preStubs.calls).toEqual([]);
    expect(await readdir(preOut)).toEqual([]);

    const proxyOut = await makeTempDir();
    const proxyController = new AbortController();
    const proxyStubs = makeStubs();
    const proxyError = await errorOf(() =>
      prepareAsset(SOURCE, {
        outDir: proxyOut,
        assetFingerprint: FP,
        signal: proxyController.signal,
        probe: proxyStubs.probe,
        makeProxy: async (_sourcePath, outPath, options) => {
          expect(options?.signal).toBe(proxyController.signal);
          await writeFile(outPath, 'partial-proxy', 'utf8');
          proxyController.abort();
          return PROBE;
        },
        makeThumbnails: forbidden,
        normalizeCfr: forbidden,
        makeWaveform: forbidden,
        computeEnergyMap: forbidden,
        fingerprint: forbidden,
      }),
    );
    expect(proxyError.code).toBe('E_CANCELLED');
    expect(proxyError.message).not.toContain(SENTINEL);
    const proxyEntries = await readdir(proxyOut);
    expect(proxyEntries).toContain(`${FP}.probe.${probeParamsHash(FP)}`);
    expect(proxyEntries.some((name) => name.startsWith(`${FP}.proxy.`))).toBe(false);
    expect(proxyEntries).not.toContainEqual(expect.stringMatching(/^\.tmp-/));

    const thumbnailOut = await makeTempDir();
    const thumbController = new AbortController();
    const thumbStubs = makeStubs();
    const thumbError = await errorOf(() =>
      prepareAsset(SOURCE, {
        outDir: thumbnailOut,
        assetFingerprint: FP,
        signal: thumbController.signal,
        probe: thumbStubs.probe,
        makeProxy: thumbStubs.makeProxy,
        makeThumbnails: async (_sourcePath, outDir, options) => {
          expect(options?.signal).toBe(thumbController.signal);
          const thumbPath = path.join(outDir, 't_00001.jpg');
          await writeFile(thumbPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
          thumbController.abort();
          return [{ path: thumbPath, timeUs: 0 }];
        },
        normalizeCfr: forbidden,
        makeWaveform: forbidden,
        computeEnergyMap: forbidden,
        fingerprint: forbidden,
      }),
    );
    expect(thumbError.code).toBe('E_CANCELLED');
    const thumbnailEntries = await readdir(thumbnailOut);
    expect(thumbnailEntries.some((name) => name.startsWith(`${FP}.proxy.`))).toBe(true);
    expect(thumbnailEntries.some((name) => name.startsWith(`${FP}.thumbnails.`))).toBe(false);
    expect(thumbnailEntries).not.toContainEqual(expect.stringMatching(/^\.tmp-/));
  }, 20_000);

  it('rejects invalid inputs with fixed options errors and zero leakage', async () => {
    const outDir = await makeTempDir();
    const badOptions: unknown[] = [
      null,
      { outDir: '' },
      { outDir: '   ' },
      { outDir: 'bad\0sk-secret' },
      { outDir, assetFingerprint: SENTINEL },
      { outDir, assetFingerprint: 'A'.repeat(64) },
      { outDir, thumbnailIntervalSec: 0 },
      { outDir, thumbnailIntervalSec: 1.5 },
      { outDir, thumbnailIntervalSec: 3601 },
      { outDir, thumbnailIntervalSec: Number.NaN },
      { outDir, fingerprint: SENTINEL },
      { outDir, probe: SENTINEL },
      { outDir, normalizeCfr: SENTINEL },
      { outDir, makeProxy: 1 },
      { outDir, makeThumbnails: null },
      { outDir, makeWaveform: SENTINEL },
      { outDir, computeEnergyMap: {} },
      { outDir, signal: {} },
      { outDir, onProgress: SENTINEL },
    ];
    const failures = await Promise.all([
      ...badOptions.map((bad) => errorOf(() => prepareAsset(SOURCE, bad as PrepareAssetOptions))),
      errorOf(() => prepareAsset('', { outDir: SENTINEL })),
    ]);
    for (const failure of failures) {
      expect(failure.code).toBe('E_INTERNAL');
      expect(failure.reason).toBe('invalid options');
      expect(failure.message).not.toContain('sk-secret');
      expect(failure.message).not.toContain('private');
      expect(failure.message).not.toContain('clip नमस्ते');
    }
    expect(await readdir(outDir)).toEqual([]);
  }, 20_000);

  it('maps stage failures and ENOSPC safely without leaking sentinel text', async () => {
    const proxyOut = await makeTempDir();
    const proxyStubs = makeStubs();
    const genericError = await errorOf(() =>
      prepareAsset(SOURCE, {
        outDir: proxyOut,
        assetFingerprint: FP,
        probe: proxyStubs.probe,
        makeProxy: async () => {
          throw new Error(SENTINEL);
        },
        makeThumbnails: forbidden,
        normalizeCfr: forbidden,
        makeWaveform: forbidden,
        computeEnergyMap: forbidden,
        fingerprint: forbidden,
      }),
    );
    expect(genericError.code).toBe('E_INTERNAL');
    expect(genericError.reason).toBe('proxy failed');
    expect(genericError.message).not.toContain('sk-secret');
    expect(genericError.message).not.toContain('private');
    expect((await readdir(proxyOut)).some((name) => name.startsWith(`${FP}.proxy.`))).toBe(false);
    expect(await readdir(proxyOut)).not.toContainEqual(expect.stringMatching(/^\.tmp-/));

    const diskOut = await makeTempDir();
    const diskStubs = makeStubs();
    const diskError = await errorOf(() =>
      prepareAsset(SOURCE, {
        outDir: diskOut,
        assetFingerprint: FP,
        probe: diskStubs.probe,
        makeProxy: async () => {
          const error = new Error(SENTINEL) as NodeJS.ErrnoException;
          error.code = 'ENOSPC';
          throw error;
        },
        makeThumbnails: forbidden,
        normalizeCfr: forbidden,
        makeWaveform: forbidden,
        computeEnergyMap: forbidden,
        fingerprint: forbidden,
      }),
    );
    expect(diskError.code).toBe('E_DISK_SPACE');
    expect(diskError.message).not.toContain('sk-secret');

    const audioOut = await makeTempDir();
    const audioStubs = makeStubs(PROBE_AUDIO_ONLY);
    const waveformError = await errorOf(() =>
      prepareAsset(SOURCE, {
        outDir: audioOut,
        assetFingerprint: FP,
        probe: audioStubs.probe,
        makeWaveform: async () => {
          throw new Error(SENTINEL);
        },
        computeEnergyMap: forbidden,
        makeProxy: forbidden,
        makeThumbnails: forbidden,
        normalizeCfr: forbidden,
        fingerprint: forbidden,
      }),
    );
    expect(waveformError.code).toBe('E_INTERNAL');
    expect(waveformError.reason).toBe('waveform failed');
    expect(waveformError.message).not.toContain('sk-secret');
    expect((await readdir(audioOut)).some((name) => name.startsWith(`${FP}.waveform.`))).toBe(
      false,
    );

    const invalidWaveOut = await makeTempDir();
    const invalidWaveStubs = makeStubs(PROBE_AUDIO_ONLY);
    const invalidWaveError = await errorOf(() =>
      prepareAsset(SOURCE, {
        outDir: invalidWaveOut,
        assetFingerprint: FP,
        probe: invalidWaveStubs.probe,
        makeWaveform: async (_sourcePath, outPath) => {
          await writeFile(outPath, '{"sampleRate":8001}', 'utf8');
          return WAVEFORM;
        },
        computeEnergyMap: forbidden,
        makeProxy: forbidden,
        makeThumbnails: forbidden,
        normalizeCfr: forbidden,
        fingerprint: forbidden,
      }),
    );
    expect(invalidWaveError.code).toBe('E_INTERNAL');
    expect(invalidWaveError.reason).toBe('invalid waveform');
    expect(invalidWaveError.message).not.toContain('sk-secret');
    expect(await readdir(invalidWaveOut)).not.toContainEqual(expect.stringMatching(/^\.tmp-/));
  }, 20_000);

  it('rejects zero-byte thumbnail outputs without publishing or temp residue', async () => {
    const outDir = await makeTempDir();
    const stubs = makeStubs();
    const error = await errorOf(() =>
      prepareAsset(
        SOURCE,
        optionsFor(outDir, stubs, {
          makeThumbnails: async (_sourcePath, stagingDir) => {
            const nonEmpty = path.join(stagingDir, 't_00001.jpg');
            const empty = path.join(stagingDir, 't_00002.jpg');
            await writeFile(nonEmpty, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
            await writeFile(empty, Buffer.alloc(0));
            return [
              { path: nonEmpty, timeUs: 0 },
              { path: empty, timeUs: 10_000_000 },
            ];
          },
        }),
      ),
    );
    expect(error.code).toBe('E_INTERNAL');
    expect(error.reason).toBe('invalid output');
    expect(error.message).not.toContain(SENTINEL);
    const entries = await readdir(outDir);
    expect(entries.some((name) => name.startsWith(`${FP}.thumbnails.`))).toBe(false);
    expect(entries).not.toContainEqual(expect.stringMatching(/^\.tmp-/));
  }, 20_000);
});
