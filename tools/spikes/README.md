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

```powershell
pnpm run spike:s5
```

- Builds the Appendix B.6 ASS document with an English word-highlight event and a Devanagari event containing `नमस्ते दोस्तों`, `क्षत्रिय`, `स्त्री`, `ज्ञान`, `ट्रक`, and `प्रार्थना`.
- Burns the captions with the pinned FFmpeg on a 4-second 1080×1920 black canvas (`30000/1001`), using a temporary working directory whose name contains spaces and Devanagari characters, `cwd = tempDir`, and the strictly relative filter `subtitles=captions.ass:fontsdir=fonts`.
- Extracts `-ss 2.500 -frames:v 1 frame.png`, probes the PNG (`1080x1920`, non-zero size), and checks that the caption region is non-black with `signalstats` on `crop=1080:768:0:1152`.
- Writes `s5-devanagari.png`, `captions.ass`, and `report.json` under `fixtures/generated/spikes/s5/`.
- Reports an automated PASS/FAIL. Opening the PNG and confirming the conjuncts join correctly is the human S5 check.

### Devanagari font provenance

The bundled font is Noto Sans Devanagari v2.007, full TTF build:

- Source release: <https://github.com/notofonts/devanagari/releases/tag/NotoSansDevanagari-v2.007>
- Archive SHA-256: `820c7da45b1e63562cb41c0a8cac5d9a4202312043a3a040ed1325857ef469b1`
- `resources/fonts/NotoSansDevanagari-Regular.ttf` — 277,680 bytes, SHA-256 `573E525D9F4923D34645FE752475419F45F8DEC5A8E43F3E83C5C5F43D1F2FF9`
- `resources/fonts/OFL.txt` — SIL Open Font License 1.1, 4,386 bytes, SHA-256 `A216F6F8D85C7228093E0EE5E258D9D377E6671F68ACB4DB1930B29583D0F331`

The resolver order is: `AVE_DEVANAGARI_FONT` + `AVE_DEVANAGARI_FONT_FAMILY` together, then the bundled Noto font, then Windows (`Nirmala UI`, `Mangal`) or Linux (`Noto Sans Devanagari`, `Lohit Devanagari`) system fonts. If none exists the spike fails with a remediation error; it never falls back to a Latin-only font.

## Notes

- Child processes are spawned with argument arrays and `shell: false` from development tooling only, matching the T-004/T-005 fixture tools. Production child processes remain confined to `packages/media` and `packages/asr`.
- `pnpm verify` runs only the pure helper tests in `test/`; it never reads `resources/bin` or `fixtures/generated`.
