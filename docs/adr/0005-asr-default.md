# ADR-0005: Default ASR Engine, Language Hinting, and Cloud Fast Path (Spike S1)

- **Date:** 2026-12-18
- **Status:** Accepted (with deferred cloud, true Hinglish, and timing calibration addendum)
- **Related Decision / Section:** PRD §3.4 (Time to first preview, Cost per project), PRD §9.10 (`Transcriber`, language hint), PRD §16.1 (Spike S1), PRD §17.2 (ASR risks & open questions), PLAYBOOK.md (Spike S1), `docs/spikes.md`

## Context

Spike S1 (`s1-2026-12-18`, CPU-only `whisper.cpp 1.9.6`) evaluated two quantized local checkpoints—`whisper-small-q5_1` (`ggml-small-q5_1.bin`) and `whisper-large-v3-turbo-q5_0` (`ggml-large-v3-turbo-q5_0.bin`)—with `language = auto` across the three corpus clips documented in `docs/spikes.md`:

- `EN-001` (352.549 s, VFR): Standard English
- `HI-001` (307.581 s, CFR): Indian-accented English
- `HIN-001` (101.097 s, VFR, supplementary < 5 min): Formal Hindi

While `whisper-small-q5_1` was ~4.3× faster on Standard English (`0.206` vs `0.886` RTF with clean casing and punctuation on `EN-001`), it failed catastrophically on the other two clips: on `HI-001` it misclassified Indian-accented English as Hindi (`hi`), hallucinated Devanagari on the English intro, and collapsed into repetition loops (36 words, `0.2222` 1 µs repair rate), and on `HIN-001` it entered Devanagari repetition loops with degraded spelling (130 words). By contrast, `whisper-large-v3-turbo-q5_0` transcribed all three clips accurately (`EN-001`: `en`, `0.886` RTF, 690 words; `HI-001`: `en`, `1.002` RTF, 754 words; `HIN-001`: `hi`, `1.214` RTF, 196 words) with zero timestamp invariant violations across all six runs.

Three Spike S1 evidence items remain deferred until external prerequisites are supplied: a live cloud ASR run (`OpenAiCompatibleTranscriber`), the manual 20-word `timing-check.csv` timestamp-accuracy audit (`pnpm run spike:s1:timing`), and a full 5–10 minute code-switched Hinglish clip with ground-truth WER references.

## Decision

1. **Default local checkpoint:** Set `whisper-large-v3-turbo-q5_0` (`ggml-large-v3-turbo-q5_0.bin`) as the MVP default local ASR model. It is the only tested local checkpoint that handles Standard English, Indian-accented English, and Hindi reliably, running at `0.886–1.214` RTF on CPU (within the PRD §3.4 ≤ 15-minute local CPU target for a 10-minute clip, subject to reference-machine confirmation).
2. **Restrict `whisper-small-q5_1`:** Disqualify `whisper-small-q5_1` as a general default due to catastrophic Indian-English and Hindi repetition collapse. Restrict it strictly to an explicit, opt-in **"Fast English-only"** preset (~`0.21` RTF).
3. **Retain BYO-key cloud ASR as the fast path:** Keep `OpenAiCompatibleTranscriber` as the optional bring-your-own-key cloud path for creators who want sub-`0.05` RTF transcription instead of ~1× real-time CPU execution. Track per-chunk billed seconds (`usage.audioSeconds` and provider `minBillableSec`) before finalizing a per-project cost ceiling.
4. **Expose an explicit language hint (`auto` / `en` / `hi`):** Require transcription controls and job requests to expose an explicit language hint alongside `auto` (`TranscribeOptions.language`). Relying solely on Whisper's first-30-second auto-detection risks locking the wrong language on videos that open with an English bumper before switching to Hindi or Hinglish.
5. **Tolerate lowercase/unpunctuated output and 1 µs clamped word bounds downstream:** Because `whisper-large-v3-turbo-q5_0` dropped capitalization and punctuation on `EN-001` and produced 3.57%–16.45% zero/negative raw token durations clamped to 1 µs (`0.1058` on `EN-001`, `0.1645` on `HI-001`, `0.0357` on `HIN-001`), downstream sentence segmentation (`T-107`), caption formatting, and cut refinement must handle unpunctuated/lowercase words (via pause-threshold and word-count splitting) and rely on `Transcript`'s guaranteed monotonic bounds rather than individual word lengths.

## Consequences

- Default local transcription prioritizes accuracy across English, Indian English, and Hindi at roughly ~1× real-time CPU speed rather than fast but broken small-model output.
- M1 `T-107` sentence segmentation cannot depend solely on terminal punctuation when processing `whisper-large-v3-turbo-q5_0` transcripts; its > 700 ms pause and 30-word fallback rules are critical path behavior.
- UI and core transcription options must surface `auto`, `en`, and `hi` hints clearly.
- Once live cloud credentials, a full 5–10 minute code-switched Hinglish clip with WER references, and manual 20-word timing checks (`≤ 100 ms` PRD §16.1 gate) are run, an addendum to this ADR will lock final cloud provider recommendations, cost ceilings, and Hinglish caption-scope rules.
