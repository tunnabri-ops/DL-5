---
name: dl-5
description: Queue and inspect segmented downloads with crash-safe resume. Use when a user wants to download a large file over parallel connections, check whether a URL supports range requests, resume an interrupted download, or verify a file checksum. Queueing is safe; starting a download is left to the user.
---

# DL-5

DL-5 is a zero-dependency Node.js download engine: up to 32 parallel
segments per file, per-segment part files with a manifest, resume that
reuses finished bytes, SHA-256 verification before the final file appears,
a priority queue, and a local studio.

## MCP tools

Run `node src/cli.js mcp` for the stdio server.

- `probe_url` — size, range support, and suggested filename, no download.
- `plan_segments` — how a file of a given size splits across connections.
- `add_job` — queue a download. It never starts one; tell the user to run
  `node src/cli.js run` or open the studio.
- `list_jobs` — queue state and summary.
- `checksum_file` — SHA-256 of a local file.
- `parse_rate` — `2MB/s` to bytes per second.

## CLI

```bash
node src/cli.js get <url> [--connections 16] [--rate 2MB/s] [--sha256 <hex>]
node src/cli.js probe <url>
node src/cli.js add <url> [--priority 2]
node src/cli.js list
node src/cli.js run [--jobs 2]
node src/cli.js serve
```

## Rules

- Only http/https URLs; embedded credentials are refused by design.
- Existing files are never overwritten without `--force`. Ask first.
- A checksum mismatch keeps the part files and produces no final file;
  report the mismatch, do not retry blindly.
- The studio is loopback-only with no authentication.
