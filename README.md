# DL-5

Segmented downloads with crash-safe resume, in one zero-dependency Node.js
folder. DL-5 splits a file across up to 32 parallel connections, keeps every
segment on disk as it arrives, and picks up exactly where it left off after
a pause, a crash, or a dropped connection. A queue, a local web studio, a
CLI, and an MCP server for coding agents are included.

Inspired by [FortoGraphy/prism-download-manager](https://github.com/FortoGraphy/prism-download-manager).
This is an original, much smaller take on the same idea: no desktop app, no
browser extension, no torrents — just the download engine, done carefully.

## Quick start

Requires Node.js 18 or newer. Nothing to install.

```bash
git clone https://github.com/tunnabri-ops/DL-5.git
cd DL-5

node src/cli.js demo                      # 1 MB over 4 connections, checksum verified
node src/cli.js get https://example.com/big-file.zip
node src/cli.js get https://example.com/big-file.zip --connections 16 --rate 2MB/s
node src/cli.js probe https://example.com/big-file.zip
```

## How it works

1. **Probe.** A `HEAD` request (falling back to a one-byte range request)
   learns the size, whether the server supports byte ranges, and the
   filename from `Content-Disposition` or the URL.
2. **Segment.** The file is split into equal segments — one per connection,
   capped at 32, and never smaller than 256 KB each, so small files stay
   single-stream.
3. **Download in parallel.** Each segment streams to its own
   `<file>.dl5-parts/seg-NNN.part` file next to the destination, with a
   `manifest.json` recording the URL, size, and layout. Transient failures
   retry per segment with backoff; a server that answers a range request
   with the wrong bytes is rejected, never merged.
4. **Resume.** Re-running the same download reuses finished segment bytes
   and asks only for what is missing — including the tail of a half-finished
   segment. If leftover parts belong to a different file or layout, DL-5
   refuses and tells you which folder to delete instead of guessing.
5. **Assemble and verify.** Segments are joined in order, the byte count is
   checked, and the SHA-256 is computed. Give `--sha256 <hex>` and a
   mismatch means no final file is produced and the parts are kept for
   inspection. Existing files are never overwritten without `--force`.

Servers without range support still work: one stream to a `.dl5-part` file,
resumed with a range request when the server allows it, restarted cleanly
when it does not.

## Queue and studio

```bash
node src/cli.js add https://example.com/a.iso --connections 16 --priority 2
node src/cli.js add https://example.com/b.iso
node src/cli.js list
node src/cli.js run --jobs 2          # two downloads at a time, priority first
node src/cli.js serve                 # studio at http://127.0.0.1:5175
```

The queue lives in `./.dl5/jobs.json` (override with `--home`), written
atomically. The studio shows live progress and offers start, pause, resume,
and remove. It binds to `127.0.0.1` only and has no account system — it is
for your own machine, not for exposing to a network.

## Commands

| Command | What it does |
|---|---|
| `get <url>` | Download now. Flags: `--dir`, `--name`, `--connections`, `--rate`, `--sha256`, `--force` |
| `probe <url>` | Size, range support, and filename without downloading |
| `add <url>` | Queue a download (`--priority` runs it sooner) |
| `list` / `run` / `remove <id>` | Inspect, run (`--jobs`, `--rate`), or drop queue entries |
| `checksum <file>` | SHA-256 of a local file |
| `serve` | Local web studio (`--port`, default 5175) |
| `demo` | Self-contained local test download with checksum |
| `mcp` | MCP stdio server for coding agents |

Rates accept `500KB/s`, `2MB/s`, `1MiB/s`, and friends. The limit is shared
across all connections of a download.

## MCP server

```bash
node src/cli.js mcp
```

Tools: `probe_url`, `plan_segments`, `add_job`, `list_jobs`,
`checksum_file`, `parse_rate`. `add_job` only queues — an agent cannot start
a download through MCP; running the queue stays a human action in the CLI or
studio. See [SKILL.md](SKILL.md).

## Safety choices

- Only `http` and `https` URLs. URLs with embedded credentials are refused,
  so secrets never land in the queue file.
- Filenames from servers are sanitised: no path traversal, no hostile
  characters, UTF-8 `Content-Disposition` names honoured.
- Nothing is deleted except DL-5's own part files after a verified assembly,
  and the assembled temp file after a failed verification.
- The studio is loopback-only with no authentication, stated plainly.

## Limits, honestly

- No torrents, no video-site extraction, no browser extension, no desktop
  notifications or tray app. This is the engine and a queue, not a full
  desktop download manager.
- Parallel segments only help when the server supports ranges and does not
  throttle per connection; DL-5 says which mode it used.
- Resume trusts the manifest plus segment file sizes. If you hand-edit part
  files, the final size and optional SHA-256 checks are the guard.
- The studio was API-tested locally, not visually tested in a real browser.

## Tests

```bash
node --test
```

23 tests against a local range-capable file server: segment planning,
filename and URL safety, exact reassembly, resume byte counts, manifest
mismatch refusal, no-range fallback, checksum mismatch, overwrite guard,
per-segment retries, pause and resume, queue priority and failure isolation,
rate limiting, the studio API end to end, and the MCP tools.

## Licence

MIT — see [LICENSE](LICENSE).
