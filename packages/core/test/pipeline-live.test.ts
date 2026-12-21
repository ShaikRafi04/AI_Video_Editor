import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MockTranscriber } from '@ave/asr';
import {
  makeProxy,
  makeThumbnails,
  probe,
  resolveFfmpegPath,
  resolveFfprobePath,
  type ProbeResult,
} from '@ave/media';
import { afterEach, describe, expect, it } from 'vitest';
import {
  analyzeAsset,
  energyParamsHash,
  prepareAsset,
  transcribeAsset,
  type PipelineProgressEvent,
  type PrepareArtifactHandle,
} from '../src/index';

const FIXTURES = path.resolve(import.meta.dirname, '../../../fixtures/generated');
const SPEECH = path.join(FIXTURES, 'speech_like_60s.mp4');
const VFR = path.join(FIXTURES, 'vfr_30s.mp4');
const LIVE =
  existsSync(resolveFfmpegPath()) &&
  existsSync(resolveFfprobePath()) &&
  existsSync(SPEECH) &&
  existsSync(VFR);

const MOCK_TEXT = 'um I I think this works. Uh, we need need it. We test the pipeline today.';
const MOCK_WORDS = [
  'um',
  'I',
  'I',
  'think',
  'this',
  'works.',
  'Uh,',
  'we',
  'need',
  'need',
  'it.',
  'We',
  'test',
  'the',
  'pipeline',
  'today.',
];
const MODEL_LABEL = 'mock-model-v1';
const SILENCE_CENTERS_US = [5_500_000, 12_500_000, 20_750_000, 30_500_000, 40_625_000, 50_500_000];

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const tempDir = async (): Promise<string> => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ave-pipeline-live-'));
  dirs.push(dir);
  return dir;
};

interface FileSnapshot {
  bytes: string;
  mtimeMs: number;
  size: number;
}

const snapshotDir = async (outDir: string): Promise<Record<string, FileSnapshot>> => {
  const snapshot: Record<string, FileSnapshot> = {};
  const entries = await readdir(outDir, { withFileTypes: true });
  entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(outDir, entry.name);
    for (const name of (await readdir(dir)).sort()) {
      const filePath = path.join(dir, name);
      const info = await stat(filePath);
      snapshot[`${entry.name}/${name}`] = {
        bytes: (await readFile(filePath)).toString('base64'),
        mtimeMs: info.mtimeMs,
        size: info.size,
      };
    }
  }
  return snapshot;
};

interface ArtifactManifest {
  assetFingerprint: string;
  dependencies: string[];
  files: { bytes: number; name: string }[];
  formatVersion: number;
  kind: string;
  paramsHash: string;
}

const readManifest = async (dir: string): Promise<ArtifactManifest> =>
  JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8')) as ArtifactManifest;

interface WavInfo {
  audioFormat: number;
  bitsPerSample: number;
  channels: number;
  dataBytes: number;
  sampleRate: number;
}

const readWavInfo = async (filePath: string): Promise<WavInfo> => {
  const buffer = await readFile(filePath);
  if (
    buffer.subarray(0, 4).toString('ascii') !== 'RIFF' ||
    buffer.subarray(8, 12).toString('ascii') !== 'WAVE'
  ) {
    throw new Error(`not a RIFF/WAVE file: ${path.basename(filePath)}`);
  }
  let offset = 12;
  let fmt: Omit<WavInfo, 'dataBytes'> | null = null;
  while (offset + 8 <= buffer.length) {
    const id = buffer.subarray(offset, offset + 4).toString('ascii');
    const size = buffer.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (body + size > buffer.length) throw new Error('truncated wav chunk');
    if (id === 'fmt ') {
      fmt = {
        audioFormat: buffer.readUInt16LE(body),
        bitsPerSample: buffer.readUInt16LE(body + 14),
        channels: buffer.readUInt16LE(body + 2),
        sampleRate: buffer.readUInt32LE(body + 4),
      };
    } else if (id === 'data') {
      if (fmt === null) throw new Error('wav fmt chunk missing');
      return { ...fmt, dataBytes: size };
    }
    offset = body + size + (size % 2);
  }
  throw new Error('wav data chunk missing');
};

