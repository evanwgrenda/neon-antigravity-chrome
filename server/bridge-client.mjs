/**
 * Antigravity Chrome — Unix Domain Socket NDJSON Bridge Client
 *
 * Connects to the singleton `bridge-daemon.mjs` over a 0600 Unix domain socket.
 * Features:
 * - Detached auto-startup of `server/bridge-daemon.mjs` on ENOENT / stale ECONNREFUSED.
 * - Safe stale-socket cleanup: checks `bridge.pid` liveness (`process.kill(pid, 0)`)
 *   before unlinking `bridge.sock`, so a live daemon is never clobbered.
 * - Poll-connect backoff (15, 30, 50, 80, 120, 200ms up to 4s) returning `BRIDGE_UNAVAILABLE`
 *   if unreachable.
 * - Automatic client-side safety timeout extension when `confirmation_requested` arrives.
 */

import fs from 'node:fs';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import {
  PROTOCOL_VERSION,
  DEFAULT_ACTION_TIMEOUT_MS,
  CONFIRMATION_TIMEOUT_MS,
  HANDOFF_TIMEOUT_MS,
  ERROR_CODES,
  IPC_MSG_TYPES,
  EXTENSION_EVENTS,
  TOOL_NAMES,
  makeError,
  makeMessage,
  safeJsonParse,
} from '../shared/protocol.mjs';
import { loadConfig, validateSocketPathLength } from '../shared/config.mjs';
import { NdjsonLineParser } from './ndjson.mjs';

const DEFAULT_RETRY_DELAYS_MS = [15, 30, 50, 80, 120, 200];
const DEFAULT_MAX_CONNECT_WAIT_MS = 4_000;
const REGISTER_TIMEOUT_MS = 2_000;
const CLIENT_TIMEOUT_MARGIN_MS = 5_000;

const DEFAULT_DAEMON_SCRIPT = fileURLToPath(new URL('./bridge-daemon.mjs', import.meta.url));

/**
 * Check whether an OS PID is currently alive.
 * @param {number} pid
 * @returns {boolean}
 */
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

/**
 * Read integer PID from pidFile, or null if missing/invalid.
 * @param {string} pidFile
 * @returns {number | null}
 */
function readPidFile(pidFile) {
  try {
    if (!fs.existsSync(pidFile)) return null;
    const raw = fs.readFileSync(pidFile, 'utf8').trim();
    const pid = Number.parseInt(raw, 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function safeUnlink(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      // Ignore concurrent unlink races
    }
  }
}

function delay(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

/**
 * Structured error thrown by `connect()` when the bridge daemon cannot be reached.
 */
export class BridgeUnavailableError extends Error {
  /**
   * @param {string} message
   * @param {Record<string, unknown>} [details]
   */
  constructor(message, details) {
    super(message);
    this.name = 'BridgeUnavailableError';
    this.code = ERROR_CODES.BRIDGE_UNAVAILABLE;
    this.structuredError = makeError(ERROR_CODES.BRIDGE_UNAVAILABLE, message, details);
  }
}

/**
 * Attempt a single raw Unix domain socket connection.
 * @param {string} socketPath
 * @returns {Promise<net.Socket>}
 */
function tryConnectSocket(socketPath) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(socketPath);
    const onError = (err) => {
      sock.off('connect', onConnect);
      try {
        sock.destroy();
      } catch {
        // ignore
      }
      reject(err);
    };
    const onConnect = () => {
      sock.off('error', onError);
      resolve(sock);
    };
    sock.once('error', onError);
    sock.once('connect', onConnect);
  });
}

/**
 * Unix domain socket NDJSON IPC client for `bridge-daemon.mjs`.
 *
 * Events:
 * - 'event' (msg: { type: 'event', event: string, payload: Record<string, unknown> })
 * - 'close' ()
 */
