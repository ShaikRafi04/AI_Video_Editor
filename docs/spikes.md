# Spike Results

A spike is recorded as PASS only after the human clean-run verification named in PRD §16.1 is complete.
Automated results are preliminary evidence, not milestone sign-off.

| ID | Date | Machine | Result | Evidence | Notes |
|---|---|---|---|---|---|
| S7 | 2026-12-13 | Windows 11 x64 developer machine (Windows 10.0.26300), Node 24.22.3, pnpm 12.28.0, Electron 45.7.0 | **PASS (T-006b skeleton scope)** | `pnpm install --frozen-lockfile`, `pnpm verify` (29 files / 125 tests), `pnpm -F @ave/desktop run test:e2e` (8/8), `pnpm -F @ave/desktop run pack` (`dist/win-unpacked/AVE.exe`, `electron-builder 26.18.1`, `Electron 45.7.0`), and `pnpm -F @ave/desktop run test:e2e:packaged` (5/5) all passed. Human clean-folder check (2026-12-13): copied `dist/win-unpacked` to `C:\ave-s7-test\app` outside the repo, launched `AVE.exe` with `--user-data-dir="C:\ave-s7-test\clean profile"` from `C:\ave-s7-test`, confirmed the window rendered and Ping returned `pong`, closed cleanly, verified `ave.db` (12,288 bytes) was created with no leftover WAL/SHM files, and cleaned up `C:\ave-s7-test`. | Packaged E2E uses an isolated `--user-data-dir` temp path containing spaces and non-ASCII characters (Electron on Windows resolves `userData` from the known folder, not the `APPDATA` environment variable); the human clean-folder launch verified standalone execution outside the repo with spaces in `--user-data-dir`. PRD §16.1 also specifies `ffmpeg` execution and `ave-media` seeking, which belong to later milestones and will be verified when added. |
| S2 | 2026-12-13 | Windows 11 x64 developer machine (Windows 10.0.26300), Node 24.22.3, pnpm 12.28.0, FFmpeg 9.1 essentials (gyan.dev) | **PASS** | `pnpm run spike:s2` (T-007a): 27/27 automated checks (`fixtures/generated/spikes/s2/report.json`), 200 shuffled cuts of `speech_like_60s.mp4` (1798 frames @ 30000/1001): 200/200 segments exact, `concat_exact.mkv` decoded to 1798 frames and 2,879,677 exact PCM samples (0-sample / 0.000 ms drift), `s2-final.mp4` 1798 frames at 1080×1920 yuv420p, AAC 48 kHz stereo, 2,879,677 decoded AAC samples (delta 0); sync run on `sync_60s.mp4` (200 cuts at 640×360): 1800/1800 segments exact, `concat_exact.mkv` 1800 frames / 2,880,000 PCM samples, 60/60 flashes and beeps with 0-frame sync offset on both exact concat and final AAC MP4 (413 s total wall time). Human playback inspection (2026-12-13): `s2-final.mp4` played cleanly in Windows Media Player at vertical 1080×1920 (~60 s) showing expected shuffled synthetic `testsrc2` video and tone bursts across all 200 cuts with no visual corruption; `sync/s2-sync.mp4` showed a black screen with simultaneous white flash + beep at regular intervals, confirming audible/visual A/V sync across all 200 shuffled cuts. | Appendix B.1/B.2 recipe reproduced verbatim on Windows; frame/sample limits stayed inside `trim`/`atrim`/`apad`, no `-frames:v`. Exactness is asserted on the pre-AAC `concat_exact.mkv`; the final AAC count is informational. 10 of the 60 one-frame beeps landed on the first or last frame of a cut (attenuated by the 10 ms edge fade) and all 10 were still detected at offset 0. |
| S5 | 2026-12-13 | Windows 11 x64 developer machine (Windows 10.0.26300), Node 24.22.3, pnpm 12.28.0, FFmpeg 9.1 essentials (gyan.dev) | **PASS** | `pnpm run spike:s5` (T-007b): 18/18 automated checks (`fixtures/generated/spikes/s5/report.json`). FFmpeg 9.1 configuration/build features contain `--enable-libass`, `--enable-libfreetype`, `--enable-libharfbuzz`, `--enable-libfribidi`, the `subtitles` filter, and the `png` + `libx264` encoders. Bundled `NotoSansDevanagari-Regular.ttf` (family `Noto Sans Devanagari`, source `bundled`, SHA-256 `573E525D9F4923D34645FE752475419F45F8DEC5A8E43F3E83C5C5F43D1F2FF9`) was copied to `fonts/` in temp workspace `ave s5 कैप्शन-<suffix>` (spaces + Devanagari); libass selected `fontselect: (Noto Sans Devanagari, 700, 0) -> NotoSansDevanagari-Regular`. Rendered 4 s 1080×1920 (`30000/1001`) black canvas with `cwd = tempDir` and `subtitles=captions.ass:fontsdir=fonts` to `s5-devanagari.png` (1080×1920 rgb24, 51,968 bytes; `crop=1080:768:0:1152` `YMIN=16`, `YMAX=235`, `YAVG=17.6405`, `YHIGH=16`). Human visual inspection (2026-12-14) of `fixtures/generated/spikes/s5/s5-devanagari.png`: confirmed 1080×1920 frame renders all seven Devanagari words cleanly (`नमस्ते दोस्तों क्षत्रिय स्त्री ज्ञान ट्रक प्रार्थना`), with every conjunct (`स्त`, `क्ष`, `त्रि`, `स्त्र`, `ज्ञ`, `ट्र`, `प्र`, `र्थ`), short-i matra, rakar, reph, and `\kf` karaoke highlight transition (`नमस्ते दो` -> `स्तों`) shaped properly and zero tofu boxes or broken halants. | Font provenance: Noto Sans Devanagari v2.007, release archive SHA-256 `820c7da45b1e63562cb41c0a8cac5d9a4202312043a3a040ed1325857ef469b1`; OFL.txt SHA-256 `A216F6F8D85C7228093E0EE5E258D9D377E6671F68ACB4DB1930B29583D0F331`. `2.500 s` is 0.500 s inside the Devanagari event (`2.000–4.000 s`). The English `DejaVu Sans` style fell back to system `Arial-BoldMT`, which does not affect the Devanagari event. |
| S1 | 2026-12-18 | Windows 11 x64 developer machine (CPU-only `whisper.cpp 1.9.6`) | **PARTIAL PASS (local baseline complete; cloud / timing / true Hinglish deferred)** | Run `s1-2026-12-18` (`2026-12-18T09:19:08.536Z`): `clips=3`, `runs=6`, `ok=6`, `failed=0`, zero timestamp invariant violations across all 6 runs (`overlapOrOutOfOrderCount = 0`, `zeroDurationCount = 0`, `negativeDurationCount = 0`, `beyondAudioCount = 0`). Compares `whisper-small-q5_1` vs `whisper-large-v3-turbo-q5_0` on `EN-001` (352.549 s), `HI-001` (307.581 s), and `HIN-001` (101.097 s). Result locked in `docs/adr/0005-asr-default.md`. | Cloud ASR, manual 20-word `timing-check.csv` audit (`pnpm run spike:s1:timing`), and full 5–10 min code-switched Hinglish clip + WER references deferred (see Spike S1 section below). |

