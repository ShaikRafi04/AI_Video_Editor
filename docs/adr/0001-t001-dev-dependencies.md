# ADR-0001: Authorize T-001 Development Dependencies

- **Date:** 2026-12-11
- **Status:** Accepted
- **Related Decision / Section:** PRD §17.6 (Initial dependency allow-list), PRD §7.4, AGENTS.md (Rules), PLAYBOOK.md (`T-001`)

## Context
`AGENTS.md` prohibits adding dependencies outside the initial allow-list in `PRD §17.6` without an ADR. While `PRD §17.6` lists core runtime, UI, logging, and testing packages (`zod`, `immer`, `better-sqlite3`, `@electron/rebuild`, `ulid`, `electron`, `electron-vite`, `electron-builder`, `react`, `react-dom`, `zustand`, `tailwindcss`, `shadcn/ui`, `lucide-react`, `jassub`, `execa`, `fast-xml-parser`/`xmlbuilder2`, `pino`, `vitest`, `fast-check`, `@playwright/test`, `onnxruntime-node`), implementing `T-001` (Repo scaffold) requires TypeScript compilation, linting, formatting, Node type definitions, and package-boundary verification tools that are referenced by `PRD §7.4`, `§7.5`, and `PLAYBOOK.md` `T-001` but not enumerated in `§17.6`.

## Decision
Authorize the following development dependencies for `T-001` and repository-wide `pnpm verify` tooling:
- `typescript`
- `eslint`
- `typescript-eslint`
- `prettier`
- `dependency-cruiser`
- `@types/node`

Actual package versions must be pinned during `T-001` implementation using `npm view <package> version` (never from memory, per decision `D-29`). This ADR does not authorize installing packages ahead of `T-001` or adding any unlisted runtime dependencies.

## Consequences
- `T-001` can implement `typecheck`, `lint`, `boundaries`, and `test` scripts under `pnpm verify` in compliance with `AGENTS.md` and `PRD §17.6`.
- `pnpm-lock.yaml` must only be updated via `pnpm` during `T-001` and subsequent tasks.
- Any additional development or runtime dependency outside `PRD §17.6` and this ADR still requires a separate ADR before installation.
