import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function isInsideRepo(filePath) {
  const relative = path.relative(REPO_ROOT, filePath);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function hasNodeModulesSegment(filePath) {
  return filePath.split(path.sep).some((segment) => segment === 'node_modules');
}

function isRelativeJsSpecifier(specifier) {
  return (specifier.startsWith('./') || specifier.startsWith('../')) && specifier.endsWith('.js');
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      isRelativeJsSpecifier(specifier) &&
      context.parentURL !== undefined &&
      context.parentURL.startsWith('file:')
    ) {
      let parentPath = null;
      try {
        parentPath = fileURLToPath(context.parentURL);
      } catch {
        parentPath = null;
      }
      if (parentPath !== null && isInsideRepo(parentPath) && !hasNodeModulesSegment(parentPath)) {
        const targetPath = path.resolve(path.dirname(parentPath), specifier);
        if (isInsideRepo(targetPath) && !hasNodeModulesSegment(targetPath)) {
          const tsPath = `${targetPath.slice(0, -'.js'.length)}.ts`;
          if (existsSync(tsPath) && !existsSync(targetPath)) {
            return { url: pathToFileURL(tsPath).href, shortCircuit: true };
          }
        }
      }
    }
    return nextResolve(specifier, context);
  },
});