## T-106a-3 whisper-cli verification (2026-12-16)

Pinned `whisper.cpp 1.9.6` (`whisper-cli.exe`) with `ggml-small-q5_1.bin` on 30 s from `EN-001.webm`:

- Verified flags (all listed in `docs/notes/whisper-help.txt`): `-m <model> -f <audio> -l <language|auto> -ojf -of <base> -pp`. No `--vad` and no `-np`.
- `-ojf` writes `<base>.json` with `result.language` and `transcription[].tokens[]` (`text`, `offsets.from/to` in ms, optional `p`); `-pp` prints `whisper_print_progress_callback[.<suffix>]: progress = N%` (observed `0%`, `82%`, `100%`).
- The pinned Windows binary exits 2 with help text for non-ASCII input paths; live tests use an ASCII working path while unit tests still cover non-ASCII argv.

## Spike S1 — Local ASR comparison (`s1-2026-12-18`)

Sanitized results from run `s1-2026-12-18` (`2026-12-18T09:19:08.536Z`), executed CPU-only with pinned `whisper.cpp 1.9.6` (`clips=3`, `runs=6`, `ok=6`, `failed=0`, `mode: auto`, zero timestamp invariant violations across all 6 runs: `overlap/zero/neg/beyond = 0`):

### Corpus inventory & classification findings

