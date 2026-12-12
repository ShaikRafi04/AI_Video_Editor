import { writeFile } from 'node:fs/promises';
import type { SampleRange } from './types.ts';

const SAMPLE_RATE = 48_000;

function writeStereoSample(buffer: Buffer, sampleIndex: number, value: number): void {
  const clamped = Math.max(-32_768, Math.min(32_767, Math.round(value * 32_767)));
  const offset = sampleIndex * 4;
  buffer.writeInt16LE(clamped, offset);
  buffer.writeInt16LE(clamped, offset + 2);
}

/** Generate speech-like amplitude-modulated multi-tone PCM with exact zero samples in silences. */
export async function writeSpeechPcm(
  filePath: string,
  sampleCount: number,
  silenceIntervals: readonly SampleRange[],
): Promise<void> {
  const buffer = Buffer.alloc(sampleCount * 4);
  let silenceIndex = 0;
  for (let sample = 0; sample < sampleCount; sample += 1) {
    while (
      silenceIndex < silenceIntervals.length &&
      sample >= silenceIntervals[silenceIndex]!.endSample
    ) {
      silenceIndex += 1;
    }
    const silence = silenceIntervals[silenceIndex];
    if (silence && sample >= silence.startSample && sample < silence.endSample) continue;

    const time = sample / SAMPLE_RATE;
    const amplitude = 0.55 + 0.45 * (0.5 + 0.5 * Math.sin(2 * Math.PI * 3.3 * time));
    const tone =
      0.2 * Math.sin(2 * Math.PI * 180 * time) +
      0.14 * Math.sin(2 * Math.PI * 440 * time) +
      0.09 * Math.sin(2 * Math.PI * 880 * time) +
      0.05 * Math.sin(2 * Math.PI * 1320 * time);
    writeStereoSample(buffer, sample, tone * amplitude);
  }
  await writeFile(filePath, buffer);
}

/** Generate 1 kHz beeps of an exact sample duration at the requested sample offsets. */
export async function writeSyncPcm(
  filePath: string,
  sampleCount: number,
  beepStarts: readonly number[],
  beepSamples: number,
): Promise<void> {
  const buffer = Buffer.alloc(sampleCount * 4);
  for (const start of beepStarts) {
    for (let offset = 0; offset < beepSamples && start + offset < sampleCount; offset += 1) {
      const value = 0.5 * Math.sin((2 * Math.PI * 1000 * offset) / SAMPLE_RATE);
      writeStereoSample(buffer, start + offset, value);
    }
  }
  await writeFile(filePath, buffer);
}
