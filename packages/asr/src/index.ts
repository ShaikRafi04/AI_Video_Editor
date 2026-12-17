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
  validateChunkedTranscribeOptions,
  validateTranscribeOptions,
  type AudioChunk,
  type ChunkedTranscribeOptions,
  type TranscribeOptions,
  type Transcriber,
  type TranscriptionResult,
  type TranscriptionUsage,
} from './transcriber.js';
export {
  mergeChunkTranscripts,
  type ChunkTranscriptInput,
  type MergeChunkTranscriptsOptions,
} from './merge-transcripts.js';
export {
  parseOpenAiJson,
  type OpenAiParsedResult,
  type ParseOpenAiJsonOptions,
} from './openai-json.js';
export {
  OpenAiCompatibleTranscriber,
  computeRetryDelayMs,
  mimeFromExt,
  parseRetryAfterMs,
  type OpenAiCompatibleTranscriberOptions,
} from './openai.js';
export {
  WhisperCppTranscriber,
  buildWhisperArgs,
  parseWhisperProgressLine,
  type WhisperCppTranscriberOptions,
} from './whisper-cpp.js';
export { parseWhisperJson, type ParseWhisperJsonOptions } from './whisper-json.js';
