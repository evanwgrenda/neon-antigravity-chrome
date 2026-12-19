import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  PROTOCOL_VERSION,
  MCP_PROTOCOL_VERSION,
  SUPPORTED_MCP_PROTOCOL_VERSIONS,
  PLUGIN_NAME,
  MCP_SERVER_NAME,
  DEFAULT_HOST,
  DEFAULT_PORT,
  WS_PATH,
  HEALTH_PATH,
  HEARTBEAT_INTERVAL_MS,
  AUTH_TIMEOUT_MS,
  MAX_WS_PAYLOAD_BYTES,
  DEBUGGER_IDLE_DETACH_MS,
  WS_CLOSE_CODES,
  ERROR_CODES,
  WS_MSG_TYPES,
  EXTENSION_EVENTS,
  IPC_MSG_TYPES,
  EXT_MSG_TYPES,
  TOOL_NAMES,
  TOOLS,
  TOOLS_BY_NAME,
  getMcpToolList,
  makeError,
  isValidChromeExtensionOrigin,
  isValidBridgeHost,
  isTailscaleHost,
  isRestrictedUrl,
  extractHostname,
  matchesDomainPattern,
  findBlockedDomainMatch,
  validateToolArgs,
  makeMessage,
  safeJsonParse,
  formatMcpToolResult,
  parseFrameRef,
} from '../shared/protocol.mjs';

