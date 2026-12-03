#!/usr/bin/env node
/**
 * Antigravity Chrome — MCP Stdio JSON-RPC 2.0 Server
 *
 * Transport: Newline-delimited JSON-RPC 2.0 over stdin/stdout (NDJSON).
 * CRITICAL: stdout is reserved exclusively for valid JSON-RPC 2.0 lines.
 * All diagnostics and errors go strictly to stderr.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  MCP_PROTOCOL_VERSION,
  SUPPORTED_MCP_PROTOCOL_VERSIONS,
  MCP_SERVER_NAME,
  MCP_SERVER_VERSION,
  TOOL_NAMES,
  ERROR_CODES,
  getMcpToolList,
  validateToolArgs,
  formatMcpToolResult,
  makeError,
} from '../shared/protocol.mjs';
import { BridgeClient } from './bridge-client.mjs';
import { NdjsonLineParser } from './ndjson.mjs';

const CACHED_MCP_TOOLS = Object.freeze(getMcpToolList());

const JSONRPC_ERRORS = Object.freeze({
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
});

/**
 * Write a diagnostic message strictly to stderr (never stdout).
 * @param {string} level
 * @param {string} message
 * @param {unknown} [meta]
 */
function logStderr(level, message, meta) {
  const suffix = meta !== undefined ? ` ${JSON.stringify(meta)}` : '';
  process.stderr.write(`[antigravity-chrome:mcp] [${level}] ${message}${suffix}\n`);
}

/**
 * MCP stdio JSON-RPC 2.0 server backed by `BridgeClient`.
 */
export class McpStdioServer {
  /**
   * @param {object} [options]
   * @param {NodeJS.ReadableStream} [options.input]
   * @param {NodeJS.WritableStream} [options.output]
   * @param {BridgeClient} [options.bridgeClient]
   * @param {NodeJS.ProcessEnv} [options.env]
   * @param {() => void} [options.onShutdown]
   * @param {boolean} [options.warmOnInitialize]
   */
  constructor(options = {}) {
    this.input = options.input || process.stdin;
    this.output = options.output || process.stdout;
    this.bridgeClient =
      options.bridgeClient ||
      new BridgeClient({
        env: options.env || process.env,
        clientName: MCP_SERVER_NAME,
      });
    this.onShutdown = typeof options.onShutdown === 'function' ? options.onShutdown : null;
    this.warmOnInitialize = options.warmOnInitialize !== false;

    this._parser = new NdjsonLineParser({
      onLine: (line) => this._dispatchLine(line),
    });
    this._started = false;
    this._stopped = false;
    this._inputEnded = false;
    /** @type {Set<Promise<void>>} */
    this._inFlight = new Set();
    /** @type {Map<string | number, string>} */
    this._activeRpcToIpc = new Map();
    this._ipcCallCounter = 0;

    this._onData = this._handleData.bind(this);
    this._onEnd = this._handleEnd.bind(this);
    this._onInputError = this._handleStreamError.bind(this);
    this._onOutputError = this._handleStreamError.bind(this);
  }

  start() {
    if (this._started) return;
    this._started = true;
    this.input.on('data', this._onData);
    this.input.on('end', this._onEnd);
    this.input.on('error', this._onInputError);
    this.output.on('error', this._onOutputError);
    this.input.resume?.();
  }

  async stop() {
    if (this._stopped) return;
    this._stopped = true;

    this.input.off('data', this._onData);
    this.input.off('end', this._onEnd);
    this.input.off('error', this._onInputError);
    this.output.off('error', this._onOutputError);

    for (const ipcId of this._activeRpcToIpc.values()) {
      this.bridgeClient.cancel(ipcId, 'mcp_server_shutdown');
    }
    this._activeRpcToIpc.clear();

    this.bridgeClient.close();

    if (this.onShutdown) {
      this.onShutdown();
    }
  }

