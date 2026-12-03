#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

PLUGIN_NAME="antigravity-chrome"
PLUGIN_DIR="${HOME}/.gemini/config/plugins/${PLUGIN_NAME}"
PURGE_CONFIG=0
SKIP_EXTENSION_CONFIG=0

usage() {
  cat <<'EOF'
Usage: scripts/uninstall.sh [options]

Stop the Antigravity Chrome bridge daemon, clean up stale socket/PID files,
and remove the installed Antigravity plugin directory.

Options:
  --plugin-dir <path>     Installed plugin directory to remove
                          (default: $HOME/.gemini/config/plugins/antigravity-chrome)
  --purge-config          Also remove the runtime config dir (~/.antigravity-chrome or
                          $ANTIGRAVITY_CHROME_DIR) and extension/config.local.json
  --skip-extension-config With --purge-config, leave extension/config.local.json untouched
  -h, --help              Show this help message and exit
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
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
    --purge-config)
      PURGE_CONFIG=1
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

CONFIG_DIR="${ANTIGRAVITY_CHROME_DIR:-${HOME}/.antigravity-chrome}"
SOCKET_PATH="${ANTIGRAVITY_CHROME_SOCKET:-${CONFIG_DIR}/bridge.sock}"
PID_FILE="${CONFIG_DIR}/bridge.pid"
LOCK_FILE="${CONFIG_DIR}/bridge.lock"

