import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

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
      const target = new URL(specifier, context.parentURL);
      const tsTarget = new URL(target.href.replace(/\.js$/, '.ts'));
      if (tsTarget.protocol === 'file:') {
        const tsPath = fileURLToPath(tsTarget);
        const jsPath = fileURLToPath(target);
        if (existsSync(tsPath) && !existsSync(jsPath)) {
          return { url: pathToFileURL(tsPath).href, shortCircuit: true };
        }
      }
    }
    return nextResolve(specifier, context);
  },
});
