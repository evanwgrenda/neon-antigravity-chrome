/**
 * Shared E2E harness: isolated temp env, real MCP stdio client, mock Chrome extension, and PID helpers.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';

import { PROTOCOL_VERSION, MCP_PROTOCOL_VERSION, WS_MSG_TYPES } from '../../shared/protocol.mjs';
import { generateToken, ensureConfig } from '../../shared/config.mjs';
import { RawWsClient, VALID_TEST_EXT_ID, VALID_TEST_ORIGIN } from './raw-ws-client.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..', '..');
export const MCP_SERVER_PATH = path.join(REPO_ROOT, 'server', 'mcp-server.mjs');

/**
 * Create an isolated short /tmp/agyc-<prefix>-<id> runtime dir with config + env (ephemeral port, no idle exit).
 */
export function makeShortTmpEnv(prefix = 'e2e') {
  const id = crypto.randomBytes(4).toString('hex');
  const dir = path.join('/tmp', `agyc-${prefix}-${id}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const token = generateToken();
  const env = {
    ...process.env,
    ANTIGRAVITY_CHROME_DIR: dir,
    ANTIGRAVITY_CHROME_PORT: '0',
    ANTIGRAVITY_CHROME_TOKEN: token,
    ANTIGRAVITY_CHROME_IDLE_TIMEOUT_MS: '0',
  };
  delete env.ANTIGRAVITY_CHROME_SOCKET;
  ensureConfig({ env, port: 0, token });
  return { dir, token, env, socketPath: path.join(dir, 'bridge.sock'), pidFile: path.join(dir, 'bridge.pid') };
}

export function readPidFile(pidFile) {
  try {
    const p = Number(fs.readFileSync(pidFile, 'utf8').trim());
    return Number.isInteger(p) && p > 1 ? p : null;
  } catch {
    return null;
  }
}

export function killPidSafely(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return;
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // already gone or not permitted
  }
}

/**
 * Wait for a PID to exit; SIGKILL after timeout. EPERM is treated as "still alive but unsignalable".
 */
export async function waitForPidExit(pid, timeoutMs = 3000) {
  const started = Date.now();
  if (!Number.isInteger(pid) || pid <= 1) return { exited: true, killed: false, elapsedMs: 0 };
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if (err && err.code === 'EPERM') {
        return { exited: false, killed: false, eperm: true, elapsedMs: Date.now() - started };
      }
      return { exited: true, killed: false, elapsedMs: Date.now() - started };
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // already gone
  }
  return { exited: false, killed: true, elapsedMs: Date.now() - started };
}

/**
 * Stop the bridge daemon recorded in ctx (or explicit pid) and remove the temp dir.
 */
export async function teardownCtx(ctx, pid = null) {
  const bridgePid = pid || readPidFile(ctx.pidFile);
  let exitInfo = null;
  if (bridgePid) {
    killPidSafely(bridgePid);
    exitInfo = await waitForPidExit(bridgePid);
  }
  const sockLeft = fs.existsSync(ctx.socketPath);
  const pidLeft = fs.existsSync(ctx.pidFile);
  fs.rmSync(ctx.dir, { recursive: true, force: true });
  return { exitInfo, sockLeft, pidLeft };
}

export class McpTestClient {
  constructor(env) {
    this.proc = spawn(process.execPath, [MCP_SERVER_PATH], {
      cwd: REPO_ROOT,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this._nextId = 1;
    this._chunks = [];
    this._pending = new Map();
    this.stderr = '';
    this.stdoutInvalidLines = [];
    this.notifications = [];

    this.proc.stderr.on('data', (chunk) => {
      this.stderr += chunk.toString('utf8');
    });

    // O(n) NDJSON framing: only scan each new chunk for '\n' (avoid re-scanning multi-MB partial lines)
    let pendingParts = [];
    const decoder = new StringDecoder('utf8');
    this.proc.stdout.on('data', (chunk) => {
      let text = decoder.write(chunk);
      let nl = text.indexOf('\n');
      if (nl === -1) {
        pendingParts.push(text);
        return;
      }
      while (nl !== -1) {
        pendingParts.push(text.slice(0, nl));
        const line = pendingParts.join('').trim();
        pendingParts = [];
        text = text.slice(nl + 1);
        nl = text.indexOf('\n');
        if (!line) continue;
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          this.stdoutInvalidLines.push(line);
          continue;
        }
        const key = parsed.id === null ? '__null__' : parsed.id;
        if (key !== undefined && this._pending.has(key)) {
          const entry = this._pending.get(key);
          this._pending.delete(key);
          clearTimeout(entry.timer);
          entry.resolve(parsed);
        } else if (parsed.id === undefined) {
          this.notifications.push(parsed);
        }
      }
      if (text) pendingParts.push(text);
    });

    this.proc.on('exit', (code) => {
      for (const [, entry] of this._pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`MCP process exited early (code=${code}). stderr:\n${this.stderr}`));
      }
      this._pending.clear();
    });
  }

  request(method, params = {}, timeoutMs = 8000) {
    const id = this._nextId++;
    const msg = { jsonrpc: '2.0', id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`MCP request "${method}" timed out after ${timeoutMs}ms. stderr:\n${this.stderr}`));
      }, timeoutMs);
      this._pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(`${JSON.stringify(msg)}\n`);
    });
  }

  notify(method, params = {}) {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  sendRawLineExpectNullIdError(rawLine, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete('__null__');
        reject(new Error(`Timed out waiting for parse error response. stderr:\n${this.stderr}`));
      }, timeoutMs);
      this._pending.set('__null__', { resolve, reject, timer });
      this.proc.stdin.write(`${rawLine}\n`);
    });
  }

  async initialize() {
    const res = await this.request('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    });
    this.notify('notifications/initialized', {});
    return res;
  }

  async callTool(name, args = {}, timeoutMs = 8000) {
    return this.request('tools/call', { name, arguments: args }, timeoutMs);
  }

  async close() {
    if (this.proc.exitCode !== null || this.proc.signalCode !== null) return;
    const exited = new Promise((resolve) => this.proc.once('exit', resolve));
    try {
      this.proc.stdin.end();
    } catch {
      // ignore
    }
    let timer;
    await Promise.race([
      exited,
      new Promise((resolve) => {
        timer = setTimeout(() => {
          try {
            this.proc.kill('SIGTERM');
          } catch {
            // ignore
          }
          resolve();
        }, 1500);
      }),
    ]);
    clearTimeout(timer);
  }
}

/**
 * Connect a mock Chrome extension (valid chrome-extension:// Origin) and send hello.
 */
export async function connectMockExtension(port, token, overrides = {}) {
  const conn = await RawWsClient.connect({
    port,
    path: '/ws',
    origin: overrides.origin ?? VALID_TEST_ORIGIN,
  });
  assert.equal(conn.ok, true, `Expected 101 upgrade, got ${conn.statusCode}`);
  conn.client.sendJson({
    type: WS_MSG_TYPES.HELLO,
    protocolVersion: PROTOCOL_VERSION,
    token,
    extensionId: overrides.extensionId ?? VALID_TEST_EXT_ID,
    extensionVersion: overrides.extensionVersion ?? '0.1.0',
    paused: overrides.paused ?? false,
    capabilities: { debugger: true, sidePanel: true, tabGroups: true },
    settings: { confirmSensitive: false, autoGroupTabs: true, showOverlay: true, blockedDomainsCount: 0 },
  });
  return conn.client;
}

/**
 * Attach an auto-responder to a mock extension client: every `request` frame is answered via handler(req).
 * handler may return { ok, data } / { ok:false, error } or a Promise thereof.
 */
export function autoRespond(client, handler) {
  const onMessage = async (text) => {
    if (typeof text !== 'string') return;
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (msg.type !== WS_MSG_TYPES.REQUEST) return;
    const out = await handler(msg);
    client.sendJson({ type: WS_MSG_TYPES.RESPONSE, id: msg.id, durationMs: 0, ...out });
  };
  client.on('message', onMessage);
  return () => client.off('message', onMessage);
}

/**
 * Start (via chrome_status auto-start) and return { mcp, status, port } for a fresh ctx.
 */
export async function startSession(ctx) {
  const mcp = new McpTestClient(ctx.env);
  await mcp.initialize();
  const statusRes = await mcp.callTool('chrome_status', {});
  assert.equal(statusRes.result.isError, undefined, `chrome_status failed: ${statusRes.result.content?.[0]?.text}`);
  const status = JSON.parse(statusRes.result.content[0].text);
  return { mcp, status, port: status.port, bridgePid: status.bridgePid };
}

export function percentile(sortedArr, p) {
  if (sortedArr.length === 0) return NaN;
  const idx = Math.min(sortedArr.length - 1, Math.max(0, Math.ceil((p / 100) * sortedArr.length) - 1));
  return sortedArr[idx];
}
