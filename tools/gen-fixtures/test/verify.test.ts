import { describe, expect, it } from 'vitest';
import { buildManifest, PRODUCTION_DEFINITIONS } from '../src/definitions.ts';
import { validateProbe } from '../src/probe.ts';
import type { ProbeResult } from '../src/types.ts';

function probeFixture(): ProbeResult {
  return {
    streams: [
      {
        index: 0,
        codec_name: 'h264',
        codec_type: 'video',
        width: 1280,
        height: 720,
        coded_width: 1280,
        coded_height: 720,
        pix_fmt: 'yuv420p',
        r_frame_rate: '25/1',
        avg_frame_rate: '25/1',
        nb_frames: '250',
        nb_read_frames: '250',
        duration: '10.000000',
      },
    ],
    format: { duration: '10.000000', size: '12345' },
  };
}

const FPS_25 = buildManifest(PRODUCTION_DEFINITIONS).fixtures.find(
  (fixture) => fixture.name === 'fps_25.mp4',
);
if (!FPS_25) throw new Error('fps_25 fixture is missing');

describe('FFprobe metadata validation', () => {
  it('accepts matching probe metadata', () => {
    expect(() => validateProbe(FPS_25, probeFixture())).not.toThrow();
  });

  it('rejects a mismatched coded width with the fixture and property named', () => {
    const probe = probeFixture();
    const stream = probe.streams[0];
    if (!stream) throw new Error('probe has no video stream');
    stream.coded_width = 640;

    expect(() => validateProbe(FPS_25, probe)).toThrow(/fps_25\.mp4.*codedWidth/i);
  });

  it('rejects a floating-point frame rate and a missing audio stream', () => {
    const probe = probeFixture();
    const stream = probe.streams[0];
    if (!stream) throw new Error('probe has no video stream');
    stream.r_frame_rate = '29.97';

    expect(() => validateProbe(FPS_25, probe)).toThrow(/frame rate/i);

    const speech = buildManifest(PRODUCTION_DEFINITIONS).fixtures.find(
      (fixture) => fixture.name === 'speech_like_60s.mp4',
    );
    if (!speech) throw new Error('speech fixture is missing');
    expect(() => validateProbe(speech, probeFixture())).toThrow(/audio/i);
  });
});
