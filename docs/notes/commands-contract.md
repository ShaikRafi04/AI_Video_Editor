# AVE Timeline Commands Contract (`T-202`)

Authoritative specification for `validateProject` (`T-202a`) and pure timeline commands (`T-202b`–`T-202d`), aligned with PRD §8.2–§8.8, Appendix A, and `packages/schema/src/timeline-ops.ts`.

## Global Rules

1. **Purity and Immer patches.** Every command runs `(doc, op) -> { doc, patches, inversePatches }` via `immer` `produceWithPatches` (after `enablePatches()`). Commands never mutate the input `doc`, never increment `doc.revision`, and never stamp wall-clock timestamps (`createdAt` / `updatedAt`) so outputs are deterministic and reversing `inversePatches` with `applyPatches` yields a document deep-equal to the original.
2. **Validation order.**
   - Parse `op` with `TimelineOp.safeParse(op)` from `@ave/schema`. Invalid shape throws `AveError('E_INTERNAL', ..., { reason: 'invalid command arguments' })`.
   - Pre-flight entity lookups and arithmetic preconditions; reject structural/invariant violations with `AveError('E_INVARIANT', ..., { reason })` (or `E_INTERNAL` only if command target sequence/clip does not exist).
   - After building the draft, run `validateProject(nextDoc)`; throw `AveError('E_INVARIANT', ...)` if any `'error'`-severity violation exists.
3. **Time math.** All microsecond/frame conversions and asset frame snapping go through `packages/schema/src/time.ts` (`framesToUs`, `usToFrames`, `snapUs`, `sourceOutUs`).
   - One-frame tolerance for `I-04`: `framesToUs(1, asset.video?.fps ?? seq.fps)`.
   - Sequence duration in frames (for `I-07` caption bounds): `max(0, ...allTracks.flatMap(t => t.clips.map(c => c.timelineStartFrame + c.durationFrames)))`.
4. **Linked pairs (`I-06`).** A video clip and an audio clip sharing `linkGroupId !== null` form a linked pair with identical `assetId`, `timelineStartFrame`, `durationFrames`, and `sourceInUs`. Commands keep linked pairs together automatically regardless of which member `clipId` is passed.
5. **Track ordering.** After any edit adding, moving, or deleting clips on a track, keep `track.clips` sorted ascending by `timelineStartFrame`.
6. **Captions under ripple (`PRD §8.5`).** Global ripple edits (`insert_clip_pair` with `ripple: true`, `delete_clips` with `ripple: true`) shift captions whose `startFrame >= rippleAt` (or after a deleted span) by the ripple delta while removing/clamping non-user-edited captions overlapping a deleted range so `I-07` always holds.

---

## Command Contracts

### 1. `insert_clip_pair`

- **Args:** `{ sequenceId?, assetId, atFrame, sourceInUs, durationFrames, ripple = false, transform? }`
- **Preconditions:**
  - Target sequence exists (`sequenceId ?? doc.activeSequenceId`), and contains at least one `video` track (`V1`, lowest `order`) and one `audio` track (`A1`, lowest `order`).
  - `asset` exists in `doc.assets` (`I-12`), and has BOTH `asset.video !== null` and `asset.audio !== null` (`I-05`).
  - `atFrame >= 0` and `durationFrames >= 1` (`I-03`).
  - `snappedSourceIn = snapUs(sourceInUs, asset.video.fps) >= 0`, and `sourceOutUs(snappedSourceIn, durationFrames, seq.fps) <= asset.durationUs + toleranceUs` (`I-04`).
  - If `ripple === false`: `[atFrame, atFrame + durationFrames)` must not overlap any existing clip on `V1` or `A1` (`I-02`).
  - If `ripple === true`: no existing clip on **any** track in the sequence may strictly straddle `atFrame` (`clip.timelineStartFrame < atFrame && atFrame < clip.timelineStartFrame + clip.durationFrames`).
