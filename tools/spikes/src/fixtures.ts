import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  ManifestSchema,
  type FixtureExpectation,
  type Manifest,
} from '../../gen-fixtures/src/types.ts';
import { REPO_ROOT } from './exec.ts';

export const FIXTURES_DIR = path.join(REPO_ROOT, 'fixtures', 'generated');
export const MANIFEST_PATH = path.join(FIXTURES_DIR, 'fixtures.json');

export async function loadManifest(): Promise<Manifest> {
  const raw = await readFile(MANIFEST_PATH, 'utf8');
  const parsed: unknown = JSON.parse(raw);
  return ManifestSchema.parse(parsed);
}

export function requireFixture(manifest: Manifest, name: string): FixtureExpectation {
  const fixture = manifest.fixtures.find((entry) => entry.name === name);
  if (!fixture) {
    throw new Error(
      `fixtures/generated/fixtures.json has no entry for ${name}; run pnpm fixtures first.`,
    );
  }
  return fixture;
}

export function fixturePath(name: string): string {
  return path.join(FIXTURES_DIR, name);
}

export async function requireFixtureFile(name: string): Promise<string> {
  const filePath = fixturePath(name);
  try {
    await access(filePath);
  } catch {
    throw new Error(`fixtures/generated/${name} is missing; run pnpm fixtures first.`);
  }
  return filePath;
}
