# ADR-0003: Authorize T-006 Desktop Development Dependencies

- **Date:** 2026-12-12
- **Status:** Accepted
- **Related Decision / Section:** PRD §17.6 (Initial dependency allow-list), PRD §7.4, PRD §7.6, AGENTS.md (Rules), PLAYBOOK.md (`T-006`)

## Context
`AGENTS.md` prohibits dependencies outside the allow-list in `PRD §17.6` without an ADR. `T-006` requires the Electron toolchain, React, Tailwind CSS, and type declarations that are either implicit peers of allow-listed packages or not listed in §17.6 at all. Installing them without an ADR would make the desktop build non-compliant.

The allow-list already covers `electron`, `electron-vite`, `electron-builder`, `react`, `react-dom`, `tailwindcss`, `better-sqlite3`, `@electron/rebuild`, `zod`, and `@playwright/test`. The following packages are required in addition:

- `vite`: direct peer dependency of `electron-vite` 6 and the config/build type surface used by `electron.vite.config.mts`.
- `@tailwindcss/vite`: the official Tailwind CSS 4 Vite integration; Tailwind 4 does not provide a PostCSS-free build through another allow-listed package.
- `@types/react`, `@types/react-dom`: React 19 does not ship TypeScript declarations.
- `@types/better-sqlite3`: `better-sqlite3` does not ship TypeScript declarations.

## Decision
Authorize exactly these five additional `apps/desktop` development dependencies:

- `vite` `8.4.2`
- `@tailwindcss/vite` `4.3.5`
- `@types/react` `19.3.3`
- `@types/react-dom` `19.3.0`
- `@types/better-sqlite3` `9.6.0`

Versions were re-checked with `npm view <package> version` immediately before installation and pinned exactly. All other `T-006` packages come from `PRD §17.6`; `electron-builder` is pinned to `26.18.1` and `@electron/rebuild` to `4.2.1` when installed in `T-006b`.

This ADR does not authorize any other package, any runtime dependency beyond §17.6, version ranges, or installing a package before the phase that uses it.

## Consequences
- `T-006a` can build and typecheck the Electron shell and React renderer under `pnpm verify`.
- Type-only packages are development dependencies and are not shipped in the packaged application.
- The preload bundles `zod` instead of relying on a runtime `node_modules` lookup, preserving `sandbox: true`.
- Any additional package, or replacing one of these with a different integration, still requires a new ADR before installation.
- `pnpm-lock.yaml` is updated only through `pnpm`; versions above must match the lockfile exactly.
