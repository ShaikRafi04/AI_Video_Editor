export const PACKAGE_NAME = '@ave/ai';

export {
  detectFillers,
  hasSentenceTerminalPunctuation,
  normalizeToken,
  segmentSentences,
  validateWords,
} from './analysis/index.js';
export type {
  AnalysisWord,
  FillerLanguage,
  FillerLevel,
  FillerLexicon,
  FillerMatch,
  SegmentSentencesOptions,
  SentenceSpan,
} from './analysis/index.js';
