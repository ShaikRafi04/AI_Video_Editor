# Open Questions

Agents must STOP and record ambiguities or spec conflicts here before guessing or altering locked decisions (PRD §A.3).

<!-- Template:
## [Date] [Task ID] — Short title
- **Context:** What you were implementing and which sections/files conflict.
- **Question:** What decision is needed.
- **Options:** Possible resolutions (if any).
- **Status:** Open / Resolved (link ADR or section).
-->

## 2026-12-11 T-001 — Development dependencies not listed in PRD §17.6
- **Context:** Implementing `T-001` (Repo scaffold) requires TypeScript, ESLint, `typescript-eslint`, Prettier, `dependency-cruiser`, and `@types/node`, which are referenced by `PRD §7.4`, `§7.5`, and `PLAYBOOK.md` `T-001` but not explicitly listed in `PRD §17.6`. `AGENTS.md` prohibits adding dependencies outside `PRD §17.6` without an ADR.
- **Question:** Are `typescript`, `eslint`, `typescript-eslint`, `prettier`, `dependency-cruiser`, and `@types/node` authorized for `T-001`?
- **Options:** Authorize via ADR; or restrict tooling to `§17.6` only.
- **Status:** Resolved — Approved by human and recorded in [ADR-0001](adr/0001-t001-dev-dependencies.md). Actual versions must be pinned using `npm view <package> version` during `T-001`.

## 2026-12-11 T-001 — Authoritative package and app dependency boundaries
- **Context:** `PLAYBOOK.md` `T-001` omitted the `PRD §7.5` rule that `ai` may use `asr` types and collapsed `apps/desktop` main, `apps/desktop` renderer, and `apps/cli` into "`apps` import `core` and `schema`".
- **Question:** Should `dependency-cruiser` in `T-001` enforce the simplified `PLAYBOOK.md` summary or the exact `PRD §7.5` boundary table?
- **Options:** Enforce `PLAYBOOK.md` summary (`schema`-only for `ai` and `core`/`schema` for all of `apps`); or enforce the full `PRD §7.5` table.
- **Status:** Resolved — Approved by human and recorded in [ADR-0002](adr/0002-package-dependency-boundaries.md). `PRD §7.5` is authoritative: `ai` may use `asr` types; `apps/desktop` renderer imports only `schema` types and its own IPC client (not `core`); `apps/cli` must not import `electron`; all other boundaries follow `PRD §7.5` exactly.

## 2026-12-11 T-003 — Unused `Int` declaration and Prettier formatting of Appendix A files
- **Context:** `docs/appendix-a/schema.ts` declared an unused `const Int = z.number().int();` (failing `noUnusedLocals: true` in `tsconfig.base.json` and `@typescript-eslint/no-unused-vars` in `eslint.config.mjs`), and the raw formatting of `docs/appendix-a/time.ts` and `docs/appendix-a/schema.ts` conflicted with `.prettierrc.json` (`prettier --check .`), while `T-003` required verbatim copying with SHA-256 verification.
- **Question:** How should `T-003` resolve the unused `Int` declaration and Prettier formatting conflict without weakening TypeScript, ESLint, or Prettier?
- **Options:** Option A1 — remove unused `Int` from `docs/appendix-a/schema.ts`, format both `docs/appendix-a/` files using repository Prettier settings, and treat their resulting SHA-256 hashes as the canonical `T-003` baselines; or Option A2 — remove `Int` and exclude those two files in `.prettierignore`.
- **Status:** Resolved — Approved **Option A1** by human. Removed only `const Int = z.number().int();` from [docs/appendix-a/schema.ts](appendix-a/schema.ts) without modifying `docs/PRD.md`. Both [docs/appendix-a/time.ts](appendix-a/time.ts) and [docs/appendix-a/schema.ts](appendix-a/schema.ts) are to be formatted using repository Prettier settings (via verified Node 24 / `pnpm`), and their resulting SHA-256 hashes become the canonical `T-003` baselines.

