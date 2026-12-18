# Changelog

## 1.0.0 — 2026-12-18

- Segmented parallel downloads (up to 32 connections, 256 KB minimum
  segment) with per-segment part files and a manifest.
- Crash-safe resume: finished segment bytes are reused, half-finished
  segments continue from their exact offset, and parts from a different
  file or layout are refused instead of merged.
- Single-stream fallback for servers without range support, with resume
  when the server allows it.
- SHA-256 verification before the final file appears; existing files are
  never overwritten without `--force`.
- Priority queue with atomic JSON storage, shared rate limiting, and
  per-segment retries with backoff.
- Local web studio on 127.0.0.1 with start, pause, resume, and remove.
- CLI (`get`, `probe`, `add`, `list`, `run`, `remove`, `checksum`,
  `serve`, `demo`, `mcp`) and an MCP stdio server whose `add_job` only
  queues — agents cannot start downloads.
- 23 tests against a local range-capable file server.
