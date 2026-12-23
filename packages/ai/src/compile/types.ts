import type { EditIntent, Frame, Micros, Project, TimelineOp } from '@ave/schema';
import type { FillerLanguage, FillerMatch, SentenceSpan, StutterMatch } from '../analysis/index.js';
import type { ContextTranscript } from '../context/index.js';

/** Canonical EditPlan type alias matching `@ave/schema` `EditIntent`. */
export type EditPlan = EditIntent;

/** Structural 10 ms RMS energy map matching `@ave/media` `EnergyMap`. */
export interface CompileEnergyMap {
  readonly sampleRate: 8000;
  readonly windowMs: 10;
  readonly values: readonly number[];
}

/** Structural silence interval matching `@ave/media` `SilenceRange`. */
export interface CompileSilenceRange {
  readonly startUs: Micros;
  readonly endUs: Micros;
}

/** Structural analysis input compatible with `@ave/core` `AnalysisPayload`. */
export interface CompileAnalysis {
  readonly sentences: readonly SentenceSpan[];
  readonly fillers?: readonly FillerMatch[];
  readonly stutters?: readonly StutterMatch[];
  readonly silences?: readonly CompileSilenceRange[];
  readonly durationUs?: Micros;
}

/** Deterministic inputs required to compile an `EditIntent` without side effects. */
export interface CompileEditPlanInput {
  readonly intent: EditIntent;
  readonly project: Project;
  /** Optional target sequence override; defaults to `project.activeSequenceId`. */
  readonly sequenceId?: string;
  readonly context: {
    readonly assetId: string;
    readonly transcript: ContextTranscript;
    readonly analysis?: CompileAnalysis;
    readonly energyMap?: CompileEnergyMap;
    readonly language?: FillerLanguage;
  };
}

/** One packed V1/A1 clip span in sequence frames and snapped source microseconds. */
export interface PlannedClip {
  readonly assetId: string;
  readonly timelineStartFrame: Frame;
  readonly durationFrames: Frame;
  readonly sourceInUs: Micros;
  readonly sourceOutUs: Micros;
  readonly segmentIds: readonly string[];
  readonly transform: {
    readonly fit: 'cover' | 'contain';
    readonly scale: number;
    readonly offsetX: number;
    readonly offsetY: number;
  };
  readonly audio: {
    readonly gainDb: number;
    readonly fadeInMs: number;
    readonly fadeOutMs: number;
    readonly muted: boolean;
  };
}

/** Summary frame and duration metrics produced by the compiler. */
export interface CompileStats {
  readonly beforeFrames: Frame;
  readonly afterFrames: Frame;
  readonly cuts: number;
  readonly removedFrames: Frame;
  readonly beforeDurationUs: Micros;
  readonly afterDurationUs: Micros;
}

/** Non-timeline export/render settings captured from `EditIntent`. */
export interface CompileRenderOptions {
  readonly captions?: {
    readonly preset: 'clean' | 'bold_shorts' | 'karaoke';
    readonly mode: 'off' | 'burn' | 'sidecar' | 'both';
  };
  readonly reframe?: {
    readonly mode: 'center' | 'manual' | 'face';
    readonly offsetX?: number;
  };
  readonly loudness?: {
    readonly preset: 'off' | 'youtube' | 'podcast';
  };
}

/** Deterministic output returned by {@link compileEditPlan}. */
export interface CompileEditPlanResult {
  readonly plannedClips: readonly PlannedClip[];
  readonly ops: readonly TimelineOp[];
  readonly stats: CompileStats;
  readonly warnings: readonly string[];
  readonly renderOptions: CompileRenderOptions;
}
