import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { probe } from '../src/index';
import { mapFfprobeFailure, parseProbeOutput } from '../src/probe';

const VIDEO = {
  codec_type: 'video',
  codec_name: 'h264',
  width: 1280,
  height: 720,
  pix_fmt: 'yuv420p',
  r_frame_rate: '25/1',
  avg_frame_rate: '25/1',
};
const AUDIO = { codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2 };
const raw = (streams: unknown[], duration = '10.000000') => ({
  streams,
  format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', duration },
});
const FILE = path.join(import.meta.dirname, '../package.json');

describe('parseProbeOutput', () => {
  it('maps nullable streams, rejects unusable input and ignores cover art', () => {
    const videoOnly = parseProbeOutput(raw([VIDEO]));
    expect(videoOnly).toMatchObject({
      durationUs: 10_000_000,
      video: { width: 1280, height: 720, fps: { num: 25, den: 1 }, rotationDeg: 0, isVfr: false },
      audio: null,
    });
    const audioOnly = parseProbeOutput(raw([AUDIO]));
    expect(audioOnly.video).toBeNull();
    expect(audioOnly.audio).toEqual({ sampleRate: 48000, channels: 2, codec: 'aac' });
    expect(() => parseProbeOutput(raw([]))).toThrowError(
      expect.objectContaining({ code: 'E_MEDIA_UNSUPPORTED' }),
    );
    const cover = parseProbeOutput(raw([{ ...VIDEO, disposition: { attached_pic: 1 } }, AUDIO]));
    expect(cover.video).toBeNull();
  });

  it('parses rationals, rotation, integer duration and both VFR signals', () => {
    const ntsc = parseProbeOutput(
      raw([
        {
          ...VIDEO,
          r_frame_rate: '30000/1001',
          avg_frame_rate: '30000/1001',
          side_data_list: [{ side_data_type: 'Display Matrix', rotation: 90 }],
        },
      ]),
    );
    expect(ntsc.video).toMatchObject({ fps: { num: 30000, den: 1001 }, rotationDeg: 90 });
    expect(parseProbeOutput(raw([{ ...VIDEO, tags: { rotate: '180' } }])).video?.rotationDeg).toBe(
      180,
    );
    expect(parseProbeOutput(raw([VIDEO], '59.993267')).durationUs).toBe(59_993_267);

    const rates = parseProbeOutput(
      raw([{ ...VIDEO, r_frame_rate: '30/1', avg_frame_rate: '811/30' }]),
    );
    expect(rates.video?.isVfr).toBe(true);
    expect(rates.warnings.join(' ')).toMatch(/variable frame rate/i);
    const constant = raw([{ ...VIDEO, r_frame_rate: '30/1', avg_frame_rate: '30/1' }]);
    expect(parseProbeOutput(constant, [3000, 3000]).video?.isVfr).toBe(false);
    expect(parseProbeOutput(constant, [3000, 6000]).video?.isVfr).toBe(true);
  });

  it('classifies ffprobe exits', () => {
    const cases = [
      ['No such file or directory', 'E_MEDIA_MISSING'],
      ['moov atom not found', 'E_MEDIA_UNSUPPORTED'],
      ['Invalid data found when processing input', 'E_MEDIA_UNSUPPORTED'],
      ['error while decoding MB 10 20', 'E_MEDIA_CORRUPT'],
      ['truncated packet', 'E_MEDIA_CORRUPT'],
    ] as const;
    for (const [stderr, code] of cases) expect(mapFfprobeFailure(stderr, 1).code).toBe(code);
  });
});

describe('probe process errors', () => {
  it('maps missing files, binaries, non-zero exits and cancellation', async () => {
    const failing =
      process.platform === 'win32'
        ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'where.exe')
        : '/bin/false';
    const controller = new AbortController();
    controller.abort();
    const cases = [
      [
        path.join(tmpdir(), 'ave missing 文件.mp4'),
        { ffprobePath: process.execPath },
        'E_MEDIA_MISSING',
      ],
      [FILE, { ffprobePath: path.join(tmpdir(), 'ave-no-such-ffprobe') }, 'E_BINARY_MISSING'],
      [FILE, { ffprobePath: failing }, 'E_MEDIA_UNSUPPORTED'],
      [FILE, { ffprobePath: process.execPath, signal: controller.signal }, 'E_CANCELLED'],
    ] as const;
    for (const [source, options, code] of cases) {
      await expect(probe(source, options)).rejects.toMatchObject({ code });
    }
  });
});