- **Effect:**
  - Allocates fresh `clip_` IDs for `V1` and `A1` and a shared `lnk_` `linkGroupId`.
  - Sets `timelineStartFrame = atFrame`, `durationFrames`, `sourceInUs = snappedSourceIn`, `speed = 1` on both clips; sets `transform` (default `{ fit: 'cover', scale: 1, offsetX: 0, offsetY: 0 }` merged with `args.transform`) on `V1` and `audio` defaults (`{ gainDb: 0, fadeInMs: 10, fadeOutMs: 10, muted: false }`) on `A1`.
  - Keeps `track.clips` sorted by `timelineStartFrame`.
- **Ripple behavior:** When `ripple === true`, every pre-existing clip across **ALL** tracks in the sequence with `timelineStartFrame >= atFrame` shifts right by `+durationFrames`, and every caption with `startFrame >= atFrame` shifts right by `+durationFrames`.
- **Invariants at risk:** `I-01` (unique IDs), `I-02` (overlap), `I-03` (bounds), `I-04` (source bounds), `I-05` (stream capability), `I-06` (linked pair sync), `I-07` (caption bounds under ripple), `I-08` (`speed = 1`), `I-12` (asset existence).
- **Edge cases:**
  1. Inserting into an audio-only asset rejects (`I-05`).
  2. Inserting with `sourceInUs + framesToUs(durationFrames, seq.fps)` past `asset.durationUs + 1 frame` rejects (`I-04`).
  3. Non-rippling insert overlapping an existing clip on `V1` or `A1` rejects (`I-02`), while `ripple: true` shifts existing `V1`, `A1`, and `A2` clips right by `durationFrames` and preserves `I-06`.

### 2. `delete_clips`

- **Args:** `{ clipIds, ripple = false }`
- **Preconditions:**
  - Every `clipId` exists in the sequence; if any referenced clip has `linkGroupId !== null`, automatically include its linked partner in the deletion set (`I-06`).
  - If `ripple === true`: form the sorted disjoint union of frame intervals `[start, end)` from the expanded deletion set. No **surviving** clip on any track (e.g. `A2`) may partially or strictly overlap a deleted interval (`clipStart < spanEnd && clipEnd > spanStart` without matching an explicit deletion).
- **Effect:** Removes all clips in the expanded deletion set from their tracks. `timelineStartFrame`, `durationFrames`, `sourceInUs` of removed clips vanish; remaining clips keep their `sourceInUs` and `durationFrames`.
- **Ripple behavior:**
  - `ripple === false`: no other clips or captions shift (`I-10` warning emitted if V1 now contains a gap).
  - `ripple === true`: every surviving clip across **ALL** tracks shifts left by the sum of deleted interval durations strictly before `clip.timelineStartFrame`. Non-`userEdited` captions strictly inside a deleted span are removed; captions after a deleted span shift left cleanly (`I-07`).
- **Invariants at risk:** `I-02` (ripple collisions), `I-06` (orphaned half of linked pair), `I-07` (captions exceeding new sequence duration or inverted frames), `I-10` (gap warning when non-ripple).
- **Edge cases:**
  1. Passing only the `V1` `clipId` of a linked pair deletes both `V1` and `A1` clips (`I-06`).
  2. Ripple-deleting the **first clip** (`timelineStartFrame === 0`) shifts all subsequent clips across `V1`, `A1`, and `A2` left so the next clip starts at `0`, shifting captions equally.
  3. Ripple-deleting when an un-deleted `A2` music clip overlaps the deleted interval rejects with `E_INVARIANT` (`I-02`).

### 3. `split_clip`

- **Args:** `{ clipId, atFrame }`
- **Preconditions:**
  - `clip` exists in the sequence; if `linkGroupId !== null`, its linked partner exists and matches (`I-06`).
  - Strict interior split: `clip.timelineStartFrame < atFrame && atFrame < clip.timelineStartFrame + clip.durationFrames` (splitting on clip start, clip end, or outside rejects with `E_INVARIANT` to prevent zero/negative-length clips `I-03`).
- **Effect:**
  - `leftFrames = atFrame - clip.timelineStartFrame`; `rightFrames = clip.durationFrames - leftFrames`.
  - Left clip keeps `clip.id` (and partner keeps its `id`), `timelineStartFrame = clip.timelineStartFrame`, `durationFrames = leftFrames`, `sourceInUs = clip.sourceInUs`.
  - Right clip receives a new `clip_` ID (and partner gets a new `clip_` ID), `timelineStartFrame = atFrame`, `durationFrames = rightFrames`, and snapped `sourceInUs = snapUs(clip.sourceInUs + framesToUs(leftFrames, seq.fps), assetFps)`.
  - If linked, left pair receives one fresh `lnk_` `linkGroupId` and right pair receives a second fresh `lnk_` `linkGroupId`.
