/**
 * Antigravity Chrome — Singleton Local Bridge Daemon
 *
 * Bridges multiple concurrent MCP stdio clients (over a 0600 Unix domain socket, NDJSON)
 * to a single live Chrome MV3 extension connection (over loopback 127.0.0.1 RFC 6455 WebSocket).
 *
 * Exports:
 * - `startBridgeDaemon(options)` for programmatic / test use
 * - `probeExistingDaemon(socketPath, timeoutMs)`
 * - Auto-starts when executed directly (`node server/bridge-daemon.mjs`).
 */

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  PROTOCOL_VERSION,
  HEARTBEAT_INTERVAL_MS,
  AUTH_TIMEOUT_MS,
  DEFAULT_ACTION_TIMEOUT_MS,
  CONFIRMATION_TIMEOUT_MS,
  HANDOFF_TIMEOUT_MS,
  MAX_WS_PAYLOAD_BYTES,
  WS_CLOSE_CODES,
  ERROR_CODES,
  WS_MSG_TYPES,
  EXTENSION_EVENTS,
  IPC_MSG_TYPES,
  TOOL_NAMES,
  isTailscaleHost,
  isValidBridgeHost,
  makeError,
  makeMessage,
  safeJsonParse,
} from '../shared/protocol.mjs';
import {
  loadConfig,
  ensureConfig,
  timingSafeTokenEqual,
  validateSocketPathLength,
} from '../shared/config.mjs';
import { WsServer } from './ws-server.mjs';
import { NdjsonLineParser } from './ndjson.mjs';

const LOG_LEVELS = Object.freeze({
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
});

const MAX_IPC_LINE_BYTES = MAX_WS_PAYLOAD_BYTES + 1024 * 1024;

function createLogger(levelName = 'info') {
  const threshold = LOG_LEVELS[String(levelName).toLowerCase()] ?? LOG_LEVELS.info;
  const write = (level, msg, meta) => {
    if ((LOG_LEVELS[level] ?? 20) < threshold) return;
    const suffix = meta !== undefined ? ` ${JSON.stringify(meta)}` : '';
    process.stderr.write(`[antigravity-chrome:bridge] [${level}] ${msg}${suffix}\n`);
  };
  return {
    debug: (m, meta) => write('debug', m, meta),
    info: (m, meta) => write('info', m, meta),
    warn: (m, meta) => write('warn', m, meta),
    error: (m, meta) => write('error', m, meta),
  };
}

/**
 * Check whether an OS PID is currently alive.
 * @param {number} pid
 * @returns {boolean}
 */
export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

/**
 * Read PID integer from pidFile, or null if absent/invalid.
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

/**
 * Probe whether a live bridge daemon responds to `ping` on `socketPath`.
 * @param {string} socketPath
 * @param {number} [timeoutMs]
 * @returns {Promise<boolean>}
 */
export function probeExistingDaemon(socketPath, timeoutMs = 800) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock.destroy();
      } catch {
        // ignore
      }
      resolve(ok);
    };

    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();

    const sock = net.createConnection(socketPath);
    const parser = new NdjsonLineParser({
      maxLineBytes: 64 * 1024,
      onLine(line) {
        const parsed = safeJsonParse(line);
        if (parsed.ok && parsed.value.type === IPC_MSG_TYPES.PONG && parsed.value.id === 'probe') {
          finish(true);
        }
      },
      onOverflow() {
        finish(false);
      },
    });

    sock.once('error', () => finish(false));
    sock.once('close', () => finish(false));
    sock.once('connect', () => {
      try {
        sock.write(`${JSON.stringify(makeMessage(IPC_MSG_TYPES.PING, { id: 'probe' }))}\n`);
      } catch {
        finish(false);
      }
    });

    sock.on('data', (chunk) => {
      parser.push(chunk);
    });
  });
}

/**
 * Poll `probeExistingDaemon` briefly to converge during concurrent startup races.
 * @param {string} socketPath
 * @param {number} [maxWaitMs]
 * @returns {Promise<boolean>}
 */
async function waitForExistingDaemon(socketPath, maxWaitMs = 600) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (await probeExistingDaemon(socketPath, 200)) {
      return true;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  return probeExistingDaemon(socketPath, 200);
}

/**
 * Compute default timeout budget for a tool call (with step-aware budget for `chrome_batch`).
 * @param {string} action
 * @param {Record<string, any>} params
 * @param {number} defaultActionTimeoutMs
 * @returns {number}
 */
function computeDefaultCallTimeoutMs(action, params, defaultActionTimeoutMs) {
  if (action === TOOL_NAMES.BATCH && Array.isArray(params?.steps)) {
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
    return Math.min(180_000, Math.max(defaultActionTimeoutMs, stepSum));
  }

  const paramTimeout =
    typeof params?.timeoutMs === 'number' && Number.isFinite(params.timeoutMs) && params.timeoutMs > 0
      ? params.timeoutMs + 5_000
      : 0;
  return Math.max(defaultActionTimeoutMs, paramTimeout);
}

