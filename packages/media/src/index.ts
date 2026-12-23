export const PACKAGE_NAME = '@ave/media';

export { generateAss, generateSrt } from './ass.js';
export { resolveFfmpegPath, resolveFfprobePath } from './binaries.js';
export type { BinaryPathOptions, FfmpegPathOptions, FfprobePathOptions } from './binaries.js';
export { fingerprint, fullHash } from './fingerprint.js';
export type { FullHashOptions } from './fingerprint.js';
export { probe, ProbeResultSchema } from './probe.js';
export type {
  ProbeAudioStream,
  ProbeOptions,
  ProbeResult,
  ProbeVideoStream,
  RotationDeg,
} from './probe.js';
export {
  buildKillCommand,
  createProgressParser,
  killTree,
  runBinaryStream,
  runProcess,
} from './process.js';
export type {
  BinaryStreamOptions,
  KillCommand,
  KillTreeOptions,
  ProcessOptions,
  ProcessResult,
} from './process.js';
export { PcmAnalyzer, energyValue, normalizeSample } from './pcm.js';
export type { PcmWindowStats } from './pcm.js';
export { assertProxyMatches, buildProxyArgs, makeProxy } from './proxy.js';
export type { MakeProxyOptions, ProxyPaths } from './proxy.js';
export {
  assertNormalizedCfr,
  buildNormalizeCfrArgs,
  mapNormalizeCfrFailure,
  normalizeCfr,
  selectTargetFps,
} from './normalize.js';
export type { NormalizeCfrOptions, NormalizeCfrPaths, NormalizeCfrResult } from './normalize.js';
export { buildThumbnailArgs, makeThumbnails, planThumbnails } from './thumbnails.js';
export type {
  MakeThumbnailsOptions,
  Thumbnail,
  ThumbnailPaths,
  ThumbnailPlan,
} from './thumbnails.js';
export {
  buildWaveformArgs,
  computeEnergyMap,
  makeWaveform,
  serializeWaveform,
} from './audio-analysis.js';
export type { AudioAnalysisOptions, EnergyMap, Waveform, WaveformLevel } from './audio-analysis.js';
export { buildAsrAudioArgs, extractAsrAudio } from './audio.js';
export type { ExtractAsrAudioOptions } from './audio.js';
export { planAudioChunks, splitAudio } from './split-audio.js';
export type { AudioChunkPlan, SplitAudioChunk, SplitAudioOptions } from './split-audio.js';
export { silenceRanges } from './analysis/index.js';
export type { SilenceRange, SilenceRangeOptions } from './analysis/index.js';