  /**
   * Write one newline-delimited JSON-RPC 2.0 object to stdout.
   * @param {Record<string, unknown>} payload
   */
  _writeJsonRpc(payload) {
    if (this._stopped || this.output.destroyed || !this.output.writable) return;
    try {
      this.output.write(`${JSON.stringify(payload)}\n`);
    } catch (err) {
      logStderr('error', 'Failed to write JSON-RPC response', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  _sendResult(id, result) {
    this._writeJsonRpc({
      jsonrpc: '2.0',
      id,
      result,
    });
  }

  _sendError(id, code, message, data) {
    this._writeJsonRpc({
      jsonrpc: '2.0',
      id: id === undefined ? null : id,
      error: {
        code,
        message,
        ...(data !== undefined ? { data } : {}),
      },
    });
  }

  /** @param {Buffer | string} chunk */
  _handleData(chunk) {
    if (this._stopped) return;
    this._parser.push(chunk);
  }

  async _handleEnd() {
    if (this._inputEnded || this._stopped) return;
    this._inputEnded = true;

    this._parser.flush();

    // Drain any in-flight tool calls before closing bridge & exiting
    if (this._inFlight.size > 0) {
      await Promise.allSettled(Array.from(this._inFlight));
    }

    await this.stop();
  }

  /** @param {Error} err */
  _handleStreamError(err) {
    // EPIPE / broken stdio pipe means host terminated cleanly
    if (err && (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED')) {
      this.stop().catch(() => {});
      return;
    }
    logStderr('error', 'MCP stdio stream error', {
      code: err?.code,
      message: err instanceof Error ? err.message : String(err),
    });
    this.stop().catch(() => {});
  }

  /** @param {string} line */
  _dispatchLine(line) {
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      this._sendError(null, JSONRPC_ERRORS.PARSE_ERROR, 'Parse error: invalid JSON');
      return;
    }

    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      this._sendError(
        null,
        JSONRPC_ERRORS.INVALID_REQUEST,
        'Invalid Request: JSON-RPC message must be a JSON object'
      );
      return;
    }

    const task = this._handleMessage(parsed).catch((err) => {
      const hasId = Object.prototype.hasOwnProperty.call(parsed, 'id') && parsed.id !== undefined;
      logStderr('error', 'Unhandled exception in MCP request handler', {
        method: parsed.method,
        error: err instanceof Error ? err.message : String(err),
      });
      if (hasId) {
        this._sendError(
          parsed.id,
          JSONRPC_ERRORS.INTERNAL_ERROR,
          err instanceof Error ? err.message : 'Internal server error'
        );
      }
    });

    this._inFlight.add(task);
    task.finally(() => {
      this._inFlight.delete(task);
    });
  }

  /** @param {Record<string, any>} msg */
  async _handleMessage(msg) {
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
    const id = hasId ? msg.id : undefined;

    if (typeof msg.method !== 'string' || msg.method.length === 0) {
      if (hasId) {
        this._sendError(
          id,
          JSONRPC_ERRORS.INVALID_REQUEST,
          'Invalid Request: "method" must be a non-empty string'
        );
      }
      return;
    }

    const method = msg.method;
    const params = msg.params;

    switch (method) {
      case 'initialize': {
        const requestedVersion =
          params && typeof params === 'object' ? params.protocolVersion : undefined;
        const protocolVersion = SUPPORTED_MCP_PROTOCOL_VERSIONS.includes(requestedVersion)
          ? requestedVersion
          : MCP_PROTOCOL_VERSION;

        if (hasId) {
          this._sendResult(id, {
            protocolVersion,
            capabilities: {
              tools: {
                listChanged: false,
              },
            },
            serverInfo: {
              name: MCP_SERVER_NAME,
              version: MCP_SERVER_VERSION,
            },
          });
        }

        // Warm up the bridge daemon connection asynchronously so the first tool call
        // does not pay cold-start latency (never blocks the initialize response).
        if (this.warmOnInitialize && !this._stopped && !this.bridgeClient.isConnected) {
          this.bridgeClient.connect().catch(() => {
            // Best-effort warmup; subsequent tool calls will surface BRIDGE_UNAVAILABLE if unreachable.
          });
        }
        return;
      }

      case 'notifications/initialized': {
        // Notification — no response
        return;
      }

      case 'notifications/cancelled': {
        const targetReqId = params && typeof params === 'object' ? params.requestId : undefined;
        if (targetReqId !== undefined && this._activeRpcToIpc.has(targetReqId)) {
          const ipcId = this._activeRpcToIpc.get(targetReqId);
          this.bridgeClient.cancel(ipcId, 'mcp_cancelled');
        }
        return;
      }

      case 'ping': {
        if (hasId) {
          this._sendResult(id, {});
        }
        return;
      }

      case 'tools/list': {
        if (hasId) {
          this._sendResult(id, {
            tools: CACHED_MCP_TOOLS,
          });
        }
        return;
      }

      case 'tools/call': {
        if (!params || typeof params !== 'object' || Array.isArray(params)) {
          if (hasId) {
            this._sendError(
              id,
              JSONRPC_ERRORS.INVALID_PARAMS,
              'Invalid params: tools/call requires an object with "name"'
            );
          }
          return;
        }

        const toolName = params.name;
        if (typeof toolName !== 'string' || toolName.length === 0) {
          if (hasId) {
            this._sendError(
              id,
              JSONRPC_ERRORS.INVALID_PARAMS,
              'Invalid params: tools/call requires a non-empty string "name"'
            );
          }
          return;
        }

        const validation = validateToolArgs(toolName, params.arguments);
        if (!validation.ok) {
          if (hasId) {
            this._sendResult(id, formatMcpToolResult(toolName, { ok: false, error: validation.error }));
          }
          return;
        }

        let response;
        if (toolName === TOOL_NAMES.STATUS) {
          response = await this.bridgeClient.status();
        } else {
          const ipcId = `mcp_call_${++this._ipcCallCounter}`;
          if (hasId && (typeof id === 'string' || typeof id === 'number')) {
            this._activeRpcToIpc.set(id, ipcId);
          }
          try {
            response = await this.bridgeClient.call(toolName, validation.value, { id: ipcId });
          } catch (err) {
            response = {
              ok: false,
              error: makeError(
                ERROR_CODES.EXECUTION_ERROR,
                err instanceof Error ? err.message : String(err)
              ),
            };
          } finally {
            if (hasId && (typeof id === 'string' || typeof id === 'number')) {
              this._activeRpcToIpc.delete(id);
            }
          }
        }

        if (hasId) {
          this._sendResult(id, formatMcpToolResult(toolName, response));
        }
        return;
      }

      default: {
        // Unknown method: respond with -32601 only if this is a request (has an id)
        if (hasId) {
          this._sendError(id, JSONRPC_ERRORS.METHOD_NOT_FOUND, `Method not found: ${method}`);
        }
      }
    }
  }
}

export function createMcpServer(options = {}) {
  return new McpStdioServer(options);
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
  const server = new McpStdioServer({
    onShutdown: () => {
      process.exit(0);
    },
  });

  const handleSignal = () => {
    server.stop().catch(() => process.exit(0));
  };

  process.on('SIGINT', handleSignal);
  process.on('SIGTERM', handleSignal);

  server.start();
}
