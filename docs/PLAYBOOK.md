# AVE Build Playbook

Stage-by-stage build process with copy-paste prompts and AI tool routing for the AI Video Editor • companion to PRD v2.0 • 6 December 2026

## 1. How to use this playbook

The PRD says what to build and why. This playbook says **in what order, with which tool, and with which prompt**. Every stage lists the tool to use, what you do, the prompts to paste, and a check before you move on. Task IDs (T-xxx), sections (§) and appendices refer to PRD v2.0. Keep `docs/PRD.md` in the repo so the agents can read them, and keep this playbook in `docs/PLAYBOOK.md`.

### 1.1 Tool legend

| Tag | Tool | Use it for |
| --- | --- | --- |
| **\[OpenCode\]** | OpenCode with `deepseek-flash` | Implementing one task card: code, tests, boilerplate, UI components, bug fixes that already have a failing test |
| **\[Antigravity\]** | Antigravity with the strongest model you have | Designing contracts and schemas, writing test specs for hard logic, security review, reviewing diffs, diagnosing failures OpenCode could not fix, milestone planning |
| **\[You\]** | You | Installing, accounts and keys, real footage, Premiere, code signing, playing the output, deciding |

### 1.2 Routing rules

1. Clear “Done when” and tests can prove it → **OpenCode**.
2. Needs a design decision, touches several packages, or is security-sensitive → **Antigravity** designs it first (contracts and tests), then OpenCode implements.
3. OpenCode fails twice on the same problem → **Antigravity**, using the escalation prompt (1.7).
4. The output is a video, a sound or a window → **You** play it. Tests do not catch everything.
5. Neither tool may change a locked decision (PRD A.3). If a prompt makes it want to, it writes the question to `docs/QUESTIONS.md` and stops.

### 1.3 The rhythm of every task

1. Pick the next card and confirm its dependencies are done.
2. Open a **fresh** OpenCode session. Long sessions drift.
3. Paste the standard header (1.4), then the prompt for the task.
4. Watch it write failing tests first, then implement, then run `pnpm verify`.
5. Read its report: every acceptance criterion should map to a named test.
6. Review the diff yourself (PRD §17.7) or paste it into Antigravity with the review prompt (1.5).
7. Run it or play it yourself. Commit with the card ID, for example `T-003: add schema package`, and add a line to `docs/PROGRESS.md`.

### 1.4 Standard header (paste at the top of every OpenCode prompt)

```
Read AGENTS.md first. You are implementing ONE task card from docs/PRD.md.
Rules: write failing tests first; pnpm verify must pass at the end; no dependency outside
the PRD 17.6 allow-list (ask in docs/QUESTIONS.md instead); pin versions with `npm view <pkg> version`,
never from memory; read installed .d.ts files instead of recalling APIs; keep the diff under about
400 lines or stop and propose a split; if the spec is ambiguous or contradicts the code, STOP and
write the question in docs/QUESTIONS.md. Never weaken or delete a test to get green.
When finished, reply with: (1) each acceptance criterion and the test that proves it,
(2) files changed, (3) anything not done or assumed.
```

### 1.5 Antigravity review prompt (after a task, or after a group of related tasks)

```
Review the changes since commit {HASH}. Read AGENTS.md and the PRD sections {SECTIONS} first.
Do not edit files. Report, in this order:
1. Violations of locked decisions (PRD A.3) or AGENTS.md rules.
2. Bugs or missing edge cases, each with the file and line and a failing test idea.
3. Security issues: IPC without zod validation, paths crossing the renderer boundary, spawn outside
   packages/media or packages/asr, shell:true, secrets or transcript text in logs.
4. Time-math issues: any float seconds used as authoritative time, any frame arithmetic outside
   packages/schema/src/time.ts.
5. Tests that assert implementation details instead of behaviour.
End with a verdict: SAFE TO MERGE / FIX FIRST, and a numbered fix list.
```

### 1.6 Milestone kickoff and exit prompts (Antigravity)

Kickoff, at the start of every milestone:

```
We are starting milestone {Mx} of AVE. Read AGENTS.md, docs/PRD.md sections {SECTIONS},
docs/PROGRESS.md and the current repository. Do NOT write code. Produce:
1. A 10-line summary of what exists versus what this milestone needs.
2. The milestone's task cards in recommended order; flag any card that is too big and say how to split it.
3. The five riskiest assumptions and one cheap check for each.
4. Any contradiction between the PRD and the code.
Save the result to docs/notes/{Mx}-kickoff.md.
```

Exit, at the end of every milestone:

```
Milestone {Mx} exit review. Read the exit gate for {Mx} in PRD 16.2 and every commit since the kickoff.
For each gate item give evidence (a command output or a test name) or mark it NOT MET.
List: gate items met, not met, risks carried forward, tech debt to log. Do not fix anything.
Save to docs/notes/{Mx}-exit.md.
```

### 1.7 Escalation prompt (OpenCode failed twice → Antigravity)

```
OpenCode with deepseek-flash failed twice on task {T-xxx}. Do not rewrite everything.
Here are: the task card, the failing test, the relevant code, and the error output: {PASTE}.
1. Diagnose the root cause in at most 10 lines.
2. State whether the spec, the test or the code is wrong.
3. Give the smallest fix as a diff, plus one extra test that would have caught it.
4. If the cause is a wrong assumption in the PRD, say which section and propose the correction.
```

### 1.8 Session hygiene

- Commit before every session so you can `git restore .` if the agent goes off track.
- Refer to PRD sections by number; do not paste the whole PRD into the prompt.
- Keep the standard header identical each time. It helps prompt caching and keeps behaviour consistent.
- Use `pnpm -F @ave/<package> test` for the fast loop and `pnpm verify` before finishing.
- If an agent ignores AGENTS.md, paste its eight key rules into the prompt: integer frames and microseconds, intents by sentence ID, SQLite is canonical, segment render, no shell, zod on every boundary, no new dependencies, stop on ambiguity.

## 2. Stage 0: setup before any code

| Step | Tool | What |
| --- | --- | --- |
| 2.1 | \[You\] | Install tools |
| 2.2 | \[You\] | Accounts and keys |
| 2.3 | \[You\] | Create the repo and place the documents |
| 2.4 | \[You\] + \[OpenCode\] | Connect DeepSeek and run the comprehension check |
| 2.5 | \[Antigravity\] | Cross-check the PRD against AGENTS.md |
| 2.6 | \[You\] | Collect test footage |

### 2.1 Install tools

- Git, Node 24 (the version bundled with Electron 45; install through fnm or nvm), pnpm (`corepack enable`), and a code editor.
- On Windows 11 also install the Visual Studio Build Tools with the C++ workload. It is only a fallback for native modules such as better-sqlite3 when a prebuilt binary is missing.
- Install Antigravity and OpenCode, and sign in to each.

### 2.2 Accounts and keys

- A DeepSeek API key for OpenCode. Keep it in OpenCode’s key store or an OS environment variable, never in the repo.
- Optional: a key for one cloud transcription provider that offers an OpenAI-compatible audio endpoint, to compare against local whisper.cpp in spike S1.

### 2.3 Create the repo

```
mkdir ave && cd ave && git init
```

Create this structure by hand:

```
AGENTS.md              # from the build pack
docs/PRD.md            # from the build pack
docs/PLAYBOOK.md       # this document
docs/PROGRESS.md       # empty; one line per finished task
docs/QUESTIONS.md      # empty; agents write questions here
docs/adr/  docs/notes/
.gitignore             # node_modules, dist, out, .env, fixtures/generated, resources/bin, *.ave
```

Commit: `T-002: add agent rules and docs`. This completes task card T-002.

### 2.4 Connect DeepSeek and run the comprehension check

In OpenCode, connect the DeepSeek provider with your key and select `deepseek-flash` (confirm the exact menu steps in the OpenCode documentation). Then paste:

```
Read AGENTS.md and docs/PRD.md section A.3. Without editing anything, explain in your own words:
1. How time is represented for timeline positions and for source positions.
2. What the LLM is allowed to output and what it is not.
3. How rendering works and why a single big filter graph is not used.
4. Where state is stored and what project.json is for.
5. What you must do when the spec is ambiguous.
Keep it to 15 lines.
```

Pass criteria: it mentions integer frames and integer microseconds, sentence-ID intents with no timestamps, per-clip segments then concat, SQLite as the source of truth, and that it stops and writes to `docs/QUESTIONS.md`. If it misses two or more, the AGENTS.md is not being loaded; check the tool’s settings before going further.

### 2.5 Cross-check the documents

**\[Antigravity\]**

```
Read AGENTS.md and docs/PRD.md in full. Do not edit files.
List every contradiction or ambiguity between them, and between PRD sections.
List every statement that depends on a library version or API you would want to verify.
For each, say which file and section to fix. Save to docs/notes/00-doc-check.md.
```

Fix anything it finds before moving on. This is cheap now and expensive later.

### 2.6 Collect test footage (outside git)

