import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  assertBinaries,
  FFMPEG_PATH,
  probeMedia,
  REPO_ROOT,
  runFfmpeg,
  runProcess,
  sanitizeDiagnostic,
} from './src/exec.ts';
import { resolveDevanagariFontRuntime, type ResolvedFont } from './src/fonts.ts';
import { makeCheck, printChecks, writeJsonFile, type Check } from './src/report.ts';
import { buildAss, buildSubtitlesFilter, type AssEvent } from './src/s5-ass.ts';

const WIDTH = 1080;
const HEIGHT = 1920;
const FRAME_RATE = '30000/1001';
const DURATION_SECONDS = 4;
const SEEK_SECONDS = '2.500';
const SEEK_CS = 250;
const CAPTION_REGION = 'crop=1080:768:0:1152';
const NON_BLACK_YMAX = 64;
const BUNDLED_FONT_SHA256 = '573E525D9F4923D34645FE752475419F45F8DEC5A8E43F3E83C5C5F43D1F2FF9';

const OUTPUT_DIR = path.join(REPO_ROOT, 'fixtures', 'generated', 'spikes', 's5');
const OUTPUT_PNG = 's5-devanagari.png';
const OUTPUT_ASS = 'captions.ass';

const DEVANAGARI_WORDS = [
  { text: 'नमस्ते', karaokeCs: 40 },
  { text: 'दोस्तों', karaokeCs: 30 },
  { text: 'क्षत्रिय', karaokeCs: 30 },
  { text: 'स्त्री', karaokeCs: 25 },
  { text: 'ज्ञान', karaokeCs: 25 },
  { text: 'ट्रक', karaokeCs: 20 },
  { text: 'प्रार्थना', karaokeCs: 30 },
] as const;

const EVENTS: AssEvent[] = [
  {
    startCs: 50,
    endCs: 200,
    style: 'Default',
    text: '{\\kf45}THIS {\\kf35}IS {\\kf40}HIGHLIGHT {\\kf30}TEXT',
  },
  {
    startCs: 200,
    endCs: 400,
    style: 'Devanagari',
    text: DEVANAGARI_WORDS.map(({ text, karaokeCs }) => `{\\kf${karaokeCs}}${text}`).join(' '),
  },
];

interface FfmpegEvidence {
  versionLine: string;
  configurationLine: string;
  features: {
    libass: boolean;
    libfreetype: boolean;
    libharfbuzz: boolean;
    libfribidi: boolean;
    subtitlesFilter: boolean;
    pngEncoder: boolean;
    libx264Encoder: boolean;
  };
}

interface PngInfo {
  width: number;
  height: number;
  sizeBytes: number;
  codecName: string | null;
  pixelFormat: string | null;
}

interface CaptionRegionStats {
  yMin: number | null;
  yMax: number | null;
  yAvg: number | null;
  yHigh: number | null;
}

interface FontSelection {
  requestedFamily: string;
  selected: string;
  line: string;
}

function relativeRepoPath(filePath: string): string {
  return path.relative(REPO_ROOT, filePath).split(path.sep).join('/');
}

function buildFrameArgs(filter: string): string[] {
  return [
    '-hide_banner',
    '-loglevel',
    'info',
    '-y',
    '-f',
    'lavfi',
    '-i',
    `color=c=black:s=${WIDTH}x${HEIGHT}:r=${FRAME_RATE}:d=${DURATION_SECONDS}`,
    '-vf',
    filter,
    '-ss',
    SEEK_SECONDS,
    '-frames:v',
    '1',
    'frame.png',
  ];
}

