/** Ordered pipeline stages reported to progress listeners. */
export const PIPELINE_STAGES = [
  'fingerprint',
  'probe',
  'normalize',
  'proxy',
  'thumbnails',
  'waveform',
  'energy',
  'asr-audio',
  'chunks',
  'transcribe',
  'transcript',
  'sentences',
  'silences',
  'fillers',
  'stutters',
  'analysis',
] as const;

export type PipelineStage = (typeof PIPELINE_STAGES)[number];

export type PipelineProgressStatus = 'start' | 'progress' | 'reused' | 'done';

/** One progress event for one pipeline stage. `progress` is monotonic in `0..1`. */
export interface PipelineProgressEvent {
  stage: PipelineStage;
  status: PipelineProgressStatus;
  progress: number;
}

export type PipelineProgressHandler = (event: PipelineProgressEvent) => void;

/** Monotonic stage-progress emission helper shared by pipeline stages. */
export interface PipelineProgressTracker {
  /** Emit `start` at the current monotonic floor (0 on first use). */
  begin(stage: PipelineStage): void;
  /** Emit `progress`, clamped to `0..1` and never below the previous value. */
  progress(stage: PipelineStage, progress: number): void;
  /** Emit `reused` at 1 after a cache hit. */
  reused(stage: PipelineStage): void;
  /** Emit `done` at 1 after all outputs are published. */
  done(stage: PipelineStage): void;
}

/**
 * Create a progress tracker. Events are emitted in `{ stage, status, progress }`
 * shape; progress values are clamped to `0..1`, non-finite updates are ignored,
 * and each stage's emitted progress never decreases.
 */
export function createProgressTracker(
  onProgress?: PipelineProgressHandler,
): PipelineProgressTracker {
  const lastByStage = new Map<PipelineStage, number>();

  const emit = (stage: PipelineStage, status: PipelineProgressStatus, progress: number): void => {
    lastByStage.set(stage, progress);
    if (onProgress !== undefined) onProgress({ stage, status, progress });
  };

  return {
    begin(stage: PipelineStage): void {
      const previous = lastByStage.get(stage) ?? 0;
      emit(stage, 'start', previous);
    },
    progress(stage: PipelineStage, value: number): void {
      if (typeof value !== 'number' || !Number.isFinite(value)) return;
      const clamped = Math.min(1, Math.max(0, value));
      const previous = lastByStage.get(stage) ?? 0;
      emit(stage, 'progress', Math.max(previous, clamped));
    },
    reused(stage: PipelineStage): void {
      emit(stage, 'reused', 1);
    },
    done(stage: PipelineStage): void {
      emit(stage, 'done', 1);
    },
  };
}
