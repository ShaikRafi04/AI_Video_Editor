# AVE EditPlan Compiler Contract (`T-205`)

Authoritative specification for deterministic `EditIntent` / `EditPlan` compilation in `packages/ai/src/compile/**`, aligned with `docs/PRD.md` (§8.7, §9.5, §9.6, §10.2, §12.4, Appendix D.3), `docs/PLAYBOOK.md` (`T-205pre`, `T-205a`–`T-205c`), and `docs/adr/0002-package-dependency-boundaries.md`.

## Dependency Boundaries (`ADR-0002`)

`packages/ai` may import ONLY `@ave/schema` and internal `packages/ai` modules (plus `@ave/asr` types if ever needed). It must **never** import `@ave/media`, `@ave/core`, or `@ave/interchange` (not even `import type`).

- `CompileEnergyMap` (`{ sampleRate: 8000; windowMs: 10; values: readonly number[] }`), `CompileSilenceRange` (`{ startUs: Micros; endUs: Micros }`), and `CompileAnalysis` are structural interfaces defined in `packages/ai/src/compile/types.ts`.
- `@ave/media`'s `EnergyMap` / `SilenceRange` and `@ave/core`'s `AnalysisPayload` satisfy them structurally without cross-package imports.
- All time conversions and frame-grid snapping must go through `packages/schema/src/time.ts` (`framesToUs`, `usToFrames`, `snapUs`, `sourceOutUs`).

## Inputs & Outputs

- **Function:** `compileEditPlan(input: CompileEditPlanInput): CompileEditPlanResult`
- **Inputs:**
  - `intent`: validated with `EditIntent.safeParse(intent)` from `@ave/schema` (alias `EditPlan`). Invalid schemas, unknown ops, or unknown/malformed sentence IDs throw `AveError('E_PLAN_INVALID', ...)`.
  - `project`: `Project` containing the target `activeSequenceId` (or `sequenceId` override) and `assetId` in `project.assets` with `asset.video` FPS and `asset.durationUs`.
  - `context`: `{ assetId, transcript, analysis?, energyMap?, language? }`.
- **Outputs (`CompileEditPlanResult`):**
  - `plannedClips: readonly PlannedClip[]` — deterministic packed clips on V1 (`timelineStartFrame`, `durationFrames`, `sourceInUs`, `sourceOutUs`, `assetId`, `transform`, `audio: { fadeInMs: 10, fadeOutMs: 10, gainDb: 0, muted: false }`, `segmentIds`).
  - `ops: readonly TimelineOp[]` — deterministic sequence-level `TimelineOp`s (replacing current V1/A1 clips when revising + inserting each packed clip pair cleanly with `insert_clip_pair`, plus `set_clip_props` when audio/reframe overrides apply) ready for `@ave/core` `executeBatch`.
  - `stats: CompileStats` — `{ beforeFrames, afterFrames, cuts, removedFrames, beforeDurationUs, afterDurationUs }`.
  - `warnings: readonly string[]` — human-readable warnings (merged overlaps, mid-sentence cuts, target duration overshoot, render/caption hints).
  - `renderOptions: CompileRenderOptions` — propagated `{ captions?, loudness?, reframe? }` from `set_captions`, `set_loudness`, and `set_reframe`.

## 9-Stage Deterministic Compilation Pipeline (`PRD §9.6`)

### Stage 1 — Resolve (`T-205a`)
- Apply `project.transcriptOverrides` via `applyOverrides` (updates display text only; never modifies `startUs` or `endUs`).
- Resolve `sentences` cleanly from `analysis.sentences` (preferred when non-empty) or `transcript.sentences` or `segmentSentences(words)`.
- Build an ordered index of sentence spans (`s001`..). Any unknown sentence ID, empty range, or inverted range (`to` before `from`) throws **`AveError('E_PLAN_INVALID', ...)`**.
- `select_segments`: resolves each range `[from, to]` in the **exact requested array order** to `{ firstWord, lastWord, startUs: words[firstWord].startUs, endUs: words[lastWord].endUs, role, segmentIds }`. When two ranges in `select_segments` overlap in source time, merge them and append a warning.
- `remove_segments` / `restore_segments` / `move_segments`: resolve ranges against the current timeline cut state (represented by `project.sequences[active].tracks` clips matched to transcript words/sentences). Removing excises those sentence intervals from the current cut and keeps other clips intact; restoring re-inserts previously removed ranges at their original source-chronological position in the cut; moving places the range immediately before `before` sentence ID (or at the end when `before === null`).

### Stage 2 — Refine & Pad (`T-205a`)
For each source range boundary:
1. **Lowest-energy cut refinement (`±150 ms`):**
   - Around a raw boundary `bUs` (`firstWord.startUs` or `lastWord.endUs`), scan 10 ms `EnergyMap` windows (`values[i]` in tenths of dBFS, `-1200..0`) intersecting `[bUs - 150_000, bUs + 150_000]`.
   - **Never cut into a word:**
     - Head cut `refinedStartUs` is restricted to `[prevWordEndUs, firstWord.startUs]` (`prevWordEndUs = 0` at index 0).
     - Tail cut `refinedEndUs` is restricted to `[lastWord.endUs, nextWordStartUs]` (`nextWordStartUs = asset.durationUs` at last word).
   - Pick the lowest-energy window point in the allowed gap (deterministic tie-break: smallest `|point - bUs|`, then earliest window). When no `energyMap` is supplied, keep `bUs`.