async function inspectFfmpeg(checks: Check[]): Promise<FfmpegEvidence> {
  const version = await runProcess(FFMPEG_PATH, ['-hide_banner', '-version']);
  const filters = await runProcess(FFMPEG_PATH, ['-hide_banner', '-filters']);
  const encoders = await runProcess(FFMPEG_PATH, ['-hide_banner', '-encoders']);
  const versionText = `${version.stdout}\n${version.stderr}`;
  const versionLine = version.stdout.split(/\r?\n/)[0] ?? 'unknown';
  const configurationLine =
    versionText.split(/\r?\n/).find((line) => line.startsWith('configuration:')) ?? '';
  const filterText = `${filters.stdout}\n${filters.stderr}`;
  const encoderText = `${encoders.stdout}\n${encoders.stderr}`;
  const features = {
    libass: configurationLine.includes('--enable-libass'),
    libfreetype: configurationLine.includes('--enable-libfreetype'),
    libharfbuzz: configurationLine.includes('--enable-libharfbuzz'),
    libfribidi: configurationLine.includes('--enable-libfribidi'),
    subtitlesFilter: /\bsubtitles\b/.test(filterText),
    pngEncoder: /\bpng\b/.test(encoderText),
    libx264Encoder: /\blibx264\b/.test(encoderText),
  };

  checks.push(
    makeCheck(
      'S5 FFmpeg version probe',
      version.code === 0,
      'exit 0',
      `exit ${version.code ?? 'null'}`,
      versionLine,
    ),
    makeCheck(
      'S5 libass build',
      features.libass,
      '--enable-libass',
      features.libass ? 'present' : 'missing',
    ),
    makeCheck(
      'S5 libfreetype build',
      features.libfreetype,
      '--enable-libfreetype',
      features.libfreetype ? 'present' : 'missing',
    ),
    makeCheck(
      'S5 libharfbuzz build',
      features.libharfbuzz,
      '--enable-libharfbuzz',
      features.libharfbuzz ? 'present' : 'missing',
    ),
    makeCheck(
      'S5 libfribidi build',
      features.libfribidi,
      '--enable-libfribidi',
      features.libfribidi ? 'present' : 'missing',
    ),
    makeCheck(
      'S5 subtitles filter',
      features.subtitlesFilter,
      'filter listed',
      features.subtitlesFilter ? 'present' : 'missing',
    ),
    makeCheck(
      'S5 PNG encoder',
      features.pngEncoder,
      'encoder listed',
      features.pngEncoder ? 'present' : 'missing',
    ),
    makeCheck(
      'S5 libx264 encoder',
      features.libx264Encoder,
      'encoder listed',
      features.libx264Encoder ? 'present' : 'missing',
    ),
  );

  return { versionLine, configurationLine, features };
}

async function readFontEvidence(
  font: ResolvedFont,
  checks: Check[],
): Promise<{
  basename: string;
  family: string;
  source: ResolvedFont['source'];
  sha256: string;
}> {
  const bytes = await readFile(font.path);
  const sha256 = createHash('sha256').update(bytes).digest('hex').toUpperCase();
  const basename = path.basename(font.path);

  if (font.source === 'bundled') {
    checks.push(
      makeCheck(
        'S5 bundled font SHA-256',
        sha256 === BUNDLED_FONT_SHA256,
        BUNDLED_FONT_SHA256,
        sha256,
        basename,
      ),
    );
  } else {
    checks.push(
      makeCheck(
        'S5 bundled font SHA-256',
        true,
        'bundled font not used',
        `${font.source}: ${basename}`,
        'override or system fallback selected',
      ),
    );
  }

  return { basename, family: font.family, source: font.source, sha256 };
}

function parseFontSelection(output: string, family: string): FontSelection | null {
  const escaped = family.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`fontselect: \\(${escaped}, [^)]*\\) -> ([^,\\r\\n]+)`).exec(output);
  if (match?.[1] === undefined) return null;
  return {
    requestedFamily: family,
    selected: match[1].trim(),
    line: match[0].trim(),
  };
}

function signalStatValue(output: string, key: string): number | null {
  const match = new RegExp(`lavfi\\.signalstats\\.${key}=([0-9.]+)`).exec(output);
  if (match?.[1] === undefined) return null;
  return Number(match[1]);
}

async function readCaptionRegionStats(framePath: string): Promise<CaptionRegionStats> {
  const result = await runFfmpeg([
    '-hide_banner',
    '-nostats',
    '-loglevel',
    'info',
    '-i',
    framePath,
    '-vf',
    `${CAPTION_REGION},signalstats,metadata=print`,
    '-f',
    'null',
    '-',
  ]);
  const output = `${result.stdout}\n${result.stderr}`;
  return {
    yMin: signalStatValue(output, 'YMIN'),
    yMax: signalStatValue(output, 'YMAX'),
    yAvg: signalStatValue(output, 'YAVG'),
    yHigh: signalStatValue(output, 'YHIGH'),
  };
}