export class BridgeClient extends EventEmitter {
  /**
   * @param {object} [options]
   * @param {NodeJS.ProcessEnv} [options.env]
   * @param {string} [options.socketPath]
   * @param {string} [options.pidFile]
   * @param {string} [options.daemonScript]
   * @param {boolean} [options.autoStart]
   * @param {string} [options.clientName]
   * @param {number} [options.maxConnectWaitMs]
   * @param {number[]} [options.retryDelaysMs]
   */
  constructor(options = {}) {
    super();
    this.env = options.env || process.env;
    const cfg = loadConfig(this.env);

    this.socketPath = options.socketPath || cfg.socketPath;
    this.pidFile = options.pidFile || cfg.pidFile;
    this.daemonScript = options.daemonScript || DEFAULT_DAEMON_SCRIPT;
    this.autoStart = options.autoStart !== false;
    this.clientName = options.clientName || 'antigravity-mcp';
    this.maxConnectWaitMs =
      typeof options.maxConnectWaitMs === 'number' && options.maxConnectWaitMs > 0
        ? options.maxConnectWaitMs
        : DEFAULT_MAX_CONNECT_WAIT_MS;
    this.retryDelaysMs =
      Array.isArray(options.retryDelaysMs) && options.retryDelaysMs.length > 0
        ? options.retryDelaysMs
        : DEFAULT_RETRY_DELAYS_MS;

    /** @type {net.Socket | null} */
    this._socket = null;
    this._connected = false;
    this._closed = false;
    /** @type {Promise<{ clientId: string, bridgePid: number, protocolVersion: string }> | null} */
    this._connectPromise = null;

    this.clientId = null;
    this.bridgePid = null;

    this._reqCounter = 0;
    /**
     * Pending IPC requests by client message id.
     * @type {Map<string, { id: string, expectedType: string, resolve: (val: any) => void, timer: NodeJS.Timeout, onTimeout: () => void }>}
     */
    this._pending = new Map();
    /** @type {((msg: any) => void) | null} */
    this._registerResolver = null;
  }

  get isConnected() {
    return Boolean(this._connected && this._socket && !this._socket.destroyed);
  }

  /**
   * Connect to the bridge daemon (auto-starting it in detached mode if needed)
   * and perform the `register` handshake.
   * @returns {Promise<{ clientId: string, bridgePid: number, protocolVersion: string }>}
   */
  connect() {
    if (this.isConnected) {
      return Promise.resolve({
        clientId: this.clientId,
        bridgePid: this.bridgePid,
        protocolVersion: PROTOCOL_VERSION,
      });
    }
    if (this._connectPromise) {
      return this._connectPromise;
    }

    this._closed = false;
    this._connectPromise = this._connectInternal().finally(() => {
      this._connectPromise = null;
    });
    return this._connectPromise;
  }

  async _connectInternal() {
    const pathCheck = validateSocketPathLength(this.socketPath);
    if (!pathCheck.ok) {
      throw new BridgeUnavailableError(
        `Unix socket path "${this.socketPath}" (${pathCheck.bytes} bytes) exceeds OS limit of ${pathCheck.maxBytes} bytes.`,
        { socketPath: this.socketPath, bytes: pathCheck.bytes, maxBytes: pathCheck.maxBytes }
      );
    }

    let socket = null;
    let lastErr = null;

    try {
      socket = await tryConnectSocket(this.socketPath);
    } catch (err) {
      lastErr = err;
      const code = err && err.code;
      if (!this.autoStart || (code !== 'ENOENT' && code !== 'ECONNREFUSED')) {
        throw new BridgeUnavailableError(
          `Unable to connect to Antigravity Chrome bridge at ${this.socketPath}: ${
            err instanceof Error ? err.message : String(err)
          }`,
          { socketPath: this.socketPath, code }
        );
      }

      let shouldSpawn = true;

      if (code === 'ECONNREFUSED') {
        const pid = readPidFile(this.pidFile);
        if (pid !== null && isPidAlive(pid)) {
          // A live daemon owns this PID — NEVER unlink its socket!
          shouldSpawn = false;
        } else {
          // Stale socket left by a dead process; safe to remove before spawning
          safeUnlink(this.socketPath);
          if (pid !== null) {
            safeUnlink(this.pidFile);
          }
        }
      }

      if (shouldSpawn) {
        this._spawnDaemon();
      }

      // Poll-connect with backoff (50, 100, 150, 250, 400ms...) up to maxConnectWaitMs (4s)
      const deadline = Date.now() + this.maxConnectWaitMs;
      let attempt = 0;

      while (!socket && Date.now() < deadline && !this._closed) {
        const waitMs =
          this.retryDelaysMs[Math.min(attempt, this.retryDelaysMs.length - 1)];
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await delay(Math.min(waitMs, remaining));
        attempt += 1;

        if (this._closed) break;

        try {
          socket = await tryConnectSocket(this.socketPath);
          break;
        } catch (pollErr) {
          lastErr = pollErr;
        }
      }
    }

    if (!socket) {
      throw new BridgeUnavailableError(
        `Antigravity Chrome bridge daemon is unreachable at ${this.socketPath} after ${this.maxConnectWaitMs}ms: ${
          lastErr instanceof Error ? lastErr.message : 'connection failed'
        }`,
        { socketPath: this.socketPath, code: lastErr?.code }
      );
    }

    this._attachSocket(socket);

    try {
      const regInfo = await this._sendRegister();
      this._connected = true;
      this.clientId = regInfo.clientId;
      this.bridgePid = regInfo.bridgePid;
      return regInfo;
    } catch (err) {
      this._teardownSocket(
        makeError(
          ERROR_CODES.BRIDGE_UNAVAILABLE,
          `Bridge registration failed: ${err instanceof Error ? err.message : String(err)}`
        )
      );
      throw new BridgeUnavailableError(
        `Failed to register with Antigravity Chrome bridge: ${
          err instanceof Error ? err.message : String(err)
        }`,
        { socketPath: this.socketPath }
      );
    }
  }

