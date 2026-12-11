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
