import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  framesToSamples,
  framesToUs,
  snapUs,
  type Rational,
} from '../../packages/schema/src/time.ts';
import type { FixtureExpectation, ProbeResult } from '../gen-fixtures/src/types.ts';
import {
  buildConcatExactArgs,
  buildConcatList,
  buildFinalArgs,
  buildSegmentArgs,
  buildSegmentFileName,
  type SegmentProfile,
} from './src/s2-args.ts';
import { buildCutPlan, type CutPlan } from './src/s2-plan.ts';
import {
  assertBinaries,
  collectSignalStats,
  countVideoFrames,
  decodePcm,
  FFMPEG_PATH,
  probeMedia,
  REPO_ROOT,
  runFfmpeg,
  runProcess,
  sanitizeDiagnostic,
} from './src/exec.ts';
import { loadManifest, requireFixture, requireFixtureFile } from './src/fixtures.ts';
import { makeCheck, printChecks, writeJsonFile, type Check } from './src/report.ts';
import {
  detectBeepFrames,
  detectFlashFrames,
  evaluateMarkers,
  mapSyncMarkers,
  parseSignalStats,
  samplesToFrameIndices,
} from './src/sync.ts';

const SPEECH_FPS: Rational = { num: 30_000, den: 1001 };
const SYNC_FPS: Rational = { num: 30, den: 1 };
const SAMPLE_RATE = 48_000;
const CUT_COUNT = 200;
const SEED = 20261213;
const MIN_SEGMENT_FRAMES = 2;
const OUTPUT_WIDTH = 1080;
const OUTPUT_HEIGHT = 1920;
const SYNC_WIDTH = 640;
const SYNC_HEIGHT = 360;
const FADE_MS = 10;
const FLASH_LUMINANCE_THRESHOLD = 128;
const BEEP_RMS_THRESHOLD = 1000;
const AAC_PADDING_TOLERANCE_SAMPLES = 4096;
const DRIFT_TOLERANCE_SAMPLES = 200;

const OUTPUT_DIR = path.join(REPO_ROOT, 'fixtures', 'generated', 'spikes', 's2');

interface SegmentValidation {
  timelineIndex: number;
  sourceInFrame: number;
  durationFrames: number;
  expectedFrames: number;
  actualFrames: number | null;
  expectedSamples: number;
  actualSamples: number | null;
  pass: boolean;
  error: string;
}

interface MarkerRun {
  evaluation: ReturnType<typeof evaluateMarkers>;
  check: Check;
}

function relativeRepoPath(filePath: string): string {
  return path.relative(REPO_ROOT, filePath).split(path.sep).join('/');
}

function profile(width: number, height: number, fps: Rational): SegmentProfile {
  return { width, height, fps, sampleRate: SAMPLE_RATE, fadeMs: FADE_MS };
}

function planOptions(sourceFrameCount: number, fps: Rational) {
  return {
    sourceFrameCount,
    cutCount: CUT_COUNT,
    fps,
    sampleRate: SAMPLE_RATE,
    seed: SEED,
    minSegmentFrames: MIN_SEGMENT_FRAMES,
  };
}

