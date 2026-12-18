# AGENTS.md

- Zero dependencies, Node.js >= 18, CommonJS. Tests: `node --test`.
- `src/core.js` holds pure helpers and the job store; `src/engine.js` is
  the download engine (probe, segments, resume, assembly). `src/cli.js`,
  `src/server.js`, and `src/mcp.js` are thin wrappers.
- Resume correctness is the product: part files plus `manifest.json` are
  the source of truth, a layout or URL mismatch is refused, and the final
  file appears only after size and optional SHA-256 verification.
- The MCP server can queue but never start a download. Keep it that way.
- The studio binds to 127.0.0.1 with no accounts; never present it as safe
  to expose to a network.
- Filenames from servers are always sanitised; URLs with embedded
  credentials are always refused.
