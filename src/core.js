'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const MAX_CONNECTIONS = 32;
const DEFAULT_MIN_SEGMENT = 256 * 1024;

function planSegments(size, connections = 8, minSegment = DEFAULT_MIN_SEGMENT) {
  if (!Number.isSafeInteger(size) || size < 0) throw new Error('size must be a non-negative integer');
  if (size === 0) return [];
  const wanted = Math.max(1, Math.min(MAX_CONNECTIONS, Math.floor(connections) || 1));
  const bySize = Math.max(1, Math.floor(size / Math.max(1, minSegment)));
  const count = Math.min(wanted, bySize, size);
  const base = Math.floor(size / count);
  const extra = size % count;
  const segments = [];
  let start = 0;
  for (let i = 0; i < count; i += 1) {
    const length = base + (i < extra ? 1 : 0);
    segments.push({ index: i, start, end: start + length - 1, length });
    start += length;
  }
  return segments;
}

function sanitizeFilename(name) {
  let cleaned = String(name || '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/^\.+/, '')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') cleaned = 'download.bin';
  if (cleaned.length > 180) {
    const ext = path.extname(cleaned).slice(0, 20);
    cleaned = cleaned.slice(0, 180 - ext.length) + ext;
  }
  return cleaned;
}

function filenameFromDisposition(header) {
  if (!header) return null;
  const encoded = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(header);
  if (encoded) {
    try { return sanitizeFilename(decodeURIComponent(encoded[1].trim().replace(/^"|"$/g, ''))); } catch { /* fall through */ }
  }
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(header);
  return plain ? sanitizeFilename(plain[1]) : null;
}

function filenameFromUrl(url) {
  try {
    const parsed = new URL(url);
    const last = parsed.pathname.split('/').filter(Boolean).pop();
    if (last) return sanitizeFilename(decodeURIComponent(last));
  } catch { /* caller validates the URL separately */ }
  return 'download.bin';
}

function validateUrl(url) {
  let parsed;
  try { parsed = new URL(url); } catch { throw new Error(`not a valid URL: ${url}`); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`only http and https URLs are supported: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('URLs with embedded credentials are refused, so secrets never land in the queue file');
  }
  return parsed.toString();
}

function parseRate(text) {
  if (text === undefined || text === null || text === '' || text === 0) return 0;
  if (typeof text === 'number') {
    if (!Number.isFinite(text) || text < 0) throw new Error(`invalid rate: ${text}`);
    return Math.floor(text);
  }
  const match = /^\s*([\d.]+)\s*(b|kb|mb|gb|kib|mib|gib)?(?:\/s)?\s*$/i.exec(String(text));
  if (!match) throw new Error(`invalid rate: ${text} (try 500KB/s or 2MB/s)`);
  const units = { b: 1, kb: 1000, mb: 1000 ** 2, gb: 1000 ** 3, kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3 };
  return Math.floor(parseFloat(match[1]) * units[(match[2] || 'b').toLowerCase()]);
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes === null || bytes === undefined) return 'unknown';
  if (bytes < 1000) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 'B';
  for (const next of units) {
    if (value < 1000) break;
    value /= 1000;
    unit = next;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${unit}`;
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds === null || seconds === undefined) return 'unknown';
  const total = Math.max(0, Math.round(seconds));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes}m ${total % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function etaSeconds(remainingBytes, bytesPerSecond) {
  if (!bytesPerSecond || bytesPerSecond <= 0 || remainingBytes < 0) return null;
  return remainingBytes / bytesPerSecond;
}

function uniqueFilename(name, taken) {
  const clean = sanitizeFilename(name);
  const set = new Set([...taken].map((item) => String(item).toLowerCase()));
  if (!set.has(clean.toLowerCase())) return clean;
  const ext = path.extname(clean);
  const stem = ext ? clean.slice(0, -ext.length) : clean;
  for (let i = 1; ; i += 1) {
    const candidate = `${stem} (${i})${ext}`;
    if (!set.has(candidate.toLowerCase())) return candidate;
  }
}

function sortQueue(jobs) {
  return [...jobs].sort((a, b) =>
    (b.priority || 0) - (a.priority || 0) ||
    String(a.createdAt).localeCompare(String(b.createdAt)));
}

function summarizeJobs(jobs) {
  const summary = { total: jobs.length, byStatus: {}, sizeBytes: 0, downloadedBytes: 0 };
  for (const job of jobs) {
    summary.byStatus[job.status] = (summary.byStatus[job.status] || 0) + 1;
    if (Number.isFinite(job.size)) summary.sizeBytes += job.size;
    if (Number.isFinite(job.downloaded)) summary.downloadedBytes += job.downloaded;
  }
  summary.percent = summary.sizeBytes > 0
    ? Math.min(100, Math.round((summary.downloadedBytes / summary.sizeBytes) * 1000) / 10)
    : null;
  return summary;
}

function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function normalizeSha256(value) {
  if (!value) return null;
  const cleaned = String(value).trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleaned)) throw new Error('sha256 must be 64 hex characters');
  return cleaned;
}

class JobStore {
  constructor(home) {
    this.home = home;
    this.file = path.join(home, 'jobs.json');
  }

  load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return Array.isArray(parsed.jobs) ? parsed.jobs : [];
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw new Error(`cannot read ${this.file}: ${error.message}`);
    }
  }

  save(jobs) {
    fs.mkdirSync(this.home, { recursive: true });
    const temp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify({ jobs }, null, 2)}\n`);
    fs.renameSync(temp, this.file);
  }

  add(input) {
    const url = validateUrl(input.url);
    const jobs = this.load();
    const filename = uniqueFilename(
      input.filename || filenameFromUrl(url),
      jobs.map((job) => job.filename),
    );
    const job = {
      id: crypto.randomBytes(6).toString('hex'),
      url,
      filename,
      directory: path.resolve(input.directory || process.cwd()),
      connections: Math.max(1, Math.min(MAX_CONNECTIONS, Math.floor(input.connections) || 8)),
      priority: Math.floor(input.priority) || 0,
      sha256: normalizeSha256(input.sha256),
      status: 'queued',
      size: null,
      downloaded: 0,
      error: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    jobs.push(job);
    this.save(jobs);
    return job;
  }

  update(id, patch) {
    const jobs = this.load();
    const job = jobs.find((item) => item.id === id);
    if (!job) return null;
    Object.assign(job, patch, { updatedAt: new Date().toISOString() });
    this.save(jobs);
    return job;
  }

  remove(id) {
    const jobs = this.load();
    const next = jobs.filter((job) => job.id !== id);
    if (next.length === jobs.length) return false;
    this.save(next);
    return true;
  }
}

module.exports = {
  MAX_CONNECTIONS,
  DEFAULT_MIN_SEGMENT,
  planSegments,
  sanitizeFilename,
  filenameFromDisposition,
  filenameFromUrl,
  validateUrl,
  parseRate,
  formatBytes,
  formatDuration,
  etaSeconds,
  uniqueFilename,
  sortQueue,
  summarizeJobs,
  sha256Buffer,
  sha256File,
  normalizeSha256,
  JobStore,
};
