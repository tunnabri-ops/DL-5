'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  planSegments,
  filenameFromDisposition,
  filenameFromUrl,
  validateUrl,
  normalizeSha256,
  sortQueue,
} = require('./core');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class RateLimiter {
  constructor(bytesPerSecond) {
    this.rate = bytesPerSecond || 0;
    this.nextSlot = 0;
    this.chain = Promise.resolve();
  }

  take(bytes) {
    if (!this.rate) return Promise.resolve();
    const run = async () => {
      const now = Date.now();
      const start = Math.max(now, this.nextSlot);
      this.nextSlot = start + (bytes / this.rate) * 1000;
      if (start > now) await sleep(start - now);
    };
    this.chain = this.chain.then(run, run);
    return this.chain;
  }
}

async function probe(url, fetchImpl = fetch, signal) {
  const clean = validateUrl(url);
  let head = null;
  try {
    head = await fetchImpl(clean, { method: 'HEAD', signal, redirect: 'follow' });
  } catch (error) {
    if (signal && signal.aborted) throw error;
  }
  if (head && head.ok) {
    const length = Number(head.headers.get('content-length'));
    if (Number.isSafeInteger(length) && length >= 0) {
      return {
        url: head.url || clean,
        size: length,
        rangeSupported: /bytes/i.test(head.headers.get('accept-ranges') || ''),
        filename: filenameFromDisposition(head.headers.get('content-disposition')) || filenameFromUrl(clean),
        contentType: head.headers.get('content-type') || null,
      };
    }
  }
  const ranged = await fetchImpl(clean, {
    headers: { Range: 'bytes=0-0' },
    signal,
    redirect: 'follow',
  });
  if (!ranged.ok && ranged.status !== 206) {
    throw new Error(`probe failed: HTTP ${ranged.status}`);
  }
  const filename = filenameFromDisposition(ranged.headers.get('content-disposition')) || filenameFromUrl(clean);
  if (ranged.status === 206) {
    const match = /bytes\s+0-0\/(\d+)/i.exec(ranged.headers.get('content-range') || '');
    if (ranged.body) await ranged.body.cancel().catch(() => {});
    return {
      url: ranged.url || clean,
      size: match ? Number(match[1]) : null,
      rangeSupported: Boolean(match),
      filename,
      contentType: ranged.headers.get('content-type') || null,
    };
  }
  // The server ignored the range request. Hand the live response to the
  // single-stream path so the bytes already on the wire are not wasted.
  const length = Number(ranged.headers.get('content-length'));
  return {
    url: ranged.url || clean,
    size: Number.isSafeInteger(length) ? length : null,
    rangeSupported: false,
    filename,
    contentType: ranged.headers.get('content-type') || null,
    response: ranged,
  };
}

function partsDirectory(outputFile) {
  return `${outputFile}.dl5-parts`;
}

function segmentFile(partsDir, index) {
  return path.join(partsDir, `seg-${String(index).padStart(3, '0')}.part`);
}

function fileSize(file) {
  try { return fs.statSync(file).size; } catch { return 0; }
}

async function writeStream(body, file, { append, limiter, onBytes, signal }) {
  const handle = await fs.promises.open(file, append ? 'a' : 'w');
  let written = 0;
  try {
    for await (const chunk of body) {
      if (signal && signal.aborted) throw abortError();
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      await limiter.take(buffer.length);
      await handle.write(buffer);
      written += buffer.length;
      if (onBytes) onBytes(buffer.length);
    }
  } finally {
    await handle.close();
  }
  return written;
}

function abortError() {
  const error = new Error('download paused');
  error.name = 'AbortError';
  error.code = 'DL5_PAUSED';
  return error;
}

