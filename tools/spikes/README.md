# Development spikes

One-off render and caption probes. These scripts are not production code and are not run by `pnpm verify`.

## Prerequisites

```powershell
pnpm tools:fetch   # pinned FFmpeg/FFprobe under resources/bin (Git-ignored)
pnpm fixtures      # generated media under fixtures/generated (Git-ignored)
```

## S2 — 200-cut segment render exactness and sync

```powershell
pnpm run spike:s2
```

- Partitions `speech_like_60s.mp4` into 200 non-overlapping segments (minimum 2 frames) and shuffles their timeline order with seed `20261213`.
- Renders every segment with the PRD Appendix B.1 recipe, concatenates with the B.2 concat command, and asserts exact video frames and PCM samples before the AAC pass.
- Runs the same 200-cut plan on `sync_60s.mp4` at 640×360 and checks flash/beep offsets: 0 frames on `concat_exact.mkv`, at most 1 frame on the final AAC MP4.
- Writes `plan.json`, per-segment evidence and `report.json` under `fixtures/generated/spikes/s2/`.

The AAC sample count is reported with a ±4096-sample sanity bound. Appendix B.2 documents that AAC encodes whole frames and ends roughly 15 ms short; exactness is proven on the pre-AAC `concat_exact.mkv`.

## S5 — Devanagari captions

Not implemented in T-007a. See T-007b.

## Notes

- Child processes are spawned with argument arrays and `shell: false` from development tooling only, matching the T-004/T-005 fixture tools. Production child processes remain confined to `packages/media` and `packages/asr`.
- `pnpm verify` runs only the pure helper tests in `test/`; it never reads `resources/bin` or `fixtures/generated`.
