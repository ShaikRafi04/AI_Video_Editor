import { createReadStream, createWriteStream } from 'node:fs';
import { open, readdir, rename, rm, stat, writeFile, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { AveError } from '@ave/schema';
import { computeEnergyMap, type EnergyMap } from './audio-analysis.js';
import type { ProbeResult } from './probe.js';

/** One planned audio chunk, in integer microseconds. */
export interface AudioChunkPlan {
  /** Chunk start, including any fallback overlap before the core range. */
  startUs: number;
  /** Chunk end, including any fallback overlap after the core range. */
  endUs: number;
  /** Start of the non-overlapping core assigned to this chunk. */
  coreStartUs: number;
  /** End of the non-overlapping core assigned to this chunk. */
  coreEndUs: number;
}

/** A published chunk WAV file and its planned ranges. */
export interface SplitAudioChunk extends AudioChunkPlan {
  /** Absolute or caller-relative path of the published chunk. */
  path: string;
}

/** Options for {@link planAudioChunks} and {@link splitAudio}. */
export interface SplitAudioOptions {
  /** Maximum chunk file size including the canonical 44-byte WAV header. */
  maxBytes?: number;
  /** Maximum chunk duration; omitted means no duration ceiling. */
  maxDurationUs?: number;
  /** Energy-map threshold in dBFS; windows at or below it qualify as silence. */
  silenceThresholdDb?: number;
  /** Minimum qualifying silence run length in milliseconds. */
  minSilenceMs?: number;
  /** Window ending at each byte/duration ceiling searched for a cut. */
  searchWindowMs?: number;
  /** Maximum overlap applied on each side of a non-silence hard cut. */
  fallbackOverlapMs?: number;
  /** Minimum core chunk duration in milliseconds. */
  minChunkMs?: number;
  /** Reuses a 10 ms energy map and skips the FFmpeg decode. */
  energyMap?: EnergyMap;
  signal?: AbortSignal;
  /** Receives 0, 0.5 after the energy map, monotonic values below 1, then 1. */
  onProgress?: (progress: number) => void;
  /** Absolute FFmpeg path; defaults to the pinned repository binary. */
  ffmpegPath?: string;
  /** Receives the spawned FFmpeg pid; useful for cancellation registries and tests. */
  onSpawn?: (pid: number) => void;
}

const WAV_HEADER_BYTES = 44;
const SAMPLE_RATE = 16_000;
const CHANNELS = 1;
const BITS_PER_SAMPLE = 16;
const BYTES_PER_SAMPLE = 2;
const BYTES_PER_SECOND = SAMPLE_RATE * CHANNELS * BYTES_PER_SAMPLE;
const WINDOW_US = 10_000;
const WINDOW_BYTES = 320;
const DEFAULT_MAX_BYTES = 24_000_000;
const DEFAULT_SILENCE_THRESHOLD_DB = -35;
const DEFAULT_MIN_SILENCE_MS = 300;
const DEFAULT_SEARCH_WINDOW_MS = 3_000;
const DEFAULT_FALLBACK_OVERLAP_MS = 250;
const DEFAULT_MIN_CHUNK_MS = 1_000;
const CLEANUP_ATTEMPTS = 3;
const CLEANUP_RETRY_MS = 50;
const MAX_RUN_PROGRESS = 0.99;
const MAX_WAV_BYTES = 0xffff_ffff;

interface ResolvedSplitOptions {
  maxBytes: number;
  maxDurationUs: number;
  silenceThresholdDb: number;
  minSilenceWindows: number;
  searchWindowWindows: number;
  fallbackOverlapUs: number;
  minChunkUs: number;
  minChunkWindows: number;
  energyMap: EnergyMap | undefined;
}

interface InternalChunk extends AudioChunkPlan {
  fallbackCut: boolean;
}

interface AsrWav {
  dataOffset: number;
  dataBytes: number;
  durationUs: number;
}

/**
 * Plan deterministic chunk ranges for an ASR WAV duration. Cuts land on 10 ms
 * windows: the latest qualifying silence run is cut at its midpoint, otherwise
 * the lowest-energy window is used with up to `fallbackOverlapMs` overlap on
 * each side. Every chunk, including overlap, stays within `maxBytes` and
 * `maxDurationUs`; cores are contiguous and cover `0..durationUs`.
 *
 * A missing energy map is treated as all silent so the pure planner remains
 * deterministic; {@link splitAudio} always supplies a real or computed map.
 */
export function planAudioChunks(
  durationUs: number,
  options: SplitAudioOptions = {},
): AudioChunkPlan[] {
  const resolved = resolveSplitOptions(options);
  if (!Number.isSafeInteger(durationUs) || durationUs <= 0) {
    throw invalidOptions();
  }
  const windowCount = Math.ceil(durationUs / WINDOW_US);
  const values = resolveEnergyValues(resolved.energyMap, windowCount);
  const maxPayloadBytes = resolved.maxBytes - WAV_HEADER_BYTES;
  if (bytesForDuration(durationUs) <= maxPayloadBytes && durationUs <= resolved.maxDurationUs) {
    const single = { startUs: 0, endUs: durationUs, coreStartUs: 0, coreEndUs: durationUs };
    return [single];
  }

  const cores: InternalChunk[] = [];
  let coreStartUs = 0;
  while (coreStartUs < durationUs) {
    const remainingUs = durationUs - coreStartUs;
    if (remainingUs <= resolved.maxDurationUs && bytesForDuration(remainingUs) <= maxPayloadBytes) {
      cores.push(coreChunk(coreStartUs, durationUs, false));
      break;
    }
    const ceilingUs = Math.min(
      durationUs,
      coreStartUs + resolved.maxDurationUs,
      coreStartUs + durationForBytes(maxPayloadBytes),
    );
    const ceilingIndex = Math.floor(ceilingUs / WINDOW_US);
    const coreStartIndex = Math.floor(coreStartUs / WINDOW_US);
    const minCutIndex = coreStartIndex + resolved.minChunkWindows;
    if (minCutIndex > ceilingIndex) throw invalidOptions();
    const searchStartIndex = Math.max(minCutIndex, ceilingIndex - resolved.searchWindowWindows);
    let cutIndex: number;
    let fallbackCut: boolean;
    if (searchStartIndex >= ceilingIndex) {
      cutIndex = minCutIndex;
      fallbackCut = true;
    } else {
      const silenceIndex = findSilenceCut(
        values,
        searchStartIndex,
        ceilingIndex,
        resolved.minSilenceWindows,
        resolved.silenceThresholdDb * 10,
      );
      fallbackCut = silenceIndex === undefined;
      cutIndex = silenceIndex ?? findLowestEnergyIndex(values, searchStartIndex, ceilingIndex);
    }
    const cutUs = cutIndex * WINDOW_US;
    if (!(cutUs > coreStartUs && cutUs < durationUs && cutUs <= ceilingUs)) {
      throw invalidOptions();
    }
    cores.push(coreChunk(coreStartUs, cutUs, fallbackCut));
    coreStartUs = cutUs;
  }
  const plans = applyFallbackOverlaps(cores, resolved, durationUs);
  assertPlan(plans, durationUs, resolved);
  return plans.map(({ startUs, endUs, coreStartUs, coreEndUs }) => ({
    startUs,
    endUs,
    coreStartUs,
    coreEndUs,
  }));
}

/**
 * Split a mono 16 kHz 16-bit PCM WAV at planned silence or low-energy points.
 * The output directory must already exist. Chunks are written as
 * `<stem>.part-NNN.wav.tmp`, all verified, then atomically renamed to
 * `<stem>.part-NNN.wav`. On error or abort every temp and newly published
 * chunk from this run is removed without masking the original error.
 */
export async function splitAudio(
  wavPath: string,
  outDir: string,
  options: SplitAudioOptions = {},
): Promise<SplitAudioChunk[]> {
  const { signal, onProgress } = options;
  if (isAborted(signal)) throw cancelled();
  const resolved = resolveSplitOptions(options);
  if (wavPath.trim() === '') throw internal('source path missing');
  if (outDir.trim() === '') throw internal('output directory missing');
  const outputInfo = await stat(outDir).catch(() => null);
  if (outputInfo?.isDirectory() !== true) throw internal('output directory missing');
  const sourceInfo = await stat(wavPath).catch(() => null);
  if (sourceInfo?.isFile() !== true) {
    throw new AveError('E_MEDIA_MISSING', 'The source file could not be found.');
  }
  const wav = await parseAsrWav(wavPath);
  let lastProgress = -1;
  const emitProgress = (value: number): void => {
    const capped = Math.min(MAX_RUN_PROGRESS, Math.max(0, value));
    if (capped <= lastProgress) return;
    lastProgress = capped;
    onProgress?.(capped);
  };
  emitProgress(0);
  if (isAborted(signal)) throw cancelled();
  const energyMap =
    resolved.energyMap ??
    (await computeEnergyMap(wavPath, {
      probe: syntheticProbe(wav.durationUs),
      ...(options.ffmpegPath === undefined ? {} : { ffmpegPath: options.ffmpegPath }),
      ...(signal === undefined ? {} : { signal }),
      ...(options.onSpawn === undefined ? {} : { onSpawn: options.onSpawn }),
    }));
  if (isAborted(signal)) throw cancelled();
  emitProgress(0.5);
  const plans = planAudioChunks(wav.durationUs, { ...options, energyMap });
  const stem = path.parse(wavPath).name;
  const tempPaths: string[] = [];
  const finalPaths: string[] = [];
  const published: string[] = [];
  try {
    for (const [index, plan] of plans.entries()) {
      if (isAborted(signal)) throw cancelled();
      const startByte = byteOffset(plan.startUs);
      const endByte =
        index === plans.length - 1
          ? wav.dataBytes
          : Math.min(wav.dataBytes, byteOffset(plan.endUs));
      if (endByte <= startByte) throw internal('invalid split plan');
      const tempPath = path.join(outDir, `${stem}.part-${partNumber(index)}.wav.tmp`);
      const finalPath = path.join(outDir, `${stem}.part-${partNumber(index)}.wav`);
      tempPaths.push(tempPath);
      finalPaths.push(finalPath);
      await writeChunk(
        wavPath,
        wav.dataOffset + startByte,
        wav.dataOffset + endByte - 1,
        tempPath,
        signal,
      );
      const tempInfo = await stat(tempPath);
      if (tempInfo.size > resolved.maxBytes) throw internal('chunk exceeds limit');
      emitProgress(0.5 + (0.4 * (index + 1)) / plans.length);
    }
    for (const [index, tempPath] of tempPaths.entries()) {
      if (isAborted(signal)) throw cancelled();
      const finalPath = finalPaths[index];
      if (finalPath === undefined) throw internal('invalid split plan');
      await rename(tempPath, finalPath);
      published.push(finalPath);
      emitProgress(0.9 + (0.09 * (index + 1)) / tempPaths.length);
    }
    await removeStaleParts(outDir, stem, new Set(finalPaths.map((item) => path.basename(item))));
    lastProgress = 1;
    onProgress?.(1);
    return plans.map((plan, index) => {
      const finalPath = finalPaths[index];
      if (finalPath === undefined) throw internal('invalid split plan');
      return { ...plan, path: finalPath };
    });
  } catch (error) {
    await Promise.all([...tempPaths, ...published].map((item) => removeFile(item)));
    throw mapSplitError(error, signal);
  }
}

function resolveSplitOptions(options: SplitAudioOptions): ResolvedSplitOptions {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes <= WAV_HEADER_BYTES + WINDOW_BYTES ||
    maxBytes > MAX_WAV_BYTES
  ) {
    throw invalidOptions();
  }
  const maxDurationUs = options.maxDurationUs ?? Number.POSITIVE_INFINITY;
  if (
    options.maxDurationUs !== undefined &&
    (!Number.isSafeInteger(options.maxDurationUs) || options.maxDurationUs <= 0)
  ) {
    throw invalidOptions();
  }
  const silenceThresholdDb = options.silenceThresholdDb ?? DEFAULT_SILENCE_THRESHOLD_DB;
  if (!Number.isFinite(silenceThresholdDb) || silenceThresholdDb > 0) throw invalidOptions();
  const minSilenceMs = options.minSilenceMs ?? DEFAULT_MIN_SILENCE_MS;
  if (!Number.isSafeInteger(minSilenceMs) || minSilenceMs <= 0) throw invalidOptions();
  const searchWindowMs = options.searchWindowMs ?? DEFAULT_SEARCH_WINDOW_MS;
  if (!Number.isSafeInteger(searchWindowMs) || searchWindowMs <= 0) throw invalidOptions();
  const fallbackOverlapMs = options.fallbackOverlapMs ?? DEFAULT_FALLBACK_OVERLAP_MS;
  if (!Number.isSafeInteger(fallbackOverlapMs) || fallbackOverlapMs < 0) throw invalidOptions();
  const minChunkMs = options.minChunkMs ?? DEFAULT_MIN_CHUNK_MS;
  if (!Number.isSafeInteger(minChunkMs) || minChunkMs <= 0) throw invalidOptions();
  const minChunkUs = minChunkMs * 1000;
  if (!Number.isSafeInteger(minChunkUs)) throw invalidOptions();
  if (options.energyMap !== undefined) validateEnergyMap(options.energyMap);
  return {
    maxBytes,
    maxDurationUs,
    silenceThresholdDb,
    minSilenceWindows: Math.ceil(minSilenceMs / 10),
    searchWindowWindows: Math.max(1, Math.ceil(searchWindowMs / 10)),
    fallbackOverlapUs: Math.floor(fallbackOverlapMs / 10) * WINDOW_US,
    minChunkUs,
    minChunkWindows: Math.ceil(minChunkUs / WINDOW_US),
    energyMap: options.energyMap,
  };
}

