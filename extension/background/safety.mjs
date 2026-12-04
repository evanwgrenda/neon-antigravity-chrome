/**
 * Antigravity Chrome — Safety Policy Engine & Persistent State
 *
 * Enforces the 4-stage safety gate before browser tool execution:
 *   1. Pause / Kill Switch check (`PAUSED_BY_USER`)
 *   2. Restricted URL check (`RESTRICTED_URL`)
 *   3. Domain Blocklist check (`DOMAIN_BLOCKED`)
 *   4. Sensitive Action Confirmation queue (`USER_DENIED_ACTION`)
 *
 * Persists safety-critical state (`settings`, `blockedDomains`, `trustedDomains`, `paused`)
 * immediately in `chrome.storage.local`, and coalesces/debounces `actionLog` ring-buffer
 * persistence (500ms trailing debounce) to avoid disk I/O thrashing during rapid tool bursts.
 */

import {
  ERROR_CODES,
  HANDOFF_TIMEOUT_MS,
  MAX_ACTION_LOG_ENTRIES,
  TOOL_NAMES,
  extractHostname,
  findBlockedDomainMatch,
  isRestrictedUrl,
  makeError,
} from '../shared/protocol.mjs';

const STORAGE_KEYS = Object.freeze({
  SETTINGS: 'settings',
  BLOCKED_DOMAINS: 'blockedDomains',
  TRUSTED_DOMAINS: 'trustedDomains',
  PAUSED: 'paused',
  ACTION_LOG: 'actionLog',
});

const DEFAULT_SETTINGS = Object.freeze({
  confirmSensitive: false,
  autoGroupTabs: true,
  collapseAntigravityGroup: false,
  lendOnly: false,
  showOverlay: true,
});

const USER_CONFIRM_WAIT_MS = 60_000;
const DEFAULT_ACTION_LOG_DEBOUNCE_MS = 500;

function normalizeDomainPattern(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '')
    .trim();
}