function defaultExtensionSettings() {
  return {
    confirmSensitive: false,
    autoGroupTabs: true,
    collapseAntigravityGroup: false,
    lendOnly: false,
    showOverlay: true,
    blockedDomainsCount: 0,
    lentTabCount: 0,
  };
}

function normalizeSettings(raw, prev = defaultExtensionSettings()) {
  const base = { ...prev };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  if (typeof raw.confirmSensitive === 'boolean') base.confirmSensitive = raw.confirmSensitive;
  if (typeof raw.autoGroupTabs === 'boolean') base.autoGroupTabs = raw.autoGroupTabs;
  if (typeof raw.collapseAntigravityGroup === 'boolean') {
    base.collapseAntigravityGroup = raw.collapseAntigravityGroup;
  }
  if (typeof raw.lendOnly === 'boolean') base.lendOnly = raw.lendOnly;
  if (typeof raw.showOverlay === 'boolean') base.showOverlay = raw.showOverlay;
  if (typeof raw.blockedDomainsCount === 'number' && Number.isFinite(raw.blockedDomainsCount)) {
    base.blockedDomainsCount = raw.blockedDomainsCount;
  }
  if (typeof raw.lentTabCount === 'number' && Number.isFinite(raw.lentTabCount)) {
    base.lentTabCount = raw.lentTabCount;
  }
  return base;
}

function extractExtensionIdFromOrigin(origin) {
  if (typeof origin !== 'string') return null;
  const match = /^chrome-extension:\/\/([a-p]{32})$/.exec(origin);
  return match ? match[1] : null;
}

function safeUnlink(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      // Ignore unlink race errors
    }
  }
}

/**
 * Start the Antigravity Chrome singleton bridge daemon.
 *
 * @param {object} [options]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {string} [options.host]
 * @param {number} [options.port]
 * @param {string} [options.token]
 * @param {string} [options.socketPath]
 * @param {string} [options.pidFile]
 * @param {string} [options.configDir]
 * @param {number} [options.idleTimeoutMs]
 * @param {number} [options.authTimeoutMs]
 * @param {number} [options.defaultActionTimeoutMs]
 * @param {number} [options.confirmationTimeoutMs]
 * @param {string} [options.logLevel]
 * @param {boolean} [options.ensureConfigFile]
 * @param {boolean} [options.handleSignals]
 * @param {boolean} [options.exitOnIdle]
 */