function validateEnergyMap(energyMap: EnergyMap): void {
  const candidate = energyMap as unknown as {
    sampleRate?: unknown;
    windowMs?: unknown;
    values?: unknown;
  };
  if (
    candidate.sampleRate !== 8000 ||
    candidate.windowMs !== 10 ||
    !Array.isArray(candidate.values) ||
    !candidate.values.every(
      (value: unknown) =>
        typeof value === 'number' && Number.isSafeInteger(value) && value >= -1200 && value <= 0,
    )
  ) {
    throw invalidEnergyMap();
  }
}

function resolveEnergyValues(
  energyMap: EnergyMap | undefined,
  windowCount: number,
): readonly number[] {
  if (energyMap === undefined) return new Array<number>(windowCount).fill(-1200);
  if (energyMap.values.length !== windowCount) throw invalidEnergyMap();
  return energyMap.values;
}

function coreChunk(startUs: number, endUs: number, fallbackCut: boolean): InternalChunk {
  return {
    startUs,
    endUs,
    coreStartUs: startUs,
    coreEndUs: endUs,
    fallbackCut,
  };
}

function findSilenceCut(
  values: readonly number[],
  startIndex: number,
  endIndex: number,
  minSilenceWindows: number,
  thresholdTenths: number,
): number | undefined {
  let runStart = -1;
  let latest: number | undefined;
  for (let index = startIndex; index < endIndex; index += 1) {
    const silent = (values[index] ?? 0) <= thresholdTenths;
    if (silent) {
      if (runStart < 0) runStart = index;
      continue;
    }
    if (runStart >= 0) {
      latest = finishSilenceRun(runStart, index, minSilenceWindows, latest);
      runStart = -1;
    }
  }
  if (runStart >= 0) {
    latest = finishSilenceRun(runStart, endIndex, minSilenceWindows, latest);
  }
  return latest;
}

