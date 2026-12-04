/**
 * Antigravity Chrome — Node-side Configuration, Paths & Token Loader
 *
 * Respects environment variable overrides for fully isolated testing:
 *   - ANTIGRAVITY_CHROME_DIR             (default: ~/.antigravity-chrome)
 *   - ANTIGRAVITY_CHROME_PORT            (default: config.json port or 18792; 0 allowed for ephemeral test port)
 *   - ANTIGRAVITY_CHROME_TOKEN           (default: config.json token)
 *   - ANTIGRAVITY_CHROME_SOCKET          (default: <configDir>/bridge.sock)
 *   - ANTIGRAVITY_CHROME_IDLE_TIMEOUT_MS (default: 600000; 0 disables idle shutdown)
 *   - ANTIGRAVITY_CHROME_LOG_LEVEL       (default: "info")
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DEFAULT_HOST, DEFAULT_PORT, isValidBridgeHost } from './protocol.mjs';

export const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes
export const DEFAULT_LOG_LEVEL = 'info';

/**
 * macOS AF_UNIX sun_path max is 104 bytes (including NUL terminator -> 103 usable bytes).
 * Linux AF_UNIX sun_path max is 108 bytes (107 usable bytes).
 */
export function getMaxSocketPathBytes(platform = process.platform) {
  return platform === 'darwin' ? 103 : 107;
}

/**
 * Check whether a Unix socket path fits within the OS sun_path limit.
 * @param {string} socketPath
 * @param {string} [platform]
 */
export function validateSocketPathLength(socketPath, platform = process.platform) {
  const bytes = Buffer.byteLength(socketPath, 'utf8');
  const maxBytes = getMaxSocketPathBytes(platform);
  return {
    ok: bytes <= maxBytes,
    bytes,
    maxBytes,
  };
}

/**
 * Resolve the runtime config directory.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function getConfigDir(env = process.env) {
  const override = env.ANTIGRAVITY_CHROME_DIR;
  if (override && override.trim()) {
    return path.resolve(override.trim());
  }
  return path.join(os.homedir(), '.antigravity-chrome');
}

/**
 * Resolve all runtime file paths for the bridge and config store.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function getConfigPaths(env = process.env) {
  const configDir = getConfigDir(env);
  const socketOverride = env.ANTIGRAVITY_CHROME_SOCKET?.trim();
  const socketPath = socketOverride
    ? path.resolve(socketOverride)
    : path.join(configDir, 'bridge.sock');

  return {
    configDir,
    configFile: path.join(configDir, 'config.json'),
    socketPath,
    pidFile: path.join(configDir, 'bridge.pid'),
    logFile: path.join(configDir, 'bridge.log'),
    lockFile: path.join(configDir, 'bridge.lock'),
  };
}

/**
 * Generate a cryptographically random 256-bit hex auth token (64 lowercase hex chars).
 */
export function generateToken() {
  return crypto.randomBytes(32).toString('hex');
}

/**
 * Constant-time token comparison using SHA-256 digests so length differences cannot leak timing.
 * @param {unknown} provided
 * @param {unknown} expected
 * @returns {boolean}
 */
export function timingSafeTokenEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  if (provided.length === 0 || expected.length === 0) return false;
  const a = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

/**
 * Parse a port integer from string/number. Allows 0..65535 (0 = ephemeral OS port).
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
function parsePort(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Number(value);
  if (Number.isInteger(num) && num >= 0 && num <= 65535) {
    return num;
  }
  return fallback;
}

/**
 * Parse a non-negative integer timeout.
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
function parseNonNegativeInt(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Number(value);
  if (Number.isInteger(num) && num >= 0) {
    return num;
  }
  return fallback;
}

/**
 * Read persisted JSON config file if it exists; returns {} if missing or unreadable.
 * @param {string} configFile
 * @returns {Record<string, unknown>}
 */