- **Ripple behavior:** None (timeline positions of surrounding clips and captions do not shift).
- **Invariants at risk:** `I-01` (unique IDs), `I-03` (0-frame clip if split at edge), `I-04` (snapped `sourceOutUs`), `I-06` (splitting only one half of link pair or keeping shared `linkGroupId` across 4 clips).
- **Edge cases:**
  1. **Split exactly on a clip boundary** (`atFrame === clip.timelineStartFrame` or `atFrame === clip.timelineStartFrame + clip.durationFrames`) rejects with `E_INVARIANT` (`I-03`).
  2. Splitting a linked `V1` clip splits both `V1` and `A1` and assigns two brand-new `linkGroupId`s (`I-06`).
  3. Splitting computes right `sourceInUs` via `snapUs(..., assetFps)` preserving exact frame alignment.

### 4. `trim_clip`

- **Args:** `{ clipId, edge: 'start' | 'end', deltaFrames }`
- **Preconditions:**
  - `clip` exists; if linked, operates on both `V1` and `A1` members together (`I-06`).
  - `deltaFrames === 0` is a valid no-op returning unchanged `doc` and empty patch arrays.
  - For `edge === 'start'`:
    - `nextStart = clip.timelineStartFrame + deltaFrames >= 0` (`I-03`).
    - `nextDuration = clip.durationFrames - deltaFrames >= 1` (`I-03`).
    - `rawSourceIn = clip.sourceInUs + framesToUs(deltaFrames, seq.fps)` must be `>= 0` before/after snapping (`nextSourceIn = snapUs(rawSourceIn, assetFps) >= 0`), and `sourceOutUs(nextSourceIn, nextDuration, seq.fps) <= asset.durationUs + toleranceUs` (`I-04`).
  - For `edge === 'end'`:
    - `nextDuration = clip.durationFrames + deltaFrames >= 1` (`I-03`).
    - `sourceOutUs(clip.sourceInUs, nextDuration, seq.fps) <= asset.durationUs + toleranceUs` (`I-04`).
  - Resulting `[nextStart, nextStart + nextDuration)` must not overlap adjacent clips on `clip`'s track or linked partner's track (`I-02`).
- **Effect:**
  - `edge === 'start'`: sets `timelineStartFrame = nextStart`, `durationFrames = nextDuration`, `sourceInUs = snapUs(clip.sourceInUs + framesToUs(deltaFrames, seq.fps), assetFps)` on both linked clips.
  - `edge === 'end'`: leaves `timelineStartFrame` and `sourceInUs` unchanged; sets `durationFrames = nextDuration` on both linked clips.
  - Clamps/rejects if trimming shortens sequence duration below existing captions (`I-07` check via `validateProject`).
- **Ripple behavior:** None (trim does not ripple surrounding clips).
- **Invariants at risk:** `I-02` (trimming outward into a neighbor), `I-03` (negative start or `< 1` duration), `I-04` (trimming start before `0` or end past `asset.durationUs`), `I-06` (desyncing linked pair).
- **Edge cases:**
  1. **Trim past the end of the asset** (`edge: 'end'` exceeding `asset.durationUs + 1 frame`) rejects with `E_INVARIANT` (`I-04`).
  2. **Trimming the start keeps `sourceInUs` on the asset frame grid using `snapUs`** (verified even when asset fps differs from sequence fps, e.g. `25/1` asset on `30000/1001` sequence).
  3. Trimming `edge: 'start'` earlier into `[0, prevClipEnd)` overlaps neighbor and rejects (`I-02`), or below `0` rejects (`I-03`/`I-04`).

### 5. `move_clip`