function planChecks(label: string, plan: CutPlan): Check[] {
  const sourceOrdered = [...plan.segments].sort(
    (left, right) => left.sourceInFrame - right.sourceInFrame,
  );
  let expectedStart = 0;
  let contiguous = sourceOrdered.length === plan.cutCount;
  for (const segment of sourceOrdered) {
    if (segment.sourceInFrame !== expectedStart) contiguous = false;
    expectedStart += segment.durationFrames;
  }
  const coveragePass =
    contiguous &&
    expectedStart === plan.sourceFrameCount &&
    plan.segments.every((segment) => segment.durationFrames >= plan.minSegmentFrames);

  const gridPass = plan.segments.every(
    (segment) =>
      segment.sourceInUs === framesToUs(segment.sourceInFrame, plan.fps) &&
      snapUs(segment.sourceInUs, plan.fps) === segment.sourceInUs,
  );

  const sampleMathPass = plan.segments.every(
    (segment) =>
      segment.sampleCount === framesToSamples(segment.durationFrames, plan.fps, plan.sampleRate),
  );

  const globalSamples = framesToSamples(plan.totalFrames, plan.fps, plan.sampleRate);
  const driftSamples = plan.totalSamples - globalSamples;
  const driftMilliseconds = (driftSamples / plan.sampleRate) * 1000;

  return [
    makeCheck(
      `${label} plan coverage`,
      coveragePass,
      `${plan.cutCount} non-overlapping segments, ${plan.sourceFrameCount} frames`,
      `${plan.segments.length} segments, ${plan.totalFrames} frames`,
      coveragePass ? '' : 'source frames are not a contiguous partition',
    ),
    makeCheck(
      `${label} grid snap`,
      gridPass,
      `${plan.cutCount}/${plan.cutCount} source starts on the asset frame grid`,
      `${plan.segments.filter((segment) => snapUs(segment.sourceInUs, plan.fps) === segment.sourceInUs).length}/${plan.cutCount} exact`,
    ),
    makeCheck(
      `${label} per-segment sample math`,
      sampleMathPass,
      `${plan.cutCount}/${plan.cutCount} durations use framesToSamples`,
      `${plan.segments.filter((segment) => segment.sampleCount === framesToSamples(segment.durationFrames, plan.fps, plan.sampleRate)).length}/${plan.cutCount} exact`,
    ),
    makeCheck(
      `${label} per-segment rounding drift`,
      Math.abs(driftSamples) <= DRIFT_TOLERANCE_SAMPLES,
      `|drift| <= ${DRIFT_TOLERANCE_SAMPLES} samples`,
      `${driftSamples} samples (${driftMilliseconds.toFixed(3)} ms)`,
      `${plan.totalSamples} summed vs ${globalSamples} global`,
    ),
  ];
}

async function renderSegments(
  label: string,
  plan: CutPlan,
  sourcePath: string,
  segmentsDir: string,
  segmentProfile: SegmentProfile,
): Promise<number> {
  await mkdir(segmentsDir, { recursive: true });
  const sourceArgument = relativeRepoPath(sourcePath);
  const start = performance.now();

  for (let index = 0; index < plan.segments.length; index += 1) {
    const segment = plan.segments[index]!;
    const fileName = buildSegmentFileName(segment.timelineIndex);
    const outputPath = path.join(segmentsDir, fileName);
    const args = buildSegmentArgs(
      segment,
      sourceArgument,
      relativeRepoPath(outputPath),
      segmentProfile,
    );
    await runFfmpeg(args, { cwd: REPO_ROOT });
    if ((index + 1) % 25 === 0 || index + 1 === plan.segments.length) {
      console.log(`${label}: rendered ${index + 1}/${plan.cutCount} segments`);
    }
  }

  return performance.now() - start;
}

async function writeConcatList(plan: CutPlan, segmentsDir: string): Promise<void> {
  const files = plan.segments.map((segment) => buildSegmentFileName(segment.timelineIndex));
  await writeFile(path.join(segmentsDir, 'list.txt'), buildConcatList(files), 'utf8');
}

async function validateRenderedSegments(
  label: string,
  plan: CutPlan,
  segmentsDir: string,
): Promise<SegmentValidation[]> {
  const details: SegmentValidation[] = [];
  for (let index = 0; index < plan.segments.length; index += 1) {
    const segment = plan.segments[index]!;
    const filePath = path.join(segmentsDir, buildSegmentFileName(segment.timelineIndex));
    try {
      const actualFrames = await countVideoFrames(filePath);
      const pcm = await decodePcm(filePath);
      const actualSamples = pcm.length / 4;
      details.push({
        timelineIndex: segment.timelineIndex,
        sourceInFrame: segment.sourceInFrame,
        durationFrames: segment.durationFrames,
        expectedFrames: segment.durationFrames,
        actualFrames,
        expectedSamples: segment.sampleCount,
        actualSamples,
        pass: actualFrames === segment.durationFrames && actualSamples === segment.sampleCount,
        error: '',
      });
    } catch (error) {
      details.push({
        timelineIndex: segment.timelineIndex,
        sourceInFrame: segment.sourceInFrame,
        durationFrames: segment.durationFrames,
        expectedFrames: segment.durationFrames,
        actualFrames: null,
        expectedSamples: segment.sampleCount,
        actualSamples: null,
        pass: false,
        error: error instanceof Error ? sanitizeDiagnostic(error.message) : 'unknown error',
      });
    }
    if ((index + 1) % 25 === 0 || index + 1 === plan.segments.length) {
      console.log(`${label}: validated ${index + 1}/${plan.cutCount} segments`);
    }
  }
  return details;
}

