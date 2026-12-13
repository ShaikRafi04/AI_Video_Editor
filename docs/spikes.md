# Spike Results

A spike is recorded as PASS only after the human clean-run verification named in PRD §16.1 is complete.
Automated results are preliminary evidence, not milestone sign-off.

| ID | Date | Machine | Result | Evidence | Notes |
|---|---|---|---|---|---|
| S7 | 2026-12-13 | Windows 11 x64 developer machine (Windows 10.0.26300), Node 24.22.3, pnpm 12.28.0, Electron 45.7.0 | **PASS (T-006b skeleton scope)** | `pnpm install --frozen-lockfile`, `pnpm verify` (29 files / 125 tests), `pnpm -F @ave/desktop run test:e2e` (8/8), `pnpm -F @ave/desktop run pack` (`dist/win-unpacked/AVE.exe`, `electron-builder 26.18.1`, `Electron 45.7.0`), and `pnpm -F @ave/desktop run test:e2e:packaged` (5/5) all passed. Human clean-folder check (2026-12-13): copied `dist/win-unpacked` to `C:\ave-s7-test\app` outside the repo, launched `AVE.exe` with `--user-data-dir="C:\ave-s7-test\clean profile"` from `C:\ave-s7-test`, confirmed the window rendered and Ping returned `pong`, closed cleanly, verified `ave.db` (12,288 bytes) was created with no leftover WAL/SHM files, and cleaned up `C:\ave-s7-test`. | Packaged E2E uses an isolated `--user-data-dir` temp path containing spaces and non-ASCII characters (Electron on Windows resolves `userData` from the known folder, not the `APPDATA` environment variable); the human clean-folder launch verified standalone execution outside the repo with spaces in `--user-data-dir`. PRD §16.1 also specifies `ffmpeg` execution and `ave-media` seeking, which belong to later milestones and will be verified when added. |

## Pending human verification

- None for `T-006b` skeleton scope (`S7` clean-folder launch completed 2026-12-13; `ffmpeg` execution and `ave-media` seeking will be verified in later milestones).
