import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildManifest, serializeManifest } from '../src/definitions.ts';
import { generateFixture } from '../src/generate.ts';
import { binariesAvailable } from '../src/paths.ts';
import { probeFile, validateProbe } from '../src/probe.ts';
import type { FixtureDefinition } from '../src/types.ts';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('fixture generator self-check', () => {
  it.skipIf(!binariesAvailable())(
    'generates a small fixture and verifies it against a generated manifest',
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), 'ave t05 tèst-'));
      tempDirs.push(dir);
      const definition: FixtureDefinition = {
        kind: 'fps',
        name: 'small.mp4',
        purpose: 'Small generator self-check fixture.',
        width: 160,
        height: 90,
        fps: { num: 10, den: 1 },
        frameCount: 10,
      };
      const output = path.join(dir, definition.name);
      const manifest = buildManifest([definition]);
      const manifestPath = path.join(dir, 'fixtures.json');

      await generateFixture(definition, output, dir);
      await writeFile(manifestPath, serializeManifest(manifest), 'utf8');

      expect((await stat(output)).size).toBeGreaterThan(0);
      const probe = await probeFile(output);
      expect(() => validateProbe(manifest.fixtures[0]!, probe)).not.toThrow();

      const written: unknown = JSON.parse(await readFile(manifestPath, 'utf8'));
      expect(written).toEqual(manifest);
    },
  );
});