function finishSilenceRun(
  runStart: number,
  runEnd: number,
  minSilenceWindows: number,
  latest: number | undefined,
): number | undefined {
  if (runEnd - runStart < minSilenceWindows) return latest;
  return runStart + Math.floor((runEnd - runStart) / 2);
}

function findLowestEnergyIndex(
  values: readonly number[],
  startIndex: number,
  endIndex: number,
): number {
  let bestIndex = startIndex;
  let bestValue = values[startIndex] ?? 0;
  for (let index = startIndex + 1; index < endIndex; index += 1) {
    const value = values[index] ?? 0;
    if (value <= bestValue) {
      bestIndex = index;
      bestValue = value;
    }
  }
  return bestIndex;
}

function applyFallbackOverlaps(
  cores: readonly InternalChunk[],
  resolved: ResolvedSplitOptions,
  durationUs: number,
): AudioChunkPlan[] {
  const plans = cores.map((core) => ({
    startUs: core.coreStartUs,
    endUs: core.coreEndUs,
    coreStartUs: core.coreStartUs,
    coreEndUs: core.coreEndUs,
    fallbackCut: core.fallbackCut,
  }));
  const maxPayloadBytes = resolved.maxBytes - WAV_HEADER_BYTES;
  for (let index = 0; index < plans.length - 1; index += 1) {
    const previous = plans[index];
    const next = plans[index + 1];
    if (previous === undefined || next === undefined || !previous.fallbackCut) continue;
    const previousCoreLength = previous.coreEndUs - previous.coreStartUs;
    const nextCoreLength = next.coreEndUs - next.coreStartUs;
    const desired = Math.min(resolved.fallbackOverlapUs, previousCoreLength, nextCoreLength);
    const extraBytes = maxPayloadBytes - bytesForDuration(previousCoreLength);
    const extraDuration = resolved.maxDurationUs - previousCoreLength;
    const afterUs = alignDown(
      Math.min(desired, durationForBytes(extraBytes), extraDuration),
      WINDOW_US,
    );
    if (afterUs > 0) {
      previous.endUs = Math.min(durationUs, previous.coreEndUs + afterUs);
    }
  }
  for (let index = 1; index < plans.length; index += 1) {
    const previous = plans[index - 1];
    const chunk = plans[index];
    if (previous === undefined || chunk === undefined || !previous.fallbackCut) continue;
    const previousCoreLength = previous.coreEndUs - previous.coreStartUs;
    const coreLength = chunk.coreEndUs - chunk.coreStartUs;
    const finalLength = chunk.endUs - chunk.coreStartUs;
    const desired = Math.min(
      resolved.fallbackOverlapUs,
      previousCoreLength,
      coreLength,
      chunk.coreStartUs,
    );
    const extraBytes = maxPayloadBytes - bytesForDuration(finalLength);
    const extraDuration = resolved.maxDurationUs - finalLength;
    const beforeUs = alignDown(
      Math.min(desired, durationForBytes(extraBytes), extraDuration),
      WINDOW_US,
    );
    if (beforeUs > 0) chunk.startUs = chunk.coreStartUs - beforeUs;
  }
  return plans;
}

