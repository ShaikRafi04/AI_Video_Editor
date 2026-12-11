# fetch-binaries

Downloads the pinned FFmpeg and whisper.cpp builds, verifies each archive's SHA-256
**before** extraction, and installs the selected files under
`resources/bin/<platform>/<name>/`.

`lock.json` contains the reviewed FFmpeg and whisper.cpp sources, URLs, SHA-256
hashes and extraction mappings. Update it only after reviewing the replacement
archive, its hash and its licence.

## Commands

```powershell
pnpm tools:fetch            # download and install missing/changed binaries
pnpm tools:fetch -- --force # re-download and re-extract everything
pnpm tools:check            # verify filters, encoders, ffprobe and whisper CLI
pnpm tools:typecheck        # typecheck this tool
```

`tools:fetch` runs the TypeScript source with Node 24's native type stripping so
the repository does not need an extra runtime dependency. The source is also
compatible with `tsx` if a future ADR authorizes adding it to the toolchain.

## Lock file shape

```json
{
  "schemaVersion": 1,
  "binaries": [
    {
      "name": "ffmpeg",
      "platform": "windows-x64",
      "url": "https://...",
      "sha256": "<64 lowercase hex characters>",
      "archiveType": "zip",
      "entries": [{ "from": "archive/path/to/file.exe", "to": "target-file.exe" }]
    }
  ]
}
```

### `entries` semantics

Each entry maps one file or one directory from the archive to the binary's
install directory (`resources/bin/<platform>/<name>/`):

- **File mapping:** `from` does not end in `/`. It must match exactly one file in
  the archive. `to` is the target file path relative to the install directory.
- **Directory mapping:** `from` ends in `/`. Every file under that archive
  prefix is copied recursively, preserving relative paths. `to` must also end
  in `/` and is the target directory relative to the install directory.

For whisper.cpp, use `{ "from": "Release/", "to": "Release/" }` so the complete
runtime directory, including DLLs, is preserved.

Both `from` and `to` must be relative POSIX paths without `..` segments.

## Installed layout

```text
resources/bin/
  VERSIONS.json
  windows-x64/
    ffmpeg/
      ffmpeg.exe
      ffprobe.exe
    whisper.cpp/
      Release/
        whisper-cli.exe
        ...DLLs...
```

`VERSIONS.json` records each binary's name, platform, reported version, archive
SHA-256, and per-file SHA-256 values. Those file hashes make the fetch step
idempotent: a matching record with intact files is skipped, and a deleted or
modified file triggers reinstallation. `--force` bypasses the check.

## Supported version commands

- `ffmpeg`: `ffmpeg.exe -version`
- `whisper.cpp`: `Release/whisper-cli.exe --version`

`tools:check` separately runs `whisper-cli.exe --help` and requires exit code 0.

Extend `src/version.ts` when adding a new binary name.

## Licensing

The FFmpeg build in the proposed manifest includes libx264 and AAC; it is GPL and
subject to the obligations in PRD 10.7 and 14.3 (licence texts, source offer,
codec patent review, and counsel before distribution). whisper.cpp is a separate
project with its own licence; Whisper model licences are separate again. This
tool only fetches files that the reviewed `lock.json` names.
