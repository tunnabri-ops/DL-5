'use strict';

const path = require('node:path');
const readline = require('node:readline');
const {
  JobStore,
  planSegments,
  parseRate,
  formatBytes,
  sha256File,
  summarizeJobs,
} = require('./core');
const { probe } = require('./engine');

const TOOLS = [
  {
    name: 'probe_url',
    description: 'Check a URL without downloading it: size, range support, suggested filename.',
    inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
  },
  {
    name: 'plan_segments',
    description: 'Show how a file of a given size splits across parallel connections.',
    inputSchema: {
      type: 'object',
      properties: { size: { type: 'number' }, connections: { type: 'number' } },
      required: ['size'],
    },
  },
  {
    name: 'add_job',
    description: 'Queue a download for later. This never starts the download itself.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        filename: { type: 'string' },
        directory: { type: 'string' },
        connections: { type: 'number' },
        sha256: { type: 'string' },
      },
      required: ['url'],
    },
  },
  {
    name: 'list_jobs',
    description: 'List queued, paused, finished and failed downloads with a summary.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'checksum_file',
    description: 'Compute the SHA-256 of a local file.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
  {
    name: 'parse_rate',
    description: 'Convert a rate like 2MB/s into bytes per second.',
    inputSchema: { type: 'object', properties: { rate: { type: 'string' } }, required: ['rate'] },
  },
];

async function callTool(name, args, home) {
  const store = new JobStore(home || path.join(process.cwd(), '.dl5'));
  switch (name) {
    case 'probe_url': {
      const info = await probe(args.url);
      if (info.response && info.response.body) await info.response.body.cancel().catch(() => {});
      return {
        url: info.url,
        size: info.size,
        sizeHuman: formatBytes(info.size),
        rangeSupported: info.rangeSupported,
        filename: info.filename,
        contentType: info.contentType,
      };
    }
    case 'plan_segments':
      return { segments: planSegments(args.size, args.connections || 8) };
    case 'add_job':
      return { job: store.add(args), note: 'queued only; run it from the CLI or the local studio' };
    case 'list_jobs': {
      const jobs = store.load();
      return { jobs, summary: summarizeJobs(jobs) };
    }
    case 'checksum_file':
      return { path: args.path, sha256: await sha256File(args.path) };
    case 'parse_rate':
      return { bytesPerSecond: parseRate(args.rate) };
    default:
      throw new Error(`unknown tool: ${name}`);
  }
}

function runMcp(home) {
  const lines = readline.createInterface({ input: process.stdin });
  lines.on('line', async (line) => {
    if (!line.trim()) return;
    let message;
    try { message = JSON.parse(line); } catch { return; }
    const reply = (result) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n`);
    const fail = (text) => process.stdout.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      error: { code: -32000, message: text },
    })}\n`);
    try {
      if (message.method === 'initialize') {
        reply({
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'DL-5', version: '1.0.0' },
        });
      } else if (message.method === 'tools/list') {
        reply({ tools: TOOLS });
      } else if (message.method === 'tools/call') {
        const value = await callTool(message.params.name, message.params.arguments || {}, home);
        reply({ content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] });
      } else if (message.method === 'ping') {
        reply({});
      } else if (message.id !== undefined) {
        fail(`unknown method: ${message.method}`);
      }
    } catch (error) {
      if (message.id !== undefined) fail(error.message);
    }
  });
}

module.exports = { TOOLS, callTool, runMcp };
