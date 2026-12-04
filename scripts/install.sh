#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

PLUGIN_NAME="antigravity-chrome"
DEFAULT_PLUGIN_DIR="${HOME}/.gemini/config/plugins/${PLUGIN_NAME}"

PLUGIN_DIR="${DEFAULT_PLUGIN_DIR}"
ROTATE_TOKEN=0
HOST_OVERRIDE=""
PORT_OVERRIDE=""
USE_TLS=0
SKIP_EXTENSION_CONFIG=0

usage() {
  cat <<'EOF'
Usage: scripts/install.sh [options]

Provision Antigravity Chrome runtime config, sync the shared protocol module,
and install the Antigravity plugin bundle.

Options:
  --rotate-token          Generate and write a fresh 256-bit auth token
  --host <host>           Set bridge bind/connect host (default: 127.0.0.1; supports Tailscale IP / *.ts.net)
  --port <N>              Set the WebSocket/HTTP bridge port (default: 18792)
  --tls                   Connect extension over wss:// (e.g. Tailscale Serve HTTPS)
  --plugin-dir <path>     Target plugin install directory
                          (default: $HOME/.gemini/config/plugins/antigravity-chrome)
  --skip-extension-config Do not write extension/config.local.json (for CI/testing)
  -h, --help              Show this help message and exit

Environment overrides (honored via shared/config.mjs):
  ANTIGRAVITY_CHROME_DIR    Runtime config dir (default: ~/.antigravity-chrome)
  ANTIGRAVITY_CHROME_PORT   Loopback bridge port override
  ANTIGRAVITY_CHROME_TOKEN  Explicit auth token override
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --rotate-token)
      ROTATE_TOKEN=1
      shift
      ;;
    --host)
      if [[ $# -lt 2 ]]; then
        echo "Error: --host requires an IP or hostname argument." >&2
        exit 2
      fi
      HOST_OVERRIDE="$2"
      shift 2
      ;;
    --host=*)
      HOST_OVERRIDE="${1#*=}"
      shift
      ;;
    --tls)
      USE_TLS=1
      shift
      ;;
    --port)
      if [[ $# -lt 2 ]]; then
        echo "Error: --port requires a numeric argument." >&2
        exit 2
      fi
      PORT_OVERRIDE="$2"
      shift 2
      ;;
    --port=*)
      PORT_OVERRIDE="${1#*=}"
      shift
      ;;
    --plugin-dir)
      if [[ $# -lt 2 ]]; then
        echo "Error: --plugin-dir requires a path argument." >&2
        exit 2
      fi
      PLUGIN_DIR="$2"
      shift 2
      ;;
    --plugin-dir=*)
      PLUGIN_DIR="${1#*=}"
      shift
      ;;
    --skip-extension-config)
      SKIP_EXTENSION_CONFIG=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: Unknown option '$1'. Run with --help for usage." >&2
      exit 2
      ;;
  esac
done

if [[ -n "${PORT_OVERRIDE}" ]]; then
  if ! [[ "${PORT_OVERRIDE}" =~ ^[0-9]+$ ]] || (( PORT_OVERRIDE < 0 || PORT_OVERRIDE > 65535 )); then
    echo "Error: --port must be an integer between 0 and 65535 (got '${PORT_OVERRIDE}')." >&2
    exit 2
  fi
fi

# Detect absolute Node.js binary once, then perform all install steps in a single Node process
NODE_BIN="$(command -v node || true)"
if [[ -z "${NODE_BIN}" ]]; then
  echo "Error: Node.js >= 20 is required, but 'node' was not found in PATH." >&2
  exit 1
