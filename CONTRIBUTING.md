# Contributing

Thanks for looking at DL-5. A few ground rules keep it small and honest:

- Zero dependencies, Node.js >= 18, CommonJS. If a feature needs a package,
  it probably belongs in a different tool.
- `node --test` must pass, and new behaviour needs a test against the local
  file server in `test/core.test.js` — no tests that hit the real network.
- Never weaken the safety choices: http/https only, no embedded
  credentials, sanitised filenames, no overwrite without `--force`, no
  final file on a checksum mismatch, loopback-only studio.
- The MCP server must never gain a tool that starts a download.
- README claims only features that really work. State limits plainly.

Open an issue first for anything larger than a bug fix, so we can agree on
the shape before you write code.