function segmentChecks(
  label: string,
  plan: CutPlan,
  details: readonly SegmentValidation[],
): Check[] {
  const videoFailures = details.filter((detail) => detail.actualFrames !== detail.expectedFrames);
  const audioFailures = details.filter((detail) => detail.actualSamples !== detail.expectedSamples);
  const describe = (failures: readonly SegmentValidation[], kind: 'frames' | 'samples'): string =>
    failures
      .slice(0, 5)
      .map((failure) => {
        if (failure.error) {
          return `seg ${failure.timelineIndex}: ${failure.error}`;
        }
        const expected = kind === 'frames' ? failure.expectedFrames : failure.expectedSamples;
        const actual = kind === 'frames' ? failure.actualFrames : failure.actualSamples;
        return `seg ${failure.timelineIndex}: expected ${expected}, got ${actual ?? 'error'}`;
      })
      .join('; ');

  return [
    makeCheck(
      `${label} per-segment video frames`,
      videoFailures.length === 0,
      `${plan.cutCount}/${plan.cutCount} segments exactly N frames`,
      `${plan.cutCount - videoFailures.length}/${plan.cutCount} exact`,
      describe(videoFailures, 'frames'),
    ),
    makeCheck(
      `${label} per-segment PCM samples`,
      audioFailures.length === 0,
      `${plan.cutCount}/${plan.cutCount} segments exactly M samples`,
      `${plan.cutCount - audioFailures.length}/${plan.cutCount} exact`,
      describe(audioFailures, 'samples'),
    ),
  ];
}

async function renderConcatExact(segmentsDir: string): Promise<string> {
  await runFfmpeg(buildConcatExactArgs('list.txt', '../concat_exact.mkv'), {
    cwd: segmentsDir,
  });
  return path.join(path.dirname(segmentsDir), 'concat_exact.mkv');
}

async function renderFinal(segmentsDir: string, outputName: string): Promise<string> {
  await runFfmpeg(buildFinalArgs('list.txt', `../${outputName}`), { cwd: segmentsDir });
  return path.join(path.dirname(segmentsDir), outputName);
}

interface FinalValidation {
  checks: Check[];
  frames: number;
  aacSamples: number;
  durationUs: number | null;
  aacDelta: number;
}

async function validateFinal(
  label: string,
  filePath: string,
  plan: CutPlan,
  width: number,
  height: number,
  fps: Rational,
): Promise<FinalValidation> {
  const probe: ProbeResult = await probeMedia(filePath);
  const video = probe.streams.find((stream) => stream.codec_type === 'video');
  const audio = probe.streams.find((stream) => stream.codec_type === 'audio');
  const frames = await countVideoFrames(filePath);
  const pcm = await decodePcm(filePath);
  const aacSamples = pcm.length / 4;
  const expectedFps = `${fps.num}/${fps.den}`;
  const expectedUs = framesToUs(plan.totalFrames, fps);
  const toleranceUs = framesToUs(1, fps);
  const durationText = probe.format.duration;
  const durationUs = durationText === undefined ? null : Math.round(Number(durationText) * 1e6);
  const durationDelta = durationUs === null ? null : durationUs - expectedUs;
  const videoFormat = `${video?.width ?? '?'}x${video?.height ?? '?'} ${video?.pix_fmt ?? '?'} ${video?.r_frame_rate ?? '?'} ${video?.codec_name ?? '?'}`;
  const expectedVideoFormat = `${width}x${height} yuv420p ${expectedFps} h264`;
  const audioFormat = `${audio?.codec_name ?? '?'} ${audio?.sample_rate ?? '?'}Hz ${audio?.channels ?? '?'}ch`;
  const aacDelta = aacSamples - plan.totalSamples;

  return {
    checks: [
      makeCheck(`${label} video frames`, frames === plan.totalFrames, plan.totalFrames, frames),
      makeCheck(
        `${label} video format`,
        video?.codec_name === 'h264' &&
          video.width === width &&
          video.height === height &&
          video.pix_fmt === 'yuv420p' &&
          video.r_frame_rate === expectedFps,
        expectedVideoFormat,
        videoFormat,
      ),
      makeCheck(
        `${label} audio format`,
        audio?.codec_name === 'aac' &&
          audio.sample_rate === String(SAMPLE_RATE) &&
          audio.channels === 2,
        `aac ${SAMPLE_RATE}Hz 2ch`,
        audioFormat,
      ),
      makeCheck(
        `${label} duration`,
        durationDelta !== null && Math.abs(durationDelta) <= toleranceUs,
        `${expectedUs} us +/- ${toleranceUs} us`,
        durationUs === null ? 'unknown' : `${durationUs} us (delta ${durationDelta})`,
      ),
      makeCheck(
        `${label} AAC decoded samples`,
        Math.abs(aacDelta) <= AAC_PADDING_TOLERANCE_SAMPLES,
        `${plan.totalSamples} +/- ${AAC_PADDING_TOLERANCE_SAMPLES}`,
        `${aacSamples} (delta ${aacDelta})`,
        'AAC end padding; exactness is proven on concat_exact.mkv',
      ),
    ],
    frames,
    aacSamples,
    durationUs,
    aacDelta,
  };
}

