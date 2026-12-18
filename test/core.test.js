'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  planSegments,
  sanitizeFilename,
  filenameFromDisposition,
  filenameFromUrl,
  validateUrl,
  parseRate,
  formatBytes,
  formatDuration,
  uniqueFilename,
  sortQueue,
  summarizeJobs,
  sha256Buffer,
  JobStore,
} = require('../src/core');
const { probe, download, runQueue, partsDirectory, segmentFile } = require('../src/engine');
const { createServer } = require('../src/server');
const { TOOLS, callTool } = require('../src/mcp');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dl5-test-'));
}

// A small file server with honest Range support, plus knobs for the
// failure modes the engine has to survive.
function fileServer(payload, options = {}) {
  const state = { rangeRequests: 0, bytesServed: 0, failuresLeft: options.failures || 0 };
  const server = http.createServer((request, response) => {
    if (options.slow && request.method === 'GET') {
      // Drip the body so a pause can land mid-download.
      response.writeHead(206, {
        'content-range': `bytes 0-${payload.length - 1}/${payload.length}`,
        'content-length': payload.length,
        'accept-ranges': 'bytes',
      });
      let offset = 0;
      const timer = setInterval(() => {
        if (offset >= payload.length) { clearInterval(timer); response.end(); return; }
        response.write(payload.subarray(offset, offset + 4096));
        offset += 4096;
      }, 15);
      request.on('close', () => clearInterval(timer));
      return;
    }
    if (request.method === 'HEAD') {
      if (options.noRange) {
        response.writeHead(200, { 'content-length': payload.length });
      } else {
        response.writeHead(200, { 'content-length': payload.length, 'accept-ranges': 'bytes' });
      }
      response.end();
      return;
    }
    if (state.failuresLeft > 0 && request.headers.range) {
      state.failuresLeft -= 1;
      response.writeHead(500);
      response.end('try again');
      return;
    }
    const range = /bytes=(\d+)-(\d*)/.exec(request.headers.range || '');
    if (range && !options.noRange) {
      const start = Number(range[1]);
      const end = range[2] ? Math.min(Number(range[2]), payload.length - 1) : payload.length - 1;
      state.rangeRequests += 1;
      state.bytesServed += end - start + 1;
      response.writeHead(206, {
        'content-range': `bytes ${start}-${end}/${payload.length}`,
        'content-length': end - start + 1,
        'accept-ranges': 'bytes',
      });
      response.end(payload.subarray(start, end + 1));
      return;
    }
    state.bytesServed += payload.length;
    response.writeHead(200, { 'content-length': payload.length });
    response.end(payload);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      server,
      state,
      url: `http://127.0.0.1:${server.address().port}/file.bin`,
    }));
  });
}

test('planSegments covers the file exactly with no gaps', () => {
  const segments = planSegments(1000003, 8, 1024);
  assert.equal(segments.length, 8);
  assert.equal(segments[0].start, 0);
  assert.equal(segments.at(-1).end, 1000002);
  for (let i = 1; i < segments.length; i += 1) {
    assert.equal(segments[i].start, segments[i - 1].end + 1);
  }
  assert.equal(segments.reduce((sum, s) => sum + s.length, 0), 1000003);
});

test('planSegments respects the minimum segment size and the 32 cap', () => {
  assert.equal(planSegments(1000, 8).length, 1);
  assert.equal(planSegments(64 * 1024 * 1024, 100).length, 32);
  assert.deepEqual(planSegments(0, 8), []);
  assert.throws(() => planSegments(-1, 8), /non-negative/);
});

test('sanitizeFilename strips paths and hostile characters', () => {
  assert.equal(sanitizeFilename('../../etc/passwd'), '_.._etc_passwd');
  assert.equal(sanitizeFilename('a/b\\c:d*e?f"g<h>i|j.txt'), 'a_b_c_d_e_f_g_h_i_j.txt');
  assert.equal(sanitizeFilename('...'), 'download.bin');
  assert.equal(sanitizeFilename(''), 'download.bin');
});

test('filename comes from Content-Disposition, including UTF-8 form', () => {
  assert.equal(filenameFromDisposition('attachment; filename="report.pdf"'), 'report.pdf');
  assert.equal(
    filenameFromDisposition("attachment; filename*=UTF-8''%E0%A6%AC%E0%A6%BE%E0%A6%82%E0%A6%B2%E0%A6%BE.txt"),
    'বাংলা.txt',
  );
  assert.equal(filenameFromUrl('https://example.com/a/b%20c.zip?x=1'), 'b c.zip');
  assert.equal(filenameFromUrl('https://example.com/'), 'download.bin');
});

