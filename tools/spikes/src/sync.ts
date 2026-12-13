import { framesToSamples } from '../../../packages/schema/src/time.ts';
import type { CutPlan } from './s2-plan.ts';

export interface SyncMarkers {
  flashSourceFrames: readonly number[];
  beepSourceSamples: readonly number[];
  beepDurationSamples: number;
}

export interface MappedMarkers {
  flashFrames: number[];
  beepSamples: number[];
  beepDurationSamples: number;
}

export interface MarkerEvaluation {
  missing: number[];
  unexpected: number[];
  maxAbsOffset: number | null;
}

/** Map source fixture markers through the cut plan into output timeline positions. */
export function mapSyncMarkers(plan: CutPlan, markers: SyncMarkers): MappedMarkers {
  const outputFrameStarts: number[] = [];
  const outputSampleStarts: number[] = [];
  const sourceSampleStarts: number[] = [];
  let outputFrameStart = 0;
  let outputSampleStart = 0;

  for (const segment of plan.segments) {
    outputFrameStarts.push(outputFrameStart);
    outputSampleStarts.push(outputSampleStart);
    sourceSampleStarts.push(framesToSamples(segment.sourceInFrame, plan.fps, plan.sampleRate));
    outputFrameStart += segment.durationFrames;
    outputSampleStart += segment.sampleCount;
  }

  const flashFrames = markers.flashSourceFrames.map((sourceFrame) => {
    for (let index = 0; index < plan.segments.length; index += 1) {
      const segment = plan.segments[index]!;
      const offset = sourceFrame - segment.sourceInFrame;
      if (offset >= 0 && offset < segment.durationFrames) {
        return outputFrameStarts[index]! + offset;
      }
    }
    throw new Error(`flash frame ${sourceFrame} is outside the cut plan`);
  });

  const beepSamples = markers.beepSourceSamples.map((sourceSample) => {
    for (let index = 0; index < plan.segments.length; index += 1) {
      const segment = plan.segments[index]!;
      const offset = sourceSample - sourceSampleStarts[index]!;
      if (offset >= 0 && offset < segment.sampleCount) {
        return outputSampleStarts[index]! + offset;
      }
    }
    throw new Error(`beep sample ${sourceSample} is outside the cut plan`);
  });

  return {
    flashFrames,
    beepSamples,
    beepDurationSamples: markers.beepDurationSamples,
  };
}

/** Convert sample positions that must be frame-aligned into frame indices. */
export function samplesToFrameIndices(samples: readonly number[], frameSamples: number): number[] {
  if (!Number.isInteger(frameSamples) || frameSamples <= 0) {
    throw new Error('frameSamples must be a positive integer');
  }
  return samples.map((sample) => {
    if (!Number.isInteger(sample) || sample < 0 || sample % frameSamples !== 0) {
      throw new Error(`sample ${sample} does not land on a frame boundary`);
    }
    return sample / frameSamples;
  });
}

/**
 * Pair expected and detected markers within a tolerance.
 * Offsets are reported even when a marker has no partner, so a failure names the error.
 */
export function evaluateMarkers(
  expected: readonly number[],
  detected: readonly number[],
  tolerance: number,
): MarkerEvaluation {
  if (!Number.isInteger(tolerance) || tolerance < 0) {
    throw new Error('tolerance must be a non-negative integer');
  }
  const sortedExpected = [...expected].sort((left, right) => left - right);
  const sortedDetected = [...detected].sort((left, right) => left - right);
  const usedDetected = new Set<number>();
  const missing: number[] = [];

  for (const expectedMarker of sortedExpected) {
    let bestIndex = -1;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (let index = 0; index < sortedDetected.length; index += 1) {
      if (usedDetected.has(index)) continue;
      const distance = Math.abs(sortedDetected[index]! - expectedMarker);
      if (distance < bestDistance) {
        bestDistance = distance;
        bestIndex = index;
      }
    }
    if (bestIndex >= 0 && bestDistance <= tolerance) {
      usedDetected.add(bestIndex);
    } else {
      missing.push(expectedMarker);
    }
  }

  const unexpected = sortedDetected.filter((_, index) => !usedDetected.has(index));
  let maxAbsOffset: number | null = null;
  const record = (distance: number): void => {
    maxAbsOffset = maxAbsOffset === null ? distance : Math.max(maxAbsOffset, distance);
  };
  for (const expectedMarker of sortedExpected) {
    if (sortedDetected.length > 0) {
      record(
        Math.min(
          ...sortedDetected.map((detectedMarker) => Math.abs(detectedMarker - expectedMarker)),
        ),
      );
    }
  }
  for (const detectedMarker of sortedDetected) {
    if (sortedExpected.length > 0) {
      record(
        Math.min(
          ...sortedExpected.map((expectedMarker) => Math.abs(detectedMarker - expectedMarker)),
        ),
      );
    }
  }

  return { missing, unexpected, maxAbsOffset };
}

/** Parse `signalstats,metadata=print` output into frame number -> average luminance. */
export function parseSignalStats(output: string): Map<number, number> {
  const stats = new Map<number, number>();
  let currentFrame: number | null = null;

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    const frameMatch = /(?:^|\s)frame:(\d+)/.exec(line);
    if (frameMatch) {
      currentFrame = Number(frameMatch[1]);
      continue;
    }
    const averageMatch = /lavfi\.signalstats\.YAVG=([0-9.]+)/.exec(line);
    if (averageMatch && currentFrame !== null) {
      stats.set(currentFrame, Number(averageMatch[1]));
    }
  }

  return stats;
}

/** Frames whose average luminance exceeds the threshold are fixture flashes. */
export function detectFlashFrames(stats: ReadonlyMap<number, number>, threshold: number): number[] {
  return [...stats.entries()]
    .filter(([, average]) => average > threshold)
    .map(([frame]) => frame)
    .sort((left, right) => left - right);
}

/** RMS of the left channel over a half-open sample range; used for one-frame beeps. */
export function rmsLeftChannel(pcm: Buffer, startSample: number, endSample: number): number {
  const sampleCount = pcm.length / 4;
  if (
    !Number.isInteger(startSample) ||
    !Number.isInteger(endSample) ||
    startSample < 0 ||
    endSample <= startSample ||
    endSample > sampleCount
  ) {
    throw new Error('invalid PCM sample range');
  }

  let sumSquares = 0;
  for (let sample = startSample; sample < endSample; sample += 1) {
    const value = pcm.readInt16LE(sample * 4);
    sumSquares += value * value;
  }
  return Math.sqrt(sumSquares / (endSample - startSample));
}

/** Detect one-frame beeps by RMS; a fade-attenuated edge beep still clears the threshold. */
export function detectBeepFrames(pcm: Buffer, frameSamples: number, threshold: number): number[] {
  if (!Number.isInteger(frameSamples) || frameSamples <= 0) {
    throw new Error('frameSamples must be a positive integer');
  }
  if (!Number.isFinite(threshold) || threshold < 0) {
    throw new Error('threshold must be a non-negative number');
  }

  const detected: number[] = [];
  const totalSamples = Math.floor(pcm.length / 4);
  for (let start = 0; start + frameSamples <= totalSamples; start += frameSamples) {
    if (rmsLeftChannel(pcm, start, start + frameSamples) > threshold) {
      detected.push(start / frameSamples);
    }
  }
  return detected;
}
