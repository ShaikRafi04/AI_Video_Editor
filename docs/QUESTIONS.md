# Open Questions

Agents must STOP and record ambiguities or spec conflicts here before guessing or altering locked decisions (PRD §A.3).

<!-- Template:
## [Date] [Task ID] — Short title
- **Context:** What you were implementing and which sections/files conflict.
- **Question:** What decision is needed.
- **Options:** Possible resolutions (if any).
- **Status:** Open / Resolved (link ADR or section).
-->

## 2026-12-11 T-001 — Development dependencies not listed in PRD §17.6
- **Context:** Implementing `T-001` (Repo scaffold) requires TypeScript, ESLint, `typescript-eslint`, Prettier, `dependency-cruiser`, and `@types/node`, which are referenced by `PRD §7.4`, `§7.5`, and `PLAYBOOK.md` `T-001` but not explicitly listed in `PRD §17.6`. `AGENTS.md` prohibits adding dependencies outside `PRD §17.6` without an ADR.
- **Question:** Are `typescript`, `eslint`, `typescript-eslint`, `prettier`, `dependency-cruiser`, and `@types/node` authorized for `T-001`?
- **Options:** Authorize via ADR; or restrict tooling to `§17.6` only.
- **Status:** Resolved — Approved by human and recorded in [ADR-0001](adr/0001-t001-dev-dependencies.md). Actual versions must be pinned using `npm view <package> version` during `T-001`.

## 2026-12-11 T-001 — Authoritative package and app dependency boundaries
- **Context:** `PLAYBOOK.md` `T-001` omitted the `PRD §7.5` rule that `ai` may use `asr` types and collapsed `apps/desktop` main, `apps/desktop` renderer, and `apps/cli` into "`apps` import `core` and `schema`".
- **Question:** Should `dependency-cruiser` in `T-001` enforce the simplified `PLAYBOOK.md` summary or the exact `PRD §7.5` boundary table?
- **Options:** Enforce `PLAYBOOK.md` summary (`schema`-only for `ai` and `core`/`schema` for all of `apps`); or enforce the full `PRD §7.5` table.
- **Status:** Resolved — Approved by human and recorded in [ADR-0002](adr/0002-package-dependency-boundaries.md). `PRD §7.5` is authoritative: `ai` may use `asr` types; `apps/desktop` renderer imports only `schema` types and its own IPC client (not `core`); `apps/cli` must not import `electron`; all other boundaries follow `PRD §7.5` exactly.

## 2026-12-11 T-003 — Unused `Int` declaration and Prettier formatting of Appendix A files
- **Context:** `docs/appendix-a/schema.ts` declared an unused `const Int = z.number().int();` (failing `noUnusedLocals: true` in `tsconfig.base.json` and `@typescript-eslint/no-unused-vars` in `eslint.config.mjs`), and the raw formatting of `docs/appendix-a/time.ts` and `docs/appendix-a/schema.ts` conflicted with `.prettierrc.json` (`prettier --check .`), while `T-003` required verbatim copying with SHA-256 verification.
- **Question:** How should `T-003` resolve the unused `Int` declaration and Prettier formatting conflict without weakening TypeScript, ESLint, or Prettier?
- **Options:** Option A1 — remove unused `Int` from `docs/appendix-a/schema.ts`, format both `docs/appendix-a/` files using repository Prettier settings, and treat their resulting SHA-256 hashes as the canonical `T-003` baselines; or Option A2 — remove `Int` and exclude those two files in `.prettierignore`.
- **Status:** Resolved — Approved **Option A1** by human. Removed only `const Int = z.number().int();` from [docs/appendix-a/schema.ts](appendix-a/schema.ts) without modifying `docs/PRD.md`. Both [docs/appendix-a/time.ts](appendix-a/time.ts) and [docs/appendix-a/schema.ts](appendix-a/schema.ts) are to be formatted using repository Prettier settings (via verified Node 24 / `pnpm`), and their resulting SHA-256 hashes become the canonical `T-003` baselines.

## 2026-12-11 T-003 — ID prefixes (`trn`), `Rational` export collision, and `T-003` scope
- **Context:** `PLAYBOOK.md` `T-003` listed 11 ID prefixes while omitting `trn` (used by `Transcript.id` in `schema.ts`), required exporting everything from `src/index.ts` (causing `TS2308` because `time.ts` exports `interface Rational` and `schema.ts` exports `const Rational`), and restricted `CHANGE ONLY` to `packages/schema/**` despite `pnpm` lockfile updates and `docs/PROGRESS.md` updates.
- **Question:** Confirm the complete ID prefix list, collision-free `Rational` re-export strategy, and allowed `T-003` file scope.
- **Options:** Include `trn`, explicitly re-export `Rational` type vs value in `index.ts`, and expand `CHANGE ONLY` scope; or keep original `T-003` card wording.
- **Status:** Resolved — Approved by human: (1) include all 12 prefixes (`prj`, `ast`, `seq`, `trk`, `clip`, `lnk`, `cap`, `sty`, `job`, `evt`, `patch`, `trn`); (2) explicitly export the `Rational` TypeScript type from `time.ts` and the `Rational` Zod schema value from `schema.ts` in `packages/schema/src/index.ts` without `TS2308` conflicts; (3) authorize `T-003` scope: `packages/schema/**`, `docs/appendix-a/**`, `docs/QUESTIONS.md`, `docs/PLAYBOOK.md`, `docs/PROGRESS.md`, `pnpm-lock.yaml` (`pnpm` only).

## 2026-12-11 T-004 — `tsx` runner not authorized by the dependency allow-list
- **Context:** `PLAYBOOK.md` `T-004` requires `pnpm tools:fetch` to run a TypeScript script with `tsx`. `tsx` is not installed, is absent from `PRD §17.6` and [ADR-0001](adr/0001-t001-dev-dependencies.md), and the `T-004` scope permits tool files, `.gitignore`, and root scripts only, not dependency changes.
- **Question:** Should `T-004` add `tsx` and an ADR, or use an existing runner?
- **Options:** Add `tsx` through a new ADR; or run the TypeScript entry point with Node 24 built-in type stripping.
- **Status:** Resolved — Accepted deviation. `T-004` uses `node tools/fetch-binaries/src/fetch.ts` via Node 24 built-in type stripping. The source remains `tsx`-compatible; adding `tsx` still requires a separate ADR.
