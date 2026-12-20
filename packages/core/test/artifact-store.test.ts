import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AveError } from '@ave/schema';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ARTIFACT_FORMAT_VERSION,
  ArtifactStore,
  MANIFEST_FILE,
  artifactDir,
  canonicalJson,
  createProgressTracker,
  mapPipelineError,
  publishArtifact,
  toPipelineError,
  type ArtifactManifest,
  type ArtifactPayloadFile,
  type PipelineProgressEvent,
} from '../src/index';

const FP = '1'.repeat(64);
const PARAMS = '2'.repeat(64);
const DEP = '3'.repeat(64);
const DEP_OTHER = '4'.repeat(64);

const tempDirs: string[] = [];

const makeTempDir = async (): Promise<string> => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ave core test-नमस्ते '));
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

const files = (): ArtifactPayloadFile[] => [
  { name: 'z-data.json', data: '{"ok":true}\n' },
  { name: 'a-data.json', data: new Uint8Array([0, 1, 2, 255]) },
];

const publishBasics = {
  assetFingerprint: FP,
  kind: 'probe' as const,
  paramsHash: PARAMS,
  files: files(),
};

describe('ArtifactStore publish and manifest contract', () => {
  it('publishes atomically to the keyed directory with a sorted manifest written last', async () => {
    const outDir = await makeTempDir();
    const store = new ArtifactStore(outDir);
    const manifest = await store.publish(publishBasics);

    const dir = artifactDir(outDir, FP, 'probe', PARAMS);
    expect(dir).toBe(path.join(outDir, `${FP}.probe.${PARAMS}`));
    expect(store.artifactDir(FP, 'probe', PARAMS)).toBe(dir);
    expect(manifest).toEqual({
      assetFingerprint: FP,
      dependencies: [],
      files: [
        { bytes: 4, name: 'a-data.json' },
        { bytes: 12, name: 'z-data.json' },
      ],
      formatVersion: ARTIFACT_FORMAT_VERSION,
      kind: 'probe',
      paramsHash: PARAMS,
    });

    const entries = await readdir(outDir);
    expect(entries).toEqual([`${FP}.probe.${PARAMS}`]);
    const raw = await readFile(path.join(dir, MANIFEST_FILE), 'utf8');
    expect(raw).toBe(canonicalJson(manifest));
    expect(Object.keys(JSON.parse(raw) as object)).toEqual([
      'assetFingerprint',
      'dependencies',
      'files',
      'formatVersion',
      'kind',
      'paramsHash',
    ]);
    expect(Object.keys(JSON.parse(raw).files[0] as object)).toEqual(['bytes', 'name']);
    expect(raw).not.toContain(outDir);
    expect(raw).not.toContain('sk-secret');
    expect(raw).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
    expect(await readFile(path.join(dir, 'z-data.json'), 'utf8')).toBe('{"ok":true}\n');
    expect(await readFile(path.join(dir, 'a-data.json'))).toEqual(Buffer.from([0, 1, 2, 255]));
  });

  it('sorts manifest dependencies and verifies exact dependency hashes on lookup', async () => {
    const outDir = await makeTempDir();
    const store = new ArtifactStore(outDir);
    const manifest = await store.publish({
      ...publishBasics,
      kind: 'energy',
      dependencies: [DEP_OTHER, DEP, DEP_OTHER],
    });
    expect(manifest.dependencies).toEqual([DEP, DEP_OTHER, DEP_OTHER]);

    expect(
      await store.lookup({
        assetFingerprint: FP,
        kind: 'energy',
        paramsHash: PARAMS,
        dependencies: [DEP_OTHER, DEP, DEP_OTHER],
      }),
    ).toMatchObject({ hit: true });
    expect(
      await store.lookup({
        assetFingerprint: FP,
        kind: 'energy',
        paramsHash: PARAMS,
        dependencies: [DEP, DEP_OTHER],
      }),
    ).toMatchObject({ hit: false, reason: 'dependency-mismatch' });
    expect(
      await store.lookup({
        assetFingerprint: FP,
        kind: 'energy',
        paramsHash: PARAMS,
      }),
    ).toMatchObject({ hit: false, reason: 'dependency-mismatch' });
  });

  it('hits without rewriting bytes or mtimes and calls the payload validator', async () => {
    const outDir = await makeTempDir();
    const store = new ArtifactStore(outDir);
    await store.publish(publishBasics);
    const dir = store.artifactDir(FP, 'probe', PARAMS);
    const manifestBefore = await stat(path.join(dir, MANIFEST_FILE));
    const fileBefore = await stat(path.join(dir, 'z-data.json'));
    const rawBefore = await readFile(path.join(dir, MANIFEST_FILE));

    let validatedDir: string | null = null;
    const hit = await store.lookup({
      assetFingerprint: FP,
      kind: 'probe',
      paramsHash: PARAMS,
      validatePayload: async (candidate) => {
        validatedDir = candidate;
        return true;
      },
    });
    expect(hit).toMatchObject({ hit: true, dir });
    expect(validatedDir).toBe(dir);
    if (hit.hit) expect(hit.manifest.assetFingerprint).toBe(FP);

    const manifestAfter = await stat(path.join(dir, MANIFEST_FILE));
    const fileAfter = await stat(path.join(dir, 'z-data.json'));
    expect(await readFile(path.join(dir, MANIFEST_FILE))).toEqual(rawBefore);
    expect(manifestAfter.mtimeMs).toBe(manifestBefore.mtimeMs);
    expect(fileAfter.mtimeMs).toBe(fileBefore.mtimeMs);
    expect(manifestAfter.size).toBe(manifestBefore.size);
    expect(fileAfter.size).toBe(fileBefore.size);
  });

  it('supports standalone publishArtifact and publish lifecycle callbacks', async () => {
    const outDir = await makeTempDir();
    const stages: string[] = [];
    const manifest = await publishArtifact(outDir, {
      ...publishBasics,
      onStage: (stage) => {
        stages.push(stage);
      },
    });
    expect(manifest.kind).toBe('probe');
    expect(stages).toEqual(['files-written', 'manifest-written']);
    const made = path.join(outDir, `${FP}.probe.${PARAMS}`);
    const stageEntries = (await readdir(outDir)).filter((name) => name.startsWith('.tmp-'));
    expect(stageEntries).toEqual([]);
    expect(await stat(made)).toBeTruthy();
  });

  it('publishes to paths with spaces and non-ASCII characters', async () => {
    const root = await makeTempDir();
    const outDir = path.join(root, 'वीडियो आउटपुट folder');
    await mkdir(outDir, { recursive: true });
    const manifest = await publishArtifact(outDir, {
      ...publishBasics,
      files: [{ name: 'clip नमस्ते.json', data: '{"नमस्ते":"दुनिया"}' }],
    });
    expect(manifest.files).toEqual([
      { bytes: Buffer.byteLength('{"नमस्ते":"दुनिया"}', 'utf8'), name: 'clip नमस्ते.json' },
    ]);
  });
});

