import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { parseRational, rationalEquals, type Rational } from './rational.ts';
import { FFMPEG_PATH, FFPROBE_PATH } from './paths.ts';
import { runProcess, type CommandResult } from './process.ts';
import {
  FrameListSchema,
  ProbeSchema,
  type FixtureExpectation,
  type ProbeResult,
} from './types.ts';

function fail(fixture: string, property: string, expected: unknown, actual: unknown): never {
  throw new Error(
    `Fixture ${fixture}: ${property} mismatch (expected ${String(expected)}, got ${String(actual)})`,
  );
}

function commandFailure(tool: string, filePath: string, result: CommandResult): Error {
  const stderr = result.stderr.trim().slice(0, 2000);
  return new Error(
    `${tool} failed for ${path.basename(filePath)} (exit ${String(result.code)})${stderr ? `: ${stderr}` : ''}`,
  );
}

/** Read stream and format metadata, including real decoded frame counts. */
export async function probeFile(filePath: string): Promise<ProbeResult> {
  const result = await runProcess(FFPROBE_PATH, [
    '-v',
    'error',
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    '-count_frames',
    filePath,
  ]);
  if (result.code !== 0) throw commandFailure('FFprobe', filePath, result);

  let value: unknown;
  try {
    value = JSON.parse(result.stdout);
  } catch {
    throw new Error(`FFprobe returned invalid JSON for ${path.basename(filePath)}`);
  }
  const parsed = ProbeSchema.safeParse(value);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid FFprobe output for ${path.basename(filePath)}: ${details}`);
  }
  return parsed.data;
}

async function probeFrameTimes(filePath: string): Promise<number[]> {
  const result = await runProcess(FFPROBE_PATH, [
    '-v',
    'error',
    '-select_streams',
    'v:0',
    '-show_frames',
    '-show_entries',
    'frame=pts_time',
    '-of',
    'json',
    filePath,
  ]);
  if (result.code !== 0) throw commandFailure('FFprobe', filePath, result);

  let value: unknown;
  try {
    value = JSON.parse(result.stdout);
  } catch {
    throw new Error(`FFprobe returned invalid frame JSON for ${path.basename(filePath)}`);
  }
  const parsed = FrameListSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(`Invalid FFprobe frame list for ${path.basename(filePath)}`);
  }
  return parsed.data.frames.map((frame) => Number(frame.pts_time));
}

function normalizeDegrees(value: number): number {
  return ((Math.round(value) % 360) + 360) % 360;
}

function rotationOf(stream: ProbeResult['streams'][number]): number | null {
  const displayMatrix = stream.side_data_list?.find(
    (sideData) => sideData.side_data_type === 'Display Matrix',
  );
  if (displayMatrix?.rotation !== undefined) return displayMatrix.rotation;
  const tag = stream.tags?.rotate;
  if (tag !== undefined && tag !== '') {
    const parsed = Number(tag);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function frameCountOf(stream: ProbeResult['streams'][number]): number {
  return Number(stream.nb_read_frames ?? stream.nb_frames ?? Number.NaN);
}

/** Compare already-probed metadata with one manifest expectation. */
export function validateProbe(expectation: FixtureExpectation, probe: ProbeResult): void {
  const size = Number(probe.format.size ?? 0);
  if (!(size > 0)) fail(expectation.name, 'file size', '> 0', size);

  const videos = probe.streams.filter((stream) => stream.codec_type === 'video');
  const audios = probe.streams.filter((stream) => stream.codec_type === 'audio');
  if (videos.length !== 1) fail(expectation.name, 'video stream count', 1, videos.length);
  if (expectation.audio) {
    if (audios.length !== 1) fail(expectation.name, 'audio stream count', 1, audios.length);
  } else if (audios.length !== 0) {
    fail(expectation.name, 'audio stream count', 0, audios.length);
  }
  if (probe.streams.length !== (expectation.audio ? 2 : 1)) {
    fail(expectation.name, 'stream count', expectation.audio ? 2 : 1, probe.streams.length);
  }

  const video = videos[0];
  if (!video) fail(expectation.name, 'video stream', 'present', 'missing');
  if (video.codec_name !== expectation.video.codec) {
    fail(expectation.name, 'video codec', expectation.video.codec, video.codec_name);
  }
  const width = video.width ?? video.coded_width;
  const height = video.height ?? video.coded_height;
  if (width !== expectation.video.width) {
    fail(expectation.name, 'width', expectation.video.width, width);
  }
  if (height !== expectation.video.height) {
    fail(expectation.name, 'height', expectation.video.height, height);
  }
  const codedWidth = video.coded_width ?? width;
  const codedHeight = video.coded_height ?? height;
  if (codedWidth !== expectation.video.codedWidth) {
    fail(expectation.name, 'codedWidth', expectation.video.codedWidth, codedWidth);
  }
  if (codedHeight !== expectation.video.codedHeight) {
    fail(expectation.name, 'codedHeight', expectation.video.codedHeight, codedHeight);
  }
  if (video.pix_fmt !== expectation.video.pixelFormat) {
    fail(expectation.name, 'pixel format', expectation.video.pixelFormat, video.pix_fmt);
  }

  if (!video.r_frame_rate) fail(expectation.name, 'frame rate', 'rational', 'missing');
  let frameRate: Rational;
  try {
    frameRate = parseRational(video.r_frame_rate);
  } catch (error) {
    fail(expectation.name, 'frame rate', 'rational notation', video.r_frame_rate ?? error);
  }
  if (!rationalEquals(frameRate, expectation.video.frameRate)) {
    fail(
      expectation.name,
      'frame rate',
      `${expectation.video.frameRate.num}/${expectation.video.frameRate.den}`,
      video.r_frame_rate,
    );
  }

  const frameCount = frameCountOf(video);
  if (frameCount !== expectation.video.frameCount) {
    fail(expectation.name, 'frame count', expectation.video.frameCount, frameCount);
  }

  const durationSeconds = Number(probe.format.duration ?? Number.NaN);
  if (!Number.isFinite(durationSeconds)) {
    fail(expectation.name, 'duration', 'finite seconds', probe.format.duration);
  }
  const actualDurationUs = Math.round(durationSeconds * 1_000_000);
  if (Math.abs(actualDurationUs - expectation.duration.us) > expectation.duration.toleranceUs) {
    fail(
      expectation.name,
      'duration',
      `${expectation.duration.us} us +/- ${expectation.duration.toleranceUs} us`,
      `${actualDurationUs} us`,
    );
  }

  if (expectation.audio) {
    const audio = audios[0];
    if (!audio) fail(expectation.name, 'audio stream', 'present', 'missing');
    if (audio.codec_name !== expectation.audio.codec) {
      fail(expectation.name, 'audio codec', expectation.audio.codec, audio.codec_name);
    }
    if (Number(audio.sample_rate) !== expectation.audio.sampleRate) {
      fail(expectation.name, 'audio sample rate', expectation.audio.sampleRate, audio.sample_rate);
    }
    if (audio.channels !== expectation.audio.channels) {
      fail(expectation.name, 'audio channels', expectation.audio.channels, audio.channels);
    }
  }

  if (expectation.rotationDegrees !== undefined) {
    const rotation = rotationOf(video);
    if (rotation === null) {
      fail(expectation.name, 'display rotation', expectation.rotationDegrees, 'missing');
    }
    if (normalizeDegrees(rotation) !== normalizeDegrees(expectation.rotationDegrees)) {
      fail(expectation.name, 'display rotation', expectation.rotationDegrees, rotation);
    }
  }
}

function rms(pcm: Buffer, startSample: number, endSample: number): number {
  const sampleCount = Math.floor(pcm.length / 4);
  const start = Math.max(0, startSample);
  const end = Math.min(sampleCount, endSample);
  if (end <= start) return 0;
  let sum = 0;
  for (let sample = start; sample < end; sample += 1) {
    const value = pcm.readInt16LE(sample * 4);
    sum += value * value;
  }
  return Math.sqrt(sum / (end - start));
}

async function verifySync(
  filePath: string,
  expectation: FixtureExpectation,
  tempDir: string,
): Promise<void> {
  const sync = expectation.sync;
  const audio = expectation.audio;
  if (!sync || !audio) fail(expectation.name, 'sync metadata', 'present', 'missing');

  const statsName = `${expectation.name}.stats`;
  const statsPath = path.join(tempDir, statsName);
  const pcmPath = path.join(tempDir, `${expectation.name}.pcm`);
  try {
    const statsResult = await runProcess(
      FFMPEG_PATH,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-i',
        filePath,
        '-map',
        '0:v:0',
        '-vf',
        `signalstats,metadata=print:file=${statsName}`,
        '-an',
        '-f',
        'null',
        '-',
      ],
      { cwd: tempDir },
    );
    if (statsResult.code !== 0)
      throw commandFailure('FFmpeg flash verification', filePath, statsResult);
    const stats = await readFile(statsPath, 'utf8');
    const averages = new Map<number, number>();
    let currentFrame = -1;
    for (const line of stats.split(/\r?\n/)) {
      const frameMatch = /^frame:(\d+)/.exec(line);
      if (frameMatch?.[1]) currentFrame = Number(frameMatch[1]);
      const averageMatch = /lavfi\.signalstats\.YAVG=([\d.]+)/.exec(line);
      if (averageMatch?.[1] && currentFrame >= 0) {
        averages.set(currentFrame, Number(averageMatch[1]));
      }
    }
    if (averages.size !== expectation.video.frameCount) {
      fail(expectation.name, 'flash frame count', expectation.video.frameCount, averages.size);
    }
    const flashes = new Set(sync.flashFrameIndices);
    for (let frame = 0; frame < expectation.video.frameCount; frame += 1) {
      const average = averages.get(frame);
      if (average === undefined)
        fail(expectation.name, `flash frame ${frame}`, 'measured', 'missing');
      if (flashes.has(frame)) {
        if (!(average > 128)) fail(expectation.name, `flash frame ${frame}`, 'YAVG > 128', average);
      } else if (!(average < 64)) {
        fail(expectation.name, `non-flash frame ${frame}`, 'YAVG < 64', average);
      }
    }

    const audioResult = await runProcess(FFMPEG_PATH, [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-i',
      filePath,
      '-map',
      '0:a:0',
      '-ac',
      '2',
      '-ar',
      '48000',
      '-f',
      's16le',
      pcmPath,
    ]);
    if (audioResult.code !== 0)
      throw commandFailure('FFmpeg beep verification', filePath, audioResult);
    const pcm = await readFile(pcmPath);
    const sampleCount = Math.floor(pcm.length / 4);
    if (Math.abs(sampleCount - audio.sampleCount) > 1024) {
      fail(expectation.name, 'decoded audio sample count', audio.sampleCount, sampleCount);
    }
    const beepFrames = new Set<number>();
    for (const start of sync.beepStartSamples) {
      const end = start + sync.beepDurationSamples;
      const level = rms(pcm, start, end);
      if (!(level > 1000)) fail(expectation.name, `beep at sample ${start}`, 'RMS > 1000', level);
      const frame = Math.round(start / sync.beepDurationSamples);
      beepFrames.add(frame);
      const nextLevel = rms(pcm, end, end + sync.beepDurationSamples);
      if (!(nextLevel < 500)) {
        fail(expectation.name, `post-beep frame ${frame + 1}`, 'RMS < 500', nextLevel);
      }
    }
    for (let frame = 0; frame < expectation.video.frameCount; frame += 1) {
      if (beepFrames.has(frame)) continue;
      const level = rms(
        pcm,
        frame * sync.beepDurationSamples,
        (frame + 1) * sync.beepDurationSamples,
      );
      if (!(level < 500)) fail(expectation.name, `non-beep frame ${frame}`, 'RMS < 500', level);
    }
  } finally {
    await rm(statsPath, { force: true });
    await rm(pcmPath, { force: true });
  }
}

async function verifyVfr(filePath: string, expectation: FixtureExpectation): Promise<void> {
  const vfr = expectation.vfr;
  if (!vfr) fail(expectation.name, 'VFR metadata', 'present', 'missing');
  const timestamps = await probeFrameTimes(filePath);
  if (timestamps.length !== expectation.video.frameCount) {
    fail(expectation.name, 'VFR frame count', expectation.video.frameCount, timestamps.length);
  }
  if (timestamps.some((value) => !Number.isFinite(value))) {
    fail(expectation.name, 'VFR timestamps', 'finite', 'invalid');
  }

  const dropped = new Set(vfr.droppedFrameIndices);
  const expectedSourceIndices: number[] = [];
  for (let frame = 0; frame < vfr.sourceFrameCount; frame += 1) {
    if (!dropped.has(frame)) expectedSourceIndices.push(frame);
  }
  const actualSourceIndices = timestamps.map((timestamp) =>
    Math.round((timestamp * vfr.nominalFrameRate.num) / vfr.nominalFrameRate.den),
  );
  if (
    actualSourceIndices.length !== expectedSourceIndices.length ||
    actualSourceIndices.some((value, index) => value !== expectedSourceIndices[index])
  ) {
    fail(
      expectation.name,
      'VFR frame timestamps',
      `${expectedSourceIndices.length} retained source frames`,
      actualSourceIndices.join(','),
    );
  }

  const nominalInterval = vfr.nominalFrameRate.den / vfr.nominalFrameRate.num;
  const intervals = timestamps.slice(1).map((value, index) => value - timestamps[index]!);
  if (!intervals.every((interval) => interval > 0)) {
    fail(expectation.name, 'VFR timestamp intervals', 'strictly increasing', intervals.join(','));
  }
  if (!intervals.some((interval) => Math.abs(interval - nominalInterval) > 1e-4)) {
    fail(expectation.name, 'VFR timestamp intervals', 'irregular', intervals.join(','));
  }
}

async function verifySilence(filePath: string, expectation: FixtureExpectation): Promise<void> {
  if (!expectation.silenceIntervals) return;
  const result = await runProcess(FFMPEG_PATH, [
    '-hide_banner',
    '-nostats',
    '-i',
    filePath,
    '-map',
    '0:a:0',
    '-af',
    'silencedetect=noise=-50dB:d=0.2',
    '-f',
    'null',
    '-',
  ]);
  if (result.code !== 0) throw commandFailure('FFmpeg silence verification', filePath, result);

  const starts = [...result.stderr.matchAll(/silence_start:\s*(-?[\d.]+)/g)].map((match) =>
    Number(match[1]),
  );
  const ends = [...result.stderr.matchAll(/silence_end:\s*(-?[\d.]+)/g)].map((match) =>
    Number(match[1]),
  );
  const detected = starts
    .map((start, index) => ({ start, end: ends[index] }))
    .filter((range): range is { start: number; end: number } => range.end !== undefined);

  for (const range of expectation.silenceIntervals) {
    const expectedStart = range.startSample / 48_000;
    const expectedEnd = range.endSample / 48_000;
    const found = detected.some(
      (candidate) =>
        Math.abs(candidate.start - expectedStart) <= 0.1 &&
        Math.abs(candidate.end - expectedEnd) <= 0.1,
    );
    if (!found) {
      fail(
        expectation.name,
        `silence ${expectedStart}-${expectedEnd}s`,
        'detected within 0.1s',
        JSON.stringify(detected),
      );
    }
  }
}

/** Probe and verify every fixture-specific timing property. */
export async function verifyFixture(
  filePath: string,
  expectation: FixtureExpectation,
  tempDir: string,
): Promise<void> {
  const probe = await probeFile(filePath);
  validateProbe(expectation, probe);
  if (expectation.sync) await verifySync(filePath, expectation, tempDir);
  if (expectation.vfr) await verifyVfr(filePath, expectation);
  if (expectation.silenceIntervals) await verifySilence(filePath, expectation);
}