- **Args:** `{ clipId, toFrame, toTrackId? }`
- **Preconditions:**
  - `clip` exists; `toFrame >= 0` (`I-03`).
  - If linked (`linkGroupId !== null`), `toTrackId` (if supplied) must resolve to the clip's own track (cannot move one half of a linked pair onto an incompatible/separate track and break `I-06`). If unlinked and `toTrackId` is supplied, target track must exist in the same sequence with identical `track.kind` (`I-05`).
  - Placing `[toFrame, toFrame + clip.durationFrames)` on the destination track(s) must not overlap any other clip (`I-02`).
- **Effect:** Updates `timelineStartFrame = toFrame` (and `trackId` when moving an unlinked clip to another compatible track) on `clip` and its linked partner; re-sorts affected track clip arrays. `durationFrames`, `sourceInUs`, and `linkGroupId` stay unchanged.
- **Ripple behavior:** None.
- **Invariants at risk:** `I-02` (overlap at target position), `I-03` (`toFrame < 0`), `I-05` (track kind mismatch), `I-06` (linked pair moved unevenly), `I-07` (sequence duration shrink if moved left while captions remain past clip end).
- **Edge cases:**
  1. Moving a linked `V1` clip moves its linked `A1` partner to the same `toFrame` (`I-06`).
  2. Moving onto an occupied frame range on `V1` or `A1` rejects with `E_INVARIANT` (`I-02`).
  3. Moving an unlinked `A2` clip onto another `audio` track updates `trackId` and sorts both tracks, while moving an `audio` clip to a `video` track rejects (`I-05`).

### 6. `set_clip_props`

- **Args:** `{ clipId, transform?, audio?, enabled? }` (at least one key defined)
- **Preconditions:**
  - `clip` exists on a `video` or `audio` track.
  - `transform` updates are permitted ONLY on `video`-track clips; `audio` updates are permitted ONLY on `audio`-track clips (rejects cross-kind updates with `E_INVARIANT` per `schema.ts` comments).
  - Setting `enabled` on one half of a linked pair mirrors `enabled` to its linked partner? Wait: `set_clip_props` updates the targeted clip's `{ transform, audio, enabled }` and leaves `timelineStartFrame`, `durationFrames`, `sourceInUs`, `linkGroupId` untouched.
- **Effect:** Merges defined keys from `args.transform` into `clip.transform` (filling defaults `{ fit: 'cover', scale: 1, offsetX: 0, offsetY: 0 }` if absent), defined keys from `args.audio` into `clip.audio` (filling defaults `{ gainDb: 0, fadeInMs: 10, fadeOutMs: 10, muted: false }` if absent), and updates `clip.enabled` if provided.
- **Ripple behavior:** None.
- **Invariants at risk:** `I-05` / schema clip-kind rules, Zod value ranges (`scale` `0.1..10`, `offsetX/Y` `-1..1`, `gainDb` `-60..24`, `fadeIn/OutMs` `0..2000`).
- **Edge cases:**
  1. Partial `{ transform: { offsetX: 0.5 } }` updates only `offsetX` and preserves existing `fit`/`scale`/`offsetY`.
  2. Supplying `{ audio: { gainDb: -6 } }` on a `V1` video clip rejects cleanly.
  3. Out-of-range values (e.g. `gainDb: 50` or empty `{ clipId }` with no property) fail argument validation.

### 7. `replace_captions`

- **Args:** `{ sequenceId?, captions }`
- **Preconditions:** Target sequence exists; `captions` validate against `CaptionSegment[]` schema.
- **Effect:** Replaces `sequence.captions` with `captions`. Timeline clips (`timelineStartFrame`, `durationFrames`, `sourceInUs`, `linkGroupId`) are unchanged.
- **Ripple behavior:** None.
- **Invariants at risk:** `I-01` (duplicate caption IDs or bad `cap_` prefix), `I-07` (`startFrame >= endFrame`, unsorted, overlapping captions, caption `endFrame > sequenceDurationFrames`, or caption words out of order / outside `[startFrame, endFrame]`).
- **Edge cases:**
  1. Replacing with empty `[]` always clears captions cleanly even on an empty timeline.
  2. Overlapping captions (`c1.endFrame > c2.startFrame`) or unsorted captions reject with `E_INVARIANT` (`I-07`).
  3. A caption extending past the end of the sequence's last clip rejects with `E_INVARIANT` (`I-07`).

