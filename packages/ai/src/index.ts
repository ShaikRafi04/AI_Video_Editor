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
export { applyOverrides, buildSegmentTable, chunkTable, estimateTokens } from './context/index.js';
export type {
  ContextAnalysis,
  ContextSilenceRange,
  ContextTranscript,
  ContextWord,
  SegmentTable,
  SegmentTableRow,
  SegmentTableSource,
} from './context/index.js';
export { compileEditPlan } from './compile/index.js';
export type {
  CompileAnalysis,
  CompileEditPlanInput,
  CompileEditPlanResult,
  CompileEnergyMap,
  CompileRenderOptions,
  CompileSilenceRange,
  CompileStats,
  EditPlan,
  PlannedClip,
} from './compile/index.js';