describe('ArtifactStore corruption and regeneration', () => {
  const populate = async (): Promise<{ outDir: string; store: ArtifactStore; dir: string }> => {
    const outDir = await makeTempDir();
    const store = new ArtifactStore(outDir);
    await store.publish(publishBasics);
    return { outDir, store, dir: store.artifactDir(FP, 'probe', PARAMS) };
  };

  it.each([
    ['invalid JSON', async (dir: string) => writeFile(path.join(dir, MANIFEST_FILE), '{bad')],
    [
      'wrong formatVersion',
      async (dir: string) => {
        const manifest = JSON.parse(
          await readFile(path.join(dir, MANIFEST_FILE), 'utf8'),
        ) as ArtifactManifest;
        await writeFile(
          path.join(dir, MANIFEST_FILE),
          canonicalJson({ ...manifest, formatVersion: 2 }),
        );
      },
    ],
    [
      'wrong kind',
      async (dir: string) => {
        const manifest = JSON.parse(
          await readFile(path.join(dir, MANIFEST_FILE), 'utf8'),
        ) as ArtifactManifest;
        await writeFile(
          path.join(dir, MANIFEST_FILE),
          canonicalJson({ ...manifest, kind: 'proxy' }),
        );
      },
    ],
    [
      'wrong asset fingerprint',
      async (dir: string) => {
        const manifest = JSON.parse(
          await readFile(path.join(dir, MANIFEST_FILE), 'utf8'),
        ) as ArtifactManifest;
        await writeFile(
          path.join(dir, MANIFEST_FILE),
          canonicalJson({ ...manifest, assetFingerprint: '9'.repeat(64) }),
        );
      },
    ],
    [
      'wrong params hash',
      async (dir: string) => {
        const manifest = JSON.parse(
          await readFile(path.join(dir, MANIFEST_FILE), 'utf8'),
        ) as ArtifactManifest;
        await writeFile(
          path.join(dir, MANIFEST_FILE),
          canonicalJson({ ...manifest, paramsHash: '9'.repeat(64) }),
        );
      },
    ],
    [
      'wrong dependency hash',
      async (dir: string) => {
        const manifest = JSON.parse(
          await readFile(path.join(dir, MANIFEST_FILE), 'utf8'),
        ) as ArtifactManifest;
        await writeFile(
          path.join(dir, MANIFEST_FILE),
          canonicalJson({ ...manifest, dependencies: [DEP] }),
        );
      },
    ],
    [
      'extra manifest key',
      async (dir: string) => {
        const manifest = JSON.parse(
          await readFile(path.join(dir, MANIFEST_FILE), 'utf8'),
        ) as Record<string, unknown>;
        await writeFile(
          path.join(dir, MANIFEST_FILE),
          canonicalJson({ ...manifest, secret: 'sk-secret' }),
        );
      },
    ],
    [
      'truncated payload file',
      async (dir: string) => writeFile(path.join(dir, 'a-data.json'), Buffer.from([0, 1, 2])),
    ],
    ['missing payload file', async (dir: string) => rm(path.join(dir, 'a-data.json'))],
    [
      'payload grew beyond manifest size',
      async (dir: string) => writeFile(path.join(dir, 'z-data.json'), '{"ok":true,"more":1}'),
    ],
    [
      'manifest listing an unsafe path',
      async (dir: string) => {
        const manifest = JSON.parse(
          await readFile(path.join(dir, MANIFEST_FILE), 'utf8'),
        ) as ArtifactManifest;
        await writeFile(
          path.join(dir, MANIFEST_FILE),
          canonicalJson({
            ...manifest,
            files: [{ bytes: 1, name: '../escape.json' }],
          }),
        );
      },
    ],
  ])('treats %s as a cache miss without throwing, then regenerates', async (_label, corrupt) => {
    const { outDir, store, dir } = await populate();
    await corrupt(dir);
    const result = await store.lookup({
      assetFingerprint: FP,
      kind: 'probe',
      paramsHash: PARAMS,
    });
    expect(result.hit).toBe(false);
    expect(JSON.stringify(result)).not.toContain(outDir);
    expect(JSON.stringify(result)).not.toContain('sk-secret');

    const regenerated = await store.publish({ ...publishBasics, files: files() });
    expect(regenerated.kind).toBe('probe');
    expect(
      await store.lookup({ assetFingerprint: FP, kind: 'probe', paramsHash: PARAMS }),
    ).toMatchObject({ hit: true });
    expect(await readFile(path.join(dir, MANIFEST_FILE), 'utf8')).toBe(canonicalJson(regenerated));
    expect(await readdir(outDir)).toEqual([`${FP}.probe.${PARAMS}`]);
  });

  it('returns a cache miss when the payload validator rejects or throws', async () => {
    const { store } = await populate();
    const request = { assetFingerprint: FP, kind: 'probe' as const, paramsHash: PARAMS };
    expect(await store.lookup({ ...request, validatePayload: () => false })).toMatchObject({
      hit: false,
      reason: 'payload-invalid',
    });
    expect(
      await store.lookup({
        ...request,
        validatePayload: () => {
          throw new Error('C:\\private\\secret sk-secret');
        },
      }),
    ).toMatchObject({ hit: false, reason: 'payload-invalid' });
  });

  it('regenerates and atomically replaces a corrupt target including stray files', async () => {
    const { outDir, store, dir } = await populate();
    await writeFile(path.join(dir, MANIFEST_FILE), '{corrupt');
    await writeFile(path.join(dir, 'stray.tmp'), 'junk');

    const manifest = await store.publish({ ...publishBasics, files: files() });
    expect(manifest).toEqual({
      assetFingerprint: FP,
      dependencies: [],
      files: [
        { bytes: 4, name: 'a-data.json' },
        { bytes: 12, name: 'z-data.json' },
      ],
      formatVersion: ARTIFACT_FORMAT_VERSION,
      kind: 'probe',
      paramsHash: PARAMS,
    });
    expect((await readdir(dir)).sort()).toEqual(['a-data.json', 'manifest.json', 'z-data.json']);
    expect(await readFile(path.join(dir, MANIFEST_FILE), 'utf8')).toBe(canonicalJson(manifest));
    expect((await readdir(outDir)).filter((name) => name.startsWith('.tmp-'))).toEqual([]);
    expect(
      await store.lookup({ assetFingerprint: FP, kind: 'probe', paramsHash: PARAMS }),
    ).toMatchObject({
      hit: true,
    });

    const replaced = await store.publish({
      ...publishBasics,
      files: [{ name: 'probe.json', data: '{"fresh":true}' }],
    });
    expect(
      await store.lookup({ assetFingerprint: FP, kind: 'probe', paramsHash: PARAMS }),
    ).toMatchObject({
      hit: true,
    });
    expect((await readdir(dir)).sort()).toEqual(['manifest.json', 'probe.json']);
    expect(await readFile(path.join(dir, MANIFEST_FILE), 'utf8')).toBe(canonicalJson(replaced));
    expect(await readFile(path.join(dir, 'probe.json'), 'utf8')).toBe('{"fresh":true}');
  });

  it('rejects invalid store requests without leaking values or leaving temp dirs', async () => {
    const outDir = await makeTempDir();
    const store = new ArtifactStore(outDir);
    const sentinel = 'C:\\private\\sk-secret clip.mp4';
    const badRequests: unknown[] = [
      null,
      { ...publishBasics, assetFingerprint: sentinel },
      { ...publishBasics, kind: 'unknown' },
      { ...publishBasics, paramsHash: 'not-a-hash' },
      { ...publishBasics, dependencies: [sentinel] },
      { ...publishBasics, files: [] },
      { ...publishBasics, files: [{ name: '../escape.json', data: 'x' }] },
      { ...publishBasics, files: [{ name: 'manifest.json', data: 'x' }] },
      {
        ...publishBasics,
        files: [
          { name: 'a.json', data: 'x' },
          { name: 'a.json', data: 'y' },
        ],
      },
      { ...publishBasics, files: [{ name: 'a.json', data: 123 }] },
    ];
    for (const bad of badRequests) {
      const error = await errorOf(() => store.publish(bad as never));
      expect(error.code).toBe('E_INTERNAL');
      expect(error.reason).toBe('invalid artifact request');
      expect(error.message).not.toContain(sentinel);
      expect(error.message).not.toContain('sk-secret');
      expect(error.message).not.toContain(outDir);
    }
    expect(await readdir(outDir)).toEqual([]);
    expect(await store.lookup(badRequests[1] as never)).toMatchObject({
      hit: false,
      reason: 'invalid-request',
    });
  });
});