async function main(): Promise<void> {
  assertBinaries();
  const checks: Check[] = [];

  await rm(OUTPUT_DIR, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  await mkdir(OUTPUT_DIR, { recursive: true });

  const font = resolveDevanagariFontRuntime();
  const fontEvidence = await readFontEvidence(font, checks);
  const ffmpegEvidence = await inspectFfmpeg(checks);
  const filter = buildSubtitlesFilter();
  const ass = buildAss({
    playResX: WIDTH,
    playResY: HEIGHT,
    devanagariFontFamily: font.family,
    events: EVENTS,
  });
  const devanagariEvent = EVENTS[1]!;
  const seekInside =
    SEEK_CS - devanagariEvent.startCs >= 50 && devanagariEvent.endCs - SEEK_CS >= 50;

  checks.push(
    makeCheck(
      'S5 English highlight event',
      ass.includes('THIS') && ass.includes('HIGHLIGHT'),
      'English karaoke event present',
      ass.includes('THIS') ? 'present' : 'missing',
    ),
    makeCheck(
      'S5 Devanagari words present',
      DEVANAGARI_WORDS.every(({ text }) => ass.includes(text)),
      DEVANAGARI_WORDS.map(({ text }) => text).join(' '),
      DEVANAGARI_WORDS.filter(({ text }) => ass.includes(text))
        .map(({ text }) => text)
        .join(' '),
    ),
    makeCheck(
      'S5 seek inside Devanagari event',
      seekInside,
      `${SEEK_SECONDS}s at least 0.500s inside 2.000-4.000s`,
      `${SEEK_SECONDS}s in ${(devanagariEvent.startCs / 100).toFixed(3)}-${(
        devanagariEvent.endCs / 100
      ).toFixed(3)}s`,
    ),
    makeCheck(
      'S5 ASS line endings',
      ass.includes('\r\n') && !ass.replace(/\r\n/g, '').includes('\n'),
      'CRLF only',
      ass.includes('\r\n') ? 'CRLF' : 'missing',
    ),
  );

  const frameArgs = buildFrameArgs(filter);
  let tempDir: string | null = null;
  let png: PngInfo | null = null;
  let captionRegion: CaptionRegionStats | null = null;
  let fontSelection: FontSelection | null = null;
  let renderExit: number | null = null;

  console.log('T-007b Spike S5 — Devanagari ASS caption burn-in');
  console.log(`font: ${fontEvidence.basename} (${fontEvidence.family}, ${fontEvidence.source})`);
  console.log(`filter: ${filter}`);
  console.log(`ffmpeg: ${ffmpegEvidence.versionLine}`);

  try {
    tempDir = await mkdtemp(path.join(tmpdir(), 'ave s5 कैप्शन-'));
    const workspaceName = path.basename(tempDir);
    const fontsDir = path.join(tempDir, 'fonts');
    const captionsPath = path.join(tempDir, 'captions.ass');
    const framePath = path.join(tempDir, 'frame.png');
    await mkdir(fontsDir, { recursive: true });
    await writeFile(captionsPath, ass, 'utf8');
    await copyFile(font.path, path.join(fontsDir, path.basename(font.path)));

    console.log(`workspace: ${workspaceName}`);
    const render = await runProcess(FFMPEG_PATH, frameArgs, { cwd: tempDir });
    renderExit = render.code;
    fontSelection = parseFontSelection(render.stderr, font.family);
    const fontStem = path.basename(font.path, path.extname(font.path));
    checks.push(
      makeCheck(
        'S5 FFmpeg burn-in exit',
        render.code === 0,
        'exit 0',
        `exit ${render.code ?? 'null'}`,
        render.code === 0 ? '' : sanitizeDiagnostic(render.stderr),
      ),
      makeCheck(
        'S5 libass font selection',
        fontSelection !== null &&
          (fontSelection.selected.includes(fontStem) ||
            fontSelection.selected.includes(font.family)),
        `${font.family} -> ${fontStem}`,
        fontSelection?.selected ?? 'no fontselect line',
        fontSelection?.line ?? sanitizeDiagnostic(render.stderr).slice(0, 300),
      ),
    );

    if (existsSync(framePath)) {
      const outputPngPath = path.join(OUTPUT_DIR, OUTPUT_PNG);
      await copyFile(framePath, outputPngPath);
      const probe = await probeMedia(outputPngPath);
      const stream = probe.streams.find((entry) => entry.codec_type === 'video');
      const fileStat = await stat(outputPngPath);
      png = {
        width: stream?.width ?? 0,
        height: stream?.height ?? 0,
        sizeBytes: fileStat.size,
        codecName: stream?.codec_name ?? null,
        pixelFormat: stream?.pix_fmt ?? null,
      };
      checks.push(
        makeCheck(
          'S5 PNG dimensions',
          png.width === WIDTH && png.height === HEIGHT,
          `${WIDTH}x${HEIGHT}`,
          `${png.width}x${png.height}`,
          png.codecName ?? 'unknown codec',
        ),
        makeCheck('S5 PNG size', png.sizeBytes > 0, '> 0 bytes', `${png.sizeBytes} bytes`),
      );

      try {
        captionRegion = await readCaptionRegionStats(outputPngPath);
        const nonBlack =
          captionRegion.yMax !== null &&
          captionRegion.yMax >= NON_BLACK_YMAX &&
          (captionRegion.yHigh ?? 0) > 0;
        checks.push(
          makeCheck(
            'S5 caption region non-black',
            nonBlack,
            `YMAX >= ${NON_BLACK_YMAX} and YHIGH > 0`,
            `YMAX=${captionRegion.yMax ?? '-'}, YHIGH=${captionRegion.yHigh ?? '-'}, YAVG=${
              captionRegion.yAvg ?? '-'
            }`,
            CAPTION_REGION,
          ),
        );
      } catch (error) {
        const message =
          error instanceof Error ? sanitizeDiagnostic(error.message) : 'unknown error';
        checks.push(
          makeCheck('S5 caption region non-black', false, 'signalstats result', 'error', message),
        );
      }
    } else {
      checks.push(
        makeCheck(
          'S5 PNG written',
          false,
          'frame.png written',
          'missing',
          'FFmpeg produced no frame',
        ),
      );
    }

    await copyFile(captionsPath, path.join(OUTPUT_DIR, OUTPUT_ASS));
  } finally {
    if (tempDir !== null) {
      await rm(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    }
  }

  const pass = checks.every((check) => check.pass);
  const report = {
    task: 'T-007b',
    spike: 'S5',
    generatedAt: new Date().toISOString(),
    machine: {
      platform: process.platform,
      arch: process.arch,
      node: process.version,
    },
    ffmpeg: {
      version: ffmpegEvidence.versionLine,
      configuration: ffmpegEvidence.configurationLine,
      features: ffmpegEvidence.features,
    },
    font: { ...fontEvidence, selection: fontSelection },
    filter,
    command: {
      executable: relativeRepoPath(FFMPEG_PATH),
      cwd: 'temporary workspace with spaces and Devanagari characters',
      args: frameArgs,
    },
    canvas: {
      width: WIDTH,
      height: HEIGHT,
      frameRate: FRAME_RATE,
      durationSeconds: DURATION_SECONDS,
      seekSeconds: SEEK_SECONDS,
      extractedFrame: 'frame.png',
    },
    ass: {
      path: relativeRepoPath(path.join(OUTPUT_DIR, OUTPUT_ASS)),
      bytes: Buffer.byteLength(ass, 'utf8'),
      events: EVENTS,
      devanagariWords: DEVANAGARI_WORDS.map(({ text }) => text),
      seekCs: SEEK_CS,
    },
    png:
      png === null
        ? null
        : {
            path: relativeRepoPath(path.join(OUTPUT_DIR, OUTPUT_PNG)),
            width: png.width,
            height: png.height,
            sizeBytes: png.sizeBytes,
            codecName: png.codecName,
            pixelFormat: png.pixelFormat,
          },
    captionRegion:
      captionRegion === null
        ? null
        : {
            crop: CAPTION_REGION,
            yMin: captionRegion.yMin,
            yMax: captionRegion.yMax,
            yAvg: captionRegion.yAvg,
            yHigh: captionRegion.yHigh,
            nonBlack:
              captionRegion.yMax !== null &&
              captionRegion.yMax >= NON_BLACK_YMAX &&
              (captionRegion.yHigh ?? 0) > 0,
          },
    ffmpegExitCode: renderExit,
    pass,
    checks,
  };
  await writeJsonFile(path.join(OUTPUT_DIR, 'report.json'), report);

  console.log('');
  console.log(`S5 report (${checks.filter((check) => check.pass).length}/${checks.length} checks)`);
  printChecks(checks);
  console.log('');
  console.log(
    `png: ${relativeRepoPath(path.join(OUTPUT_DIR, OUTPUT_PNG))}${
      png === null ? ' (missing)' : ` (${png.width}x${png.height}, ${png.sizeBytes} bytes)`
    }`,
  );
  console.log(`report: ${relativeRepoPath(path.join(OUTPUT_DIR, 'report.json'))}`);
  console.log('');
  if (pass) {
    console.log('RESULT: PASS (automated); human visual inspection pending');
  } else {
    console.log('RESULT: FAIL — inspect report.json and the PNG before recording a spike result');
  }
  process.exitCode = pass ? 0 : 1;
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? sanitizeDiagnostic(error.message) : 'unknown error';
  console.error(`S5 FAILED: ${message}`);
  process.exitCode = 1;
});
