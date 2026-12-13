# ADR-0004: T-006 Desktop Skeleton Implementation Decisions

- **Date:** 2026-12-12
- **Status:** Accepted
- **Related Decision / Section:** PRD §7.2–§7.4, §7.6, §14.1, §17.6, §17.7; decisions D-03, D-04, D-18, D-19; AGENTS.md; PLAYBOOK.md (`T-006`); ADR-0003

## Context
The `T-006` card describes a single-phase Electron scaffold with module output, `asarUnpack` for `resources/bin`, and a source rebuild of `better-sqlite3` via `@electron/rebuild`. The repository layout (the binary tree lives outside `apps/desktop`), Electron 45's sandboxed preload requirements, the Vite/electron-vite module formats, and the N-API prebuild shipped by `better-sqlite3` 13.2.0 require concrete choices the card does not spell out. Those choices must be recorded before implementation drifts from the card.

## Decision

1. **Two-phase delivery.** `T-006` is delivered as two independently reviewable changes:
   - `T-006a`: Electron shell, hardened window/session configuration, exact PRD §14.1 CSP, typed and validated `ping` IPC, and a minimal React/Tailwind renderer.
   - `T-006b`: SQLite database with WAL and a trivial table, electron-builder packaging, `resources/bin` packaging, and the packaged-app end-to-end test.
   `T-006` remains the acceptance gate; the card's database and packaged-app criteria are not complete until `T-006b`.

2. **CommonJS main and preload.** `apps/desktop/package.json` has no `"type": "module"`. Main and preload are emitted as CommonJS because a preload script with `sandbox: true` cannot be an ES module. The renderer remains a bundled browser ES module. The electron-vite config is named `electron.vite.config.mts` so the configuration file itself stays ESM.

3. **Preload dependency bundling.** `preload.build.externalizeDeps: false` bundles `zod` into `out/preload/index.js`, because a sandboxed preload can only `require('electron')` and cannot resolve `node_modules`.

4. **No React Fast Refresh plugin.** `@vitejs/plugin-react` is intentionally omitted so the production CSP can remain `script-src 'self'` with no inline-script or eval exception. Development therefore uses full page reloads. If Fast Refresh becomes required, it must be added with a development-only CSP extension and a new decision; the production CSP may not be weakened.

5. **Exact CSP delivery.** The renderer HTML contains the exact PRD §14.1 policy as a `<meta http-equiv="Content-Security-Policy">` element. The Playwright suite asserts the exact string. A live development probe confirmed that Vite's HMR connection succeeds, the renderer mounts, and `window.api.ping()` returns `pong` under the same policy, so no development-only CSP extension is needed.

6. **Defence in depth in the shell.** `app.enableSandbox()` is called before ready. Every created `webContents` denies `window.open`, blocks external `will-navigate` and `will-redirect`, and blocks `will-attach-webview`. Permission request and permission check handlers deny everything. Navigation is allowed only to the exact packaged file URL or the development origin. The `ping` handler validates its argument tuple with zod and accepts only the main frame of the current app window; the check is performed before returning a response.

7. **Test layout and runners.** The PRD-named Playwright suite lives at `apps/desktop/tests/security.spec.ts`. Desktop Vitest runs only `apps/desktop/test/**`. The root Vitest script excludes `apps/desktop/tests/**` so `pnpm verify` never starts Electron. `test:e2e` builds the app and then runs Playwright; Playwright launches the app directory with an isolated `APPDATA` path containing spaces and non-ASCII characters.

8. **`resources/bin` packaging.** The binary tree is outside `apps/desktop`, so `asarUnpack` cannot place it. electron-builder uses `extraResources` with `from: ../../resources/bin` and `to: bin`, producing the complete real-file tree at `process.resourcesPath/bin` as required by PRD §7.7. `asarUnpack` remains the mechanism for `better-sqlite3` itself.

9. **Packaging command.** The card's `pnpm -F @ave/desktop pack` is ambiguous: bare `pnpm ... pack` runs pnpm's tarball command. The supported invocation is `pnpm -F @ave/desktop run pack`, whose script runs `electron-builder --dir` and produces `dist/win-unpacked/AVE.exe`.

10. **Native module strategy.** `better-sqlite3` 13.2.0 is N-API based and ships a `win32-x64` prebuild, so a source rebuild is not the default. `@electron/rebuild` remains an allow-listed dependency with an opt-in `rebuild:native` script as the fallback. electron-builder's `npmRebuild: false` is set only after the packaged Electron 45 application proves the prebuild loads and WAL works. If that proof fails, the explicit rebuild script (and a local Python/VS Build Tools source build) is used. Switching to `node:sqlite` is not authorized by this ADR; D-03 requires a separate ADR.

11. **Names and paths.** `productName` is `AVE`, so Electron's `userData` is `%APPDATA%\AVE` and the database is `%APPDATA%\AVE\ave.db`. The packaged executable is `dist/win-unpacked/AVE.exe`.

12. **Skeleton scope.** The renderer contains only the AVE heading, a ping button, and a status line. No editor UI, media protocol, project model, or timeline behaviour is added in `T-006`.

## Consequences
- `T-006a` can be security-reviewed and committed independently; `T-006b` must still satisfy the card's database and packaged-app criteria before `T-006` is done.
- CommonJS main/preload is required by the sandbox; changing it later requires revisiting the preload format and CSP together.
- Copying `resources/bin` with `extraResources` increases installer size and packaging time, but keeps binaries as real files at the runtime path specified by the PRD.
- Omitting the React plugin costs Fast Refresh in development but keeps the production CSP exact.
- The N-API prebuild avoids a local Python dependency while leaving an explicit, tested fallback path.
- Playwright and Vitest remain separate runners; `pnpm verify` stays fast and does not require a display or Electron launch.

## Addendum (2026-12-13)
- **Workspace build-script allow-list:** `pnpm-workspace.yaml` sets `allowBuilds: { electron-winstaller: true }` because `electron-builder@26.18.1` pulls `electron-winstaller@5.4.0` as a transitive dependency whose build step pnpm 12 otherwise blocks by default. No other package (including `better-sqlite3`, which uses N-API prebuilds) is enabled in `allowBuilds`.