function assertPlan(
  plans: readonly AudioChunkPlan[],
  durationUs: number,
  resolved: ResolvedSplitOptions,
): void {
  if (plans.length === 0) throw invalidOptions();
  if (plans[0]?.coreStartUs !== 0 || plans.at(-1)?.coreEndUs !== durationUs) {
    throw invalidOptions();
  }
  let expectedCoreStartUs = 0;
  for (const plan of plans) {
    if (plan.coreStartUs !== expectedCoreStartUs || plan.coreEndUs <= plan.coreStartUs) {
      throw invalidOptions();
    }
    if (plan.startUs > plan.coreStartUs || plan.endUs < plan.coreEndUs) throw invalidOptions();
    if (plan.startUs < 0 || plan.endUs > durationUs) throw invalidOptions();
    if (bytesForDuration(plan.endUs - plan.startUs) + WAV_HEADER_BYTES > resolved.maxBytes) {
      throw invalidOptions();
    }
    if (plan.endUs - plan.startUs > resolved.maxDurationUs) throw invalidOptions();
    expectedCoreStartUs = plan.coreEndUs;
  }
  if (expectedCoreStartUs !== durationUs) throw invalidOptions();
}

async function parseAsrWav(filePath: string): Promise<AsrWav> {
  const handle = await open(filePath, 'r');
  try {
    const fileSize = (await handle.stat()).size;
    if (fileSize < 12) throw invalidWav();
    const riff = Buffer.alloc(12);
    await readExactly(handle, riff, 12, 0);
    if (riff.toString('ascii', 0, 4) !== 'RIFF' || riff.toString('ascii', 8, 12) !== 'WAVE') {
      throw invalidWav();
    }
    let offset = 12;
    let sawFmt = false;
    while (offset + 8 <= fileSize) {
      const header = Buffer.alloc(8);
      await readExactly(handle, header, 8, offset);
      const id = header.toString('ascii', 0, 4);
      const size = header.readUInt32LE(4);
      const body = offset + 8;
      if (body + size > fileSize) throw invalidWav();
      if (id === 'fmt ') {
        if (size < 16) throw invalidWav();
        const fmt = Buffer.alloc(16);
        await readExactly(handle, fmt, 16, body);
        validateFmt(fmt);
        sawFmt = true;
      } else if (id === 'data') {
        if (!sawFmt) throw invalidWav();
        if (size === 0) throw unsupported('no audio duration');
        if (size % 2 !== 0) throw invalidWav();
        return {
          dataOffset: body,
          dataBytes: size,
          durationUs: Math.floor((size * 1_000_000) / BYTES_PER_SECOND),
        };
      }
      offset = body + size + (size % 2);
    }
    throw invalidWav();
  } finally {
    await handle.close();
  }
}

