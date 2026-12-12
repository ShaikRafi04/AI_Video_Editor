import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type { z as ZodNamespace } from 'zod';

const schemaPackagePath = fileURLToPath(
  new URL('../../../packages/schema/package.json', import.meta.url),
);
const requireFromSchema = createRequire(schemaPackagePath);

/** Reuse the workspace-pinned zod instance; T-005 adds no dependencies. */
export const z = (requireFromSchema('zod') as { z: typeof ZodNamespace }).z;
