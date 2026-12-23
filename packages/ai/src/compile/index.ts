import type { CompileEditPlanInput, CompileEditPlanResult } from './types.js';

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
} from './types.js';

/**
 * Compile an LLM or recipe `EditIntent` into deterministic gapless packed clips,
 * `TimelineOp[]`, stats, and warnings using `@ave/schema` time math.
 */
export function compileEditPlan(input: CompileEditPlanInput): CompileEditPlanResult {
  void input;
  throw new Error('Not implemented: T-205');
}
