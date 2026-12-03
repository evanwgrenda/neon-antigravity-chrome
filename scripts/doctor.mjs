#!/usr/bin/env node
/**
 * Antigravity Chrome — Diagnostic Doctor CLI
 *
 * Verifies Node version, shared/extension protocol sync, runtime config & permissions,
 * extension/config.local.json token parity, live bridge /health endpoint, Google Chrome
 * installation, and installed Antigravity plugin manifest & mcp_config.json validity.
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadConfig,
  timingSafeTokenEqual,
} from '../shared/config.mjs';
import {
  DEFAULT_HOST,
  HEALTH_PATH,
  MCP_SERVER_NAME,
  PLUGIN_NAME,
  PROTOCOL_VERSION,
} from '../shared/protocol.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const ALLOWED_PLUGIN_MANIFEST_KEYS = new Set([
  'name',
  'displayName',
  'description',
  'version',
  'logo',
  'suggestedPrompts',
  'author',
  'homepage',
  'repository',
  'disabled',
]);

function printUsage() {
  console.log(`Usage: node scripts/doctor.mjs [options]

Run diagnostics for Antigravity Chrome.

Options:
  --json               Print structured JSON report to stdout
  --plugin-dir <path>  Installed plugin directory to verify
                       (default: ~/.gemini/config/plugins/${PLUGIN_NAME})
  -h, --help           Show this help message and exit
`);
}

function parseArgs(argv) {
  let json = false;
  let pluginDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', PLUGIN_NAME);
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') {
      json = true;
    } else if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '--plugin-dir') {
      const next = argv[++i];
      if (!next) {
        throw new Error('--plugin-dir requires a path argument');
      }
      pluginDir = path.resolve(next);
    } else if (arg.startsWith('--plugin-dir=')) {
      const val = arg.slice('--plugin-dir='.length);
      if (!val) {
        throw new Error('--plugin-dir requires a path argument');
      }
      pluginDir = path.resolve(val);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return { json, pluginDir, help };
}

function formatMode(mode) {
  return `0${(mode & 0o777).toString(8).padStart(3, '0')}`;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function checkNodeVersion() {
  const version = process.versions.node;
  const major = Number(version.split('.')[0]);
  if (Number.isInteger(major) && major >= 20) {
    return {
      id: 'node_version',
      name: 'Node.js runtime',
      status: 'pass',
      message: `v${version} (${process.execPath})`,
      details: { version, major, execPath: process.execPath },
    };
  }
  return {
    id: 'node_version',
    name: 'Node.js runtime',
    status: 'fail',
    message: `Node.js >= 20 required, found v${version}`,
    fix: 'Install Node.js 20 or newer (e.g., brew install node).',
    details: { version, major, execPath: process.execPath },
  };
}

function checkProtocolSync() {
  const srcPath = path.join(REPO_ROOT, 'shared', 'protocol.mjs');
  const dstPath = path.join(REPO_ROOT, 'extension', 'shared', 'protocol.mjs');

  let srcBuf;
  try {
    srcBuf = fs.readFileSync(srcPath);
  } catch {
    return {
      id: 'protocol_sync',
      name: 'Protocol sync',
      status: 'fail',
      message: `Canonical protocol file missing: ${srcPath}`,
      fix: 'Restore shared/protocol.mjs from git.',
    };
  }

  let dstBuf;
  try {
    dstBuf = fs.readFileSync(dstPath);
  } catch {
    return {
      id: 'protocol_sync',
      name: 'Protocol sync',
      status: 'fail',
      message: `Missing synced file: ${dstPath}`,
      fix: 'npm run sync:protocol',
    };
  }

  if (srcBuf.equals(dstBuf)) {
    return {
      id: 'protocol_sync',
      name: 'Protocol sync',
      status: 'pass',
      message: `shared/protocol.mjs and extension/shared/protocol.mjs are byte-identical (${srcBuf.length} bytes)`,
      details: { bytes: srcBuf.length, protocolVersion: PROTOCOL_VERSION },
    };
  }

  return {
    id: 'protocol_sync',
    name: 'Protocol sync',
    status: 'fail',
    message: 'extension/shared/protocol.mjs is out of sync with shared/protocol.mjs',
    fix: 'npm run sync:protocol',
    details: { srcBytes: srcBuf.length, dstBytes: dstBuf.length },
  };
}

function checkRuntimeConfig(cfg) {
  let stat;
  try {
    stat = fs.statSync(cfg.configFile);
  } catch {
    if (cfg.configured) {
      return {
        id: 'runtime_config',
        name: 'Runtime config',
        status: 'warn',
        message: `Config file ${cfg.configFile} not found, but ANTIGRAVITY_CHROME_TOKEN env override is set (port ${cfg.port})`,
        fix: './scripts/install.sh',
        details: { configFile: cfg.configFile, port: cfg.port, envOverride: true },
      };
    }
    return {
      id: 'runtime_config',
      name: 'Runtime config',
      status: 'fail',
      message: `Missing runtime config file: ${cfg.configFile}`,
      fix: './scripts/install.sh',
      details: { configFile: cfg.configFile },
    };
  }

  const modeStr = formatMode(stat.mode);
  const permsOk = process.platform === 'win32' || (stat.mode & 0o077) === 0;
  let fileToken = '';
  try {
    const parsed = JSON.parse(fs.readFileSync(cfg.configFile, 'utf8'));
    if (parsed && typeof parsed.token === 'string') {
      fileToken = parsed.token.trim();
    }
  } catch {
    fileToken = '';
  }

  if (!fileToken) {
    return {
      id: 'runtime_config',
      name: 'Runtime config',
      status: 'fail',
      message: `Config file ${cfg.configFile} is missing a valid auth token`,
      fix: './scripts/install.sh --rotate-token',
      details: { configFile: cfg.configFile, mode: modeStr },
    };
  }

  if (!permsOk) {
    return {
      id: 'runtime_config',
      name: 'Runtime config',
      status: 'warn',
      message: `${cfg.configFile} has overly permissive mode ${modeStr} (expected 0600); port ${cfg.port}`,
      fix: `chmod 600 "${cfg.configFile}"`,
      details: {
        configFile: cfg.configFile,
        port: cfg.port,
        mode: modeStr,
        tokenLength: fileToken.length,
        socketPathValid: cfg.socketPathValid,
      },
    };
  }

  if (!cfg.socketPathValid) {
    return {
      id: 'runtime_config',
      name: 'Runtime config',
      status: 'warn',
      message: `Config OK (${modeStr}, port ${cfg.port}), but Unix socket path exceeds OS limit (${cfg.socketPathBytes}/${cfg.socketPathMaxBytes} bytes)`,
      fix: 'Set ANTIGRAVITY_CHROME_SOCKET to a shorter path (<= 103 bytes on macOS).',
      details: {
        configFile: cfg.configFile,
        port: cfg.port,
        mode: modeStr,
        socketPath: cfg.socketPath,
        socketPathBytes: cfg.socketPathBytes,
        socketPathMaxBytes: cfg.socketPathMaxBytes,
      },
    };
  }

  return {
    id: 'runtime_config',
    name: 'Runtime config',
    status: 'pass',
    message: `${cfg.configFile} present (mode ${modeStr}, port ${cfg.port}, ${fileToken.length}-char token)`,
    details: {
      configFile: cfg.configFile,
      port: cfg.port,
      mode: modeStr,
      tokenLength: fileToken.length,
      socketPathValid: cfg.socketPathValid,
    },
  };
}

function checkExtensionLocalConfig(cfg) {
  const extCfgPath = path.join(REPO_ROOT, 'extension', 'config.local.json');
  let stat;
  try {
    stat = fs.statSync(extCfgPath);
  } catch {
    return {
      id: 'extension_local_config',
      name: 'Extension local config',
      status: 'warn',
      message: 'extension/config.local.json not found (extension requires manual token entry unless provisioned)',
      fix: './scripts/install.sh',
      details: { path: extCfgPath, present: false },
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(extCfgPath, 'utf8'));
  } catch (err) {
    return {
      id: 'extension_local_config',
      name: 'Extension local config',
      status: 'fail',
      message: `extension/config.local.json is invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      fix: './scripts/install.sh',
      details: { path: extCfgPath },
    };
  }

  const modeStr = formatMode(stat.mode);
  const permsOk = process.platform === 'win32' || (stat.mode & 0o077) === 0;
  const extToken = typeof parsed?.token === 'string' ? parsed.token.trim() : '';
  const extPort = parsed?.port;

  if (!extToken) {
    return {
      id: 'extension_local_config',
      name: 'Extension local config',
      status: 'fail',
      message: 'extension/config.local.json is missing a token field',
      fix: './scripts/install.sh',
      details: { path: extCfgPath, mode: modeStr },
    };
  }

  if (cfg.configured && !timingSafeTokenEqual(extToken, cfg.token)) {
    return {
      id: 'extension_local_config',
      name: 'Extension local config',
      status: 'fail',
      message: 'extension/config.local.json token does not match runtime config token',
      fix: './scripts/install.sh',
      details: { path: extCfgPath, tokenMatches: false, portMatches: extPort === cfg.port },
    };
  }

  if (cfg.port !== 0 && extPort !== cfg.port) {
    return {
      id: 'extension_local_config',
      name: 'Extension local config',
      status: 'fail',
      message: `extension/config.local.json port (${extPort}) does not match runtime config port (${cfg.port})`,
      fix: './scripts/install.sh',
      details: { path: extCfgPath, tokenMatches: true, portMatches: false, extPort, runtimePort: cfg.port },
    };
  }

  if (!permsOk) {
    return {
      id: 'extension_local_config',
      name: 'Extension local config',
      status: 'warn',
      message: `Token and port match runtime config, but permissions are ${modeStr} (expected 0600)`,
      fix: `chmod 600 "${extCfgPath}"`,
      details: { path: extCfgPath, mode: modeStr, tokenMatches: true, portMatches: true },
    };
  }

  return {
    id: 'extension_local_config',
    name: 'Extension local config',
    status: 'pass',
    message: `extension/config.local.json matches runtime token and port ${extPort} (mode ${modeStr})`,
    details: { path: extCfgPath, mode: modeStr, tokenMatches: true, portMatches: true, port: extPort },
  };
}

function probeHealth(host, port, timeoutMs = 1000) {
  return new Promise((resolve) => {
    const req = http.get(
      {
        host,
        port,
        path: HEALTH_PATH,
        timeout: timeoutMs,
        agent: false,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          resolve({ ok: true, statusCode: res.statusCode, raw });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(Object.assign(new Error('Request timed out'), { code: 'ETIMEDOUT' }));
    });

    req.on('error', (err) => {
      resolve({
        ok: false,
        code: err?.code || 'ERROR',
        message: err instanceof Error ? err.message : String(err),
      });
    });
  });
}

async function checkBridgeHealth(cfg) {
  let pidFromFile = null;
  let pidAlive = false;
  try {
    const rawPid = fs.readFileSync(cfg.pidFile, 'utf8').trim();
    const parsedPid = Number(rawPid);
    if (Number.isInteger(parsedPid) && parsedPid > 1) {
      pidFromFile = parsedPid;
      pidAlive = isPidAlive(parsedPid);
    }
  } catch {
    // No pidFile present
  }

  if (cfg.port === 0) {
    return {
      id: 'bridge_health',
      name: 'Bridge daemon health',
      status: 'warn',
      message: 'Port is set to 0 (ephemeral); skipping fixed-port HTTP /health probe',
      details: { port: cfg.port, pidFromFile, pidAlive },
    };
  }

  const url = `http://${DEFAULT_HOST}:${cfg.port}${HEALTH_PATH}`;
  const res = await probeHealth(DEFAULT_HOST, cfg.port, 1000);

  if (!res.ok) {
    if (res.code === 'ECONNREFUSED') {
      return {
        id: 'bridge_health',
        name: 'Bridge daemon health',
        status: 'warn',
        message: `Bridge daemon is not currently running on ${DEFAULT_HOST}:${cfg.port} (auto-starts on demand when Antigravity calls a chrome_* tool)`,
        fix: 'Call chrome_status in Antigravity or start manually with: npm run bridge',
        details: { url, code: res.code, pidFromFile, pidAlive },
      };
    }
    return {
      id: 'bridge_health',
      name: 'Bridge daemon health',
      status: 'warn',
      message: `Unable to probe ${url} (${res.code}: ${res.message})`,
      fix: 'If running inside a restricted sandbox, run doctor.mjs in a normal terminal to probe localhost.',
      details: { url, code: res.code, pidFromFile, pidAlive },
    };
  }

  if (res.statusCode !== 200) {
    return {
      id: 'bridge_health',
      name: 'Bridge daemon health',
      status: 'fail',
      message: `${url} returned HTTP ${res.statusCode}`,
      fix: `Check whether another process is listening on port ${cfg.port}, or run ./scripts/install.sh --port <new-port>.`,
      details: { url, statusCode: res.statusCode },
    };
  }

  let body;
  try {
    body = JSON.parse(res.raw);
  } catch {
    return {
      id: 'bridge_health',
      name: 'Bridge daemon health',
      status: 'fail',
      message: `${url} returned non-JSON response`,
      fix: `Ensure no other service is using port ${cfg.port}.`,
      details: { url, statusCode: res.statusCode },
    };
  }

  if (body && typeof body === 'object' && 'token' in body) {
    return {
      id: 'bridge_health',
      name: 'Bridge daemon health',
      status: 'fail',
      message: `${url} unexpectedly exposed a token field in /health response`,
      fix: 'Inspect server/bridge-daemon.mjs and server/ws-server.mjs /health handler.',
    };
  }

  if (!body || body.ok !== true) {
    return {
      id: 'bridge_health',
      name: 'Bridge daemon health',
      status: 'fail',
      message: `${url} responded without ok: true`,
      fix: 'Restart the bridge daemon with ./scripts/uninstall.sh && ./scripts/install.sh.',
      details: { url, body },
    };
  }

  if (body.extensionConnected) {
    return {
      id: 'bridge_health',
      name: 'Bridge daemon health',
      status: 'pass',
      message: `Bridge running (PID ${body.pid ?? 'unknown'}) on ${DEFAULT_HOST}:${cfg.port}; Chrome extension connected (paused: ${Boolean(body.paused)})`,
      details: {
        url,
        pid: body.pid,
        protocolVersion: body.protocolVersion,
        extensionConnected: true,
        extensionVersion: body.extensionVersion ?? null,
        paused: Boolean(body.paused),
        mcpClients: body.mcpClients ?? 0,
      },
    };
  }

  return {
    id: 'bridge_health',
    name: 'Bridge daemon health',
    status: 'warn',
    message: `Bridge running (PID ${body.pid ?? 'unknown'}) on ${DEFAULT_HOST}:${cfg.port}, but Chrome extension is not connected yet`,
    fix: 'Open chrome://extensions, load extension/ unpacked (or reload it), and click Reconnect in the extension popup.',
    details: {
      url,
      pid: body.pid,
      protocolVersion: body.protocolVersion,
      extensionConnected: false,
      paused: Boolean(body.paused),
      mcpClients: body.mcpClients ?? 0,
    },
  };
}

function checkChromeApp() {
  if (process.platform === 'darwin') {
    const candidates = [
      '/Applications/Google Chrome.app',
      path.join(os.homedir(), 'Applications', 'Google Chrome.app'),
      '/Applications/Google Chrome Canary.app',
      path.join(os.homedir(), 'Applications', 'Google Chrome Canary.app'),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return {
          id: 'chrome_app',
          name: 'Google Chrome',
          status: 'pass',
          message: `Found at ${candidate}`,
          details: { path: candidate },
        };
      }
    }
    return {
      id: 'chrome_app',
      name: 'Google Chrome',
      status: 'warn',
      message: 'Google Chrome.app not found in /Applications or ~/Applications',
      fix: 'Install Google Chrome or verify its location on macOS.',
      details: { checked: candidates },
    };
  }

  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const bins = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'];
  for (const dir of pathDirs) {
    for (const bin of bins) {
      const full = path.join(dir, bin);
      if (fs.existsSync(full)) {
        return {
          id: 'chrome_app',
          name: 'Google Chrome',
          status: 'pass',
          message: `Found at ${full}`,
          details: { path: full },
        };
      }
    }
  }

  return {
    id: 'chrome_app',
    name: 'Google Chrome',
    status: 'warn',
    message: 'Google Chrome binary not detected in default locations',
    fix: 'Install Google Chrome to use the Antigravity Chrome extension.',
  };
}

function checkPluginInstall(pluginDir) {
  if (!fs.existsSync(pluginDir)) {
    return {
      id: 'plugin_install',
      name: 'Antigravity plugin',
      status: 'fail',
      message: `Installed plugin directory not found: ${pluginDir}`,
      fix: './scripts/install.sh',
      details: { pluginDir },
    };
  }

  const manifestPath = path.join(pluginDir, 'plugin.json');
  const mcpPath = path.join(pluginDir, 'mcp_config.json');
  const rulesPath = path.join(pluginDir, 'rules', 'AGENTS.md');
  const skillPath = path.join(pluginDir, 'skills', 'chrome-control', 'SKILL.md');

  let manifestRaw;
  try {
    manifestRaw = fs.readFileSync(manifestPath, 'utf8');
  } catch {
    return {
      id: 'plugin_install',
      name: 'Antigravity plugin',
      status: 'fail',
      message: `Missing plugin.json in ${pluginDir}`,
      fix: './scripts/install.sh',
      details: { pluginDir },
    };
  }

  let manifest;
  try {
    manifest = JSON.parse(manifestRaw);
  } catch (err) {
    return {
      id: 'plugin_install',
      name: 'Antigravity plugin',
      status: 'fail',
      message: `Invalid plugin.json: ${err instanceof Error ? err.message : String(err)}`,
      fix: './scripts/install.sh',
      details: { manifestPath },
    };
  }

  const unknownKeys = Object.keys(manifest || {}).filter((k) => !ALLOWED_PLUGIN_MANIFEST_KEYS.has(k));
  if (unknownKeys.length > 0) {
    return {
      id: 'plugin_install',
      name: 'Antigravity plugin',
      status: 'fail',
      message: `plugin.json contains unsupported top-level field(s): ${unknownKeys.join(', ')}`,
      fix: 'Remove unsupported fields from plugin/plugin.json.',
      details: { manifestPath, unknownKeys },
    };
  }

  if (manifest.name !== PLUGIN_NAME) {
    return {
      id: 'plugin_install',
      name: 'Antigravity plugin',
      status: 'fail',
      message: `plugin.json name is "${manifest.name}", expected "${PLUGIN_NAME}"`,
      fix: `Set "name": "${PLUGIN_NAME}" in plugin/plugin.json.`,
    };
  }

  if (manifest.logo) {
    const logoPath = path.join(pluginDir, manifest.logo);
    if (!fs.existsSync(logoPath)) {
      return {
        id: 'plugin_install',
        name: 'Antigravity plugin',
        status: 'fail',
        message: `Manifest logo missing at ${logoPath}`,
        fix: './scripts/install.sh',
      };
    }
  }

  if (!fs.existsSync(rulesPath) || !fs.existsSync(skillPath)) {
    return {
      id: 'plugin_install',
      name: 'Antigravity plugin',
      status: 'fail',
      message: `Plugin bundle missing rules/AGENTS.md or skills/chrome-control/SKILL.md in ${pluginDir}`,
      fix: './scripts/install.sh',
    };
  }

  let mcpRaw;
  try {
    mcpRaw = fs.readFileSync(mcpPath, 'utf8');
  } catch {
    return {
      id: 'plugin_install',
      name: 'Antigravity plugin',
      status: 'fail',
      message: `Missing mcp_config.json in ${pluginDir}`,
      fix: './scripts/install.sh',
    };
  }

  let mcpCfg;
  try {
    mcpCfg = JSON.parse(mcpRaw);
  } catch (err) {
    return {
      id: 'plugin_install',
      name: 'Antigravity plugin',
      status: 'fail',
      message: `Invalid mcp_config.json: ${err instanceof Error ? err.message : String(err)}`,
      fix: './scripts/install.sh',
    };
  }

  const serverEntry = mcpCfg?.mcpServers?.[MCP_SERVER_NAME];
  if (!serverEntry || typeof serverEntry.command !== 'string' || !Array.isArray(serverEntry.args) || serverEntry.args.length === 0) {
    return {
      id: 'plugin_install',
      name: 'Antigravity plugin',
      status: 'fail',
      message: `mcp_config.json missing valid mcpServers["${MCP_SERVER_NAME}"] stdio entry`,
      fix: './scripts/install.sh',
    };
  }

  const cmdPath = serverEntry.command;
  const serverScript = serverEntry.args[0];

  if (path.isAbsolute(cmdPath) && !fs.existsSync(cmdPath)) {
    return {
      id: 'plugin_install',
      name: 'Antigravity plugin',
      status: 'fail',
      message: `mcp_config.json command does not exist: ${cmdPath}`,
      fix: './scripts/install.sh',
      details: { mcpPath, command: cmdPath },
    };
  }

  if (!fs.existsSync(serverScript)) {
    return {
      id: 'plugin_install',
      name: 'Antigravity plugin',
      status: 'warn',
      message: `Manifest & mcp_config.json valid, but MCP server script not found at ${serverScript}`,
      fix: 'Ensure server/mcp-server.mjs exists and re-run ./scripts/install.sh.',
      details: { pluginDir, command: cmdPath, serverScript },
    };
  }

  return {
    id: 'plugin_install',
    name: 'Antigravity plugin',
    status: 'pass',
    message: `Installed at ${pluginDir} (v${manifest.version || '0.1.0'}, MCP server "${MCP_SERVER_NAME}")`,
    details: {
      pluginDir,
      name: manifest.name,
      version: manifest.version || null,
      command: cmdPath,
      serverScript,
    },
  };
}

function renderHumanReport(report) {
  console.log('Antigravity Chrome Doctor');
  console.log('=========================');
  console.log(`Config dir : ${report.configDir}`);
  console.log(`Plugin dir : ${report.pluginDir}`);
  console.log(`Bridge port: ${report.port}`);
  console.log('');

  const labelWidth = Math.max(...report.checks.map((c) => c.name.length), 18);
  const badges = { pass: 'PASS', warn: 'WARN', fail: 'FAIL' };

  for (const check of report.checks) {
    const badge = badges[check.status] || check.status.toUpperCase();
    const padded = check.name.padEnd(labelWidth, ' ');
    console.log(`[${badge}] ${padded}  ${check.message}`);
  }

  console.log('');
  console.log(
    `Summary: ${report.summary.pass} passed, ${report.summary.warn} warning(s), ${report.summary.fail} failed`
  );

  const fixes = report.checks.filter((c) => c.status !== 'pass' && c.fix);
  if (fixes.length > 0) {
    console.log('');
    console.log('Suggested fixes:');
    for (const item of fixes) {
      console.log(`  - ${item.name}: ${item.fix}`);
    }
  }
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    console.error('Run with --help for usage.');
    process.exit(2);
  }

  if (opts.help) {
    printUsage();
    process.exit(0);
  }

  const cfg = loadConfig(process.env);
  // Start async /health probe first so network I/O overlaps local disk checks
  const healthPromise = checkBridgeHealth(cfg);
  const nodeCheck = checkNodeVersion();
  const syncCheck = checkProtocolSync();
  const runtimeCfgCheck = checkRuntimeConfig(cfg);
  const extCfgCheck = checkExtensionLocalConfig(cfg);
  const chromeCheck = checkChromeApp();
  const pluginCheck = checkPluginInstall(opts.pluginDir);
  const healthCheck = await healthPromise;

  const checks = [
    nodeCheck,
    syncCheck,
    runtimeCfgCheck,
    extCfgCheck,
    healthCheck,
    chromeCheck,
    pluginCheck,
  ];

  const summary = {
    pass: checks.filter((c) => c.status === 'pass').length,
    warn: checks.filter((c) => c.status === 'warn').length,
    fail: checks.filter((c) => c.status === 'fail').length,
  };

  const report = {
    ok: summary.fail === 0,
    summary,
    configDir: cfg.configDir,
    pluginDir: opts.pluginDir,
    port: cfg.port,
    checks,
  };

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    renderHumanReport(report);
  }

  process.exit(report.ok ? 0 : 1);
}

await main();