# Pure-bash lexical path normalization (avoids spawning Node subprocesses)
normalize_path() {
  local raw="$1"
  if [[ -z "${raw}" ]]; then
    printf ''
    return
  fi
  if [[ "${raw}" != /* ]]; then
    raw="${PWD}/${raw}"
  fi
  local IFS='/'
  local -a parts=()
  local -a stack=()
  read -r -a parts <<< "${raw}"
  local part
  for part in "${parts[@]}"; do
    if [[ -z "${part}" || "${part}" == "." ]]; then
      continue
    elif [[ "${part}" == ".." ]]; then
      if (( ${#stack[@]} > 0 )); then
        unset 'stack[${#stack[@]}-1]'
      fi
    else
      stack+=("${part}")
    fi
  done
  if (( ${#stack[@]} == 0 )); then
    printf '/'
  else
    local out=""
    for part in "${stack[@]}"; do
      out+="/${part}"
    done
    printf '%s' "${out}"
  fi
}

RESOLVED_PLUGIN_DIR="$(normalize_path "${PLUGIN_DIR}")"
RESOLVED_CONFIG_DIR="$(normalize_path "${CONFIG_DIR}")"
RESOLVED_HOME="$(normalize_path "${HOME}")"

# 1. Stop running bridge daemon if bridge.pid points to a live bridge/node process
if [[ -f "${PID_FILE}" ]]; then
  RAW_PID="$(tr -d '[:space:]' < "${PID_FILE}" || true)"
  if [[ "${RAW_PID}" =~ ^[0-9]+$ ]] && (( RAW_PID > 1 )); then
    if kill -0 "${RAW_PID}" 2>/dev/null; then
      CMD_LINE="$(ps -p "${RAW_PID}" -o command= 2>/dev/null || true)"
      if [[ -z "${CMD_LINE}" || "${CMD_LINE}" == *"bridge-daemon"* || "${CMD_LINE}" == *"node"* ]]; then
        echo "[1/3] Stopping bridge daemon (PID ${RAW_PID})..."
        kill -TERM "${RAW_PID}" 2>/dev/null || true
        for _ in $(seq 1 20); do
          if ! kill -0 "${RAW_PID}" 2>/dev/null; then
            break
          fi
          sleep 0.1
        done
        if kill -0 "${RAW_PID}" 2>/dev/null; then
          echo "      Bridge daemon did not exit on SIGTERM; sending SIGKILL..."
          kill -KILL "${RAW_PID}" 2>/dev/null || true
        fi
      else
        echo "[1/3] Skipping PID ${RAW_PID} (does not look like bridge-daemon: ${CMD_LINE})"
      fi
    else
      echo "[1/3] Bridge daemon PID ${RAW_PID} is not running (stale bridge.pid)."
    fi
  else
    echo "[1/3] Ignoring malformed bridge.pid."
  fi
else
  echo "[1/3] No bridge.pid found (${PID_FILE})."
fi

# Clean up stale socket, PID, and lock files
for runtime_file in "${SOCKET_PATH}" "${PID_FILE}" "${LOCK_FILE}"; do
  if [[ -e "${runtime_file}" || -L "${runtime_file}" || -S "${runtime_file}" ]]; then
    rm -f "${runtime_file}"
    echo "      Removed ${runtime_file}"
  fi
done

# 2. Remove installed plugin directory / symlinks
if [[ -z "${RESOLVED_PLUGIN_DIR}" || "${RESOLVED_PLUGIN_DIR}" == "/" || "${RESOLVED_PLUGIN_DIR}" == "${RESOLVED_HOME}" || "${RESOLVED_PLUGIN_DIR}" == "${REPO_ROOT}" || "${RESOLVED_PLUGIN_DIR}" == "${REPO_ROOT}/plugin" ]]; then
  echo "Error: Refusing to remove unsafe plugin path '${RESOLVED_PLUGIN_DIR}'." >&2
  exit 1
fi

if [[ -L "${RESOLVED_PLUGIN_DIR}" || -f "${RESOLVED_PLUGIN_DIR}" ]]; then
  rm -f "${RESOLVED_PLUGIN_DIR}"
  echo "[2/3] Removed plugin symlink/file: ${RESOLVED_PLUGIN_DIR}"
elif [[ -d "${RESOLVED_PLUGIN_DIR}" ]]; then
  rm -rf "${RESOLVED_PLUGIN_DIR}"
  echo "[2/3] Removed plugin directory: ${RESOLVED_PLUGIN_DIR}"
else
  echo "[2/3] Plugin directory already absent: ${RESOLVED_PLUGIN_DIR}"
fi

# 3. Optionally purge runtime config dir and extension/config.local.json
if (( PURGE_CONFIG == 1 )); then
  if [[ -z "${RESOLVED_CONFIG_DIR}" || "${RESOLVED_CONFIG_DIR}" == "/" || "${RESOLVED_CONFIG_DIR}" == "${RESOLVED_HOME}" || "${RESOLVED_CONFIG_DIR}" == "${REPO_ROOT}" ]]; then
    echo "Error: Refusing to purge unsafe config path '${RESOLVED_CONFIG_DIR}'." >&2
    exit 1
  fi

  EXT_LOCAL_CFG="${REPO_ROOT}/extension/config.local.json"
  DEFAULT_CONFIG_DIR="$(normalize_path "${HOME}/.antigravity-chrome")"
  SHOULD_REMOVE_EXT_CFG=0
  if (( SKIP_EXTENSION_CONFIG == 0 )) && [[ -f "${EXT_LOCAL_CFG}" || -L "${EXT_LOCAL_CFG}" ]]; then
    if [[ -z "${ANTIGRAVITY_CHROME_DIR:-}" || "${RESOLVED_CONFIG_DIR}" == "${DEFAULT_CONFIG_DIR}" ]]; then
      SHOULD_REMOVE_EXT_CFG=1
    elif [[ -f "${RESOLVED_CONFIG_DIR}/config.json" ]] && command -v node >/dev/null 2>&1; then
      if AGYC_CFG_A="${RESOLVED_CONFIG_DIR}/config.json" AGYC_CFG_B="${EXT_LOCAL_CFG}" \
        node --input-type=module -e '
          import fs from "node:fs";
          try {
            const a = JSON.parse(fs.readFileSync(process.env.AGYC_CFG_A, "utf8"));
            const b = JSON.parse(fs.readFileSync(process.env.AGYC_CFG_B, "utf8"));
            process.exit(typeof a?.token === "string" && a.token && a.token === b?.token ? 0 : 1);
          } catch { process.exit(1); }
        '; then
        SHOULD_REMOVE_EXT_CFG=1
      fi
    fi
  fi

  if [[ -d "${RESOLVED_CONFIG_DIR}" ]]; then
    rm -rf "${RESOLVED_CONFIG_DIR}"
    echo "[3/3] Purged runtime config directory: ${RESOLVED_CONFIG_DIR}"
  else
    echo "[3/3] Runtime config directory already absent: ${RESOLVED_CONFIG_DIR}"
  fi

  if (( SHOULD_REMOVE_EXT_CFG == 1 )); then
    rm -f "${EXT_LOCAL_CFG}"
    echo "      Removed ${EXT_LOCAL_CFG}"
  elif (( SKIP_EXTENSION_CONFIG == 1 )); then
    echo "      Left extension/config.local.json untouched (--skip-extension-config)"
  elif [[ -f "${EXT_LOCAL_CFG}" || -L "${EXT_LOCAL_CFG}" ]]; then
    echo "      Preserved extension/config.local.json (belongs to a different config directory)"
  fi
else
  echo "[3/3] Preserved runtime config in ${RESOLVED_CONFIG_DIR} (pass --purge-config to remove)."
fi

echo ""
echo "Uninstall complete. Remember to remove the unpacked extension in chrome://extensions if no longer needed."
