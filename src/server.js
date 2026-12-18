'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { JobStore, summarizeJobs } = require('./core');
const { download } = require('./engine');

function createServer({ home, directory } = {}) {
  const store = new JobStore(home || path.join(process.cwd(), '.dl5'));
  const running = new Map();
  const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

  function sendJson(response, status, value) {
    const body = JSON.stringify(value);
    response.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    response.end(body);
  }

  function readJson(request) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      request.on('data', (chunk) => {
        size += chunk.length;
        if (size > 64 * 1024) reject(new Error('request body too large'));
        else chunks.push(chunk);
      });
      request.on('end', () => {
        try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
        catch { reject(new Error('request body is not valid JSON')); }
      });
      request.on('error', reject);
    });
  }

  function start(job) {
    if (running.has(job.id)) return false;
    const controller = new AbortController();
    running.set(job.id, controller);
    store.update(job.id, { status: 'downloading', error: null });
    download(job, {
      signal: controller.signal,
      onProgress: ({ downloaded, size }) => store.update(job.id, { downloaded, size }),
    }).then((done) => {
      store.update(job.id, { status: 'done', size: done.size, downloaded: done.size, sha256Actual: done.sha256, error: null });
    }).catch((error) => {
      store.update(job.id, {
        status: error.code === 'DL5_PAUSED' ? 'paused' : 'error',
        error: error.code === 'DL5_PAUSED' ? null : error.message,
      });
    }).finally(() => running.delete(job.id));
    return true;
  }

  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    try {
      if (request.method === 'GET' && url.pathname === '/') {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        response.end(page);
        return;
      }
      if (request.method === 'GET' && url.pathname === '/api/jobs') {
        sendJson(response, 200, { jobs: store.load() });
        return;
      }
      if (request.method === 'GET' && url.pathname === '/api/stats') {
        sendJson(response, 200, summarizeJobs(store.load()));
        return;
      }
      if (request.method === 'POST' && url.pathname === '/api/jobs') {
        const body = await readJson(request);
        const job = store.add({
          url: body.url,
          filename: body.filename,
          directory: body.directory || directory || process.cwd(),
          connections: body.connections,
          priority: body.priority,
          sha256: body.sha256,
        });
        sendJson(response, 201, { job });
        return;
      }
      const action = /^\/api\/jobs\/([0-9a-f]+)\/(start|pause)$/.exec(url.pathname);
      if (request.method === 'POST' && action) {
        const job = store.load().find((item) => item.id === action[1]);
        if (!job) { sendJson(response, 404, { error: 'no such job' }); return; }
        if (action[2] === 'start') {
          if (job.status === 'done') { sendJson(response, 409, { error: 'job is already done' }); return; }
          sendJson(response, 200, { started: start(job) });
        } else {
          const controller = running.get(job.id);
          if (controller) controller.abort();
          sendJson(response, 200, { pausing: Boolean(controller) });
        }
        return;
      }
      const removal = /^\/api\/jobs\/([0-9a-f]+)$/.exec(url.pathname);
      if (request.method === 'DELETE' && removal) {
        if (running.has(removal[1])) { sendJson(response, 409, { error: 'pause the job before removing it' }); return; }
        sendJson(response, 200, { removed: store.remove(removal[1]) });
        return;
      }
      sendJson(response, 404, { error: 'not found' });
    } catch (error) {
      sendJson(response, 400, { error: error.message });
    }
  });

  return { server, store, running };
}

function serve({ port = 5175, home, directory } = {}) {
  const { server } = createServer({ home, directory });
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

module.exports = { createServer, serve };
