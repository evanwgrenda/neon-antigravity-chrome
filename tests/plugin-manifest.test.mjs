import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { TOOL_NAMES } from '../shared/protocol.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

// Allowed top-level fields strictly per Antigravity plugin/SKILL.md specification
const ALLOWED_PLUGIN_JSON_FIELDS = new Set([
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

function readPngDimensions(filePath) {
  const buf = fs.readFileSync(filePath);
  assert.ok(buf.length >= 24, `${filePath} too small to be a PNG`);
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(buf.subarray(0, 8).equals(pngSig), true, `${filePath} missing PNG magic bytes`);
  assert.equal(buf.subarray(12, 16).toString('ascii'), 'IHDR', `${filePath} missing IHDR chunk`);
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  return { width, height, bytes: buf.length };
}

test('plugin/plugin.json strictly complies with Antigravity plugin spec', () => {
  const pluginDir = path.join(REPO_ROOT, 'plugin');
  const manifestPath = path.join(pluginDir, 'plugin.json');
  assert.equal(fs.existsSync(manifestPath), true, 'plugin/plugin.json must exist');

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  for (const key of Object.keys(manifest)) {
    assert.equal(
      ALLOWED_PLUGIN_JSON_FIELDS.has(key),
      true,
      `Unknown top-level field "${key}" in plugin/plugin.json (silently discarded by Antigravity loader)`
    );
  }

  assert.equal(manifest.name, 'antigravity-chrome');
  assert.match(manifest.name, /^[a-z0-9-]+$/);
  assert.equal(typeof manifest.description, 'string');
  assert.ok(manifest.description.length >= 20);
  assert.equal(typeof manifest.logo, 'string');
  assert.equal(manifest.logo.startsWith('/'), false, 'logo must be relative path');
  assert.equal(manifest.logo.includes('://'), false, 'logo must not be URL');
  assert.match(manifest.logo, /\.(png|svg|jpg|jpeg|webp)$/i);
  const logoPath = path.join(pluginDir, manifest.logo);
  assert.equal(fs.existsSync(logoPath), true, `Referenced logo ${manifest.logo} must exist`);
  const logoSvg = fs.readFileSync(logoPath, 'utf8');
  assert.ok(logoSvg.includes('<svg') && logoSvg.includes('</svg>'), 'logo.svg must be valid SVG');

  assert.ok(Array.isArray(manifest.suggestedPrompts), 'suggestedPrompts must be array');
  assert.equal(manifest.suggestedPrompts.length, 3, 'Exactly 3 suggestedPrompts recommended');
  for (const p of manifest.suggestedPrompts) {
    assert.equal(typeof p, 'string');
    assert.ok(p.trim().length > 10);
  }
});

test('plugin/mcp_config.json, rules/AGENTS.md, skills/chrome-control/SKILL.md, README.md comply with spec', () => {
  const pluginDir = path.join(REPO_ROOT, 'plugin');

  // mcp_config.json
  const mcpPath = path.join(pluginDir, 'mcp_config.json');
  const mcp = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
  assert.ok(mcp.mcpServers && typeof mcp.mcpServers === 'object');
  assert.ok(mcp.mcpServers['antigravity-chrome'], 'MCP server key must be prefixed "antigravity-chrome"');
  const srv = mcp.mcpServers['antigravity-chrome'];
  assert.equal(typeof srv.command, 'string');
  assert.ok(Array.isArray(srv.args) && srv.args.length >= 1);

  // rules/AGENTS.md: plain markdown, NO frontmatter, < 3 KB
  const rulesPath = path.join(pluginDir, 'rules', 'AGENTS.md');
  assert.equal(fs.existsSync(rulesPath), true, 'plugin/rules/AGENTS.md must exist');
  const rulesBuf = fs.readFileSync(rulesPath);
  const rulesText = rulesBuf.toString('utf8');
  assert.equal(rulesText.trimStart().startsWith('---'), false, 'rules/AGENTS.md must NOT have YAML frontmatter');
  assert.ok(rulesBuf.length > 100 && rulesBuf.length < 3072, `rules/AGENTS.md size (${rulesBuf.length}B) should be >100B and <3KB`);

  // skills/chrome-control/SKILL.md: valid YAML frontmatter with name & description
  const skillPath = path.join(pluginDir, 'skills', 'chrome-control', 'SKILL.md');
  assert.equal(fs.existsSync(skillPath), true, 'plugin/skills/chrome-control/SKILL.md must exist');
  const skillText = fs.readFileSync(skillPath, 'utf8');
  const fmMatch = skillText.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  assert.ok(fmMatch, 'SKILL.md must begin with YAML frontmatter');
  assert.match(fmMatch[1], /^name:\s*chrome-control\s*$/m);
  assert.match(fmMatch[1], /^description:/m);

  // README.md exists
  assert.equal(fs.existsSync(path.join(pluginDir, 'README.md')), true);

  // Skill + root README document every tool in the canonical catalog (incl. chrome_batch)
  const docs = {
    'plugin/skills/chrome-control/SKILL.md': skillText,
    'README.md': fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8'),
  };
  for (const [docName, text] of Object.entries(docs)) {
    for (const toolName of Object.values(TOOL_NAMES)) {
      assert.ok(text.includes(toolName), `${docName} must document ${toolName}`);
    }
  }
  assert.ok(
    fs.readFileSync(path.join(pluginDir, 'README.md'), 'utf8').includes('chrome_batch'),
    'plugin/README.md should mention chrome_batch'
  );
  // Rules steer the agent to the fast path
  assert.ok(rulesText.includes('chrome_batch'), 'rules/AGENTS.md should recommend chrome_batch');
});

test('extension/manifest.json is valid MV3 and all referenced files & PNG icons exist with exact dimensions', () => {
  const extDir = path.join(REPO_ROOT, 'extension');
  const manifestPath = path.join(extDir, 'manifest.json');
  assert.equal(fs.existsSync(manifestPath), true, 'extension/manifest.json must exist');

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.name, 'Antigravity Chrome');
  assert.equal(manifest.background?.type, 'module');
  assert.equal(manifest.background?.service_worker, 'background/service-worker.mjs');
  assert.equal(fs.existsSync(path.join(extDir, manifest.background.service_worker)), true);

  const requiredPerms = ['tabs', 'tabGroups', 'scripting', 'debugger', 'sidePanel', 'storage', 'alarms', 'activeTab', 'webNavigation', 'downloads', 'history', 'bookmarks'];
  for (const perm of requiredPerms) {
    assert.ok(manifest.permissions.includes(perm), `manifest.json missing permission "${perm}"`);
  }

  assert.ok(manifest.action?.default_popup);
  assert.equal(fs.existsSync(path.join(extDir, manifest.action.default_popup)), true);
  assert.ok(manifest.side_panel?.default_path);
  assert.equal(fs.existsSync(path.join(extDir, manifest.side_panel.default_path)), true);

  assert.ok(Array.isArray(manifest.content_scripts) && manifest.content_scripts.length >= 1);
  assert.equal(manifest.content_scripts[0].all_frames, true, 'content script must run in all frames for iframe refs');
  for (const cs of manifest.content_scripts) {
    for (const jsFile of cs.js || []) {
      assert.equal(fs.existsSync(path.join(extDir, jsFile)), true, `Missing content script: ${jsFile}`);
    }
  }

  // Verify PNG icons exist, have PNG magic bytes, and exact 16x16 / 48x48 / 128x128 dimensions
  for (const size of ['16', '48', '128']) {
    const rel = manifest.icons?.[size];
    assert.ok(rel, `manifest.icons["${size}"] must be set`);
    assert.equal(manifest.action?.default_icon?.[size], rel, `manifest.action.default_icon["${size}"] should match`);
    const dims = readPngDimensions(path.join(extDir, rel));
    assert.equal(dims.width, Number(size), `${rel} width must be ${size}`);
    assert.equal(dims.height, Number(size), `${rel} height must be ${size}`);
  }
});

test('scripts/install.sh + doctor.mjs + uninstall.sh work end-to-end in isolated /tmp directory', () => {
  const id = crypto.randomBytes(4).toString('hex');
  const tmpBase = path.join('/tmp', `agyc-inst-${id}`);
  const cfgDir = path.join(tmpBase, 'cfg');
  const pluginDir = path.join(tmpBase, 'plugin');
  fs.mkdirSync(tmpBase, { recursive: true, mode: 0o700 });

  const installSh = path.join(REPO_ROOT, 'scripts', 'install.sh');
  const uninstallSh = path.join(REPO_ROOT, 'scripts', 'uninstall.sh');
  const doctorMjs = path.join(REPO_ROOT, 'scripts', 'doctor.mjs');

  assert.equal(fs.existsSync(installSh), true, 'scripts/install.sh must exist');
  assert.equal(fs.existsSync(uninstallSh), true, 'scripts/uninstall.sh must exist');
  assert.equal(fs.existsSync(doctorMjs), true, 'scripts/doctor.mjs must exist');

  // Shell syntax check
  execFileSync('bash', ['-n', installSh], { stdio: 'pipe' });
  execFileSync('bash', ['-n', uninstallSh], { stdio: 'pipe' });

  const env = {
    ...process.env,
    ANTIGRAVITY_CHROME_DIR: cfgDir,
  };
  delete env.ANTIGRAVITY_CHROME_TOKEN;
  delete env.ANTIGRAVITY_CHROME_PORT;
  delete env.ANTIGRAVITY_CHROME_SOCKET;

  // Snapshot the user's real extension/config.local.json (if any) — the test must never modify it
  const realExtCfg = path.join(REPO_ROOT, 'extension', 'config.local.json');
  const realExtCfgBefore = fs.existsSync(realExtCfg) ? fs.readFileSync(realExtCfg) : null;

  try {
    // 1. Run install.sh into isolated dirs without modifying repo extension/config.local.json
    execFileSync(
      'bash',
      [installSh, '--plugin-dir', pluginDir, '--port', '19792', '--skip-extension-config'],
      { cwd: REPO_ROOT, env, stdio: 'pipe' }
    );

    // Check provisioned config.json
    const cfgFile = path.join(cfgDir, 'config.json');
    assert.equal(fs.existsSync(cfgFile), true, 'install.sh must create config.json');
    assert.equal(fs.statSync(cfgFile).mode & 0o777, 0o600, 'config.json must be mode 0600');
    const cfgData = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    assert.equal(cfgData.port, 19792);
    assert.match(cfgData.token, /^[0-9a-f]{64}$/);

    // Check installed plugin symlinks & concrete absolute mcp_config.json
    assert.equal(fs.existsSync(path.join(pluginDir, 'plugin.json')), true);
    assert.equal(fs.existsSync(path.join(pluginDir, 'skills', 'chrome-control', 'SKILL.md')), true);
    assert.equal(fs.existsSync(path.join(pluginDir, 'rules', 'AGENTS.md')), true);
    assert.equal(fs.existsSync(path.join(pluginDir, 'assets', 'logo.svg')), true);

    const installedMcp = JSON.parse(fs.readFileSync(path.join(pluginDir, 'mcp_config.json'), 'utf8'));
    const srv = installedMcp.mcpServers['antigravity-chrome'];
    assert.ok(path.isAbsolute(srv.command), `Installed mcp_config.json command must be absolute path, got: ${srv.command}`);
    assert.equal(srv.args[0], path.join(REPO_ROOT, 'server', 'mcp-server.mjs'));

    // 2. Run doctor.mjs --json and ensure it outputs valid JSON and NEVER leaks the token
    let doctorOut = '';
    try {
      doctorOut = execFileSync(
        process.execPath,
        [doctorMjs, '--json', '--plugin-dir', pluginDir],
        { cwd: REPO_ROOT, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
      );
    } catch (err) {
      // doctor.mjs may exit non-zero if bridge is not running or config.local.json skipped, which is fine as long as JSON is valid
      doctorOut = err.stdout ? err.stdout.toString('utf8') : '';
    }
    assert.ok(doctorOut.trim().length > 0, 'doctor.mjs --json must emit JSON output');
    assert.equal(doctorOut.includes(cfgData.token), false, 'doctor.mjs MUST NEVER print the auth token!');
    const parsedDoctor = JSON.parse(doctorOut);
    assert.equal(typeof parsedDoctor, 'object');

    // 3. Run uninstall.sh --plugin-dir ... --purge-config
    execFileSync(
      'bash',
      [uninstallSh, '--plugin-dir', pluginDir, '--purge-config', '--skip-extension-config'],
      { cwd: REPO_ROOT, env, stdio: 'pipe' }
    );
    assert.equal(fs.existsSync(pluginDir), false, 'uninstall.sh must remove pluginDir');
    assert.equal(fs.existsSync(cfgDir), false, 'uninstall.sh --purge-config must remove config dir');
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
    const realExtCfgAfter = fs.existsSync(realExtCfg) ? fs.readFileSync(realExtCfg) : null;
    assert.deepEqual(realExtCfgAfter, realExtCfgBefore, 'isolated install/uninstall test must never modify the real extension/config.local.json');
  }
});