async function detectFlashes(filePath: string): Promise<number[]> {
  const output = await collectSignalStats(filePath);
  return detectFlashFrames(parseSignalStats(output), FLASH_LUMINANCE_THRESHOLD);
}

async function detectBeeps(filePath: string, frameSamples: number): Promise<number[]> {
  const pcm = await decodePcm(filePath);
  return detectBeepFrames(pcm, frameSamples, BEEP_RMS_THRESHOLD);
}

function markerRun(
  name: string,
  expected: readonly number[],
  detected: readonly number[],
  tolerance: number,
): MarkerRun {
  const evaluation = evaluateMarkers(expected, detected, tolerance);
  const pass =
    evaluation.missing.length === 0 &&
    evaluation.unexpected.length === 0 &&
    (evaluation.maxAbsOffset ?? 0) <= tolerance;
  const detailParts: string[] = [];
  if (evaluation.missing.length > 0) {
    detailParts.push(`missing ${evaluation.missing.slice(0, 5).join(',')}`);
  }
  if (evaluation.unexpected.length > 0) {
    detailParts.push(`unexpected ${evaluation.unexpected.slice(0, 5).join(',')}`);
  }
  return {
    evaluation,
    check: makeCheck(
      name,
      pass,
      `${expected.length} markers within ${tolerance} frame(s)`,
      `${detected.length} detected, max offset ${evaluation.maxAbsOffset ?? '-'}`,
      detailParts.join('; '),
    ),
  };
}

async function assertSource(
  label: string,
  filePath: string,
  fixture: FixtureExpectation,
): Promise<void> {
  const probe = await probeMedia(filePath);
  const video = probe.streams.find((stream) => stream.codec_type === 'video');
  const audio = probe.streams.find((stream) => stream.codec_type === 'audio');
  const frameCount = await countVideoFrames(filePath);
  const expectedRate = `${fixture.video.frameRate.num}/${fixture.video.frameRate.den}`;

  if (
    video?.codec_name !== 'h264' ||
    video.width !== fixture.video.width ||
    video.height !== fixture.video.height ||
    video.pix_fmt !== 'yuv420p' ||
    video.r_frame_rate !== expectedRate ||
    frameCount !== fixture.video.frameCount
  ) {
    throw new Error(`${label} does not match fixtures.json; run pnpm fixtures first.`);
  }
  if (
    audio?.codec_name !== 'aac' ||
    audio.sample_rate !== String(SAMPLE_RATE) ||
    audio.channels !== 2
  ) {
    throw new Error(`${label} audio does not match fixtures.json; run pnpm fixtures first.`);
  }
}

