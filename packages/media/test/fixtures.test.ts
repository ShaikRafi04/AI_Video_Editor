import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { resolveFfprobePath } from '../src/binaries';
import { probe } from '../src/index';

const FIXTURES = path.resolve(import.meta.dirname, '../../../fixtures/generated');
const LIVE = existsSync(resolveFfprobePath()) && existsSync(path.join(FIXTURES, 'fps_25.mp4'));
const describeLive = describe.skipIf(!LIVE);
const dirs: string[] = [];
afterAll(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))));

const EXPECTED = {
  'fps_25.mp4': { fps: { num: 25, den: 1 } },
  'fps_2997.mp4': { fps: { num: 30000, den: 1001 } },
  'fps_60.mp4': { fps: { num: 60, den: 1 } },
  'vfr_30s.mp4': { isVfr: true },
  'rotated_10s.mp4': { rotationDeg: 90 },
  'speech_like_60s.mp4': { audio: true, width: 1920, height: 1080 },
  'sync_60s.mp4': { audio: true },
} as const;

describeLive('live ffprobe fixtures', () => {
  it('probes all seven fixtures with exact rates, VFR, rotation and nullable audio', async () => {
    for (const [name, expected] of Object.entries(EXPECTED)) {
      const result = await probe(path.join(FIXTURES, name));
      expect(result.video, name).not.toBeNull();
      expect(Number.isInteger(result.durationUs) && result.durationUs > 0, name).toBe(true);
      if ('fps' in expected) expect(result.video?.fps, name).toEqual(expected.fps);
      if ('isVfr' in expected) expect(result.video?.isVfr, name).toBe(true);
      if ('rotationDeg' in expected) expect(result.video?.rotationDeg, name).toBe(90);
      if ('width' in expected) {
        expect(result.video, name).toMatchObject({ width: 1920, height: 1080 });
      }
      if ('audio' in expected) {
        expect(result.audio, name).toEqual({ sampleRate: 48000, channels: 2, codec: 'aac' });
      } else {
        expect(result.audio, name).toBeNull();
      }
    }
    const speech = await probe(path.join(FIXTURES, 'speech_like_60s.mp4'));
    expect(Math.abs(speech.durationUs - 59_993_267)).toBeLessThanOrEqual(33_367);
  }, 30_000);

  it('handles spaces, non-ASCII paths, renamed text files and timeouts', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ave probe 视频 '));
    dirs.push(dir);
    const copy = path.join(dir, 'clip copy テスト.mp4');
    await copyFile(path.join(FIXTURES, 'fps_25.mp4'), copy);
    await expect(probe(copy)).resolves.toMatchObject({ video: { fps: { num: 25, den: 1 } } });

    const fake = path.join(dir, 'notes テキスト.mp4');
    await writeFile(fake, 'this is not a video');
    await expect(probe(fake)).rejects.toMatchObject({ code: 'E_MEDIA_UNSUPPORTED' });
    await expect(probe(path.join(FIXTURES, 'fps_25.mp4'), { timeoutMs: 1 })).rejects.toMatchObject({
      code: 'E_INTERNAL',
    });
  });
});