async function downloadSegment({ url, segment, file, fetchImpl, limiter, retries, retryDelayMs, onBytes, signal }) {
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (signal && signal.aborted) throw abortError();
    const have = Math.min(fileSize(file), segment.length);
    if (have >= segment.length) return;
    try {
      const response = await fetchImpl(url, {
        headers: { Range: `bytes=${segment.start + have}-${segment.end}` },
        signal,
        redirect: 'follow',
      });
      if (response.status !== 206) {
        if (response.body) await response.body.cancel().catch(() => {});
        throw new Error(`server answered HTTP ${response.status} to a range request`);
      }
      const range = /bytes\s+(\d+)-(\d+)\/(\d+)/i.exec(response.headers.get('content-range') || '');
      if (!range || Number(range[1]) !== segment.start + have) {
        if (response.body) await response.body.cancel().catch(() => {});
        throw new Error('server returned the wrong byte range');
      }
      await writeStream(response.body, file, { append: have > 0, limiter, onBytes, signal });
      if (fileSize(file) < segment.length) throw new Error('connection closed before the segment finished');
      if (fileSize(file) > segment.length) throw new Error('server sent more bytes than the segment holds');
      return;
    } catch (error) {
      if ((signal && signal.aborted) || error.code === 'DL5_PAUSED') throw abortError();
      lastError = error;
      if (attempt < retries && retryDelayMs > 0) await sleep(retryDelayMs * (attempt + 1));
    }
  }
  throw lastError || new Error('segment download failed');
}

async function assemble(segments, partsDir, outputFile) {
  const temp = `${outputFile}.dl5-assembled`;
  const hash = crypto.createHash('sha256');
  const out = fs.createWriteStream(temp);
  let total = 0;
  try {
    for (const segment of segments) {
      const file = segmentFile(partsDir, segment.index);
      for await (const chunk of fs.createReadStream(file)) {
        hash.update(chunk);
        total += chunk.length;
        if (!out.write(chunk)) await new Promise((resolve) => out.once('drain', resolve));
      }
    }
    await new Promise((resolve, reject) => out.end((error) => (error ? reject(error) : resolve())));
  } catch (error) {
    out.destroy();
    fs.rmSync(temp, { force: true });
    throw error;
  }
  return { temp, total, sha256: hash.digest('hex') };
}