  _spawnDaemon() {
    const child = spawn(process.execPath, [this.daemonScript], {
      detached: true,
      stdio: 'ignore',
      env: this.env,
    });
    child.unref();
  }

  /** @param {net.Socket} socket */
  _attachSocket(socket) {
    this._socket = socket;
    const parser = new NdjsonLineParser({
      onLine: (line) => {
        const parsed = safeJsonParse(line);
        if (parsed.ok) {
          this._handleMessage(parsed.value);
        }
      },
    });

    socket.on('data', (chunk) => {
      parser.push(chunk);
    });

    const onDisconnect = () => {
      parser.reset();
      if (this._socket !== socket) return;
      this._teardownSocket(
        makeError(ERROR_CODES.BRIDGE_UNAVAILABLE, 'Connection to Antigravity Chrome bridge closed.')
      );
    };

    socket.on('error', onDisconnect);
    socket.on('close', onDisconnect);
  }

  /** @param {Record<string, any>} msg */
  _handleMessage(msg) {
    if (msg.type === IPC_MSG_TYPES.REGISTERED) {
      if (this._registerResolver) {
        const resolve = this._registerResolver;
        this._registerResolver = null;
        resolve(msg);
      }
      return;
    }

    if (msg.type === IPC_MSG_TYPES.EVENT) {
      // Extend local safety timeout when bridge notifies of sensitive-action confirmation prompt
      if (
        (msg.event === EXTENSION_EVENTS.CONFIRMATION_REQUESTED ||
          msg.event === EXTENSION_EVENTS.HANDOFF_REQUESTED) &&
        msg.payload &&
        typeof msg.payload.clientRequestId === 'string'
      ) {
        const pending = this._pending.get(msg.payload.clientRequestId);
        if (pending) {
          clearTimeout(pending.timer);
          const fallbackMs =
            msg.event === EXTENSION_EVENTS.HANDOFF_REQUESTED
              ? HANDOFF_TIMEOUT_MS
              : CONFIRMATION_TIMEOUT_MS;
          const extended =
            (typeof msg.payload.extendedTimeoutMs === 'number' && msg.payload.extendedTimeoutMs > 0
              ? msg.payload.extendedTimeoutMs
              : fallbackMs) + CLIENT_TIMEOUT_MARGIN_MS;
          pending.timer = setTimeout(pending.onTimeout, extended);
          pending.timer.unref?.();
        }
      }
      this.emit('event', msg);
      return;
    }

    const id = msg.id;
    if (typeof id === 'string' && this._pending.has(id)) {
      const pending = this._pending.get(id);
      this._pending.delete(id);
      clearTimeout(pending.timer);

      if (msg.type === IPC_MSG_TYPES.PONG) {
        pending.resolve({ ok: true, id });
        return;
      }

      if (msg.type === IPC_MSG_TYPES.STATUS_RESULT || msg.type === IPC_MSG_TYPES.RESULT) {
        if (msg.ok) {
          pending.resolve({
            ok: true,
            data: msg.data ?? {},
            ...(typeof msg.durationMs === 'number' ? { durationMs: msg.durationMs } : {}),
          });
        } else {
          pending.resolve({
            ok: false,
            error:
              msg.error && typeof msg.error === 'object'
                ? makeError(msg.error.code, msg.error.message, msg.error.details)
                : makeError(ERROR_CODES.EXECUTION_ERROR, 'Bridge returned an unspecified error.'),
          });
        }
        return;
      }

      if (msg.type === IPC_MSG_TYPES.ERROR) {
        pending.resolve({
          ok: false,
          error:
            msg.error && typeof msg.error === 'object'
              ? makeError(msg.error.code, msg.error.message, msg.error.details)
              : makeError(ERROR_CODES.EXECUTION_ERROR, 'Bridge IPC error.'),
        });
      }
    }
  }

