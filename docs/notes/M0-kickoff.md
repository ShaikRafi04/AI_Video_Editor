# Milestone M0 Kickoff — Foundations

- **Date:** 2026-12-11
- **Status:** Stage 0 complete enough to start `T-001` (commit docs before launching `T-001`)
- **PRD Sections Reviewed:** §7.4, §7.5, §7.6, §16.1, §17; `AGENTS.md`; `docs/PROGRESS.md`; `docs/notes/00-doc-check.md`

---

## Environment & Terminal Checks (Recorded Separately)

Do not assume Normal PowerShell, Antigravity, and OpenCode share the same `PATH` or Node toolchain:

| Environment | Observed / Verified Toolchain | Notes |
|---|---|---|
| **Normal PowerShell** (user-verified) | `fnm 1.39.0`, `Node 24.22.3`, `npm 11.19.1`, `Corepack 0.36.0`, `pnpm 12.28.0`, `Git 2.56.1.windows.2`, Visual Studio 2026 C++ Build Tools x64 | Matches PRD/CI Node 24 baseline and has C++ build tools for `better-sqlite3`. |
| **Antigravity sandboxed terminal** (observed directly) | `git 2.56.1.windows.2`, `node v26.14.0`, `npm 11.21.3`; `corepack` and `pnpm` not found (`CommandNotFoundException`) | Sandbox blocks PowerShell profile and `%APPDATA%\fnm` (`Access is denied`), so `fnm`-managed Node 24 and `pnpm` are not on the sandbox `PATH`. |
| **OpenCode integrated terminal** (user-verified) | `Node.js v24.22.3`, `pnpm 12.28.0`; `fnm`-managed executable paths appear first in `where.exe` output | Matches Normal PowerShell's `fnm`-managed Node 24 and `pnpm` baseline (`npm` and `Corepack` versions not independently checked in OpenCode). |

---

## 1. What Exists vs. What M0 Needs (10-Line Summary)

1. A Git repository exists at the workspace root (`main` branch, commits `d5a1e30` and `57acd74`) with `AGENTS.md`, `.gitignore`, `docs/PRD.md`, `docs/PLAYBOOK.md`, `docs/PROGRESS.md`, `docs/QUESTIONS.md`, `docs/adr/{0000-template,0001-t001-dev-dependencies,0002-package-dependency-boundaries}.md`, `docs/appendix-a/{time.ts,schema.ts}`, and `docs/notes/00-doc-check.md`.
2. Stage 0 progress: Normal PowerShell (`fnm 1.39.0`, `Node 24.22.3`, `npm 11.19.1`, `Corepack 0.36.0`, `pnpm 12.28.0`, `Git 2.56.1.windows.2`, VS 2026 C++ Build Tools x64) and OpenCode integrated terminal (`Node.js v24.22.3`, `pnpm 12.28.0`, `fnm`-managed paths first in `where.exe`) are verified; OpenCode comprehension check passed; test corpus has English and Hindi complete, a 1:41 Hinglish supplementary sample (full-length Hinglish pending), and phone VFR optional/pending.
3. No `package.json`, `pnpm-workspace.yaml`, or `tsconfig.base.json` exists yet.
4. None of `packages/{schema,media,asr,ai,interchange,core}` or `apps/{desktop,cli}` exist yet.
5. No ESLint, Prettier, Vitest, or `dependency-cruiser` boundary check is configured, and `pnpm verify` does not exist yet.
6. No CI workflow (`.github/workflows/verify.yml`) exists.
7. `@ave/schema` has not been created or tested against Appendix A.
8. `tools/fetch-binaries` and `resources/bin/<platform>/` (pinned FFmpeg, FFprobe, `whisper-cli`) do not exist yet.
9. `tools/gen-fixtures` and synthetic test media (`fixtures/generated/`) do not exist yet.
10. `apps/desktop` Electron skeleton, `better-sqlite3` native build, and spikes `S2`, `S5`, and `S7` are not yet implemented or verified.

---

## 2. M0 Task Cards in Recommended Order (with Tool Routing & Splits)

1. **`T-002` — Agent rules and docs** *(Done in Stage 0)*: Committed `AGENTS.md`, `docs/*`, `.gitignore`.
2. **`T-001` — Repo scaffold (`S`, `[OpenCode]` → `[Antigravity]` review)**:
   - `pnpm` workspace (`@ave/{schema,media,asr,ai,interchange,core}`, `apps/{desktop,cli}`), strict `tsconfig.base.json`, ESLint flat config + Prettier, `dependency-cruiser` enforcing PRD §7.5 boundaries (`ADR-0002`), devDependencies authorized by `ADR-0001`, `pnpm verify`, and `.github/workflows/verify.yml` (Node 24 on Windows + Ubuntu).
3. **`T-003` — `@ave/schema` (`S`, `[OpenCode]` → `[Antigravity]` hash check)**:
   - Copy `docs/appendix-a/{time.ts,schema.ts}` into `packages/schema/src/`, add `ids.ts` (include `trn` alongside `prj, ast, seq, trk, clip, lnk, cap, sty, job, evt, patch`), add unit tests.