describe('ArtifactStore atomic cancellation', () => {
  it('honors a pre-aborted signal without creating directories', async () => {
    const outDir = await makeTempDir();
    const store = new ArtifactStore(outDir);
    const controller = new AbortController();
    controller.abort();
    const error = await errorOf(() =>
      store.publish({ ...publishBasics, signal: controller.signal }),
    );
    expect(error.code).toBe('E_CANCELLED');
    expect(await readdir(outDir)).toEqual([]);
  });

  it('cleans the staging directory and publishes nothing when aborted after files are written', async () => {
    const outDir = await makeTempDir();
    const store = new ArtifactStore(outDir);
    const controller = new AbortController();
    const error = await errorOf(() =>
      store.publish({
        ...publishBasics,
        signal: controller.signal,
        onStage: (stage) => {
          if (stage === 'files-written') controller.abort();
        },
      }),
    );
    expect(error.code).toBe('E_CANCELLED');
    expect(await readdir(outDir)).toEqual([]);
  });

  it('cleans the staging directory and publishes nothing when aborted after the manifest is staged', async () => {
    const outDir = await makeTempDir();
    const store = new ArtifactStore(outDir);
    const controller = new AbortController();
    const error = await errorOf(() =>
      store.publish({
        ...publishBasics,
        signal: controller.signal,
        onStage: (stage) => {
          if (stage === 'manifest-written') controller.abort();
        },
      }),
    );
    expect(error.code).toBe('E_CANCELLED');
    expect(await readdir(outDir)).toEqual([]);
  });

  it('maps ENOSPC from a publish failure to E_DISK_SPACE without leaking paths', async () => {
    const outDir = await makeTempDir();
    const store = new ArtifactStore(outDir);
    const error = await errorOf(() =>
      store.publish({
        ...publishBasics,
        onStage: (stage) => {
          if (stage === 'files-written') {
            const failure = new Error(`ENOSPC at ${outDir} sk-secret`) as NodeJS.ErrnoException;
            failure.code = 'ENOSPC';
            throw failure;
          }
        },
      }),
    );
    expect(error.code).toBe('E_DISK_SPACE');
    expect(error.message).not.toContain(outDir);
    expect(error.message).not.toContain('sk-secret');
    expect(error.reason).not.toContain('sk-secret');
    expect(await readdir(outDir)).toEqual([]);
  });
});