test('validateUrl refuses non-http schemes and embedded credentials', () => {
  assert.equal(validateUrl('https://example.com/f.zip'), 'https://example.com/f.zip');
  assert.throws(() => validateUrl('ftp://example.com/f'), /only http/);
  assert.throws(() => validateUrl('https://user:secret@example.com/f'), /credentials/);
  assert.throws(() => validateUrl('not a url'), /not a valid URL/);
});

test('parseRate understands human rates', () => {
  assert.equal(parseRate('2MB/s'), 2000000);
  assert.equal(parseRate('500KB/s'), 500000);
  assert.equal(parseRate('1MiB/s'), 1048576);
  assert.equal(parseRate(''), 0);
  assert.throws(() => parseRate('fast'), /invalid rate/);
});

test('formatBytes and formatDuration stay readable', () => {
  assert.equal(formatBytes(999), '999 B');
  assert.equal(formatBytes(1500), '1.5 KB');
  assert.equal(formatBytes(2500000), '2.5 MB');
  assert.equal(formatBytes(null), 'unknown');
  assert.equal(formatDuration(45), '45s');
  assert.equal(formatDuration(125), '2m 5s');
  assert.equal(formatDuration(3725), '1h 2m');
});

test('uniqueFilename suffixes instead of colliding', () => {
  assert.equal(uniqueFilename('a.zip', []), 'a.zip');
  assert.equal(uniqueFilename('a.zip', ['a.zip']), 'a (1).zip');
  assert.equal(uniqueFilename('a.zip', ['A.ZIP', 'a (1).zip']), 'a (2).zip');
});

test('queue sorts by priority, then age; summary counts honestly', () => {
  const jobs = [
    { id: '1', priority: 0, createdAt: '2026-01-01', status: 'queued', size: 100, downloaded: 10 },
    { id: '2', priority: 5, createdAt: '2026-01-02', status: 'done', size: 100, downloaded: 100 },
    { id: '3', priority: 0, createdAt: '2025-12-31', status: 'queued', size: null, downloaded: 0 },
  ];
  assert.deepEqual(sortQueue(jobs).map((job) => job.id), ['2', '3', '1']);
  const summary = summarizeJobs(jobs);
  assert.equal(summary.total, 3);
  assert.deepEqual(summary.byStatus, { queued: 2, done: 1 });
  assert.equal(summary.percent, 55);
});

test('probe reports size, range support and filename', async (t) => {
  const payload = crypto.randomBytes(5000);
  const { server, url } = await fileServer(payload);
  t.after(() => server.close());
  const info = await probe(url);
  assert.equal(info.size, 5000);
  assert.equal(info.rangeSupported, true);
  assert.equal(info.filename, 'file.bin');
});

test('segmented download reassembles the exact bytes', async (t) => {
  const payload = crypto.randomBytes(1024 * 1024 + 123);
  const { server, url, state } = await fileServer(payload);
  t.after(() => server.close());
  const directory = tempDir();
  const done = await download(
    { url, filename: 'file.bin', directory, connections: 4, sha256: sha256Buffer(payload) },
    { minSegment: 64 * 1024 },
  );
  assert.deepEqual(fs.readFileSync(done.path), payload);
  assert.equal(done.sha256, sha256Buffer(payload));
  assert.ok(state.rangeRequests >= 4, `expected parallel range requests, saw ${state.rangeRequests}`);
  assert.equal(fs.existsSync(partsDirectory(done.path)), false, 'parts are cleaned up');
});

test('resume reuses finished segment bytes instead of refetching them', async (t) => {
  const payload = crypto.randomBytes(512 * 1024);
  const { server, url, state } = await fileServer(payload);
  t.after(() => server.close());
  const directory = tempDir();
  const output = path.join(directory, 'file.bin');
  const segments = planSegments(payload.length, 4, 64 * 1024);
  const partsDir = partsDirectory(output);
  fs.mkdirSync(partsDir, { recursive: true });
  fs.writeFileSync(path.join(partsDir, 'manifest.json'), JSON.stringify({ url, size: payload.length, segments }));
  // Segment 0 complete, segment 1 half done, the rest missing.
  fs.writeFileSync(segmentFile(partsDir, 0), payload.subarray(segments[0].start, segments[0].end + 1));
  const half = Math.floor(segments[1].length / 2);
  fs.writeFileSync(segmentFile(partsDir, 1), payload.subarray(segments[1].start, segments[1].start + half));

  const done = await download(
    { url, filename: 'file.bin', directory, connections: 4 },
    { minSegment: 64 * 1024 },
  );
  assert.deepEqual(fs.readFileSync(done.path), payload);
  assert.ok(
    state.bytesServed < payload.length - segments[0].length,
    `resume served ${state.bytesServed} of ${payload.length} bytes`,
  );
});