import {
  getMaxSocketPathBytes,
  validateSocketPathLength,
  getConfigDir,
  getConfigPaths,
  generateToken,
  timingSafeTokenEqual,
  loadConfig,
  ensureConfig,
  writeExtensionLocalConfig,
} from '../shared/config.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix = 'agyc-proto-') {
  const dir = path.join('/tmp', `${prefix}${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

test('shared/protocol.mjs exposes all 30 canonical tools with valid schemas', () => {
  assert.equal(PROTOCOL_VERSION, '1.0.0');
  assert.equal(PLUGIN_NAME, 'antigravity-chrome');
  assert.equal(MCP_SERVER_NAME, 'antigravity-chrome');
  assert.equal(DEFAULT_HOST, '127.0.0.1');
  assert.equal(DEFAULT_PORT, 18792);
  assert.equal(WS_PATH, '/ws');
  assert.equal(HEALTH_PATH, '/health');
  assert.equal(HEARTBEAT_INTERVAL_MS, 20_000);
  assert.equal(AUTH_TIMEOUT_MS, 5_000);
  assert.equal(MAX_WS_PAYLOAD_BYTES, 32 * 1024 * 1024);
  assert.ok(SUPPORTED_MCP_PROTOCOL_VERSIONS.includes(MCP_PROTOCOL_VERSION));

  const expectedToolNames = [
    'chrome_status',
    'chrome_tabs_list',
    'chrome_tabs_create',
    'chrome_tabs_close',
    'chrome_tabs_focus',
    'chrome_navigate',
    'chrome_read_page',
    'chrome_get_page_text',
    'chrome_find',
    'chrome_screenshot',
    'chrome_click',
    'chrome_hover',
    'chrome_type',
    'chrome_key',
    'chrome_scroll',
    'chrome_form_input',
    'chrome_wait',
    'chrome_javascript',
    'chrome_read_console',
    'chrome_read_network',
    'chrome_batch',
    'chrome_upload_file',
    'chrome_downloads',
    'chrome_drag',
    'chrome_handle_dialog',
    'chrome_emulate',
    'chrome_session_replay',
    'chrome_history_search',
    'chrome_bookmarks_search',
    'chrome_request_handoff',
  ];

  assert.equal(TOOLS.length, 30);
  assert.equal(Object.values(TOOL_NAMES).length, 30);
  assert.deepEqual(
    TOOLS.map((t) => t.name).sort(),
    [...expectedToolNames].sort()
  );

  for (const tool of TOOLS) {
    assert.equal(TOOLS_BY_NAME[tool.name], tool);
    assert.equal(typeof tool.description, 'string');
    assert.ok(tool.description.length > 15);
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(tool.inputSchema.additionalProperties, false);
  }

  const mcpTools = getMcpToolList();
  assert.equal(mcpTools.length, 30);
  for (const t of mcpTools) {
    assert.deepEqual(Object.keys(t).sort(), ['description', 'inputSchema', 'name']);
    assert.equal('sensitive' in t, false);
    assert.equal('requiresTab' in t, false);
    assert.equal('readOnly' in t, false);
  }
});

test('validateToolArgs enforces schemas, unknown properties, and cross-field semantics', () => {
  // Valid calls
  assert.equal(validateToolArgs('chrome_status', {}).ok, true);
  assert.equal(validateToolArgs('chrome_status', undefined).ok, true);
  assert.equal(validateToolArgs('chrome_tabs_list', { onlyGroup: true }).ok, true);
  assert.equal(validateToolArgs('chrome_tabs_create', { url: 'https://example.com', active: true }).ok, true);
  assert.equal(validateToolArgs('chrome_tabs_close', { tabId: 1 }).ok, true);
  assert.equal(validateToolArgs('chrome_tabs_close', { tabIds: [1, 2] }).ok, true);
  assert.equal(validateToolArgs('chrome_tabs_focus', { tabId: 42 }).ok, true);
  assert.equal(validateToolArgs('chrome_navigate', { url: 'https://example.com' }).ok, true);
  assert.equal(validateToolArgs('chrome_navigate', { action: 'back' }).ok, true);
  assert.equal(validateToolArgs('chrome_read_page', { filter: 'all', depth: 10 }).ok, true);
  assert.equal(validateToolArgs('chrome_get_page_text', { maxChars: 5000 }).ok, true);
  assert.equal(validateToolArgs('chrome_find', { query: 'Login' }).ok, true);
  assert.equal(validateToolArgs('chrome_screenshot', { format: 'jpeg', quality: 80, clip: { x: 0, y: 0, width: 100, height: 100 } }).ok, true);
  assert.equal(validateToolArgs('chrome_click', { ref: 'ref_1' }).ok, true);
  assert.equal(validateToolArgs('chrome_click', { x: 10, y: 20, button: 'right', clickCount: 2, modifiers: ['Meta'] }).ok, true);
  assert.equal(validateToolArgs('chrome_hover', { ref: 'ref_2' }).ok, true);
  assert.equal(validateToolArgs('chrome_type', { text: 'hello', clear: true, submit: true }).ok, true);
  assert.equal(validateToolArgs('chrome_key', { key: 'Enter', modifiers: ['Control', 'Shift'], repeat: 2 }).ok, true);
  assert.equal(validateToolArgs('chrome_scroll', { direction: 'down', amount: 400 }).ok, true);
  assert.equal(validateToolArgs('chrome_scroll', { to: 'bottom' }).ok, true);
  assert.equal(validateToolArgs('chrome_scroll', { ref: 'ref_5', intoView: true }).ok, true);
  assert.equal(validateToolArgs('chrome_form_input', { ref: 'ref_3', value: true }).ok, true);
  assert.equal(validateToolArgs('chrome_form_input', { ref: 'ref_3', value: 42 }).ok, true);
  assert.equal(validateToolArgs('chrome_form_input', { ref: 'ref_3', value: 'opt1' }).ok, true);
  assert.equal(validateToolArgs('chrome_wait', { ms: 200 }).ok, true);
  assert.equal(validateToolArgs('chrome_wait', { selector: '#app' }).ok, true);
  assert.equal(validateToolArgs('chrome_javascript', { code: 'document.title' }).ok, true);
  assert.equal(validateToolArgs('chrome_read_console', { level: 'error', limit: 25 }).ok, true);
  assert.equal(validateToolArgs('chrome_read_network', { failedOnly: true, statusMin: 400, statusMax: 599 }).ok, true);

  // Unknown tool
  const unk = validateToolArgs('chrome_nonexistent', {});
  assert.equal(unk.ok, false);
  assert.equal(unk.error.code, ERROR_CODES.UNKNOWN_TOOL);

  // Non-object args
  assert.equal(validateToolArgs('chrome_status', ['bad']).ok, false);

  // Unknown property rejected (additionalProperties: false)
  const extraProp = validateToolArgs('chrome_status', { sneaky: 1 });
  assert.equal(extraProp.ok, false);
  assert.equal(extraProp.error.code, ERROR_CODES.INVALID_PARAMS);

  // Missing required fields
  assert.equal(validateToolArgs('chrome_tabs_focus', {}).ok, false);
  assert.equal(validateToolArgs('chrome_type', {}).ok, false);
  assert.equal(validateToolArgs('chrome_key', {}).ok, false);
  assert.equal(validateToolArgs('chrome_form_input', { ref: 'ref_1' }).ok, false);
  assert.equal(validateToolArgs('chrome_javascript', { code: '' }).ok, false);

  // Bad enum / bounds / types
  assert.equal(validateToolArgs('chrome_read_page', { filter: 'invalid' }).ok, false);
  assert.equal(validateToolArgs('chrome_click', { ref: 'ref_1', clickCount: 5 }).ok, false);
  assert.equal(validateToolArgs('chrome_click', { ref: 'ref_1', modifiers: ['Super'] }).ok, false);
  assert.equal(validateToolArgs('chrome_tabs_focus', { tabId: 1.5 }).ok, false);
  assert.equal(validateToolArgs('chrome_form_input', { ref: 'ref_1', value: { nested: 1 } }).ok, false);

  // Cross-field semantic checks
  assert.equal(validateToolArgs('chrome_tabs_close', {}).ok, false);
  assert.equal(validateToolArgs('chrome_navigate', {}).ok, false);
  assert.equal(validateToolArgs('chrome_navigate', { action: 'url' }).ok, false);
  assert.equal(validateToolArgs('chrome_click', {}).ok, false);
  assert.equal(validateToolArgs('chrome_click', { x: 10 }).ok, false);
  assert.equal(validateToolArgs('chrome_hover', {}).ok, false);
  assert.equal(validateToolArgs('chrome_find', {}).ok, false);
  assert.equal(validateToolArgs('chrome_scroll', {}).ok, false);
  assert.equal(validateToolArgs('chrome_scroll', { ref: 'ref_1' }).ok, false);
  assert.equal(validateToolArgs('chrome_wait', {}).ok, false);
});

test('formatMcpToolResult handles standard text, chrome_screenshot image+text, and errors', () => {
  // Standard success
  const okRes = formatMcpToolResult('chrome_tabs_list', { ok: true, data: { tabs: [] } });
  assert.equal(okRes.isError, undefined);
  assert.equal(okRes.content.length, 1);
  assert.equal(okRes.content[0].type, 'text');
  assert.deepEqual(JSON.parse(okRes.content[0].text), { tabs: [] });

  // Screenshot -> native MCP image block + metadata text block
  const shot = formatMcpToolResult('chrome_screenshot', {
    ok: true,
    data: {
      base64: 'iVBORw0KGgo=',
      mimeType: 'image/png',
      tabId: 7,
      width: 1440,
      height: 900,
      devicePixelRatio: 2,
      fullPage: false,
    },
  });
  assert.equal(shot.isError, undefined);
  assert.equal(shot.content.length, 2);
  assert.deepEqual(shot.content[0], {
    type: 'image',
    data: 'iVBORw0KGgo=',
    mimeType: 'image/png',
  });
  assert.equal(shot.content[1].type, 'text');
  const meta = JSON.parse(shot.content[1].text);
  assert.equal(meta.tabId, 7);
  assert.equal(meta.width, 1440);
  assert.equal('base64' in meta, false);

  // Structured error
  const errRes = formatMcpToolResult('chrome_click', {
    ok: false,
    error: makeError(ERROR_CODES.PAUSED_BY_USER, 'Paused', { tabId: 5 }),
  });
  assert.equal(errRes.isError, true);
  const parsedErr = JSON.parse(errRes.content[0].text);
  assert.equal(parsedErr.error, ERROR_CODES.PAUSED_BY_USER);
  assert.equal(parsedErr.message, 'Paused');
  assert.deepEqual(parsedErr.details, { tabId: 5 });
});

test('origin validation, restricted URL checks, and domain blocklist matching', () => {
  // Chrome extension origin strictly 32 lowercase [a-p] chars
  assert.equal(isValidChromeExtensionOrigin(`chrome-extension://${'a'.repeat(32)}`), true);
  assert.equal(isValidChromeExtensionOrigin('chrome-extension://abcdefghijklmnopponmlkjihgfedcba'), true);
  assert.equal(isValidChromeExtensionOrigin('chrome-extension://short'), false);
  assert.equal(isValidChromeExtensionOrigin(`chrome-extension://${'q'.repeat(32)}`), false);
  assert.equal(isValidChromeExtensionOrigin(`chrome-extension://${'A'.repeat(32)}`), false);
  assert.equal(isValidChromeExtensionOrigin('https://example.com'), false);
  assert.equal(isValidChromeExtensionOrigin('http://127.0.0.1:18792'), false);
  assert.equal(isValidChromeExtensionOrigin('null'), false);
  assert.equal(isValidChromeExtensionOrigin(''), false);
  assert.equal(isValidChromeExtensionOrigin(undefined), false);

  // Restricted URLs
  assert.equal(isRestrictedUrl('chrome://extensions'), true);
  assert.equal(isRestrictedUrl('chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/popup.html'), true);
  assert.equal(isRestrictedUrl('devtools://devtools/bundled/inspector.html'), true);
  assert.equal(isRestrictedUrl('about:settings'), true);
  assert.equal(isRestrictedUrl('view-source:https://example.com'), true);
  assert.equal(isRestrictedUrl('https://chromewebstore.google.com/detail/foo'), true);
  assert.equal(isRestrictedUrl('https://chrome.google.com/webstore/category/extensions'), true);
  assert.equal(isRestrictedUrl('about:blank'), false);
  assert.equal(isRestrictedUrl('https://example.com/path'), false);
  assert.equal(isRestrictedUrl('http://localhost:3000'), false);

  // Domain blocklist patterns
  assert.equal(extractHostname('https://Sub.Bank.COM:8443/login'), 'sub.bank.com');
  assert.equal(matchesDomainPattern('https://bank.com/login', 'bank.com'), true);
  assert.equal(matchesDomainPattern('https://sub.bank.com/login', 'bank.com'), false);
  assert.equal(matchesDomainPattern('https://bank.com/login', '*.bank.com'), true);
  assert.equal(matchesDomainPattern('https://a.b.bank.com/login', '*.bank.com'), true);
  assert.equal(matchesDomainPattern('https://evilbank.com/login', '*.bank.com'), false);
  assert.equal(matchesDomainPattern('https://mybank.example.org', '*bank*.org'), true);
  assert.equal(
    findBlockedDomainMatch('https://portal.chase.com/accounts', ['example.com', '*.chase.com']),
    '*.chase.com'
  );
  assert.equal(findBlockedDomainMatch('https://docs.python.org', ['example.com', '*.chase.com']), null);
});