describe('progress tracker', () => {
  it('emits monotonic clamped 0..1 events per stage and tracks statuses', () => {
    const events: PipelineProgressEvent[] = [];
    const tracker = createProgressTracker((event) => events.push(event));

    tracker.begin('fingerprint');
    tracker.progress('fingerprint', 0.4);
    tracker.progress('fingerprint', 0.2);
    tracker.progress('fingerprint', 2);
    tracker.progress('fingerprint', Number.NaN);
    tracker.done('fingerprint');

    tracker.begin('probe');
    tracker.progress('probe', -1);
    tracker.reused('probe');

    tracker.begin('energy');
    tracker.progress('energy', 0.5);
    tracker.done('energy');

    expect(events).toEqual([
      { stage: 'fingerprint', status: 'start', progress: 0 },
      { stage: 'fingerprint', status: 'progress', progress: 0.4 },
      { stage: 'fingerprint', status: 'progress', progress: 0.4 },
      { stage: 'fingerprint', status: 'progress', progress: 1 },
      { stage: 'fingerprint', status: 'done', progress: 1 },
      { stage: 'probe', status: 'start', progress: 0 },
      { stage: 'probe', status: 'progress', progress: 0 },
      { stage: 'probe', status: 'reused', progress: 1 },
      { stage: 'energy', status: 'start', progress: 0 },
      { stage: 'energy', status: 'progress', progress: 0.5 },
      { stage: 'energy', status: 'done', progress: 1 },
    ]);

    const lastByStage = new Map<string, number>();
    for (const event of events) {
      expect(event.progress).toBeGreaterThanOrEqual(0);
      expect(event.progress).toBeLessThanOrEqual(1);
      expect(event.progress).toBeGreaterThanOrEqual(lastByStage.get(event.stage) ?? 0);
      lastByStage.set(event.stage, event.progress);
    }
  });

  it('works without a callback and never reports progress below the previous value', () => {
    const tracker = createProgressTracker();
    expect(() => {
      tracker.begin('asr-audio');
      tracker.progress('asr-audio', 0.8);
      tracker.progress('asr-audio', 0.1);
      tracker.done('asr-audio');
      tracker.done('asr-audio');
    }).not.toThrow();
  });
});

