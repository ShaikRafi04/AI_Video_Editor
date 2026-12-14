export const PACKAGE_NAME = '@ave/media';

export { resolveFfprobePath } from './binaries.js';
export type { FfprobePathOptions } from './binaries.js';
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