async function main(): Promise<void> {
  assertBinaries();
  const manifest = await loadManifest();
  const speechFixture = requireFixture(manifest, 'speech_like_60s.mp4');
  const syncFixture = requireFixture(manifest, 'sync_60s.mp4');
  const speechPath = await requireFixtureFile('speech_like_60s.mp4');
  const syncPath = await requireFixtureFile('sync_60s.mp4');
  await assertSource('speech_like_60s.mp4', speechPath, speechFixture);
  await assertSource('sync_60s.mp4', syncPath, syncFixture);

  const syncMetadata = syncFixture.sync;
  if (!syncMetadata) {
    throw new Error('sync_60s.mp4 has no sync metadata in fixtures.json; run pnpm fixtures first.');
  }

  await rm(OUTPUT_DIR, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  await mkdir(path.join(OUTPUT_DIR, 'segments'), { recursive: true });
  await mkdir(path.join(OUTPUT_DIR, 'sync', 'segments'), { recursive: true });

  const versionResult = await runProcess(FFMPEG_PATH, ['-hide_banner', '-version']);
  const ffmpegVersion = versionResult.stdout.split(/\r?\n/)[0] ?? 'unknown';
  console.log('T-007a Spike S2 — 200-cut segment render exactness and sync');
  console.log(`source: ${relativeRepoPath(speechPath)}`);
  console.log(`output: ${relativeRepoPath(OUTPUT_DIR)}`);
  console.log(`ffmpeg: ${ffmpegVersion}`);

  const speechPlan = buildCutPlan(planOptions(speechFixture.video.frameCount, SPEECH_FPS));
  const speechPlanAgain = buildCutPlan(planOptions(speechFixture.video.frameCount, SPEECH_FPS));
  const syncPlan = buildCutPlan(planOptions(syncFixture.video.frameCount, SYNC_FPS));
  await writeJsonFile(path.join(OUTPUT_DIR, 'plan.json'), speechPlan);

  const checks: Check[] = [
    makeCheck(
      'S2 plan determinism',
      JSON.stringify(speechPlan) === JSON.stringify(speechPlanAgain),
      'identical plan for the same seed',
      JSON.stringify(speechPlan) === JSON.stringify(speechPlanAgain) ? 'identical' : 'different',
    ),
    ...planChecks('S2', speechPlan),
  ];

  const totalStart = performance.now();
  const speechSegmentsDir = path.join(OUTPUT_DIR, 'segments');
  const segmentWallMs = await renderSegments(
    'S2 segment pass',
    speechPlan,
    speechPath,
    speechSegmentsDir,
    profile(OUTPUT_WIDTH, OUTPUT_HEIGHT, SPEECH_FPS),
  );
  const speechValidationStart = performance.now();
  const speechSegmentValidation = await validateRenderedSegments(
    'S2 segment validation',
    speechPlan,
    speechSegmentsDir,
  );
  const speechValidationMs = performance.now() - speechValidationStart;
  checks.push(...segmentChecks('S2', speechPlan, speechSegmentValidation));
  await writeConcatList(speechPlan, speechSegmentsDir);

  const concatStart = performance.now();
  const concatPath = await renderConcatExact(speechSegmentsDir);
  const concatFrames = await countVideoFrames(concatPath);
  const concatPcm = await decodePcm(concatPath);
  const concatSamples = concatPcm.length / 4;
  const concatWallMs = performance.now() - concatStart;
  checks.push(
    makeCheck(
      'S2 concat video frames',
      concatFrames === speechPlan.totalFrames,
      speechPlan.totalFrames,
      concatFrames,
    ),
    makeCheck(
      'S2 concat PCM samples',
      concatSamples === speechPlan.totalSamples,
      speechPlan.totalSamples,
      concatSamples,
    ),
  );

  const finalStart = performance.now();
  const finalTmpPath = await renderFinal(speechSegmentsDir, 's2-final.tmp.mp4');
  const finalValidation = await validateFinal(
    'S2 final',
    finalTmpPath,
    speechPlan,
    OUTPUT_WIDTH,
    OUTPUT_HEIGHT,
    SPEECH_FPS,
  );
  checks.push(...finalValidation.checks);
  const finalWallMs = performance.now() - finalStart;
  const finalPath = path.join(OUTPUT_DIR, 's2-final.mp4');
  if (finalValidation.checks.every((check) => check.pass)) {
    await rename(finalTmpPath, finalPath);
  }

  const syncStart = performance.now();
  const syncSegmentsDir = path.join(OUTPUT_DIR, 'sync', 'segments');
  const syncSegmentWallMs = await renderSegments(
    'S2 sync segment pass',
    syncPlan,
    syncPath,
    syncSegmentsDir,
    profile(SYNC_WIDTH, SYNC_HEIGHT, SYNC_FPS),
  );
  const syncValidationStart = performance.now();
  const syncSegmentValidation = await validateRenderedSegments(
    'S2 sync segment validation',
    syncPlan,
    syncSegmentsDir,
  );
  const syncValidationMs = performance.now() - syncValidationStart;
  checks.push(...segmentChecks('S2 sync', syncPlan, syncSegmentValidation));
  await writeConcatList(syncPlan, syncSegmentsDir);

  const syncConcatPath = await renderConcatExact(syncSegmentsDir);
  const syncConcatFrames = await countVideoFrames(syncConcatPath);
  const syncConcatPcm = await decodePcm(syncConcatPath);
  const syncConcatSamples = syncConcatPcm.length / 4;
  checks.push(
    makeCheck(
      'S2 sync concat video frames',
      syncConcatFrames === syncPlan.totalFrames,
      syncPlan.totalFrames,
      syncConcatFrames,
    ),
    makeCheck(
      'S2 sync concat PCM samples',
      syncConcatSamples === syncPlan.totalSamples,
      syncPlan.totalSamples,
      syncConcatSamples,
    ),
  );

  const mapped = mapSyncMarkers(syncPlan, {
    flashSourceFrames: syncMetadata.flashFrameIndices,
    beepSourceSamples: syncMetadata.beepStartSamples,
    beepDurationSamples: syncMetadata.beepDurationSamples,
  });
  const beepFrameSamples = framesToSamples(1, SYNC_FPS, SAMPLE_RATE);
  const expectedBeepFrames = samplesToFrameIndices(mapped.beepSamples, beepFrameSamples);
  const exactFlashRun = markerRun(
    'S2 sync exact flash offset',
    mapped.flashFrames,
    await detectFlashes(syncConcatPath),
    0,
  );
  const exactBeepRun = markerRun(
    'S2 sync exact beep offset',
    expectedBeepFrames,
    await detectBeeps(syncConcatPath, beepFrameSamples),
    0,
  );
  const syncFinalStart = performance.now();
  const syncFinalTmpPath = await renderFinal(syncSegmentsDir, 's2-sync.tmp.mp4');
  const syncFinalValidation = await validateFinal(
    'S2 sync final',
    syncFinalTmpPath,
    syncPlan,
    SYNC_WIDTH,
    SYNC_HEIGHT,
    SYNC_FPS,
  );
  const syncFinalFlashRun = markerRun(
    'S2 sync final flash offset',
    mapped.flashFrames,
    await detectFlashes(syncFinalTmpPath),
    0,
  );
  const syncFinalBeepRun = markerRun(
    'S2 sync final beep offset',
    expectedBeepFrames,
    await detectBeeps(syncFinalTmpPath, beepFrameSamples),
    1,
  );
  checks.push(
    exactFlashRun.check,
    exactBeepRun.check,
    ...syncFinalValidation.checks,
    syncFinalFlashRun.check,
    syncFinalBeepRun.check,
  );
  const syncFinalWallMs = performance.now() - syncFinalStart;
  const syncWallMs = performance.now() - syncStart;
  const syncFinalPath = path.join(OUTPUT_DIR, 'sync', 's2-sync.mp4');
  if (
    syncFinalValidation.checks.every((check) => check.pass) &&
    syncFinalFlashRun.check.pass &&
    syncFinalBeepRun.check.pass
  ) {
    await rename(syncFinalTmpPath, syncFinalPath);
  }

  const pass = checks.every((check) => check.pass);
  const report = {
    task: 'T-007a',
    spike: 'S2',
    generatedAt: new Date().toISOString(),
    machine: {
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      ffmpeg: ffmpegVersion,
    },
    pass,
    plan: {
      seed: speechPlan.seed,
      sourceFrameCount: speechPlan.sourceFrameCount,
      cutCount: speechPlan.cutCount,
      minSegmentFrames: speechPlan.minSegmentFrames,
      totalFrames: speechPlan.totalFrames,
      totalSamples: speechPlan.totalSamples,
    },
    metrics: {
      totalFrames: speechPlan.totalFrames,
      totalSamples: speechPlan.totalSamples,
      concatVideoFrames: concatFrames,
      concatPcmSamples: concatSamples,
      driftSamples:
        speechPlan.totalSamples - framesToSamples(speechPlan.totalFrames, SPEECH_FPS, SAMPLE_RATE),
      finalVideoFrames: finalValidation.frames,
      finalAacSamples: finalValidation.aacSamples,
      finalAacDelta: finalValidation.aacDelta,
      finalDurationUs: finalValidation.durationUs,
      syncTotalFrames: syncPlan.totalFrames,
      syncTotalSamples: syncPlan.totalSamples,
      syncConcatVideoFrames: syncConcatFrames,
      syncConcatPcmSamples: syncConcatSamples,
      syncExactFlashMaxOffset: exactFlashRun.evaluation.maxAbsOffset,
      syncExactBeepMaxOffset: exactBeepRun.evaluation.maxAbsOffset,
      syncFinalFlashMaxOffset: syncFinalFlashRun.evaluation.maxAbsOffset,
      syncFinalBeepMaxOffset: syncFinalBeepRun.evaluation.maxAbsOffset,
      segmentWallMs: Math.round(segmentWallMs),
      validationWallMs: Math.round(speechValidationMs + syncValidationMs),
      concatWallMs: Math.round(concatWallMs),
      finalWallMs: Math.round(finalWallMs),
      syncSegmentWallMs: Math.round(syncSegmentWallMs),
      syncFinalWallMs: Math.round(syncFinalWallMs),
      syncWallMs: Math.round(syncWallMs),
      totalWallMs: Math.round(performance.now() - totalStart),
    },
    checks,
    segments: speechSegmentValidation,
    sync: {
      plan: syncPlan,
      segments: syncSegmentValidation,
      expectedFlashFrames: mapped.flashFrames,
      expectedBeepSamples: mapped.beepSamples,
      expectedBeepFrames,
      exact: {
        flashes: exactFlashRun.evaluation,
        beeps: exactBeepRun.evaluation,
      },
      final: {
        flashes: syncFinalFlashRun.evaluation,
        beeps: syncFinalBeepRun.evaluation,
        validation: syncFinalValidation.checks,
      },
    },
  };
  await writeJsonFile(path.join(OUTPUT_DIR, 'report.json'), report);
  await writeFile(
    path.join(OUTPUT_DIR, 'sync', 'stats.txt'),
    [
      `sync frames: ${syncPlan.totalFrames}`,
      `sync samples: ${syncPlan.totalSamples}`,
      `concat exact frames: ${syncConcatFrames}`,
      `concat exact samples: ${syncConcatSamples}`,
      `exact flash max offset: ${exactFlashRun.evaluation.maxAbsOffset ?? '-'}`,
      `exact beep max offset: ${exactBeepRun.evaluation.maxAbsOffset ?? '-'}`,
      `final flash max offset: ${syncFinalFlashRun.evaluation.maxAbsOffset ?? '-'}`,
      `final beep max offset: ${syncFinalBeepRun.evaluation.maxAbsOffset ?? '-'}`,
    ].join('\n') + '\n',
    'utf8',
  );

  console.log('');
  console.log(`S2 report (${checks.filter((check) => check.pass).length}/${checks.length} checks)`);
  printChecks(checks);
  console.log('');
  console.log(`total frames: ${speechPlan.totalFrames}`);
  console.log(`summed per-segment samples: ${speechPlan.totalSamples}`);
  console.log(`concat frames: ${concatFrames}; concat PCM samples: ${concatSamples}`);
  console.log(
    `final frames: ${finalValidation.frames}; final AAC samples: ${finalValidation.aacSamples} (delta ${finalValidation.aacDelta})`,
  );
  console.log(
    `sync offsets: exact flash ${exactFlashRun.evaluation.maxAbsOffset ?? '-'}, exact beep ${exactBeepRun.evaluation.maxAbsOffset ?? '-'}, final flash ${syncFinalFlashRun.evaluation.maxAbsOffset ?? '-'}, final beep ${syncFinalBeepRun.evaluation.maxAbsOffset ?? '-'}`,
  );
  console.log(
    `runtime: segments ${Math.round(segmentWallMs)} ms, concat ${Math.round(concatWallMs)} ms, final ${Math.round(finalWallMs)} ms, sync ${Math.round(syncWallMs)} ms`,
  );
  console.log(`report: ${relativeRepoPath(path.join(OUTPUT_DIR, 'report.json'))}`);
  console.log('');
  if (pass) {
    console.log('RESULT: PASS (automated); human inspection pending');
  } else {
    console.log('RESULT: FAIL — record exact numbers in docs/spikes.md and docs/QUESTIONS.md');
  }
  process.exitCode = pass ? 0 : 1;
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? sanitizeDiagnostic(error.message) : 'unknown error';
  console.error(`S2 FAILED: ${message}`);
  process.exitCode = 1;
});
