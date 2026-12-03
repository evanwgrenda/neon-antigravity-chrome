---
name: setup-antigravity-chrome
description: >-
  Interactive 60-second setup interviewer for anyone who clones or forks Antigravity Chrome.
  Activates when a user asks to "set this up", "customize this for me", "configure this repo",
  "run onboarding", or "how do I run this?". Provisions local auth config, installs the
  Antigravity plugin, and walks the user through loading the unpacked Chrome extension.
---

# `setup-antigravity-chrome` — Guided Setup Interviewer

Help a user who just cloned or forked **Antigravity Chrome** get connected to their live Google Chrome window in under 60 seconds.

## Step 1: Quick Interview (4 Questions)

Ask the user (via `ask_question` if available, or a single concise numbered list):

1. **Bridge Port:** Keep the default loopback port `18792`, or pick a custom port?
2. **Safety Mode:** Start with **Confirm Sensitive Actions** enabled (prompts before file uploads, JS eval, destructive clicks/dialogs) or off for faster hands-free browsing?
3. **Domain Blocklist:** Any domains to block immediately (e.g. `*.bank.com`, `mail.google.com`)?
4. **Fork / Attribution (optional):** Are you running this locally as-is, or publishing your own customized fork (if so, what is your name and GitHub handle)?

## Step 2: Provision & Install

1. If the user is customizing a fork, update `author` and `repository` in `plugin.json` and attribution in `README.md`.
2. Run the zero-dependency installer (passing `--port <N>` if customized):
   ```bash
   ./scripts/install.sh
   ```
   This syncs `shared/protocol.mjs` → `extension/shared/protocol.mjs`, generates a 256-bit shared token in `~/.antigravity-chrome/config.json` (`0600`) and `extension/config.local.json` (`0600`), and installs the plugin into `~/.gemini/config/plugins/antigravity-chrome/` with the resolved absolute `node` binary.
3. Run verification:
   ```bash
   npm run check && npm test
   node scripts/doctor.mjs
   ```

## Step 3: Load the Chrome Extension & Verify Live

Guide the user through the 3 Chrome clicks:
1. Open `chrome://extensions` in Google Chrome.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and select this repository's `extension/` directory.

Once loaded, call `chrome_status` to auto-start the bridge daemon and verify `extensionConnected: true`. If the user chose sensitive-action confirmations or blocked domains, remind them to toggle/add those in the extension Side Panel **Safety** tab.
