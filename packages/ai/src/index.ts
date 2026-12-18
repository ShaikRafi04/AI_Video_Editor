export const PACKAGE_NAME = '@ave/ai';

export {
  hasSentenceTerminalPunctuation,
  normalizeToken,
  segmentSentences,
  validateWords,
} from './analysis/index.js';
export type { AnalysisWord, SegmentSentencesOptions, SentenceSpan } from './analysis/index.js';
