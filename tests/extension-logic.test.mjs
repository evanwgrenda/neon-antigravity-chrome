import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { EXT_MSG_TYPES, TOOL_NAMES } from '../shared/protocol.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const EXT_DIR = path.join(REPO_ROOT, 'extension');

function walkFiles(dir, exts) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, exts));
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      results.push(full);
    }
  }
  return results.sort();
}

test('all extension JS/MJS files pass node --check syntax validation', () => {
  const files = walkFiles(EXT_DIR, ['.js', '.mjs']);
  assert.ok(files.length >= 8, `Expected at least 8 JS/MJS files in extension/, found ${files.length}`);
  for (const file of files) {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  }
});

test('XSS safety audit: popup, sidepanel, and content-script do not use unsafe innerHTML/document.write', () => {
  const uiFiles = [
    path.join(EXT_DIR, 'popup', 'popup.js'),
    path.join(EXT_DIR, 'sidepanel', 'sidepanel.js'),
    path.join(EXT_DIR, 'content', 'content-script.js'),
  ];

  for (const file of uiFiles) {
    assert.equal(fs.existsSync(file), true, `Missing UI/content file: ${path.relative(REPO_ROOT, file)}`);
    const src = fs.readFileSync(file, 'utf8');
    // Forbid document.write, outerHTML, insertAdjacentHTML
    assert.equal(/\bdocument\.write\s*\(/.test(src), false, `${path.basename(file)} must not call document.write()`);
    assert.equal(/\.outerHTML\s*=/.test(src), false, `${path.basename(file)} must not assign .outerHTML`);
    assert.equal(/\.insertAdjacentHTML\s*\(/.test(src), false, `${path.basename(file)} must not call insertAdjacentHTML`);

    // Check every .innerHTML assignment: only empty-string clearing (`.innerHTML = ''` or `""`) is allowed
    const matches = [...src.matchAll(/\.innerHTML\s*=\s*([^\n;]+)/g)];
    for (const m of matches) {
      const rhs = m[1].trim();
      const isSafeClear = rhs === "''" || rhs === '""';
      assert.equal(
        isSafeClear,
        true,
        `Unsafe .innerHTML assignment in ${path.relative(REPO_ROOT, file)}: ".innerHTML = ${rhs}" (use textContent / DOM builders instead)`
      );
    }
  }
});

test('every EXT_MSG_TYPES UI_* message sent by popup/sidepanel is handled by extension background', () => {
  const uiSrc = [
    fs.readFileSync(path.join(EXT_DIR, 'popup', 'popup.js'), 'utf8'),
    fs.readFileSync(path.join(EXT_DIR, 'sidepanel', 'sidepanel.js'), 'utf8'),
  ].join('\n');

  const bgFiles = walkFiles(path.join(EXT_DIR, 'background'), ['.mjs', '.js']);
  assert.ok(bgFiles.length >= 4, 'Expected background modules in extension/background/');
  const bgSrc = bgFiles.map((f) => fs.readFileSync(f, 'utf8')).join('\n');

  // Collect every EXT_MSG_TYPES.UI_* referenced in UI scripts
  const referencedUiKeys = new Set(
    [...uiSrc.matchAll(/EXT_MSG_TYPES\.(UI_[A-Z0-9_]+)/g)].map((m) => m[1])
  );
  assert.ok(referencedUiKeys.size >= 5, 'UI scripts should reference EXT_MSG_TYPES.UI_* constants');

  for (const key of referencedUiKeys) {
    assert.ok(EXT_MSG_TYPES[key], `Unknown EXT_MSG_TYPES.${key} referenced in UI`);
    const literalVal = EXT_MSG_TYPES[key];
    const handled =
      bgSrc.includes(`EXT_MSG_TYPES.${key}`) ||
      bgSrc.includes(`'${literalVal}'`) ||
      bgSrc.includes(`"${literalVal}"`);
    assert.equal(
      handled,
      true,
      `UI message EXT_MSG_TYPES.${key} ("${literalVal}") is used by UI but not handled in extension/background/`
    );
  }
});

test('every EXT_MSG_TYPES CS_* message sent by background is handled by content-script.js and vice versa', () => {
  const csSrc = fs.readFileSync(path.join(EXT_DIR, 'content', 'content-script.js'), 'utf8');
  const bgFiles = walkFiles(path.join(EXT_DIR, 'background'), ['.mjs', '.js']);
  const bgSrc = bgFiles.map((f) => fs.readFileSync(f, 'utf8')).join('\n');

  // Content script must guard against double injection and use isolated Shadow DOM overlay host
  assert.ok(
    csSrc.includes('__ANTIGRAVITY_CHROME_CS_LOADED__'),
    'content-script.js must include __ANTIGRAVITY_CHROME_CS_LOADED__ re-injection guard'
  );
  assert.ok(
    csSrc.includes('__antigravity_chrome_overlay__'),
    'content-script.js must use #__antigravity_chrome_overlay__ host ID'
  );
  assert.ok(
    csSrc.includes('attachShadow'),
    'content-script.js must isolate active-control overlay in Shadow DOM'
  );

  // Every SW -> CS message literal used in background should be handled in content-script.js
  const swToCsKeys = Object.keys(EXT_MSG_TYPES).filter(
    (k) => k.startsWith('CS_') && !k.startsWith('CS_USER_') && k !== 'CS_CONFIRM_RESPONSE'
  );
  for (const key of swToCsKeys) {
    const val = EXT_MSG_TYPES[key];
    if (bgSrc.includes(`EXT_MSG_TYPES.${key}`) || bgSrc.includes(`'${val}'`) || bgSrc.includes(`"${val}"`)) {
      assert.equal(
        csSrc.includes(`'${val}'`) || csSrc.includes(`"${val}"`),
        true,
        `Content script must handle "${val}" (EXT_MSG_TYPES.${key}) sent by background`
      );
    }
  }

  // Every CS -> SW event sent by content-script must be handled in background
  for (const key of ['CS_USER_PAUSE', 'CS_USER_STOP', 'CS_CONFIRM_RESPONSE']) {
    const val = EXT_MSG_TYPES[key];
    assert.equal(
      csSrc.includes(`'${val}'`) || csSrc.includes(`"${val}"`),
      true,
      `Content script should emit "${val}"`
    );
    assert.equal(
      bgSrc.includes(`EXT_MSG_TYPES.${key}`) || bgSrc.includes(`'${val}'`) || bgSrc.includes(`"${val}"`),
      true,
      `Background must handle "${val}" from content script`
    );
  }
});

test('extension background dispatches every chrome_* tool and redacts sensitive network headers', () => {
  const bgFiles = walkFiles(path.join(EXT_DIR, 'background'), ['.mjs', '.js']);
  const bgSrc = bgFiles.map((f) => fs.readFileSync(f, 'utf8')).join('\n');

  for (const [key, toolName] of Object.entries(TOOL_NAMES)) {
    if (toolName === 'chrome_status') continue; // handled by bridge directly (and/or extension)
    const present =
      bgSrc.includes(`TOOL_NAMES.${key}`) ||
      bgSrc.includes(`'${toolName}'`) ||
      bgSrc.includes(`"${toolName}"`);
    assert.equal(
      present,
      true,
      `Extension background must dispatch tool ${toolName} (TOOL_NAMES.${key})`
    );
  }

  // Verify sensitive header redaction exists in cdp.mjs
  const cdpSrc = fs.readFileSync(path.join(EXT_DIR, 'background', 'cdp.mjs'), 'utf8');
  assert.ok(cdpSrc.includes('[REDACTED]'), 'cdp.mjs must redact sensitive auth/cookie headers with [REDACTED]');
  assert.ok(cdpSrc.toLowerCase().includes('authorization'), 'cdp.mjs must redact authorization header');
  assert.ok(cdpSrc.toLowerCase().includes('cookie'), 'cdp.mjs must redact cookie header');

  // Verify MV3 keepalive alarm exists in service-worker.mjs
  const swSrc = fs.readFileSync(path.join(EXT_DIR, 'background', 'service-worker.mjs'), 'utf8');
  assert.ok(swSrc.includes('chrome.alarms'), 'service-worker.mjs must configure chrome.alarms keepalive');
});
