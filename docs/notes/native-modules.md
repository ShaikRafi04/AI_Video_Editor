# Native modules: better-sqlite3 ABI workflow

`@ave/core` and `apps/desktop` both depend on `better-sqlite3@13.2.0`. It is the
only compiled native module in the project and the single source of truth for
project persistence (D-05).

## Why a preflight exists

`better-sqlite3` 13.2.0 is N-API based and ships prebuilt binaries in
`node_modules/better-sqlite3/prebuilds/<platform>-<arch>.node` (for example
`win32-x64.node`, `linux-x64.node`, `darwin-arm64.node`). N-API binaries load
in both Node 24 and Electron 45 without recompiling, so CI and normal desktop
packaging never need `node-gyp`, Python or C++ build tools.

However, `better-sqlite3`'s own loader checks compiled `node-gyp` outputs first:

1. `build/Debug/better_sqlite3.node`
2. `build/Release/better_sqlite3.node`
3. `prebuilds/<platform>-<arch>.node`

That order creates a **shadowing hazard**:

- `electron-rebuild` writes `build/Release/better_sqlite3.node` for Electron's
  ABI. Node/Vitest then picks the Electron build and fails with
  `ERR_DLOPEN_FAILED` / `NODE_MODULE_VERSION` mismatch instead of using the
  shipped N-API prebuild.
- `node-gyp rebuild` writes the same path for Node's ABI. The packaged or
  development Electron app then picks the Node build and fails to load it.

Because `pnpm` links both packages to the same store directory, the shadowed
file is shared by `@ave/core` tests and the desktop app.

## Scripts

Root `package.json`:

| Script | What it does |
| --- | --- |
| `pnpm native:node` | Fast load preflight: imports `better-sqlite3` from `@ave/core` and runs a trivial query under Node. If loading fails, removes a shadowed `build/Release/better_sqlite3.node` (and `build/Debug`) and retries once against the shipped prebuild. Never runs `node-gyp`. Wired into `pnpm test` before Vitest. |
| `pnpm native:node:rebuild` | Explicit fallback source build for the current Node runtime via `node-gyp rebuild`, using the `node-gyp` already installed under `@electron/rebuild`. Requires Python and a C++ toolchain on Windows. Writes a Node-specific `build/Release` binding, so run `pnpm native:electron` before Electron development or packaging. |
| `pnpm native:electron` | `pnpm -F @ave/desktop run rebuild:native` (`electron-rebuild -f -w better-sqlite3 --module-dir .`). Explicit fallback build for Electron 45. Writes an Electron-specific `build/Release` binding; run `pnpm native:node` to clean the shadow before Node tests. |

## Normal workflow

1. Install with `pnpm install`. Nothing is compiled; prebuilds are used.
2. Run `pnpm test` / `pnpm verify`. `native:node` runs first and confirms the
   prebuild loads. If a previous Electron rebuild left a shadowed binding, the
   preflight deletes it and the prebuild takes over.
3. Run the desktop app (`pnpm dev`) or package it (`pnpm -F @ave/desktop pack`).
   The prebuilt N-API binary is unpacked by electron-builder (`asarUnpack`) and
   copied through `npmRebuild: false` as recorded in ADR-0004.
4. Only if the prebuild for a platform is missing or fails to load, use the
   explicit fallback: `pnpm native:node:rebuild` for Node tests, then
   `pnpm native:electron` before Electron work (or the reverse when returning
   to tests; `native:node` cleans the shadow automatically).

CI (`windows-latest` and `ubuntu-latest`) uses only the prebuild path:
`pnpm verify` runs `native:node` as part of `pnpm test` and never invokes
`node-gyp`.