describe('pipeline error mapping', () => {
  it('preserves existing AveError instances unchanged', () => {
    const original = new AveError('E_MEDIA_MISSING', 'Missing source.', { reason: 'missing' });
    expect(mapPipelineError(original)).toBe(original);
    expect(toPipelineError(original)).toBe(original);
  });

  it('maps abort and ENOSPC errors to fixed PRD 12.4 codes', () => {
    const controller = new AbortController();
    controller.abort();
    const aborted = mapPipelineError(new Error('raw path sk-secret'), {
      signal: controller.signal,
    });
    expect(aborted.code).toBe('E_CANCELLED');
    expect(aborted.reason).toBe('cancelled');
    expect(aborted.message).not.toContain('sk-secret');

    const abortError = new Error('aborted') as NodeJS.ErrnoException;
    abortError.name = 'AbortError';
    expect(mapPipelineError(abortError).code).toBe('E_CANCELLED');

    const noSpace = new Error(`ENOSPC ${'C:\\Users\\private'}`) as NodeJS.ErrnoException;
    noSpace.code = 'ENOSPC';
    const disk = mapPipelineError(noSpace);
    expect(disk.code).toBe('E_DISK_SPACE');
    expect(disk.message).toBe('Not enough free space on the disk.');
    expect(disk.message).not.toContain('private');
  });

  it('maps unexpected failures to fixed E_INTERNAL with zero path, secret or transcript leakage', () => {
    const secret = 'C:\\Users\\private\\clip.mp4 sk-secret Bearer token transcript says hello';
    const error = mapPipelineError(new Error(secret), {
      fallbackMessage: 'The pipeline step failed.',
      fallbackReason: 'pipeline step failed',
    });
    expect(error.code).toBe('E_INTERNAL');
    expect(error.message).toBe('The pipeline step failed.');
    expect(error.reason).toBe('pipeline step failed');
    expect(error.message).not.toContain(secret);
    expect(error.message).not.toContain('private');
    expect(error.reason).not.toContain(secret);
    expect('cause' in error).toBe(false);

    const fallback = mapPipelineError({ raw: secret });
    expect(fallback.code).toBe('E_INTERNAL');
    expect(fallback.message).toBe('The pipeline operation failed.');
    expect(fallback.reason).toBe('internal error');
    expect(JSON.stringify({ message: fallback.message, reason: fallback.reason })).not.toContain(
      'secret',
    );
  });
});
