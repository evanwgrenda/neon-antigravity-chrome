/**
 * Antigravity Chrome — Loopback WebSocket Client
 *
 * Manages local bridge configuration discovery (`config.local.json` vs `chrome.storage.local`),
 * authenticated `hello`/`hello_ack` handshake, 20s MV3 keepalive ping/pong heartbeat,
 * 50s liveness timeout, and jittered exponential reconnect backoff.
 */

import {
  AUTH_TIMEOUT_MS,
  DEFAULT_HOST,
  DEFAULT_PORT,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_TIMEOUT_MS,
  PROTOCOL_VERSION,
  WS_CLOSE_CODES,
  WS_MSG_TYPES,
  WS_PATH,
  isTailscaleHost,
  isValidBridgeHost,
  makeMessage,
  safeJsonParse,
} from '../shared/protocol.mjs';

const STORAGE_KEY_CONNECTION = 'connectionConfig';
const INITIAL_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 15_000;
const AUTH_RETRY_DELAY_MS = 30_000;
const REPLACED_RETRY_DELAY_MS = 60_000;

function isValidPort(value) {
  const num = Number(value);
  return Number.isInteger(num) && num >= 1 && num <= 65535;
}

function maskToken(token) {
  if (typeof token !== 'string' || token.length === 0) return '';
  if (token.length <= 8) return '••••••••';
  return `${token.slice(0, 4)}••••••${token.slice(-4)}`;
}

function jitteredDelay(baseMs) {
  const factor = 0.8 + Math.random() * 0.4; // ±20% jitter
  return Math.max(100, Math.round(baseMs * factor));
}

export class BridgeWsClient {
  /**
   * @param {{
   *   getHelloPayload: () => Record<string, unknown>,
   *   onMessage: (msg: Record<string, unknown>) => void,
   *   onStateChange?: (state: ReturnType<BridgeWsClient['getConnectionState']>) => void,
   *   onConnected?: (ack: Record<string, unknown>) => void,
   *   onDisconnected?: (info: { code?: number, reason?: string }) => void,
   * }} hooks
   */
  constructor(hooks) {
    this._hooks = hooks;
    this._ws = null;
    this._authenticated = false;
    this._intentionalDisconnect = false;
    this._connectingPromise = null;

    this._connectionStatus = 'disconnected'; // 'connected' | 'connecting' | 'disconnected' | 'auth_error'
    this._configSource = 'none'; // 'local_file' | 'storage' | 'none'
    this._useLocalConfig = true;
    this._host = DEFAULT_HOST;
    this._useTls = false;
    this._port = DEFAULT_PORT;
    this._token = '';
    this._lastError = null;

    this._backoffAttempt = 0;
    this._replacedUntil = 0;
    this._reconnectTimer = null;
    this._heartbeatTimer = null;
    this._authTimer = null;
    this._lastPongAt = 0;
    this._lastPingSentAt = 0;
    this._heartbeatIntervalMs = HEARTBEAT_INTERVAL_MS;
  }