## 2026-12-11 T-003 — ID prefixes (`trn`), `Rational` export collision, and `T-003` scope
- **Context:** `PLAYBOOK.md` `T-003` listed 11 ID prefixes while omitting `trn` (used by `Transcript.id` in `schema.ts`), required exporting everything from `src/index.ts` (causing `TS2308` because `time.ts` exports `interface Rational` and `schema.ts` exports `const Rational`), and restricted `CHANGE ONLY` to `packages/schema/**` despite `pnpm` lockfile updates and `docs/PROGRESS.md` updates.
- **Question:** Confirm the complete ID prefix list, collision-free `Rational` re-export strategy, and allowed `T-003` file scope.
- **Options:** Include `trn`, explicitly re-export `Rational` type vs value in `index.ts`, and expand `CHANGE ONLY` scope; or keep original `T-003` card wording.
- **Status:** Resolved — Approved by human: (1) include all 12 prefixes (`prj`, `ast`, `seq`, `trk`, `clip`, `lnk`, `cap`, `sty`, `job`, `evt`, `patch`, `trn`); (2) explicitly export the `Rational` TypeScript type from `time.ts` and the `Rational` Zod schema value from `schema.ts` in `packages/schema/src/index.ts` without `TS2308` conflicts; (3) authorize `T-003` scope: `packages/schema/**`, `docs/appendix-a/**`, `docs/QUESTIONS.md`, `docs/PLAYBOOK.md`, `docs/PROGRESS.md`, `pnpm-lock.yaml` (`pnpm` only).

## 2026-12-11 T-004 — `tsx` runner not authorized by the dependency allow-list
- **Context:** `PLAYBOOK.md` `T-004` requires `pnpm tools:fetch` to run a TypeScript script with `tsx`. `tsx` is not installed, is absent from `PRD §17.6` and [ADR-0001](adr/0001-t001-dev-dependencies.md), and the `T-004` scope permits tool files, `.gitignore`, and root scripts only, not dependency changes.
- **Question:** Should `T-004` add `tsx` and an ADR, or use an existing runner?
- **Options:** Add `tsx` through a new ADR; or run the TypeScript entry point with Node 24 built-in type stripping.
- **Status:** Resolved — Accepted deviation. `T-004` uses `node tools/fetch-binaries/src/fetch.ts` via Node 24 built-in type stripping. The source remains `tsx`-compatible; adding `tsx` still requires a separate ADR.

## 2026-12-12 T-006 — Desktop skeleton dependencies, phasing, and packaging deviations
- **Context:** `T-006` requires packages that are either implicit peers or absent from `PRD §17.6` (`vite`, `@tailwindcss/vite`, `@types/react`, `@types/react-dom`, `@types/better-sqlite3`), and its card assumes a single commit, module output, `asarUnpack` for the repo-level `resources/bin` tree, and a source rebuild of `better-sqlite3`. Electron 45 sandboxing requires CommonJS preload output, `resources/bin` is outside `apps/desktop`, and `better-sqlite3` 13.2.0 ships an N-API prebuild. The card also names `pnpm -F @ave/desktop pack`, which pnpm interprets as its tarball command.
- **Question:** May `T-006` add the five build/type packages, split into two reviewable phases, use the toolchain-specific output and packaging choices, and accept the N-API prebuild path?
- **Options:** Authorize the five dependencies plus the documented deviations via ADRs; or keep a single commit and source-rebuild-only path, blocking on a local Python toolchain.
- **Status:** Resolved — Approved. `ADR-0003` authorizes exactly `vite 8.4.2`, `@tailwindcss/vite 4.3.5`, `@types/react 19.3.3`, `@types/react-dom 19.3.0`, and `@types/better-sqlite3 9.6.0`. `ADR-0004` records the two-phase split (`T-006a` shell/security/ping/renderer, `T-006b` SQLite/packaging/packaged e2e), CommonJS main/preload with `electron.vite.config.mts`, bundled preload `zod`, omitted React plugin to preserve the exact CSP, `extraResources` for `resources/bin`, `pnpm -F @ave/desktop run pack`, the N-API prebuild strategy with an opt-in `rebuild:native` fallback, and `npmRebuild: false` only after packaged proof. `T-006b` starts only after `T-006a` review; each phase gets its own commit after the independent security review.