test('message helpers and safeJsonParse', () => {
  assert.deepEqual(makeMessage(WS_MSG_TYPES.PING, { ts: 123 }), { type: 'ping', ts: 123 });
  assert.equal(safeJsonParse('{"type":"ping"}').ok, true);
  assert.equal(safeJsonParse('not json').ok, false);
  assert.equal(safeJsonParse('123').ok, false);
  assert.equal(safeJsonParse('null').ok, false);
  assert.ok(WS_CLOSE_CODES.UNAUTHORIZED === 4001 && WS_CLOSE_CODES.REPLACED === 4002);
  assert.ok(EXTENSION_EVENTS.STATE_UPDATE && IPC_MSG_TYPES.CALL && EXT_MSG_TYPES.UI_GET_STATE);
});

test('shared/config.mjs: token generation, constant-time equality, env overrides, 0600 atomic writes, sun_path validation', () => {
  const t1 = generateToken();
  const t2 = generateToken();
  assert.match(t1, /^[0-9a-f]{64}$/);
  assert.notEqual(t1, t2);
  assert.equal(timingSafeTokenEqual(t1, t1), true);
  assert.equal(timingSafeTokenEqual(t1, t2), false);
  assert.equal(timingSafeTokenEqual(t1, t1.slice(0, 10)), false);
  assert.equal(timingSafeTokenEqual('', ''), false);
  assert.equal(timingSafeTokenEqual(null, t1), false);

  // sun_path limit validation
  assert.equal(getMaxSocketPathBytes('darwin'), 103);
  assert.equal(getMaxSocketPathBytes('linux'), 107);
  assert.equal(validateSocketPathLength('/tmp/agyc.sock', 'darwin').ok, true);
  assert.equal(validateSocketPathLength(`/tmp/${'a'.repeat(100)}.sock`, 'darwin').ok, false);

  // Isolated temp directory test (never touches real $HOME)
  const tmpDir = makeTempDir();
  const extDir = path.join(tmpDir, 'ext');
  fs.mkdirSync(extDir, { recursive: true });
  try {
    const env = {
      ANTIGRAVITY_CHROME_DIR: tmpDir,
      ANTIGRAVITY_CHROME_PORT: '19876',
      ANTIGRAVITY_CHROME_IDLE_TIMEOUT_MS: '0',
    };
    assert.equal(getConfigDir(env), tmpDir);
    const paths = getConfigPaths(env);
    assert.equal(paths.socketPath, path.join(tmpDir, 'bridge.sock'));

    // Before ensureConfig -> unconfigured
    const before = loadConfig(env);
    assert.equal(before.configured, false);
    assert.equal(before.port, 19876);
    assert.equal(before.idleTimeoutMs, 0);

    // ensureConfig creates 0700 dir + 0600 config.json with 64-hex token
    const ensured = ensureConfig({ env });
    assert.equal(ensured.configured, true);
    assert.match(ensured.token, /^[0-9a-f]{64}$/);
    const dirMode = fs.statSync(tmpDir).mode & 0o777;
    const fileMode = fs.statSync(paths.configFile).mode & 0o777;
    assert.equal(dirMode, 0o700);
    assert.equal(fileMode, 0o600);

    // Calling ensureConfig again preserves token unless rotateToken=true
    const preserved = ensureConfig({ env });
    assert.equal(preserved.token, ensured.token);
    const rotated = ensureConfig({ env, rotateToken: true });
    assert.notEqual(rotated.token, ensured.token);

    // Env token & port=0 override persisted config
    const envOverride = loadConfig({
      ANTIGRAVITY_CHROME_DIR: tmpDir,
      ANTIGRAVITY_CHROME_PORT: '0',
      ANTIGRAVITY_CHROME_TOKEN: 'override-token',
      ANTIGRAVITY_CHROME_SOCKET: '/tmp/agyc-custom.sock',
    });
    assert.equal(envOverride.port, 0);
    assert.equal(envOverride.token, 'override-token');
    assert.equal(envOverride.socketPath, '/tmp/agyc-custom.sock');

    // writeExtensionLocalConfig writes 0600 JSON
    const localFile = writeExtensionLocalConfig(extDir, { port: 19876, token: rotated.token });
    assert.equal(fs.statSync(localFile).mode & 0o777, 0o600);
    const parsedLocal = JSON.parse(fs.readFileSync(localFile, 'utf8'));
    assert.equal(parsedLocal.port, 19876);
    assert.equal(parsedLocal.token, rotated.token);
    assert.equal(typeof parsedLocal.provisionedAt, 'string');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('performance sprint contract: chrome_batch validation, viewportOnly/readPage fields, defaults, compact JSON', () => {
  // 5-minute CDP idle detach
  assert.equal(DEBUGGER_IDLE_DETACH_MS, 300_000);

  // New optional fields
  assert.equal(TOOLS_BY_NAME.chrome_read_page.inputSchema.properties.viewportOnly.type, 'boolean');
  for (const name of ['chrome_tabs_create', 'chrome_navigate']) {
    const props = TOOLS_BY_NAME[name].inputSchema.properties;
    assert.equal(props.readPage.type, 'boolean', `${name}.readPage`);
    assert.deepEqual(props.readPageFilter.enum, ['interactive', 'all'], `${name}.readPageFilter`);
  }
  assert.equal(validateToolArgs('chrome_read_page', { viewportOnly: true }).ok, true);
  assert.equal(validateToolArgs('chrome_read_page', { viewportOnly: 'yes' }).ok, false);
  assert.equal(validateToolArgs('chrome_navigate', { url: 'https://example.com', readPage: true, readPageFilter: 'all' }).ok, true);
  assert.equal(validateToolArgs('chrome_tabs_create', { url: 'https://example.com', readPage: true }).ok, true);
  assert.equal(validateToolArgs('chrome_tabs_create', { readPageFilter: 'bogus' }).ok, false);

  // Documented defaults: domcontentloaded navigation, jpeg screenshots
  assert.match(TOOLS_BY_NAME.chrome_navigate.inputSchema.properties.waitUntil.description, /domcontentloaded/i);
  assert.match(TOOLS_BY_NAME.chrome_screenshot.inputSchema.properties.format.description, /jpeg/i);

  // chrome_batch: valid shapes
  const click = { action: 'chrome_click', params: { ref: 'ref_1' } };
  assert.equal(validateToolArgs('chrome_batch', { steps: [click] }).ok, true);
  assert.equal(
    validateToolArgs('chrome_batch', {
      tabId: 5,
      stopOnError: false,
      steps: [
        click,
        { action: 'chrome_type', params: { text: 'hello' }, continueOnError: true },
        { action: 'chrome_key', params: { key: 'Enter' } },
        { action: 'chrome_wait', params: { selector: '#results' } },
        { action: 'chrome_read_page', params: { viewportOnly: true } },
        { action: 'chrome_tabs_list' }, // params optional
      ],
    }).ok,
    true
  );
  assert.equal(validateToolArgs('chrome_batch', { steps: Array.from({ length: 20 }, () => click) }).ok, true);

  // chrome_batch: bounds
  assert.equal(validateToolArgs('chrome_batch', {}).ok, false, 'steps required');
  assert.equal(validateToolArgs('chrome_batch', { steps: [] }).ok, false, 'min 1 step');
  assert.equal(validateToolArgs('chrome_batch', { steps: Array.from({ length: 21 }, () => click) }).ok, false, 'max 20 steps');

  // chrome_batch: forbidden / unknown actions
  const nested = validateToolArgs('chrome_batch', { steps: [{ action: 'chrome_batch', params: { steps: [click] } }] });
  assert.equal(nested.ok, false);
  assert.equal(nested.error.code, ERROR_CODES.INVALID_PARAMS);
  assert.match(nested.error.message, /nested/i);
  const statusStep = validateToolArgs('chrome_batch', { steps: [{ action: 'chrome_status' }] });
  assert.equal(statusStep.ok, false);
  assert.match(statusStep.error.message, /chrome_status/);
  assert.equal(validateToolArgs('chrome_batch', { steps: [{ action: 'chrome_rm_rf' }] }).ok, false);
  assert.equal(validateToolArgs('chrome_batch', { steps: [{ params: { ref: 'ref_1' } }] }).ok, false, 'action required');

  // chrome_batch: per-step params validated with the step tool's own schema + semantics
  assert.equal(validateToolArgs('chrome_batch', { steps: [{ action: 'chrome_click', params: {} }] }).ok, false, 'click needs ref or x/y');
  assert.equal(validateToolArgs('chrome_batch', { steps: [{ action: 'chrome_click', params: { ref: 'ref_1', bogus: 1 } }] }).ok, false, 'unknown step param');
  assert.equal(validateToolArgs('chrome_batch', { steps: [{ action: 'chrome_type', params: {} }] }).ok, false, 'type needs text');
  assert.equal(validateToolArgs('chrome_batch', { steps: [{ action: 'chrome_javascript', params: { code: '' } }] }).ok, false);
  assert.equal(validateToolArgs('chrome_batch', { steps: [{ action: 'chrome_click', params: ['ref_1'] }] }).ok, false, 'params must be object');
  assert.equal(validateToolArgs('chrome_batch', { steps: [{ ...click, extra: true }] }).ok, false, 'unknown step key');
  assert.equal(validateToolArgs('chrome_batch', { steps: [click], bogus: 1 }).ok, false, 'unknown top-level key');

  // Inherited batch tabId must still be a valid integer
  assert.equal(validateToolArgs('chrome_batch', { tabId: 1.5, steps: [click] }).ok, false);

  // Compact JSON output for MCP text blocks (no pretty-print indentation)
  const big = formatMcpToolResult('chrome_read_network', { ok: true, data: { entries: [{ a: 1 }, { b: 2 }] } });
  assert.equal(big.content[0].text, JSON.stringify({ entries: [{ a: 1 }, { b: 2 }] }));
  const shotMeta = formatMcpToolResult('chrome_screenshot', { ok: true, data: { base64: 'AA==', mimeType: 'image/jpeg', width: 1 } });
  assert.equal(shotMeta.content[0].mimeType, 'image/jpeg');
  assert.equal(shotMeta.content[1].text.includes('\n'), false, 'screenshot metadata should be compact');
  const errOut = formatMcpToolResult('chrome_click', { ok: false, error: makeError(ERROR_CODES.TIMEOUT, 't') });
  assert.equal(errOut.isError, true);
  assert.equal(JSON.parse(errOut.content[0].text).error, ERROR_CODES.TIMEOUT);
});

test('Group 1 & 2 contract: 8 new tools, extended flags, EXT_MSG_TYPES, parseFrameRef, batch exclusions', () => {
  const ok = (tool, args) => assert.equal(validateToolArgs(tool, args).ok, true, `${tool} ${JSON.stringify(args)} should be valid: ${validateToolArgs(tool, args).error?.message}`);
  const bad = (tool, args, why) => {
    const r = validateToolArgs(tool, args);
    assert.equal(r.ok, false, `${tool} ${JSON.stringify(args)} should be rejected (${why})`);
    assert.equal(r.error.code, ERROR_CODES.INVALID_PARAMS);
  };

  // Policy metadata
  assert.equal(TOOLS_BY_NAME.chrome_upload_file.sensitive, true, 'file upload must be a sensitive action');
  assert.equal(TOOLS_BY_NAME.chrome_handle_dialog.sensitive, 'conditional');
  for (const n of ['chrome_downloads', 'chrome_history_search', 'chrome_bookmarks_search']) {
    assert.equal(TOOLS_BY_NAME[n].readOnly, true, `${n} readOnly`);
    assert.equal(TOOLS_BY_NAME[n].requiresTab, false, `${n} requiresTab`);
  }
  assert.equal(TOOLS_BY_NAME.chrome_session_replay.requiresTab, false);

  // chrome_upload_file
  ok('chrome_upload_file', { ref: 'ref_3', files: ['/Users/me/a.png'] });
  ok('chrome_upload_file', { selector: 'input[type=file]', files: Array.from({ length: 20 }, (_, i) => `/tmp/f${i}`) });
  ok('chrome_upload_file', { ref: 'f4_ref_2', files: ['/tmp/x'] });
  bad('chrome_upload_file', { files: ['/tmp/x'] }, 'needs ref or selector');
  bad('chrome_upload_file', { ref: 'ref_1' }, 'files required');
  bad('chrome_upload_file', { ref: 'ref_1', files: [] }, 'min 1 file');
  bad('chrome_upload_file', { ref: 'ref_1', files: Array.from({ length: 21 }, () => '/tmp/x') }, 'max 20 files');
  bad('chrome_upload_file', { ref: 'ref_1', files: [''] }, 'empty path');
  bad('chrome_upload_file', { ref: 'ref_1', files: ['   '] }, 'whitespace path');
  bad('chrome_upload_file', { ref: 'ref_1', files: [42] }, 'non-string path');

  // chrome_downloads
  ok('chrome_downloads', {});
  ok('chrome_downloads', { action: 'wait', query: 'report', state: 'complete', limit: 100, timeoutMs: 120000 });
  bad('chrome_downloads', { action: 'delete' }, 'bad action');
  bad('chrome_downloads', { state: 'done' }, 'bad state');
  bad('chrome_downloads', { limit: 0 }, 'limit min');
  bad('chrome_downloads', { limit: 101 }, 'limit max');
  bad('chrome_downloads', { timeoutMs: 999 }, 'timeout min');
  bad('chrome_downloads', { timeoutMs: 120001 }, 'timeout max');

  // chrome_drag
  ok('chrome_drag', { fromRef: 'ref_1', toRef: 'ref_2' });
  ok('chrome_drag', { fromX: 10, fromY: 20, toX: 300, toY: 20, steps: 50, button: 'left' });
  ok('chrome_drag', { fromRef: 'f3_ref_1', toX: 5, toY: 5 });
  bad('chrome_drag', { toRef: 'ref_2' }, 'missing source');
  bad('chrome_drag', { fromRef: 'ref_1' }, 'missing target');
  bad('chrome_drag', { fromX: 1, toRef: 'ref_2' }, 'partial source coords');
  bad('chrome_drag', { fromRef: 'ref_1', toY: 3 }, 'partial target coords');
  bad('chrome_drag', { fromRef: 'ref_1', toRef: 'ref_2', steps: 0 }, 'steps min');
  bad('chrome_drag', { fromRef: 'ref_1', toRef: 'ref_2', steps: 51 }, 'steps max');
  bad('chrome_drag', { fromRef: 'ref_1', toRef: 'ref_2', button: 'back' }, 'bad button');

  // chrome_handle_dialog
  ok('chrome_handle_dialog', { accept: true });
  ok('chrome_handle_dialog', { accept: false, promptText: 'hello', tabId: 3 });
  bad('chrome_handle_dialog', {}, 'accept required');
  bad('chrome_handle_dialog', { accept: 'yes' }, 'accept boolean');

  // chrome_emulate
  for (const preset of ['desktop', 'mobile', 'tablet', 'reset']) ok('chrome_emulate', { preset });
  ok('chrome_emulate', { width: 100, height: 4096, deviceScaleFactor: 0.5, mobile: true, userAgent: 'UA', colorScheme: 'dark' });
  ok('chrome_emulate', { colorScheme: 'no-preference' });
  bad('chrome_emulate', { preset: 'watch' }, 'bad preset');
  bad('chrome_emulate', { width: 99 }, 'width min');
  bad('chrome_emulate', { height: 4097 }, 'height max');
  bad('chrome_emulate', { deviceScaleFactor: 4.5 }, 'dpr max');
  bad('chrome_emulate', { colorScheme: 'sepia' }, 'bad scheme');

  // chrome_session_replay
  for (const action of ['start', 'stop', 'status', 'export', 'clear']) ok('chrome_session_replay', { action });
  ok('chrome_session_replay', { action: 'start', captureThumbnails: false, maxFrames: 200 });
  ok('chrome_session_replay', { action: 'export', format: 'json' });
  bad('chrome_session_replay', {}, 'action required');
  bad('chrome_session_replay', { action: 'pause' }, 'bad action');
  bad('chrome_session_replay', { action: 'export', format: 'pdf' }, 'bad format');
  bad('chrome_session_replay', { action: 'start', maxFrames: 201 }, 'maxFrames max');

  // history & bookmarks
  ok('chrome_history_search', {});
  ok('chrome_history_search', { query: 'github', maxResults: 100, startTime: 0, endTime: Date.now() });
  bad('chrome_history_search', { maxResults: 0 }, 'maxResults min');
  ok('chrome_bookmarks_search', { query: 'docs', maxResults: 1 });
  bad('chrome_bookmarks_search', {}, 'query required');
  bad('chrome_bookmarks_search', { query: '' }, 'query minLength');
  bad('chrome_bookmarks_search', { query: 'x', maxResults: 101 }, 'maxResults max');

  // Extended flags on existing tools
  ok('chrome_read_page', { includeFrames: false, includeShadowDom: false });
  ok('chrome_find', { query: 'Buy', includeFrames: true, includeShadowDom: true });
  bad('chrome_find', { query: 'Buy', includeFrames: 'no' }, 'boolean');
  ok('chrome_screenshot', { annotate: true });
  ok('chrome_screenshot', { ref: 'ref_4', padding: 0 });
  ok('chrome_screenshot', { ref: 'f2_ref_1', padding: 200 });
  bad('chrome_screenshot', { ref: 'ref_4', padding: 201 }, 'padding max');
  bad('chrome_screenshot', { annotate: 1 }, 'annotate boolean');
  ok('chrome_read_network', { includeBody: true, maxBodyChars: 64 });
  ok('chrome_read_network', { includeBody: true, maxBodyChars: 65536 });
  bad('chrome_read_network', { includeBody: true, maxBodyChars: 63 }, 'maxBodyChars min');
  bad('chrome_read_network', { maxBodyChars: 65537 }, 'maxBodyChars max');

  // Batch exclusions: session replay joins batch/status as disallowed; new tools allowed in steps
  bad('chrome_batch', { steps: [{ action: 'chrome_session_replay', params: { action: 'start' } }] }, 'replay not batchable');
  ok('chrome_batch', { steps: [{ action: 'chrome_drag', params: { fromRef: 'ref_1', toRef: 'ref_2' } }, { action: 'chrome_handle_dialog', params: { accept: true } }] });
  bad('chrome_batch', { steps: [{ action: 'chrome_upload_file', params: { files: ['/tmp/x'] } }] }, 'step semantic check still applied');

  // EXT_MSG_TYPES additions
  assert.equal(EXT_MSG_TYPES.CS_ANNOTATE_SHOW, 'cs_annotate_show');
  assert.equal(EXT_MSG_TYPES.CS_ANNOTATE_HIDE, 'cs_annotate_hide');
  assert.equal(EXT_MSG_TYPES.CS_FRAME_OFFSET, 'cs_frame_offset');
  assert.equal(EXT_MSG_TYPES.UI_REPLAY_ACTION, 'ui_replay_action');

  // parseFrameRef
  assert.deepEqual(parseFrameRef('ref_1'), { frameId: 0, localRef: 'ref_1' });
  assert.deepEqual(parseFrameRef('f12_ref_3'), { frameId: 12, localRef: 'ref_3' });
  assert.deepEqual(parseFrameRef('f0_ref_2'), { frameId: 0, localRef: 'ref_2' });
  assert.equal(parseFrameRef('fx_ref_1').frameId, 0, 'malformed frame prefix is not treated as a subframe');
  assert.equal(parseFrameRef(null).localRef, '');

  // Screenshot formatting preserves annotations metadata alongside the image block
  const annotated = formatMcpToolResult('chrome_screenshot', {
    ok: true,
    data: { base64: 'AA==', mimeType: 'image/jpeg', annotations: [{ ref: 'ref_1', role: 'button', name: 'Go', rect: { x: 1, y: 2, width: 3, height: 4 } }] },
  });
  assert.equal(annotated.content[0].type, 'image');
  const meta = JSON.parse(annotated.content[1].text);
  assert.equal(meta.annotations[0].ref, 'ref_1');
  assert.equal('base64' in meta, false);
});

test('extension/shared/protocol.mjs is byte-for-byte identical to shared/protocol.mjs', () => {
  const canonicalPath = path.join(REPO_ROOT, 'shared', 'protocol.mjs');
  const syncedPath = path.join(REPO_ROOT, 'extension', 'shared', 'protocol.mjs');
  assert.equal(fs.existsSync(syncedPath), true, 'extension/shared/protocol.mjs must exist (run npm run sync:protocol)');
  const a = fs.readFileSync(canonicalPath);
  const b = fs.readFileSync(syncedPath);
  assert.equal(Buffer.compare(a, b), 0, 'extension/shared/protocol.mjs must be byte-identical to shared/protocol.mjs');
});

test('Tailscale/Remote bridge host helpers, chrome_request_handoff, and collapsed tabs_create contract', () => {
  assert.equal(isValidBridgeHost('127.0.0.1'), true);
  assert.equal(isValidBridgeHost('100.64.12.34'), true);
  assert.equal(isValidBridgeHost('my-mac.tail1234.ts.net'), true);
  assert.equal(isValidBridgeHost('ws://127.0.0.1:18792'), false);
  assert.equal(isValidBridgeHost('100.64.1.1/ws'), false);
  assert.equal(isValidBridgeHost(''), false);

  assert.equal(isTailscaleHost('100.64.0.1'), true);
  assert.equal(isTailscaleHost('100.127.255.254'), true);
  assert.equal(isTailscaleHost('macbook.tail999.ts.net'), true);
  assert.equal(isTailscaleHost('127.0.0.1'), false);
  assert.equal(isTailscaleHost('100.63.0.1'), false);
  assert.equal(isTailscaleHost('100.128.0.1'), false);

  const okHandoff = validateToolArgs('chrome_request_handoff', {
    reason: '2fa',
    message: 'Enter your 2FA code and click Continue',
    timeoutMs: 120000,
  });
  assert.equal(okHandoff.ok, true);

  const badHandoff = validateToolArgs('chrome_request_handoff', { reason: '2fa' });
  assert.equal(badHandoff.ok, false);

  const badBatch = validateToolArgs('chrome_batch', {
    steps: [{ action: 'chrome_request_handoff', params: { message: 'login' } }],
  });
  assert.equal(badBatch.ok, false);

  const okCollapsed = validateToolArgs('chrome_tabs_create', {
    url: 'https://example.com',
    collapsed: true,
  });
  assert.equal(okCollapsed.ok, true);

  // Single-hop DOM fast-path contracts (click/type/hover/form_input)
  assert.equal(validateToolArgs('chrome_click', { text: 'Submit', readPage: true }).ok, true);
  assert.equal(validateToolArgs('chrome_click', { selector: '#save-btn', method: 'dom' }).ok, true);
  assert.equal(validateToolArgs('chrome_click', { ref: 'ref_1', method: 'cdp' }).ok, true);
  assert.equal(validateToolArgs('chrome_click', { ref: 'ref_1', method: 'invalid' }).ok, false);
  assert.equal(validateToolArgs('chrome_type', { text: 'hi', selector: 'input[name=q]', method: 'dom', readPage: true }).ok, true);
  assert.equal(validateToolArgs('chrome_hover', { text: 'Account', method: 'dom', readPage: true }).ok, true);
  assert.equal(validateToolArgs('chrome_hover', { selector: '.menu-trigger' }).ok, true);
  assert.equal(validateToolArgs('chrome_form_input', { selector: '#email', value: 'a@b.com', readPage: true }).ok, true);
  assert.equal(validateToolArgs('chrome_form_input', { value: 'a@b.com' }).ok, false, 'form_input requires ref or selector');
});