async function download(job, options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const retries = options.retries === undefined ? 3 : options.retries;
  const retryDelayMs = options.retryDelayMs === undefined ? 500 : options.retryDelayMs;
  const limiter = new RateLimiter(options.rateLimitBps || 0);
  const url = validateUrl(job.url);
  const directory = path.resolve(job.directory || process.cwd());
  fs.mkdirSync(directory, { recursive: true });
  const expectedSha = normalizeSha256(job.sha256);

  const info = await probe(url, fetchImpl, options.signal);
  const filename = job.filename || info.filename;
  const outputFile = path.join(directory, filename);
  if (fs.existsSync(outputFile) && !options.force) {
    if (info.response && info.response.body) await info.response.body.cancel().catch(() => {});
    throw new Error(`${filename} already exists (use --force to replace it)`);
  }

  const startedAt = Date.now();
  let downloaded = 0;
  const report = () => {
    if (!options.onProgress) return;
    const elapsed = Math.max(0.001, (Date.now() - startedAt) / 1000);
    options.onProgress({
      downloaded,
      size: info.size,
      bytesPerSecond: downloaded / elapsed,
      filename,
    });
  };
  const onBytes = (count) => { downloaded += count; report(); };

  let result;
  if (info.rangeSupported && info.size !== null && info.size > 0) {
    const segments = planSegments(info.size, job.connections || 8, options.minSegment);
    const partsDir = partsDirectory(outputFile);
    fs.mkdirSync(partsDir, { recursive: true });
    const manifestFile = path.join(partsDir, 'manifest.json');
    let manifest = null;
    try { manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')); } catch { /* fresh start */ }
    if (manifest && (manifest.url !== url || manifest.size !== info.size ||
        JSON.stringify(manifest.segments) !== JSON.stringify(segments))) {
      throw new Error(
        `leftover parts in ${partsDir} belong to a different file or layout; ` +
        'delete that folder to start again',
      );
    }
    if (!manifest) {
      fs.writeFileSync(manifestFile, `${JSON.stringify({ url, size: info.size, segments }, null, 2)}\n`);
    }
    downloaded = segments.reduce(
      (sum, segment) => sum + Math.min(fileSize(segmentFile(partsDir, segment.index)), segment.length),
      0,
    );
    report();
    await Promise.all(segments.map((segment) => downloadSegment({
      url,
      segment,
      file: segmentFile(partsDir, segment.index),
      fetchImpl,
      limiter,
      retries,
      retryDelayMs,
      onBytes,
      signal: options.signal,
    })));
    result = await assemble(segments, partsDir, outputFile);
    if (result.total !== info.size) {
      fs.rmSync(result.temp, { force: true });
      throw new Error(`assembled ${result.total} bytes, expected ${info.size}; parts kept in ${partsDir}`);
    }
    if (expectedSha && result.sha256 !== expectedSha) {
      fs.rmSync(result.temp, { force: true });
      throw new Error(`sha256 mismatch: got ${result.sha256}, expected ${expectedSha}; parts kept in ${partsDir}`);
    }
    fs.renameSync(result.temp, outputFile);
    fs.rmSync(partsDir, { recursive: true, force: true });
  } else if (info.size === 0) {
    if (info.response && info.response.body) await info.response.body.cancel().catch(() => {});
    fs.writeFileSync(outputFile, '');
    result = { total: 0, sha256: crypto.createHash('sha256').digest('hex') };
    if (expectedSha && result.sha256 !== expectedSha) {
      fs.rmSync(outputFile, { force: true });
      throw new Error(`sha256 mismatch: got ${result.sha256}, expected ${expectedSha}`);
    }
  } else {
    // No range support (or unknown length): one stream, restarted cleanly
    // if the server will not resume. The .part file survives a pause, and
    // a later run asks for the remaining bytes first.
    const partFile = `${outputFile}.dl5-part`;
    let response = info.response || null;
    let append = false;
    const have = fileSize(partFile);
    if (!response && have > 0) {
      const resumed = await fetchImpl(url, {
        headers: { Range: `bytes=${have}-` },
        signal: options.signal,
        redirect: 'follow',
      });
      if (resumed.status === 206) {
        response = resumed;
        append = true;
        downloaded = have;
      } else if (resumed.ok) {
        response = resumed;
      } else {
        throw new Error(`download failed: HTTP ${resumed.status}`);
      }
    }
    if (!response) {
      response = await fetchImpl(url, { signal: options.signal, redirect: 'follow' });
      if (!response.ok) throw new Error(`download failed: HTTP ${response.status}`);
    }
    report();
    await writeStream(response.body, partFile, { append, limiter, onBytes, signal: options.signal });
    const total = fileSize(partFile);
    if (info.size !== null && total !== info.size) {
      throw new Error(`received ${total} bytes, expected ${info.size}; partial file kept at ${partFile}`);
    }
    const { sha256File } = require('./core');
    const digest = await sha256File(partFile);
    if (expectedSha && digest !== expectedSha) {
      throw new Error(`sha256 mismatch: got ${digest}, expected ${expectedSha}; partial file kept at ${partFile}`);
    }
    fs.renameSync(partFile, outputFile);
    result = { total, sha256: digest };
  }

  report();
  return {
    filename,
    path: outputFile,
    size: result.total,
    sha256: result.sha256,
    rangeSupported: info.rangeSupported,
    seconds: (Date.now() - startedAt) / 1000,
  };
}

async function runQueue(jobs, options = {}) {
  const concurrency = Math.max(1, Math.floor(options.concurrency) || 1);
  const pending = sortQueue(jobs.filter((job) => job.status === 'queued' || job.status === 'paused' || job.status === 'error'));
  const results = [];
  let cursor = 0;
  async function worker() {
    while (cursor < pending.length) {
      const job = pending[cursor];
      cursor += 1;
      try {
        const done = await download(job, options);
        results.push({ id: job.id, ok: true, ...done });
        if (options.onJob) options.onJob(job, null, done);
      } catch (error) {
        results.push({ id: job.id, ok: false, error: error.message, code: error.code || null });
        if (options.onJob) options.onJob(job, error, null);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, pending.length || 1) }, worker));
  return results;
}

module.exports = { probe, download, runQueue, RateLimiter, partsDirectory, segmentFile };