## 2026-12-13 T-007b — Devanagari font provisioning for Spike S5

- **Context:** Spike `S5` must prove that the pinned FFmpeg build renders Devanagari with a bundled font, including conjunct shaping. Relying on an installed Windows or Linux font would make the evidence machine-dependent and would not satisfy `PRD §10.4`, which requires bundling a Devanagari font. The repository had no font asset before `T-007a`.
- **Question:** How should the S5 harness obtain a Devanagari font without adding a network dependency or silently falling back to a Latin-only font?
- **Options:** Option A — require a system Devanagari font (non-deterministic across CI machines); Option B — bundle Noto Sans Devanagari v2.007 and its `OFL.txt` under `resources/fonts/`, with exact SHA-256 provenance; Option C — download the font at spike time (network and reproducibility risk).
- **Status:** Resolved — Option B approved and implemented in `T-007a`. `resources/fonts/NotoSansDevanagari-Regular.ttf` (277,680 bytes, SHA-256 `573E525D9F4923D34645FE752475419F45F8DEC5A8E43F3E83C5C5F43D1F2FF9`) and `resources/fonts/OFL.txt` (4,386 bytes, SHA-256 `A216F6F8D85C7228093E0EE5E258D9D377E6671F68ACB4DB1930B29583D0F331`) are committed from release archive SHA-256 `820c7da45b1e63562cb41c0a8cac5d9a4202312043a3a040ed1325857ef469b1`. `T-007b` resolves the bundled font first; `AVE_DEVANAGARI_FONT` and `AVE_DEVANAGARI_FONT_FAMILY` remain an explicit override, and the resolver throws instead of selecting a Latin font.