fi
if [[ "${NODE_BIN}" != /* ]]; then
  NODE_BIN="$(cd "$(dirname "${NODE_BIN}")" && pwd)/$(basename "${NODE_BIN}")"
fi

AGYC_REPO_ROOT="${REPO_ROOT}" \
AGYC_NODE_BIN="${NODE_BIN}" \
AGYC_PLUGIN_DIR="${PLUGIN_DIR}" \
AGYC_DEFAULT_PLUGIN_DIR="${DEFAULT_PLUGIN_DIR}" \
AGYC_ROTATE_TOKEN="${ROTATE_TOKEN}" \
AGYC_HOST_OVERRIDE="${HOST_OVERRIDE}" \
AGYC_USE_TLS="${USE_TLS}" \
AGYC_PORT_OVERRIDE="${PORT_OVERRIDE}" \
AGYC_SKIP_EXT_CONFIG="${SKIP_EXTENSION_CONFIG}" \
"${NODE_BIN}" --input-type=module -e '
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const repoRoot = process.env.AGYC_REPO_ROOT;
const nodeBin = process.env.AGYC_NODE_BIN;
const rawPluginDir = process.env.AGYC_PLUGIN_DIR;
const defaultPluginDir = path.resolve(process.env.AGYC_DEFAULT_PLUGIN_DIR);
const rotateToken = process.env.AGYC_ROTATE_TOKEN === "1";
const rawHost = process.env.AGYC_HOST_OVERRIDE;
const useTls = process.env.AGYC_USE_TLS === "1";
const rawPort = process.env.AGYC_PORT_OVERRIDE;
const skipExtConfig = process.env.AGYC_SKIP_EXT_CONFIG === "1";

// 1. Validate Node.js >= 20
const nodeVersion = process.versions.node;
const major = Number(nodeVersion.split(".")[0]);
if (!Number.isInteger(major) || major < 20) {
  console.error(`Error: Node.js >= 20 is required (found v${nodeVersion}).`);
  process.exit(1);
}
console.log(`[1/4] Using Node.js v${nodeVersion} (${nodeBin})`);

// 2. Sync shared/protocol.mjs -> extension/shared/protocol.mjs (idempotent & atomic)
const srcProtocol = path.join(repoRoot, "shared", "protocol.mjs");
const dstProtocol = path.join(repoRoot, "extension", "shared", "protocol.mjs");
let srcBuf;
try {
  srcBuf = fs.readFileSync(srcProtocol);
} catch {
  console.error(`Error: Missing canonical protocol module at ${srcProtocol}.`);
  process.exit(1);
}
let inSync = false;
try {
  inSync = srcBuf.equals(fs.readFileSync(dstProtocol));
} catch {
  inSync = false;
}
if (inSync) {
  console.log(`[2/4] Protocol already in sync (${dstProtocol})`);
} else {
  fs.mkdirSync(path.dirname(dstProtocol), { recursive: true });
  const tmpProtocol = `${dstProtocol}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmpProtocol, srcBuf);
  fs.renameSync(tmpProtocol, dstProtocol);
  console.log("[2/4] Synced shared/protocol.mjs -> extension/shared/protocol.mjs");
}

// 3. Provision runtime config (~/.antigravity-chrome/config.json) and extension/config.local.json
console.log("[3/4] Provisioning runtime configuration...");
const configModUrl = pathToFileURL(path.join(repoRoot, "shared", "config.mjs")).href;
const { ensureConfig, writeExtensionLocalConfig } = await import(configModUrl);

const opts = { rotateToken };
if (rawHost !== undefined && rawHost !== "") {
  opts.host = rawHost;
}
if (useTls) {
  opts.useTls = true;
}
if (rawPort !== undefined && rawPort !== "") {
  opts.port = Number(rawPort);
}

const cfg = ensureConfig(opts);
console.log(`      Runtime config : ${cfg.configFile} (mode 0600, ${cfg.host}:${cfg.port}${cfg.useTls ? " wss" : ""})`);
console.log(`      Auth token     : ${rotateToken ? "rotated" : "ready"} (256-bit, redacted)`);
if (!cfg.socketPathValid) {
  console.warn(`      Warning        : Socket path exceeds OS sun_path limit (${cfg.socketPathBytes}/${cfg.socketPathMaxBytes} bytes): ${cfg.socketPath}`);
}

if (skipExtConfig) {
  console.log("      Extension cfg  : skipped (--skip-extension-config)");
} else {
  const extCfgPath = writeExtensionLocalConfig(path.join(repoRoot, "extension"), {
    host: cfg.host,
    useTls: cfg.useTls,
    port: cfg.port,
    token: cfg.token,
  });
  console.log(`      Extension cfg  : ${extCfgPath} (mode 0600)`);
}

// 4. Install Antigravity plugin bundle into resolved pluginDir
const resolvedPluginDir = path.resolve(rawPluginDir);
const sourcePluginDir = path.join(repoRoot, "plugin");
const homeDir = path.resolve(os.homedir());

if (
  resolvedPluginDir === "/" ||
  resolvedPluginDir === homeDir ||
  resolvedPluginDir === path.resolve(repoRoot) ||
  resolvedPluginDir === path.resolve(sourcePluginDir)
) {
  console.error(`Error: Refusing to install plugin into unsafe target path '\''${resolvedPluginDir}'\''.`);
  process.exit(1);
}

try {
  if (fs.lstatSync(resolvedPluginDir).isSymbolicLink()) {
    fs.unlinkSync(resolvedPluginDir);
  }
} catch {
  // Does not exist yet
}
fs.mkdirSync(resolvedPluginDir, { recursive: true });

for (const item of ["plugin.json", "README.md", "assets", "rules", "skills"]) {
  const src = path.join(sourcePluginDir, item);
  const dst = path.join(resolvedPluginDir, item);
  if (!fs.existsSync(src)) {
    console.error(`Error: Expected plugin asset missing at ${src}.`);
    process.exit(1);
  }
  try {
    const st = fs.lstatSync(dst);
    if (st.isDirectory() && !st.isSymbolicLink()) {
      fs.rmSync(dst, { recursive: true, force: true });
    } else {
      fs.unlinkSync(dst);
    }
  } catch {
    // Target does not exist
  }
  fs.symlinkSync(src, dst);
}

const mcpConfigPath = path.join(resolvedPluginDir, "mcp_config.json");
try {
  if (fs.lstatSync(mcpConfigPath).isSymbolicLink()) {
    fs.unlinkSync(mcpConfigPath);
  }
} catch {
  // Does not exist yet
}

const mcpPayload = {
  mcpServers: {
    "antigravity-chrome": {
      command: nodeBin,
      args: [path.join(repoRoot, "server", "mcp-server.mjs")],
    },
  },
};
const tmpMcp = `${mcpConfigPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
fs.writeFileSync(tmpMcp, `${JSON.stringify(mcpPayload, null, 2)}\n`, { mode: 0o644 });
fs.renameSync(tmpMcp, mcpConfigPath);

console.log(`[4/4] Installed Antigravity plugin -> ${resolvedPluginDir}`);
console.log(`      Generated MCP config -> ${mcpConfigPath}`);

const doctorFlag = resolvedPluginDir !== defaultPluginDir ? ` --plugin-dir "${resolvedPluginDir}"` : "";
console.log(`
Installation complete!

Next steps:
  1. Open chrome://extensions in Google Chrome.
  2. Enable "Developer mode" (top-right toggle).
  3. Click "Load unpacked" and select:
       ${path.join(repoRoot, "extension")}
     (If already loaded, click the Reload icon on the Antigravity Chrome card.)
  4. Verify your installation:
       node "${path.join(repoRoot, "scripts", "doctor.mjs")}"${doctorFlag}`);
'
