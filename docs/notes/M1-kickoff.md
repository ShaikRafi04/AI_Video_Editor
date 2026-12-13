# Milestone M1 Kickoff — Media Engine (CLI First)

- **Date:** 2026-12-14
- **Baseline Commit:** `3f5df76` (M0 complete; working tree clean prior to kickoff)
- **Local / CI Baseline (user-verified on `3f5df76`):** `Node v24.22.3`, `pnpm 12.28.0`; `pnpm verify` passed (`35` test files / `164` tests in `2.11 s`, typecheck + ESLint + Prettier + `dependency-cruiser` green); GitHub Actions CI (`windows-latest` and `ubuntu-latest`) green.
- **PRD Sections Reviewed:** `§3.4`, `§7.5`, `§7.7`, `§8.2`, `§8.3`, `§9.4`, `§9.10`, `§10.1`, `§10.2`, `§10.3`, `§12.4`, `§13.1`, `§16.1 (S1)`, `§16.2 (M0/M1)`, `§17.6`, `Appendix B.4–B.5`, `Appendix D.3`; `AGENTS.md`; `docs/PLAYBOOK.md`; `docs/spikes.md`; `docs/QUESTIONS.md`; `docs/PROGRESS.md`.

---

## 1. What Exists vs. What M1 Needs (10-Line Summary)

1. A strict `pnpm` monorepo (`packages/{schema,media,asr,ai,interchange,core}`, `apps/{desktop,cli}`) exists with `pnpm verify` enforcing TypeScript strictness, ESLint, Prettier, PRD `§7.5` boundaries (`ADR-0002`), and Vitest across `35` files (`164` tests).
2. `@ave/schema` implements Appendix A canonical time arithmetic (`time.ts`), core Zod models (`schema.ts`), and 12-prefix ULID helpers (`ids.ts`), while `packages/{media,asr,ai,interchange,core}` and `apps/cli` contain only placeholder scaffolds (`index.ts`).
3. `@ave/schema` does not yet ship `AveError` or the PRD `§12.4` error-code taxonomy (`E_MEDIA_UNSUPPORTED`, `E_CANCELLED`, `E_PROVIDER_*`, etc.), and the other packages do not yet declare workspace/Zod dependencies.
4. Pinned external tools (`FFmpeg 9.1`, `FFprobe 9.1`, `whisper.cpp 1.9.6` `whisper-cli.exe`) live in `resources/bin/windows-x64/` with SHA-256 verification (`tools/fetch-binaries`), alongside deterministic synthetic fixtures in `fixtures/generated/` (`tools/gen-fixtures`) and Noto Sans Devanagari `v2.007` in `resources/fonts/`.
5. Phase-0 spikes `S2` (200-cut exactness/sync), `S5` (Devanagari ASS burn-in), and `S7` (`T-006b` skeleton packaging/SQLite WAL) are `PASS` in `docs/spikes.md`, giving a proven Windows baseline for M1 without UI coupling.
6. M1 needs production media ingest in `packages/media`: `probe`, sampled `fingerprint` + abortable `fullHash`, cancellable `makeProxy` (≤720p CFR with `-progress` parsing and `killTree`), `normalizeCfr` for VFR sources, `makeThumbnails`, `makeWaveform`, `computeEnergyMap`, `extractAsrAudio`, `splitAudio`, and `silenceRanges`.
7. M1 needs `packages/asr`: the `Transcriber` interface, deterministic `MockTranscriber`, local `WhisperCppTranscriber` validated against `whisper-cli.exe` `1.9.6` flags/JSON output, cloud `OpenAiCompatibleTranscriber` with backoff/redaction, and `mergeChunkTranscripts`.
8. M1 needs Spike `S1` (`tools/spikes/s1-asr-compare.ts` + human timing annotations on real clips) to benchmark local `whisper.cpp` models vs cloud ASR and record the MVP default ASR decision in `docs/adr/0005-asr-default.md`.
9. M1 needs deterministic transcript/audio analysis in `packages/ai`: stable `s001...` `segmentSentences`, English and Hindi filler detection (`Appendix D.3` lexicons + pause isolation), and `detectStutters`.
10. M1 needs thin orchestration in `packages/core/src/pipeline/` (fingerprint-keyed artifact caching without SQLite yet) exposed via `apps/cli` (`ave probe|prepare|transcribe|analyze`), verified end-to-end on synthetic fixtures and a real 10-minute corpus clip.

