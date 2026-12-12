import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildManifest,
  EXPECTED_FIXTURE_NAMES,
  PRODUCTION_DEFINITIONS,
  serializeManifest,
} from './definitions.ts';
import { generateFixture } from './generate.ts';
import { assertBinaries } from './paths.ts';
import { verifyFixture } from './probe.ts';
import type { Manifest } from './types.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
export const DEFAULT_OUTPUT_DIR = path.join(repoRoot, 'fixtures', 'generated');

function validateProductionSet(manifest: Manifest): void {
  const names = manifest.fixtures.map((fixture) => fixture.name);
  if (
    names.length !== EXPECTED_FIXTURE_NAMES.length ||
    EXPECTED_FIXTURE_NAMES.some((name) => !names.includes(name))
  ) {
    throw new Error(`Expected seven production fixtures, found: ${names.join(', ')}`);
  }
}

/** Generate, probe, verify and publish all seven fixtures. */
export async function runFixtures(outputDir = DEFAULT_OUTPUT_DIR): Promise<Manifest> {
  assertBinaries();
  await mkdir(outputDir, { recursive: true });
  const staging = await mkdtemp(path.join(outputDir, '.staging-'));
  try {
    const manifest = buildManifest(PRODUCTION_DEFINITIONS);
    validateProductionSet(manifest);
    const definitionsByName = new Map(
      PRODUCTION_DEFINITIONS.map((definition) => [definition.name, definition]),
    );

    for (const expectation of manifest.fixtures) {
      const definition = definitionsByName.get(expectation.name);
      if (!definition) throw new Error(`No generator definition for ${expectation.name}`);
      const stagedPath = path.join(staging, expectation.name);
      console.log(`Generating ${expectation.name}`);
      await generateFixture(definition, stagedPath, staging);
      console.log(`Verifying ${expectation.name}`);
      await verifyFixture(stagedPath, expectation, staging);
    }

    const stagedManifest = path.join(staging, 'fixtures.json');
    await writeFile(stagedManifest, serializeManifest(manifest), 'utf8');

    for (const expectation of manifest.fixtures) {
      const destination = path.join(outputDir, expectation.name);
      await rm(destination, { recursive: true, force: true });
      await rename(path.join(staging, expectation.name), destination);
    }
    const manifestPath = path.join(outputDir, 'fixtures.json');
    await rm(manifestPath, { recursive: true, force: true });
    await rename(stagedManifest, manifestPath);
    return manifest;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/** CLI entry point. Returns the process exit code. */
export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  if (argv.length > 0) {
    console.error(`Unknown arguments: ${argv.join(', ')}`);
    return 1;
  }
  try {
    const manifest = await runFixtures();
    console.log(`Generated and verified ${manifest.fixtures.length} fixtures.`);
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === path.resolve(fileURLToPath(import.meta.url))) {
  main().then((code) => {
    process.exitCode = code;
  });
}