const listEnergyDirs = async (outDir: string): Promise<string[]> => {
  const entries = await readdir(outDir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory() && entry.name.includes('.energy.'))
    .map((entry) => path.join(outDir, entry.name))
    .sort();
};

const expectHandleReused = (
  first: PrepareArtifactHandle | null,
  second: PrepareArtifactHandle | null,
): void => {
  if (first === null || second === null) throw new Error('expected cached artifact handle');
  expect(second.reused).toBe(true);
  expect(second.paramsHash).toBe(first.paramsHash);
  expect(second.dir).toBe(first.dir);
  expect(second.files).toEqual(first.files);
  expect(second.filePath).toBe(first.filePath);
};

const forbidden = async (): Promise<never> => {
  throw new Error('cached rerun must not call media or transcriber work');
};

describe.skipIf(!LIVE)('live pipeline integration', () => {
  it('runs speech_like_60s through prepare, transcribe, analyze and reuses everything', async () => {
    const outDir = await tempDir();
    const prepareProgress: PipelineProgressEvent[] = [];
    const prepared = await prepareAsset(SPEECH, {
      outDir,
      onProgress: (event) => prepareProgress.push(event),
    });

    expect(prepared.probe.video).not.toBeNull();
    expect(prepared.probe.video?.isVfr).toBe(false);
    expect(prepared.probe.audio).toEqual({ sampleRate: 48_000, channels: 2, codec: 'aac' });
    expect(prepared.probe.durationUs).toBeGreaterThan(59_000_000);
    expect(prepared.probe.durationUs).toBeLessThanOrEqual(60_000_000);
    expect(prepared.normalize).toBeNull();
    expect(prepared.probeArtifact.reused).toBe(false);
    const proxy = prepared.proxy;
    const thumbnails = prepared.thumbnails;
    const waveform = prepared.waveform;
    const energy = prepared.energy;
    if (proxy === null || thumbnails === null || waveform === null || energy === null) {
      throw new Error('speech fixture must produce every video and audio artifact');
    }
    for (const handle of [prepared.probeArtifact, proxy, thumbnails, waveform, energy]) {
      expect(handle.reused).toBe(false);
      expect(handle.files.length).toBeGreaterThan(0);
      for (const file of handle.files) {
        expect((await stat(file)).size).toBeGreaterThan(0);
      }
    }

    if (proxy.filePath === null) throw new Error('proxy must be a single file');
    expect(path.basename(proxy.filePath)).toBe('proxy.mp4');
    const proxyProbe = await probe(proxy.filePath);
    expect(proxyProbe.video).toMatchObject({
      fps: prepared.probe.video?.fps,
      height: 720,
      isVfr: false,
    });

    expect(thumbnails.files).toHaveLength(6);
    for (const file of thumbnails.files) {
      expect(path.basename(file)).toMatch(/^t_\d{5}\.jpg$/);
      const bytes = await readFile(file);
      expect(bytes.length).toBeGreaterThan(2);
      expect(bytes[0]).toBe(0xff);
      expect(bytes[1]).toBe(0xd8);
    }

    if (waveform.filePath === null) throw new Error('waveform must be a single file');
    expect(path.basename(waveform.filePath)).toBe('waveform.json');
    const waveformJson = JSON.parse(await readFile(waveform.filePath, 'utf8')) as {
      sampleRate: number;
      levels: { windowMs: number; min: number[]; max: number[] }[];
    };
    expect(waveformJson.sampleRate).toBe(8000);
    expect(waveformJson.levels.map((level) => level.windowMs)).toEqual([10, 100]);
    expect(waveformJson.levels[0]?.min).toHaveLength(Math.ceil(prepared.probe.durationUs / 10_000));
    expect(waveformJson.levels[0]?.min).toHaveLength(waveformJson.levels[0]?.max.length ?? -1);
    expect(waveformJson.levels[1]?.min).toHaveLength(
      Math.ceil(prepared.probe.durationUs / 100_000),
    );

    if (energy.filePath === null) throw new Error('energy must be a single file');
    expect(path.basename(energy.filePath)).toBe('energy.json');
    const energyJson = JSON.parse(await readFile(energy.filePath, 'utf8')) as {
      sampleRate: number;
      windowMs: number;
      values: number[];
    };
    expect(energyJson.sampleRate).toBe(8000);
    expect(energyJson.windowMs).toBe(10);
    expect(energyJson.values).toHaveLength(Math.ceil(prepared.probe.durationUs / 10_000));
    expect(
      energyJson.values.every(
        (value) => Number.isSafeInteger(value) && value >= -1200 && value <= 0,
      ),
    ).toBe(true);
    for (const index of [520, 1220, 2070, 3050, 4060, 5050]) {
      expect(energyJson.values[index]).toBe(-1200);
    }

    const expectedEnergyDir = path.join(
      outDir,
      `${prepared.fingerprint}.energy.${energyParamsHash(prepared.fingerprint)}`,
    );
    expect(energy.dir).toBe(expectedEnergyDir);
    expect(await listEnergyDirs(outDir)).toEqual([expectedEnergyDir]);

    const transcribeProgress: PipelineProgressEvent[] = [];
    const transcribed = await transcribeAsset(SPEECH, outDir, {
      transcriber: new MockTranscriber({ text: MOCK_TEXT }),
      modelLabel: MODEL_LABEL,
      onProgress: (event) => transcribeProgress.push(event),
    });
    expect(transcribed.status).toBe('transcribed');
    expect(transcribed.reused).toBe(false);
    expect(transcribed.assetId).toBe(prepared.assetId);
    expect(transcribed.fingerprint).toBe(prepared.fingerprint);
    expect(transcribed.probe).toEqual(prepared.probe);
    expect(transcribed.transcript.words.map((word) => word.text)).toEqual(MOCK_WORDS);
    expect(transcribed.transcript.sentences).toEqual([]);
    expect(transcribeProgress).toContainEqual({
      stage: 'energy',
      status: 'reused',
      progress: 1,
    });

    const asrAudio = transcribed.asrAudio;
    if (asrAudio === null || asrAudio.filePath === null) {
      throw new Error('transcription must publish asr.wav');
    }
    expect(asrAudio.reused).toBe(false);
    expect(path.basename(asrAudio.filePath)).toBe('asr.wav');
    const asrWav = await readWavInfo(asrAudio.filePath);
    expect(asrWav).toMatchObject({
      audioFormat: 1,
      bitsPerSample: 16,
      channels: 1,
      sampleRate: 16_000,
    });
    expect(asrWav.dataBytes).toBeGreaterThan(0);
    const asrDurationUs = Math.round((asrWav.dataBytes / (16_000 * 2)) * 1_000_000);
    expect(Math.abs(asrDurationUs - prepared.probe.durationUs)).toBeLessThanOrEqual(50_000);

    const chunks = transcribed.chunks;
    if (chunks === null) throw new Error('transcription must publish chunks');
    expect(chunks.reused).toBe(false);
    const chunksJsonPath = path.join(chunks.dir, 'chunks.json');
    expect(chunks.files).toContain(chunksJsonPath);
    const chunksJson = JSON.parse(await readFile(chunksJsonPath, 'utf8')) as {
      chunks: {
        coreEndUs: number;
        coreStartUs: number;
        endUs: number;
        fileName: string;
        startUs: number;
      }[];
    };
    expect(chunksJson.chunks.length).toBeGreaterThanOrEqual(1);
    expect(chunksJson.chunks[0]?.coreStartUs).toBe(0);
    for (const chunk of chunksJson.chunks) {
      expect(chunk.fileName).toMatch(/^asr\.part-\d{3}\.wav$/);
      expect(chunk.endUs).toBeGreaterThan(chunk.startUs);
      expect(chunk.coreStartUs).toBeGreaterThanOrEqual(chunk.startUs);
      expect(chunk.coreEndUs).toBeLessThanOrEqual(chunk.endUs);
      const chunkPath = path.join(chunks.dir, chunk.fileName);
      expect(chunks.files).toContain(chunkPath);
      const chunkWav = await readWavInfo(chunkPath);
      expect(chunkWav).toMatchObject({
        audioFormat: 1,
        bitsPerSample: 16,
        channels: 1,
        sampleRate: 16_000,
      });
      expect(chunkWav.dataBytes).toBeGreaterThan(0);
    }
    const chunksManifest = await readManifest(chunks.dir);
    expect(chunksManifest.dependencies).toContain(energyParamsHash(prepared.fingerprint));
    expect(await listEnergyDirs(outDir)).toEqual([expectedEnergyDir]);

    const transcriptHandle = transcribed.transcriptArtifact;
    if (transcriptHandle.filePath === null) {
      throw new Error('transcript must be a single file');
    }
    expect(transcriptHandle.reused).toBe(false);
    expect(path.basename(transcriptHandle.filePath)).toBe('transcript.json');
    const transcriptRawBeforeAnalyze = await readFile(transcriptHandle.filePath, 'utf8');
    const rawTranscript = JSON.parse(transcriptRawBeforeAnalyze) as { sentences: unknown[] };
    expect(rawTranscript.sentences).toEqual([]);

    const analyzeProgress: PipelineProgressEvent[] = [];
    const analyzed = await analyzeAsset(SPEECH, {
      outDir,
      onProgress: (event) => analyzeProgress.push(event),
    });
    expect(analyzed.status).toBe('analyzed');
    expect(analyzed.reused).toBe(false);
    expect(analyzed.assetId).toBe(prepared.assetId);
    expect(analyzed.fingerprint).toBe(prepared.fingerprint);
    expect(analyzed.transcriptId).toBe(transcribed.transcriptId);
    expect(analyzed.transcriptParamsHash).toBe(transcriptHandle.paramsHash);
    expect(analyzeProgress).toContainEqual({
      stage: 'energy',
      status: 'reused',
      progress: 1,
    });
    expect(analyzed.analysis).toMatchObject({
      durationUs: prepared.probe.durationUs,
      sentences: [
        { firstWord: 0, id: 's001', lastWord: 5 },
        { firstWord: 6, id: 's002', lastWord: 10 },
        { firstWord: 11, id: 's003', lastWord: 15 },
      ],
      fillers: [
        { endWord: 0, level: 'standard', startWord: 0 },
        { endWord: 6, level: 'standard', startWord: 6 },
      ],
      stutters: [
        { endWord: 1, startWord: 1 },
        { endWord: 8, startWord: 8 },
      ],
    });
    expect(analyzed.analysis.silences).toHaveLength(6);
    for (const range of analyzed.analysis.silences) {
      expect(range.startUs).toBeGreaterThanOrEqual(0);
      expect(range.endUs).toBeGreaterThan(range.startUs);
      expect(range.endUs).toBeLessThanOrEqual(prepared.probe.durationUs);
    }
    for (const center of SILENCE_CENTERS_US) {
      expect(
        analyzed.analysis.silences.some((range) => range.startUs <= center && center < range.endUs),
      ).toBe(true);
    }
    const analysisHandle = analyzed.analysisArtifact;
    if (analysisHandle.filePath === null) throw new Error('analysis must be a single file');
    expect(analysisHandle.reused).toBe(false);
    expect(path.basename(analysisHandle.filePath)).toBe('analysis.json');
    const analysisRaw = await readFile(analysisHandle.filePath, 'utf8');
    expect(JSON.parse(analysisRaw)).toEqual(analyzed.analysis);
    const analysisManifest = await readManifest(analysisHandle.dir);
    expect(analysisManifest.dependencies).toContain(energyParamsHash(prepared.fingerprint));
    expect(analysisManifest.dependencies).toContain(transcriptHandle.paramsHash);
    expect(await readFile(transcriptHandle.filePath, 'utf8')).toBe(transcriptRawBeforeAnalyze);
    expect(await listEnergyDirs(outDir)).toEqual([expectedEnergyDir]);

    const beforeRerun = await snapshotDir(outDir);
    expect(Object.keys(beforeRerun).length).toBeGreaterThan(0);

    const prepareRerun = await prepareAsset(SPEECH, {
      outDir,
      assetFingerprint: prepared.fingerprint,
      fingerprint: forbidden,
      probe: forbidden,
      normalizeCfr: forbidden,
      makeProxy: forbidden,
      makeThumbnails: forbidden,
      makeWaveform: forbidden,
      computeEnergyMap: forbidden,
    });
    expect(prepareRerun.assetId).toBe(prepared.assetId);
    expect(prepareRerun.fingerprint).toBe(prepared.fingerprint);
    expect(prepareRerun.probe).toEqual(prepared.probe);
    expect(prepareRerun.normalize).toBeNull();
    expectHandleReused(prepared.probeArtifact, prepareRerun.probeArtifact);
    expectHandleReused(prepared.proxy, prepareRerun.proxy);
    expectHandleReused(prepared.thumbnails, prepareRerun.thumbnails);
    expectHandleReused(prepared.waveform, prepareRerun.waveform);
    expectHandleReused(prepared.energy, prepareRerun.energy);

    const transcribeRerun = await transcribeAsset(SPEECH, outDir, {
      transcriber: { id: 'mock', transcribe: forbidden },
      modelLabel: MODEL_LABEL,
      fingerprint: async () => prepared.fingerprint,
      probe: forbidden,
      extractAsrAudio: forbidden,
      computeEnergyMap: forbidden,
      splitAudio: forbidden,
    });
    expect(transcribeRerun.status).toBe('reused');
    expect(transcribeRerun.reused).toBe(true);
    expect(transcribeRerun.probe).toBeNull();
    expect(transcribeRerun.asrAudio).toBeNull();
    expect(transcribeRerun.chunks).toBeNull();
    expect(transcribeRerun.transcriptId).toBe(transcribed.transcriptId);
    expect(transcribeRerun.transcript).toEqual(transcribed.transcript);
    expect(transcribeRerun.transcriptArtifact).toMatchObject({
      dir: transcriptHandle.dir,
      paramsHash: transcriptHandle.paramsHash,
      reused: true,
      files: transcriptHandle.files,
      filePath: transcriptHandle.filePath,
    });

    const analyzeRerun = await analyzeAsset(SPEECH, {
      outDir,
      assetFingerprint: prepared.fingerprint,
      fingerprint: forbidden,
      probe: forbidden,
      computeEnergyMap: forbidden,
    });
    expect(analyzeRerun.status).toBe('reused');
    expect(analyzeRerun.reused).toBe(true);
    expect(analyzeRerun.analysis).toEqual(analyzed.analysis);
    expect(analyzeRerun.analysisArtifact).toMatchObject({
      dir: analysisHandle.dir,
      paramsHash: analysisHandle.paramsHash,
      reused: true,
      files: analysisHandle.files,
      filePath: analysisHandle.filePath,
    });

    expect(await snapshotDir(outDir)).toEqual(beforeRerun);
    expect(await readFile(transcriptHandle.filePath, 'utf8')).toBe(transcriptRawBeforeAnalyze);
    expect(await readFile(analysisHandle.filePath, 'utf8')).toBe(analysisRaw);
    expect(await listEnergyDirs(outDir)).toEqual([expectedEnergyDir]);
    const topEntries = await readdir(outDir);
    expect(topEntries.some((name) => name.startsWith('.tmp-'))).toBe(false);
  }, 120_000);

  it('normalizes vfr_30s once and feeds derived CFR probe to proxy and thumbnails', async () => {
    const outDir = await tempDir();
    let proxyCall: { sourcePath: string; probe: ProbeResult | undefined } | undefined;
    let thumbnailsCall: { sourcePath: string; probe: ProbeResult | undefined } | undefined;
    const prepared = await prepareAsset(VFR, {
      outDir,
      makeProxy: async (sourcePath, outPath, options) => {
        proxyCall = { sourcePath, probe: options?.probe };
        return makeProxy(sourcePath, outPath, options);
      },
      makeThumbnails: async (sourcePath, targetDir, options) => {
        thumbnailsCall = { sourcePath, probe: options?.probe };
        return makeThumbnails(sourcePath, targetDir, options);
      },
    });

    const sourceVideo = prepared.probe.video;
    if (sourceVideo === null) throw new Error('vfr_30s must have a video stream');
    expect(sourceVideo.isVfr).toBe(true);
    expect(prepared.probe.audio).toBeNull();

    const normalize = prepared.normalize;
    if (normalize === null || normalize.filePath === null) {
      throw new Error('vfr_30s must publish normalized.mp4');
    }
    expect(normalize.reused).toBe(false);
    expect(path.basename(normalize.filePath)).toBe('normalized.mp4');
    expect((await stat(normalize.filePath)).size).toBeGreaterThan(0);
    const normalizedProbe = await probe(normalize.filePath);
    expect(normalizedProbe.video).toMatchObject({
      codec: 'h264',
      fps: { num: 30, den: 1 },
      height: 720,
      isVfr: false,
      pixFmt: 'yuv420p',
      rotationDeg: 0,
      width: 1280,
    });
    expect(normalizedProbe.audio).toBeNull();
    expect(Math.abs(normalizedProbe.durationUs - 30_000_000)).toBeLessThanOrEqual(33_333);

    const expectedVideoProbe: ProbeResult = {
      ...prepared.probe,
      video: {
        ...sourceVideo,
        codec: 'h264',
        fps: { num: 30, den: 1 },
        isVfr: false,
        pixFmt: 'yuv420p',
        rotationDeg: 0,
      },
    };
    expect(proxyCall?.sourcePath).toBe(normalize.filePath);
    expect(thumbnailsCall?.sourcePath).toBe(normalize.filePath);
    expect(proxyCall?.probe).toEqual(expectedVideoProbe);
    expect(thumbnailsCall?.probe).toEqual(expectedVideoProbe);

    const proxy = prepared.proxy;
    if (proxy === null || proxy.filePath === null) {
      throw new Error('vfr_30s must publish proxy.mp4');
    }
    expect(proxy.reused).toBe(false);
    expect(path.basename(proxy.filePath)).toBe('proxy.mp4');
    expect((await stat(proxy.filePath)).size).toBeGreaterThan(0);
    const proxyProbe = await probe(proxy.filePath);
    expect(proxyProbe.video).toMatchObject({
      fps: { num: 30, den: 1 },
      isVfr: false,
    });
    expect(proxyProbe.video?.height).toBeLessThanOrEqual(720);
    const normalizeHash = normalize.paramsHash;
    expect((await readManifest(proxy.dir)).dependencies).toContain(normalizeHash);

    const thumbnails = prepared.thumbnails;
    if (thumbnails === null) throw new Error('vfr_30s must publish thumbnails');
    expect(thumbnails.reused).toBe(false);
    expect(thumbnails.files.length).toBeGreaterThan(0);
    for (const file of thumbnails.files) {
      expect(path.basename(file)).toMatch(/^t_\d{5}\.jpg$/);
      const bytes = await readFile(file);
      expect(bytes.length).toBeGreaterThan(2);
      expect(bytes[0]).toBe(0xff);
      expect(bytes[1]).toBe(0xd8);
    }
    expect((await readManifest(thumbnails.dir)).dependencies).toContain(normalizeHash);

    expect(prepared.waveform).toBeNull();
    expect(prepared.energy).toBeNull();
    expect((await readdir(normalize.dir)).sort()).toEqual(['manifest.json', 'normalized.mp4']);
    expect((await readdir(proxy.dir)).sort()).toEqual(['manifest.json', 'proxy.mp4']);
    expect((await readdir(thumbnails.dir)).sort()).toEqual(
      ['manifest.json', ...thumbnails.files.map((file) => path.basename(file))].sort(),
    );
    const topEntries = await readdir(outDir);
    expect(topEntries.some((name) => name.startsWith('.tmp-'))).toBe(false);
    for (const entry of topEntries) {
      const childEntries = await readdir(path.join(outDir, entry));
      expect(childEntries.some((name) => name.startsWith('.tmp') || name.startsWith('.ave-'))).toBe(
        false,
      );
    }
  }, 120_000);
});