  /**
   * Load connection configuration from `chrome.storage.local` and/or `config.local.json`.
   * Checks `chrome.storage.local` override first if user explicitly disabled local file config
   * (`useLocalConfig === false`); otherwise fetches `config.local.json` gracefully and falls
   * back to `chrome.storage.local` + default port 18792.
   */
  async loadConnectionConfig() {
    let stored = null;
    try {
      const result = await chrome.storage.local.get([STORAGE_KEY_CONNECTION]);
      if (result && typeof result[STORAGE_KEY_CONNECTION] === 'object' && result[STORAGE_KEY_CONNECTION] !== null) {
        stored = result[STORAGE_KEY_CONNECTION];
      }
    } catch {
      stored = null;
    }

    const useLocalConfig = stored?.useLocalConfig !== false;
    this._useLocalConfig = useLocalConfig;

    if (!useLocalConfig) {
      const host = isValidBridgeHost(stored?.host) ? stored.host.trim() : DEFAULT_HOST;
      const useTls = Boolean(stored?.useTls);
      const port = isValidPort(stored?.port) ? Number(stored.port) : DEFAULT_PORT;
      const token = typeof stored?.token === 'string' ? stored.token.trim() : '';
      this._host = host;
      this._useTls = useTls;
      this._port = port;
      this._token = token;
      this._configSource = token ? 'storage' : 'none';
      return { host, useTls, port, token, configSource: this._configSource, useLocalConfig: false };
    }

    // Attempt to read packaged `config.local.json` provisioned by scripts/install.sh.
    try {
      const url = chrome.runtime.getURL('config.local.json');
      const response = await fetch(url, { cache: 'no-store' });
      if (response.ok) {
        const parsed = await response.json();
        const localToken = typeof parsed?.token === 'string' ? parsed.token.trim() : '';
        const localPort = isValidPort(parsed?.port) ? Number(parsed.port) : DEFAULT_PORT;
        const localHost = isValidBridgeHost(parsed?.host) ? parsed.host.trim() : DEFAULT_HOST;
        const localUseTls = Boolean(parsed?.useTls);
        if (localToken) {
          this._host = localHost;
          this._useTls = localUseTls;
          this._port = localPort;
          this._token = localToken;
          this._configSource = 'local_file';
          return {
            host: localHost,
            useTls: localUseTls,
            port: localPort,
            token: localToken,
            configSource: 'local_file',
            useLocalConfig: true,
          };
        }
      }
    } catch {
      // Missing or unreadable config.local.json is expected before install.sh runs.
    }

    // Fallback to chrome.storage.local + default host/port.
    const fallbackHost = isValidBridgeHost(stored?.host) ? stored.host.trim() : DEFAULT_HOST;
    const fallbackUseTls = Boolean(stored?.useTls);
    const fallbackPort = isValidPort(stored?.port) ? Number(stored.port) : DEFAULT_PORT;
    const fallbackToken = typeof stored?.token === 'string' ? stored.token.trim() : '';
    this._host = fallbackHost;
    this._useTls = fallbackUseTls;
    this._port = fallbackPort;
    this._token = fallbackToken;
    this._configSource = fallbackToken ? 'storage' : 'none';
    return {
      host: fallbackHost,
      useTls: fallbackUseTls,
      port: fallbackPort,
      token: fallbackToken,
      configSource: this._configSource,
      useLocalConfig: true,
    };
  }

  /**
   * Update stored connection settings from the extension UI and reconnect immediately.
   * @param {{ port?: number, token?: string | null, useLocalConfig?: boolean }} patch
   */
  async updateConnectionConfig(patch = {}) {
    let existing = {};
    try {
      const result = await chrome.storage.local.get([STORAGE_KEY_CONNECTION]);
      if (result && typeof result[STORAGE_KEY_CONNECTION] === 'object' && result[STORAGE_KEY_CONNECTION] !== null) {
        existing = result[STORAGE_KEY_CONNECTION];
      }
    } catch {
      existing = {};
    }

    const next = { ...existing };

    if (patch.useLocalConfig === true) {
      next.useLocalConfig = true;
      if (typeof patch.host === 'string' && isValidBridgeHost(patch.host)) {
        next.host = patch.host.trim();
      }
      if (typeof patch.useTls === 'boolean') {
        next.useTls = patch.useTls;
      }
      if (patch.port !== undefined && isValidPort(patch.port)) {
        next.port = Number(patch.port);
      }
      if (typeof patch.token === 'string' && patch.token.trim()) {
        next.token = patch.token.trim();
      }
    } else {
      if (
        patch.useLocalConfig === false ||
        patch.host !== undefined ||
        patch.useTls !== undefined ||
        patch.port !== undefined ||
        patch.token !== undefined
      ) {
        next.useLocalConfig = patch.useLocalConfig === undefined ? false : Boolean(patch.useLocalConfig);
      }
      if (typeof patch.host === 'string' && isValidBridgeHost(patch.host)) {
        next.host = patch.host.trim();
      } else if (!isValidBridgeHost(next.host)) {
        next.host = this._host || DEFAULT_HOST;
      }
      if (typeof patch.useTls === 'boolean') {
        next.useTls = patch.useTls;
      }
      if (patch.port !== undefined && isValidPort(patch.port)) {
        next.port = Number(patch.port);
      } else if (!isValidPort(next.port)) {
        next.port = this._port || DEFAULT_PORT;
      }

      if (patch.token === null) {
        next.token = '';
      } else if (typeof patch.token === 'string') {
        const trimmed = patch.token.trim();
        if (trimmed) {
          next.token = trimmed;
        } else if (!next.token && this._token) {
          // Preserve currently active token when user edits only the port.
          next.token = this._token;
        }
      } else if (!next.token && this._token && next.useLocalConfig === false) {
        next.token = this._token;
      }
    }

    await chrome.storage.local.set({ [STORAGE_KEY_CONNECTION]: next });
    await this.loadConnectionConfig();
    this._emitStateChange();
    await this.reconnect();
    return this.getConnectionState();
  }