4. **`T-004` — `tools/fetch-binaries` (`M`, `[You]` lockfile + `[OpenCode]` script)**:
   - **You** pick pinned Windows FFmpeg/FFprobe & `whisper-cli` builds, compute SHA-256 hashes, and populate `tools/fetch-binaries/lock.json`.
   - **OpenCode** builds `pnpm tools:fetch` (SHA-256 verified before extraction) and `pnpm tools:check` (verifying `subtitles`, `loudnorm`, `silencedetect`, `trim`, `atrim`, `apad`, `afade`, `libx264`, `aac`, `ffprobe`, `whisper-cli`).
5. **`T-005` — `tools/gen-fixtures` (`M`, `[OpenCode]` → `[You]` play media)**:
   - Deterministic FFmpeg fixture generator producing `speech_like_60s.mp4`, `sync_60s.mp4`, `vfr_30s.mp4`, `rotated_10s.mp4`, `fps_25.mp4`, `fps_2997.mp4`, `fps_60.mp4`, and `fixtures.json` with `ffprobe` self-verification.
6. **`T-006` — Desktop skeleton & Spike S7 (`M`, `[OpenCode]` → `[Antigravity]` security review → `[You]` VM/clean test)**:
   - **Recommended split** if diff approaches ~400 lines:
     - `T-006a`: `electron-vite` + React + Tailwind CSS + secure `BrowserWindow` + CSP + `ping` IPC + `better-sqlite3` WAL + Playwright security tests.
     - `T-006b`: `electron-builder` `asarUnpack` packaging (`pnpm -F @ave/desktop pack`) + Spike S7 verification.
7. **`T-007` — Spikes S2 & S5 (`M`, `[OpenCode]` scripts → `[You]` visual check + `docs/spikes.md`)**:
   - `s2-render.ts` (200 reordered cuts, exact frame & PCM sample count check) and `s5-captions.ts` (Devanagari `नमस्ते दोस्तों` burn-in PNG via relative `subtitles`/`fontsdir` cwd).
8. **M0 Exit Gate (`[Antigravity]`)**: Verify `pnpm verify` green and `S2`, `S5`, `S7` recorded as PASS in `docs/spikes.md`.

---

## 3. Five Riskiest Assumptions & Cheap Checks

| # | Risky assumption | Why it matters | Cheap check |
|---|---|---|---|
| 1 | **Isolated Antigravity shell vs. Normal/OpenCode PowerShell & `better-sqlite3` ABI mismatch** | Normal PowerShell and OpenCode's integrated terminal both resolve `fnm`-managed `Node v24.22.3` + `pnpm 12.28.0` (with VS 2026 C++ Build Tools x64 verified in Normal PowerShell), whereas Antigravity's isolated sandboxed terminal sees system `node v26.14.0` without `fnm`/`pnpm`. Native `better-sqlite3` builds depend on the active Node/Electron ABI. | Run `pnpm` commands (`pnpm install`, `pnpm verify`) in OpenCode or Normal PowerShell rather than Antigravity's isolated sandbox; test `better-sqlite3` + `@electron/rebuild` + `electron-builder --dir` in `T-006` (`S7`) with `node:sqlite` as the ADR fallback. |
| 2 | **Windows FFmpeg build includes `libass` + `libharfbuzz` + `libfribidi` + `libx264`** | Prebuilt Windows FFmpeg packages vary; Hindi conjuncts break without HarfBuzz. | Run `pnpm tools:check` in `T-004` and visually inspect the rendered Hindi PNG in `T-007` (`S5`). |
| 3 | **Appendix B segment-render stays frame- and sample-exact on Windows FFmpeg** | Appendix B was verified on FFmpeg 6.1 Linux; Windows builds/versions might differ on `trim`/`atrim`/`apad`. | Run `tools/spikes/s2-render.ts` (`T-007`) with 200 reordered cuts on `speech_like_60s.mp4` before writing `packages/media`. |
| 4 | **OneDrive sync locking files inside the repo** | `node_modules/`, `.git/index.lock`, SQLite WAL files, or `electron-builder` unpacking inside `OneDrive\Desktop` can hit `EBUSY`/`EPERM`. | Watch for file-lock errors during `T-001` `pnpm install` and `T-006`; pause OneDrive sync on this folder or move repo if needed. |
| 5 | **Unused `const Int` in verbatim `schema.ts` breaks `T-003` `pnpm verify`** | `T-003` asks for a verbatim copy of `Appendix A` `schema.ts`, which declares unused `const Int = z.number().int();`. | Confirm ESLint behavior in `T-001`/`T-003`; resolve cleanly (e.g., flag in `QUESTIONS.md` or remove unused line after hash-verifying copy) without weakening lint rules. |

---

## 4. Contradictions Between PRD and Code

No source packages or apps exist yet (`packages/*` and `apps/*` are unscaffolded). Existing spec-to-spec contradictions across `AGENTS.md`, `docs/PRD.md`, and `docs/PLAYBOOK.md` are recorded in [`docs/notes/00-doc-check.md`](00-doc-check.md), with `T-001` dev dependencies and boundaries resolved in `ADR-0001` and `ADR-0002`.