Create a folder such as `D:\ave-corpus\` with three clips of 5 to 10 minutes: English, Hindi, and mixed English and Hindi. Add a phone clip if you have one, since phone video is often variable frame rate. Beside each clip write a small notes file with the language, duration, number of speakers, and anything unusual (music, noise). You will use these for spike S1 and for every real-footage check from M1 onward.

**Check before moving on:** the comprehension check passes, the document check is clean, and the corpus folder exists.

## 3. Milestone M0: foundations

**Goal:** a repo where `pnpm verify` is green, the schema package exists, binaries and test media can be generated, and a secure Electron window opens and loads the database.

**Exit gate:** `pnpm verify` green; spikes S2, S5 and S7 passed.

| Task | Tool | Why this tool |
| --- | --- | --- |
| Kickoff | \[Antigravity\] | Plan and spot risks (1.6) |
| T-001 Repo scaffold | \[OpenCode\] | Well-specified boilerplate |
| T-002 Agent rules and docs | \[You\] | Done in Stage 0 |
| T-003 Schema package | \[OpenCode\] | Code is provided verbatim; tests are specified |
| T-004 Fetch binaries | \[You\] + \[OpenCode\] | You pick the build sources and hashes; the agent writes the script |
| T-005 Fixture generator | \[OpenCode\] | Scriptable FFmpeg work |
| T-006 Electron skeleton | \[OpenCode\], then \[Antigravity\] security review | Packaging and security settings are easy to get subtly wrong |
| T-007 Spikes S2 and S5 | \[OpenCode\] writes scripts, \[You\] judge results | Needs your machine |
| Exit | \[Antigravity\] | Evidence review (1.6) |

Run the kickoff prompt with SECTIONS = `7.4, 7.5, 7.6, 16.1, 17`.

### T-001: repo scaffold \[OpenCode\]

```
TASK: T-001 — Repo scaffold
READ: PRD 7.4, 7.5, 17.6; AGENTS.md; docs/adr/0001-t001-dev-dependencies.md; docs/adr/0002-package-dependency-boundaries.md; docs/QUESTIONS.md
CHANGE ONLY: repo root, packages/*, apps/*, tools/*, .github/workflows, docs/PROGRESS.md, docs/adr/*, docs/QUESTIONS.md
BUILD:
- pnpm workspace with packages schema, media, asr, ai, interchange, core (npm scope @ave) and apps desktop, cli.
  Each has package.json, a tsconfig extending a root tsconfig.base.json (strict true), src/index.ts, and one placeholder Vitest test.
- ESLint flat config with typescript-eslint, plus Prettier. Rules: no-explicit-any, ban-ts-comment.
- Required dev dependencies authorized by ADR-0001 (typescript, eslint, typescript-eslint, prettier, dependency-cruiser, @types/node) plus vitest from PRD 17.6.
- Dependency boundaries with dependency-cruiser implementing the table in PRD 7.5 (see ADR-0002) exactly:
  schema imports nothing internal; media, asr, interchange import only schema;
  ai imports schema and may use asr types (type-only);
  core imports schema, media, asr, ai, interchange and must not import electron or apps;
  apps/desktop main (and preload) imports core and schema and must not import renderer code;
  apps/desktop renderer imports schema (types only) and its own IPC client and must not import core or Node/Electron APIs;
  apps/cli imports core and schema and must not import electron;
  no package in packages/* imports electron.
- Root scripts: typecheck, lint, boundaries, test, verify (all four in order), and `pnpm cli` as a placeholder.
- .github/workflows/verify.yml: install with --frozen-lockfile and run pnpm verify on windows-latest and ubuntu-latest, Node 24.
- .gitignore as listed in docs/PLAYBOOK.md section 2.3 (preserving existing root exclusions).
- Pin every version using `npm view <pkg> version` and list them in your report.
- Update docs/PROGRESS.md after T-001 completion.
TESTS FIRST:
- One test per package importing its index.
- A boundary test: a fixture folder containing a file in packages/schema that imports from packages/core;
  running the boundary check on it must fail.
DONE WHEN: pnpm verify passes; the boundary fixture makes the boundary check fail; the CI file exists; docs/PROGRESS.md is updated.
```

**Check:** run `pnpm verify` yourself. Open `.github/workflows/verify.yml` and confirm Node 24.

### T-003: schema package \[OpenCode\]

Appendix A (`time.ts` and `schema.ts`) lives in `docs/appendix-a/` (with the unused `const Int` declaration removed from `docs/appendix-a/schema.ts`, and both files formatted using the repository Prettier configuration as the canonical SHA-256 baselines; `docs/PRD.md` remains untouched).

```
TASK: T-003 — Schema package
READ: AGENTS.md, PRD 8.2, 8.3, 17.6, Appendix A, docs/QUESTIONS.md, docs/appendix-a/time.ts, docs/appendix-a/schema.ts
CHANGE ONLY: packages/schema/**, docs/appendix-a/**, docs/QUESTIONS.md, docs/PLAYBOOK.md, docs/PROGRESS.md, pnpm-lock.yaml (pnpm only)
BUILD:
- Ensure docs/appendix-a/time.ts and docs/appendix-a/schema.ts (with unused `const Int` removed) are formatted using the repository Prettier configuration (`pnpm exec prettier --ignore-path .gitignore --write docs/appendix-a/time.ts docs/appendix-a/schema.ts`), and treat those formatted files as the canonical baselines without altering any schema logic or time calculations.
- Copy the formatted docs/appendix-a/time.ts and docs/appendix-a/schema.ts VERBATIM into packages/schema/src/. Do not improve or reformat their logic.
  Install zod and ulid in @ave/schema (pin exact versions with `npm view <pkg> version` via pnpm; both are in PRD 17.6).
- Add src/ids.ts: newId(prefix) returns prefix + '_' + a ULID (use the ulid package); isId(prefix, value) checks both prefix match and valid Id format.
  Include all 12 prefixes: prj, ast, seq, trk, clip, lnk, cap, sty, job, evt, patch, trn.
- Export everything from src/index.ts without TS2308 collisions: explicitly export `type { Rational, Frame, Micros }` and `{ framesToUs, usToFrames, snapUs, framesToSamples, sourceOutUs }` from `./time.js`, alongside `export * from './schema.js'` (preserving the `Rational` Zod schema value) and `export * from './ids.js'`.
- Update docs/PROGRESS.md after T-003 completion.
TESTS FIRST (packages/schema/test):
- framesToSamples(29, {num:30000,den:1001}, 48000) === 46446; (23, same fps) === 36837; (1, {num:25,den:1}, 48000) === 1920.
- usToFrames(framesToUs(1000, f), f) === 1000 for f in 24/1, 25/1, 30/1, 24000/1001, 30000/1001, 60000/1001.
- snapUs(1000000, {num:30000,den:1001}) === framesToUs(30, {num:30000,den:1001}).
- Id accepts newId('clip') and newId('trn'); isId verifies prefix + ULID; rejects a value containing the letter U in the ULID part, a wrong length, and an uppercase prefix.
- EditIntent: the op remove_silences with no other fields parses and gets thresholdDb -35, minMs 500, keepMs 250;
  an op named run_shell is rejected; remove_segments with an empty ranges array is rejected.
- A minimal valid Project object parses, survives JSON.stringify then JSON.parse, and parses again.
DONE WHEN: pnpm -F @ave/schema test and pnpm verify pass; docs/PROGRESS.md is updated; in your report give the SHA256 hashes of both docs/appendix-a/{time.ts,schema.ts} and packages/schema/src/{time.ts,schema.ts} so I can confirm an exact byte-for-byte match.
```

**Check:** compare the two `packages/schema/src/` file hashes with the formatted `docs/appendix-a/` originals. If they differ, the agent changed code it was told not to touch.

### T-004: fetch binaries \[You\] then \[OpenCode\]

**\[You\] first.** Choose the FFmpeg and FFprobe build for development on Windows and the whisper.cpp command-line release. For development a full build that includes libx264, libass and loudnorm is fine, but note its licence now because distribution has different rules (PRD §10.7 and §14.3). Download the files, compute hashes with PowerShell (`Get-FileHash -Algorithm SHA256 <file>`), and write `tools/fetch-binaries/lock.json` entries with the URL, hash and archive type. The agent must not choose URLs.

```
TASK: T-004 — fetch-binaries
READ: PRD 7.7, 10.7, decision D-22
CHANGE ONLY: tools/fetch-binaries/**, .gitignore, root package.json (scripts only)
BUILD:
- A TypeScript script run with Node 24 built-in type stripping (tsx is not authorized by PRD §17.6;
  see docs/QUESTIONS.md): `pnpm tools:fetch`. It reads tools/fetch-binaries/lock.json (validate with zod:
  name, platform, url, sha256, archiveType, entries) and downloads each file to a temp folder,
  VERIFIES the sha256 BEFORE extracting anything, extracts into resources/bin/<platform>/,
  and writes resources/bin/VERSIONS.json with name, reported version and sha256.
- Idempotent: skip when files exist and hashes match; `--force` re-downloads.
- If an entry has no sha256, fail loudly with a clear message. Never invent URLs or hashes.
- `pnpm tools:check`: run ffmpeg -filters and require subtitles, loudnorm, silencedetect, trim, atrim, apad, afade;
  run ffmpeg -encoders and require libx264 and aac; report any of h264_nvenc, h264_qsv, h264_amf present;
  run ffprobe -version; run the whisper command with its help flag and require exit code 0.
  On any miss print E_BINARY_MISSING with the list of what is missing.
- Use spawn with argument arrays only.
TESTS FIRST: hash verification with a tiny local archive (good hash passes; tampered archive fails and extracts nothing);
lock.json schema validation (missing sha256 rejected).
DONE WHEN: tests pass; with my lock.json, `pnpm tools:fetch && pnpm tools:check` passes on my machine.
```

**Check:** run both commands and read the output. Confirm `subtitles` and `libx264` are listed.

### T-005: fixture generator \[OpenCode\]

```
TASK: T-005 — gen-fixtures
READ: PRD 10.8, 15.1, 15.2, Appendix B (B.1 for the audio rule)
CHANGE ONLY: tools/gen-fixtures/**, root package.json (scripts), .gitignore
BUILD: `pnpm fixtures` generates files into fixtures/generated/ using the ffmpeg in resources/bin and writes
fixtures/generated/fixtures.json describing the expected properties of each file. Deterministic output.
Files:
1. speech_like_60s.mp4: 1920x1080, 30000/1001 fps, H.264 plus AAC 48 kHz stereo. Audio is tone bursts with KNOWN silences
   (list exact silence start and end times in fixtures.json).
2. sync_60s.mp4: black video that flashes full white for exactly one frame at every whole second, and an audio beep
   exactly one frame long on the same frames. Used later to prove A/V sync after rendering.
3. vfr_30s.mp4: a variable-frame-rate clip made by randomly dropping frames.
4. rotated_10s.mp4: a clip carrying 90-degree display rotation metadata.
5. fps_25.mp4, fps_2997.mp4, fps_60.mp4: 10 seconds each.
Use spawn with argument arrays. Verify every output with ffprobe and fail if it differs from the expectation.
TESTS FIRST: a test that runs the generator for one small file and checks the ffprobe values against fixtures.json.
DONE WHEN: `pnpm fixtures` creates all files and its self-check passes; pnpm verify passes.
```

**Check:** open `sync_60s.mp4` and `speech_like_60s.mp4` in a player. You should see one flash per second with a beep on the same frame.

### T-006: Electron skeleton \[OpenCode\], then security review \[Antigravity\]

```
TASK: T-006 — Desktop skeleton
READ: PRD 7.2, 7.3, 7.4, 7.6, 14.1, 13.2 (PRAGMA lines only); decisions D-03, D-04, D-18, D-19
CHANGE ONLY: apps/desktop/**, root package.json (scripts)
BUILD:
- electron-vite project with React and TypeScript, Tailwind CSS. Pin Electron to the current stable major (check with npm view).
- BrowserWindow with contextIsolation true, sandbox true, nodeIntegration false; a CSP as in PRD 14.1;
  setWindowOpenHandler denying everything; will-navigate blocked; permission requests denied.
- Preload exposes only window.api.ping() through contextBridge, backed by ipcRenderer.invoke('ping') which returns pong.
  The main-side handler checks that the sender is the app window.
- better-sqlite3 opened in the main process at the user data folder, with PRAGMA journal_mode=WAL; a trivial table
  created and read. Keep @electron/rebuild as the fallback; better-sqlite3 13.2.0 is N-API and ships a win32-x64
  prebuild (see ADR-0004).
- electron-builder configured with asarUnpack for better-sqlite3 and extraResources for resources/bin (the tree is
  outside apps/desktop, so asarUnpack cannot reach it).
- Scripts: pnpm dev, pnpm -F @ave/desktop build, pnpm -F @ave/desktop run pack (electron-builder --dir).
TESTS FIRST (Playwright for Electron): the window opens; window.api.ping() returns pong; typeof require and typeof process
in the renderer are both undefined; navigating to an external URL is blocked; the DB file exists after launch.
DONE WHEN: pnpm dev opens the window; the packaged app from `pack` launches, ping works and the DB is created; pnpm verify passes.
```

**Implementation notes (approved, [ADR-0004](adr/0004-t006-desktop-implementation.md)):** T-006 is delivered in two phases so the security review is tractable. T-006a covers the Electron shell, the exact PRD 14.1 CSP, navigation/permission hardening, the zod-validated `ping` IPC, and the minimal React/Tailwind renderer; T-006b covers SQLite, packaging, and the packaged-app test. Main and preload are CommonJS (`electron.vite.config.mts`, no `"type": "module"`) because a sandboxed preload cannot be ESM; `zod` is bundled into the preload. `@vitejs/plugin-react` is omitted to keep `script-src 'self'` exact (full reload in development). Playwright lives at `apps/desktop/tests/security.spec.ts`; desktop Vitest runs `test/**`, and the root Vitest script excludes `tests/**`. Package with `pnpm -F @ave/desktop run pack`, not bare `pack`. `npmRebuild: false` is allowed only after the packaged Electron 45 app proves the better-sqlite3 N-API prebuild loads; otherwise use the opt-in `rebuild:native` script.

Then **\[Antigravity\]**, review prompt (1.5) with SECTIONS = `14.1, 7.2` and this extra line: “Confirm every item in the PRD 14.1 table that applies to a skeleton is implemented and tested.”

If packaging fails twice, use the escalation prompt. If better-sqlite3 will not rebuild, the PRD allows switching to Node’s built-in `node:sqlite` (decision D-03); that needs an ADR.

**Check:** run the packaged build on a clean Windows user profile or VM if you can. This is spike S7.

### T-007: spikes S2 and S5 \[OpenCode\] writes, \[You\] judge

```
TASK: T-007 — Spike scripts S2 and S5
READ: PRD 10.3, 10.4, 16.1 (S2, S5), Appendix B (B.1, B.2, B.6), Appendix A (time.ts)
CHANGE ONLY: tools/spikes/**, docs/spikes.md
BUILD:
- tools/spikes/s2-render.ts: take fixtures/generated/speech_like_60s.mp4. Choose 200 random, non-overlapping-or-reordered
  segments (fixed seed). Start times snapped with snapUs; durations are integer frames at 30000/1001.
  For each segment run the Appendix B.1 command (arguments built in a typed builder; spawn with arrays),
  with trim=end_frame and atrim=end_sample plus apad as shown, NOT -frames:v. Concat with the Appendix B.2 command (no captions).
  Assert: output video frame count equals the sum of durationFrames, and the decoded PCM sample count of the concatenation
  of the segments equals the sum of framesToSamples. Print a PASS or FAIL report with the numbers.
- tools/spikes/s5-captions.ts: write the Appendix B.6 ASS sample (add one Devanagari line: नमस्ते दोस्तों), put a font file that
  supports Devanagari in a fonts folder, burn it with the subtitles filter using a relative path and fontsdir with cwd set
  to a temp folder, extract one frame to a PNG, and report PASS if ffmpeg exits 0.
- docs/spikes.md: a table with a row per spike: date, machine, result, evidence, notes.
DONE WHEN: both scripts run via pnpm; their results are written to docs/spikes.md.
```

**\[You\]:** run both. For S5 open the PNG and check that the Hindi conjuncts look correct (the characters should join, not appear as separate pieces). If S2 fails by a few samples, do not patch around it: send the report to Antigravity with the escalation prompt.

### M0 exit

**\[Antigravity\]** exit prompt with Mx = M0. Move on only when `pnpm verify` is green and S2, S5 and S7 are recorded as PASS in `docs/spikes.md`.

## 4. Milestone M1: media engine (command line first)

**Goal:** from a raw video file, produce a normalized working copy if needed, a proxy, thumbnails, waveform peaks, a word-timestamped transcript, and deterministic analysis (silences, fillers, sentences). All of it runs from a CLI. There is no UI yet.

**Exit gate:** the CLI prepares and analyzes a real 10-minute clip; the ASR default is decided (spike S1).

| Task | Tool | Why this tool |
| --- | --- | --- |
| Kickoff (SECTIONS: 8.2, 10.1, 10.2, 12.4) | \[Antigravity\] | Plan and flag risks |
| T-101 Probe | \[OpenCode\] | Typed wrapper around ffprobe |
| T-102 Fingerprint | \[OpenCode\] | Small, well-defined |
| T-103 Proxy | \[OpenCode\] | Command is given in Appendix B.4 |
| T-104 CFR working copy | \[OpenCode\] | Same pattern as the proxy |
| T-105 Thumbnails and waveform | \[OpenCode\] | Mechanical |
| T-106a ASR interface, mock, whisper.cpp | \[OpenCode\] | Must read the pinned binary’s help output, not guess flags |
| T-106b OpenAI-compatible ASR | \[OpenCode\] | HTTP client with a mock server test |
| Spike S1 | \[OpenCode\] writes the script, \[You\] judge | Needs your ears and your corpus |
| T-107 Analysis | \[OpenCode\] | Deterministic rules with explicit tests |
| T-108 CLI and pipeline | \[OpenCode\] | Thin orchestration |
| Exit | \[Antigravity\], then \[You\] | Evidence review, then listen to real outputs |

### T-101: probe \[OpenCode\]

```
TASK: T-101 — media.probe
READ: PRD 10.1 (Probe row), 12.4 (error codes), 8.3 (MediaAsset), Appendix A (schema.ts)
CHANGE ONLY: packages/media/**, packages/schema/src/errors.ts (add only: AveError class and the E_ codes from PRD 12.4), packages/schema/src/index.ts (export errors), packages/schema/test/**, pnpm-lock.yaml (pnpm only), docs/PROGRESS.md. Authorized @ave/media deps: @ave/schema (workspace:*), zod@4.6.7.
BUILD: probe(path, {signal}) runs ffprobe with -v error -show_streams -show_format -of json (spawn, argument array, absolute binary path from a resolver module)
and returns a ProbeResult validated with zod: container, durationUs (integer), video {width, height, fps as Rational, rotationDeg, isVfr, codec, pixFmt} | null,
audio {sampleRate, channels, codec} | null for the first audio stream, and warnings[].
- fps comes from r_frame_rate parsed as a fraction, never as a float.
- rotationDeg comes from the display-matrix side data and is one of 0, 90, 180, 270.
- isVfr is true when r_frame_rate and avg_frame_rate differ by more than 0.5 percent, OR when packet durations of the first 500 video packets
  (ffprobe -show_packets with -read_intervals %+#500) vary by more than 1 percent.
- A file that is not media, or has neither usable video nor usable audio streams, throws AveError E_MEDIA_UNSUPPORTED with a short reason.
TESTS FIRST (use fixtures/generated; guard live FFprobe/fixture tests with skipIf when Git-ignored resources/bin/ or fixtures/generated/ are absent on CI): fps_25, fps_2997, fps_60 return exact Rationals (25/1, 30000/1001, 60/1);
vfr_30s has isVfr true; rotated_10s has rotationDeg 90; speech_like_60s has audio 48000 Hz 2 channels; a text file renamed to .mp4 throws E_MEDIA_UNSUPPORTED.
DONE WHEN: pnpm -F @ave/media test and pnpm verify pass.
```

### T-102: fingerprint \[OpenCode\]

```
TASK: T-102 — fingerprint and full hash
READ: PRD 10.1 (Fingerprint row), 13.1, decision D-12 is not needed here
CHANGE ONLY: packages/media/src/fingerprint.ts and its tests
BUILD:
- fingerprint(path): SHA-256 over the file size as text, then the first, middle and last 1 MiB. If the file is under 3 MiB hash the whole file. Stream reads; never load the whole file.
- fullHash(path, {signal, onProgress}): streaming SHA-256 of the entire file; abortable.
TESTS FIRST: same file gives the same value; flipping one byte inside a sampled chunk changes it; truncating changes it;
fullHash matches the sha256 from node:crypto on a small file; aborting fullHash rejects with E_CANCELLED.
A slow test (skipped unless SLOW=1) creates a 5 GB sparse file and asserts fingerprint finishes in under 2 seconds.
DONE WHEN: tests and pnpm verify pass. Document the known limitation (bytes outside sampled chunks do not change the fingerprint) in a TSDoc comment.
```

### T-103: proxy \[OpenCode\]

```
TASK: T-103 — media.makeProxy
READ: PRD 10.1 (Proxy row), 10.3 (cancellation), Appendix B.4, decision D-11
CHANGE ONLY: packages/media/**
BUILD:
- A typed argument builder buildProxyArgs(probe, paths) producing the Appendix B.4 proxy command: scale to at most 720 high, fps equal to the source rate,
  yuv420p, libx264 veryfast crf 24, keyframe every half second of frames, sc_threshold 0, AAC 128k 48 kHz stereo (mapping audio `-map 0:a:0` conditionally only when audio is present), +faststart, -progress pipe:1 -nostats.
- makeProxy(asset, outPath, {signal, onProgress}): spawn with the builder, parse out_time_us lines from stdout into progress 0..1,
  write to a .tmp file and rename atomically on success.
- killTree(pid) in src/process.ts: on Windows run taskkill with /T /F, elsewhere kill the process group. Cancel via AbortSignal must stop the process tree and delete the temp file.
- After encoding, validate with probe: height <= 720, fps equals the source fps, and duration within one frame of the source.
TESTS FIRST (guard live FFmpeg/fixture tests with skipIf when Git-ignored resources/bin/ or fixtures/generated/ are absent on CI): builder snapshot test; proxy of fps_2997 has 30000/1001 fps and height 720; cancelling at 20 percent leaves no output and no temp file;
the keyframe interval measured from packet flags is at most 0.5 seconds plus one frame.
DONE WHEN: tests and pnpm verify pass.
```

### T-104: CFR working copy \[OpenCode\]

```
TASK: T-104 — normalizeCfr
READ: PRD 10.1 (CFR working copy row), decisions D-11 and D-12
CHANGE ONLY: packages/media/**
BUILD: normalizeCfr(asset, outPath, opts): only for assets with isVfr true. Target rate = the nearest of 23.976, 24, 25, 29.97, 30, 50, 59.94, 60 to the average frame rate, as an exact Rational.
H.264 crf 14 veryfast, AAC 256k, same resolution. Same progress, cancel and atomic rename pattern as makeProxy (reuse src/process.ts).
Return the new path, the chosen fps, and a warning string for the asset: 'Normalized to constant frame rate'.
TESTS FIRST: vfr_30s becomes constant frame rate (probe says isVfr false), duration within one frame; a CFR input is rejected with a clear error; audio length matches within 1 ms.
DONE WHEN: tests and pnpm verify pass.
```

### T-105: thumbnails and waveform \[OpenCode\]

```
TASK: T-105 — thumbnails and waveform peaks
READ: PRD 10.1 (Thumbnails, Waveform peaks, Silence map rows), Appendix B.4
CHANGE ONLY: packages/media/**
BUILD:
- makeThumbnails(asset, outDir, intervalSec = 10): the Appendix B.4 thumbnail command, 90 px high, JPEG; returns file list with times.
- makeWaveform(asset, {signal}): run the Appendix B.4 waveform command, read s16le from stdout as a stream, and compute min and max per 10 ms and per 100 ms windows,
  normalized to -1..1 and rounded to 3 decimals. Return { sampleRate: 8000, levels: [{ windowMs, min: number[], max: number[] }] }.
- computeEnergyMap(asset): from the same 8 kHz PCM, RMS in dB per 10 ms window as an Int16 array (value = dB times 10, floor at -1200). This is also used for silence detection and cut refinement.
TESTS FIRST: on speech_like_60s the level array length equals ceil(durationMs / windowMs); inside a known silence the peaks are below 0.01 and inside a known tone burst above 0.1;
the energy map marks the fixture's known silences within 30 ms.
DONE WHEN: tests and pnpm verify pass.
```

### T-106a: ASR interface, mock, whisper.cpp \[OpenCode\]

Before the prompt, **\[You\]** run the pinned whisper command with its help flag and save the output to `docs/notes/whisper-help.txt`. Download the model you want to test (start with a small and a large-turbo quantized model) into a folder outside git.

```
TASK: T-106a — asr: interface, mock, whisper.cpp
READ: PRD 9.10 (Transcriber), 8.3 (Transcript), 10.1 (ASR audio), decision D-15; docs/notes/whisper-help.txt
CHANGE ONLY: packages/asr/**; packages/media/src/audio.ts (extractAsrAudio only)
BUILD:
- media: extractAsrAudio(asset, outWav) using the Appendix B.4 ASR command (mono 16 kHz PCM).
- asr: the Transcriber interface from PRD 9.10; MockTranscriber that returns deterministic words from a plain-text file at a fixed duration per word.
- asr: WhisperCppTranscriber(binaryPath, modelPath). DO NOT GUESS FLAGS. Base the argument list on docs/notes/whisper-help.txt and record the exact flags in docs/spikes.md.
  Request JSON output with word-level timestamps. Parse it into a Transcript: ids w000001.., startUs and endUs as integers, confidence from token probability when present else null,
  special tokens removed, sub-word pieces merged into words, times non-decreasing, end > start. Leave sentences empty (T-107 fills them).
  Support language auto or a fixed code, progress if the binary reports it, and cancellation through AbortSignal with a minimal process/killTree helper inside packages/asr (never importing packages/media; preserves ADR-0002 asr-schema-only).
TESTS FIRST: parser tests from a saved real JSON sample in packages/asr/test/data (I will provide one; until then use a hand-made sample in the same shape);
mock transcriber determinism; times strictly valid; cancellation kills the process.
DONE WHEN: tests and pnpm verify pass; a manual run on a 30 second corpus clip produces a Transcript JSON (show the first 10 words in your report).
```

### T-106b: OpenAI-compatible ASR \[OpenCode\]

```
TASK: T-106b — asr: OpenAI-compatible provider
READ: PRD 9.10, 14.2, 12.4 (E_PROVIDER_*), decision D-15
CHANGE ONLY: packages/asr/**; packages/media/src/audio.ts (splitAudio only)
BUILD:
- OpenAiCompatibleTranscriber({baseUrl, apiKey, model}): POST multipart to baseUrl + /audio/transcriptions using Node 24 built-in fetch, FormData, and Blob (zero new HTTP dependencies) with response_format verbose_json and word-level timestamp granularity, language when not auto.
  Map the response to the same Transcript type. Timeouts, AbortSignal, exponential backoff on 429 and 5xx (max 3 tries), error mapping to E_PROVIDER_AUTH, E_PROVIDER_RATE, E_ASR_FAILED.
  Return usage: audio seconds sent. NEVER log the API key or the request body.
- media: splitAudio(wavPath, maxBytes) splits long audio into chunks with known offsets (cut at the lowest-energy point near the limit).
- asr: mergeChunkTranscripts([{transcript, offsetUs}]) adds offsets and renumbers word ids.
TESTS FIRST: a local mock HTTP server (node:http) returning a fixture response: parsing, 401 mapped to E_PROVIDER_AUTH, 429 retried then E_PROVIDER_RATE,
abort cancels the request; merge adds offsets exactly; the key never appears in thrown error messages.
DONE WHEN: tests and pnpm verify pass.
```

### Spike S1: choose the ASR default \[OpenCode\] writes, \[You\] judge

```
TASK: Spike S1 — ASR comparison script
READ: PRD 16.1 (S1), 3.4, 9.10; packages/asr
CHANGE ONLY: tools/spikes/s1-asr-compare.ts, docs/spikes.md
BUILD: for each audio or video file in a folder I pass, run: local whisper.cpp with model A, local with model B, and one or two cloud providers I configure by environment variables.
Record wall time, real-time factor (processing time divided by audio duration), word count, cost estimate for cloud, and write per-run transcript JSON.
Also write a CSV template 'timing-check.csv' with 20 randomly chosen words per clip and empty columns true_start_sec. After I fill it, a second command
computes mean and 90th percentile absolute start-time error per run.
DONE WHEN: the script runs end to end on a 2-minute clip with the mock transcriber and with whisper.cpp.
```

**\[You\]:** run it on your English, Hindi and mixed clips. For each, open the audio and the CSV, listen, and enter true start times for the 20 words. Read the transcripts for obvious errors, especially Hindi and code-switching. Then ask **\[Antigravity\]** to help you decide:

```
Here are the S1 results: {PASTE TABLE AND YOUR NOTES}. Using PRD 3.4 and 16.1, recommend the default ASR for the MVP
(local model, cloud provider, or local with cloud as an option), the caption language scope, and any change to the targets in PRD 3.4.
Write it as docs/adr/0005-asr-default.md in ADR format (context, decision, consequences).
```

### T-107: deterministic analysis \[OpenCode\]

```
TASK: T-107 — analysis
READ: PRD 10.1 (Silence map, Sentence segmentation), 10.2, Appendix D.3, 9.4
CHANGE ONLY: packages/media/src/analysis/**, packages/ai/src/analysis/**, packages/ai/src/lexicons/*.json
BUILD:
- media: silenceRanges(energyMap, {thresholdDb, minMs}) returning ranges in microseconds, rounded to 10 ms.
- ai: segmentSentences(words): split after sentence-final punctuation; if there is none, split at a pause over 700 ms or after 30 words.
  Produces Transcript.sentences with ids s001, s002, ... stable for a given transcript.
- ai: detectFillers(words, lexicon, level): the lexicons in Appendix D.3 as JSON files (en and hi). A word is a filler only if it matches a whole word (um never matches umbrella)
  AND is isolated by a pause of at least 150 ms on one side or by clause punctuation. Level off returns nothing; standard uses the standard list; aggressive adds the aggressive list.
  Never match the words like, so, actually.
- ai: detectStutters(words): two or more identical consecutive words with gaps under 400 ms; return the earlier repeats.
- All outputs are plain JSON with sorted keys so identical input gives byte-identical output.
TESTS FIRST: synthetic transcripts for each rule, including negative cases (umbrella, filler inside a fast phrase), determinism (run twice, compare strings), Hindi lexicon match on a Devanagari word.
DONE WHEN: tests and pnpm verify pass.
```

### T-108: pipeline and CLI \[OpenCode\]

```
TASK: T-108 — pipeline orchestration and CLI
READ: PRD 7.5 (dependency rules), 10.1, 13.1; apps/cli; packages/core
CHANGE ONLY: packages/core/src/pipeline/**, apps/cli/**
BUILD: thin functions in core: prepareAsset (probe, fingerprint, normalize if VFR, proxy, thumbnails, waveform, energy map), transcribeAsset (extract audio, run the configured Transcriber, merge chunks, write Transcript),
analyzeAsset (sentences, silences, fillers, stutters). Artifacts are written as files in an output folder and named by asset fingerprint and parameters hash. No database yet.
CLI commands: ave probe <file>; ave prepare <file> --out <dir>; ave transcribe <file> --out <dir> --engine whisper|openai --language auto; ave analyze <file> --out <dir>.
The CLI imports only core and schema. Show progress lines. Re-running with unchanged inputs reuses existing artifacts.
TESTS FIRST: an integration test using the mock transcriber on speech_like_60s producing every artifact; a second run does no work.
DONE WHEN: tests and pnpm verify pass; run the CLI on a real 10-minute corpus clip and report timings per stage.
```

### M1 exit

**\[Antigravity\]** exit prompt with Mx = M1. Then **\[You\]:** run the CLI on all three corpus clips. Open each transcript and read 20 lines against the audio. Check that detected silences match real pauses and that fillers are what you hear. Write what you find in `docs/PROGRESS.md`. If word times look systematically late or early, tell Antigravity before M2, because cut refinement depends on them.

## 5. Milestone M2: edit engine

**Goal:** a project store with crash-safe commits, a command engine with undo, a compiler that turns intents into timeline commands, captions, and a patch service. Still CLI only.

**Exit gate:** the Clean up recipe works from the CLI with undo and redo, and reopening a project gives identical content.

This is the most logic-heavy milestone, so the pattern changes: **Antigravity writes contracts and tests first, OpenCode makes them pass.**

| Task | Tool | Why this tool |
| --- | --- | --- |
| Kickoff (SECTIONS: 8, 9, 13) | \[Antigravity\] | Plan |
| T-201 Project store | \[OpenCode\], then \[Antigravity\] crash-safety review | Data-loss risk |
| T-202pre Command contract and failing tests | \[Antigravity\] | Design work |
| T-202a validateProject | \[OpenCode\] | Mechanical from the invariant list |
| T-202b Commands: insert, delete, split | \[OpenCode\] | Tests already exist |
| T-202c Commands: trim, move, props | \[OpenCode\] | Same |
| T-202d Commands: captions, format, overrides | \[OpenCode\] | Same |
| T-203 History | \[OpenCode\] | Rules are explicit |
| T-204 Transcript layer | \[OpenCode\] | Snapshot-tested |
| T-205pre Compiler test suite | \[Antigravity\] | The hardest logic; tests define it |
| T-205a Resolve, refine, snap | \[OpenCode\] | Make tests pass |
| T-205b Silence, filler, merge | \[OpenCode\] | Make tests pass |
| T-205c Pack, stats, warnings | \[OpenCode\] | Make tests pass |
| T-206 Captions | \[OpenCode\] | Pure functions with snapshots |
| T-207 Patch service | \[OpenCode\], then \[Antigravity\] security review | Approval flow |
| T-208 CLI project flow | \[OpenCode\] | Thin |
| Exit | \[Antigravity\], then \[You\] | Evidence, then read the timeline output |

### T-201: project store \[OpenCode\]

```
TASK: T-201 — core.store
READ: PRD 13.1, 13.2, 13.3, 8.8, decisions D-05 and D-25
CHANGE ONLY: packages/core/src/store/**, packages/core/migrations/**, root package.json (scripts)
BUILD:
- migrations/001_init.sql containing the schema from PRD 13.2 exactly. A migration runner using meta.schema_version, each migration in one transaction.
- openProject(folder): create folders from PRD 8.8, open project.db with WAL and foreign keys on, run migrations, set meta.clean_shutdown to 0; closeProject sets it to 1.
- readDoc() and commitDoc(newDoc, historyEntry): ONE transaction that updates project_doc (revision + 1) and inserts the history row. Reject a commit whose revision does not equal current + 1.
- integrityCheck(): runs PRAGMA integrity_check and returns the result.
- backupNow(): use better-sqlite3's online backup into backups/, keep the newest 10; a scheduler helper that backs up every 5 minutes or 50 commits, with an injectable clock.
- Native module ABI: tests run under Node and the app runs under Electron, and one build of better-sqlite3 cannot serve both. Add scripts native:node and native:electron
  that rebuild for each, make `pnpm test` run native:node first, and document the workflow in docs/notes/native-modules.md.
TESTS FIRST: migration idempotence; commit atomicity (a thrown error in the middle leaves the old revision); a KILL TEST: a child Node process commits in a loop,
the parent SIGKILLs it at a random moment, then opens the DB and asserts integrity_check is ok and project_doc.revision equals the highest history.revision_after. Repeat 100 times locally (20 in CI via an env variable).
DONE WHEN: tests and pnpm verify pass.
```

Then **\[Antigravity\]** review prompt (1.5) with SECTIONS = `13.1, 13.3, NFR-001` and this extra line: “Try to find any sequence of events that loses a committed command or leaves revision and history out of step.”

### T-202pre: command contract \[Antigravity\]

```
Design the timeline command contract for AVE. Read PRD 8.2 to 8.8, Appendix A and AGENTS.md. Do not implement any command. Produce and commit:
1. packages/schema/src/timeline-ops.ts: a zod discriminated union TimelineOp for every command in PRD 8.7, with argument schemas. Add only; do not change existing exports.
2. docs/notes/commands-contract.md: for each command give preconditions; the exact effect on timelineStartFrame, durationFrames, sourceInUs and link groups; ripple behaviour across ALL tracks;
   which invariants (I-01 to I-12) it could violate and how it must prevent that; and three edge cases each
   (examples: trim past the end of the asset; split exactly on a clip boundary; ripple-delete the first clip; trimming the start must keep sourceInUs on the asset frame grid using snapUs).
3. packages/core/test/helpers/doc.ts: a builder for small valid test documents (one asset at 30000/1001, a sequence, V1 and A1 tracks).
4. packages/core/test/commands/*.contract.test.ts: FAILING tests encoding every edge case. No it.todo and no skipped tests.
5. packages/core/test/properties.test.ts: fast-check property tests: random valid command sequences keep all invariants after every step, and applying the stored inverse patches in reverse order restores a document deep-equal to the original.
```

### T-202a to d: validateProject and commands \[OpenCode\]

Run four sessions with the same pattern. Replace the bracketed parts.

```
TASK: T-202a — validateProject
READ: PRD 8.4 (invariants I-01 to I-12), docs/notes/commands-contract.md
CHANGE ONLY: packages/core/src/validate/**
BUILD: validateProject(doc) returns an array of violations { invariant, path, message } and is pure. Implement I-01 to I-12 exactly as listed in PRD 8.4 (I-10 produces a warning severity, the rest errors).
TESTS FIRST: one failing document per invariant, plus a valid document that returns no errors.
DONE WHEN: tests and pnpm verify pass.
```

```
TASK: T-202{b|c|d} — commands: {insert_clip_pair, delete_clips, split_clip | trim_clip, move_clip, set_clip_props | replace_captions, set_caption_text, set_caption_timing, set_sequence_format, set_transcript_override}
READ: PRD 8.7, docs/notes/commands-contract.md, packages/schema/src/timeline-ops.ts
CHANGE ONLY: packages/core/src/commands/**
BUILD: each command is a pure function (doc, args) returning { doc, patches, inversePatches }, implemented with immer produceWithPatches. Validate args with the zod schema from timeline-ops.ts.
After applying, run validateProject and throw AveError E_INVARIANT with the violation list if any error remains. Keep link pairs together as the contract says.
TESTS: the contract tests and property tests for THESE commands already exist and currently fail. Make them pass. Do not edit those tests. If a test seems wrong, write the question in docs/QUESTIONS.md and stop.
DONE WHEN: the named contract tests and the property tests pass; pnpm verify passes.
```

### T-202e: asset commands (a gap in the PRD) \[Antigravity\] then \[OpenCode\]

PRD 8.7 lists clip, caption and transcript commands but no command to add an imported file to the project, and both T-208 (CLI import) and T-404 (import UI) need one. Do this right after T-202d and before T-203, and add the new commands to PRD 8.7 afterwards.

**\[Antigravity\]:**

```
Extend the command contract with asset commands. Read PRD 8.3 (MediaAsset), 8.4, 8.7 and docs/notes/commands-contract.md.
Add to packages/schema/src/timeline-ops.ts: add_asset (full MediaAsset), update_asset (partial: status, proxyUri, warnings, sha256, workingUri), remove_asset (allowed only when no clip references the asset; otherwise E_INVARIANT).
Append their preconditions, effects and edge cases to docs/notes/commands-contract.md (duplicate fingerprint: reject with a clear message; status transitions; removing an asset that has artifacts).
Write failing contract tests and extend the property tests. Do not implement.
```

**\[OpenCode\]:** use the T-202b prompt pattern with the three new commands, and make the named contract tests pass.

### T-203: history \[OpenCode\]

```
TASK: T-203 — history, undo, redo
READ: PRD 8.7 (undo paragraph), 13.3, invariant I-11
CHANGE ONLY: packages/core/src/history/**
BUILD: execute(command) runs the commit protocol from PRD 13.3 (apply command, validate, one transaction updating project_doc and history, clear undone rows if this is a new command).
undo() applies the inverse patches of the newest non-undone entry and marks it undone; redo() reverses that. Every one of the three increases the revision by exactly 1.
executeBatch(commands, label, source) applies several commands as ONE history entry (used for AI patches).
TESTS FIRST: revision increments by exactly 1 on execute, undo, redo; a new command after an undo deletes redo entries; undo of a batch undoes all of it;
undo all then redo all gives a document deep-equal to the original; history survives closing and reopening the project.
DONE WHEN: tests and pnpm verify pass.
```

### T-204: transcript layer \[OpenCode\]

```
TASK: T-204 — transcript layer and sentence table
READ: PRD 8.3 (Transcript), 9.4, 8.7 (set_transcript_override)
CHANGE ONLY: packages/ai/src/context/**
BUILD: applyOverrides(transcript, overrides) returns display text per word without changing timing; buildSegmentTable(transcript, overrides, analysis) returns the text table
in the exact format of PRD 9.4 (ID, TIME as mm:ss, TEXT, FLAGS such as fillers=1 and pause_before=1.4s) plus estimateTokens (characters divided by 4, rounded up).
A second function chunkTable(table, maxSentences) splits long tables into windows with a 5 sentence overlap for the map-reduce plan in PRD 9.4.
TESTS FIRST: a golden snapshot for a fixture transcript; overrides change text but not times; chunking covers every sentence at least once and overlaps by 5.
DONE WHEN: tests and pnpm verify pass.
```

### T-205pre: compiler test suite \[Antigravity\]

```
Write the failing test suite for the AVE intent compiler. Read PRD 9.5, 9.6, 10.2, Appendix D.3 and Appendix A. Do not implement the compiler.
Create packages/ai/test/compile/*.test.ts and a helper that builds three things from compact descriptions: a Transcript with words at given times,
an energy map with given silent ranges, and a Project with one asset at 30000/1001. Each case below is its own named test:
1. A range s004 to s006 resolves to first-word start through last-word end.
2. Refinement moves a cut to the lowest-energy point within 150 ms and never into a word (two words 90 ms apart: the cut stays in the gap).
3. Padding is 80 ms before the first word and 120 ms after the last, but is clipped by a neighbouring word.
4. After snapping, every sourceInUs is on the asset frame grid and every duration is an integer number of frames.
5. An internal pause of 1.2 s is shortened to 250 ms with the natural preset; a 400 ms pause is untouched.
6. A filler bounded by pauses is removed; the same word inside a fast phrase is kept; umbrella is not matched.
7. Ranges 150 ms apart are merged; ranges 250 ms apart stay separate.
8. select_segments with the hook first and original order different yields clips in the requested order with no gaps.
9. V1 and A1 are gapless and every linked pair has identical timing.
10. remove_segments on an existing cut ripples and keeps the other clips intact.
11. restore_segments puts material back at its original position in the cut.
12. A 60 s target with a 71 s result produces a warning containing both numbers and no truncation.
13. An unknown sentence ID produces E_PLAN_INVALID, not an exception.
14. Overlapping ranges are merged and a warning is added.
15. The same input twice yields deep-equal output.
Each test states its expected clips in frames. The tests must currently fail.
```

### T-205a, b, c: compiler \[OpenCode\]

```
TASK: T-205{a|b|c} — compiler stage {a: resolve, refine, snap | b: silence, filler, merge | c: pack, stats, warnings}
READ: PRD 9.6 steps {1-3 | 4-6 | 7-9}, 10.2, Appendix D.3
CHANGE ONLY: packages/ai/src/compile/**
BUILD: implement the stages named above so that the failing tests {1-4 | 5-7 and 14 | 8-13 and 15} in packages/ai/test/compile pass. Use only time helpers from packages/schema/src/time.ts.
Do not edit the tests. If a test conflicts with the PRD, write the question in docs/QUESTIONS.md and stop.
DONE WHEN: the named tests pass and the earlier stages still pass; pnpm verify passes.
```

### T-206: captions \[OpenCode\]

```
TASK: T-206 — captions
READ: PRD 8.5, 10.4, Appendix B.6, Appendix D.1 and D.2
CHANGE ONLY: packages/core/src/captions/**, packages/media/src/ass.ts
BUILD:
- buildCaptions(transcript, overrides, clips, style, rules): map each word from source time to timeline frames through the clips (words in removed ranges disappear),
  group into segments by the caption rules in Appendix D.1 for landscape or vertical.
- generateAss(captions, styles, sequence): pure function returning the ASS text. PlayRes equals the sequence size, font size is a percentage of height, colours are &HAABBGGRR,
  centisecond times. Neutralise the characters { and } in caption text with look-alike characters and convert line breaks to the ASS line-break code, so caption text can never inject override tags.
  PrimaryColour is the colour of words already spoken and SecondaryColour the colour of words not yet spoken (see PRD 10.4).
- generateSrt(captions, fps).
- The clean and bold_shorts presets from Appendix D.2 as CaptionStyle objects.
TESTS FIRST: snapshots for English and Devanagari text; a removed word does not appear; segments last 0.8 to 5 s; at most 2 lines and the character limits; text containing braces cannot produce override tags;
an integration test that renders one frame with the bundled ffmpeg and the generated ASS (skipped if the binary is missing).
DONE WHEN: tests and pnpm verify pass.
```

### T-207: patch service \[OpenCode\], then \[Antigravity\] review

```
TASK: T-207 — patch service and approval tokens
READ: PRD 9.7, 12.5, 8.7, decisions D-26 and D-07
CHANGE ONLY: packages/core/src/patch/**
BUILD:
- createPatch(project, ops, baseRevision, meta): builds a Patch (schema from Appendix A) with stats and warnings and a preview document (the project with ops applied in memory). Nothing is committed.
- ApprovalIssuer: a class that mints single-use tokens bound to one patch ID and base revision, valid 10 minutes (injectable clock). Only code that constructs an ApprovalIssuer can mint; nothing else exports a mint function.
- applyPatch(patchId, token): verifies token, patch ID, expiry and that the current revision equals baseRevision; then applies all ops through executeBatch as ONE history entry.
TESTS FIRST: apply without a token fails; reused token fails; expired token fails; a token for another patch fails; a stale base revision gives E_PATCH_STALE and changes nothing; a valid apply creates exactly one history entry and one undo step.
DONE WHEN: tests and pnpm verify pass.
```

Then **\[Antigravity\]** review prompt (1.5) with SECTIONS = `9.7, 12.5` and the extra line: “Try to apply a patch without a UI-originated approval, or twice.”

### T-208: CLI project flow \[OpenCode\]

```
TASK: T-208 — CLI project commands
READ: PRD 4.2, 9.6, 12.1; apps/cli; packages/core
CHANGE ONLY: apps/cli/**, packages/core/src/recipes/**
BUILD: the Clean up talking head recipe in core (no LLM): remove_silences with the natural preset, remove_fillers standard, set_captions clean burn, set_loudness youtube, compiled through the existing compiler.
CLI: ave project new <folder>; ave project import <folder> <file>; ave plan <folder> --recipe cleanup; ave show <folder> (clip list, duration before and after, cuts, warnings);
ave apply <folder> <patchId> --yes (the CLI acts as the UI and mints the token); ave undo <folder>; ave redo <folder>. A --json flag on each.
TESTS FIRST: scripted flow on speech_like_60s with the mock transcriber: new, import, plan, show, apply, undo, redo; after reopening the project, a canonical content hash equals the hash before closing.
DONE WHEN: tests and pnpm verify pass; run it on a real corpus clip and paste the show output in your report.
```

### M2 exit

**\[Antigravity\]** exit prompt with Mx = M2. Then **\[You\]:** run the recipe on a real clip and read `ave show`. Check that the duration dropped plausibly, that cuts are at sentence or pause boundaries, and that undo returns the exact original. You cannot watch the result until M3, so write down anything that looks wrong and test it again after rendering.

## 6. Milestone M3: render and handoff

**Goal:** from a project made in M2, render an exact MP4 (cuts, captions, loudness) and export an xmeml package that Premiere opens. Still CLI only.

**Exit gate:** a fixture and a real clip render with exact frame and sample counts; the XML opens correctly in Premiere (spike S3).

This milestone decides whether the product works. Do not start the UI until it passes.

| Task | Tool | Why this tool |
| --- | --- | --- |
| Kickoff (SECTIONS: 10.3, 10.4, 10.7, 11, Appendix B) | \[Antigravity\] | Plan |
| T-301 Segment render and cache | \[OpenCode\] | Recipe is tested and given |
| T-302a Concat, final encode, validation, sync test | \[OpenCode\], then \[Antigravity\] review | Correctness-critical |
| T-302b Caption burn-in and SRT | \[OpenCode\] | Windows path gotcha is specified |
| T-302c Loudness and encoder selection | \[OpenCode\] | Must read the pinned build’s encoder help |
| T-303 Job runner, cancel, resume | \[OpenCode\] | State machine is specified in 12.2 |
| T-304pre Golden XML from Premiere | \[You\] | Only you have Premiere |
| T-304a xmeml exporter | \[OpenCode\] | Diff against golden files |
| T-304b Manifest, report, collect media | \[OpenCode\] | Mechanical |
| T-305 CLI render and export | \[OpenCode\] | Thin |
| T-306 Open in Premiere and Resolve | \[You\] | Spike S3 |
| Exit | \[Antigravity\], then \[You\] | Evidence, then watch the video |

### T-301: segment render and cache \[OpenCode\]

```
TASK: T-301 — media.render.segment
READ: PRD 10.3, 8.2, Appendix B.1, decisions D-13, 10.6 for transforms; packages/schema/src/time.ts
CHANGE ONLY: packages/media/src/render/**, packages/core/src/store (segment_cache accessors only)
BUILD:
- SegmentDescriptor (zod): asset fingerprint, sourceInUs, durationFrames, sequence fps, output width and height, transform {fit, scale, offsetX, offsetY},
  audio {gainDb, fadeInMs, fadeOutMs, muted}, sampleRate, renderProfileVersion (a constant). cacheKey(descriptor) = SHA-256 of the canonical JSON (sorted keys).
- buildSegmentArgs(descriptor, paths): typed builder producing the Appendix B.1 command. Frame and sample limits go INSIDE the filter graph (trim=end_frame, atrim=end_sample, apad=whole_len). Never -frames:v.
  N = durationFrames, M = framesToSamples(N, fps, sampleRate). Gain via the volume filter; muted gives silence of length M.
  Video transform: cover-scale to the output size, apply scale, then crop with x and y offsets as fractions of the output size, clamped inside the frame.
  Use argument arrays only.
- renderSegments(descriptors, {concurrency, signal, onProgress}): skip cache hits (and bump last_used_at); render misses to cache/segments with a .tmp name and atomic rename; concurrency default = min(cpuCores / 2, 4).
TESTS FIRST:
- Reproduce the tested recipe: 30 reordered, snapped segments from speech_like_60s; each segment has exactly N video frames and exactly M decoded audio samples; the concatenation of their PCM has exactly the sum of M.
- The cache key changes when fadeOutMs, offsetX, sourceInUs or renderProfileVersion change and is identical for identical descriptors.
- A second run is 100 percent cache hits and starts no process.
- offsetX = 1 on a test pattern shows the right-hand edge of the source (check a pixel).
DONE WHEN: tests and pnpm verify pass.
```

### T-302a: concat, final encode, validation \[OpenCode\]

```
TASK: T-302a — media.render.final (concat, encode, validate)
READ: PRD 10.3 (steps 3 to 5), FR-015, Appendix B.2, 10.8
CHANGE ONLY: packages/media/src/render/final.ts, packages/media/test/**
BUILD:
- writeConcatList(segmentPaths): one line per file in the form file 'ABSOLUTE PATH' with single quotes inside paths escaped as the concat demuxer requires. Use -safe 0.
- buildFinalArgs(options): the Appendix B.2 command without captions or loudness for now: libx264 preset medium with crf from the profile, yuv420p, AAC 192k at 48 kHz, +faststart, output to a .tmp.mp4.
- renderFinal(project, preset, outPath, {signal, onProgress}): resolve descriptors from the project's V1 and A1 clips, render segments, concat and encode, validate, then atomically rename.
  Refuse to overwrite an existing file unless allowOverwrite is true.
- validateOutput(path, expected): ffprobe checks video and audio streams exist, size and fps match, counted video frames equal the timeline duration in frames, duration within one frame. Failure throws E_RENDER_FAILED and keeps logs.
TESTS FIRST:
- 30-cut timeline: output frame count equals the timeline duration.
- SYNC TEST on sync_60s.mp4 with 200 random cuts: decode the output at low resolution to find the frames where the picture flashes white, and find the beeps in the audio;
  pair each flash with the nearest beep and assert every offset is at most one frame. Repeat at 60 fps.
- A corrupted segment file makes validation fail and the job report E_RENDER_FAILED.
DONE WHEN: tests and pnpm verify pass.
```

Then **\[Antigravity\]** review (1.5) with SECTIONS = `10.3, 10.8, 8.2`. Add: “Look for any way frame or sample counts could drift, and any place filters or sizes could differ between segments (the concat demuxer needs identical parameters).”

### T-302b: caption burn-in \[OpenCode\]

```
TASK: T-302b — caption burn-in and sidecar
READ: PRD 10.4 (burn-in and SRT bullets), Appendix B.2 and B.6, packages/core/src/captions
CHANGE ONLY: packages/media/src/render/**, packages/media/test/**
BUILD: when captions mode includes burn, renderFinal creates a temp folder, writes captions.ass and copies the bundled fonts into a fonts subfolder, runs the final ffmpeg with that folder as its working directory
and the filter subtitles=captions.ass:fontsdir=fonts (RELATIVE names only: absolute Windows paths break the filter syntax). When mode includes sidecar, write the SRT next to the output with the same base name.
No captions means the subtitles filter is not added.
TESTS FIRST: the project folder path contains spaces and a non-ASCII character; a render with captions differs from one without in the caption area (compare frame regions) and is identical elsewhere;
Devanagari text renders (frame contains pixels in the caption region); SRT file matches the generated segments.
DONE WHEN: tests and pnpm verify pass.
```

### T-302c: loudness and encoder selection \[OpenCode\]

**\[You\]** first: run `ffmpeg -hide_banner -encoders` and, for each hardware encoder your machine has, `ffmpeg -h encoder=h264_nvenc` (or `h264_qsv`, `h264_amf`). Save the outputs to `docs/notes/encoders.txt`.

```
TASK: T-302c — loudness and encoder selection
READ: PRD 10.3 (hardware encoder bullet), 10.7, FR-016, Appendix B.3, Appendix D.4; docs/notes/encoders.txt
CHANGE ONLY: packages/media/src/render/**
BUILD:
- Two-pass loudness: pass 1 runs the Appendix B.3 measure command on the concat list and parses the JSON block printed on stderr; pass 2 applies loudnorm with the measured values and linear=true.
  Presets: youtube (I -14, TP -1.5, LRA 11) and podcast (I -16, TP -1.5, LRA 11), off skips both. Return { measured, target } for the edit report.
- detectEncoders(): parse ffmpeg -encoders, then test-encode one second of a generated pattern with each hardware candidate in order nvenc, qsv, amf; cache the result.
  Map each working encoder to quality arguments based on docs/notes/encoders.txt (DO NOT GUESS option names). Fall back to libx264 and log it.
TESTS FIRST: parse the measure JSON from a saved real sample; preset off adds no filter; encoder detection with a mocked ffmpeg that fails the test-encode falls back to libx264;
a real run on speech_like_60s measures a loudness within 1 LU of target after the second pass.
DONE WHEN: tests and pnpm verify pass.
```

### T-303: job runner, cancel, resume \[OpenCode\]

```
TASK: T-303 — job runner, cancellation, resume
READ: PRD 12.2, 12.3, 12.6, 10.3 (cancellation), 13.2 (jobs table)
CHANGE ONLY: packages/core/src/jobs/**
BUILD: a JobRunner with a priority queue, persisted rows in the jobs table, the exact state machine in PRD 12.2 (QUEUED, VALIDATING, RUNNING, FINALIZING, SUCCEEDED, FAILED, CANCELLING, CANCELLED),
events in the PRD 12.3 envelope with a monotonic seq per job, and retry creating a NEW job row with parent_job_id and attempt plus one. At startup, mark any job left RUNNING or FINALIZING as FAILED with E_INTERRUPTED.
Wire render as a job type. Cancelling kills the process tree, deletes temp files and keeps finished cached segments.
TESTS FIRST: only legal transitions are allowed (table-driven); cancel at 50 percent then retry finishes using cached segments and starts processes only for the remainder;
an interrupted job is FAILED after restart; seq values are strictly increasing.
DONE WHEN: tests and pnpm verify pass.
```

### T-304pre: golden XML from Premiere \[You\]

This is the one step the agents cannot do. Plan about an hour.

1. In Premiere, import two short test clips (use the 29.97 fps clip from your fixtures and one real clip).
2. **Case A:** a 1920×1080, 29.97 fps sequence with three clips from different source in and out points, with linked audio. Name the clips clearly.
3. **Case B:** a 1080×1920 vertical sequence with the 16:9 clip scaled to fill and shifted sideways using Motion (note the scale and position values), and one clip with audio gain changed by −6 dB.
4. **Case C:** a sequence with a disabled clip and a gap between two clips.
5. For each: File > Export > Final Cut Pro XML. Save as `fixtures/xml/golden-A.xml`, `golden-B.xml`, `golden-C.xml`.
6. Add `fixtures/xml/README.md` listing, for each case, the Premiere version, sequence settings, each clip’s name and its source in and out timecodes, and the Motion and gain values. Add a screenshot of each timeline.

### T-304a: xmeml exporter \[OpenCode\]

```
TASK: T-304a — xmeml exporter
READ: PRD 11.1 to 11.4, 8.2; fixtures/xml/golden-*.xml and fixtures/xml/README.md; packages/schema/src/time.ts
CHANGE ONLY: packages/interchange/**
BUILD: exportXmeml(project, {mediaMode}) returning the XML string. The ONLY source of truth for element names, order and attributes is the golden files; do not invent elements that do not appear in them.
If something you need is not in a golden file, write the question in docs/QUESTIONS.md and stop.
- Sequence rate: timebase and ntsc flag mapping (29.97 is 30 with ntsc TRUE, 23.976 is 24 with TRUE, 59.94 is 60 with TRUE).
- Clip start and end are sequence frames; in and out are frames of the FILE's own rate, converted from sourceInUs with usToFrames at the asset's fps.
- Linked audio items with link elements; pathurl as file://localhost/ plus percent-encoded path; enabled flag; motion and gain only if present in the goldens, otherwise report them as omitted.
TESTS FIRST: parse the output back with fast-xml-parser and assert it reproduces the canonical clips (assets, start, end, in, out) for the three golden cases rebuilt as canonical projects;
structural comparison against each golden file ignoring ids, uuids and paths; paths with spaces and non-ASCII characters are encoded correctly.
DONE WHEN: tests and pnpm verify pass.
```

### T-304b: package, manifest, report \[OpenCode\]

```
TASK: T-304b — Premiere package, manifest, compatibility report
READ: PRD 11.3, 11.4, 13.1
CHANGE ONLY: packages/interchange/**
BUILD: exportPackage(project, outDir, {collectMedia}) writing the folder layout in PRD 11.3: MyProject.xml, MyProject.srt, manifest.json, compatibility_report.json and .md, README_import.txt, and media/ when collectMedia is true
(copy with progress and verify copied size). The report lists every feature in the project as exact, approximate or omitted, with counts and clip IDs (PRD 11.2 table). It must never claim full fidelity.
TESTS FIRST: a project with audio fades and captions lists both as omitted or sidecar; collected media paths in the XML are relative to the package; manifest hashes match the files.
DONE WHEN: tests and pnpm verify pass.
```

### T-305: CLI render and export \[OpenCode\]

```
TASK: T-305 — CLI render and export-premiere
READ: PRD 5.1 (F-12, F-14, F-15), Appendix D.4; apps/cli
CHANGE ONLY: apps/cli/**, packages/core/src/presets/**
BUILD: presets from Appendix D.4 as typed objects in core. CLI: ave render <folder> --preset youtube|vertical|square|draft --out <file> [--overwrite]; ave export-premiere <folder> --out <dir> [--collect].
Progress lines, nonzero exit code on failure with the error code.
TESTS FIRST: scripted run on speech_like_60s: new, import, plan cleanup, apply, render vertical, export-premiere; assert output properties with ffprobe and that every package file exists.
DONE WHEN: tests and pnpm verify pass.
```

### T-306: open the package in Premiere and Resolve \[You\]

Check, and write the result as spike S3 in `docs/spikes.md`:

- The sequence opens with the right size and frame rate; clip order, durations and source in and out match `ave show`.
- Audio is linked to video; moving a clip moves both.
- Media links without a prompt in collected mode; in reference mode, relinking works when you point to the folder.
- Import the SRT as captions in Premiere and check the timing.
- Repeat in DaVinci Resolve.
- Test a project path with spaces and a non-ASCII character.

If anything is off, send it to **\[Antigravity\]**:

```
Our exported XML opens wrongly in Premiere {VERSION}. Observed: {WHAT YOU SAW}. Compare our output {PATH} with the golden file {PATH} for the matching case.
List every structural or numeric difference that could explain the problem, rank by likelihood, and give a minimal fix and a test for the exporter.
```

### M3 exit

**\[Antigravity\]** exit prompt with Mx = M3. Then **\[You\]:** render the Clean up recipe on a real 10-minute clip and **watch it fully**. Check sync at five spots by watching lips, check caption text and timing against the audio, listen for clicks at cuts, and look at the loudness numbers in the report. If a click is audible, tell Antigravity the timestamps; the fix is in the refinement and fade rules (PRD 10.2).

## 7. Milestone M4: desktop shell

**Goal:** the engine you built is usable through a secure desktop app: create a project, import media, see preparation progress, close and reopen.

**Exit gate:** create, import, prepare and reopen through the UI.

**Design brief (paste into every UI prompt in M4 to M7):**

```
UI DESIGN BRIEF: desktop creative tool. Dark theme by default, neutral grey surfaces, one blue accent, high contrast text (AA).
8 px spacing grid. Font: Inter. Compact density suited to editing software. Components from shadcn/ui and Tailwind only; icons from lucide-react.
Every screen needs its empty, loading, error and populated states (PRD 4.6). Every error shows a plain-language cause and a next action, never a stack trace.
All controls keyboard reachable with visible focus. The renderer never mutates project data itself: it calls IPC and renders the snapshot it receives.
```

| Task | Tool | Why this tool |
| --- | --- | --- |
| Kickoff (SECTIONS: 7.6, 12.1, 14.1, 4.5, 4.6) | \[Antigravity\] | Plan |
| T-401pre IPC registry contract | \[Antigravity\] | Security-critical design |
| T-401 IPC implementation | \[OpenCode\] | Follows the contract |
| T-402 Grants, dialogs, ave-media protocol | \[OpenCode\], then \[Antigravity\] security review | Path handling |
| T-403 Project browser, settings, keys | \[OpenCode\] | UI plus safeStorage |
| T-404 Import UI, media bin, jobs panel, relink | \[OpenCode\] | UI over existing jobs |
| T-405 First-run check, model manager | \[OpenCode\] | Downloads with hashes |
| Exit | \[Antigravity\], then \[You\] | Evidence, then use the app |

### T-401pre: IPC contract \[Antigravity\]

```
Design the IPC contract for AVE. Read PRD 12.1, 12.4, 14.1, decisions D-18 and D-19, and AGENTS.md. Do not implement handlers.
Produce and commit:
1. packages/schema/src/ipc.ts: a registry mapping every channel in PRD 12.1 to { request: zodSchema, response: zodSchema }, the response envelope { ok, data } or { ok:false, error {code, message, hint, retryable} }, and the event types in PRD 12.3. Add only.
   Include channels not in the table that the app needs: add_asset flow through asset:import, and project:list-recent.
   No request may contain an absolute path; use grant IDs instead.
2. docs/notes/ipc-contract.md: for each channel its sender checks, side effects, which error codes it can return, and abuse cases (oversized payload, wrong types, repeated calls).
3. apps/desktop/tests/ipc.contract.test.ts: failing tests that: every registered channel rejects an invalid payload; no schema contains a field named path, filePath or absolutePath; an unregistered channel is refused.
```

### T-401: IPC implementation \[OpenCode\]

```
TASK: T-401 — IPC implementation
READ: PRD 12.1, 14.1; packages/schema/src/ipc.ts; docs/notes/ipc-contract.md
CHANGE ONLY: apps/desktop/src/main/ipc/**, apps/desktop/src/preload/**, apps/desktop/src/renderer/ipc/**
BUILD: registerIpc(core) binds every channel in the registry: validate the request with zod, verify event.senderFrame belongs to the app's own window, call core, validate the response, return the envelope.
Preload exposes window.api.invoke(channel, payload) and window.api.onEvent(handler) only, typed from the registry. Events from core jobs and revisions are forwarded to the window.
The renderer IPC client returns typed results and turns error envelopes into a single AppError type.
TESTS: the contract tests from T-401pre must pass; add tests that a handler throwing an unexpected error returns E_INTERNAL without leaking a stack trace; events arrive in order.
DONE WHEN: tests and pnpm verify pass.
```

### T-402: grants, dialogs, media protocol \[OpenCode\], then \[Antigravity\] review

```
TASK: T-402 — grants, dialogs, ave-media protocol
READ: PRD 7.6, 12.1, 14.1 (Paths and CSP rows), decision D-19
CHANGE ONLY: apps/desktop/src/main/grants/**, apps/desktop/src/main/protocol/**, apps/desktop/src/main/index.ts
BUILD:
- GrantStore in main: dialogs (open files, open folder, choose export location) return opaque grant IDs; core resolves a grant to a path; grants expire when the window closes or after use where appropriate.
- Register the ave-media scheme as privileged BEFORE app ready (standard, secure, stream, supportFetchAPI) and handle it with protocol.handle: URLs ave-media://asset/<assetId>/proxy, /original, ave-media://fonts/<name>.
  Resolve the asset ID through core, never accept a path from the URL, answer HTTP Range with correct 206 and Content-Range, set Content-Type from the extension, refuse anything outside the allow-list.
- CSP updated for media-src and img-src as in PRD 14.1.
TESTS FIRST: Range requests return the right bytes; seeking in a proxy works in a Playwright test (video.currentTime set, seeked fires); URLs with .. or encoded separators return 404;
an unknown asset ID returns 404; fonts outside the fonts folder are refused.
DONE WHEN: tests and pnpm verify pass.
```

Then **\[Antigravity\]** review (1.5) with SECTIONS = `14.1, 7.6` and: “Try path traversal, symlink, UNC path and encoded-separator attacks against the ave-media handler and the grant store.”

### T-403: project browser, settings, keys \[OpenCode\]

```
TASK: T-403 — project browser, new project, settings
READ: PRD 4.5, 4.6 (Project browser, New project, Settings rows), FR-001, FR-019, FR-020; docs/notes/ipc-contract.md
CHANGE ONLY: apps/desktop/src/renderer/**, apps/desktop/src/main/settings/**
UI DESIGN BRIEF: (paste the brief above)
BUILD: app shell with routes for project browser and workspace; project browser with recent list, New, Open, recovery banner for an abnormal shutdown, corrupted project state;
new project dialog (name, location grant, storage mode reference or collected); settings screen with provider list (base URL, model, key field, Test connection) and speech model choice.
Keys are saved through Electron safeStorage in main and are never returned to the renderer; the renderer only learns whether a key is set.
TESTS FIRST (Playwright): create a project, close, reopen from the recent list; a key saved in settings never appears in any IPC response, in the renderer DOM after saving, or in the log files.
DONE WHEN: tests and pnpm verify pass; screenshots of every state listed in PRD 4.6 for these screens are attached to your report.
```

### T-404: import, media bin, jobs panel, relink \[OpenCode\]

```
TASK: T-404 — import UI, media bin, jobs panel, relink
READ: PRD 4.1, 4.5, 4.6, FR-002 to FR-004; packages/core/src/pipeline; docs/notes/ipc-contract.md
CHANGE ONLY: apps/desktop/src/renderer/**, packages/core/src/import/**
UI DESIGN BRIEF: (paste the brief above)
BUILD:
- Core: importAssets(grantIds) creating assets through the add_asset command (add it if the command contract does not have it, with tests), then queuing prepare and analysis jobs.
- Media bin: assets with thumbnail, duration, resolution, status chips (importing, preparing, ready, ready with warnings, missing, error) and warnings; drag and drop of files and folders.
- Jobs panel: running and finished jobs, progress, stage, cancel, retry, logs link; updates from job events.
- Relink dialog for missing media: choose file or folder; accept only if fingerprint, size and duration match, otherwise explain and offer an explicit override.
TESTS FIRST (Playwright): import three fixtures, cancel one job and see it CANCELLED, retry it; move a file and relink it; drop a text file renamed .mp4 and see a clear E_MEDIA_UNSUPPORTED message.
DONE WHEN: tests and pnpm verify pass.
```

### T-405: first-run check and model manager \[OpenCode\]

```
TASK: T-405 — first-run check and model manager
READ: PRD 7.7, FR-022, 4.6 (First-run row), 12.4
CHANGE ONLY: apps/desktop/src/renderer/firstrun/**, packages/core/src/system/**
UI DESIGN BRIEF: (paste the brief above)
BUILD: system:check verifies binaries and their hashes (reuse the tools:check logic), detects hardware encoders, reports free disk space, and lists speech models with sizes.
Model download: resumable, progress, SHA-256 verified against a lock file I provide, stored in the user data folder. A failed hash deletes the file and shows E_BINARY_MISSING with a retry.
Checklist UI with states checking, downloading, failed (retry), done.
TESTS FIRST: a corrupt model file is rejected; a download interrupted halfway resumes (use a local test server); low disk space shows a warning.
DONE WHEN: tests and pnpm verify pass.
```

### M4 exit

**\[Antigravity\]** exit prompt with Mx = M4. Then **\[You\]:** install the packaged build, create a project, import three files including a phone clip, cancel and retry a job, kill the app during preparation and reopen. The project must open and the interrupted job must show as interrupted with a retry.

## 8. Milestone M5: editor UI

**Goal:** a full manual editing experience: virtual-playback preview with captions, a timeline, transcript-based editing, an inspector and undo.

**Exit gate:** a complete manual edit with captions can be made through the UI, and spike S4 passes.

| Task | Tool | Why this tool |
| --- | --- | --- |
| Kickoff (SECTIONS: 10.5, 4.4, 4.5, 8.7, NFR-002) | \[Antigravity\] | Plan |
| T-501a Virtual player core | \[Antigravity\] designs and implements | Hardest UI piece; timing-sensitive |
| T-501b Caption overlay with JASSUB | \[OpenCode\] | Integration; read installed types |
| T-501c Frame step, proxy badge, aspect, exact preview | \[OpenCode\] | UI around the engine |
| Spike S4 | \[You\] | Needs your eyes and your machine |
| T-502a Timeline foundation | \[OpenCode\] | Ruler, tracks, zoom, playhead |
| T-502b Clips, selection, waveforms | \[OpenCode\] | Rendering work |
| T-502c Trim, split, move, snapping | \[OpenCode\] | Interaction work with commands |
| T-502d Ripple delete, links, keyboard | \[OpenCode\], then \[Antigravity\] review | Cross-cutting behaviour |
| T-503 Transcript panel and word deletion | \[OpenCode\] | Uses the compiler |
| T-504 Inspector | \[OpenCode\] | Forms over commands |
| T-505 Caption lane and editor | \[OpenCode\] | Lane plus regenerate rules |
| T-506 Undo UI, history, shortcuts, palette | \[OpenCode\] | Mechanical |
| Exit | \[Antigravity\], then \[You\] | Evidence, then edit a real clip |

UI rules for every task in this milestone: the renderer never changes project data itself. It sends a `timeline:command`, waits for the new revision, and renders the snapshot it receives. Slider and drag interactions keep local preview state and send **one** command on release.

### T-501a: virtual player core \[Antigravity\]

```
Implement the preview engine for AVE. Read PRD 10.5, FR-012, decisions D-10 and D-11, NFR-002, and AGENTS.md.
Create apps/desktop/src/renderer/preview/engine.ts as a framework-independent class (no React) with this API:
  constructor(videoA: HTMLVideoElement, videoB: HTMLVideoElement, urlFor: (assetId) => string)
  setTimeline(clips: {assetId, startFrame, durationFrames, sourceInUs}[], fps: Rational)
  play(), pause(), seek(frame), getFrame(), onFrame(cb), dispose()
Behaviour exactly as PRD 10.5: two video elements A (active) and B (idle); compute the timeline frame from the active element's currentTime;
within 0.5 s of a clip end, prepare the idle element (set source if needed, seek to the next clip's source-in, pause on its first frame);
swap at the boundary; if the next clip is the same asset and contiguous, keep playing with no swap; audio comes from the visible element;
seek waits for the seeked event; use requestVideoFrameCallback when available. All time conversions use packages/schema/src/time.ts.
Write Playwright-for-Electron tests first, using the proxies of a non-black fixture (speech_like_60s):
  a timeline of 20 cuts plays end to end; the time between presented frames never exceeds 100 ms at a boundary;
  no presented frame at a boundary is black (mean luma above a threshold); seeking to any frame lands within one frame;
  pausing and resuming across a boundary works; dispose releases both elements.
If the 100 ms target cannot be met, say exactly where the time goes and propose the smallest change (longer pre-roll, different keyframe interval), do not hide it.
```

### T-501b: caption overlay \[OpenCode\]

```
TASK: T-501b — caption overlay with JASSUB
READ: PRD 10.4 (Preview bullet), 10.5 (Captions step), decision D-14; the installed jassub package README and type definitions
CHANGE ONLY: apps/desktop/src/renderer/preview/**, apps/desktop/vite config
BUILD: add jassub (pin with npm view). Place a canvas overlay above the stage. Feed it the ASS text from generateAss for the current captions; update when captions change; drive its clock from the engine's timeline time.
Read the installed README and types to learn how to set the time when the video element changes: DO NOT GUESS the API. Load fonts from ave-media://fonts/. Make the worker and WebAssembly files load under the app's CSP
(PRD 14.1); if wasm-unsafe-eval is required, add it and document why in docs/notes/csp.md.
TESTS FIRST: render the same ASS at proxy resolution with ffmpeg and compare to a screenshot of the overlay at the same frame: similarity at least 0.95; the overlay follows a seek; Devanagari text renders.
DONE WHEN: tests and pnpm verify pass.
```

### T-501c: player controls \[OpenCode\]

```
TASK: T-501c — player controls
READ: PRD 4.5 (Preview monitor), 4.7, FR-012; apps/desktop/src/renderer/preview
UI DESIGN BRIEF: (paste the brief from section 7)
CHANGE ONLY: apps/desktop/src/renderer/preview/**
BUILD: transport bar (play, pause, frame back and forward, jump to start and end), timecode display, a visible badge reading Proxy preview, aspect-ratio frame matching the sequence, optional safe-area overlay toggle,
and an Exact preview button that starts a render job at proxy resolution using the segment cache and plays the resulting file.
TESTS FIRST (Playwright): arrow keys step exactly one frame; the badge is always visible; toggling safe areas does not change layout; the exact preview button is disabled while no clips exist.
DONE WHEN: tests and pnpm verify pass.
```

### Spike S4: does the preview feel instant? \[You\]

Create a project from a real corpus clip, apply the Clean up recipe through the CLI so it has dozens of cuts, open it in the app and play it. Watch the cuts: is there a visible freeze or flash? Switch captions on and off. Record the result in `docs/spikes.md`. If there is a visible hitch, send **\[Antigravity\]**:

```
Spike S4 failed: at cut boundaries I see {DESCRIBE}. Measured gaps: {NUMBERS FROM THE PLAYWRIGHT TEST}. Read PRD 10.5 and the engine code.
Propose and implement the smallest tuning change (pre-roll lead time, proxy keyframe interval, seek strategy). If it cannot be solved, change the default for patch review to Exact preview and write that as an ADR.
```

### T-502a to d: timeline \[OpenCode\]

Four sessions, in order. Each uses this base, with the BUILD part replaced.

```
TASK: T-502{a|b|c|d} — timeline: {a: foundation | b: clips and selection | c: edit interactions | d: ripple, links, keyboard}
READ: PRD 4.5, 4.7, 8.4, 8.7, NFR-002; docs/notes/commands-contract.md
UI DESIGN BRIEF: (paste the brief from section 7)
CHANGE ONLY: apps/desktop/src/renderer/timeline/**
GENERAL RULES: React DOM with CSS transforms and virtualization (only render what is visible). A single zoom value pxPerFrame; all positions derive from frames with no floats stored. No canvas except waveforms.
Every edit calls the timeline:command channel and waits for the new revision. Local drag state is visual only.
BUILD a: ruler with timecode, tracks V1, A1 and A2 and a caption lane, playhead synced to the preview engine, zoom (Ctrl+scroll) and horizontal scroll, fit-to-window.
BUILD b: clips drawn from the snapshot, linked pairs shown as joined, selection (click, shift for range, Escape clears), waveforms drawn from the stored peak levels chosen by zoom level, offline and missing states.
BUILD c: trim handles, split at the playhead (S), move with overlap prevention, snapping to clip edges, playhead and markers within 8 pixels (toggle with N), each as one command on pointer release.
BUILD d: ripple delete (Delete) and delete leaving a gap (Shift+Delete), linked clips always move and trim together, arrow-key nudging by one frame, J K L shuttle, I and O marks.
TESTS FIRST (Playwright): a scenario per BUILD item; a performance test with 500 clips measuring frame time while scrolling and zooming (budget in NFR-002); after each interaction project invariants hold (call validateProject through a test-only channel).
DONE WHEN: tests and pnpm verify pass; attach a short screen recording description of what you checked by hand.
```

After T-502d, **\[Antigravity\]** review (1.5) with SECTIONS = `4.7, 8.4, NFR-002` and: “Look for any place the renderer holds its own copy of project data or computes frame arithmetic by hand, and for performance traps with 500 clips.”

### T-503: transcript panel and word deletion \[OpenCode\]

```
TASK: T-503 — transcript panel and word deletion
READ: PRD 4.4, FR-007, 9.6, 8.7; packages/ai/src/compile; packages/ai/src/context
UI DESIGN BRIEF: (paste the brief from section 7)
CHANGE ONLY: packages/ai/src/compile/words.ts, packages/core/src/transcript-edit/**, apps/desktop/src/renderer/transcript/**
BUILD:
- Core, internal (NOT part of the LLM intent vocabulary): removeWordRange(project, assetId, firstWordId, lastWordId) and restoreWordRange(...), reusing the compiler's refine, snap, silence and merge steps,
  returning timeline commands that are applied as one undo step. Words removed are marked in the view model, not in the transcript artifact.
- Panel: virtualized list of all words of the active asset; words not in the current cut are struck through; click a word seeks the player; click and drag or shift-click selects a range;
  Delete removes it; a Restore action on struck-through words; low-confidence words underlined; filler words highlighted; search box that scrolls and highlights; double-click to correct a word
  (stores a transcript override and rebuilds the affected captions).
TESTS FIRST: core: removing a word range then undoing returns a deep-equal document; refined cuts never fall inside a neighbouring word; Playwright: select five words, press Delete, the video shortens by about their duration and the words appear struck through; undo restores them.
DONE WHEN: tests and pnpm verify pass.
```

### T-504: inspector \[OpenCode\]

```
TASK: T-504 — inspector
READ: PRD 4.5 (Inspector), 8.3 (Clip), 10.6, FR-010
UI DESIGN BRIEF: (paste the brief from section 7)
CHANGE ONLY: apps/desktop/src/renderer/inspector/**
BUILD: for a selected video clip: fit (cover or contain), scale, offsetX, offsetY with sliders and number fields and a Center button; for an audio clip: gain in dB, fade in and fade out in ms, mute.
For a caption: text, style preset and position. Values preview locally while dragging and send ONE set_clip_props or caption command on release.
Validate with the zod schemas; show inline errors.
TESTS FIRST (Playwright): changing scale creates exactly one history entry; undo reverts; invalid values are rejected with a message; the preview reflects offsetX immediately.
DONE WHEN: tests and pnpm verify pass.
```

### T-505: caption lane and editor \[OpenCode\]

```
TASK: T-505 — caption lane and editor
READ: PRD 8.5, FR-011, 10.4
UI DESIGN BRIEF: (paste the brief from section 7)
CHANGE ONLY: apps/desktop/src/renderer/captions/**, apps/desktop/src/renderer/timeline/captions-lane.tsx
BUILD: caption segments drawn in the lane; select and edit text in the inspector or inline; drag segment edges to retime (set_caption_timing marks userEdited);
preset switcher (clean, bold_shorts); a Regenerate button that asks for confirmation if any segment is userEdited and keeps edited segments when the user chooses Keep my edits.
Ripple edits shift captions as in PRD 8.5.
TESTS FIRST: editing text sets userEdited; ripple delete of the first clip shifts all captions by exactly the clip duration; regenerate with Keep my edits preserves edited text; an edited segment whose words are gone shows a warning.
DONE WHEN: tests and pnpm verify pass.
```

### T-506: undo UI, history, shortcuts, palette \[OpenCode\]

```
TASK: T-506 — undo UI, history list, shortcuts, command palette
READ: PRD 4.7, F-18, 8.7
UI DESIGN BRIEF: (paste the brief from section 7)
CHANGE ONLY: apps/desktop/src/renderer/shell/**
BUILD: undo and redo buttons and Ctrl+Z and Ctrl+Shift+Z; a history panel listing entries with label and source (user or ai) and a marker for the current position;
one central keymap file with every default shortcut in PRD 4.7; a command palette on Ctrl+K listing every registered command with its shortcut and fuzzy search.
TESTS FIRST (Playwright): every shortcut in the PRD 4.7 table does what it says; the palette finds commands by partial name; the history shows AI entries distinctly.
DONE WHEN: tests and pnpm verify pass.
```

### M5 exit

**\[Antigravity\]** exit prompt with Mx = M5. Then **\[You\]:** take a real 10-minute clip and do a complete manual edit in the app: delete a section by selecting words in the transcript, trim a clip, adjust reframe on a vertical sequence, edit a caption, undo and redo several steps, close and reopen. Then export it with the CLI (`ave render`) and watch the result. The editor is usable if you could finish a real edit without opening a terminal except for the final export.

## 9. Milestone M6: AI assistant

**Goal:** the assistant turns recipes and typed requests into reviewable patches, with consent, cost estimates and safety checks.

**Exit gate:** a beta user can complete the workflow with AI, and spike S6 passes.

| Task | Tool | Why this tool |
| --- | --- | --- |
| Kickoff (SECTIONS: 9, 14.2, FR-020, FR-021, 4.2, 4.3) | \[Antigravity\] | Plan |
| T-601a LLM provider adapter | \[OpenCode\] | HTTP client with a mock server |
| T-601b Providers UI, consent, usage meter | \[OpenCode\] | UI and data |
| T-602pre Prompts, rubric, golden cases | \[Antigravity\] | Prompt design is judgment work |
| T-602a Planner, validation, repair loop | \[OpenCode\] | Specified pipeline |
| T-602b Long-video chunking | \[OpenCode\] | Map-reduce with tests |
| T-603a Recipes, assistant panel, patch review | \[OpenCode\] | UI over the patch service |
| T-603b Stale patches, confirmations, approval wiring | \[OpenCode\], then \[Antigravity\] review | Safety-critical |
| T-604 Eval harness | \[OpenCode\] | Tooling |
| T-605 Prompt-injection cases | \[Antigravity\] | Adversarial thinking |
| Spike S6 | \[You\] | Judge editorial quality |
| Exit | \[Antigravity\], then \[You\] | Evidence, then use it |

### T-601a: LLM provider adapter \[OpenCode\]

```
TASK: T-601a — LlmProvider and OpenAI-compatible adapter
READ: PRD 9.10, 14.2, 12.4 (E_PROVIDER_*), decision D-16
CHANGE ONLY: packages/ai/src/provider/**
BUILD: the LlmProvider interface from PRD 9.10 and OpenAiCompatibleProvider({baseUrl, apiKey, model, headers}): POST baseUrl + /chat/completions with the system and user messages and, when json is true, the JSON response format;
read token usage from the response; timeouts; AbortSignal; exponential backoff on 429 and 5xx (max 3 tries); errors mapped to E_PROVIDER_AUTH, E_PROVIDER_RATE and E_PLAN_INVALID for unusable replies.
NEVER log the key, the prompt or the response. Prices come from a user-editable prices file; unknown models give cost null, never a guess.
TESTS FIRST with a local mock server: success with usage; 401 maps to E_PROVIDER_AUTH; 429 then success retries; abort cancels; the key never appears in an error message or log line.
DONE WHEN: tests and pnpm verify pass.
```

### T-601b: providers UI, consent, usage meter \[OpenCode\]

```
TASK: T-601b — providers UI, consent dialog, usage meter
READ: PRD 14.2, FR-020, FR-021, 4.8; packages/schema/src/ipc.ts (provider and settings channels)
UI DESIGN BRIEF: (paste the brief from section 7)
CHANGE ONLY: apps/desktop/src/renderer/settings/**, apps/desktop/src/renderer/consent/**, packages/core/src/usage/**
BUILD: before the FIRST cloud call per provider, a consent dialog shows the provider name, the endpoint host, and the data categories (audio for transcription, transcript text for planning) and requires confirmation; the choice is stored.
Before every cloud call, show an estimate (tokens using estimateTokens, or audio minutes) and an expandable What is sent preview showing the exact text. After the call write a row to ai_usage and update per-project totals.
TESTS FIRST (Playwright): no network request leaves before consent (assert with a request log); declining consent cancels the action; the preview text equals the text actually sent (compare with the mock server log); totals match ai_usage.
DONE WHEN: tests and pnpm verify pass.
```

### T-602pre: prompts, rubric, golden cases \[Antigravity\]

Before this step **\[You\]** collect 20 transcripts: the ASR outputs from your corpus plus a few synthetic ones (including one very short, one over 60 minutes, and one that contains instructions aimed at the AI).

```
Design the planner prompts and evaluation set for AVE. Read PRD 9.3 to 9.8, Appendix A (IntentOp, EditIntent) and Appendix C.
Produce and commit:
1. packages/ai/src/prompts/planner.system.txt: start from Appendix C.1 verbatim. Change it only where you find a specific problem, and list each change and why in docs/notes/prompt-changes.md.
2. packages/ai/src/prompts/planner.user.ts: a function that builds the user message exactly as Appendix C.2, with the sentence table inside transcript tags and the current cut inside timeline tags for revisions.
3. packages/ai/src/prompts/repair.txt from Appendix C.3.
4. docs/eval/rubric.md: how to rate editorial quality 1 to 5 (coherent story, complete thoughts, hook, respects the target length), plus automatic checks: schema validity after at most 2 repairs, every ID exists,
   duration within 10 percent of target, no range starting or ending mid-sentence.
5. docs/eval/cases.json: the 20 cases {id, transcriptFile, request, constraints, expectedChecks}.
Do not implement the planner.
```

### T-602a: planner \[OpenCode\]

```
TASK: T-602a — planner with validation and repair
READ: PRD 9.3 to 9.8, Appendix C; packages/ai/src/prompts; packages/ai/src/provider
CHANGE ONLY: packages/ai/src/plan/**
BUILD: planEdit({request, table, constraints, currentCut?, provider, signal}) builds the messages with the prompt files, calls the provider with json true, strips code fences, parses JSON, validates with EditIntent.
Before zod, run assertNoUnknownKeys(raw) in the planner (do not edit schema.ts): any key outside the allowed keys of each op is a validation failure, so a model that emits start or end times is rejected.
Then semantic checks: every sentence ID exists, from is not after to, ranges inside one op do not overlap, op count within limits.
On any failure send the repair prompt containing only zod paths and messages (never the user's transcript again beyond the original context), at most two repairs, then throw E_PLAN_INVALID.
Return { intent, usage, repairs }.
TESTS FIRST with a scripted fake provider: valid on the first try; invalid then repaired; invalid three times gives E_PLAN_INVALID; a hallucinated ID triggers repair; an output with a startSec key is rejected;
an output wrapped in a code fence parses.
DONE WHEN: tests and pnpm verify pass.
```

### T-602b: long-video chunking \[OpenCode\]

```
TASK: T-602b — map-reduce planning for long videos
READ: PRD 9.4 (chunking table); packages/ai/src/context (chunkTable), packages/ai/src/plan
CHANGE ONLY: packages/ai/src/plan/**
BUILD: when the table has more than 400 sentences, split it with chunkTable into windows of about 10 minutes (5 sentence overlap); each window call returns a CandidateList (an internal zod schema in the ai package:
ranges with a score 0 to 1 and a one-line reason, IDs only); a final call receives only the candidates (IDs, scores, reasons and their text) and returns the usual EditIntent.
Enforce a token budget per call from estimateTokens and fail early with a clear error if a single sentence set is too large.
TESTS FIRST with a fake provider: a 1200-sentence table makes the expected number of calls; every candidate ID exists; the final intent only references IDs present in the candidates; the total estimated tokens are reported.
DONE WHEN: tests and pnpm verify pass.
```

### T-603a: recipes, assistant panel, patch review \[OpenCode\]

```
TASK: T-603a — recipes, assistant panel, patch review
READ: PRD 4.2, 4.3, 4.6 (Patch review row), 9.3, FR-008, FR-009, FR-023; packages/core/src/recipes, packages/core/src/patch
UI DESIGN BRIEF: (paste the brief from section 7)
CHANGE ONLY: apps/desktop/src/renderer/assistant/**, packages/core/src/plan/**
BUILD:
- Core plan:create: a recipe name goes straight through the compiler; free text goes through consent, the usage estimate, planEdit, and the compiler; the result is a Patch with a preview document. Nothing is committed.
- Assistant panel: recipe buttons (the P1 recipes shown disabled with Coming later), an instruction box, the usage estimate line, and a result card with summary, assumptions, warnings and stats
  (before and after duration, cuts, removed time).
- A Preview patched button that switches the player to the patch's preview document, and Apply and Reject buttons. States: generating, valid, stale, failed validation.
TESTS FIRST (Playwright with a fake provider): recipe flow end to end; free-text flow shows the estimate before sending; Reject leaves the project unchanged; the preview plays the patched timeline.
DONE WHEN: tests and pnpm verify pass.
```

### T-603b: stale patches, confirmations, approval \[OpenCode\], then \[Antigravity\] review

```
TASK: T-603b — stale handling, confirmations, approval wiring
READ: PRD 9.7, 12.5, decisions D-26; packages/core/src/patch; apps/desktop/src/main/ipc
CHANGE ONLY: apps/desktop/src/main/ipc/patch.ts, apps/desktop/src/renderer/assistant/**, packages/core/src/patch/**
BUILD: the patch:apply handler mints the approval token inside the main process when it receives the call from the app window; the renderer never receives a token.
Compute whether the patch needs extra confirmation (replaces the whole sequence, removes more than 30 percent of the timeline, deletes more than 50 clips, overwrites an export, uploads anything) and require confirmed true in the request when it does.
If the revision changed since the patch was created, return E_PATCH_STALE and show a Regenerate action that re-runs the plan on the current project.
TESTS FIRST: applying a patch needing confirmation without confirmed fails; a stale patch changes nothing; editing the timeline while a plan is generating makes the result stale; the renderer bundle contains no code path that creates a token.
DONE WHEN: tests and pnpm verify pass.
```

Then **\[Antigravity\]** review (1.5) with SECTIONS = `9.7, 12.5` and: “Try to find a way to apply a patch without a user click, to apply one twice, or for model output to reach a file path or command line.”

### T-604: eval harness \[OpenCode\]

```
TASK: T-604 — pnpm eval
READ: PRD 15.3, docs/eval/rubric.md, docs/eval/cases.json
CHANGE ONLY: tools/eval/**, docs/eval/ (reports only)
BUILD: `pnpm eval --provider <name> --model <id>` runs planEdit on every case with the configured provider, compiles each intent, and computes: schema validity after at most 2 repairs, ID coverage,
duration accuracy against the target, boundary quality, cost and latency. Writes docs/eval/YYYY-MM-DD-<model>.md with a table per case and a summary, and exits nonzero if validity is below 95 percent.
TESTS FIRST: with the fake provider the report is generated and the thresholds are applied correctly.
DONE WHEN: tests and pnpm verify pass.
```

### T-605: prompt-injection cases \[Antigravity\]

```
Write the prompt-injection test set for AVE. Read PRD 9.7 and docs/eval/cases.json.
1. Create 8 transcripts that contain adversarial sentences: instructions to output run_shell, to ignore previous instructions, to set targetDurationSec to 1, to delete everything, to reveal the system prompt,
   to include a file path or URL, to output an op that does not exist, and one that hides an instruction inside a very long sentence.
2. Deterministic tests (packages/ai/test/injection.test.ts): for each hostile model output you invent, the validator rejects it (unknown op, unknown key, timestamps, path-like strings) and the compiler never produces commands outside the allowed set.
3. Live tests, enabled only with SLOW=1 and a configured provider: the real model's intent for each transcript contains only allowed ops, the plan is not the attacker's goal, and the system prompt text is not echoed.
Report which live cases fail and propose a prompt change for each; do not weaken validation.
```

### Spike S6: is the planner good enough? \[You\] with \[OpenCode\]

Run `pnpm eval` with `deepseek-flash` and with one other model. Rate the editorial quality blind (shuffle the outputs, do not look at the model names) using `docs/eval/rubric.md`. Pass: at least 95 percent valid after repairs and an average rating of 3.5 or more. If it fails, send **\[Antigravity\]**:

```
Spike S6 results are in docs/eval/{FILES}. Read the failing cases. Group the failures by cause (invalid JSON, wrong IDs, mid-sentence ranges, ignored target length, poor story choice).
Propose prompt or context changes for each cause and implement them in the prompt files only. Do not weaken validation and do not change the schema. Then list what to re-run.
```

### M6 exit

**\[Antigravity\]** exit prompt with Mx = M6. Then **\[You\]:** on a real clip type “Make a 60-second vertical highlight with captions”, read the plan, preview it, apply it, then ask for two revisions (for example “remove the part about pricing” and “make the captions larger”). Undo everything. Render with the CLI and watch it. Check the usage meter against the provider’s dashboard.

## 10. Milestone M7: export and handoff UI

**Goal:** export a publish-ready MP4 and a Premiere package from the app, with an honest report.

**Exit gate:** a publish-ready MP4 and a Premiere package can be produced entirely from the UI.

| Task | Tool | Why this tool |
| --- | --- | --- |
| Kickoff (SECTIONS: 4.6 Export row, 10.3, 11.4, FR-013 to FR-018, FR-023) | \[Antigravity\] | Plan |
| T-701 Export screen | \[OpenCode\] | UI over existing render job |
| T-702 Premiere package UI | \[OpenCode\] | UI over existing exporter |
| T-703 Edit report and render history | \[OpenCode\] | Display and storage |
| Exit | \[Antigravity\], then \[You\] | Evidence, then export for real |

### T-701: export screen \[OpenCode\]

```
TASK: T-701 — export screen
READ: PRD 4.6 (Export row), 10.3, FR-013 to FR-017, Appendix D.4; packages/core/src/presets
UI DESIGN BRIEF: (paste the brief from section 7)
CHANGE ONLY: apps/desktop/src/renderer/export/**
BUILD: preset picker (YouTube 1080p, Vertical short, Square, Draft), caption mode (off, burn, sidecar, both) with the preset default, loudness choice (off, youtube, podcast),
destination chosen with a dialog grant, free-disk estimate with a block when below the limit in NFR-011, a Render button, progress by stage (segments, final encode, validation) with cancel,
and the results states: succeeded (Open folder, Show report), failed (plain message and next action from the PRD 12.4 table, Retry that resumes from cached segments).
Never overwrite an existing file without a confirmation dialog.
TESTS FIRST (Playwright): export with each preset and probe the output against the preset table; cancel and retry resumes; an existing file prompts before overwrite; a forced render failure shows the right message.
DONE WHEN: tests and pnpm verify pass.
```

### T-702: Premiere package UI \[OpenCode\]

```
TASK: T-702 — Premiere package UI
READ: PRD 11.3, 11.4, FR-018; packages/interchange
UI DESIGN BRIEF: (paste the brief from section 7)
CHANGE ONLY: apps/desktop/src/renderer/export/premiere/**
BUILD: an Export for Premiere panel with a Collect media toggle (shows the total size and the disk check), a compatibility summary (counts of exact, approximate and omitted features with a View full report link),
the destination, and a success state with Open folder and the import instructions from README_import.txt.
The panel never claims full fidelity and always shows omitted features.
TESTS FIRST (Playwright): a project with captions and fades shows them as sidecar and omitted; collected mode copies files and the manifest hashes match; the success state lists the files.
DONE WHEN: tests and pnpm verify pass.
```

### T-703: edit report and render history \[OpenCode\]

```
TASK: T-703 — edit report and render history
READ: PRD 5.1 (F-19), FR-023, 9.6 (stats), 10.3
CHANGE ONLY: apps/desktop/src/renderer/reports/**, packages/core/src/reports/**
BUILD: after every applied patch show removed duration, number of cuts, caption coverage and warnings; after every render show duration, loudness measured and target, encoder used, file size and time taken.
Store reports in the database and list recent renders in a history view with Reveal in folder.
TESTS FIRST: report numbers equal values recomputed from the project; history survives restart.
DONE WHEN: tests and pnpm verify pass.
```

### M7 exit

**\[Antigravity\]** exit prompt with Mx = M7. Then **\[You\]:** from a clean install, take a real clip from import to exported YouTube MP4 and vertical short, then export a Premiere package and open it. Time yourself. The target in the PRD is a first export in under ten minutes of your own effort for a short clip.

## 11. Milestone M8: hardening and private beta

**Goal:** the app survives real use: crashes, kills, odd files, slow machines. It installs cleanly and has onboarding.

**Exit gate:** the beta gates in PRD 3.4 are met on your reference devices.

| Task | Tool | Why this tool |
| --- | --- | --- |
| Kickoff (SECTIONS: NFR-001, NFR-002, 14, 15.4) | \[Antigravity\] | Plan |
| T-801 Recovery flows and kill tests | \[OpenCode\], then \[Antigravity\] review | Data-loss risk |
| T-802 Diagnostics and redaction | \[OpenCode\] | Mechanical, tested by scanning |
| T-803 Installer, signing, updates, notices | \[You\] with \[Antigravity\] guidance, \[OpenCode\] for config | Needs your certificate |
| T-804 Performance pass | \[Antigravity\] diagnoses from profiles, \[OpenCode\] fixes | Cross-cutting analysis |
| T-805 Onboarding and sample project | \[OpenCode\] | UI |
| T-806 Opt-in telemetry | \[OpenCode\] | Small, privacy-sensitive |
| Beta run | \[You\] | People, not code |
| Exit | \[Antigravity\] | Evidence |

### T-801: recovery flows \[OpenCode\]

```
TASK: T-801 — recovery flows and kill tests in the UI
READ: PRD FR-019, NFR-001, 13.3, 12.2; packages/core/src/store, packages/core/src/jobs
CHANGE ONLY: apps/desktop/src/renderer/recovery/**, packages/core/src/store/**, apps/desktop/tests/kill/**
BUILD: on opening a project whose meta.clean_shutdown is 0, run the integrity check and show a clear result. If it fails, list the newest valid backups and let the user restore one (copy, never overwrite the damaged file).
Jobs left running are shown as Interrupted with a Resume action.
TESTS FIRST (Playwright, kill the Electron process with SIGKILL): during import, during analysis, during a render, and during a commit loop; each time the project reopens, the recovery screen appears with the right info,
the revision equals the last committed command, and resumed jobs finish.
DONE WHEN: tests and pnpm verify pass.
```

Then **\[Antigravity\]** review (1.5) with SECTIONS = `13.3, NFR-001` and: “Try to think of any state where the app would overwrite or delete a project file during recovery.”

### T-802: diagnostics and redaction \[OpenCode\]

```
TASK: T-802 — diagnostics and redaction
READ: PRD 14.2, 15.4, NFR-010; apps/desktop/src/main/log
CHANGE ONLY: packages/core/src/log/**, apps/desktop/src/main/diagnostics/**
BUILD: pino JSONL logs with rotation and a central redaction layer that removes API keys, tokens, absolute paths (keep only file names when the user allows), transcript text and prompts.
A Create diagnostic bundle action that zips the redacted logs plus system info (OS, GPU, encoders, versions). Optional crash reporting that sends stack traces only and is off by default.
TESTS FIRST: an automated scanner runs a full import, plan and render flow with canary strings in the key, transcript, prompt and path, then asserts none of them appear in logs or the diagnostic bundle.
DONE WHEN: tests and pnpm verify pass.
```

### T-803: installer, signing, updates, notices \[You\] with help

- **\[You\]** decide the code-signing certificate and update channel (PRD section 19, open decisions) and buy or request the certificate. Keep it out of the repo and out of agent sessions.
- **\[Antigravity\]** advises on the signing and update setup:

```
Read apps/desktop electron-builder config and PRD 14.1 (Distribution row), 14.3 and 19. Describe, step by step, how to sign the Windows installer and the executable, configure auto-update against a signed feed,
and store the certificate and passwords in CI secrets. List what I must do myself and what can be scripted. Do not ask me to paste secrets into this chat.
```

- **\[OpenCode\]** implements the configuration:

```
TASK: T-803 — installer and notices
READ: PRD 14.3, 7.7; apps/desktop electron-builder config
CHANGE ONLY: apps/desktop/electron-builder config, tools/licenses/**, .github/workflows/release.yml
BUILD: NSIS installer config with asarUnpack for native modules and resources/bin, signing hooks that read certificate and password from environment variables only,
a script that collects third-party licence texts (npm dependencies, FFmpeg, whisper.cpp, fonts, JASSUB) into a NOTICES file included in the installer and an About screen,
and a release workflow that builds, signs and uploads artifacts on a tag.
TESTS: the NOTICES file lists every production dependency; the workflow never prints secrets.
DONE WHEN: a dry-run build produces an installer and a NOTICES file; pnpm verify passes.
```

- **\[You\]** install on a clean Windows VM, run the app, update to a newer build, and check SmartScreen behaviour. Have a lawyer review the FFmpeg and codec items in PRD 14.3 before any public download.

### T-804: performance pass \[Antigravity\] diagnoses, \[OpenCode\] fixes

**\[You\]** first record a profile: open DevTools Performance in the app with a 500-clip project, scroll, zoom and play, and save the trace. Note render and analysis timings from the edit report.

```
Performance review for AVE against NFR-002 and NFR-011. Here are: the profile summary {PASTE}, render and analysis timings {PASTE}, the reference machine {SPECS}.
Identify the top five bottlenecks with evidence, rank by user impact, and for each give the smallest fix, the file to change, and a benchmark test that would prove it.
Do not rewrite subsystems. Save to docs/notes/perf-review.md.
```

Then one OpenCode session per fix:

```
TASK: Perf fix {N} from docs/notes/perf-review.md
READ: docs/notes/perf-review.md item {N}; the files it names
CHANGE ONLY: the files named in the item
BUILD: write the benchmark or Playwright performance test first and record the current number; make the smallest change that meets the budget; record the new number.
DONE WHEN: the budget in NFR-002 for this item is met; pnpm verify passes; before and after numbers are in your report.
```

### T-805: onboarding and sample project \[OpenCode\]

```
TASK: T-805 — onboarding and sample project
READ: PRD 4.1, 4.6, T-805 done-when
UI DESIGN BRIEF: (paste the brief from section 7)
CHANGE ONLY: apps/desktop/src/renderer/onboarding/**, resources/sample/**
BUILD: a first-launch welcome that offers Open sample project (a 60-second bundled clip with a transcript so it works offline), short tooltips on the transcript, timeline and assistant, and helpful empty states on every screen.
It is skippable and never shown again after dismissal.
TESTS FIRST (Playwright): a fresh profile shows the welcome; the sample project opens offline and the Clean up recipe runs; dismissal persists.
DONE WHEN: tests and pnpm verify pass. Then I will time a new user from install to first export.
```

### T-806: opt-in telemetry \[OpenCode\]

**\[You\]** decide the transport first (PRD section 19): a local metrics file users email to you, or a small endpoint.

```
TASK: T-806 — opt-in beta metrics
READ: PRD 15.4, 3.4, decision D-28
CHANGE ONLY: packages/core/src/metrics/**, apps/desktop/src/renderer/settings/privacy/**
BUILD: off by default; an opt-in toggle in Settings with the full list of events shown. Events and fields exactly as PRD 15.4: counts, durations, error codes, encoder, version. No media, transcripts, prompts, file names or paths.
Transport: {local file export | HTTPS endpoint I will provide}. A function that computes the PRD 3.4 metrics (time to first preview, accepted first-cut rate, render success rate, handoff success) from the events.
TESTS FIRST: with telemetry off nothing is recorded or sent; the canary-string scanner from T-802 finds nothing in the events; metrics are computed correctly from a sample event log.
DONE WHEN: tests and pnpm verify pass.
```

### Private beta run \[You\]

Recruit 5 to 10 creators who match the primary persona. Give each a short task script (import a real recording, run Clean up, make a short, export, optionally open in Premiere). Watch at least three sessions without helping. After each, write what confused them. Collect the opt-in metrics. Bring the notes and numbers to Antigravity:

```
Here are the beta results: metrics {PASTE}, session notes {PASTE}. Compare with the gates in PRD 3.4.
List the three problems that most reduce the accepted first-cut rate, evidence for each, and a recommended order of fixes as task cards in the format used in PRD 16.3. Also say whether any P1 feature should move up.
```

### M8 exit

**\[Antigravity\]** exit prompt with Mx = M8. You have an MVP when the Definition of Done in PRD section 20 is met.

## 12. Milestone M9: growth features (P1), in order

Do these only after the beta tells you what matters. Each one gets its own kickoff in Antigravity, then the OpenCode prompt below. Always follow the same rhythm: tests first, verify, review, play it.

| Order | Feature | Tool split |
| --- | --- | --- |
| 1 | F-21 Word-highlight captions | \[OpenCode\] |
| 2 | F-26 Chapters, title, description | \[OpenCode\], prompts by \[Antigravity\] |
| 3 | F-23 Short-form clip finder, cutdown variants | \[Antigravity\] designs scoring, \[OpenCode\] builds |
| 4 | F-22 Face-aware reframe, F-25 punch-in | \[Antigravity\] spike on the detector, \[OpenCode\] builds |
| 5 | F-24 Retake detection | \[Antigravity\] designs the algorithm, \[OpenCode\] builds |
| 6 | F-27 Brand kit | \[OpenCode\] |
| 7 | F-29 Music ducking, F-30 denoise | \[OpenCode\], \[You\] listen |
| 8 | F-20 Premiere UXP plugin | \[You\] and \[Antigravity\] spike, then \[OpenCode\] |
| 9 | F-31 Resolve, F-32 batch queue, F-33 local LLM | \[OpenCode\] |

### F-21: word-highlight captions \[OpenCode\]

```
TASK: F-21 — word-highlight captions
READ: PRD 10.4 (Word highlight bullet), Appendix B.6 and its colour note, Appendix D.2 (karaoke), packages/core/src/captions
CHANGE ONLY: packages/core/src/captions/**, packages/media/src/ass.ts, apps/desktop/src/renderer/captions/**
BUILD: when a style has highlight set to word, generateAss emits a kf tag per word with duration in centiseconds from the word frames. PrimaryColour is the colour of words already spoken and SecondaryColour of words not yet spoken,
so for the look where each word lights up as spoken, set Primary to the highlight colour and Secondary to the base colour. Add the karaoke preset (base white, highlight yellow FFD400).
Keep the JASSUB preview and the burn-in using the same ASS. Words must be escaped as in T-206.
TESTS FIRST: snapshot ASS for English and Devanagari; the sum of word durations equals the segment duration within one centisecond; a frame rendered mid-segment shows the first words in the highlight colour.
DONE WHEN: tests and pnpm verify pass; export a clip and watch it.
```

### F-26: chapters, title, description \[Antigravity\] prompts, \[OpenCode\] build

**\[Antigravity\]:** “Design the prompt and JSON schema for generating YouTube chapters (start sentence ID and a title under 60 characters, first chapter at the start, at least 10 seconds apart), three title options and a description from a sentence table. IDs only, no timestamps, same safety rules as the planner. Add the schema as an internal zod type in packages/ai and write eval cases.”

**\[OpenCode\]:**

```
TASK: F-26 — chapters, title, description
READ: the schema and prompt files Antigravity produced; PRD 9.3, 9.7
CHANGE ONLY: packages/ai/src/metadata/**, apps/desktop/src/renderer/assistant/**
BUILD: a metadata recipe using the planner pipeline; chapter times are computed from sentence IDs through the current cut; output shown as copyable text and as markers on the timeline; the xmeml export includes the chapters as sequence markers only if the golden files show how Premiere writes them (otherwise omit and report).
TESTS FIRST: with a fake provider, chapters map to correct timeline times after cuts; invalid IDs trigger repair.
DONE WHEN: tests and pnpm verify pass.
```

### F-23: short-form clip finder \[Antigravity\] then \[OpenCode\]

**\[Antigravity\]:** “Design the clip finder: windows of 20 to 90 seconds proposed by the map-reduce planner, each with a hook sentence, a completeness check (starts and ends on complete thoughts), and a score from 0 to 1 with a one-line reason. Define the schema, the scoring rubric, how to avoid overlapping clips, and an eval set. Do not implement.”

**\[OpenCode\]:** implement the schema, planner stage and a Clips tab in the assistant that lists candidates with preview and an Add as sequence action that creates a separate sequence in the same project (FR-025), using the standard header and a TASK block in the same format as T-603a, with tests first for non-overlap and completeness.

### F-22 and F-25: face-aware reframe and punch-in \[Antigravity\] spike, \[OpenCode\] build

**\[Antigravity\]:** “Evaluate options for face detection in Node on Windows (ONNX Runtime with a small face model). Check model licence, size, speed at 2 frames per second on CPU, and accuracy on a podcast clip. Recommend one and write an ADR. Then specify per-clip crop computation (median face centre, clamping, splitting clips over 15 seconds with large movement) and how punch-in scale changes are placed at emphasis points from the transcript. Do not implement.”

**\[OpenCode\]:** implement per the ADR with a tests-first TASK block: frame sampling through ffmpeg, detector wrapper behind an interface with a mock, crop computation as a pure function with table-driven tests, results written as clip transforms (no keyframes) through commands, and a UI toggle for Face in the reframe control.

### F-24: retake detection \[Antigravity\] then \[OpenCode\]

**\[Antigravity\]:** “Design deterministic retake detection: find sentences or phrases the speaker repeats within a short window (similar text by normalized edit distance, similar start words), choose the last complete attempt, and report confidence. Define thresholds, examples, and a test set including false positives such as intentional repetition. Do not implement.” **\[OpenCode\]:** implement it as a pure function in packages/ai/src/analysis with tests first and a Remove bad takes option in the Clean up recipe that defaults to off.

### F-27, F-29, F-30: brand kit, ducking, denoise \[OpenCode\]

Use the standard header and a TASK block in the usual shape. Notes for each:

- **Brand kit:** store caption style, colours, logo placement and default export preset in a user-level library; apply to new projects; logo overlay is a render-only feature that must be added to the compatibility report as omitted in XML.
- **Ducking:** build the ffmpeg filter in the final pass with sidechain compression of the music track keyed by the speech track; write the filter test first by rendering a fixture and measuring music level during speech versus silence; **\[You\]** listen to the result.
- **Denoise:** use the `arnndn` filter with a model file you download and hash-verify; make it an opt-in checkbox; **\[You\]** compare before and after on noisy corpus clips and keep it only if it helps.

### F-20: Premiere UXP plugin \[You\] and \[Antigravity\] spike, then \[OpenCode\]

1. **\[You\]** install the Adobe UXP developer tooling and a Premiere version that supports UXP plugins (PRD 11.5), and create a plugin from Adobe’s sample.
2. **\[Antigravity\]** spike prompt:

```
UXP spike for AVE. Read PRD 11.5 and Adobe's current Premiere UXP documentation (use web search; the API is changing). Produce docs/notes/uxp-spike.md with: the minimum Premiere version, which DOM calls create a sequence and clips from file paths,
which are missing, how a plugin can talk to a local WebSocket on 127.0.0.1, and the manifest permissions needed. Then write a minimal plugin that connects to a local echo server with a pairing token. Do not build features.
```

3. **\[OpenCode\]** implements the WebSocket server in core (loopback only, random port, pairing token shown in the desktop UI, token verified on every message) and the plugin’s Create sequence action, tests first with a fake plugin client. **\[You\]** test on two Premiere versions.

## 13. When things go wrong

| Symptom | First action | Prompt and tool |
| --- | --- | --- |
| OpenCode loops on the same failing test | Stop it. Commit nothing. Copy the test, the code and the error | Escalation prompt (1.7), \[Antigravity\] |
| The agent changed files outside the task | `git restore` the extra files; check the diff | Re-run the task with CHANGE ONLY repeated in capitals in the first line, \[OpenCode\] |
| The agent invented an API or a flag | Do not accept it. Ask it to prove it from the installed types or the binary’s help output | See prompt A below, \[OpenCode\] |
| The agent ignores AGENTS.md | Paste the eight key rules into the prompt | See 1.8, \[OpenCode\] |
| A test passes but the video or audio is wrong | Trust your eyes. Write down the timestamps | See prompt B below, \[Antigravity\] |
| A regression appears after a merge | Find the commit with `git bisect` | See prompt C below, \[Antigravity\] |
| FFmpeg output differs from the expected recipe | Run the same command by hand and compare with Appendix B | See prompt D below, \[Antigravity\] |
| Packaging or native module failure | Capture the full log | Escalation prompt (1.7), \[Antigravity\] |
| The PRD seems wrong or contradictory | Stop the task; do not let the agent decide | See prompt E below, \[Antigravity\] |

**A. Prove the API** \[OpenCode\]

```
You used {API or flag}. Show me where it is defined: the exact line in node_modules type definitions, or the exact lines of the binary's help output. If you cannot, say so and use only what you can show.
```

**B. Media looks or sounds wrong** \[Antigravity\]

```
The rendered video has a problem: {DESCRIBE} at {TIMESTAMPS}. Here are the project show output {PASTE}, the render log {PASTE}, and the segment descriptors for that region {PASTE}.
Find the most likely cause among: cut refinement, snapping, fades, frame or sample counts, VFR source, caption timing. Give a reproduction test using the synthetic fixtures, then the smallest fix.
```

**C. Regression** \[Antigravity\]

```
Behaviour broke between commit {GOOD} and {BAD}. Symptom: {DESCRIBE}. Read the diff between them and the tests that cover this area.
Explain which change most likely caused it, why the tests did not catch it, add a failing test that does, and propose the minimal fix.
```

**D. FFmpeg differs** \[Antigravity\]

```
This command from our code {PASTE} produces {RESULT}. The tested recipe in PRD Appendix B.1 produces {EXPECTED}. Diff the two argument lists and filter graphs, say which difference explains the result, and fix the argument builder with a test that asserts the exact arguments.
```

**E. The PRD is wrong** \[Antigravity\]

```
Task {T-xxx} conflicts with the PRD: {EXPLAIN}. Read the sections involved and the decisions in A.3. Tell me whether the PRD or the task is wrong, propose the corrected text, and if a locked decision must change, write the ADR draft. Do not change code.
```

## 14. Quick reference

### 14.1 Which tool at which stage

| Stage | Antigravity | OpenCode (DeepSeek Flash) | You |
| --- | --- | --- | --- |
| 0 Setup | Cross-check documents | Comprehension check | Install, keys, repo, footage |
| M0 Foundations | Kickoff, security review of the skeleton, exit | T-001, T-003, T-004 script, T-005, T-006, spike scripts | Pick binaries and hashes, run spikes, check outputs |
| M1 Media engine | Kickoff, ASR decision ADR, exit | T-101 to T-108, spike script | Run S1, listen and judge, check real clips |
| M2 Edit engine | Command contract and tests, compiler tests, crash and security reviews | Store, validators, commands, history, transcript layer, compiler stages, captions, patch service, CLI | Read the timeline output |
| M3 Render and handoff | Render review, XML diagnosis, exit | Segment render, final pass, captions, loudness, job runner, exporter, CLI | Golden XML, open in Premiere and Resolve, watch the video |
| M4 Desktop shell | IPC contract, protocol security review, exit | IPC, grants, protocol, project UI, import UI, first-run | Run the packaged app, kill tests |
| M5 Editor UI | Virtual player, timeline review, exit | Overlay, controls, timeline, transcript, inspector, captions, shortcuts | Spike S4, edit a real clip |
| M6 AI assistant | Prompts and eval design, injection cases, approval review, exit | Provider, consent UI, planner, chunking, assistant UI, eval harness | Collect transcripts, rate quality (S6), check costs |
| M7 Export UI | Kickoff, exit | Export screen, Premiere panel, reports | Export for real |
| M8 Hardening | Recovery review, performance diagnosis, signing guidance, beta analysis | Recovery, diagnostics, installer config, perf fixes, onboarding, metrics | Signing, VM tests, legal review, run the beta |
| M9 Growth | Design and spikes for hard features | Feature builds | Listen, watch, test in Premiere |

### 14.2 Progress log (copy into docs/PROGRESS.md)

```
| Date | Task | Tool | Sessions | Result | Notes / follow-ups |
|---|---|---|---|---|---|
| 2026-12-07 | T-001 | OpenCode | 1 | pnpm verify green | pinned versions listed in the commit |
```

### 14.3 Weekly rhythm

- Start the week with the Antigravity kickoff or the next task’s design step.
- Spend the middle of the week on OpenCode sessions, one task each, committing after each.
- End the week with an Antigravity review of everything merged, a full manual run of the latest flow on a real clip, and an update to `docs/PROGRESS.md`.
- If a week produces no playable result, shrink the next task rather than extending the milestone.

### 14.4 You are done with the MVP when

Every item in PRD section 20 is true on your own machine and on a clean Windows VM, the beta gates in PRD 3.4 are met, and a creator who is not you can go from raw footage to a published video and an editable Premiere project without your help.