function normalizeDomainList(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const clean = normalizeDomainPattern(item);
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

/**
 * Validate whether a destination URL is allowed for `chrome_navigate` or `chrome_tabs_create`.
 * Only `http://`, `https://`, and `about:blank` are allowed.
 * @param {string} rawUrl
 * @returns {boolean}
 */
export function isAllowedDestinationUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  const trimmed = rawUrl.trim();
  if (trimmed.toLowerCase() === 'about:blank') return true;
  if (isRestrictedUrl(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function sanitizeForLog(value, depth = 0) {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === 'string') {
    if (value.length > 500) {
      return `${value.slice(0, 500)}… (${value.length} chars)`;
    }
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth >= 3) return '[…]';

  if (Array.isArray(value)) {
    const slice = value.slice(0, 10).map((item) => sanitizeForLog(item, depth + 1));
    if (value.length > 10) {
      slice.push(`… (+${value.length - 10} more)`);
    }
    return slice;
  }

  if (typeof value === 'object') {
    const out = {};
    const keys = Object.keys(value);
    for (const key of keys.slice(0, 20)) {
      const val = value[key];
      if (key === 'base64' && typeof val === 'string') {
        out[key] = `[image omitted: ${val.length} base64 chars]`;
      } else if (key === 'token' && typeof val === 'string') {
        out[key] = '[REDACTED]';
      } else {
        out[key] = sanitizeForLog(val, depth + 1);
      }
    }
    if (keys.length > 20) {
      out._truncatedKeys = keys.length - 20;
    }
    return out;
  }

  return String(value);
}

export class SafetyManager {
  /**
   * @param {{
   *   onStateChange?: (reason?: 'policy' | 'log' | 'confirmation') => void,
   *   onActionLogChange?: () => void,
   *   onConfirmationRequested?: (info: { requestId: string, action: string, summary: string, domain: string, tabId: number | null, expiresAt: number }) => void,
   *   onConfirmationResolved?: (info: { requestId: string, approved: boolean, tabId: number | null }) => void,
   *   actionLogDebounceMs?: number,
   * }} [hooks]
   */
  constructor(hooks = {}) {
    this._hooks = hooks;
    this._initPromise = null;
    this._logSeq = 0;

    this._settings = { ...DEFAULT_SETTINGS };
    this._blockedDomains = [];
    this._trustedDomains = [];
    this._paused = false;
    this._actionLog = [];

    this._actionLogDebounceMs =
      typeof hooks.actionLogDebounceMs === 'number' && hooks.actionLogDebounceMs >= 0
        ? hooks.actionLogDebounceMs
        : DEFAULT_ACTION_LOG_DEBOUNCE_MS;
    this._actionLogPersistTimer = null;
    this._actionLogDirty = false;

    /** @type {Map<string, { requestId: string, action: string, summary: string, domain: string, tabId: number | null, expiresAt: number, timer: ReturnType<typeof setTimeout>, resolve: (res: { approved: boolean, reason?: string }) => void }>} */
    this._pendingConfirmations = new Map();

    /** @type {Map<string, { requestId: string, tabId: number | null, reason: string, message: string, domain: string, startedAt: number, expiresAt: number, timer: ReturnType<typeof setTimeout>, resolve: (res: { resumed: boolean, reason?: string }) => void }>} */
    this._pendingHandoffs = new Map();

    /** @type {Set<number>} */
    this._lentTabIds = new Set();
  }

  async init() {
    if (this._initPromise) return this._initPromise;
    this._initPromise = (async () => {
      try {
        const stored = await chrome.storage.local.get([
          STORAGE_KEYS.SETTINGS,
          STORAGE_KEYS.BLOCKED_DOMAINS,
          STORAGE_KEYS.TRUSTED_DOMAINS,
          STORAGE_KEYS.PAUSED,
          STORAGE_KEYS.ACTION_LOG,
        ]);

        if (stored[STORAGE_KEYS.SETTINGS] && typeof stored[STORAGE_KEYS.SETTINGS] === 'object') {
          this._settings = {
            confirmSensitive: Boolean(stored[STORAGE_KEYS.SETTINGS].confirmSensitive),
            autoGroupTabs:
              stored[STORAGE_KEYS.SETTINGS].autoGroupTabs === undefined
                ? DEFAULT_SETTINGS.autoGroupTabs
                : Boolean(stored[STORAGE_KEYS.SETTINGS].autoGroupTabs),
            collapseAntigravityGroup: Boolean(stored[STORAGE_KEYS.SETTINGS].collapseAntigravityGroup),
            lendOnly: Boolean(stored[STORAGE_KEYS.SETTINGS].lendOnly),
            showOverlay:
              stored[STORAGE_KEYS.SETTINGS].showOverlay === undefined
                ? DEFAULT_SETTINGS.showOverlay
                : Boolean(stored[STORAGE_KEYS.SETTINGS].showOverlay),
          };
        }

        if (Array.isArray(stored[STORAGE_KEYS.BLOCKED_DOMAINS])) {
          this._blockedDomains = normalizeDomainList(stored[STORAGE_KEYS.BLOCKED_DOMAINS]);
        }

        if (Array.isArray(stored[STORAGE_KEYS.TRUSTED_DOMAINS])) {
          this._trustedDomains = normalizeDomainList(stored[STORAGE_KEYS.TRUSTED_DOMAINS]);
        }

        if (typeof stored[STORAGE_KEYS.PAUSED] === 'boolean') {
          this._paused = stored[STORAGE_KEYS.PAUSED];
        }

        if (Array.isArray(stored[STORAGE_KEYS.ACTION_LOG])) {
          this._actionLog = stored[STORAGE_KEYS.ACTION_LOG].slice(0, MAX_ACTION_LOG_ENTRIES);
        }
      } catch {
        // Proceed with defaults if storage read fails.
      }
    })();
    return this._initPromise;
  }

  get paused() {
    return this._paused;
  }

  get settings() {
    return { ...this._settings };
  }

  get blockedDomains() {
    return [...this._blockedDomains];
  }

  get trustedDomains() {
    return [...this._trustedDomains];
  }

  get actionLog() {
    return [...this._actionLog];
  }

  getPendingConfirmations() {
    const out = [];
    for (const item of this._pendingConfirmations.values()) {
      out.push({
        requestId: item.requestId,
        action: item.action,
        summary: item.summary,
        domain: item.domain,
        tabId: item.tabId,
        expiresAt: item.expiresAt,
      });
    }
    return out;
  }

  get lentTabIds() {
    return [...this._lentTabIds];
  }

  isTabLent(tabId) {
    return typeof tabId === 'number' && this._lentTabIds.has(tabId);
  }

  lendTab(tabId) {
    if (typeof tabId !== 'number' || !Number.isInteger(tabId)) return this.lentTabIds;
    if (!this._lentTabIds.has(tabId)) {
      this._lentTabIds.add(tabId);
      this._hooks.onStateChange?.('policy');
    }
    return this.lentTabIds;
  }

  unlendTab(tabId) {
    if (typeof tabId !== 'number') return this.lentTabIds;
    if (this._lentTabIds.delete(tabId)) {
      this._hooks.onStateChange?.('policy');
    }
    return this.lentTabIds;
  }

  getPendingHandoffs() {
    const out = [];
    for (const item of this._pendingHandoffs.values()) {
      out.push({
        requestId: item.requestId,
        tabId: item.tabId,
        reason: item.reason,
        message: item.message,
        domain: item.domain,
        expiresAt: item.expiresAt,
      });
    }
    return out;
  }

  requestHandoff({ requestId, tabId = null, reason = 'custom', message, domain = '', timeoutMs = HANDOFF_TIMEOUT_MS }) {
    const waitMs = Math.max(5_000, Math.min(600_000, Number(timeoutMs) || HANDOFF_TIMEOUT_MS));
    const startedAt = Date.now();
    const expiresAt = startedAt + waitMs;

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.resolveHandoff(requestId, { resumed: false, reason: 'timeout' });
      }, waitMs);

      this._pendingHandoffs.set(requestId, {
        requestId,
        tabId,
        reason,
        message,
        domain,
        startedAt,
        expiresAt,
        timer,
        resolve,
      });

      this._hooks.onHandoffRequested?.({
        requestId,
        tabId,
        reason,
        message,
        domain,
        expiresAt,
      });
    });
  }

  resolveHandoff(requestId, { resumed = false, reason } = {}) {
    const item = this._pendingHandoffs.get(requestId);
    if (!item) return false;
    this._pendingHandoffs.delete(requestId);
    clearTimeout(item.timer);
    const elapsedMs = Date.now() - item.startedAt;

    this._hooks.onHandoffResolved?.({
      requestId,
      resumed: Boolean(resumed),
      tabId: item.tabId,
      reason: reason || (resumed ? 'user_continued' : 'user_cancelled'),
    });

    item.resolve({ resumed: Boolean(resumed), reason, elapsedMs });
    return true;
  }

  cancelAllHandoffs(reason = 'cancelled') {
    for (const requestId of [...this._pendingHandoffs.keys()]) {
      this.resolveHandoff(requestId, { resumed: false, reason });
    }
  }

  getBridgeSettingsSummary() {
    return {
      confirmSensitive: this._settings.confirmSensitive,
      autoGroupTabs: this._settings.autoGroupTabs,
      collapseAntigravityGroup: this._settings.collapseAntigravityGroup,
      lendOnly: this._settings.lendOnly,
      showOverlay: this._settings.showOverlay,
      blockedDomainsCount: this._blockedDomains.length,
      lentTabCount: this._lentTabIds.size,
    };
  }

  async setPaused(paused) {
    await this.init();
    const next = Boolean(paused);
    if (this._paused === next) return this._paused;
    this._paused = next;
    await this._persist({ [STORAGE_KEYS.PAUSED]: this._paused });
    if (this._paused) {
      this.cancelAllConfirmations('paused');
      this.cancelAllHandoffs('paused');
    }
    this._hooks.onStateChange?.('policy');
    return this._paused;
  }

  /**
   * Update settings and/or domain lists (`UI_UPDATE_SETTINGS`).
   * Persists immediately.
   * @param {{
   *   confirmSensitive?: boolean,
   *   autoGroupTabs?: boolean,
   *   showOverlay?: boolean,
   *   blockedDomains?: string[],
   *   trustedDomains?: string[],
   * }} patch
   */
  async updateSettings(patch = {}) {
    await this.init();
    const toStore = {};

    let settingsChanged = false;
    if (typeof patch.confirmSensitive === 'boolean') {
      this._settings.confirmSensitive = patch.confirmSensitive;
      settingsChanged = true;
    }
    if (typeof patch.autoGroupTabs === 'boolean') {
      this._settings.autoGroupTabs = patch.autoGroupTabs;
      settingsChanged = true;
    }
    if (typeof patch.collapseAntigravityGroup === 'boolean') {
      this._settings.collapseAntigravityGroup = patch.collapseAntigravityGroup;
      settingsChanged = true;
    }
    if (typeof patch.lendOnly === 'boolean') {
      this._settings.lendOnly = patch.lendOnly;
      settingsChanged = true;
    }
    if (typeof patch.showOverlay === 'boolean') {
      this._settings.showOverlay = patch.showOverlay;
      settingsChanged = true;
    }
    if (settingsChanged) {
      toStore[STORAGE_KEYS.SETTINGS] = { ...this._settings };
    }

    if (Array.isArray(patch.blockedDomains)) {
      this._blockedDomains = normalizeDomainList(patch.blockedDomains);
      toStore[STORAGE_KEYS.BLOCKED_DOMAINS] = [...this._blockedDomains];
    }

    if (Array.isArray(patch.trustedDomains)) {
      this._trustedDomains = normalizeDomainList(patch.trustedDomains);
      toStore[STORAGE_KEYS.TRUSTED_DOMAINS] = [...this._trustedDomains];
    }

    if (Object.keys(toStore).length > 0) {
      await this._persist(toStore);
      this._hooks.onStateChange?.('policy');
    }

    return {
      settings: this.settings,
      blockedDomains: this.blockedDomains,
      trustedDomains: this.trustedDomains,
    };
  }

  async blockDomain(pattern) {
    await this.init();
    const clean = normalizeDomainPattern(pattern);
    if (!clean) return this.blockedDomains;
    if (!this._blockedDomains.includes(clean)) {
      this._blockedDomains = [...this._blockedDomains, clean];
      await this._persist({ [STORAGE_KEYS.BLOCKED_DOMAINS]: this._blockedDomains });
      this._hooks.onStateChange?.('policy');
    }
    return this.blockedDomains;
  }

  async unblockDomain(pattern) {
    await this.init();
    const clean = normalizeDomainPattern(pattern);
    if (!clean) return this.blockedDomains;
    const next = this._blockedDomains.filter((item) => item !== clean);
    if (next.length !== this._blockedDomains.length) {
      this._blockedDomains = next;
      await this._persist({ [STORAGE_KEYS.BLOCKED_DOMAINS]: this._blockedDomains });
      this._hooks.onStateChange?.('policy');
    }
    return this.blockedDomains;
  }

  async trustDomain(domain) {
    await this.init();
    const clean = normalizeDomainPattern(domain);
    if (!clean) return this.trustedDomains;
    if (!this._trustedDomains.includes(clean)) {
      this._trustedDomains = [...this._trustedDomains, clean];
      await this._persist({ [STORAGE_KEYS.TRUSTED_DOMAINS]: this._trustedDomains });
      this._hooks.onStateChange?.('policy');
    }
    return this.trustedDomains;
  }

  async clearActionLog() {
    await this.init();
    this._cancelActionLogPersistTimer();
    this._actionLogDirty = false;
    this._actionLog = [];
    await this._persist({ [STORAGE_KEYS.ACTION_LOG]: [] });
    if (this._hooks.onActionLogChange) {
      this._hooks.onActionLogChange();
    } else {
      this._hooks.onStateChange?.('log');
    }
  }

  /**
   * Immediately flush any pending debounced `actionLog` write to `chrome.storage.local`.
   */
  async flushActionLog() {
    this._cancelActionLogPersistTimer();
    if (!this._actionLogDirty) return;
    this._actionLogDirty = false;
    await this._persist({ [STORAGE_KEYS.ACTION_LOG]: this._actionLog });
  }

  /**
   * Append an action log entry to the 200-entry newest-first ring buffer.
   * Coalesces storage persistence via trailing debounce so rapid tool bursts don't hammer disk I/O.
   * @param {{
   *   action: string,
   *   tabId: number | null,
   *   domain: string,
   *   summary: string,
   *   durationMs: number,
   *   ok: boolean,
   *   errorCode?: string | null,
   *   params?: unknown,
   *   resultPreview?: unknown,
   * }} entry
   */
  recordAction(entry) {
    const item = {
      id: `log_${Date.now()}_${++this._logSeq}`,
      ts: Date.now(),
      action: entry.action,
      tabId: entry.tabId ?? null,
      domain: entry.domain || '',
      summary: entry.summary || entry.action,
      durationMs: Math.max(0, Math.round(entry.durationMs ?? 0)),
      ok: Boolean(entry.ok),
      errorCode: entry.ok ? null : (entry.errorCode || ERROR_CODES.EXECUTION_ERROR),
      params: sanitizeForLog(entry.params ?? {}),
      resultPreview: sanitizeForLog(entry.resultPreview ?? null),
    };

    this._actionLog.unshift(item);
    if (this._actionLog.length > MAX_ACTION_LOG_ENTRIES) {
      this._actionLog.length = MAX_ACTION_LOG_ENTRIES;
    }

    this._scheduleActionLogPersist();

    if (this._hooks.onActionLogChange) {
      this._hooks.onActionLogChange();
    } else {
      this._hooks.onStateChange?.('log');
    }
    return item;
  }

  _scheduleActionLogPersist() {
    this._actionLogDirty = true;
    this._cancelActionLogPersistTimer();
    this._actionLogPersistTimer = setTimeout(() => {
      this._actionLogPersistTimer = null;
      if (!this._actionLogDirty) return;
      this._actionLogDirty = false;
      void this._persist({ [STORAGE_KEYS.ACTION_LOG]: this._actionLog });
    }, this._actionLogDebounceMs);
  }

  _cancelActionLogPersistTimer() {
    if (this._actionLogPersistTimer !== null) {
      clearTimeout(this._actionLogPersistTimer);
      this._actionLogPersistTimer = null;
    }
  }

  /**
   * Stage 1-3 deterministic synchronous checks (Pause, Restricted URL, Domain Blocklist).
   * @param {{
   *   action: string,
   *   tabUrl?: string | null,
   *   targetUrl?: string | null,
   *   requiresTab?: boolean,
   * }} ctx
   * @returns {{ allowed: true } | { allowed: false, error: ReturnType<typeof makeError> }}
   */
  checkPreFlight({ action, tabId, tabUrl, targetUrl, requiresTab = false }) {
    if (action === TOOL_NAMES.STATUS) {
      return { allowed: true };
    }

    // Stage 1: Pause / Kill Switch Check
    if (this._paused) {
      return {
        allowed: false,
        error: makeError(
          ERROR_CODES.PAUSED_BY_USER,
          'Antigravity Chrome is currently paused by the user.'
        ),
      };
    }

    // Stage 1b: Lend-a-Tab Mode Check
    if (
      this._settings.lendOnly &&
      requiresTab &&
      typeof tabId === 'number' &&
      !this._lentTabIds.has(tabId)
    ) {
      return {
        allowed: false,
        error: makeError(
          ERROR_CODES.TAB_NOT_LENT,
          `Tab ${tabId} has not been lent to Antigravity. Click "Lend This Tab" in the extension popup or disable Lend-a-Tab mode.`,
          { tabId }
        ),
      };
    }

    // Stage 2: Restricted URL Check
    if (requiresTab && tabUrl && isRestrictedUrl(tabUrl)) {
      return {
        allowed: false,
        error: makeError(
          ERROR_CODES.RESTRICTED_URL,
          `Cannot automate Chrome-restricted URL: ${tabUrl}`,
          { url: tabUrl }
        ),
      };
    }

    if (targetUrl !== undefined && targetUrl !== null && targetUrl !== '') {
      if (isRestrictedUrl(targetUrl) || !isAllowedDestinationUrl(targetUrl)) {
        return {
          allowed: false,
          error: makeError(
            ERROR_CODES.RESTRICTED_URL,
            `Navigation to restricted or unsupported URL is not permitted: ${targetUrl}`,
            { url: targetUrl }
          ),
        };
      }
    }

    // Stage 3: Domain Blocklist Check
    if (requiresTab && tabUrl) {
      const matchedTabPattern = findBlockedDomainMatch(tabUrl, this._blockedDomains);
      if (matchedTabPattern) {
        return {
          allowed: false,
          error: makeError(
            ERROR_CODES.DOMAIN_BLOCKED,
            `Action blocked by user domain blocklist pattern "${matchedTabPattern}".`,
            { pattern: matchedTabPattern, url: tabUrl }
          ),
        };
      }
    }

    if (targetUrl) {
      const matchedTargetPattern = findBlockedDomainMatch(targetUrl, this._blockedDomains);
      if (matchedTargetPattern) {
        return {
          allowed: false,
          error: makeError(
            ERROR_CODES.DOMAIN_BLOCKED,
            `Navigation blocked by user domain blocklist pattern "${matchedTargetPattern}".`,
            { pattern: matchedTargetPattern, url: targetUrl }
          ),
        };
      }
    }

    return { allowed: true };
  }

  /**
   * Determine if an action requires user confirmation (Stage 4) when `confirmSensitive` is true.
   * Returns `{ required: false }` or `{ required: true, summary, domain }`.
   *
   * @param {{
   *   action: string,
   *   params?: Record<string, unknown>,
   *   tabUrl?: string | null,
   *   targetUrl?: string | null,
   *   targetInfo?: {
   *     tag?: string,
   *     role?: string,
   *     name?: string,
   *     isSubmit?: boolean,
   *     isSensitiveControl?: boolean,
   *     isPassword?: boolean,
   *     isFormControl?: boolean,
   *   } | null,
   * }} ctx
   */
  evaluateSensitivity({ action, params = {}, tabUrl, targetUrl, targetInfo }) {
    if (!this._settings.confirmSensitive) {
      return { required: false };
    }

    const effectiveUrl = targetUrl || tabUrl || '';
    const domain = extractHostname(effectiveUrl);
    const isTrusted = Boolean(effectiveUrl && findBlockedDomainMatch(effectiveUrl, this._trustedDomains));

    if (action === TOOL_NAMES.JAVASCRIPT) {
      if (isTrusted) return { required: false };
      return {
        required: true,
        domain,
        summary: `Execute JavaScript on ${domain || 'current page'}`,
      };
    }

    if (action === TOOL_NAMES.UPLOAD_FILE) {
      if (isTrusted) return { required: false };
      const count = Array.isArray(params.files) ? params.files.length : 1;
      return {
        required: true,
        domain,
        summary: `Upload ${count} local file${count === 1 ? '' : 's'} to ${domain || 'current page'}`,
      };
    }

    if (action === TOOL_NAMES.HANDLE_DIALOG && params.accept === true) {
      if (isTrusted) return { required: false };
      return {
        required: true,
        domain,
        summary: `Accept browser dialog on ${domain || 'current page'}`,
      };
    }

    if (action === TOOL_NAMES.TYPE && params.submit === true) {
      if (isTrusted) return { required: false };
      return {
        required: true,
        domain,
        summary: `Type text and submit (Enter) on ${domain || 'current page'}`,
      };
    }

    if (action === TOOL_NAMES.KEY && params.key === 'Enter' && targetInfo?.isFormControl !== false) {
      if (isTrusted) return { required: false };
      return {
        required: true,
        domain,
        summary: `Press Enter on form control in ${domain || 'current page'}`,
      };
    }

    if (action === TOOL_NAMES.CLICK && (targetInfo?.isSubmit || targetInfo?.isSensitiveControl)) {
      if (isTrusted) return { required: false };
      const label = targetInfo?.name ? `"${targetInfo.name.slice(0, 48)}"` : (targetInfo?.tag || 'element');
      return {
        required: true,
        domain,
        summary: `Click sensitive control ${label} on ${domain || 'current page'}`,
      };
    }

    if (action === TOOL_NAMES.FORM_INPUT && targetInfo?.isPassword) {
      if (isTrusted) return { required: false };
      return {
        required: true,
        domain,
        summary: `Enter text into password field on ${domain || 'current page'}`,
      };
    }

    if (
      (action === TOOL_NAMES.NAVIGATE || action === TOOL_NAMES.TABS_CREATE) &&
      targetUrl &&
      targetUrl.toLowerCase() !== 'about:blank'
    ) {
      if (!isTrusted) {
        return {
          required: true,
          domain,
          summary: `Navigate to untrusted domain ${domain || targetUrl}`,
        };
      }
    }

    return { required: false };
  }

  /**
   * Stage 4: Wait for user confirmation if sensitive.
   * @param {{
   *   requestId: string,
   *   action: string,
   *   params?: Record<string, unknown>,
   *   tabId?: number | null,
   *   tabUrl?: string | null,
   *   targetUrl?: string | null,
   *   targetInfo?: Record<string, unknown> | null,
   *   signal?: AbortSignal,
   * }} ctx
   * @returns {Promise<{ allowed: true } | { allowed: false, error: ReturnType<typeof makeError> }>}
   */
  async requestConfirmationIfNeeded(ctx) {
    if (this._paused) {
      return {
        allowed: false,
        error: makeError(ERROR_CODES.PAUSED_BY_USER, 'Antigravity Chrome is currently paused by the user.'),
      };
    }

    const sensitivity = this.evaluateSensitivity(ctx);
    if (!sensitivity.required) {
      return { allowed: true };
    }

    const requestId = ctx.requestId;
    const tabId = ctx.tabId ?? null;
    const domain = sensitivity.domain || '';
    const summary = sensitivity.summary;
    const expiresAt = Date.now() + USER_CONFIRM_WAIT_MS;

    const decision = await new Promise((resolve) => {
      const cleanupAndResolve = (result) => {
        const existing = this._pendingConfirmations.get(requestId);
        if (!existing) return;
        clearTimeout(existing.timer);
        this._pendingConfirmations.delete(requestId);
        resolve(result);
      };

      const timer = setTimeout(() => {
        cleanupAndResolve({ approved: false, reason: 'timeout' });
        this._hooks.onConfirmationResolved?.({ requestId, approved: false, tabId });
        this._hooks.onStateChange?.('confirmation');
      }, USER_CONFIRM_WAIT_MS);

      this._pendingConfirmations.set(requestId, {
        requestId,
        action: ctx.action,
        summary,
        domain,
        tabId,
        expiresAt,
        timer,
        resolve: cleanupAndResolve,
      });

      if (ctx.signal) {
        if (ctx.signal.aborted) {
          cleanupAndResolve({ approved: false, reason: 'cancelled' });
          this._hooks.onConfirmationResolved?.({ requestId, approved: false, tabId });
          this._hooks.onStateChange?.('confirmation');
          return;
        }
        ctx.signal.addEventListener(
          'abort',
          () => {
            if (this._pendingConfirmations.has(requestId)) {
              cleanupAndResolve({ approved: false, reason: this._paused ? 'paused' : 'cancelled' });
              this._hooks.onConfirmationResolved?.({ requestId, approved: false, tabId });
              this._hooks.onStateChange?.('confirmation');
            }
          },
          { once: true }
        );
      }

      this._hooks.onConfirmationRequested?.({
        requestId,
        action: ctx.action,
        summary,
        domain,
        tabId,
        expiresAt,
      });
      this._hooks.onStateChange?.('confirmation');
    });

    if (decision.approved) {
      return { allowed: true };
    }

    if (decision.reason === 'paused') {
      return {
        allowed: false,
        error: makeError(ERROR_CODES.PAUSED_BY_USER, 'Action cancelled because automation was paused.'),
      };
    }

    const message =
      decision.reason === 'timeout'
        ? `User confirmation timed out after 60s for ${ctx.action}.`
        : `User denied sensitive action: ${summary}.`;

    return {
      allowed: false,
      error: makeError(ERROR_CODES.USER_DENIED_ACTION, message, {
        action: ctx.action,
        domain,
        reason: decision.reason || 'denied',
      }),
    };
  }

  /**
   * Resolve a pending confirmation prompt from UI or Content Script.
   * @param {string} requestId
   * @param {boolean} approved
   * @param {boolean} [trustDomain]
   */
  async resolveConfirmation(requestId, approved, trustDomain = false) {
    const entry = this._pendingConfirmations.get(requestId);
    if (!entry) return false;

    const isApproved = Boolean(approved);
    if (isApproved && trustDomain && entry.domain) {
      await this.trustDomain(entry.domain);
    }

    entry.resolve({ approved: isApproved, reason: isApproved ? 'approved' : 'denied' });
    this._hooks.onConfirmationResolved?.({
      requestId,
      approved: isApproved,
      tabId: entry.tabId,
    });
    this._hooks.onStateChange?.('confirmation');
    return true;
  }

  /**
   * Cancel a single pending confirmation (e.g., on bridge cancel frame).
   * @param {string} requestId
   * @param {string} [reason]
   */
  cancelConfirmation(requestId, reason = 'cancelled') {
    const entry = this._pendingConfirmations.get(requestId);
    if (!entry) return false;
    entry.resolve({ approved: false, reason });
    this._hooks.onConfirmationResolved?.({
      requestId,
      approved: false,
      tabId: entry.tabId,
    });
    this._hooks.onStateChange?.('confirmation');
    return true;
  }

  /**
   * Cancel all pending confirmations (e.g., on Pause or Emergency Stop).
   * @param {string} [reason]
   */
  cancelAllConfirmations(reason = 'paused') {
    const entries = [...this._pendingConfirmations.values()];
    if (entries.length === 0) return;
    for (const entry of entries) {
      entry.resolve({ approved: false, reason });
      this._hooks.onConfirmationResolved?.({
        requestId: entry.requestId,
        approved: false,
        tabId: entry.tabId,
      });
    }
    this._hooks.onStateChange?.('confirmation');
  }

  async _persist(data) {
    try {
      await chrome.storage.local.set(data);
    } catch {
      // Ignore transient storage errors.
    }
  }
}
