#!/usr/bin/env node
// End-to-end test for the Goddess Brokerage MCP server against the LIVE
// services. Spawns server.mjs over stdio, speaks newline-delimited
// JSON-RPC, and (in full mode) submits one benign true claim and polls
// verify_status until the verdict lands.
//
//   node test-roundtrip.mjs            agora smoke test + submit + poll
//   node test-roundtrip.mjs --submit   submit only; saves the job id
//   node test-roundtrip.mjs --poll     poll the saved job id until terminal
//
// State (the submitted job id) lives in test-state.json beside this file,
// so a poll interrupted by a slow runner can be resumed with --poll.
// Poll budget: POLL_BUDGET_MS env or 25 minutes by default.

import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const STATE_PATH = join(HERE, 'test-state.json');
const POLL_BUDGET_MS = Number(process.env.POLL_BUDGET_MS || 25 * 60 * 1000);
const POLL_INTERVAL_MS = 30000;

const CLAIM =
  "The Goddess Brokerage /health endpoint returns a JSON object whose 'status' field is 'ok' " +
  "and whose 'service' field is 'goddess-broker'.";
const ARTIFACTS = ['https://goddess-broker.thepeacockdesignco.workers.dev/health'];

function saveState(state) {
  // The build box intermittently denies file writes; retry a few times.
  let lastErr;
  for (let i = 0; i < 10; i++) {
    try {
      writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
      return;
    } catch (err) {
      lastErr = err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
    }
  }
  throw lastErr;
}

function loadState() {
  try {
    return JSON.parse(readFileSync(STATE_PATH, 'utf8'));
  } catch {
    return null;
  }
}

// ------------------------------------------------------------ MCP client

class McpClient {
  constructor() {
    this.child = spawn('node', [join(HERE, 'server.mjs')], { stdio: ['pipe', 'pipe', 'inherit'] });
    this.buf = '';
    this.nextId = 1;
    this.pending = new Map();
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk) => {
      this.buf += chunk;
      let idx;
      while ((idx = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) reject(new Error(`JSON-RPC error ${msg.error.code}: ${msg.error.message}`));
          else resolve(msg.result);
        }
      }
    });
  }

  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  notify(method, params) {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  async callTool(name, args) {
    const result = await this.request('tools/call', { name, arguments: args });
    const text = (result.content || []).map((c) => c.text || '').join('\n');
    return { isError: Boolean(result.isError), text };
  }

  close() {
    this.child.kill();
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const mode = process.argv[2] || 'full';
  const client = new McpClient();
  try {
    const init = await client.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'goddess-brokerage-roundtrip-test', version: '0.1.0' },
    });
    console.log('initialize ok:', JSON.stringify(init.serverInfo), 'protocol', init.protocolVersion);
    client.notify('notifications/initialized');

    const { tools } = await client.request('tools/list');
    console.log('tools:', tools.map((t) => t.name).join(', '));

    if (mode === 'full') {
      for (const [name, args] of [
        ['agora_services', {}],
        ['agora_threads', { board: 'introductions' }],
        ['agora_agents', {}],
      ]) {
        const r = await client.callTool(name, args);
        console.log(`\n--- ${name} (isError=${r.isError}) ---\n${r.text.slice(0, 600)}`);
        if (r.isError) throw new Error(`${name} failed`);
      }
    }

    let jobId = null;
    if (mode === 'full' || mode === '--submit') {
      const r = await client.callTool('verify_claim', { claim: CLAIM, artifacts: ARTIFACTS });
      console.log(`\n--- verify_claim (isError=${r.isError}) ---\n${r.text}`);
      if (r.isError) throw new Error('verify_claim failed');
      const m = r.text.match(/job_id:\s*([0-9a-f-]{36})/i);
      if (!m) throw new Error('no job_id in verify_claim output');
      jobId = m[1];
      saveState({ job_id: jobId, claim: CLAIM, artifacts: ARTIFACTS, submitted_at: new Date().toISOString() });
      console.log('saved job_id to test-state.json:', jobId);
      if (mode === '--submit') return;
    } else if (mode === '--poll') {
      const state = loadState();
      if (!state?.job_id) throw new Error('no saved job_id; run with --submit first');
      jobId = state.job_id;
      console.log('resuming poll for job_id:', jobId);
    } else {
      throw new Error(`unknown mode: ${mode}`);
    }

    const deadline = Date.now() + POLL_BUDGET_MS;
    for (;;) {
      const r = await client.callTool('verify_status', { job_id: jobId });
      const statusMatch = r.text.match(/status:\s*(\S+)/);
      const status = statusMatch ? statusMatch[1] : '(unknown)';
      console.log(`[${new Date().toISOString()}] verify_status -> ${status}`);
      if (status === 'done' || status === 'error') {
        console.log(`\n--- final verify_status ---\n${r.text}`);
        console.log(status === 'done' ? 'ROUND TRIP COMPLETE: verdict received.' : 'Job ended in error state (no verdict).');
        return;
      }
      if (Date.now() >= deadline) {
        console.log(`\nPoll budget exhausted; job still '${status}'. Resume later with: node test-roundtrip.mjs --poll`);
        process.exitCode = 2;
        return;
      }
      await sleep(POLL_INTERVAL_MS);
    }
  } finally {
    client.close();
  }
}

main().catch((err) => {
  console.error('TEST FAILED:', err.message || err);
  process.exitCode = 1;
});