## 2026-12-13 T-007 — Development-only child processes in `tools/spikes`
- **Context:** `AGENTS.md` confines child processes to `packages/media` and `packages/asr`, but `T-007` requires `tools/spikes/s2-render.ts` (and later `s5-captions.ts`) to spawn the pinned FFmpeg/FFprobe. `T-004`/`T-005` already spawn FFmpeg from `tools/` for binary checks and fixture generation.
- **Question:** May the S2/S5 spike harnesses spawn FFmpeg/FFprobe directly from `tools/spikes`?
- **Options:** Use a development-tool exemption matching `T-004`/`T-005`; or move spike execution into `packages/media` (out of the card's `CHANGE ONLY` scope).
- **Status:** Resolved — Approved by human (`T-007a` decision #6). `tools/spikes` may spawn the pinned FFmpeg/FFprobe with argument arrays and `shell: false` for spike evidence only, matching `T-004`/`T-005`. Production child processes remain confined to `packages/media` and `packages/asr`; `AGENTS.md` and `docs/PRD.md` are unchanged.

## 2026-12-14 M1 / T-101–T-106b — Pre-M1 specification, boundary, and scope resolutions
- **Context:** The M1 kickoff audit (`docs/notes/M1-kickoff.md`) identified six specification and scope alignment gaps across `docs/PLAYBOOK.md` (`T-101`, `T-103`, `T-105`, `T-106a`, `T-106b`, `Spike S1`), `packages/schema`, `ADR-0002`, and CI (`verify.yml`).
- **Question:** How should M1 resolve ADR numbering, `T-101` export/dependency scope, nullable stream probing and conditional proxy audio mapping with CI skip guards, `T-105` thumbnail interval defaults, `T-106a` `killTree` boundary isolation, and `T-106b` HTTP multipart transport?
- **Options:** Resolve and align `docs/PLAYBOOK.md` M1 cards upfront before `T-101`; or leave ambiguities for coding agents to hit mid-milestone.
- **Status:** Resolved — Approved by human:
  - **(a)** `Spike S1` ADR path is `docs/adr/0005-asr-default.md` (`0001`–`0004` already exist).
  - **(b)** `T-101` scope includes `packages/schema/src/errors.ts`, `packages/schema/src/index.ts`, `packages/schema/test/**`, `packages/media/**`, `pnpm-lock.yaml` (`pnpm` only), and `docs/PROGRESS.md`; `@ave/schema` (`workspace:*`) and `zod@4.6.7` are authorized for `packages/media`.
  - **(c)** `ProbeResult.video` and `ProbeResult.audio` are nullable (matching `MediaAsset` in `packages/schema/src/schema.ts`), and `T-103` audio mapping (`-map 0:a:0`) is conditional on audio presence; live FFmpeg/FFprobe fixture tests must guard with `skipIf` when Git-ignored `resources/bin/` or `fixtures/generated/` are absent on CI.
  - **(d)** `T-105` `makeThumbnails` accepts an optional `intervalSec` parameter (default `10`).
  - **(e)** `T-106a` `packages/asr` implements its own minimal process/`killTree` helper rather than importing from `packages/media` (preserving `ADR-0002` `asr-schema-only`).
  - **(f)** `T-106b` `OpenAiCompatibleTranscriber` uses Node 24 built-in `fetch`/`FormData`/`Blob` with zero new HTTP dependencies.

## 2026-12-14 T-103 — Proxy, tree-kill, and atomic-write decisions

- **Context:** `PLAYBOOK.md` `T-103` fixes the Appendix B.4 proxy command but leaves eight implementation details open: temp naming, odd source heights, the `makeProxy` signature, extra error codes, output-directory handling, overwrite semantics, rotation metadata after autorotate, and kill-plan testability on both CI operating systems.
- **Question:** Which behaviours are authoritative for `T-103a`–`T-103c`?
- **Options:** Follow the Appendix B.4 text literally and refuse edge inputs; or add minimal, documented deviations with tests.
- **Status:** Resolved — Approved by human (T-103 plan review), with the three-commit split `T-103a` (binary resolver + process runner), `T-103b` (`buildProxyArgs` + `makeProxy`), `T-103c` (live fixture tests, same PR as `T-103b`). Locked decisions:
  1. The temp output is `<outPath>.tmp` with an explicit `-f mp4`, renamed atomically on success and deleted on error or cancellation.
  2. Odd source heights use `min(720,ih-1)`; even heights keep the literal B.4 expression `min(720,ih)`, so all existing media is unchanged.
  3. `makeProxy(sourcePath, outPath, { probe?, signal?, onProgress?, ffmpegPath?, onSpawn? })` returns the validated proxy `ProbeResult`; the source is probed unless `probe` is supplied; audio-only sources throw `E_MEDIA_UNSUPPORTED`.
  4. Additional mappings are allowed: decode damage `E_MEDIA_CORRUPT`, `ENOSPC` `E_DISK_SPACE`, and missing `libx264` `E_BINARY_MISSING`.
  5. The output parent directory must already exist; no implicit directory creation.
  6. An existing proxy is replaced by the atomic rename (derived artifact, idempotent regeneration); user exports keep PRD §10.3 confirmation rules.
  7. If the live test shows FFmpeg 9.1 keeps the display matrix after autorotate, `-display_rotation:v:0 0` may be added.
  8. `killTree(pid, { platform?, taskkillPath? })` builds the Windows `taskkill.exe` path with `path.win32.join` (identical on Ubuntu CI), signals the POSIX process group with a single-pid fallback on `ESRCH`/`EPERM`, and never rejects.

## 2026-12-15 T-104 — `normalizeCfr` target rate source & parallel suite timeouts

- **Context:** `PLAYBOOK.md` `T-104` specifies selecting the nearest standard frame rate to the average frame rate, whereas `ProbeResult.video` (`T-101`) exposes only `fps` (`r_frame_rate ?? avg_frame_rate`) and not a separate `avgFps` field. Separately, running `normalize.test.ts` in parallel alongside `proxy-live.test.ts` saturates local CPU during `pnpm verify`.
- **Question:** Keep `ProbeResult.video.fps` as the default input to `selectTargetFps`, and how should the parallel test timeouts be handled?
- **Status:** Resolved — Approved by human (2026-12-15, `T-104` review):
  - **(a)** `normalizeCfr` defaults target frame rate from `ProbeResult.video.fps` (`r_frame_rate ?? avg_frame_rate`) because `probe.ts` does not expose a separate `avgFps` field, with `options.targetFps` available as an explicit override (`vfr_30s.mp4` reports `r_frame_rate: 30/1` vs `avg_frame_rate: 811/30`, so `video.fps` preserves its `30/1` cadence cleanly). Known mobile-VFR risk: if a real phone VFR clip reports a high timebase-like `r_frame_rate` such as `600/1` or `1000/1`, `selectTargetFps` caps at `60/1`; revisit when a real phone VFR clip is added to `C:\ave-corpus\`.
  - **(b)** Parallel local `pnpm verify` CPU contention across multiple live FFmpeg suites pushed pre-existing `packages/media/test/proxy-live.test.ts` (`60_000 ms`) and `tools/boundary-check/forbidden-import.test.ts` (`20_000 ms`) over their timeout caps in sandbox verification; tracked for a small `chore(test)` timeout-headroom bump before `T-105`.

## 2026-12-15 T-105 — Thumbnail API, shared failure mapping, and test split

- **Context:** `PLAYBOOK.md` `T-105` combines thumbnails, waveform peaks and the energy map but leaves the thumbnail argv outputs, progress, validation, error classification and test split unspecified.
- **Question:** Which behaviours are authoritative for the four `T-105` commits?
- **Options:** Implement everything in one large card; or lock a four-part split with explicit thumbnail semantics.
- **Status:** Resolved — Approved by human (`T-105` plan review), with the four-part split `T-105a`–`T-105d`. Locked decisions:
  1. `T-105a` adds `src/thumbnails.ts`, `src/ffmpeg-failure.ts`, the public exports and `test/thumbnails.test.ts`; waveform peaks, energy map/silence and integration remain in `T-105b`–`T-105d`. `proxy.ts`, `normalize.ts`, `process.ts`, `package.json` and the lockfile are untouched.
  2. Shared `mapFfmpegFailure(stderr, exitCode, fallbackMessage)` maps `E_DISK_SPACE`, `E_MEDIA_MISSING`, `E_BINARY_MISSING`, `E_MEDIA_CORRUPT`, `E_MEDIA_UNSUPPORTED` and `E_RENDER_FAILED` with fixed messages and the reason `ffmpeg exit <code|unknown>`; stderr, arguments and paths never leak.
  3. `buildThumbnailArgs(source, { sourcePath, outDir }, intervalSec = 10)` emits exactly `-hide_banner -loglevel error -y -i <source> -map 0:v:0 -vf fps=1/N,scale=-2:90 -progress pipe:1 -nostats <outDir>/t_%05d.jpg`; audio-only sources throw `E_MEDIA_UNSUPPORTED` (`no video stream`) and non-integer/out-of-range intervals throw `E_INTERNAL` (`invalid thumbnail interval`).
  4. `planThumbnails(durationUs, intervalSec = 10)` rejects `durationUs <= 0` with `E_MEDIA_UNSUPPORTED` (`no video duration`), then plans `ceil(durationUs / intervalUs)` entries named `t_00001.jpg` ... with zero-based `timeUs = index * intervalUs`.
  5. `makeThumbnails(sourcePath, outDir, { intervalSec?, signal?, onProgress?, probe?, ffmpegPath?, ffprobePath?, onSpawn? })` pre-checks abort, source file, existing `outDir` (never `mkdir`), interval, then probes unless supplied; audio-only and zero-duration sources are rejected.
  6. Encoding runs in `mkdtemp(path.join(outDir, '.ave-thumbs-'))`, emits progress 0 before the spawn and monotonic 0..1 through `createProgressParser`; after encoding it validates, re-checks abort, removes stale canonical JPEGs, renames sorted files to `t_00001.jpg` ..., emits progress 1 and always removes the temp directory (retrying Windows `EPERM`/`EBUSY` without masking the original error).
  7. **Refinement:** actual JPEG count must be at least 1 and within `±1` of the nominal plan, tolerating FFmpeg `fps=1/N` boundary-tail rounding (for example a 10.01 s clip at 10 s yields one file, not two).
  8. **Refinement:** returned `timeUs` is `Math.min(index * intervalUs, source.durationUs)`, so tolerated extra files never report a time beyond the source duration.
  9. Tests are a pure always-on matrix (arg snapshots, plan, invalid inputs, missing source/outDir, pre-abort, audio-only, zero duration, failure table/leak, fake-FFmpeg cleanup) plus `describe.skipIf(!LIVE)` fixture tests for exact counts, monotonic progress, stale cleanup, 90 px height, portrait rotation, spaces + Devanagari and mid-run cancellation with a dead pid and no residue.

## 2026-12-16 T-106a — ASR extraction, interface, and whisper.cpp decisions

- **Context:** `PLAYBOOK.md` `T-106a` combines `extractAsrAudio`, the `Transcriber` interface, `MockTranscriber`, and `WhisperCppTranscriber`, while PRD §9.10's request shape omits metadata required by `Transcript`, the cards differ on timestamp monotonicity, and the real whisper.cpp JSON sample contains zero-duration tokens.
- **Question:** Which contracts, timestamp rules, whisper flags, error mappings, test seams, and commit split are authoritative for `T-106a`?
- **Options:** Implement the card literally with implicit metadata/timestamp behavior; or lock explicit contracts and a smaller reviewable split.
- **Status:** Resolved — Approved by human (`T-106a` plan review), with the three-part split `T-106a-1` (`media.extractAsrAudio` and tests), `T-106a-2` (`@ave/asr` `Transcriber`/`TranscribeOptions`, transcript validation, `MockTranscriber`, and tests), and `T-106a-3` (whisper-cli resolver, in-package process/`killTree`, strict JSON parser, `WhisperCppTranscriber`, tests, help/sample fixtures, and `docs/spikes.md`). Locked decisions:
  1. `TranscribeOptions` keeps PRD §9.10's `audioPath`, `language`, `signal`, and `onProgress`, and adds required `assetId` (`ast_` schema Id) and `paramsHash` (non-empty string) plus optional `transcriptId` (`trn_` schema Id; default `newId('trn')`). `Transcript.engine` is the provider `id`; invalid requests throw `E_INTERNAL`.
  2. Merged word times are forward-clamped to satisfy both PRD "strictly increasing" and PLAYBOOK "non-decreasing, end > start": first word `start = max(rawStart, 0)`, `end = max(rawEnd, start + 1)`; later words `start = max(rawStart, prev.endUs)`, `end = max(rawEnd, start + 1)`, in non-negative safe-integer microseconds. Transcript validation checks the Zod schema, unique non-empty word ids, `endUs > startUs`, no overlap (`next.startUs >= prev.endUs`), finite confidence in `0..1` or `null`, and ordered in-range non-overlapping sentence word indices; invalid provider output maps to `E_ASR_FAILED` with a fixed reason and no raw data.
  3. Whisper JSON merges tokens per segment (reset at segment boundaries): skip `/^\s*\[_[^\]]*\]\s*$/u` special tokens and whitespace-only tokens; leading Unicode whitespace starts a new word and is stripped, while tokens without leading whitespace append subword/punctuation text exactly (no Unicode normalization); word start is the first token `offsets.from * 1000`, end is the maximum constituent `offsets.to * 1000`; confidence is the arithmetic mean of constituent non-special token `p` values when every constituent token has finite `p` in `0..1`, else `null`; ids are `w000001…`, `speakerId` is `null`, `sentences` is empty. `language` is `result.language` when present, else the fixed requested language; `auto` with missing `result.language` fails `E_ASR_FAILED`.
  4. whisper.cpp runs only flags verified in `docs/notes/whisper-help.txt`: `-m <model> -f <audio> -l <language|auto> -ojf -of <outputBase> -pp`; never `-np` or guessed flags. Output JSON is `<outputBase>.json` inside a unique temp directory. Progress emits `0` before spawn, parses stdout/stderr lines matching `whisper_print_progress_callback(?:\.[A-Za-z0-9_-]+)?:\s*progress\s*=\s*(\d{1,3})%`, accepts integers `0..100`, is monotonic and capped at `0.99` during the run, and emits `1` only after the transcript validates. Live tests verify `-pp` and `-ojf` behavior.
  5. Error mappings are fixed and never include stderr, paths, or raw JSON: pre/mid abort `E_CANCELLED`; missing/unreadable audio `E_MEDIA_MISSING`; missing model or binary (including spawn `ENOENT`/`EACCES`) `E_BINARY_MISSING`; non-zero whisper exit, missing output, corrupt JSON, or schema/invariant failure `E_ASR_FAILED` with reasons limited to `whisper exit <code|null>`, `missing whisper output`, `invalid whisper json`, or `invalid transcript`; invalid request/config `E_INTERNAL`. Cleanup failures never mask the original error. `extractAsrAudio` maps non-zero FFmpeg exits through the existing `mapFfmpegFailure(stderr, exitCode, 'The audio could not be extracted.')`.
  6. `media.extractAsrAudio(sourcePath, outPath, options?)` returns `Promise<void>` with options `{ signal?, onProgress?, probe?, ffmpegPath?, ffprobePath?, onSpawn? }` and is exported from `packages/media/src/audio.ts`/`index.ts`. `buildAsrAudioArgs` emits `-hide_banner -y -i <source> -vn -ac 1 -ar 16000 -c:a pcm_s16le -progress pipe:1 -nostats -f wav <outPath>.tmp`. Preflight order is pre-abort `E_CANCELLED`, blank `outPath` `E_INTERNAL` (`output path missing`), source file `E_MEDIA_MISSING`, existing output parent directory `E_INTERNAL` (`output directory missing`, no implicit `mkdir`), supplied/real probe, then `no audio stream` / `no audio duration` `E_MEDIA_UNSUPPORTED` (audio-only allowed). Stale `.tmp` is removed, progress runs `0 -> <1 -> 1`, the temp file must exist and abort is re-checked before atomic rename; errors/aborts remove `.tmp` with `EPERM`/`EBUSY` retries; no output re-probe (live tests parse the WAV header).
  7. `MockTranscriber` takes one options source: in-memory `text`, `fixturePath`, or a full `transcript` override. Defaults are `wordDurationUs = 500_000`, language `'en'` when the request is `'auto'`, and id `'mock'`. Plain text is read as UTF-8, BOM-stripped, split on Unicode whitespace, and mapped to deterministic `w000001…` words with fixed durations, `confidence: null`, `speakerId: null`, `sentences: []`, and request metadata; empty text yields no words. A transcript override ignores generated metadata, is schema/invariant-validated and deep-cloned; missing fixture or invalid config throws `E_INTERNAL`, invalid override `E_ASR_FAILED`; pre/post-read abort is checked and progress is `0 -> 1`.
  8. Live tests use `describe.skipIf(!LIVE)` gated on pinned binaries plus local fixtures; whisper live tests additionally require an existing model path from `AVE_WHISPER_MODEL` (optional `AVE_WHISPER_AUDIO` for real spoken audio), with no hardcoded machine model path in CI. `@ave/asr` tests never import `@ave/media` (use synthetic or env-provided WAV). Always-on fake-executable tests run Node scripts via `process.execPath -e` and an injected/mocked runner with `shell: false`, never `.cmd` or shebangs. A manual 30-second real corpus run is required for `T-106a` DONE evidence.