  /**
   * Open WebSocket connection to the local Bridge Daemon if not already connected/connecting.
   */
  async connect() {
    if (this._connectingPromise) {
      return this._connectingPromise;
    }
    if (this._ws && (this._ws.readyState === WebSocket.OPEN || this._ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    this._intentionalDisconnect = false;
    this._clearReconnectTimer();

    this._connectingPromise = (async () => {
      try {
        const config = await this.loadConnectionConfig();
        if (this._intentionalDisconnect) return;

        if (!config.token) {
          this._connectionStatus = 'auth_error';
          this._lastError =
            'No bridge auth token configured. Run scripts/install.sh and reload the extension, or enter a token in Connection settings.';
          this._emitStateChange();
          this._scheduleReconnect(AUTH_RETRY_DELAY_MS);
          return;
        }

        this._connectionStatus = 'connecting';
        this._emitStateChange();

        const scheme = config.useTls ? 'wss' : 'ws';
        const wsHost = config.host || DEFAULT_HOST;
        const wsUrl = `${scheme}://${wsHost}:${config.port}${WS_PATH}`;
        let ws;
        try {
          ws = new WebSocket(wsUrl);
        } catch (err) {
          this._connectionStatus = 'disconnected';
          this._lastError = `Failed to open WebSocket (${wsUrl}): ${err instanceof Error ? err.message : String(err)}`;
          this._emitStateChange();
          this._scheduleBackoffReconnect();
          return;
        }

        this._ws = ws;
        this._authenticated = false;
        this._attachSocketHandlers(ws, config.token, config.port);
      } finally {
        this._connectingPromise = null;
      }
    })();

    return this._connectingPromise;
  }

  /**
   * Ensure the bridge socket is alive; called by alarms watchdog, startup, and UI open.
   */
  async ensureConnected() {
    if (this._intentionalDisconnect) return;

    if (this._ws && this._ws.readyState === WebSocket.OPEN && this._authenticated) {
      const now = Date.now();
      if (this._lastPongAt > 0 && now - this._lastPongAt > HEARTBEAT_TIMEOUT_MS) {
        this._lastError = 'Bridge heartbeat timed out; reconnecting...';
        await this.reconnect();
        return;
      }
      // Send a keepalive ping if it has been a while since the last ping (resets MV3 SW timer).
      if (now - this._lastPingSentAt >= Math.floor(this._heartbeatIntervalMs * 0.75)) {
        this._sendPing();
      }
      return;
    }

    if (this._ws && this._ws.readyState === WebSocket.CONNECTING) {
      return;
    }

    if (this._replacedUntil > Date.now()) {
      return;
    }

    await this.connect();
  }

  /**
   * Intentionally close the WebSocket connection and stop reconnect timers.
   */
  disconnect() {
    this._intentionalDisconnect = true;
    this._clearReconnectTimer();
    this._clearHeartbeatTimer();
    this._clearAuthTimer();

    const ws = this._ws;
    this._ws = null;
    this._authenticated = false;
    this._connectionStatus = 'disconnected';

    if (ws) {
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close(WS_CLOSE_CODES.NORMAL, 'Client disconnecting');
        }
      } catch {
        // Ignore close errors
      }
    }
    this._emitStateChange();
  }

