# Stage 0 Document Cross-Check (`00-doc-check.md`)

Cross-check of `AGENTS.md`, `docs/PRD.md`, and `docs/PLAYBOOK.md` completed during Stage 0 (§2.5).

## 1. Contradictions & Ambiguities Between Documents

1. **`ai -> asr` package boundary rule**
   - **Where:** `PRD.md §7.5` vs `AGENTS.md` (Package boundaries) and `PLAYBOOK.md` `T-001`.
   - **Mismatch:** `PRD.md §7.5` states `media, asr, ai, interchange` must not import each other *(except `ai` may use `asr` types)*. `AGENTS.md` and `PLAYBOOK.md` `T-001` state they import only `schema`.
   - **Suggested fix:** Keep `T-001` strict (`media, asr, ai, interchange` import only `schema`) since `Transcript` already lives in `packages/schema`. If `ai` ever needs `Transcriber` types, allow `type`-only imports from `asr` or keep shared types in `schema`.

2. **Child-process spawn boundary**
   - **Where:** `PRD.md §7.4` ("Child processes" row) vs `PRD.md §7.2`, `§14.1`, and `AGENTS.md`.
   - **Mismatch:** `PRD.md §7.4` says "Wrapper in `packages/media` is the only place that spawns", while `§7.2`, `§14.1`, and `AGENTS.md` allow spawning in both `packages/media` and `packages/asr` (needed for `whisper-cli` in `T-106a`).
   - **Suggested fix:** Treat `§7.2`, `§14.1`, and `AGENTS.md` as authoritative (`packages/media` and `packages/asr`); update `PRD.md §7.4` row wording.

3. **Missing asset commands in `PRD.md §8.7` and `workingUri` mismatch in `PLAYBOOK.md T-202e`**
   - **Where:** `PRD.md §8.7`, `PRD.md Appendix A (schema.ts)`, and `PLAYBOOK.md T-202e`.
   - **Mismatch:** `PRD.md §8.7` omits `add_asset`, `update_asset`, and `remove_asset`. `PLAYBOOK.md T-202e` adds them and specifies `update_asset` fields including `workingUri`, which does not exist on `MediaAsset` in `Appendix A (schema.ts)` (which only has `uri` and `proxyUri`, while `PRD.md §8.3` says VFR assets point `uri` to the CFR working copy).
   - **Suggested fix:** During `T-202e`, add `workingUri: z.string().nullable()` (optional/nullable) to `MediaAsset` so the original source `uri` is preserved for relinking while CFR working copies are tracked separately, and append the asset commands to `PRD.md §8.7`.

4. **Unused `const Int` in `Appendix A (schema.ts)` vs `T-003` verbatim copy + ESLint**
   - **Where:** `PRD.md Appendix A (schema.ts)` line 1546 vs `PLAYBOOK.md T-003` and `T-001` ESLint config.
   - **Mismatch:** `const Int = z.number().int();` is declared in `schema.ts` and never referenced. `T-003` requires copying `schema.ts` verbatim, while `pnpm verify` runs ESLint (`no-unused-vars`).
   - **Suggested fix:** Either allow `_`-prefixed or verify ESLint rules in `T-001` / export `Int` or suppress only once `T-003` is verified, or remove unused `Int` after confirming `T-003` hash check.

5. **Missing `trn` ID prefix in `PLAYBOOK.md T-003`**
   - **Where:** `PLAYBOOK.md T-003` vs `PRD.md Appendix A (schema.ts)` `Transcript.id: Id`.
   - **Mismatch:** `T-003` lists prefixes `prj, ast, seq, trk, clip, lnk, cap, sty, job, evt, patch`, omitting `trn` for `Transcript` artifacts.
   - **Suggested fix:** Include `trn` in `packages/schema/src/ids.ts` prefix list.

6. **`karaoke` caption preset in `IntentOp` vs MVP scope**
   - **Where:** `PRD.md Appendix A (schema.ts)` `IntentOp` (`set_captions`) vs `PRD.md §5.1 (F-21)` and `Appendix D.2`.
   - **Mismatch:** `IntentOp` allows `"karaoke"` in MVP schema, whereas word-highlight karaoke captions are deferred to P1 (`M9`).
   - **Suggested fix:** Keep the schema verbatim, but guard `"karaoke"` in the MVP planner prompt / UI / compiler (warn or reject until `M9`).

7. **Informal vs exact field names in prose (`PRD.md §8.3`)**
   - **Where:** `PRD.md §8.3` (`CaptionStyle`: `font, size, colours, outline, margin`) vs `Appendix A (schema.ts)` (`fontFamily, fontSizePct, primaryColor, secondaryColor, outlineColor, outlinePx, marginVPct`).
   - **Rule:** Per `PRD.md Appendix A`, code wins where prose and code differ. Always code against `packages/schema`.

8. **Native SQLite ABI between Vitest (Node) and Electron (`D-03` vs `T-006` vs `T-201`)**
   - **Where:** `PRD.md §7.4` vs `PLAYBOOK.md T-006` and `T-201`.
   - **Note:** `better-sqlite3` compiled for Electron ABI will fail under system Node (`vitest`) unless rebuilt per runtime (`native:node` / `native:electron` in `T-201`), or swapped to Node's built-in `node:sqlite` via ADR in `S7` if rebuild friction blocks packaging.

---

## 2. Library Versions, Tooling, and APIs to Verify on Install (Rule `D-29`)

Do not assume training-data APIs or versions. Verify with `npm view <pkg> version` and read installed `.d.ts` files / binary help outputs at the stated tasks:

| Area / Package | What to verify | When |
|---|---|---|
| `electron`, `electron-vite`, `electron-builder` | Latest stable Electron major (`45.x` / Node 24 referenced Dec 2026) and `electron-vite` / `electron-builder` compatibility | `T-006` |
| `zod` | Installed version (`4.x` vs `3.x`), `z.record(key, val)`, `z.discriminatedUnion`, and error formatting shape (`issues`) | `T-003` |
| `better-sqlite3` & `@electron/rebuild` | Prebuilt binaries / Windows C++ build tools on Node 24 + Electron ABI; test `asarUnpack` in `S7` | `T-006` / `T-201` |
| `immer` | Confirm `enablePatches()` call requirement and `produceWithPatches` type signatures in installed `.d.ts` | `T-202pre` |
| `dependency-cruiser` + ESLint flat config | ESM/TS config syntax and Windows path globs in `pnpm verify` | `T-001` |
| `jassub` | Worker + `.wasm` bundling under Vite/Electron, `setTrack`/`setTime` methods in `.d.ts`, and whether CSP needs `'wasm-unsafe-eval'` | `T-501b` |
| `fast-xml-parser` or `xmlbuilder2` | Exact XML builder/parser options for preserving attribute/element order matching Premiere `xmeml` | `T-304a` |
| `ffmpeg` / `ffprobe` (Windows build) | Presence of `libass`, `libharfbuzz`, `libfribidi`, `libx264`, `loudnorm`, `subtitles`, `silencedetect`, and HW encoders (`nvenc`/`qsv`/`amf`) | `T-004`, `S2`, `S5`, `T-302c` |
| `whisper-cli` (`whisper.cpp`) | Exact CLI flags for JSON + word-level timestamps from `whisper-cli --help` | `T-106a`, `S1` |
| Playwright for Electron | Electron launch args in `@playwright/test` (`_electron.launch`) with `electron-vite` output | `T-006` |
