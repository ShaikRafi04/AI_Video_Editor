export const PACKAGE_NAME = '@ave/ai';

export {
  detectFillers,
  detectStutters,
  hasSentenceTerminalPunctuation,
  normalizeToken,
  segmentSentences,
  validateWords,
} from './analysis/index.js';
export type {
  AnalysisWord,
  DetectStuttersOptions,
  FillerLanguage,
  FillerLevel,
  FillerLexicon,
  FillerMatch,
  SegmentSentencesOptions,
  SentenceSpan,
  StutterMatch,
} from './analysis/index.js';