---

## 2. M1 Task Cards in Recommended Order (Routing & Splits)

Execution follows `PLAYBOOK.md` §1.2–§1.4: OpenCode implements small, test-first cards; Antigravity performs spec/contract clarification and security/code reviews before commit (`~400`-line diff budget per PR/commit); You provide `whisper-cli` help output, models, corpus media, and Spike `S1` / M1 exit listening judgement.

| Order | Card | Tool Routing | Scope Summary & Split Recommendation |
|---|---|---|---|
| 0 | **Pre-M1 Prerequisites** | `[You]` | Verify `C:\ave-corpus\` (`EN-001`, `HI-001`, and `HIN-001` full-length 5–10 min clip when ready); resolve pre-M1 `docs/QUESTIONS.md` / `PLAYBOOK.md` clarifications noted in §4. |
| 1 | **`T-101` — `media.probe`** (`S`) | `[OpenCode]` → `[Antigravity]` review | Add `packages/schema/src/errors.ts` (`AveError` + PRD `§12.4` `E_` codes, exported from `packages/schema/src/index.ts`), wire `@ave/schema` / `zod` in `packages/media/package.json`, and implement `probe(path, { signal })` with VFR packet-duration check and nullable `video`/`audio` streams. Keep diff ≤400 lines (single card). |
| 2 | **`T-102` — `media.fingerprint` & `fullHash`** (`S`) | `[OpenCode]` → `[Antigravity]` review | Implement sampled SHA-256 (`fingerprint`) and abortable streaming `fullHash` (`E_CANCELLED` on abort) with optional `SLOW=1` 5 GB sparse benchmark test (`~200–300` lines; single card). |
| 3 | **`T-103` — `media.makeProxy` & `killTree`** (`M`) | `[OpenCode]` → `[Antigravity]` review | **Split if >~400 lines:** `T-103a` `packages/media/src/process.ts` (binary resolver reuse/locator, arg-array `spawn`, `-progress pipe:1` `out_time_us` parser, cross-platform `killTree`, `.tmp` atomic cleanup); `T-103b` `buildProxyArgs` + `makeProxy` (conditional audio map, post-encode `probe` & GOP validation). |
| 4 | **`T-104` — `media.normalizeCfr`** (`S`) | `[OpenCode]` → `[Antigravity]` review | VFR-only CFR transcode (`23.976`–`60` nearest exact `Rational`), CRF 14 `veryfast`, AAC 256k when audio exists, reusing `src/process.ts` (`~200–300` lines; single card). |
| 5 | **`T-105` — Thumbnails, waveform & energy map** (`S`/`M`) | `[OpenCode]` → `[Antigravity]` review | **Split if >~400 lines:** `T-105a` `makeThumbnails` (`intervalSec` param matching both `10 s` B.4 and `2 s` PRD §10.1); `T-105b` streaming 8 kHz PCM `makeWaveform` (`10 ms` & `100 ms` min/max) + `computeEnergyMap` (`Int16` dB×10 per `10 ms` window). |
| 6 | **Whisper CLI Prep** | `[You]` | Save `whisper-cli.exe --help` to `docs/notes/whisper-help.txt`; download `small` and `large-v3-turbo` quantized GGML models outside Git; save a real 30 s sample JSON output into `packages/asr/test/data/`. |
| 7 | **`T-106a` — `asr` interface, mock, `whisper.cpp`** (`M`, split from `L`) | `[OpenCode]` → `[Antigravity]` review | **Consider 2 sub-PRs if >~400 lines:** `T-106a-1` `packages/media/src/audio.ts` (`extractAsrAudio`) + `Transcriber` interface, `MockTranscriber`, `Transcript` validation (`packages/asr`); `T-106a-2` `WhisperCppTranscriber` using `docs/notes/whisper-help.txt` flags, token merging, `whisper.cpp` JSON fixtures, and `AbortSignal` `killTree`. |
| 8 | **`T-106b` — OpenAI-compatible ASR & chunking** (`M`, split from `L`) | `[OpenCode]` → `[Antigravity]` review | **Consider 2 sub-PRs if >~400 lines:** `T-106b-1` `packages/media/src/audio.ts` (`splitAudio` at low-energy point) + `mergeChunkTranscripts`; `T-106b-2` `OpenAiCompatibleTranscriber` via built-in Node 24 `fetch`/`FormData`, retry/backoff (`429`/`5xx`), strict secret redaction, `node:http` mock tests. |
| 9 | **`Spike S1` — ASR benchmark & default decision** (`M`) | `[OpenCode]` script → `[You]` measure & judge → `[Antigravity]` ADR | Write `tools/spikes/s1-asr-compare.ts` + `timing-check.csv`; **You** annotate 20 true word start times across EN/HI/HIN clips and evaluate transcripts; **Antigravity** writes decision in **`docs/adr/0005-asr-default.md`** (NOT `0001`). |
| 10 | **`T-107` — Deterministic analysis** (`M`) | `[OpenCode]` → `[Antigravity]` review | **Recommended split (2 packages):** `T-107a` `packages/media/src/analysis/` (`silenceRanges` from `energyMap` rounded to `10 ms` µs); `T-107b` `packages/ai/src/analysis/` + `lexicons/{en,hi}.json` (`segmentSentences`, `detectFillers`, `detectStutters`, sorted deterministic JSON). |
| 11 | **`T-108` — Core pipeline & CLI** (`S`) | `[OpenCode]` → `[Antigravity]` review | `packages/core/src/pipeline/` (`prepareAsset`, `transcribeAsset`, `analyzeAsset`, fingerprint/paramsHash file cache without DB) + `apps/cli` (`ave probe\|prepare\|transcribe\|analyze`), verified on `speech_like_60s.mp4` and a real 10-min clip. |
| 12 | **M1 Exit Gate** | `[Antigravity]` + `[You]` | Antigravity audits PRD `§16.2` M1 gate + `pnpm verify`; **You** audit CLI transcripts/silences/fillers against real audio on all 3 corpus clips and log systematic timing bias in `docs/PROGRESS.md` before M2. |

---

## 3. Five Riskiest M1 Assumptions & Cheap Checks

| # | Risky Assumption | Why It Matters | Cheap Check |
|---|---|---|---|
| 1 | **`whisper.cpp 1.9.6` flag syntax, word-level JSON shape, and Hindi/Hinglish word timing accuracy** | `whisper.cpp` CLI flags (`-oj`, `-ojf`, `-ml`, token probabilities, DTW) vary across versions; Hindi Devanagari tokenization or Hinglish code-switching can drift >100 ms and break M2 cut refinement. | Capture `whisper-cli.exe --help` to `docs/notes/whisper-help.txt` and generate one real JSON output on a 30 s clip *before* implementing `WhisperCppTranscriber`; measure mean and P90 error in `Spike S1` against human `timing-check.csv`. |
| 2 | **VFR detection, display rotation, and audio-less clips in `probe` / `makeProxy` / `normalizeCfr`** | Five of the seven synthetic `fixtures/generated/` clips (`vfr_30s`, `rotated_10s`, `fps_25`, `fps_2997`, `fps_60`) have **no audio stream**, and phone footage is often rotated + VFR; naive `-map 0:a:0` or non-nullable `audio` breaks immediately, while rotated portrait scaling can miscompute even width (`-2`). | Enforce nullable `ProbeResult.{video,audio}`, conditional audio stream mapping (`0:a:0?` or `if (probe.audio)`), and unit + fixture tests across all 7 generated MP4s plus a real rotated/VFR clip if available. |
| 3 | **Windows child-process cancellation (`taskkill /T /F`) and Git-ignored binary availability in CI** | `AbortSignal` leaving orphaned `ffmpeg.exe` / `whisper-cli.exe` processes locks Windows temp files (`OneDrive`/`EPERM`); tests unconditionally spawning `resources/bin/` or reading `fixtures/generated/` will fail on GitHub Actions (`ubuntu-latest` / `windows-latest`), where both dirs are Git-ignored. | Test cancelling `makeProxy` at ~20% locally while asserting exit/cleanup of `.tmp` files and process death; gate live FFmpeg/whisper integration tests cleanly (e.g. `it.skipIf(!binariesPresent)`), keeping builder/parser unit tests 100% self-contained in CI. |
| 4 | **8 kHz PCM streaming RMS energy math vs `speech_like_60s.mp4` silence ground truth** | `computeEnergyMap` (`10 ms` windows, `Int16` dB×10) feeds both M1 `silenceRanges` (±30 ms tolerance) and M2 cut refinement (±150 ms energy search). Wrong frame sizing, signed-int scaling, or DC offset shifts cuts into consonants. | Verify `makeWaveform` and `silenceRanges` against all 6 known silences in `speech_like_60s.mp4` (`±30 ms`) in `T-105`/`T-107` before testing noisy `C:\ave-corpus\` speech. |
| 5 | **Package boundaries (`PRD §7.5`), zero unauthorized deps, and Vitest worker timeout headroom** | `packages/asr` cannot import `packages/media` (`asr-schema-only`), `packages/ai` cannot import `packages/media` or `asr` runtime code (`ai-schema-and-asr-types-only`), and `forbidden-import.test.ts` already ran at `19.5 s` / `20 s` under 35 parallel Vitest workers. | Give `packages/asr` its own small `process.ts`/`killTree` helper (not importing `packages/media`), use Node 24 built-in `fetch`/`FormData` in `T-106b` (zero HTTP deps), wire only `@ave/schema` (`workspace:*`) and `zod`, and run `pnpm boundaries` + watch Vitest timeouts on every card. |

---

## 4. Contradictions & Spec Updates Needed Before M1 Coding Starts

1. **Outdated ADR filename in `PLAYBOOK.md` (`Spike S1`):** `docs/PLAYBOOK.md:529` instructs saving the ASR decision as `docs/adr/0001-asr-default.md`. ADRs `0001`–`0004` already exist; the next available identifier is **`docs/adr/0005-asr-default.md`**.
2. **`T-106a` `killTree` boundary vs `PRD §7.5` (`ADR-0002`):** `PLAYBOOK.md:488` specifies `killTree` for `WhisperCppTranscriber` in `packages/asr`, while `T-103` places `killTree` in `packages/media/src/process.ts`. Under `dependency-cruiser` (`asr-schema-only`), `packages/asr` **must not** import `packages/media`. `packages/asr` should implement its own minimal process/kill helper (both `packages/media` and `packages/asr` are explicitly allowed child processes by `AGENTS.md`).
3. **`T-101` `CHANGE ONLY` vs `@ave/schema` exports and package dependencies:** `PLAYBOOK.md:398` limits schema edits to `packages/schema/src/errors.ts`, yet consumers import via `packages/schema/src/index.ts`, which must re-export `errors.js` cleanly (without altering the frozen canonical `time.ts` / `schema.ts` hashes). Additionally, `packages/{media,asr,ai,core}` and `apps/cli` have empty dependency maps today and must add `"@ave/schema": "workspace:*"` (and existing allow-listed `"zod": "4.6.7"` / sibling workspace refs as permitted by §7.5), updating `pnpm-lock.yaml` via `pnpm install` when needed.
4. **Nullable video/audio in `T-101` `ProbeResult` & `T-103` `Appendix B.4`:** `PLAYBOOK.md:400-401` lists `video { ... }` and `audio { ... }` without nullable markers, and `Appendix B.4` writes `-map 0:a:0`. Because `MediaAsset` (`packages/schema/src/schema.ts:21-38`) makes both nullable and 5 of 7 generated fixtures (`vfr_30s`, `rotated_10s`, `fps_25`, `fps_2997`, `fps_60`) are video-only, `ProbeResult.video` and `ProbeResult.audio` must be nullable (throwing `E_MEDIA_UNSUPPORTED` only when *neither* usable video nor audio exists) and `makeProxy`/`normalizeCfr` must map audio conditionally.
5. **Thumbnail interval parameterization (`T-105`):** `Appendix B.4:1753` hard-codes `fps=1/10` while `PRD §10.1:832` also requires 2 s intervals for the timeline strip. Implement `makeThumbnails(asset, outDir, intervalSec = 10)` so both `10` and `2` use one code path.
6. **OpenAI multipart upload without extra dependencies (`T-106b`):** Use Node 24's built-in `fetch`, `FormData`, `Blob`/`File`, and `AbortSignal` rather than adding HTTP/multipart packages outside `PRD §17.6`.
7. **GitHub Actions CI vs local fixture/binary tests (`verify.yml`):** `resources/bin/` and `fixtures/generated/` are Git-ignored and absent on `ubuntu-latest`/`windows-latest` CI runs. M1 tests must keep pure unit/mock tests always active and guard live `FFmpeg`/`whisper-cli` fixture tests cleanly so CI remains green.
8. **Pending pre-M1 clarifications to log or confirm before `T-101`:** Update/resolve points (1)–(3) above (`errors.ts` export from `packages/schema/src/index.ts`, package `workspace:*` + `pnpm-lock.yaml` scope across M1 cards, and `0005-asr-default.md`) in `docs/QUESTIONS.md` / `docs/PLAYBOOK.md` so OpenCode does not stall on `CHANGE ONLY` checks. Also note `docs/PROGRESS.md` row 12 (`T-006a`) still says `Implemented (review pending)` though `T-006a` passed review and committed at `dc39bb1`.

---

## 5. M1 Prerequisites & External Assets Status

- **Pinned runtime binaries (local, verified):** `resources/bin/windows-x64/ffmpeg/{ffmpeg.exe,ffprobe.exe}` (`9.1`) and `resources/bin/windows-x64/whisper.cpp/Release/whisper-cli.exe` (`1.9.6`) per `resources/bin/VERSIONS.json`.
- **Synthetic test media (local, verified):** All 7 fixtures + `fixtures.json` exist in `fixtures/generated/`.
- **Real speech corpus (`C:\ave-corpus\`):**
  - `EN-001` (English): complete.
  - `HI-001` (Hindi): complete.
  - `HIN-001` (Hinglish): `1:41` supplementary sample available; **full-length 5–10 minute Hinglish clip remains pending** (and phone VFR clip optional/pending) prior to full `Spike S1` / M1 Exit evaluation.
- **Required before `T-106a` / `Spike S1` (not blocking `T-101`–`T-105`):**
  1. Generate `docs/notes/whisper-help.txt` from `whisper-cli.exe --help`.
  2. Download `whisper.cpp` GGML models (`small` and a `large-v3-turbo` quantized model) outside Git.
  3. Generate one real sample JSON output (`packages/asr/test/data/`) from a ~30 s clip.
  4. Optional OpenAI-compatible ASR API key/base URL env config for cloud `Spike S1` benchmarking.

---

**Recommended First M1 Task Card:** `T-101` (`media.probe` + `AveError` in `@ave/schema`), immediately after clearing the small `T-101` `CHANGE ONLY` / `packages/schema/src/index.ts` + `workspace:*` dep expectation so OpenCode stays unblocked.
