import { Patch as PatchSchema } from '@ave/schema';

/** Schema-validated patch from PRD Appendix A. */
export type Patch = ReturnType<typeof PatchSchema.parse>;

/** Frame and duration summary carried by a {@link Patch}. */
export type PatchStats = Patch['stats'];

/** An ISO timestamp or an injectable clock returning one. */
export type PatchTimestamp = string | (() => string);