function validateFmt(fmt: Buffer): void {
  const audioFormat = fmt.readUInt16LE(0);
  const channels = fmt.readUInt16LE(2);
  const sampleRate = fmt.readUInt32LE(4);
  const bitsPerSample = fmt.readUInt16LE(14);
  if (
    audioFormat !== 1 ||
    channels !== CHANNELS ||
    sampleRate !== SAMPLE_RATE ||
    bitsPerSample !== BITS_PER_SAMPLE
  ) {
    throw unsupported('unsupported asr wav');
  }
}

async function readExactly(
  handle: FileHandle,
  buffer: Buffer,
  length: number,
  position: number,
): Promise<void> {
  let total = 0;
  while (total < length) {
    const { bytesRead } = await handle.read(buffer, total, length - total, position + total);
    if (bytesRead <= 0) throw invalidWav();
    total += bytesRead;
  }
}

function syntheticProbe(durationUs: number): ProbeResult {
  return {
    container: 'wav',
    durationUs,
    video: null,
    audio: { sampleRate: SAMPLE_RATE, channels: CHANNELS, codec: 'pcm_s16le' },
    warnings: [],
  };
}

async function writeChunk(
  sourcePath: string,
  start: number,
  end: number,
  tempPath: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  await writeFile(tempPath, wavHeader(end - start + 1));
  const source = createReadStream(sourcePath, { start, end });
  const destination = createWriteStream(tempPath, { flags: 'a' });
  if (signal === undefined) {
    await pipeline(source, destination);
  } else {
    await pipeline(source, destination, { signal });
  }
}