### 8. `set_caption_text`

- **Args:** `{ captionId, text }`
- **Preconditions:** `captionId` exists in one of `doc.sequences[*].captions`; `text` is non-blank.
- **Effect:** Updates `caption.text = text` and sets `caption.userEdited = true`. Does not modify `startFrame`, `endFrame`, `words`, or clips.
- **Ripple behavior:** None.
- **Invariants at risk:** `I-07` (caption integrity).
- **Edge cases:**
  1. Marks `userEdited = true` even if previously `false`.
  2. Blank/whitespace `text` fails argument validation.
  3. Unknown `captionId` throws cleanly without mutating `doc`.

### 9. `set_caption_timing`

- **Args:** `{ captionId, startFrame, endFrame }`
- **Preconditions:**
  - `captionId` exists; `startFrame >= 0` and `startFrame < endFrame`.
  - If the caption contains `words`, every word must remain ordered and inside `[startFrame, endFrame]` (`I-07`), or reject with `E_INVARIANT`.
  - Must preserve sorted non-overlapping caption order and fit within sequence duration (`I-07`).
- **Effect:** Updates `caption.startFrame`, `caption.endFrame`, and sets `caption.userEdited = true`. Clips unchanged.
- **Ripple behavior:** None.
- **Invariants at risk:** `I-07` (overlap with adjacent caption, exceeding sequence duration, or stranding `words` outside `[startFrame, endFrame]`).
- **Edge cases:**
  1. Moving `endFrame` into the next caption's `startFrame` rejects (`I-07`).
  2. Shrinking timing inside an existing word's `[startFrame, endFrame]` rejects (`I-07`).
  3. Extending past the last clip of the sequence rejects (`I-07`).

### 10. `set_sequence_format`

- **Args:** `{ sequenceId?, width, height, fps }`
- **Preconditions:** Target sequence exists; `width > 0`, `height > 0`, `fps.num > 0`, `fps.den > 0` (`I-09`). All existing clips in the sequence must still satisfy `I-04` (`sourceOutUs(clip.sourceInUs, clip.durationFrames, fps) <= asset.durationUs + toleranceUs`).
- **Effect:** Updates `seq.width`, `seq.height`, `seq.fps`. Clips' `timelineStartFrame`, `durationFrames`, `sourceInUs`, `linkGroupId` stay unchanged.
- **Ripple behavior:** None.
- **Invariants at risk:** `I-04` (changing `fps` slows frame rate so existing `durationFrames` now reads more microseconds than `asset.durationUs`), `I-09` (non-positive dimensions or frame rate).
- **Edge cases:**
  1. Changing `1920x1080` to `1080x1920` updates dimensions cleanly while keeping valid clips intact.
  2. Lowering `fps` (e.g. `60/1 -> 24/1`) when an existing clip would now overshoot `asset.durationUs` rejects with `E_INVARIANT` (`I-04`).
  3. Zero/negative dimensions or zero fps denominator reject at validation (`I-09`).

### 11. `set_transcript_override`

- **Args:** `{ wordId, text }` (`text: string | null`)
- **Preconditions:** Non-blank `wordId`.
- **Effect:** Sets `doc.transcriptOverrides[wordId] = text` when `text !== null`, or deletes `doc.transcriptOverrides[wordId]` when `text === null`. Word timing and existing clips are untouched; full derived caption regeneration uses `buildCaptions` in `T-206`.
- **Ripple behavior:** None.
- **Invariants at risk:** `I-01`–`I-12` remain satisfied; no timing changes occur.
- **Edge cases:**
  1. Setting an override adds/updates only the named `wordId` without affecting other keys.
  2. Setting `text: null` removes the override cleanly without error if absent.
  3. Blank `wordId` fails schema validation.

---

## Asset Commands (`T-202e`)

> **Schema note (`MediaAsset.workingUri`):** `PLAYBOOK.md` (`T-202e`) mentions `workingUri` in `update_asset`, whereas `MediaAsset` in `packages/schema/src/schema.ts` (PRD §8.3 / Appendix A) has `uri`, `proxyUri`, `sha256`, `status`, and `warnings` (no `workingUri` field; VFR CFR normalization updates `uri`, and cache paths live in pipeline artifacts). Accordingly, `update_asset` restricts partial updates to existing `MediaAsset` fields (`status`, `proxyUri`, `warnings`, `sha256`, `uri`).