export async function startBridgeDaemon(options = {}) {
  const env = options.env || process.env;
  let cfg = loadConfig(env);

  // Ensure a valid token exists unless provided directly in options
  if (!options.token && !cfg.configured && options.ensureConfigFile !== false) {
    cfg = ensureConfig({ env });
  }

  const configDir = options.configDir || cfg.configDir;
  const socketPath = options.socketPath || cfg.socketPath;
  const pidFile = options.pidFile || cfg.pidFile;
  const host = options.host || cfg.host;
  const port = options.port !== undefined ? options.port : cfg.port;
  const token = options.token !== undefined ? String(options.token).trim() : cfg.token;
  const idleTimeoutMs =
    options.idleTimeoutMs !== undefined ? options.idleTimeoutMs : cfg.idleTimeoutMs;
  const authTimeoutMs =
    typeof options.authTimeoutMs === 'number' && options.authTimeoutMs > 0
      ? options.authTimeoutMs
      : AUTH_TIMEOUT_MS;
  const envActionTimeout = Number(env.ANTIGRAVITY_CHROME_ACTION_TIMEOUT_MS);
  const defaultActionTimeoutMs =
    typeof options.defaultActionTimeoutMs === 'number' && options.defaultActionTimeoutMs > 0
      ? options.defaultActionTimeoutMs
      : Number.isInteger(envActionTimeout) && envActionTimeout > 0
        ? envActionTimeout
        : DEFAULT_ACTION_TIMEOUT_MS;
  const confirmationTimeoutMs =
    typeof options.confirmationTimeoutMs === 'number' && options.confirmationTimeoutMs > 0
      ? options.confirmationTimeoutMs
      : CONFIRMATION_TIMEOUT_MS;
  const log = createLogger(options.logLevel || cfg.logLevel);

  if (!token) {
    throw new Error('Bridge auth token is missing. Run scripts/install.sh or set ANTIGRAVITY_CHROME_TOKEN.');
  }

  // Enforce OS AF_UNIX sun_path byte limit (103 usable bytes on macOS)
  const pathCheck = validateSocketPathLength(socketPath);
  if (!pathCheck.ok) {
    throw new Error(
      `Unix socket path "${socketPath}" is ${pathCheck.bytes} bytes, exceeding OS limit of ${pathCheck.maxBytes} bytes. Set ANTIGRAVITY_CHROME_SOCKET or ANTIGRAVITY_CHROME_DIR to a shorter path.`
    );
  }

  // Ensure runtime directories exist with restrictive permissions
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(configDir, 0o700);
  } catch {
    // Ignore chmod failures on restricted filesystems
  }

  const socketDir = path.dirname(socketPath);
  if (socketDir !== configDir) {
    fs.mkdirSync(socketDir, { recursive: true });
    // Only restrict directory permissions if it isn't a shared system tmp directory
    const systemTmp = path.resolve(os.tmpdir());
    if (
      path.resolve(socketDir) !== '/tmp' &&
      path.resolve(socketDir) !== '/private/tmp' &&
      path.resolve(socketDir) !== systemTmp
    ) {
      try {
        fs.chmodSync(socketDir, 0o700);
      } catch {
        // Ignore
      }
    }
  }

  // Check if an active bridge daemon already owns this socket before binding
  if (fs.existsSync(socketPath)) {
    const alive = await probeExistingDaemon(socketPath);
    if (alive) {
      log.info('Existing bridge daemon is already running; converging cleanly', { socketPath });
      return {
        alreadyRunning: true,
        host,
        port,
        socketPath,
        pidFile,
        stop: async () => {},
      };
    }

    // Stale socket check: NEVER unlink if a live PID owns bridge.pid
    const existingPid = readPidFile(pidFile);
    if (existingPid && isPidAlive(existingPid)) {
      const converged = await waitForExistingDaemon(socketPath, 500);
      if (converged) {
        return {
          alreadyRunning: true,
          host,
          port,
          socketPath,
          pidFile,
          stop: async () => {},
        };
      }
      // Do not unlink a socket whose PID is still alive
    } else {
      safeUnlink(socketPath);
    }
  }

  // --- Shared Daemon State ---
  /** @type {import('./ws-server.mjs').WsConnection | null} */
  let activeExtension = null;
  let extState = {
    extensionId: null,
    extensionVersion: null,
    paused: false,
    controlledGroupId: null,
    activeTab: null,
    capabilities: {},
    settings: defaultExtensionSettings(),
  };

  /**
   * Connected MCP IPC clients.
   * @type {Map<string, { id: string, socket: net.Socket, pid: number | null, clientName: string | null, protocolVersion: string | null, send: (obj: object) => void }>}
   */
  const mcpClients = new Map();
  let clientCounter = 0;

  /**
   * In-flight requests indexed by bridge `reqId`.
   * @type {Map<string, { reqId: string, client: any, clientReqId: string, action: string, extWs: any, timer: NodeJS.Timeout, startedAt: number }>}
   */
  const pendingRequests = new Map();
  let requestCounter = 0;

  /** @type {NodeJS.Timeout | null} */
  let idleTimer = null;
  let stopping = false;
  let boundSocket = false;
  let wrotePid = false;

  const getStatus = () => ({
    bridgeConnected: true,
    bridgePid: process.pid,
    host,
    isTailscale: isTailscaleHost(host),
    port: wsServer.port,
    extensionConnected: Boolean(activeExtension && activeExtension.isOpen),
    extensionId: extState.extensionId,
    extensionVersion: extState.extensionVersion,
    paused: extState.paused,
    controlledGroupId: extState.controlledGroupId,
    activeTab: extState.activeTab,
    settings: { ...extState.settings },
  });

  const getHealth = () => ({
    ok: true,
    protocolVersion: PROTOCOL_VERSION,
    host,
    isTailscale: isTailscaleHost(host),
    extensionConnected: Boolean(activeExtension && activeExtension.isOpen),
    extensionVersion: extState.extensionVersion,
    paused: extState.paused,
    mcpClients: mcpClients.size,
    pid: process.pid,
    port: wsServer.port,
  });

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function armIdleTimerIfNeeded() {
    clearIdleTimer();
    if (stopping || idleTimeoutMs <= 0) return;
    if (mcpClients.size > 0) return;

    idleTimer = setTimeout(async () => {
      idleTimer = null;
      if (stopping || mcpClients.size > 0) return;
      log.info('Idle timeout reached with 0 MCP clients; shutting down cleanly', { idleTimeoutMs });
      await stop();
      if (options.exitOnIdle) {
        process.exit(0);
      }
    }, idleTimeoutMs);
    idleTimer.unref?.();
  }

  function resetExtensionState() {
    activeExtension = null;
    extState = {
      extensionId: null,
      extensionVersion: null,
      paused: false,
      controlledGroupId: null,
      activeTab: null,
      capabilities: {},
      settings: defaultExtensionSettings(),
    };
  }

  function removePendingRequest(reqId) {
    const pending = pendingRequests.get(reqId);
    if (!pending) return null;
    clearTimeout(pending.timer);
    pendingRequests.delete(reqId);
    pending.client.pendingByClientReqId?.delete(pending.clientReqId);
    return pending;
  }

  /**
   * Reject all (or matching) in-flight requests with a structured error.
   * @param {{ code: string, message: string, details?: Record<string, unknown> }} errorObj
   * @param {(pending: any) => boolean} [predicate]
   */
  function rejectPendingRequests(errorObj, predicate = () => true) {
    for (const [reqId, pending] of Array.from(pendingRequests.entries())) {
      if (!predicate(pending)) continue;
      removePendingRequest(reqId);
      pending.client.send(
        makeMessage(IPC_MSG_TYPES.RESULT, {
          id: pending.clientReqId,
          ok: false,
          error: errorObj,
        })
      );
    }
  }

  function handleRequestTimeout(pending, elapsedLimitMs) {
    if (!removePendingRequest(pending.reqId)) return;

    if (activeExtension && activeExtension === pending.extWs && activeExtension.isOpen) {
      activeExtension.sendJson(
        makeMessage(WS_MSG_TYPES.CANCEL, {
          id: pending.reqId,
          reason: 'timeout',
        })
      );
    }

    pending.client.send(
      makeMessage(IPC_MSG_TYPES.RESULT, {
        id: pending.clientReqId,
        ok: false,
        error: makeError(
          ERROR_CODES.TIMEOUT,
          `Action "${pending.action}" timed out after ${elapsedLimitMs}ms.`
        ),
      })
    );
  }

  // --- 1. Start Loopback WebSocket & Health HTTP Server ---
  const wsServer = new WsServer({
    host,
    port,
    getHealth,
  });

  wsServer.on('connection', (ws) => {
    let authenticated = false;

    const authTimer = setTimeout(() => {
      if (!authenticated && ws.isOpen) {
        log.warn('Closing unauthenticated WS connection after auth timeout', { id: ws.id });
        ws.close(WS_CLOSE_CODES.UNAUTHORIZED, 'Authentication timeout');
      }
    }, authTimeoutMs);
    authTimer.unref?.();

    ws.on('message', (rawMsg, isBinary) => {
      if (isBinary || typeof rawMsg !== 'string') {
        if (!authenticated) {
          clearTimeout(authTimer);
          ws.close(WS_CLOSE_CODES.UNAUTHORIZED, 'Expected JSON hello frame');
        }
        return;
      }

      const parsed = safeJsonParse(rawMsg);
      if (!parsed.ok) {
        if (!authenticated) {
          clearTimeout(authTimer);
          ws.close(WS_CLOSE_CODES.UNAUTHORIZED, 'Malformed hello frame');
        } else {
          ws.sendJson(
            makeMessage(WS_MSG_TYPES.ERROR, {
              error: makeError(ERROR_CODES.INVALID_PARAMS, `Invalid JSON: ${parsed.error}`),
            })
          );
        }
        return;
      }

      const msg = parsed.value;

      // First frame MUST be valid `hello` with constant-time verified token
      if (!authenticated) {
        clearTimeout(authTimer);
        if (msg.type !== WS_MSG_TYPES.HELLO) {
          ws.close(WS_CLOSE_CODES.UNAUTHORIZED, 'First message must be hello');
          return;
        }
        if (!timingSafeTokenEqual(msg.token, token)) {
          log.warn('Rejected WS extension hello with invalid token', { id: ws.id });
          ws.close(WS_CLOSE_CODES.UNAUTHORIZED, 'Unauthorized');
          return;
        }

        authenticated = true;

        // Replace any previously active extension connection cleanly (close code 4002)
        if (activeExtension && activeExtension !== ws) {
          const oldExt = activeExtension;
          activeExtension = null;
          rejectPendingRequests(
            makeError(
              ERROR_CODES.EXTENSION_NOT_CONNECTED,
              'Chrome extension reconnected; in-flight request was interrupted.'
            ),
            (p) => p.extWs === oldExt
          );
          try {
            oldExt.close(WS_CLOSE_CODES.REPLACED, 'Replaced');
          } catch {
            oldExt.terminate();
          }
        }

        activeExtension = ws;
        extState = {
          extensionId:
            typeof msg.extensionId === 'string' && msg.extensionId
              ? msg.extensionId
              : extractExtensionIdFromOrigin(ws.origin),
          extensionVersion:
            typeof msg.extensionVersion === 'string' && msg.extensionVersion
              ? msg.extensionVersion
              : null,
          paused: Boolean(msg.paused),
          controlledGroupId:
            typeof msg.controlledGroupId === 'number' ? msg.controlledGroupId : null,
          activeTab: msg.activeTab && typeof msg.activeTab === 'object' ? msg.activeTab : null,
          capabilities:
            msg.capabilities && typeof msg.capabilities === 'object' ? { ...msg.capabilities } : {},
          settings: normalizeSettings(msg.settings),
        };

        log.info('Chrome extension authenticated', {
          extensionId: extState.extensionId,
          extensionVersion: extState.extensionVersion,
          paused: extState.paused,
        });

        ws.sendJson(
          makeMessage(WS_MSG_TYPES.HELLO_ACK, {
            protocolVersion: PROTOCOL_VERSION,
            serverPid: process.pid,
            heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
          })
        );
        return;
      }

      // Ignore messages from stale/replaced sockets
      if (ws !== activeExtension) return;

      switch (msg.type) {
        case WS_MSG_TYPES.PING: {
          ws.sendJson(
            makeMessage(WS_MSG_TYPES.PONG, {
              ts: msg.ts ?? Date.now(),
              serverTs: Date.now(),
            })
          );
          return;
        }

        case WS_MSG_TYPES.RESPONSE: {
          const reqId = msg.id;
          if (typeof reqId !== 'string') return;
          const pending = removePendingRequest(reqId);
          if (!pending) return;

          if (msg.ok) {
            pending.client.send(
              makeMessage(IPC_MSG_TYPES.RESULT, {
                id: pending.clientReqId,
                ok: true,
                data: msg.data ?? {},
                ...(typeof msg.durationMs === 'number' ? { durationMs: msg.durationMs } : {}),
              })
            );
          } else {
            const err =
              msg.error && typeof msg.error === 'object'
                ? makeError(msg.error.code, msg.error.message, msg.error.details)
                : makeError(ERROR_CODES.EXECUTION_ERROR, 'Extension returned an unspecified error.');
            pending.client.send(
              makeMessage(IPC_MSG_TYPES.RESULT, {
                id: pending.clientReqId,
                ok: false,
                error: err,
                ...(typeof msg.durationMs === 'number' ? { durationMs: msg.durationMs } : {}),
              })
            );
          }
          return;
        }

        case WS_MSG_TYPES.EVENT: {
          const eventName = msg.event;
          const payload = msg.payload && typeof msg.payload === 'object' ? msg.payload : {};

          if (eventName === EXTENSION_EVENTS.STATE_UPDATE) {
            if (typeof payload.paused === 'boolean') {
              extState.paused = payload.paused;
            }
            if (payload.controlledGroupId !== undefined) {
              extState.controlledGroupId =
                typeof payload.controlledGroupId === 'number' ? payload.controlledGroupId : null;
            }
            if (payload.activeTab !== undefined) {
              extState.activeTab =
                payload.activeTab && typeof payload.activeTab === 'object' ? payload.activeTab : null;
            }
            if (payload.settings !== undefined) {
              extState.settings = normalizeSettings(payload.settings, extState.settings);
            }

            if (payload.paused === true) {
              rejectPendingRequests(
                makeError(
                  ERROR_CODES.PAUSED_BY_USER,
                  'Antigravity Chrome is currently paused by the user.'
                )
              );
            }

            // Broadcast state_update event to connected MCP clients (serialize once)
            if (mcpClients.size > 0) {
              const serializedEvt = `${JSON.stringify(
                makeMessage(IPC_MSG_TYPES.EVENT, {
                  event: EXTENSION_EVENTS.STATE_UPDATE,
                  payload,
                })
              )}\n`;
              for (const client of mcpClients.values()) {
                client.sendRaw(serializedEvt);
              }
            }
            return;
          }

          if (
            eventName === EXTENSION_EVENTS.CONFIRMATION_REQUESTED ||
            eventName === EXTENSION_EVENTS.HANDOFF_REQUESTED
          ) {
            const requestId = payload.requestId;
            if (typeof requestId === 'string') {
              const pending = pendingRequests.get(requestId);
              if (pending) {
                clearTimeout(pending.timer);
                const expiresRemaining =
                  typeof payload.expiresAt === 'number'
                    ? Math.max(0, payload.expiresAt - Date.now()) + 5_000
                    : 0;
                const floorTimeout =
                  eventName === EXTENSION_EVENTS.HANDOFF_REQUESTED
                    ? HANDOFF_TIMEOUT_MS + 5_000
                    : confirmationTimeoutMs;
                const extendedTimeoutMs = Math.max(floorTimeout, expiresRemaining);
                pending.timer = setTimeout(
                  () => handleRequestTimeout(pending, extendedTimeoutMs),
                  extendedTimeoutMs
                );
                pending.timer.unref?.();

                pending.client.send(
                  makeMessage(IPC_MSG_TYPES.EVENT, {
                    event: eventName,
                    payload: {
                      ...payload,
                      clientRequestId: pending.clientReqId,
                      extendedTimeoutMs,
                    },
                  })
                );
              }
            }
            return;
          }

          if (
            eventName === EXTENSION_EVENTS.CONFIRMATION_RESOLVED ||
            eventName === EXTENSION_EVENTS.HANDOFF_RESOLVED
          ) {
            const requestId = payload.requestId;
            if (typeof requestId === 'string') {
              const pending = pendingRequests.get(requestId);
              if (pending) {
                pending.client.send(
                  makeMessage(IPC_MSG_TYPES.EVENT, {
                    event: eventName,
                    payload: {
                      ...payload,
                      clientRequestId: pending.clientReqId,
                    },
                  })
                );
              }
            }
            return;
          }

          return;
        }

        default: {
          log.debug('Ignoring unknown WS message type from extension', { type: msg.type });
        }
      }
    });

    ws.once('close', (code, reason) => {
      clearTimeout(authTimer);
      if (ws === activeExtension) {
        log.info('Active Chrome extension disconnected', { code, reason });
        const disconnectedExt = activeExtension;
        resetExtensionState();
        rejectPendingRequests(
          makeError(
            ERROR_CODES.EXTENSION_NOT_CONNECTED,
            'Chrome extension disconnected while request was in flight.'
          ),
          (p) => p.extWs === disconnectedExt
        );
      }
    });
  });

  try {
    await wsServer.listen();
  } catch (err) {
    if (err && err.code === 'EADDRINUSE') {
      const converged = await waitForExistingDaemon(socketPath, 600);
      if (converged) {
        log.info('WS port already in use by live bridge daemon; converging cleanly', { port });
        return {
          alreadyRunning: true,
          host,
          port,
          socketPath,
          pidFile,
          stop: async () => {},
        };
      }
    }
    throw err;
  }

  // --- 2. Start Unix Domain Socket NDJSON IPC Server ---
  const ipcServer = net.createServer((socket) => {
    const clientId = `mcp_${++clientCounter}`;
    const client = {
      id: clientId,
      socket,
      pid: null,
      clientName: null,
      protocolVersion: null,
      /** @type {Map<string, string>} */
      pendingByClientReqId: new Map(),
      sendRaw(line) {
        if (socket.destroyed || !socket.writable) return;
        try {
          socket.write(line);
        } catch {
          // Ignore write errors on closing socket
        }
      },
      send(obj) {
        if (socket.destroyed || !socket.writable) return;
        try {
          socket.write(`${JSON.stringify(obj)}\n`);
        } catch {
          // Ignore write errors on closing socket
        }
      },
    };

    mcpClients.set(clientId, client);
    clearIdleTimer();

    const handleIpcMessage = (msg) => {
      switch (msg.type) {
        case IPC_MSG_TYPES.REGISTER: {
          client.pid = typeof msg.pid === 'number' ? msg.pid : null;
          client.clientName = typeof msg.clientName === 'string' ? msg.clientName : null;
          client.protocolVersion =
            typeof msg.protocolVersion === 'string' ? msg.protocolVersion : PROTOCOL_VERSION;
          client.send(
            makeMessage(IPC_MSG_TYPES.REGISTERED, {
              clientId: client.id,
              bridgePid: process.pid,
              protocolVersion: PROTOCOL_VERSION,
            })
          );
          return;
        }

        case IPC_MSG_TYPES.PING: {
          client.send(makeMessage(IPC_MSG_TYPES.PONG, { id: msg.id ?? null }));
          return;
        }

        case IPC_MSG_TYPES.STATUS: {
          client.send(
            makeMessage(IPC_MSG_TYPES.STATUS_RESULT, {
              id: msg.id ?? null,
              ok: true,
              data: getStatus(),
            })
          );
          return;
        }

        case IPC_MSG_TYPES.CALL: {
          const clientReqId = msg.id;
          const action = msg.action;
          const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

          if (typeof action !== 'string' || !action) {
            client.send(
              makeMessage(IPC_MSG_TYPES.RESULT, {
                id: clientReqId,
                ok: false,
                error: makeError(ERROR_CODES.INVALID_PARAMS, 'IPC call requires a non-empty action.'),
              })
            );
            return;
          }

          // Allow chrome_status via call as well, just in case a caller routes it through call
          if (action === TOOL_NAMES.STATUS) {
            client.send(
              makeMessage(IPC_MSG_TYPES.RESULT, {
                id: clientReqId,
                ok: true,
                data: getStatus(),
              })
            );
            return;
          }

          if (!activeExtension || !activeExtension.isOpen) {
            client.send(
              makeMessage(IPC_MSG_TYPES.RESULT, {
                id: clientReqId,
                ok: false,
                error: makeError(
                  ERROR_CODES.EXTENSION_NOT_CONNECTED,
                  'No Chrome extension is connected to the Antigravity bridge. Open Google Chrome and ensure the Antigravity Chrome extension is loaded and enabled.'
                ),
              })
            );
            return;
          }

          if (extState.paused) {
            client.send(
              makeMessage(IPC_MSG_TYPES.RESULT, {
                id: clientReqId,
                ok: false,
                error: makeError(
                  ERROR_CODES.PAUSED_BY_USER,
                  'Antigravity Chrome is currently paused by the user.'
                ),
              })
            );
            return;
          }

          const explicitTimeout =
            typeof msg.timeoutMs === 'number' && Number.isFinite(msg.timeoutMs) && msg.timeoutMs > 0
              ? msg.timeoutMs
              : null;
          const effectiveTimeoutMs =
            explicitTimeout ?? computeDefaultCallTimeoutMs(action, params, defaultActionTimeoutMs);

          const reqId = `req_${++requestCounter}_${Date.now()}`;
          const extWs = activeExtension;

          const pending = {
            reqId,
            client,
            clientReqId,
            action,
            extWs,
            startedAt: Date.now(),
            timer: null,
          };

          pending.timer = setTimeout(
            () => handleRequestTimeout(pending, effectiveTimeoutMs),
            effectiveTimeoutMs
          );
          pending.timer.unref?.();

          pendingRequests.set(reqId, pending);
          client.pendingByClientReqId.set(clientReqId, reqId);

          const sent = extWs.sendJson(
            makeMessage(WS_MSG_TYPES.REQUEST, {
              id: reqId,
              action,
              params,
              timeoutMs: effectiveTimeoutMs,
              clientId: client.id,
            })
          );

          if (!sent) {
            removePendingRequest(reqId);
            client.send(
              makeMessage(IPC_MSG_TYPES.RESULT, {
                id: clientReqId,
                ok: false,
                error: makeError(
                  ERROR_CODES.EXTENSION_NOT_CONNECTED,
                  'Failed to send request to Chrome extension WebSocket.'
                ),
              })
            );
          }
          return;
        }

        case IPC_MSG_TYPES.CANCEL: {
          const targetClientReqId = msg.id;
          const reqId = client.pendingByClientReqId.get(targetClientReqId);
          if (reqId) {
            const pending = removePendingRequest(reqId);
            if (pending) {
              if (activeExtension && activeExtension === pending.extWs && activeExtension.isOpen) {
                activeExtension.sendJson(
                  makeMessage(WS_MSG_TYPES.CANCEL, {
                    id: reqId,
                    reason: typeof msg.reason === 'string' ? msg.reason : 'client_cancelled',
                  })
                );
              }
              client.send(
                makeMessage(IPC_MSG_TYPES.RESULT, {
                  id: targetClientReqId,
                  ok: false,
                  error: makeError(ERROR_CODES.EXECUTION_ERROR, 'Request cancelled by client.'),
                })
              );
            }
          }
          return;
        }

        default: {
          client.send(
            makeMessage(IPC_MSG_TYPES.ERROR, {
              ...(msg.id !== undefined ? { id: msg.id } : {}),
              error: makeError(
                ERROR_CODES.INVALID_PARAMS,
                `Unknown IPC message type: ${String(msg.type)}`
              ),
            })
          );
        }
      }
    };

    const ipcParser = new NdjsonLineParser({
      maxLineBytes: MAX_IPC_LINE_BYTES,
      onLine(rawLine) {
        const parsed = safeJsonParse(rawLine);
        if (!parsed.ok) {
          client.send(
            makeMessage(IPC_MSG_TYPES.ERROR, {
              error: makeError(ERROR_CODES.INVALID_PARAMS, `Invalid IPC JSON: ${parsed.error}`),
            })
          );
        } else {
          handleIpcMessage(parsed.value);
        }
      },
      onOverflow() {
        client.send(
          makeMessage(IPC_MSG_TYPES.ERROR, {
            error: makeError(ERROR_CODES.INVALID_PARAMS, 'IPC message exceeds maximum line length.'),
          })
        );
        socket.destroy();
      },
    });

    socket.on('data', (chunk) => {
      ipcParser.push(chunk);
    });

    const cleanupClient = () => {
      if (!mcpClients.has(clientId)) return;
      mcpClients.delete(clientId);
      ipcParser.reset();

      // O(k) cancel of in-flight requests owned by this disconnected client
      for (const reqId of Array.from(client.pendingByClientReqId.values())) {
        const pending = removePendingRequest(reqId);
        if (!pending) continue;
        if (activeExtension && activeExtension === pending.extWs && activeExtension.isOpen) {
          activeExtension.sendJson(
            makeMessage(WS_MSG_TYPES.CANCEL, {
              id: reqId,
              reason: 'client_disconnected',
            })
          );
        }
      }

      armIdleTimerIfNeeded();
    };

    socket.on('error', () => cleanupClient());
    socket.on('close', () => cleanupClient());
  });

  const listenIpc = () =>
    new Promise((resolve, reject) => {
      const onError = (err) => {
        ipcServer.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        ipcServer.off('error', onError);
        resolve();
      };
      ipcServer.once('error', onError);
      ipcServer.once('listening', onListening);
      ipcServer.listen(socketPath);
    });

  try {
    await listenIpc();
    boundSocket = true;
  } catch (err) {
    if (err && err.code === 'EADDRINUSE') {
      const converged = await waitForExistingDaemon(socketPath, 500);
      if (converged) {
        await wsServer.close();
        log.info('Unix socket already owned by live bridge daemon; converging cleanly', {
          socketPath,
        });
        return {
          alreadyRunning: true,
          host,
          port,
          socketPath,
          pidFile,
          stop: async () => {},
        };
      }
      // Only unlink & retry if no live PID owns bridge.pid
      const existingPid = readPidFile(pidFile);
      if (existingPid && isPidAlive(existingPid)) {
        await wsServer.close();
        throw err;
      }
      safeUnlink(socketPath);
      try {
        await listenIpc();
        boundSocket = true;
      } catch (retryErr) {
        await wsServer.close();
        throw retryErr;
      }
    } else {
      await wsServer.close();
      throw err;
    }
  }

  // Restrict Unix socket to owner read/write (0600)
  try {
    fs.chmodSync(socketPath, 0o600);
  } catch {
    // Ignore chmod failures on unusual filesystems
  }

  // Write bridge.pid with 0600 permissions
  try {
    fs.writeFileSync(pidFile, `${process.pid}\n`, { mode: 0o600 });
    fs.chmodSync(pidFile, 0o600);
    wrotePid = true;
  } catch (err) {
    log.warn('Failed to write bridge.pid', { error: err instanceof Error ? err.message : String(err) });
  }

  // Arm initial idle timer if configured (will cancel as soon as an MCP client connects)
  armIdleTimerIfNeeded();

  let onSigInt = null;
  let onSigTerm = null;

  const stop = async () => {
    if (stopping) return;
    stopping = true;
    clearIdleTimer();

    if (onSigInt) {
      process.off('SIGINT', onSigInt);
      onSigInt = null;
    }
    if (onSigTerm) {
      process.off('SIGTERM', onSigTerm);
      onSigTerm = null;
    }

    rejectPendingRequests(
      makeError(ERROR_CODES.BRIDGE_UNAVAILABLE, 'Bridge daemon is shutting down.')
    );

    for (const client of Array.from(mcpClients.values())) {
      try {
        client.socket.destroy();
      } catch {
        // ignore
      }
    }
    mcpClients.clear();

    await new Promise((resolve) => {
      if (!ipcServer.listening) {
        resolve();
        return;
      }
      ipcServer.close(() => resolve());
    });

    await wsServer.close(WS_CLOSE_CODES.SERVER_SHUTDOWN, 'Bridge shutting down');

    if (boundSocket) {
      safeUnlink(socketPath);
      boundSocket = false;
    }
    if (wrotePid && readPidFile(pidFile) === process.pid) {
      safeUnlink(pidFile);
      wrotePid = false;
    }
  };

  if (options.handleSignals) {
    const handleSignal = (signal) => {
      log.info(`Received ${signal}; shutting down bridge daemon`);
      stop()
        .catch(() => {})
        .finally(() => process.exit(0));
    };
    onSigInt = () => handleSignal('SIGINT');
    onSigTerm = () => handleSignal('SIGTERM');
    process.on('SIGINT', onSigInt);
    process.on('SIGTERM', onSigTerm);
  }

  log.info('Antigravity Chrome bridge daemon started', {
    pid: process.pid,
    host,
    port: wsServer.port,
    socketPath,
  });

  return {
    alreadyRunning: false,
    host,
    port: wsServer.port,
    socketPath,
    pidFile,
    wsServer,
    ipcServer,
    getStatus,
    getHealth,
    stop,
  };
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  try {
    const selfReal = fs.realpathSync(fileURLToPath(import.meta.url));
    const entryReal = fs.realpathSync(path.resolve(process.argv[1]));
    return selfReal === entryReal;
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

if (isExecutedDirectly()) {
  const cliOptions = { handleSignals: true, exitOnIdle: true };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--host' && argv[i + 1]) {
      const h = argv[++i].trim();
      if (!isValidBridgeHost(h)) {
        process.stderr.write(`[antigravity-chrome:bridge] [error] Invalid --host value: ${h}\n`);
        process.exit(1);
      }
      cliOptions.host = h;
    } else if (argv[i] === '--port' && argv[i + 1]) {
      const p = Number(argv[++i]);
      if (Number.isInteger(p) && p >= 0 && p <= 65535) {
        cliOptions.port = p;
      }
    }
  }
  startBridgeDaemon(cliOptions)
    .then((daemon) => {
      if (daemon.alreadyRunning) {
        process.exit(0);
      }
    })
    .catch((err) => {
      process.stderr.write(
        `[antigravity-chrome:bridge] [error] Failed to start bridge daemon: ${
          err instanceof Error ? err.stack || err.message : String(err)
        }\n`
      );
      process.exit(1);
    });
}
