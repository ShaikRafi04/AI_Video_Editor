export const PACKAGE_NAME = '@ave/asr';

export { resolveWhisperCppPath, type WhisperCppPathOptions } from './binaries.js';
export { MockTranscriber, type MockTranscriberOptions } from './mock.js';
export {
  buildKillCommand,
  killTree,
  runProcess,
  type KillCommand,
  type KillTreeOptions,
  type ProcessOptions,
  type ProcessResult,
} from './process.js';
export { assertTranscript, parseTranscript, type Transcript } from './transcript.js';
export {
  validateTranscribeOptions,
  type TranscribeOptions,
  type Transcriber,
} from './transcriber.js';
