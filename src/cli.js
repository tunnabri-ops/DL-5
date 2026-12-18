#!/usr/bin/env node
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {
  JobStore,
  formatBytes,
  formatDuration,
  etaSeconds,
  parseRate,
  sha256File,
  summarizeJobs,
} = require('./core');
const { probe, download, runQueue } = require('./engine');
const { serve } = require('./server');
const { runMcp } = require('./mcp');

const HELP = `DL-5 — segmented downloads with crash-safe resume

Usage:
  node src/cli.js get <url> [--dir <folder>] [--name <file>] [--connections 8]
                            [--rate 2MB/s] [--sha256 <hex>] [--force]
  node src/cli.js probe <url>
  node src/cli.js add <url> [--dir <folder>] [--connections 8] [--priority 1]
  node src/cli.js list [--home <folder>]
  node src/cli.js run [--jobs 2] [--rate 2MB/s] [--home <folder>]
  node src/cli.js remove <job-id> [--home <folder>]
  node src/cli.js checksum <file>
  node src/cli.js serve [--port 5175] [--home <folder>]
  node src/cli.js demo
  node src/cli.js mcp [--home <folder>]

The queue lives in ./.dl5 unless --home says otherwise. Downloads land in
the current folder unless --dir says otherwise.`;

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      if (key === 'force') flags.force = true;
      else { flags[key] = argv[i + 1]; i += 1; }
    } else positional.push(arg);
  }
  return { positional, flags };
}

function progressLine({ downloaded, size, bytesPerSecond, filename }) {
  const percent = size ? `${Math.min(100, Math.floor((downloaded / size) * 100))}%` : '  ?%';
  const eta = size ? formatDuration(etaSeconds(size - downloaded, bytesPerSecond)) : 'unknown';
  process.stderr.write(
    `\r${filename}  ${percent}  ${formatBytes(downloaded)}${size ? ` / ${formatBytes(size)}` : ''}` +
    `  ${formatBytes(Math.round(bytesPerSecond))}/s  ETA ${eta}   `,
  );
}

async function demo() {
  const payload = crypto.randomBytes(1024 * 1024);
  const expected = crypto.createHash('sha256').update(payload).digest('hex');
  const server = http.createServer((request, response) => {
    const range = /bytes=(\d+)-(\d*)/.exec(request.headers.range || '');
    if (request.method === 'HEAD') {
      response.writeHead(200, { 'content-length': payload.length, 'accept-ranges': 'bytes' });
      response.end();
    } else if (range) {
      const start = Number(range[1]);
      const end = range[2] ? Number(range[2]) : payload.length - 1;
      response.writeHead(206, {
        'content-range': `bytes ${start}-${end}/${payload.length}`,
        'content-length': end - start + 1,
        'accept-ranges': 'bytes',
      });
      response.end(payload.subarray(start, end + 1));
    } else {
      response.writeHead(200, { 'content-length': payload.length, 'accept-ranges': 'bytes' });
      response.end(payload);
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dl5-demo-'));
  try {
    const done = await download(
      {
        url: `http://127.0.0.1:${server.address().port}/demo.bin`,
        filename: 'demo.bin',
        directory,
        connections: 4,
        sha256: expected,
      },
      { onProgress: progressLine },
    );
    process.stderr.write('\n');
    console.log(`Downloaded ${formatBytes(done.size)} over 4 connections to ${done.path}`);
    console.log(`SHA-256 verified: ${done.sha256}`);
  } finally {
    server.close();
  }
}

async function main(argv) {
  const [command, ...rest] = argv;
  const { positional, flags } = parseArgs(rest);
  const home = flags.home ? path.resolve(flags.home) : path.join(process.cwd(), '.dl5');
  const store = new JobStore(home);

  switch (command) {
    case 'get': {
      if (!positional[0]) throw new Error('get needs a URL');
      const done = await download(
        {
          url: positional[0],
          filename: flags.name,
          directory: flags.dir ? path.resolve(flags.dir) : process.cwd(),
          connections: Number(flags.connections) || 8,
          sha256: flags.sha256,
        },
        { force: Boolean(flags.force), rateLimitBps: parseRate(flags.rate), onProgress: progressLine },
      );
      process.stderr.write('\n');
      console.log(`${done.path}  (${formatBytes(done.size)}, sha256 ${done.sha256})`);
      break;
    }
    case 'probe': {
      if (!positional[0]) throw new Error('probe needs a URL');
      const info = await probe(positional[0]);
      if (info.response && info.response.body) await info.response.body.cancel().catch(() => {});
      console.log(JSON.stringify({
        url: info.url,
        filename: info.filename,
        size: info.size,
        sizeHuman: formatBytes(info.size),
        rangeSupported: info.rangeSupported,
        contentType: info.contentType,
      }, null, 2));
      break;
    }
    case 'add': {
      if (!positional[0]) throw new Error('add needs a URL');
      const job = store.add({
        url: positional[0],
        filename: flags.name,
        directory: flags.dir ? path.resolve(flags.dir) : process.cwd(),
        connections: Number(flags.connections) || 8,
        priority: Number(flags.priority) || 0,
        sha256: flags.sha256,
      });
      console.log(`Queued ${job.id}  ${job.filename}  (${job.connections} connections)`);
      break;
    }
    case 'list': {
      const jobs = store.load();
      if (!jobs.length) { console.log('Queue is empty.'); break; }
      for (const job of jobs) {
        const size = job.size ? ` ${formatBytes(job.downloaded || 0)} / ${formatBytes(job.size)}` : '';
        console.log(`${job.id}  ${job.status.padEnd(11)} ${job.filename}${size}${job.error ? `  — ${job.error}` : ''}`);
      }
      const summary = summarizeJobs(jobs);
      console.log(`\n${summary.total} job(s), ${formatBytes(summary.downloadedBytes)} of ${formatBytes(summary.sizeBytes)} known size`);
      break;
    }
    case 'run': {
      const results = await runQueue(store.load(), {
        concurrency: Number(flags.jobs) || 1,
        rateLimitBps: parseRate(flags.rate),
        onProgress: progressLine,
        onJob: (job, error, done) => {
          process.stderr.write('\n');
          if (error) {
            store.update(job.id, { status: error.code === 'DL5_PAUSED' ? 'paused' : 'error', error: error.message });
            console.log(`${job.filename}: ${error.message}`);
          } else {
            store.update(job.id, { status: 'done', size: done.size, downloaded: done.size, sha256Actual: done.sha256, error: null });
            console.log(`${job.filename}: done (${formatBytes(done.size)})`);
          }
        },
      });
      if (!results.length) console.log('Nothing queued.');
      if (results.some((result) => !result.ok)) process.exitCode = 1;
      break;
    }
    case 'remove': {
      if (!positional[0]) throw new Error('remove needs a job id');
      console.log(store.remove(positional[0]) ? 'Removed.' : 'No such job.');
      break;
    }
    case 'checksum': {
      if (!positional[0]) throw new Error('checksum needs a file');
      console.log(`${await sha256File(positional[0])}  ${positional[0]}`);
      break;
    }
    case 'serve': {
      const port = Number(flags.port) || 5175;
      await serve({ port, home });
      console.log(`DL-5 studio at http://127.0.0.1:${port}  (this machine only)`);
      break;
    }
    case 'demo':
      await demo();
      break;
    case 'mcp':
      runMcp(home);
      break;
    case undefined:
    case 'help':
    case '--help':
      console.log(HELP);
      break;
    default:
      console.error(`unknown command: ${command}\n\n${HELP}`);
      process.exitCode = 1;
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write('\n');
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { parseArgs, HELP };
