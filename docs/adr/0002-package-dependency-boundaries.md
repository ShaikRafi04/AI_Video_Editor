# ADR-0002: Authoritative Package and App Dependency Boundaries (PRD §7.5)

- **Date:** 2026-12-11
- **Status:** Accepted
- **Related Decision / Section:** PRD §7.5 (Repository layout and dependency rules), NFR-009, AGENTS.md (Package boundaries), PLAYBOOK.md (`T-001`), `docs/notes/00-doc-check.md`

## Context
`PLAYBOOK.md` task `T-001` previously summarized the dependency boundaries more strictly and coarsely than `PRD §7.5`—specifically omitting the rule that `ai` may use `asr` types and grouping `apps/desktop` main, `apps/desktop` renderer, and `apps/cli` together under "`apps` import `core` and `schema`". `AGENTS.md` also condensed the boundary rule in prose. Ambiguity between `PRD §7.5` and `PLAYBOOK.md` `T-001` prevents `dependency-cruiser` rules from being specified unambiguously.

## Decision
The table in `PRD §7.5` is the single authoritative specification for dependency boundaries enforced by `pnpm boundaries` (`dependency-cruiser`):
- `packages/schema`: may import nothing internal; must not import any other internal package or app.
- `packages/media`, `packages/asr`, `packages/interchange`: may import `schema`; must not import `core`, `apps`, or each other.
- `packages/ai`: may import `schema`, and may use `asr` types (type-only imports); must not import `core`, `apps`, `media`, `interchange`, or runtime code from `asr`.
- `packages/core`: may import `schema`, `media`, `asr`, `ai`, `interchange`; must not import `electron` or `apps`.
- `apps/desktop` main (and preload): may import `core` and `schema`; must not import renderer code.
- `apps/desktop` renderer: may import `schema` (types only) and its own IPC client; must not import `core`, `apps/desktop` main, or Node/Electron APIs.
- `apps/cli`: may import `core` and `schema`; must not import `electron`.
- All `packages/*`: must not import `electron`.

## Consequences
- `T-001` `dependency-cruiser` rules implement the full `PRD §7.5` matrix verbatim, preserving strict renderer isolation while allowing `packages/ai` to reference `packages/asr` types cleanly.
- Future boundary changes require an explicit ADR before altering `dependency-cruiser` rules.