  /**
   * Force a clean immediate reconnect with reset backoff.
   */
  async reconnect() {
    this._clearReconnectTimer();
    this._clearHeartbeatTimer();
    this._clearAuthTimer();

    const oldWs = this._ws;
    this._ws = null;
    this._authenticated = false;
    this._intentionalDisconnect = false;
    this._backoffAttempt = 0;
    this._replacedUntil = 0;

    if (oldWs) {
      try {
        if (oldWs.readyState === WebSocket.OPEN || oldWs.readyState === WebSocket.CONNECTING) {
          oldWs.close(WS_CLOSE_CODES.NORMAL, 'Reconnecting');
        }
      } catch {
        // Ignore close errors
      }
    }

    await this.connect();
  }

  /**
   * Send a JSON message frame over the authenticated WebSocket.
   * @param {Record<string, unknown>} msg
   * @returns {boolean}
   */
  send(msg) {
    if (!this._ws || this._ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    if (!this._authenticated && msg?.type !== WS_MSG_TYPES.HELLO) {
      return false;
    }
    try {
      this._ws.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Snapshot of current connection state for UI and status endpoints.
   */
  getConnectionState() {
    return {
      connectionStatus: this._connectionStatus,
      configSource: this._configSource,
      host: this._host,
      useTls: this._useTls,
      isTailscale: isTailscaleHost(this._host),
      port: this._port,
      hasToken: Boolean(this._token),
      tokenPreview: maskToken(this._token),
      lastError: this._lastError,
      useLocalConfig: this._useLocalConfig,
    };
  }

  _attachSocketHandlers(ws, token, port) {
    ws.addEventListener('open', () => {
      if (this._ws !== ws) return;

      const extraPayload = this._hooks.getHelloPayload ? this._hooks.getHelloPayload() : {};
      const helloMsg = makeMessage(WS_MSG_TYPES.HELLO, {
        protocolVersion: PROTOCOL_VERSION,
        token,
        extensionId: chrome.runtime?.id || '',
        extensionVersion: chrome.runtime?.getManifest?.().version || '0.1.0',
        capabilities: {
          debugger: Boolean(chrome.debugger),
          sidePanel: Boolean(chrome.sidePanel),
          tabGroups: Boolean(chrome.tabGroups),
        },
        ...extraPayload,
      });

      this.send(helloMsg);

      this._clearAuthTimer();
      this._authTimer = setTimeout(() => {
        if (this._ws !== ws || this._authenticated) return;
        this._lastError = 'Timed out waiting for hello_ack from local bridge.';
        try {
          ws.close(WS_CLOSE_CODES.PROTOCOL_ERROR, 'Auth handshake timeout');
        } catch {
          // Ignore close errors
        }
      }, AUTH_TIMEOUT_MS + 2_000);
    });

    ws.addEventListener('message', (event) => {
      if (this._ws !== ws) return;
      if (typeof event.data !== 'string') return;

      const parsed = safeJsonParse(event.data);
      if (!parsed.ok) return;
      const msg = parsed.value;

      if (!this._authenticated) {
        if (msg.type === WS_MSG_TYPES.HELLO_ACK) {
          this._clearAuthTimer();
          if (typeof msg.protocolVersion !== 'string' || !msg.protocolVersion.trim()) {
            this._lastError = 'Invalid hello_ack received from bridge (missing protocolVersion).';
            try {
              ws.close(WS_CLOSE_CODES.PROTOCOL_ERROR, 'Invalid hello_ack');
            } catch {
              // Ignore
            }
            return;
          }

          this._authenticated = true;
          this._connectionStatus = 'connected';
          this._lastError = null;
          this._backoffAttempt = 0;
          this._lastPongAt = Date.now();
          this._lastPingSentAt = Date.now();

          const ackInterval = Number(msg.heartbeatIntervalMs);
          this._heartbeatIntervalMs =
            Number.isFinite(ackInterval) && ackInterval >= 5_000 && ackInterval <= 28_000
              ? ackInterval
              : HEARTBEAT_INTERVAL_MS;

          this._startHeartbeat(ws);
          this._emitStateChange();
          this._hooks.onConnected?.(msg);
        }
        return;
      }

      if (msg.type === WS_MSG_TYPES.PONG) {
        this._lastPongAt = Date.now();
        return;
      }

      this._hooks.onMessage?.(msg);
    });

    ws.addEventListener('error', () => {
      if (this._ws !== ws) return;
      if (!this._authenticated && !this._lastError) {
        this._lastError = `Cannot reach Antigravity bridge on ${DEFAULT_HOST}:${port}. Start an Antigravity session or run scripts/doctor.mjs.`;
      }
    });

    ws.addEventListener('close', (event) => {
      if (this._ws !== ws) return;

      const wasAuthenticated = this._authenticated;
      this._ws = null;
      this._authenticated = false;
      this._clearHeartbeatTimer();
      this._clearAuthTimer();

      if (this._intentionalDisconnect) {
        this._connectionStatus = 'disconnected';
        this._emitStateChange();
        this._hooks.onDisconnected?.({ code: event.code, reason: event.reason });
        return;
      }

      if (event.code === WS_CLOSE_CODES.UNAUTHORIZED) {
        this._connectionStatus = 'auth_error';
        this._lastError =
          'Bridge rejected authentication token (4001 Unauthorized). Re-run scripts/install.sh and reload the extension, or update your token.';
        this._scheduleReconnect(AUTH_RETRY_DELAY_MS);
      } else if (event.code === WS_CLOSE_CODES.REPLACED) {
        this._connectionStatus = 'disconnected';
        this._lastError =
          'Connection replaced by another Chrome profile or extension instance. Click Reconnect to take over.';
        this._replacedUntil = Date.now() + REPLACED_RETRY_DELAY_MS;
        this._scheduleReconnect(REPLACED_RETRY_DELAY_MS);
      } else {
        this._connectionStatus = 'disconnected';
        if (wasAuthenticated) {
          this._lastError = event.reason
            ? `Bridge disconnected (${event.reason}). Reconnecting...`
            : 'Lost connection to Antigravity bridge. Reconnecting...';
        } else {
          this._lastError = `Cannot reach Antigravity bridge on ${DEFAULT_HOST}:${port}. Retrying automatically...`;
        }
        this._scheduleBackoffReconnect();
      }

      this._emitStateChange();
      this._hooks.onDisconnected?.({ code: event.code, reason: event.reason });
    });
  }

  _startHeartbeat(ws) {
    this._clearHeartbeatTimer();
    this._heartbeatTimer = setInterval(() => {
      if (this._ws !== ws || !this._authenticated || ws.readyState !== WebSocket.OPEN) {
        this._clearHeartbeatTimer();
        return;
      }

      const now = Date.now();
      if (this._lastPongAt > 0 && now - this._lastPongAt > HEARTBEAT_TIMEOUT_MS) {
        this._lastError = 'Bridge keepalive timeout (no pong within 50s). Reconnecting...';
        try {
          ws.close(WS_CLOSE_CODES.GOING_AWAY, 'Heartbeat timeout');
        } catch {
          // Ignore
        }
        return;
      }

      this._sendPing();
    }, this._heartbeatIntervalMs);
  }

  _sendPing() {
    this._lastPingSentAt = Date.now();
    this.send(makeMessage(WS_MSG_TYPES.PING, { ts: this._lastPingSentAt }));
  }

  _scheduleBackoffReconnect() {
    const exp = Math.min(INITIAL_BACKOFF_MS * Math.pow(2, this._backoffAttempt), MAX_BACKOFF_MS);
    this._backoffAttempt = Math.min(this._backoffAttempt + 1, 10);
    this._scheduleReconnect(jitteredDelay(exp));
  }

  _scheduleReconnect(delayMs) {
    this._clearReconnectTimer();
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (!this._intentionalDisconnect) {
        void this.connect();
      }
    }, delayMs);
  }

  _clearReconnectTimer() {
    if (this._reconnectTimer !== null) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }

  _clearHeartbeatTimer() {
    if (this._heartbeatTimer !== null) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
  }

  _clearAuthTimer() {
    if (this._authTimer !== null) {
      clearTimeout(this._authTimer);
      this._authTimer = null;
    }
  }

  _emitStateChange() {
    this._hooks.onStateChange?.(this.getConnectionState());
  }
}
