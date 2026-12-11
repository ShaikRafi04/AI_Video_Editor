# AVE Progress Log

| Date | Task | Tool | Sessions | Result | Notes / follow-ups |
|---|---|---|---|---|---|
| 2026-12-09 | Stage 0 (T-002, 2.5) | Antigravity | 1 | Done | Repo docs, `docs/appendix-a/`, and `docs/notes/00-doc-check.md` committed (`d5a1e30`, `57acd74`) |
| 2026-12-11 | Stage 0 (2.1, 2.4, 2.6) | You + OpenCode | 1 | Partial (ready for M0) | Normal PowerShell verified: `fnm 1.39.0`, `Node 24.22.3`, `npm 11.19.1`, `Corepack 0.36.0`, `pnpm 12.28.0`, `Git 2.56.1.windows.2`, VS 2026 C++ Build Tools x64. OpenCode comprehension check passed. Corpus: English & Hindi complete; Hinglish 1:41 supplementary sample ready (full-length Hinglish pending); Phone VFR optional/pending |
| 2026-12-11 | M0 Kickoff | Antigravity | 1 | Done | Saved/updated `docs/notes/M0-kickoff.md` with separate environment checks: Normal PowerShell (`fnm 1.39.0`, `Node 24.22.3`, `npm 11.19.1`, `Corepack 0.36.0`, `pnpm 12.28.0`, `Git 2.56.1.windows.2`, VS 2026 C++ Build Tools x64), OpenCode integrated terminal (`Node.js v24.22.3`, `pnpm 12.28.0`, `fnm`-managed paths first in `where.exe`; `npm`/Corepack not checked), and Antigravity isolated sandbox (`git 2.56.1.windows.2`, `node v26.14.0`, `npm 11.21.3`, no `corepack`/`pnpm` due to `fnm` path restriction) |
| 2026-12-11 | T-001 Repo scaffold | OpenCode | 1 | Done | pnpm workspace with 6 packages + 2 apps; strict TS base; ESLint/Prettier; dependency-cruiser rules for PRD §7.5; negative fixture proves `schema-no-internal` fails; `pnpm cli` placeholder; CI on windows-latest + ubuntu-latest with Node 24. `pnpm verify` green (9 tests). Pinned: TypeScript 6.0.3 (typescript-eslint 8.75.0 peer range), @types/node 24.19.5, eslint 10.16.0, dependency-cruiser 18.9.1, prettier 3.10.2, vitest 5.1.2 |
| 2026-12-11 | T-003 Schema package | OpenCode | 1 | Done | Canonical Appendix A files copied byte-for-byte (SHA256 verified); 12 ID prefixes; zod 4.6.7 + ulid 3.0.2 pinned; 38 schema tests; `pnpm verify` green (46 tests) |
| 2026-12-11 | T-004 Fetch binaries | OpenCode | 1 | Done | Approved lock: FFmpeg 9.1 essentials + whisper.cpp 1.9.6; SHA-256 verified before extraction; `pnpm tools:fetch` idempotent; `pnpm tools:check` confirms all required filters, encoders, ffprobe and whisper help; 34 T-004 tests; `pnpm verify` green (80 tests). Runner deviation: Node 24 type stripping instead of `tsx` (see `docs/QUESTIONS.md`). Deferred hardening recorded below |

## Deferred hardening — T-004 review

Recorded from the Antigravity T-004 review; not implemented in T-004:

- Recovery from a corrupted `resources/bin/VERSIONS.json` using `--force`.
- Invalidation when `entries` mappings change while the archive SHA-256 stays the same.
- Atomic replacement/rollback on Windows when recording `VERSIONS.json` fails after the install rename.
- ZIP EOCD scan bounds and CRC validation.
- `.gitignore` temporary-directory pattern mismatch (`tools/fetch-binaries/.tmp/` is ignored but downloads use the OS temp directory).

Suite stability: the boundary-check subprocess test now has an explicit 20 s timeout; the default 5 s was
exceeded when the T-004 tests enlarged the fully parallel suite.
