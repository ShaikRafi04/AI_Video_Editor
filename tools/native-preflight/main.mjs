import { spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const coreRequire = createRequire(path.join(repoRoot, 'packages', 'core', 'package.json'));

function errorCode(error) {
  return typeof error === 'object' && error !== null && typeof error.code === 'string'
    ? error.code
    : undefined;
}

function loadUnderNode(requireFn) {
  const Database = requireFn('better-sqlite3');
  const db = new Database(':memory:');
  try {
    db.prepare('SELECT sqlite_version() AS version').get();
  } finally {
    db.close();
  }
}

function resolvePackageDirectory(requireFn) {
  return path.dirname(requireFn.resolve('better-sqlite3/package.json'));
}

function removeShadowedBindings(packageDirectory) {
  let removed = false;
  for (const configuration of ['Release', 'Debug']) {
    const bindingPath = path.join(packageDirectory, 'build', configuration, 'better_sqlite3.node');
    if (existsSync(bindingPath)) {
      rmSync(bindingPath, { force: true });
      removed = true;
    }
  }
  return removed;
}

function clearPackageCache(requireFn, packageDirectory) {
  const prefix = `${packageDirectory}${path.sep}`;
  for (const key of Object.keys(requireFn.cache)) {
    if (key.startsWith(prefix)) delete requireFn.cache[key];
  }
}

function attemptLoad() {
  try {
    loadUnderNode(coreRequire);
    return { ok: true, code: undefined };
  } catch (error) {
    return { ok: false, code: errorCode(error) };
  }
}

function verifyNodeBinding() {
  let packageDirectory;
  try {
    packageDirectory = resolvePackageDirectory(coreRequire);
  } catch {
    console.error('native:node failed: better-sqlite3 is not installed. Run pnpm install.');
    return false;
  }

  let result = attemptLoad();
  if (result.ok) {
    console.log(`native:node: better-sqlite3 loaded under Node ${process.versions.node}.`);
    return true;
  }

  if (removeShadowedBindings(packageDirectory)) {
    clearPackageCache(coreRequire, packageDirectory);
    result = attemptLoad();
    if (result.ok) {
      console.log('native:node: removed a shadowed compiled binding; loaded the N-API prebuild.');
      return true;
    }
  }

  const suffix = result.code === undefined ? '' : ` (${result.code})`;
  console.error(`native:node failed: better-sqlite3 could not load under Node${suffix}.`);
  console.error('If the N-API prebuild is unavailable, run `pnpm native:node:rebuild`.');
  return false;
}

function rebuildForNode() {
  let packageDirectory;
  try {
    packageDirectory = resolvePackageDirectory(coreRequire);
  } catch {
    console.error('native:node:rebuild failed: better-sqlite3 is not installed. Run pnpm install.');
    process.exit(1);
  }

  let nodeGypPath;
  try {
    const desktopRequire = createRequire(path.join(repoRoot, 'apps', 'desktop', 'package.json'));
    const electronRebuildPath = desktopRequire.resolve('@electron/rebuild');
    nodeGypPath = createRequire(electronRebuildPath).resolve('node-gyp/bin/node-gyp.js');
  } catch {
    console.error('native:node:rebuild failed: node-gyp is unavailable. Run pnpm install.');
    process.exit(1);
  }

  console.log('native:node:rebuild: compiling better-sqlite3 for the current Node runtime...');
  const result = spawnSync(process.execPath, [nodeGypPath, 'rebuild'], {
    cwd: packageDirectory,
    stdio: 'inherit',
    windowsHide: true,
  });
  if (result.error !== undefined) {
    console.error(`native:node:rebuild failed: ${errorCode(result.error) ?? 'spawn failed'}.`);
    process.exit(1);
  }
  if (result.status !== 0) {
    console.error(`native:node:rebuild failed with exit code ${String(result.status)}.`);
    process.exit(1);
  }
}

if (process.argv.includes('--rebuild')) rebuildForNode();
if (!verifyNodeBinding()) process.exit(1);