### 12. `add_asset`

- **Args:** `{ asset }` (`MediaAsset`)
- **Preconditions:**
  - `asset` validates against `MediaAsset` schema.
  - No existing asset in `doc.assets` has the same `asset.id` (`I-01`).
  - No existing asset in `doc.assets` has the same `asset.fingerprint` (reject with `AveError('E_INVARIANT', ..., { reason: 'duplicate asset fingerprint' })` and a clear message naming the duplicate fingerprint conflict).
- **Effect:** Appends `asset` to `doc.assets`. Existing sequences, tracks, clips, and captions are untouched.
- **Ripple behavior:** None.
- **Invariants at risk:** `I-01` (duplicate or malformed `ast_` ID), duplicate source fingerprint import.
- **Edge cases:**
  1. Adding a valid asset appends it to `doc.assets` without modifying existing tracks or clips, and reverses cleanly via `inversePatches`.
  2. Adding an asset whose `fingerprint` already exists in `doc.assets` rejects with `E_INVARIANT` and a clear duplicate-fingerprint message.
  3. Adding an asset whose `id` already exists in `doc.assets` rejects with `E_INVARIANT` (`I-01`).

### 13. `update_asset`

- **Args:** `{ assetId, status?, proxyUri?, warnings?, sha256?, uri? }` (at least one optional field defined)
- **Preconditions:**
  - `assetId` exists in `doc.assets` (missing target throws `AveError('E_INTERNAL', ..., { reason: 'target asset not found' })`).
  - Empty partial updates (no mutable fields defined) fail `TimelineOp` schema validation (`E_INTERNAL`, `'invalid command arguments'`).
- **Effect:** Updates only caller-supplied fields on the matched `MediaAsset` in `doc.assets`, preserving all omitted fields (e.g., updating `proxyUri` preserves `status`, `warnings`, `sha256`, `uri`). Supports status transitions across `'importing' | 'ready' | 'ready_with_warnings' | 'missing' | 'error'`. Sequences, tracks, clips, and captions are untouched.
- **Ripple behavior:** None.
- **Invariants at risk:** `I-01`–`I-12` (note `I-12` permits `status: 'missing'` when referenced by clips).
- **Edge cases:**
  1. Status transitions (`importing` -> `ready_with_warnings` -> `missing` -> `ready`) plus incremental `proxyUri`, `sha256`, `warnings`, and VFR-normalized `uri` updates preserve untouched fields and reverse cleanly via `inversePatches`.
  2. Updating a non-existent `assetId` throws `E_INTERNAL` (`target asset not found`).
  3. Providing no update fields rejects at schema validation (`E_INTERNAL`, `invalid command arguments`).

### 14. `remove_asset`

- **Args:** `{ assetId }`
- **Preconditions:**
  - `assetId` exists in `doc.assets` (missing target throws `AveError('E_INTERNAL', ..., { reason: 'target asset not found' })`).
  - Zero clips across all sequences and tracks in `doc.sequences` reference `assetId` (regardless of `clip.enabled`; otherwise throws `AveError('E_INVARIANT', ..., { reason: 'I-12 asset referenced by clips' })`).
- **Effect:** Removes the matching `MediaAsset` from `doc.assets`. External pipeline/SQLite artifacts or `proxyUri` metadata tied to that asset do not block removing the unreferenced project asset entry. Sequences, tracks, clips, and captions are untouched.
- **Ripple behavior:** None.
- **Invariants at risk:** `I-12` (dangling clip `assetId` reference).
- **Edge cases:**
  1. Removing an unreferenced asset that carries populated artifact metadata (`proxyUri`, `sha256`) succeeds without affecting remaining assets or clips, and restores cleanly via `inversePatches`.
  2. Removing an asset still referenced by a clip (including disabled clips or linked `V1`+`A1` pairs) rejects with `E_INVARIANT` (`I-12`).
  3. Removing a non-existent `assetId` throws `E_INTERNAL` (`target asset not found`).
