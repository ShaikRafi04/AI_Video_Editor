# gen-fixtures

Generates the deterministic synthetic media set used by media, render and sync tests.
The command uses the FFmpeg/FFprobe binaries fetched by T-004; it never downloads tools.

## Command

```powershell
pnpm fixtures
```

Outputs to `fixtures/generated/` (Git-ignored):

| File                  | Purpose                                                                  |
| --------------------- | ------------------------------------------------------------------------ |
| `speech_like_60s.mp4` | Speech-like multi-tone audio with six exact digital-silence ranges.      |
| `sync_60s.mp4`        | One white video frame and a one-frame beep on every whole second.        |
| `vfr_30s.mp4`         | Deterministically frame-dropped clip with original timestamps preserved. |
| `rotated_10s.mp4`     | Landscape pixels carrying 90-degree display-rotation metadata.           |
| `fps_25.mp4`          | 10-second 25/1 fps fixture.                                              |
| `fps_2997.mp4`        | 10-second 30000/1001 fps fixture.                                        |
| `fps_60.mp4`          | 10-second 60/1 fps fixture.                                              |

`fixtures.json` is generated from the same immutable definitions as the media. It contains no
timestamps or local paths. Time is integer microseconds; silence and beep positions are integer
audio samples at 48 kHz; frame rates are exact `{ "num", "den" }` rationals.

Excerpt (one fixture shown):

```json
{
  "schemaVersion": 1,
  "generator": "tools/gen-fixtures",
  "fixtures": [
    {
      "name": "speech_like_60s.mp4",
      "purpose": "Speech-like multi-tone audio with six exact digital-silence ranges.",
      "container": "mp4",
      "duration": { "us": 59993267, "toleranceUs": 33367 },
      "video": {
        "codec": "h264",
        "width": 1920,
        "height": 1080,
        "codedWidth": 1920,
        "codedHeight": 1088,
        "pixelFormat": "yuv420p",
        "frameRate": { "num": 30000, "den": 1001 },
        "frameCount": 1798
      },
      "audio": { "codec": "aac", "sampleRate": 48000, "channels": 2, "sampleCount": 2879677 },
      "silenceIntervals": [
        { "startSample": 240000, "endSample": 288000, "startUs": 5000000, "endUs": 6000000 }
      ]
    }
  ]
}
```

Each run generates into a staging directory, probes every staged file with FFprobe and checks the
manifest expectations. Publishing starts only after every fixture passes, so a failed generation or
self-check leaves the previous published set untouched and staging is removed. The self-check also
decodes the sync fixture to verify flash frames and beep sample windows, checks actual VFR frame
timestamps, and cross-checks the speech silence ranges with FFmpeg `silencedetect`.

`pnpm tools:typecheck` covers this tool. `pnpm verify` runs the focused unit tests and a one-fixture
integration test; it never generates the seven full-size fixtures. The integration test needs the
fetched binaries, so it is skipped on a fresh checkout until `pnpm tools:fetch` has run.
