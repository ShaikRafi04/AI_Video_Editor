import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const fixtureDir = path.join(repoRoot, 'tools', 'boundary-fixtures', 'schema-imports-core');

function depcruiseBin(): string {
  const entry = fileURLToPath(import.meta.resolve('dependency-cruiser'));
  return path.resolve(path.dirname(entry), '../../bin/dependency-cruiser.mjs');
}

// dependency-cruiser runs in a child process; allow for startup under a fully parallel suite.
it('reports a schema file that imports core as a boundary violation', { timeout: 20_000 }, () => {
  const result = spawnSync(
    process.execPath,
    [
      depcruiseBin(),
      '--config',
      path.join(repoRoot, '.dependency-cruiser.cjs'),
      '--output-type',
      'err',
      'packages',
    ],
    { cwd: fixtureDir, encoding: 'utf8' },
  );

  const output = `${result.stdout}${result.stderr}`;
  expect(result.error).toBeUndefined();
  expect(result.status).not.toBe(0);
  expect(output).toContain('schema-no-internal');
  expect(output).toContain('packages/schema/src/index.js');
});