  _sendRaw(obj) {
    if (!this._socket || this._socket.destroyed || !this._socket.writable) {
      return false;
    }
    try {
      this._socket.write(`${JSON.stringify(obj)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  _sendRegister() {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._registerResolver = null;
        reject(new Error('Registration timed out'));
      }, REGISTER_TIMEOUT_MS);
      timer.unref?.();

      this._registerResolver = (msg) => {
        clearTimeout(timer);
        resolve({
          clientId: String(msg.clientId || ''),
          bridgePid: typeof msg.bridgePid === 'number' ? msg.bridgePid : 0,
          protocolVersion: String(msg.protocolVersion || PROTOCOL_VERSION),
        });
      };

      const ok = this._sendRaw(
        makeMessage(IPC_MSG_TYPES.REGISTER, {
          pid: process.pid,
          clientName: this.clientName,
          protocolVersion: PROTOCOL_VERSION,
        })
      );
      if (!ok) {
        clearTimeout(timer);
        this._registerResolver = null;
        reject(new Error('Failed to write register frame'));
      }
    });
  }

  /** @param {{ code: string, message: string, details?: Record<string, unknown> }} errObj */
  _teardownSocket(errObj) {
    const sock = this._socket;
    this._socket = null;
    this._connected = false;
    this.clientId = null;

    if (this._registerResolver) {
      this._registerResolver = null;
    }

    for (const [id, pending] of Array.from(this._pending.entries())) {
      this._pending.delete(id);
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, error: errObj });
    }

    if (sock && !sock.destroyed) {
      try {
        sock.destroy();
      } catch {
        // ignore
      }
    }

    this.emit('close');
  }

  /**
   * Helper to ensure connection and convert connection errors into structured `BRIDGE_UNAVAILABLE`.
   * @returns {Promise<{ ok: true } | { ok: false, error: { code: string, message: string, details?: Record<string, unknown> } }>}
   */
  async _ensureConnected() {
    try {
      await this.connect();
      return { ok: true };
    } catch (err) {
      const structured =
        err instanceof BridgeUnavailableError
          ? err.structuredError
          : makeError(
              ERROR_CODES.BRIDGE_UNAVAILABLE,
              err instanceof Error ? err.message : String(err)
            );
      return { ok: false, error: structured };
    }
  }

  /**
   * Query bridge & extension status (`status` IPC).
   * Never fails merely because the extension is disconnected or paused.
   * @param {number} [timeoutMs]
   * @returns {Promise<{ ok: boolean, data?: any, error?: { code: string, message: string, details?: any } }>}
   */
  async status(timeoutMs = 5_000) {
    const conn = await this._ensureConnected();
    if (!conn.ok) return conn;

    const id = `st_${++this._reqCounter}`;
    return this._sendRequest(
      id,
      makeMessage(IPC_MSG_TYPES.STATUS, { id }),
      IPC_MSG_TYPES.STATUS_RESULT,
      timeoutMs
    );
  }

  /**
   * Send an IPC `ping` health check to the bridge daemon.
   * @param {number} [timeoutMs]
   * @returns {Promise<{ ok: boolean, id?: string, error?: { code: string, message: string, details?: any } }>}
   */
  async ping(timeoutMs = 3_000) {
    const conn = await this._ensureConnected();
    if (!conn.ok) return conn;

    const id = `p_${++this._reqCounter}`;
    return this._sendRequest(
      id,
      makeMessage(IPC_MSG_TYPES.PING, { id }),
      IPC_MSG_TYPES.PONG,
      timeoutMs
    );
  }

  /**
   * Invoke a Chrome extension tool/action through the bridge daemon.
   * @param {string} action
   * @param {Record<string, unknown>} [params]
   * @param {number | { timeoutMs?: number, id?: string }} [timeoutMsOrOptions]
   * @returns {Promise<{ ok: boolean, data?: any, error?: { code: string, message: string, details?: any }, durationMs?: number }>}
   */
  async call(action, params = {}, timeoutMsOrOptions) {
    const conn = await this._ensureConnected();
    if (!conn.ok) return conn;

    let explicitTimeoutMs;
    let customId;
    if (typeof timeoutMsOrOptions === 'number' && Number.isFinite(timeoutMsOrOptions) && timeoutMsOrOptions > 0) {
      explicitTimeoutMs = timeoutMsOrOptions;
    } else if (timeoutMsOrOptions && typeof timeoutMsOrOptions === 'object') {
      if (
        typeof timeoutMsOrOptions.timeoutMs === 'number' &&
        Number.isFinite(timeoutMsOrOptions.timeoutMs) &&
        timeoutMsOrOptions.timeoutMs > 0
      ) {
        explicitTimeoutMs = timeoutMsOrOptions.timeoutMs;
      }
      if (typeof timeoutMsOrOptions.id === 'string' && timeoutMsOrOptions.id) {
        customId = timeoutMsOrOptions.id;
      }
    }

    const id = customId || `c_${++this._reqCounter}`;
    const payload = makeMessage(IPC_MSG_TYPES.CALL, {
      id,
      action,
      params: params ?? {},
      ...(explicitTimeoutMs !== undefined ? { timeoutMs: explicitTimeoutMs } : {}),
    });

    // Bridge owns the exact action timeout; client keeps a safety-net timer with margin
    // (extended automatically if the bridge emits `confirmation_requested`).
    let baseTimeout;
    if (explicitTimeoutMs !== undefined) {
      baseTimeout = explicitTimeoutMs;
    } else if (action === TOOL_NAMES.BATCH && Array.isArray(params?.steps)) {
      let stepSum = 5_000;
      for (const step of params.steps) {
        const p = step && typeof step.params === 'object' ? step.params : null;
        if (p && typeof p.timeoutMs === 'number' && Number.isFinite(p.timeoutMs) && p.timeoutMs > 0) {
          stepSum += p.timeoutMs + 2_000;
        } else if (p && typeof p.ms === 'number' && Number.isFinite(p.ms) && p.ms > 0) {
          stepSum += p.ms + 2_000;
        } else {
          stepSum += 5_000;
        }
      }
      baseTimeout = Math.min(180_000, Math.max(DEFAULT_ACTION_TIMEOUT_MS, stepSum));
    } else {
      const paramTimeout =
        params && typeof params.timeoutMs === 'number' && Number.isFinite(params.timeoutMs)
          ? params.timeoutMs + CLIENT_TIMEOUT_MARGIN_MS
          : 0;
      baseTimeout = Math.max(DEFAULT_ACTION_TIMEOUT_MS, paramTimeout);
    }
    const safetyTimeoutMs = baseTimeout + CLIENT_TIMEOUT_MARGIN_MS;

    return this._sendRequest(id, payload, IPC_MSG_TYPES.RESULT, safetyTimeoutMs, true);
  }

  /**
   * Cancel an in-flight IPC `call` by its request ID.
   * @param {string} id
   * @param {string} [reason]
   * @returns {boolean}
   */
  cancel(id, reason = 'client_cancelled') {
    if (!this.isConnected || !id) return false;
    return this._sendRaw(makeMessage(IPC_MSG_TYPES.CANCEL, { id, reason }));
  }

  /**
   * Cleanly disconnect from the bridge daemon.
   */
  close() {
    this._closed = true;
    this._teardownSocket(
      makeError(ERROR_CODES.BRIDGE_UNAVAILABLE, 'Bridge client closed.')
    );
  }

  /**
   * @param {string} id
   * @param {Record<string, unknown>} envelope
   * @param {string} expectedType
   * @param {number} timeoutMs
   * @param {boolean} [sendCancelOnTimeout]
   */
  _sendRequest(id, envelope, expectedType, timeoutMs, sendCancelOnTimeout = false) {
    return new Promise((resolve) => {
      const onTimeout = () => {
        if (!this._pending.has(id)) return;
        this._pending.delete(id);
        if (sendCancelOnTimeout) {
          this.cancel(id, 'client_timeout');
        }
        resolve({
          ok: false,
          error: makeError(
            ERROR_CODES.TIMEOUT,
            `Bridge request "${id}" timed out after ${timeoutMs}ms.`
          ),
        });
      };

      const timer = setTimeout(onTimeout, timeoutMs);
      timer.unref?.();

      this._pending.set(id, { id, expectedType, resolve, timer, onTimeout });

      const sent = this._sendRaw(envelope);
      if (!sent) {
        this._pending.delete(id);
        clearTimeout(timer);
        resolve({
          ok: false,
          error: makeError(
            ERROR_CODES.BRIDGE_UNAVAILABLE,
            'Failed to send request over bridge Unix socket.'
          ),
        });
      }
    });
  }
}

/**
 * Convenience factory for creating a BridgeClient instance.
 * @param {ConstructorParameters<typeof BridgeClient>[0]} [options]
 */
export function createBridgeClient(options = {}) {
  return new BridgeClient(options);
}