test('leftover parts from a different file are refused, not merged', async (t) => {
  const payload = crypto.randomBytes(256 * 1024);
  const { server, url } = await fileServer(payload);
  t.after(() => server.close());
  const directory = tempDir();
  const partsDir = partsDirectory(path.join(directory, 'file.bin'));
  fs.mkdirSync(partsDir, { recursive: true });
  fs.writeFileSync(path.join(partsDir, 'manifest.json'), JSON.stringify({
    url: 'https://example.com/other.bin',
    size: 999,
    segments: planSegments(999, 1),
  }));
  await assert.rejects(
    download({ url, filename: 'file.bin', directory, connections: 2 }, { minSegment: 64 * 1024 }),
    /different file or layout/,
  );
});

test('servers without range support still download in one stream', async (t) => {
  const payload = crypto.randomBytes(200000);
  const { server, url } = await fileServer(payload, { noRange: true });
  t.after(() => server.close());
  const directory = tempDir();
  const done = await download({ url, filename: 'file.bin', directory, connections: 8 });
  assert.deepEqual(fs.readFileSync(done.path), payload);
  assert.equal(done.rangeSupported, false);
});

test('a checksum mismatch produces no final file and keeps the parts', async (t) => {
  const payload = crypto.randomBytes(256 * 1024);
  const { server, url } = await fileServer(payload);
  t.after(() => server.close());
  const directory = tempDir();
  await assert.rejects(
    download(
      { url, filename: 'file.bin', directory, connections: 2, sha256: '0'.repeat(64) },
      { minSegment: 64 * 1024 },
    ),
    /sha256 mismatch/,
  );
  assert.equal(fs.existsSync(path.join(directory, 'file.bin')), false);
  assert.equal(fs.existsSync(partsDirectory(path.join(directory, 'file.bin'))), true);
});

test('existing files are never overwritten without force', async (t) => {
  const payload = crypto.randomBytes(1000);
  const { server, url } = await fileServer(payload);
  t.after(() => server.close());
  const directory = tempDir();
  fs.writeFileSync(path.join(directory, 'file.bin'), 'mine');
  await assert.rejects(
    download({ url, filename: 'file.bin', directory, connections: 1 }),
    /already exists/,
  );
  assert.equal(fs.readFileSync(path.join(directory, 'file.bin'), 'utf8'), 'mine');
  const done = await download({ url, filename: 'file.bin', directory, connections: 1 }, { force: true });
  assert.deepEqual(fs.readFileSync(done.path), payload);
});

test('transient server errors are retried per segment', async (t) => {
  const payload = crypto.randomBytes(256 * 1024);
  const { server, url } = await fileServer(payload, { failures: 2 });
  t.after(() => server.close());
  const directory = tempDir();
  const done = await download(
    { url, filename: 'file.bin', directory, connections: 2 },
    { minSegment: 64 * 1024, retryDelayMs: 1 },
  );
  assert.deepEqual(fs.readFileSync(done.path), payload);
});

