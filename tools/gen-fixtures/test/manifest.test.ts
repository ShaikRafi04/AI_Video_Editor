import { describe, expect, it } from 'vitest';
import {
  buildManifest,
  parseManifest,
  PRODUCTION_DEFINITIONS,
  serializeManifest,
} from '../src/definitions.ts';

const EXPECTED_NAMES = [
  'speech_like_60s.mp4',
  'sync_60s.mp4',
  'vfr_30s.mp4',
  'rotated_10s.mp4',
  'fps_25.mp4',
  'fps_2997.mp4',
  'fps_60.mp4',
];

describe('fixture manifest', () => {
  it('describes all seven fixtures from the production definitions', () => {
    const manifest = buildManifest(PRODUCTION_DEFINITIONS);

    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.fixtures.map((fixture) => fixture.name)).toEqual(EXPECTED_NAMES);
    expect(manifest.fixtures.every((fixture) => fixture.purpose.length > 0)).toBe(true);
    expect(manifest.fixtures.map((fixture) => fixture.video.frameCount)).toEqual([
      1798,
      1800,
      expect.any(Number),
      300,
      250,
      300,
      600,
    ]);
  });

  it('serializes deterministically without absolute paths or timestamps', () => {
    const first = serializeManifest(buildManifest(PRODUCTION_DEFINITIONS));
    const second = serializeManifest(buildManifest(PRODUCTION_DEFINITIONS));

    expect(first).toBe(second);
    expect(first).not.toMatch(/[A-Za-z]:\\/);
    expect(first).not.toContain('generatedAt');
    expect(first.endsWith('\n')).toBe(true);
  });

  it('round-trips through the manifest validator', () => {
    const manifest = buildManifest(PRODUCTION_DEFINITIONS);
    const parsed = parseManifest(JSON.parse(serializeManifest(manifest)));

    expect(parsed).toEqual(manifest);
  });

  it('records exact silence and sync timing', () => {
    const manifest = buildManifest(PRODUCTION_DEFINITIONS);
    const speech = manifest.fixtures.find((fixture) => fixture.name === 'speech_like_60s.mp4');
    const sync = manifest.fixtures.find((fixture) => fixture.name === 'sync_60s.mp4');

    expect(speech?.video).toMatchObject({
      width: 1920,
      height: 1080,
      codedWidth: 1920,
      codedHeight: 1088,
    });
    expect(speech?.silenceIntervals?.[0]).toMatchObject({
      startSample: 240_000,
      endSample: 288_000,
    });
    expect(sync?.sync?.flashFrameIndices.slice(0, 3)).toEqual([0, 30, 60]);
    expect(sync?.sync?.beepStartSamples.slice(0, 3)).toEqual([0, 48_000, 96_000]);
    expect(sync?.sync?.beepDurationSamples).toBe(1600);
  });
});