export function readConfigFile(configFile) {
  try {
    if (!fs.existsSync(configFile)) return {};
    const raw = fs.readFileSync(configFile, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Load effective runtime configuration (defaults <- config.json <- environment variables).
 * Does NOT create files on disk.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function loadConfig(env = process.env) {
  const paths = getConfigPaths(env);
  const fileCfg = readConfigFile(paths.configFile);

  const hostFromFile =
    typeof fileCfg.host === 'string' && isValidBridgeHost(fileCfg.host)
      ? fileCfg.host.trim()
      : DEFAULT_HOST;
  const hostFromEnv =
    typeof env.ANTIGRAVITY_CHROME_HOST === 'string' && isValidBridgeHost(env.ANTIGRAVITY_CHROME_HOST)
      ? env.ANTIGRAVITY_CHROME_HOST.trim()
      : '';
  const host = hostFromEnv || hostFromFile;

  const useTlsRaw = env.ANTIGRAVITY_CHROME_USE_TLS ?? fileCfg.useTls;
  const useTls = useTlsRaw === true || useTlsRaw === 'true' || useTlsRaw === '1';

  const portFromFile = parsePort(fileCfg.port, DEFAULT_PORT);
  const port = parsePort(env.ANTIGRAVITY_CHROME_PORT, portFromFile);

  const tokenFromFile = typeof fileCfg.token === 'string' ? fileCfg.token.trim() : '';
  const tokenFromEnv = typeof env.ANTIGRAVITY_CHROME_TOKEN === 'string' ? env.ANTIGRAVITY_CHROME_TOKEN.trim() : '';
  const token = tokenFromEnv || tokenFromFile;

  const idleFromFile = parseNonNegativeInt(fileCfg.idleTimeoutMs, DEFAULT_IDLE_TIMEOUT_MS);
  const idleTimeoutMs = parseNonNegativeInt(env.ANTIGRAVITY_CHROME_IDLE_TIMEOUT_MS, idleFromFile);

  const logLevel = (env.ANTIGRAVITY_CHROME_LOG_LEVEL || fileCfg.logLevel || DEFAULT_LOG_LEVEL)
    .toString()
    .toLowerCase();

  const socketPathCheck = validateSocketPathLength(paths.socketPath);

  return {
    ...paths,
    host,
    useTls,
    port,
    token,
    idleTimeoutMs,
    logLevel,
    configured: token.length > 0,
    socketPathValid: socketPathCheck.ok,
    socketPathBytes: socketPathCheck.bytes,
    socketPathMaxBytes: socketPathCheck.maxBytes,
  };
}

/**
 * Atomically write JSON data to a file with restricted permissions (default 0600).
 * @param {string} filePath
 * @param {unknown} data
 * @param {number} [mode]
 */
export function writeJsonAtomic(filePath, data, mode = 0o600) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  fs.writeFileSync(tmpPath, serialized, { mode });
  fs.chmodSync(tmpPath, mode);
  fs.renameSync(tmpPath, filePath);
}

/**
 * Ensure configDir and config.json exist with a valid token and 0600 permissions.
 * Preserves existing token/port unless explicitly overridden via options.
 *
 * @param {object} [options]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {number} [options.port]
 * @param {string} [options.token]
 * @param {boolean} [options.rotateToken]
 */
export function ensureConfig(options = {}) {
  const env = options.env || process.env;
  const paths = getConfigPaths(env);
  fs.mkdirSync(paths.configDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(paths.configDir, 0o700);
  } catch {
    // Ignore chmod failures on unusual filesystems
  }

  const existing = readConfigFile(paths.configFile);
  const existingToken = typeof existing.token === 'string' ? existing.token.trim() : '';
  const envToken = typeof env.ANTIGRAVITY_CHROME_TOKEN === 'string' ? env.ANTIGRAVITY_CHROME_TOKEN.trim() : '';

  const token =
    options.rotateToken
      ? generateToken()
      : options.token || envToken || existingToken || generateToken();

  const hostCandidate =
    options.host ?? env.ANTIGRAVITY_CHROME_HOST ?? existing.host ?? DEFAULT_HOST;
  const host = isValidBridgeHost(hostCandidate) ? String(hostCandidate).trim() : DEFAULT_HOST;

  const useTlsCandidate = options.useTls ?? env.ANTIGRAVITY_CHROME_USE_TLS ?? existing.useTls;
  const useTls = useTlsCandidate === true || useTlsCandidate === 'true' || useTlsCandidate === '1';

  const port = parsePort(
    options.port ?? env.ANTIGRAVITY_CHROME_PORT ?? existing.port,
    DEFAULT_PORT
  );

  const persisted = {
    host,
    ...(useTls ? { useTls: true } : {}),
    port,
    token,
    createdAt: typeof existing.createdAt === 'string' ? existing.createdAt : new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  writeJsonAtomic(paths.configFile, persisted, 0o600);
  return loadConfig(env);
}

/**
 * Provision `extension/config.local.json` so the unpacked MV3 extension automatically
 * discovers the local bridge port and auth token without manual copy-paste.
 *
 * @param {string} extensionDir
 * @param {{ port: number, token: string }} config
 */
export function writeExtensionLocalConfig(extensionDir, config) {
  if (!extensionDir) {
    throw new Error('extensionDir is required');
  }
  if (!config || typeof config.token !== 'string' || !config.token) {
    throw new Error('config.token is required');
  }
  const targetFile = path.join(extensionDir, 'config.local.json');
  const host =
    typeof config.host === 'string' && isValidBridgeHost(config.host)
      ? config.host.trim()
      : DEFAULT_HOST;
  const payload = {
    host,
    ...(config.useTls ? { useTls: true } : {}),
    port: parsePort(config.port, DEFAULT_PORT),
    token: config.token,
    provisionedAt: new Date().toISOString(),
  };
  writeJsonAtomic(targetFile, payload, 0o600);
  return targetFile;
}