test('pausing keeps the parts and a later run finishes the file', async (t) => {
  const payload = crypto.randomBytes(512 * 1024);
  const slow = await fileServer(payload, { slow: true });
  const directory = tempDir();
  const controller = new AbortController();
  const attempt = download(
    { url: slow.url, filename: 'file.bin', directory, connections: 1 },
    { minSegment: 64 * 1024, signal: controller.signal },
  );
  setTimeout(() => controller.abort(), 60);
  await assert.rejects(attempt, /paused/);
  slow.server.close();
  assert.equal(fs.existsSync(partsDirectory(path.join(directory, 'file.bin'))), true);

  const fast = await fileServer(payload);
  t.after(() => fast.server.close());
  // Same path on a new port means a new URL, so the manifest guard would
  // refuse; point the manifest at the new URL the way a moved mirror would
  // be handled by hand, then resume.
  const manifestFile = path.join(partsDirectory(path.join(directory, 'file.bin')), 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  manifest.url = fast.url;
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  const done = await download(
    { url: fast.url, filename: 'file.bin', directory, connections: 1 },
    { minSegment: 64 * 1024 },
  );
  assert.deepEqual(fs.readFileSync(done.path), payload);
});

test('runQueue isolates failures and honours priority order', async (t) => {
  const payload = crypto.randomBytes(128 * 1024);
  const { server, url } = await fileServer(payload);
  t.after(() => server.close());
  const directory = tempDir();
  const order = [];
  const results = await runQueue([
    { id: 'low', url, filename: 'low.bin', directory, connections: 1, priority: 0, status: 'queued', createdAt: '2026-01-01' },
    { id: 'bad', url: 'http://127.0.0.1:1/nope.bin', filename: 'bad.bin', directory, connections: 1, priority: 9, status: 'queued', createdAt: '2026-01-01' },
    { id: 'high', url, filename: 'high.bin', directory, connections: 1, priority: 5, status: 'queued', createdAt: '2026-01-01' },
  ], { concurrency: 1, minSegment: 64 * 1024, retries: 0, onJob: (job) => order.push(job.id) });
  assert.deepEqual(order, ['bad', 'high', 'low']);
  assert.equal(results.filter((result) => result.ok).length, 2);
  assert.equal(results.find((result) => result.id === 'bad').ok, false);
});

test('JobStore persists, dedupes names and updates atomically', () => {
  const home = tempDir();
  const store = new JobStore(home);
  const first = store.add({ url: 'https://example.com/a.zip', directory: home });
  const second = store.add({ url: 'https://example.com/a.zip', directory: home });
  assert.equal(first.filename, 'a.zip');
  assert.equal(second.filename, 'a (1).zip');
  store.update(first.id, { status: 'done', size: 10, downloaded: 10 });
  const reloaded = new JobStore(home).load();
  assert.equal(reloaded.length, 2);
  assert.equal(reloaded[0].status, 'done');
  assert.equal(store.remove(second.id), true);
  assert.equal(store.remove('missing'), false);
  assert.throws(() => store.add({ url: 'https://u:p@example.com/x' }), /credentials/);
});

test('studio API queues, starts and finishes a download', async (t) => {
  const payload = crypto.randomBytes(128 * 1024);
  const files = await fileServer(payload);
  t.after(() => files.server.close());
  const home = tempDir();
  const directory = tempDir();
  const { server } = createServer({ home, directory });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  const page = await fetch(`${base}/`);
  assert.match(await page.text(), /DL-5/);

  const created = await fetch(`${base}/api/jobs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: files.url, connections: 2 }),
  });
  assert.equal(created.status, 201);
  const { job } = await created.json();

  const bad = await fetch(`${base}/api/jobs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'ftp://example.com/x' }),
  });
  assert.equal(bad.status, 400);

  await fetch(`${base}/api/jobs/${job.id}/start`, { method: 'POST' });
  let status = '';
  for (let i = 0; i < 50 && status !== 'done'; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const list = await (await fetch(`${base}/api/jobs`)).json();
    status = list.jobs[0].status;
  }
  assert.equal(status, 'done');
  assert.deepEqual(fs.readFileSync(path.join(directory, 'file.bin')), payload);

  const stats = await (await fetch(`${base}/api/stats`)).json();
  assert.equal(stats.byStatus.done, 1);
});

test('a rate limit actually slows the transfer down', async (t) => {
  const payload = crypto.randomBytes(512 * 1024);
  const { server, url } = await fileServer(payload);
  t.after(() => server.close());
  const directory = tempDir();
  const started = Date.now();
  const done = await download(
    { url, filename: 'file.bin', directory, connections: 4 },
    { minSegment: 64 * 1024, rateLimitBps: 1024 * 1024 },
  );
  const elapsed = Date.now() - started;
  assert.deepEqual(fs.readFileSync(done.path), payload);
  assert.ok(elapsed >= 250, `512 KB at 1 MB/s finished suspiciously fast: ${elapsed}ms`);
});

test('MCP tools plan, queue without downloading, and checksum', async () => {
  const home = tempDir();
  assert.ok(TOOLS.length >= 6);
  const plan = await callTool('plan_segments', { size: 1048576, connections: 4 }, home);
  assert.equal(plan.segments.length, 4);
  const added = await callTool('add_job', { url: 'https://example.com/big.iso', directory: home }, home);
  assert.equal(added.job.status, 'queued');
  const listed = await callTool('list_jobs', {}, home);
  assert.equal(listed.jobs.length, 1);
  const file = path.join(home, 'x.bin');
  fs.writeFileSync(file, 'hello');
  const sum = await callTool('checksum_file', { path: file }, home);
  assert.equal(sum.sha256, sha256Buffer(Buffer.from('hello')));
  assert.equal((await callTool('parse_rate', { rate: '2MB/s' }, home)).bytesPerSecond, 2000000);
  await assert.rejects(callTool('nope', {}, home), /unknown tool/);
});