2. **Padding (`80 ms` head / `120 ms` tail):**
   - Expand earlier by `80_000` µs clamped to neighboring kept/source words:
     `paddedStartUs = Math.max(prevWordEndUs, 0, Math.min(refinedStartUs, firstWord.startUs) - 80_000)`? Wait: specifically, starting from the refined cut inside the allowed gap, shift left up to `80_000` µs (`refinedStartUs - 80_000`) **clipped to `>= prevWordEndUs` and `>= 0`**, and never moving past `firstWord.startUs`.
   - Expand later by `120_000` µs (`refinedEndUs + 120_000`) **clipped to `<= nextWordStartUs` and `<= asset.durationUs`**, and never moving before `lastWord.endUs`.
   - When two words are `90 ms` apart, the head/tail bounds ensure the cut stays inside the `90 ms` gap without clipping either word, and neighbouring padding clips cleanly at the adjacent word boundary.

### Stage 3 — Snap (`T-205a`)
- Snap `sourceInUs = snapUs(paddedStartUs, assetFps)` (never `< 0`, clamped into `[0, prev/firstWord bounds]` if needed).
- Compute `durationFrames = Math.max(1, usToFrames(paddedEndUs - sourceInUs, sequence.fps))`.
- Clamp `durationFrames` if `sourceOutUs(sourceInUs, durationFrames, sequence.fps) > asset.durationUs + framesToUs(1, assetFps)`.

### Stage 4 — Silence Shortening (`T-205b`)
- Controlled by `remove_silences` (`thresholdDb` default `-35`, `minMs` default `500`, `keepMs` default `250`).
- Within each kept range, locate contiguous silent intervals `<= Math.round(thresholdDb * 10)` lasting strictly longer than `minMs * 1000` µs (`energyMap` 10 ms windows or supplied `silences` filtered by `> minMs * 1000` when using default threshold).
- Any internal silence `<= minMs` (e.g., `400 ms` under `500 ms` natural preset) is left untouched.
- Any internal silence `> minMs` (e.g., `1.2 s` under natural preset) is shortened to `keepMs`: split out `[silenceStartUs + keepHeadUs, silenceEndUs - keepTailUs)` where `keepHeadUs = Math.floor((keepMs * 1000) / 2)` and `keepTailUs = keepMs * 1000 - keepHeadUs`, then snap resulting sub-ranges cleanly on the asset frame grid (`snapUs`).

### Stage 5 — Filler Removal (`T-205b`)
- Controlled by `remove_fillers` (`level: 'off' | 'standard' | 'aggressive'`).
- When `level !== 'off'`, use `detectFillers(words, lexicon, level)` from `packages/ai/src/analysis` (`en` or `hi` inferred from `language ?? transcript.language`), which enforces pause/punctuation isolation and whole-word normalized matching (so fast-phrase words and substrings like `"umbrella"` are never matched).
- For each detected filler inside a kept range, split out its span `[fillerStartUs - gapTrim, fillerEndUs + gapTrim]` safely without encroaching into neighboring kept words, and snap sub-ranges to the frame grid.

### Stage 6 — Merge (`T-205b`)
- Adjacent kept ranges in sequence order that are in monotonic source order (`next.sourceStartUs >= prev.sourceEndUs`) with source gap **`< 200_000` µs (`200 ms`, strict `< 200 ms`)** are merged into one contiguous range `[prev.sourceInUs, next.sourceOutUs]`, re-computing `durationFrames`. Ranges `>= 200 ms` apart (`250 ms`) remain separate clips.
- Out-of-order reordered ranges (`hook` placed before later clips) never merge.

### Stage 7 — Pack (`T-205c`)
- Pack surviving ranges **gaplessly** on `V1` and `A1` starting at `timelineStartFrame = 0`:
  - `clip[i].timelineStartFrame = sum_{j < i} clip[j].durationFrames`
  - Every `PlannedClip` sets `audio: { gainDb: 0, fadeInMs: 10, fadeOutMs: 10, muted: false }` (10 ms edge fades per `PRD §10.2`, no acrossfade) and applies `set_reframe` transform when present.
- Emit matching deterministic `TimelineOp[]` (`delete_clips` for replaced existing clips + gapless `insert_clip_pair` ops).

### Stage 8 — Captions (`T-205c`)
- Record `set_captions` `{ preset, mode }` in `renderOptions.captions`. Actual ASS/SRT generation executes via `T-206` (`buildCaptions`) when core creates the patch.

### Stage 9 — Invariants, Stats & Warnings (`T-205c`)
- Compute `stats`:
  - `beforeFrames`: existing timeline frames (or full source frames `usToFrames(asset.durationUs, seq.fps)` when compiling a fresh cut).
  - `afterFrames`: total packed frames (`sum(plannedClips.durationFrames)`).
  - `cuts`: `plannedClips.length` (or cut transitions).
  - `removedFrames`: `Math.max(0, beforeFrames - afterFrames)`.
- Target duration check (`intent.targetDurationSec !== null`):
  - Never silently truncate sentences.
  - Let `actualSec = Math.round(framesToUs(afterFrames, seq.fps) / 1_000_000)`. If `afterFrames` exceeds `targetDurationSec` by more than `10%`, push a warning naming **both** the requested target seconds and the compiled result seconds (e.g. `"Target duration 60s exceeded (result 71s)."`).
- **Determinism:** Given deep-equal `intent`, `project`, and `context`, `compileEditPlan` always produces deep-equal output (zero wall-clock timestamps or random ULIDs).

## Error Contract (`PRD §12.4`)

- Unknown sentence IDs, inverted ranges, invalid `EditIntent` payloads, or empty/uncompilable ops throw **`AveError('E_PLAN_INVALID', ...)`**.
- Malformed project/context structural inputs (`energyMap`, missing `assetId`, missing active sequence) throw **`AveError('E_INTERNAL', ...)`** without leaking raw transcript text or file paths.
