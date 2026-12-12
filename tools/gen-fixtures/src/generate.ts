import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { writeSpeechPcm, writeSyncPcm } from './audio.ts';
import { runProcess } from './process.ts';
import { FFMPEG_PATH } from './paths.ts';
import type { FixtureDefinition } from './types.ts';
import { buildDropExpression } from './vfr.ts';

const BASE_ARGS = ['-hide_banner', '-loglevel', 'error', '-y'];
const VIDEO_ENCODE = [
  '-c:v',
  'libx264',
  '-preset',
  'ultrafast',
  '-crf',
  '20',
  '-pix_fmt',
  'yuv420p',
  '-threads',
  '1',
];
const AUDIO_ENCODE = ['-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2'];
const DETERMINISTIC = [
  '-fflags',
  '+bitexact',
  '-flags:v',
  '+bitexact',
  '-flags:a',
  '+bitexact',
  '-map_metadata',
  '-1',
  '-movflags',
  '+faststart',
];

function rate(fps: FixtureDefinition['fps']): string {
  return `${fps.num}/${fps.den}`;
}

function videoSource(definition: FixtureDefinition): string {
  const size = `${definition.width}x${definition.height}`;
  if (definition.kind === 'sync') {
    return `color=black:size=${size}:rate=${rate(definition.fps)}`;
  }
  return `testsrc2=size=${size}:rate=${rate(definition.fps)}`;
}

function videoFilter(definition: FixtureDefinition, frameCount = definition.frameCount): string {
  const trim = `trim=end_frame=${frameCount},setpts=PTS-STARTPTS`;
  if (definition.kind !== 'sync') return trim;
  const period = definition.fps.num / definition.fps.den;
  if (!Number.isInteger(period)) {
    throw new Error(`${definition.name} requires a whole-number flash period`);
  }
  return `drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='eq(mod(n,${period}),0)',${trim}`;
}

function videoOnlyArgs(
  definition: FixtureDefinition,
  outputPath: string,
  frameCount = definition.frameCount,
): string[] {
  return [
    ...BASE_ARGS,
    '-f',
    'lavfi',
    '-i',
    videoSource(definition),
    '-vf',
    videoFilter(definition, frameCount),
    '-map',
    '0:v:0',
    ...VIDEO_ENCODE,
    '-r',
    rate(definition.fps),
    '-video_track_timescale',
    '90000',
    '-an',
    ...DETERMINISTIC,
    outputPath,
  ];
}

async function runFfmpeg(args: readonly string[], label: string): Promise<void> {
  const result = await runProcess(FFMPEG_PATH, args);
  if (result.code !== 0) {
    throw new Error(
      `FFmpeg failed for ${label} (exit ${result.code}): ${result.stderr.trim().slice(0, 2000)}`,
    );
  }
}

async function encodeAudioVideo(
  definition: FixtureDefinition,
  outputPath: string,
  tempDir: string,
): Promise<void> {
  if (definition.audioSamples === undefined) {
    throw new Error(`${definition.name} requires audio sample metadata`);
  }
  const audioPath = path.join(tempDir, `${definition.name}.pcm`);
  if (definition.kind === 'speech') {
    if (!definition.silenceIntervals) throw new Error(`${definition.name} requires silences`);
    await writeSpeechPcm(audioPath, definition.audioSamples, definition.silenceIntervals);
  } else if (definition.kind === 'sync') {
    if (!definition.sync) throw new Error(`${definition.name} requires sync metadata`);
    await writeSyncPcm(
      audioPath,
      definition.audioSamples,
      definition.sync.beepStartSamples,
      definition.sync.beepDurationSamples,
    );
  } else {
    throw new Error(`${definition.name} has audio samples but no audio pattern`);
  }

  await runFfmpeg(
    [
      ...BASE_ARGS,
      '-f',
      'lavfi',
      '-i',
      videoSource(definition),
      '-f',
      's16le',
      '-ar',
      '48000',
      '-ac',
      '2',
      '-i',
      audioPath,
      '-vf',
      videoFilter(definition),
      '-af',
      `atrim=end_sample=${definition.audioSamples},asetpts=PTS-STARTPTS,apad=whole_len=${definition.audioSamples}`,
      '-map',
      '0:v:0',
      '-map',
      '1:a:0',
      ...VIDEO_ENCODE,
      ...AUDIO_ENCODE,
      '-r',
      rate(definition.fps),
      '-video_track_timescale',
      '90000',
      ...DETERMINISTIC,
      outputPath,
    ],
    definition.name,
  );
}

/** Generate one fixture; VFR and rotation fixtures use a temporary base encode. */
export async function generateFixture(
  definition: FixtureDefinition,
  outputPath: string,
  tempDir: string,
): Promise<void> {
  await mkdir(path.dirname(outputPath), { recursive: true });
  await mkdir(tempDir, { recursive: true });

  if (definition.kind === 'speech' || definition.kind === 'sync') {
    await encodeAudioVideo(definition, outputPath, tempDir);
    return;
  }

  if (definition.kind === 'fps') {
    await runFfmpeg(videoOnlyArgs(definition, outputPath), definition.name);
    return;
  }

  if (definition.kind === 'rotated') {
    if (definition.rotationDegrees === undefined) {
      throw new Error(`${definition.name} requires a rotation angle`);
    }
    const basePath = path.join(tempDir, `${definition.name}.base.mp4`);
    await runFfmpeg(videoOnlyArgs(definition, basePath), `${definition.name} base`);
    await runFfmpeg(
      [
        ...BASE_ARGS,
        '-display_rotation:v:0',
        String(definition.rotationDegrees),
        '-i',
        basePath,
        '-map',
        '0:v:0',
        '-c',
        'copy',
        '-an',
        ...DETERMINISTIC,
        outputPath,
      ],
      definition.name,
    );
    return;
  }

  if (!definition.vfr) throw new Error(`${definition.name} requires VFR metadata`);
  const basePath = path.join(tempDir, `${definition.name}.base.mp4`);
  await runFfmpeg(
    videoOnlyArgs(definition, basePath, definition.vfr.sourceFrameCount),
    `${definition.name} base`,
  );
  await runFfmpeg(
    [
      ...BASE_ARGS,
      '-i',
      basePath,
      '-vf',
      `select='${buildDropExpression(definition.vfr.droppedFrameIndices)}'`,
      '-fps_mode',
      'vfr',
      '-video_track_timescale',
      '90000',
      ...VIDEO_ENCODE,
      '-an',
      ...DETERMINISTIC,
      outputPath,
    ],
    definition.name,
  );
}