function wavHeader(dataSize: number): Buffer {
  const header = Buffer.alloc(WAV_HEADER_BYTES);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataSize, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(CHANNELS, 22);
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(BYTES_PER_SECOND, 28);
  header.writeUInt16LE(CHANNELS * BYTES_PER_SAMPLE, 32);
  header.writeUInt16LE(BITS_PER_SAMPLE, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataSize, 40);
  return header;
}

function partNumber(index: number): string {
  return String(index + 1).padStart(3, '0');
}

async function removeStaleParts(
  outDir: string,
  stem: string,
  keep: ReadonlySet<string>,
): Promise<void> {
  const pattern = new RegExp(`^${escapeRegExp(stem)}\\.part-\\d{3,}\\.wav$`);
  try {
    for (const entry of await readdir(outDir, { withFileTypes: true })) {
      if (!entry.isFile() || !pattern.test(entry.name) || keep.has(entry.name)) continue;
      await removeFile(path.join(outDir, entry.name));
    }
  } catch {
    return;
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function removeFile(filePath: string): Promise<void> {
  for (let attempt = 1; attempt <= CLEANUP_ATTEMPTS; attempt += 1) {
    try {
      await rm(filePath, { force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if ((code !== 'EPERM' && code !== 'EBUSY') || attempt === CLEANUP_ATTEMPTS) return;
      await delay(CLEANUP_RETRY_MS);
    }
  }
}

function mapSplitError(error: unknown, signal: AbortSignal | undefined): AveError {
  if (isAborted(signal)) return cancelled();
  if (error instanceof AveError) return error;
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === 'ENOSPC') {
    return new AveError('E_DISK_SPACE', 'Not enough free space on the disk.', {
      reason: 'disk full',
      cause: error,
    });
  }
  if (code === 'ENOENT') {
    return new AveError('E_MEDIA_MISSING', 'The source file could not be found.', { cause: error });
  }
  return new AveError('E_INTERNAL', 'The audio could not be split.', {
    reason: 'write failed',
    cause: error,
  });
}

function bytesForDuration(durationUs: number): number {
  return Math.ceil((durationUs * BYTES_PER_SECOND) / 1_000_000);
}

function durationForBytes(bytes: number): number {
  return bytes <= 0 ? 0 : Math.floor((bytes * 1_000_000) / BYTES_PER_SECOND);
}

function byteOffset(durationUs: number): number {
  return Math.floor((durationUs * BYTES_PER_SECOND) / 1_000_000);
}

function alignDown(value: number, unit: number): number {
  return value <= 0 ? 0 : Math.floor(value / unit) * unit;
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function invalidOptions(): AveError {
  return new AveError('E_INTERNAL', 'The audio split options are invalid.', {
    reason: 'invalid split options',
  });
}

function invalidEnergyMap(): AveError {
  return new AveError('E_INTERNAL', 'The energy map is invalid.', {
    reason: 'invalid energy map',
  });
}

function invalidWav(): AveError {
  return unsupported('invalid asr wav');
}

function internal(reason: string): AveError {
  return new AveError('E_INTERNAL', 'The audio could not be split.', { reason });
}

function unsupported(reason: string): AveError {
  return new AveError('E_MEDIA_UNSUPPORTED', 'This file cannot be edited yet.', { reason });
}

function cancelled(): AveError {
  return new AveError('E_CANCELLED', 'Audio splitting was cancelled.');
}