- `EN-001` (352.549 s, VFR): Standard English
- `HI-001` (307.581 s, CFR): Actually Indian-accented English (misfiled in local `hindi/` folder)
- `HIN-001` (101.097 s, VFR, supplementary < 5 min): Actually formal Hindi (misfiled in local `hinglish/` folder)

### Metrics table (`mode: auto`, `overlap/zero/neg/beyond = 0` for all rows)

| Clip | Engine (`model`) | Detected | RTF | Words | 1 µs repairs (rate) | Dominant script | Qualitative summary |
|---|---|---|---|---|---|---|---|
| `EN-001` | `whisper-small-q5_1` (`ggml-small-q5_1.bin`) | `en` | `0.206` | `685` | `67` (`0.0978`) | `latin` | Clean casing & punctuation |
| `EN-001` | `whisper-large-v3-turbo-q5_0` (`ggml-large-v3-turbo-q5_0.bin`) | `en` | `0.886` | `690` | `73` (`0.1058`) | `latin` | Accurate words; dropped casing & punctuation |
| `HI-001` | `whisper-small-q5_1` | `hi` | `0.347` | `36` | `8` (`0.2222`) | `devanagari` | FAILED: misclassified Indian English as Hindi, mangled English intro into Devanagari, collapsed in repetition loop |
| `HI-001` | `whisper-large-v3-turbo-q5_0` | `en` | `1.002` | `754` | `124` (`0.1645`) | `latin` | PASSED: accurate Indian English (minor accent slips) |
| `HIN-001` | `whisper-small-q5_1` | `hi` | `0.615` | `130` | `3` (`0.0231`) | `devanagari` | FAILED: Devanagari repetition loop and spelling degradation |
| `HIN-001` | `whisper-large-v3-turbo-q5_0` | `hi` | `1.214` | `196` | `7` (`0.0357`) | `devanagari` | PASSED: clean Devanagari Hindi, slower than real-time on CPU |

Default ASR decision recorded in `docs/adr/0005-asr-default.md`.

### Deferred follow-ups (`S1`)

1. Live cloud ASR pass (`OpenAiCompatibleTranscriber`, e.g. Groq `whisper-large-v3-turbo` / `whisper-large-v3`) once a cloud API key is configured.
2. Manual 20-word `timing-check.csv` audit (`pnpm run spike:s1:timing`) anchored on `whisper-large-v3-turbo-q5_0` / cloud once available.
3. True 5–10 minute code-switched Hinglish clip + ground-truth WER references.

## Pending human verification

- None for M0 spikes (`S2`, `S5`, and `S7` skeleton scope all have completed human verification). For `S7`, PRD §16.1 `ffmpeg` execution and `ave-media` seeking remain to be verified in later milestones when implemented. For `S1`, the manual 20-word `timing-check.csv` spot-check (`≤ 100 ms` PRD §16.1 gate) remains deferred pending live cloud / `whisper-large-v3-turbo-q5_0` calibration.
