import {
  CONFIRMATION_TIMEOUT_MS,
  DEFAULT_HOST,
  DEFAULT_PORT,
  EXT_MSG_TYPES,
  TOOL_NAMES,
  extractHostname,
  isValidBridgeHost,
} from '../shared/protocol.mjs';

const BATCH_ACTION = TOOL_NAMES.BATCH || 'chrome_batch';

const STATUS_LABELS = Object.freeze({
  connected: 'Connected',
  connecting: 'Connecting',
  auth_error: 'Auth Error',
  disconnected: 'Disconnected',
});

const CONFIG_SOURCE_LABELS = Object.freeze({
  local_file: 'config.local.json',
  storage: 'Manual override (storage)',
  none: 'Not configured',
});

/** @type {any} */
let uiState = null;
/** @type {any} */
let pendingState = null;
/** @type {number | null} */
let rafId = null;
/** @type {number | null} */
let searchRafId = null;
/** @type {string} */
let activeTab = 'activity';
/** @type {chrome.runtime.Port | null} */
let uiPort = null;
/** @type {number | null} */
let portReconnectTimer = null;
/** @type {number | null} */
let countdownIntervalId = null;
/** @type {number | null} */
let feedbackTimerId = null;
/** @type {number | null} */
let replayFeedbackTimerId = null;
let isClosing = false;

const expandedLogIds = new Set();
/** @type {Map<string, HTMLElement>} */
const logCardCache = new Map();
const dirtyPanels = new Set(['activity', 'safety', 'connection']);

/** @type {Array<{ timerEl: HTMLElement, barEl: HTMLElement, expiresAt: number, lastText: string, lastWidth: string }>} */
let activeCountdownEntries = [];

let hostInputDirty = false;
let portInputDirty = false;
let replayExportBusy = false;

// Per-section render signatures to avoid redundant DOM rebuilds on rapid UI_STATE_PUSH bursts
let lastTopBarSig = '';
let lastConfirmSig = '';
let lastDialogSig = '';
let lastReplaySig = '';
let lastActivitySig = '';
let lastSafetySettingsSig = '';
let lastBlockedSig = '';
let lastTrustedSig = '';
let lastConnectionSig = '';

const els = {
  activeTabSubtitle: document.getElementById('active-tab-subtitle'),
  statusPill: document.getElementById('status-pill'),
  statusLabel: document.getElementById('status-label'),
  pausedChip: document.getElementById('paused-chip'),
  btnPauseToggle: document.getElementById('btn-pause-toggle'),
  svgPause: document.getElementById('svg-pause'),
  svgResume: document.getElementById('svg-resume'),
  pauseLabel: document.getElementById('pause-label'),
  btnEmergencyStop: document.getElementById('btn-emergency-stop'),

  tabButtons: Array.from(document.querySelectorAll('.tab-btn')),
  tabBadgeActivity: document.getElementById('tab-badge-activity'),
  tabBadgeSafety: document.getElementById('tab-badge-safety'),
  tabDotConnection: document.getElementById('tab-dot-connection'),
  panels: {
    activity: document.getElementById('panel-activity'),
    safety: document.getElementById('panel-safety'),
    connection: document.getElementById('panel-connection'),
  },

  confirmBanner: document.getElementById('confirm-banner'),
  dialogBanner: document.getElementById('dialog-banner'),
  dialogBannerTitle: document.getElementById('dialog-banner-title'),
  dialogBannerMeta: document.getElementById('dialog-banner-meta'),
  dialogBannerMessage: document.getElementById('dialog-banner-message'),

  // Session Replay Bar
  replayBar: document.getElementById('replay-bar'),
  replayDot: document.getElementById('replay-dot'),
  replayStatusLabel: document.getElementById('replay-status-label'),
  replayFrameCount: document.getElementById('replay-frame-count'),
  btnReplayToggle: document.getElementById('btn-replay-toggle'),
  replayToggleLabel: document.getElementById('replay-toggle-label'),
  btnReplayExport: document.getElementById('btn-replay-export'),
  btnReplayClear: document.getElementById('btn-replay-clear'),
  replayFeedback: document.getElementById('replay-feedback'),

  // Activity
  activitySearch: document.getElementById('activity-search'),
  activityErrorsOnly: document.getElementById('activity-errors-only'),
  btnClearLogs: document.getElementById('btn-clear-logs'),
  activityShowingLabel: document.getElementById('activity-showing-label'),
  activityTimeline: document.getElementById('activity-timeline'),
  activityEmpty: document.getElementById('activity-empty'),
  activityEmptyTitle: document.getElementById('activity-empty-title'),
  activityEmptyDesc: document.getElementById('activity-empty-desc'),

  // Safety
  toggleConfirmSensitive: document.getElementById('toggle-confirm-sensitive'),
  toggleAutoGroup: document.getElementById('toggle-auto-group'),
  toggleCollapseGroup: document.getElementById('toggle-collapse-group'),
  toggleLendOnly: document.getElementById('toggle-lend-only'),
  toggleShowOverlay: document.getElementById('toggle-show-overlay'),
  blockedCount: document.getElementById('blocked-count'),
  formBlockDomain: document.getElementById('form-block-domain'),
  inputBlockDomain: document.getElementById('input-block-domain'),
  blockedList: document.getElementById('blocked-list'),
  blockedEmpty: document.getElementById('blocked-empty'),
  trustedCount: document.getElementById('trusted-count'),
  formTrustDomain: document.getElementById('form-trust-domain'),
  inputTrustDomain: document.getElementById('input-trust-domain'),
  trustedList: document.getElementById('trusted-list'),
  trustedEmpty: document.getElementById('trusted-empty'),

  // Connection
  connErrorBanner: document.getElementById('conn-error-banner'),
  connErrorTitle: document.getElementById('conn-error-title'),
  connErrorBody: document.getElementById('conn-error-body'),
  connErrorHint: document.getElementById('conn-error-hint'),
  btnReconnectNow: document.getElementById('btn-reconnect-now'),
  connStatusValue: document.getElementById('conn-status-value'),
  connEndpointValue: document.getElementById('conn-endpoint-value'),
  connSourceValue: document.getElementById('conn-source-value'),
  connTokenPreview: document.getElementById('conn-token-preview'),
  connGroupValue: document.getElementById('conn-group-value'),
  formConnection: document.getElementById('form-connection'),
  inputHost: document.getElementById('input-host'),
  inputPort: document.getElementById('input-port'),
  toggleUseTls: document.getElementById('toggle-use-tls'),
  inputToken: document.getElementById('input-token'),
  btnToggleTokenVis: document.getElementById('btn-toggle-token-vis'),
  connFormFeedback: document.getElementById('conn-form-feedback'),
  btnUseLocalConfig: document.getElementById('btn-use-local-config'),
};

function extractStateSnapshot(payload) {
  if (!payload || typeof payload !== 'object') return null;
  if (typeof payload.connectionStatus === 'string') return payload;
  if (payload.state && typeof payload.state.connectionStatus === 'string') return payload.state;
  if (payload.data && typeof payload.data.connectionStatus === 'string') return payload.data;
  if (payload.payload && typeof payload.payload.connectionStatus === 'string') return payload.payload;
  return null;
}

async function sendRuntimeMessage(message) {
  try {
    const resp = await chrome.runtime.sendMessage(message);
    const snap = extractStateSnapshot(resp);
    if (snap) {
      scheduleStateApply(snap);
    }
    return resp;
  } catch (err) {
    console.warn('[antigravity-chrome/sidepanel] sendMessage failed:', err);
    return null;
  }
}

function clearChildren(node) {
  while (node && node.firstChild) {
    node.removeChild(node.firstChild);
  }
}

function setNodeText(node, text) {
  if (node && node.textContent !== text) {
    node.textContent = text;
  }
}

function formatTime(ts) {
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return '--:--:--';
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function formatDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function formatPrettyJson(value) {
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return JSON.stringify(parsed, null, 2);
    } catch {
      return value;
    }
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function normalizeDomainInput(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '');
}

function isAlreadyNewestFirst(actionLog) {
  for (let i = 1; i < actionLog.length; i++) {
    const prevTs = typeof actionLog[i - 1]?.ts === 'number' ? actionLog[i - 1].ts : 0;
    const currTs = typeof actionLog[i]?.ts === 'number' ? actionLog[i].ts : 0;
    if (currTs > prevTs) return false;
  }
  return true;
}

function sortLogsNewestFirst(actionLog) {
  if (!Array.isArray(actionLog) || actionLog.length === 0) return [];
  if (isAlreadyNewestFirst(actionLog)) return actionLog;
  return actionLog
    .map((entry, idx) => ({ entry, idx }))
    .sort((a, b) => {
      const ta = typeof a.entry?.ts === 'number' ? a.entry.ts : 0;
      const tb = typeof b.entry?.ts === 'number' ? b.entry.ts : 0;
      if (tb !== ta) return tb - ta;
      return a.idx - b.idx;
    })
    .map((item) => item.entry);
}

function parseSanitizedArrayLength(arr) {
  if (!Array.isArray(arr)) return 0;
  let count = 0;
  for (const item of arr) {
    if (typeof item === 'string') {
      const match = item.match(/\(\+(\d+)\s+more\)/);
      if (match) {
        count += Number(match[1]);
        continue;
      }
    }
    count += 1;
  }
  return count;
}

function shortActionName(name) {
  if (typeof name !== 'string') return '';
  return name.startsWith('chrome_') ? name.slice(7) : name;
}

function extractBatchInfo(entry) {
  if (!entry || entry.action !== BATCH_ACTION) return null;

  const paramsSteps = Array.isArray(entry.params?.steps) ? entry.params.steps : [];
  const res =
    entry.resultPreview && typeof entry.resultPreview === 'object' ? entry.resultPreview : null;
  const resSteps = Array.isArray(res?.results)
    ? res.results
    : Array.isArray(res?.steps)
      ? res.steps
      : [];

  const totalFromRes =
    typeof res?.totalSteps === 'number'
      ? res.totalSteps
      : typeof res?.stepCount === 'number'
        ? res.stepCount
        : typeof res?.requestedSteps === 'number'
          ? res.requestedSteps
          : 0;
  const totalSteps =
    totalFromRes ||
    parseSanitizedArrayLength(paramsSteps) ||
    parseSanitizedArrayLength(resSteps);

  const completedSteps =
    typeof res?.completedSteps === 'number'
      ? res.completedSteps
      : typeof res?.executedSteps === 'number'
        ? res.executedSteps
        : typeof res?.succeededSteps === 'number'
          ? res.succeededSteps
          : resSteps.length > 0
            ? resSteps.filter((s) => s && typeof s === 'object' && s.ok !== false).length
            : entry.ok
              ? totalSteps
              : null;

  const failedSteps =
    typeof res?.failedSteps === 'number'
      ? res.failedSteps
      : resSteps.filter((s) => s && typeof s === 'object' && s.ok === false).length;

  const stepItems = [];
  const maxVisible = Math.max(paramsSteps.length, resSteps.length);
  for (let i = 0; i < maxVisible; i++) {
    const pStep = paramsSteps[i];
    const rStep = resSteps[i];
    if (typeof pStep === 'string' && pStep.includes('more')) {
      stepItems.push({ truncatedLabel: pStep });
      continue;
    }
    if (typeof rStep === 'string' && rStep.includes('more')) {
      stepItems.push({ truncatedLabel: rStep });
      continue;
    }
    const actionName =
      (rStep && typeof rStep === 'object' && typeof rStep.action === 'string' && rStep.action) ||
      (pStep && typeof pStep === 'object' && typeof pStep.action === 'string' && pStep.action) ||
      '';
    if (!actionName) continue;
    stepItems.push({
      index: (rStep && typeof rStep.index === 'number' ? rStep.index : i) + 1,
      action: actionName,
      shortAction: shortActionName(actionName),
      ok: rStep && typeof rStep === 'object' && typeof rStep.ok === 'boolean' ? rStep.ok : null,
      durationMs:
        rStep && typeof rStep === 'object' && typeof rStep.durationMs === 'number'
          ? rStep.durationMs
          : null,
      errorCode:
        rStep && typeof rStep === 'object'
          ? rStep.error?.code || rStep.errorCode || null
          : null,
    });
  }

  let badgeLabel = '';
  if (totalSteps > 0) {
    if (
      typeof completedSteps === 'number' &&
      (completedSteps !== totalSteps || failedSteps > 0 || entry.ok === false)
    ) {
      badgeLabel = `${completedSteps}/${totalSteps} steps`;
    } else {
      badgeLabel = totalSteps === 1 ? '1 step' : `${totalSteps} steps`;
    }
  }

  const flowNames = [];
  for (const step of stepItems) {
    if (flowNames.length >= 6) break;
    if (!step.truncatedLabel && step.shortAction) {
      flowNames.push(step.shortAction);
    }
  }
  const hiddenCount = Math.max(0, totalSteps - flowNames.length);
  const flowSummary =
    flowNames.length > 0
      ? `${flowNames.join(' → ')}${hiddenCount > 0 ? ` (+${hiddenCount} more)` : ''}`
      : '';

  return {
    totalSteps,
    completedSteps,
    failedSteps,
    badgeLabel,
    flowSummary,
    stepItems,
  };
}

function formatToolDecoration(entry, batchInfo) {
  const action = entry?.action || '';
  const params = entry?.params && typeof entry.params === 'object' ? entry.params : {};
  const res = entry?.resultPreview && typeof entry.resultPreview === 'object' ? entry.resultPreview : {};
  const isErr = entry?.ok === false;

  if (batchInfo) {
    const summaryText =
      entry.summary ||
      (batchInfo.totalSteps > 0
        ? `Executed ${batchInfo.badgeLabel}${entry.domain ? ` on ${entry.domain}` : ''}`
        : '');
    return {
      badgeLabel: batchInfo.badgeLabel,
      badgeTone: isErr ? 'chip-rose' : 'chip-accent',
      summaryText,
    };
  }

  let badgeLabel = '';
  let badgeTone = 'chip-neutral';
  let fallbackSummary = '';

  switch (action) {
    case TOOL_NAMES.UPLOAD_FILE || 'chrome_upload_file': {
      const count =
        typeof res.fileCount === 'number'
          ? res.fileCount
          : parseSanitizedArrayLength(params.files);
      if (count > 0) {
        badgeLabel = count === 1 ? '1 file' : `${count} files`;
        badgeTone = 'chip-accent';
      }
      fallbackSummary = `Upload ${badgeLabel || 'file(s)'}${params.ref ? ` to ${params.ref}` : params.selector ? ` to ${params.selector}` : ''}`;
      break;
    }
    case TOOL_NAMES.DOWNLOADS || 'chrome_downloads': {
      const act = params.action || res.action || 'list';
      if (act === 'wait') {
        badgeLabel = 'wait';
        badgeTone = 'chip-accent';
        fallbackSummary = res.download?.filename
          ? `Downloaded ${res.download.filename}`
          : 'Wait for download';
      } else {
        const count = typeof res.count === 'number' ? res.count : null;
        badgeLabel = count !== null ? `${count} item${count === 1 ? '' : 's'}` : 'list';
        fallbackSummary =
          count !== null ? `List downloads (${count} found)` : 'List browser downloads';
      }
      break;
    }
    case TOOL_NAMES.DRAG || 'chrome_drag': {
      const steps = typeof params.steps === 'number' ? params.steps : res.steps;
      badgeLabel = typeof steps === 'number' ? `${steps} steps` : 'drag';
      badgeTone = 'chip-accent';
      const fromLbl = params.fromRef || (params.fromX !== undefined ? `(${params.fromX},${params.fromY})` : 'source');
      const toLbl = params.toRef || (params.toX !== undefined ? `(${params.toX},${params.toY})` : 'target');
      fallbackSummary = `Drag ${fromLbl} → ${toLbl}`;
      break;
    }
    case TOOL_NAMES.HANDLE_DIALOG || 'chrome_handle_dialog': {
      const accepted = typeof res.accept === 'boolean' ? res.accept : Boolean(params.accept);
      const dtype = res.dialog?.type || '';
      badgeLabel = accepted ? 'accept' : 'dismiss';
      badgeTone = accepted ? 'chip-emerald' : 'chip-neutral';
      fallbackSummary = `${accepted ? 'Accept' : 'Dismiss'}${dtype ? ` ${dtype}` : ''} dialog`;
      break;
    }
    case TOOL_NAMES.EMULATE || 'chrome_emulate': {
      if (params.preset === 'reset' || res.reset) {
        badgeLabel = 'reset';
        fallbackSummary = 'Reset viewport emulation';
      } else {
        const w = res.width ?? params.width;
        const h = res.height ?? params.height;
        badgeLabel = params.preset || (w && h ? `${w}×${h}` : params.colorScheme || 'custom');
        badgeTone = 'chip-accent';
        const parts = [params.preset, w && h ? `${w}×${h}` : '', params.colorScheme].filter(Boolean);
        fallbackSummary = parts.length > 0 ? `Emulate ${parts.join(' · ')}` : 'Emulate viewport';
      }
      break;
    }
    case TOOL_NAMES.SESSION_REPLAY || 'chrome_session_replay': {
      const act = params.action || 'status';
      const frames = typeof res.frameCount === 'number' ? res.frameCount : null;
      badgeLabel = frames !== null ? `${act} · ${frames}f` : act;
      badgeTone = act === 'start' ? 'chip-rose' : 'chip-accent';
      fallbackSummary = `Session replay: ${act}${frames !== null ? ` (${frames} frame${frames === 1 ? '' : 's'})` : ''}`;
      break;
    }
    case TOOL_NAMES.HISTORY_SEARCH || 'chrome_history_search': {
      const count = typeof res.count === 'number' ? res.count : null;
      if (count !== null) badgeLabel = `${count} hit${count === 1 ? '' : 's'}`;
      fallbackSummary = params.query
        ? `Search history "${params.query}"${count !== null ? ` (${count})` : ''}`
        : `Recent history${count !== null ? ` (${count})` : ''}`;
      break;
    }
    case TOOL_NAMES.BOOKMARKS_SEARCH || 'chrome_bookmarks_search': {
      const count = typeof res.count === 'number' ? res.count : null;
      if (count !== null) badgeLabel = `${count} hit${count === 1 ? '' : 's'}`;
      fallbackSummary = params.query
        ? `Search bookmarks "${params.query}"${count !== null ? ` (${count})` : ''}`
        : 'Search bookmarks';
      break;
    }
    case TOOL_NAMES.SCREENSHOT: {
      if (params.annotate) {
        badgeLabel = 'annotated';
        badgeTone = 'chip-accent';
      } else if (params.ref) {
        badgeLabel = 'crop';
        badgeTone = 'chip-accent';
      }
      break;
    }
    case TOOL_NAMES.READ_NETWORK: {
      if (params.includeBody) {
        badgeLabel = '+body';
        badgeTone = 'chip-accent';
      }
      break;
    }
    default:
      break;
  }

  const rawSummary = typeof entry?.summary === 'string' && entry.summary.trim() ? entry.summary.trim() : '';
  const summaryText = rawSummary && rawSummary !== action ? rawSummary : fallbackSummary || rawSummary;

  return { badgeLabel, badgeTone, summaryText };
}

function getEntryKey(entry, fallbackIdx = 0) {
  if (entry?.id !== undefined && entry?.id !== null && entry.id !== '') {
    return String(entry.id);
  }
  return `${entry?.ts ?? 0}_${entry?.action ?? ''}_${fallbackIdx}`;
}

function renderActivePanel(state) {
  if (!state || !dirtyPanels.has(activeTab)) return;
  dirtyPanels.delete(activeTab);
  if (activeTab === 'activity') {
    renderReplayBar(state);
    renderActivity(state);
  } else if (activeTab === 'safety') {
    renderSafety(state);
  } else if (activeTab === 'connection') {
    renderConnection(state);
  }
}

function selectTab(tabName) {
  if (!els.panels[tabName]) return;
  activeTab = tabName;
  for (const btn of els.tabButtons) {
    const selected = btn.dataset.tab === tabName;
    btn.classList.toggle('is-active', selected);
    btn.setAttribute('aria-selected', String(selected));
  }
  for (const [key, panel] of Object.entries(els.panels)) {
    panel.classList.toggle('hidden', key !== tabName);
  }
  if (uiState) {
    renderActivePanel(uiState);
  }
}

function showReplayFeedback(text, isError = false) {
  if (replayFeedbackTimerId !== null) {
    window.clearTimeout(replayFeedbackTimerId);
  }
  setNodeText(els.replayFeedback, text);
  els.replayFeedback.className = `replay-feedback${isError ? ' is-error' : ''}`;
  replayFeedbackTimerId = window.setTimeout(() => {
    els.replayFeedback.classList.add('hidden');
    replayFeedbackTimerId = null;
  }, 3500);
}

function triggerHtmlDownload(html, filename) {
  const safeName =
    typeof filename === 'string' && filename.trim()
      ? filename.trim().replace(/[\\/]/g, '_')
      : `antigravity-replay-${Date.now()}.html`;
  const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
  const blobUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = blobUrl;
  link.download = safeName;
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => {
    try {
      URL.revokeObjectURL(blobUrl);
    } catch {
      // Ignore
    }
  }, 5000);
  return safeName;
}

function renderPendingDialog(state) {
  const dlg = state?.pendingDialog;
  const sig =
    dlg && typeof dlg === 'object'
      ? `${dlg.tabId ?? ''}|${dlg.type ?? ''}|${dlg.message ?? ''}|${dlg.url ?? ''}`
      : '';
  if (sig === lastDialogSig) return;
  lastDialogSig = sig;

  if (!sig) {
    els.dialogBanner.classList.add('hidden');
    setNodeText(els.dialogBannerMessage, '');
    return;
  }

  const dialogType = typeof dlg.type === 'string' && dlg.type ? dlg.type : 'dialog';
  setNodeText(els.dialogBannerTitle, `Browser dialog open (${dialogType})`);

  const host = dlg.url ? extractHostname(dlg.url) : '';
  const metaParts = [host, typeof dlg.tabId === 'number' ? `Tab #${dlg.tabId}` : ''].filter(Boolean);
  if (metaParts.length > 0) {
    setNodeText(els.dialogBannerMeta, metaParts.join(' · '));
    els.dialogBannerMeta.classList.remove('hidden');
  } else {
    els.dialogBannerMeta.classList.add('hidden');
  }

  const msg = typeof dlg.message === 'string' && dlg.message.trim()
    ? dlg.message.trim()
    : 'A tab is waiting on a native browser dialog.';
  setNodeText(els.dialogBannerMessage, msg);
  els.dialogBanner.classList.remove('hidden');
}

function renderReplayBar(state) {
  const replay = state?.replay && typeof state.replay === 'object' ? state.replay : {};
  const recording = Boolean(replay.recording);
  const frameCount =
    typeof replay.frameCount === 'number' && Number.isFinite(replay.frameCount)
      ? Math.max(0, Math.floor(replay.frameCount))
      : 0;
  const startedAt = typeof replay.startedAt === 'number' ? replay.startedAt : 0;

  const sig = `${recording ? 1 : 0}|${frameCount}|${startedAt}|${replayExportBusy ? 1 : 0}`;
  if (sig === lastReplaySig) return;
  lastReplaySig = sig;

  els.replayBar.classList.toggle('is-recording', recording);
  els.replayDot.classList.toggle('is-recording', recording);
  setNodeText(els.replayStatusLabel, recording ? 'Recording Replay' : 'Session Replay');

  setNodeText(els.replayFrameCount, frameCount === 1 ? '1 frame' : `${frameCount} frames`);
  els.replayFrameCount.className = `chip mono ${recording ? 'chip-rose' : frameCount > 0 ? 'chip-accent' : 'chip-neutral'}`;

  els.btnReplayToggle.classList.toggle('is-recording', recording);
  els.btnReplayToggle.setAttribute('aria-pressed', String(recording));
  setNodeText(els.replayToggleLabel, recording ? 'Stop' : 'Record');

  els.btnReplayExport.disabled = frameCount === 0 || replayExportBusy;
  els.btnReplayClear.disabled = frameCount === 0 || replayExportBusy;
}

function showConnectionFeedback(text, isError = false) {
  if (feedbackTimerId !== null) {
    window.clearTimeout(feedbackTimerId);
  }
  els.connFormFeedback.textContent = text;
  els.connFormFeedback.className = `form-feedback ${isError ? 'err' : 'ok'}`;
  feedbackTimerId = window.setTimeout(() => {
    els.connFormFeedback.classList.add('hidden');
    feedbackTimerId = null;
  }, 4000);
}

function renderTopBar(state) {
  const status = STATUS_LABELS[state.connectionStatus] ? state.connectionStatus : 'disconnected';
  const paused = Boolean(state.paused);
  const activeTitle = state.activeTab?.title || '';
  const activeUrl = state.activeTab?.url || '';
  const logCount = Array.isArray(state.actionLog) ? state.actionLog.length : 0;
  const blockedCount = Array.isArray(state.blockedDomains) ? state.blockedDomains.length : 0;
  const hasConnIssue =
    status === 'auth_error' ||
    status === 'disconnected' ||
    (typeof state.lastError === 'string' && state.lastError.trim().length > 0);

  const sig = `${status}|${paused ? 1 : 0}|${activeTitle}|${activeUrl}|${logCount}|${blockedCount}|${hasConnIssue ? 1 : 0}`;
  if (sig === lastTopBarSig) return;
  lastTopBarSig = sig;

  els.statusPill.className = `status-pill status-${status}`;
  setNodeText(els.statusLabel, STATUS_LABELS[status]);

  els.pausedChip.classList.toggle('hidden', !paused);
  els.btnPauseToggle.classList.toggle('is-paused', paused);
  els.svgPause.classList.toggle('hidden', paused);
  els.svgResume.classList.toggle('hidden', !paused);
  setNodeText(els.pauseLabel, paused ? 'Resume' : 'Pause');
  els.btnPauseToggle.setAttribute('aria-pressed', String(paused));

  if (activeTitle || activeUrl) {
    const subtitle = activeTitle || activeUrl;
    setNodeText(els.activeTabSubtitle, subtitle);
    els.activeTabSubtitle.title = activeUrl || subtitle;
  } else {
    setNodeText(els.activeTabSubtitle, 'Live Browser Bridge');
    els.activeTabSubtitle.title = '';
  }

  setNodeText(els.tabBadgeActivity, String(logCount));
  setNodeText(els.tabBadgeSafety, String(blockedCount));
  els.tabBadgeSafety.classList.toggle('hidden', blockedCount === 0);
  els.tabDotConnection.classList.toggle('hidden', !hasConnIssue);
}

function formatCountdownRemaining(expiresAt) {
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) return '';
  const remainingSec = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
  return `${remainingSec}s left`;
}

function computeCountdownPercent(expiresAt) {
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) return 0;
  const remaining = Math.max(0, expiresAt - Date.now());
  const windowMs = CONFIRMATION_TIMEOUT_MS || 65_000;
  return Math.max(0, Math.min(100, (remaining / windowMs) * 100));
}

function renderConfirmations(state) {
  const pending = Array.isArray(state.pendingConfirmations) ? state.pendingConfirmations : [];
  const handoffs = Array.isArray(state.pendingHandoffs) ? state.pendingHandoffs : [];
  const sig = [
    ...pending.map(
      (item) =>
        `c:${item.requestId ?? ''}:${item.expiresAt ?? ''}:${item.action ?? ''}:${item.domain ?? ''}:${item.tabId ?? ''}:${item.summary ?? ''}`
    ),
    ...handoffs.map(
      (h) =>
        `h:${h.requestId ?? ''}:${h.expiresAt ?? ''}:${h.reason ?? ''}:${h.domain ?? ''}:${h.tabId ?? ''}:${h.message ?? ''}`
    ),
  ].join('|');
  if (sig === lastConfirmSig) return;
  lastConfirmSig = sig;

  clearChildren(els.confirmBanner);
  activeCountdownEntries = [];

  if (pending.length === 0 && handoffs.length === 0) {
    els.confirmBanner.classList.add('hidden');
    stopCountdownTimer();
    return;
  }

  els.confirmBanner.classList.remove('hidden');
  const frag = document.createDocumentFragment();

  for (const h of handoffs) {
    const card = document.createElement('div');
    card.className = 'confirm-card';

    const header = document.createElement('div');
    header.className = 'confirm-header';
    const kicker = document.createElement('span');
    kicker.className = 'confirm-kicker';
    kicker.textContent = `Your Turn — Human Handoff (${String(h.reason || 'custom').toUpperCase()})`;
    const expiresAt = typeof h.expiresAt === 'number' ? h.expiresAt : 0;
    const initialText = formatCountdownRemaining(expiresAt);
    const countdown = document.createElement('span');
    countdown.className = 'confirm-countdown';
    countdown.textContent = initialText;
    header.append(kicker, countdown);

    const summary = document.createElement('div');
    summary.className = 'confirm-summary';
    summary.textContent = h.message || 'Complete the manual step, then click Continue Agent.';

    const progressTrack = document.createElement('div');
    progressTrack.className = 'confirm-progress-track';
    const progressFill = document.createElement('div');
    progressFill.className = 'confirm-progress-fill';
    const initialWidth = `${computeCountdownPercent(expiresAt).toFixed(1)}%`;
    progressFill.style.width = initialWidth;
    progressTrack.appendChild(progressFill);
    if (expiresAt > 0) {
      activeCountdownEntries.push({
        timerEl: countdown,
        barEl: progressFill,
        expiresAt,
        lastText: initialText,
        lastWidth: initialWidth,
      });
    }

    const actions = document.createElement('div');
    actions.className = 'confirm-actions';
    const btnContinue = document.createElement('button');
    btnContinue.type = 'button';
    btnContinue.className = 'btn btn-xs btn-approve';
    btnContinue.textContent = 'Continue Agent';
    btnContinue.addEventListener('click', async () => {
      btnContinue.disabled = true;
      await sendRuntimeMessage({
        type: EXT_MSG_TYPES.UI_HANDOFF_DECISION,
        requestId: h.requestId,
        resumed: true,
      });
    });
    const btnCancel = document.createElement('button');
    btnCancel.type = 'button';
    btnCancel.className = 'btn btn-xs btn-deny';
    btnCancel.textContent = 'Cancel';
    btnCancel.addEventListener('click', async () => {
      btnCancel.disabled = true;
      await sendRuntimeMessage({
        type: EXT_MSG_TYPES.UI_HANDOFF_DECISION,
        requestId: h.requestId,
        resumed: false,
      });
    });
    actions.append(btnContinue, btnCancel);
    card.append(header, summary, progressTrack, actions);
    frag.appendChild(card);
  }

  for (const item of pending) {
    const card = document.createElement('div');
    card.className = 'confirm-card';

    const header = document.createElement('div');
    header.className = 'confirm-header';

    const kicker = document.createElement('span');
    kicker.className = 'confirm-kicker';
    kicker.textContent =
      pending.length > 1
        ? `Action Approval (${pending.length} pending)`
        : 'Action Approval Required';

    const expiresAt = typeof item.expiresAt === 'number' ? item.expiresAt : 0;
    const initialText = formatCountdownRemaining(expiresAt);
    const countdown = document.createElement('span');
    countdown.className = 'confirm-countdown';
    countdown.textContent = initialText;

    header.append(kicker, countdown);

    const summary = document.createElement('div');
    summary.className = 'confirm-summary';
    summary.textContent = item.summary || `Approve ${item.action || 'sensitive action'}?`;

    const tags = document.createElement('div');
    tags.className = 'confirm-tags';
    if (item.action) {
      const actionChip = document.createElement('span');
      actionChip.className = 'chip chip-neutral mono';
      actionChip.textContent = item.action;
      tags.appendChild(actionChip);
    }
    if (item.domain) {
      const domainChip = document.createElement('span');
      domainChip.className = 'chip chip-accent mono';
      domainChip.textContent = item.domain;
      tags.appendChild(domainChip);
    }
    if (typeof item.tabId === 'number') {
      const tabChip = document.createElement('span');
      tabChip.className = 'chip chip-neutral mono';
      tabChip.textContent = `Tab #${item.tabId}`;
      tags.appendChild(tabChip);
    }

    const progressTrack = document.createElement('div');
    progressTrack.className = 'confirm-progress-track';
    const progressFill = document.createElement('div');
    progressFill.className = 'confirm-progress-fill';
    const initialWidth = `${computeCountdownPercent(expiresAt).toFixed(1)}%`;
    progressFill.style.width = initialWidth;
    progressTrack.appendChild(progressFill);

    if (expiresAt > 0) {
      activeCountdownEntries.push({
        timerEl: countdown,
        barEl: progressFill,
        expiresAt,
        lastText: initialText,
        lastWidth: initialWidth,
      });
    }

    const actions = document.createElement('div');
    actions.className = 'confirm-actions';

    const disableCardButtons = () => {
      for (const btn of actions.querySelectorAll('button')) {
        btn.disabled = true;
      }
    };

    const btnApprove = document.createElement('button');
    btnApprove.type = 'button';
    btnApprove.className = 'btn btn-xs btn-approve';
    btnApprove.textContent = 'Approve';
    btnApprove.addEventListener('click', () => {
      disableCardButtons();
      void sendConfirmDecision(item.requestId, true, false);
    });
    actions.appendChild(btnApprove);

    if (item.domain) {
      const btnTrust = document.createElement('button');
      btnTrust.type = 'button';
      btnTrust.className = 'btn btn-xs btn-trust';
      btnTrust.textContent = 'Trust Domain & Approve';
      btnTrust.addEventListener('click', () => {
        disableCardButtons();
        void sendConfirmDecision(item.requestId, true, true);
      });
      actions.appendChild(btnTrust);
    }

    const btnDeny = document.createElement('button');
    btnDeny.type = 'button';
    btnDeny.className = 'btn btn-xs btn-deny';
    btnDeny.textContent = 'Deny';
    btnDeny.addEventListener('click', () => {
      disableCardButtons();
      void sendConfirmDecision(item.requestId, false, false);
    });
    actions.appendChild(btnDeny);

    card.append(header, summary, tags, progressTrack, actions);
    frag.appendChild(card);
  }

  els.confirmBanner.appendChild(frag);
  startCountdownTimer();
}

function tickCountdowns() {
  if (activeCountdownEntries.length === 0) {
    stopCountdownTimer();
    return;
  }
  for (const item of activeCountdownEntries) {
    const nextText = formatCountdownRemaining(item.expiresAt);
    if (nextText !== item.lastText) {
      item.lastText = nextText;
      item.timerEl.textContent = nextText;
    }
    const nextWidth = `${computeCountdownPercent(item.expiresAt).toFixed(1)}%`;
    if (nextWidth !== item.lastWidth) {
      item.lastWidth = nextWidth;
      item.barEl.style.width = nextWidth;
    }
  }
}

function startCountdownTimer() {
  if (countdownIntervalId !== null || document.hidden || activeCountdownEntries.length === 0) {
    return;
  }
  countdownIntervalId = window.setInterval(tickCountdowns, 500);
}

function stopCountdownTimer() {
  if (countdownIntervalId !== null) {
    window.clearInterval(countdownIntervalId);
    countdownIntervalId = null;
  }
}

async function sendConfirmDecision(requestId, approved, trustDomain) {
  await sendRuntimeMessage({
    type: EXT_MSG_TYPES.UI_CONFIRM_DECISION,
    requestId,
    approved,
    trustDomain,
  });
}

function buildDetailsPayload(entry, batchInfo) {
  const payloadStack = document.createElement('div');
  payloadStack.className = 'log-payload-stack';

  if (batchInfo && batchInfo.stepItems.length > 0) {
    const stepsWrap = document.createElement('div');
    const stepsLabel = document.createElement('div');
    stepsLabel.className = 'payload-block-label';
    stepsLabel.textContent = batchInfo.badgeLabel
      ? `Batch Steps (${batchInfo.badgeLabel})`
      : 'Batch Steps';

    const stepsList = document.createElement('ol');
    stepsList.className = 'batch-steps-list';

    for (const step of batchInfo.stepItems) {
      const li = document.createElement('li');
      if (step.truncatedLabel) {
        li.className = 'batch-step-truncated';
        li.textContent = step.truncatedLabel;
        stepsList.appendChild(li);
        continue;
      }

      li.className = 'batch-step-row';

      const left = document.createElement('div');
      left.className = 'batch-step-left';

      const dot = document.createElement('span');
      dot.className =
        step.ok === true
          ? 'batch-step-dot ok'
          : step.ok === false
            ? 'batch-step-dot err'
            : 'batch-step-dot';

      const idx = document.createElement('span');
      idx.className = 'batch-step-idx';
      idx.textContent = `${step.index}.`;

      const act = document.createElement('span');
      act.className = 'batch-step-action';
      act.textContent = step.action;

      left.append(dot, idx, act);

      const right = document.createElement('div');
      right.className = 'batch-step-right';

      if (step.errorCode) {
        const errChip = document.createElement('span');
        errChip.className = 'chip chip-rose';
        errChip.textContent = step.errorCode;
        right.appendChild(errChip);
      }

      const stepDur = formatDuration(step.durationMs);
      if (stepDur) {
        const durSpan = document.createElement('span');
        durSpan.textContent = stepDur;
        right.appendChild(durSpan);
      }

      li.append(left, right);
      stepsList.appendChild(li);
    }

    stepsWrap.append(stepsLabel, stepsList);
    payloadStack.appendChild(stepsWrap);
  }

  const hasParams = entry.params !== undefined && entry.params !== null;
  if (hasParams) {
    const paramsWrap = document.createElement('div');
    const paramsLabel = document.createElement('div');
    paramsLabel.className = 'payload-block-label';
    paramsLabel.textContent = 'Params';
    const paramsPre = document.createElement('pre');
    paramsPre.className = 'payload-pre';
    paramsPre.textContent = formatPrettyJson(entry.params);
    paramsWrap.append(paramsLabel, paramsPre);
    payloadStack.appendChild(paramsWrap);
  }

  const hasResult = entry.resultPreview !== undefined && entry.resultPreview !== null;
  if (hasResult) {
    const resultWrap = document.createElement('div');
    const resultLabel = document.createElement('div');
    resultLabel.className = 'payload-block-label';
    resultLabel.textContent = 'Result Preview';
    const resultPre = document.createElement('pre');
    resultPre.className = 'payload-pre';
    resultPre.textContent = formatPrettyJson(entry.resultPreview);
    resultWrap.append(resultLabel, resultPre);
    payloadStack.appendChild(resultWrap);
  }

  return payloadStack;
}

function buildLogCard(entry, entryKey) {
  const isErr = entry.ok === false;
  const batchInfo = extractBatchInfo(entry);
  const deco = formatToolDecoration(entry, batchInfo);

  const card = document.createElement('article');
  card.className = `log-card${isErr ? ' is-error' : ''}`;
  card.dataset.entryKey = entryKey;

  const top = document.createElement('div');
  top.className = 'log-top';

  const topLeft = document.createElement('div');
  topLeft.className = 'log-top-left';

  const badge = document.createElement('span');
  badge.className = `chip ${isErr ? 'chip-rose' : 'chip-emerald'}`;
  badge.textContent = isErr ? entry.errorCode || 'ERROR' : 'OK';

  const tool = document.createElement('span');
  tool.className = 'log-tool';
  tool.textContent = entry.action || 'unknown';

  topLeft.append(badge, tool);

  if (deco.badgeLabel) {
    const decoChip = document.createElement('span');
    decoChip.className = `chip ${deco.badgeTone} mono`;
    decoChip.textContent = deco.badgeLabel;
    topLeft.appendChild(decoChip);
  }

  const topRight = document.createElement('div');
  topRight.className = 'log-top-right';

  const durText = formatDuration(entry.durationMs);
  if (durText) {
    const dur = document.createElement('span');
    dur.textContent = durText;
    topRight.appendChild(dur);
  }

  const time = document.createElement('span');
  time.textContent = formatTime(entry.ts);
  topRight.appendChild(time);

  top.append(topLeft, topRight);
  card.appendChild(top);

  if (deco.summaryText) {
    const summary = document.createElement('div');
    summary.className = 'log-summary';
    summary.textContent = deco.summaryText;
    card.appendChild(summary);
  }

  if (batchInfo?.flowSummary) {
    const flowEl = document.createElement('div');
    flowEl.className = 'batch-step-flow';
    flowEl.textContent = batchInfo.flowSummary;
    flowEl.title = batchInfo.flowSummary;
    card.appendChild(flowEl);
  }

  if (entry.domain || typeof entry.tabId === 'number') {
    const metaRow = document.createElement('div');
    metaRow.className = 'log-meta-row';
    if (entry.domain) {
      const dom = document.createElement('span');
      dom.className = 'chip chip-neutral mono';
      dom.textContent = entry.domain;
      metaRow.appendChild(dom);
    }
    if (typeof entry.tabId === 'number') {
      const tab = document.createElement('span');
      tab.className = 'chip chip-neutral mono';
      tab.textContent = `Tab #${entry.tabId}`;
      metaRow.appendChild(tab);
    }
    card.appendChild(metaRow);
  }

  const hasParams = entry.params !== undefined && entry.params !== null;
  const hasResult = entry.resultPreview !== undefined && entry.resultPreview !== null;
  const hasSteps = Boolean(batchInfo && batchInfo.stepItems.length > 0);

  if (hasParams || hasResult || hasSteps) {
    const details = document.createElement('details');
    details.className = 'log-details';

    const detailsSummary = document.createElement('summary');
    detailsSummary.textContent = hasSteps ? 'Steps, Params & Result' : 'Params & Result';
    details.appendChild(detailsSummary);

    // Lazily serialize & build JSON/step payload ONLY when expanded
    let payloadRendered = false;
    const ensurePayload = () => {
      if (payloadRendered) return;
      payloadRendered = true;
      details.appendChild(buildDetailsPayload(entry, batchInfo));
    };

    if (expandedLogIds.has(entryKey)) {
      details.open = true;
      ensurePayload();
    }

    details.addEventListener('toggle', () => {
      if (details.open) {
        expandedLogIds.add(entryKey);
        ensurePayload();
      } else {
        expandedLogIds.delete(entryKey);
      }
    });

    card.appendChild(details);
  }

  return card;
}

function entryMatchesQuery(entry, query) {
  const parts = [entry.action, entry.domain, entry.summary, entry.errorCode];
  if (entry.action === BATCH_ACTION) {
    const steps = Array.isArray(entry.params?.steps) ? entry.params.steps : [];
    for (const step of steps) {
      if (step && typeof step === 'object' && typeof step.action === 'string') {
        parts.push(step.action);
      }
    }
  }
  return parts.filter(Boolean).join(' ').toLowerCase().includes(query);
}

function renderActivity(state) {
  const rawLogs = Array.isArray(state.actionLog) ? state.actionLog : [];
  const query = els.activitySearch.value.trim().toLowerCase();
  const errorsOnly = Boolean(els.activityErrorsOnly.checked);

  const first = rawLogs[0];
  const last = rawLogs[rawLogs.length - 1];
  const sig = `${rawLogs.length}|${first?.id ?? ''}:${first?.ts ?? ''}:${first?.ok ?? ''}|${last?.id ?? ''}:${last?.ts ?? ''}||${query}||${errorsOnly ? 1 : 0}`;
  if (sig === lastActivitySig) return;
  lastActivitySig = sig;

  const allLogs = sortLogsNewestFirst(rawLogs);

  // Prune evicted entries from DOM card cache & expanded state set
  const presentKeys = new Set();
  for (let i = 0; i < allLogs.length; i++) {
    presentKeys.add(getEntryKey(allLogs[i], i));
  }
  for (const cachedKey of logCardCache.keys()) {
    if (!presentKeys.has(cachedKey)) {
      logCardCache.delete(cachedKey);
      expandedLogIds.delete(cachedKey);
    }
  }

  const filtered = [];
  for (let i = 0; i < allLogs.length; i++) {
    const entry = allLogs[i];
    if (errorsOnly && entry.ok !== false) continue;
    if (query && !entryMatchesQuery(entry, query)) continue;
    filtered.push({ entry, key: getEntryKey(entry, i) });
  }

  if (query || errorsOnly) {
    setNodeText(
      els.activityShowingLabel,
      `Showing ${filtered.length} of ${allLogs.length} actions`
    );
  } else {
    setNodeText(
      els.activityShowingLabel,
      allLogs.length === 1 ? '1 recorded action' : `${allLogs.length} recorded actions`
    );
  }

  els.btnClearLogs.disabled = allLogs.length === 0;

  if (filtered.length === 0) {
    clearChildren(els.activityTimeline);
    els.activityEmpty.classList.remove('hidden');
    if (allLogs.length === 0) {
      setNodeText(els.activityEmptyTitle, 'No browser actions recorded yet');
      setNodeText(
        els.activityEmptyDesc,
        'Live tool calls from Antigravity will stream here with timing, parameters, and results.'
      );
    } else {
      setNodeText(els.activityEmptyTitle, 'No matching actions');
      setNodeText(
        els.activityEmptyDesc,
        'Try clearing your search query or disabling the Errors only filter.'
      );
    }
    return;
  }

  els.activityEmpty.classList.add('hidden');

  // Fast initial mount path via single DocumentFragment
  if (els.activityTimeline.childElementCount === 0) {
    const frag = document.createDocumentFragment();
    for (const { entry, key } of filtered) {
      let card = logCardCache.get(key);
      if (!card) {
        card = buildLogCard(entry, key);
        logCardCache.set(key, card);
      }
      frag.appendChild(card);
    }
    els.activityTimeline.appendChild(frag);
    return;
  }

  // Keyed in-place reconciliation: preserves open <details>, focus, scroll, and skips untouched cards
  const visibleKeys = new Set(filtered.map((item) => item.key));
  let child = els.activityTimeline.firstElementChild;
  while (child) {
    const next = child.nextElementSibling;
    const childKey = child.dataset?.entryKey || '';
    if (!visibleKeys.has(childKey)) {
      els.activityTimeline.removeChild(child);
    }
    child = next;
  }

  for (let i = 0; i < filtered.length; i++) {
    const { entry, key } = filtered[i];
    let card = logCardCache.get(key);
    if (!card) {
      card = buildLogCard(entry, key);
      logCardCache.set(key, card);
    }
    const currentAtIndex = els.activityTimeline.children[i] || null;
    if (currentAtIndex !== card) {
      els.activityTimeline.insertBefore(card, currentAtIndex);
    }
  }
}

function renderDomainList(listEl, emptyEl, countEl, items, onRemove) {
  const safeItems = Array.isArray(items) ? items : [];
  setNodeText(countEl, String(safeItems.length));
  clearChildren(listEl);

  if (safeItems.length === 0) {
    emptyEl.classList.remove('hidden');
    return;
  }

  emptyEl.classList.add('hidden');
  const frag = document.createDocumentFragment();

  for (const pattern of safeItems) {
    const li = document.createElement('li');
    li.className = 'domain-item';

    const span = document.createElement('span');
    span.className = 'domain-pattern';
    span.textContent = pattern;
    span.title = pattern;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn-remove';
    btn.textContent = 'Remove';
    btn.setAttribute('aria-label', `Remove ${pattern}`);
    btn.addEventListener('click', () => onRemove(pattern));

    li.append(span, btn);
    frag.appendChild(li);
  }

  listEl.appendChild(frag);
}

function renderSafety(state) {
  const settings = state.settings || {};
  const confirmSensitive = Boolean(settings.confirmSensitive);
  const autoGroupTabs = settings.autoGroupTabs !== false;
  const collapseAntigravityGroup = Boolean(settings.collapseAntigravityGroup);
  const lendOnly = Boolean(settings.lendOnly);
  const showOverlay = settings.showOverlay !== false;

  const settingsSig = `${confirmSensitive ? 1 : 0}|${autoGroupTabs ? 1 : 0}|${collapseAntigravityGroup ? 1 : 0}|${lendOnly ? 1 : 0}|${showOverlay ? 1 : 0}`;
  if (settingsSig !== lastSafetySettingsSig) {
    lastSafetySettingsSig = settingsSig;
    els.toggleConfirmSensitive.checked = confirmSensitive;
    els.toggleAutoGroup.checked = autoGroupTabs;
    if (els.toggleCollapseGroup) els.toggleCollapseGroup.checked = collapseAntigravityGroup;
    if (els.toggleLendOnly) els.toggleLendOnly.checked = lendOnly;
    els.toggleShowOverlay.checked = showOverlay;
  }

  const blockedDomains = Array.isArray(state.blockedDomains) ? state.blockedDomains : [];
  const blockedSig = blockedDomains.join('\0');
  if (blockedSig !== lastBlockedSig) {
    lastBlockedSig = blockedSig;
    renderDomainList(
      els.blockedList,
      els.blockedEmpty,
      els.blockedCount,
      blockedDomains,
      async (pattern) => {
        await sendRuntimeMessage({
          type: EXT_MSG_TYPES.UI_UNBLOCK_DOMAIN,
          pattern,
        });
      }
    );
  }

  const trustedDomains = Array.isArray(state.trustedDomains) ? state.trustedDomains : [];
  const trustedSig = trustedDomains.join('\0');
  if (trustedSig !== lastTrustedSig) {
    lastTrustedSig = trustedSig;
    renderDomainList(
      els.trustedList,
      els.trustedEmpty,
      els.trustedCount,
      trustedDomains,
      async (pattern) => {
        const current = Array.isArray(uiState?.trustedDomains) ? uiState.trustedDomains : [];
        const next = current.filter((d) => d !== pattern);
        await sendRuntimeMessage({
          type: EXT_MSG_TYPES.UI_UPDATE_SETTINGS,
          trustedDomains: next,
        });
      }
    );
  }
}

function renderConnection(state) {
  const status = STATUS_LABELS[state.connectionStatus] ? state.connectionStatus : 'disconnected';
  const host = typeof state.host === 'string' && state.host ? state.host : DEFAULT_HOST;
  const useTls = Boolean(state.useTls);
  const isTailscale = Boolean(state.isTailscale);
  const port = typeof state.port === 'number' && state.port > 0 ? state.port : DEFAULT_PORT;
  const configSource = state.configSource || 'none';
  const hasToken = Boolean(state.hasToken);
  const tokenPreview = hasToken ? state.tokenPreview || 'Configured' : 'Not set';
  const groupText =
    typeof state.controlledGroupId === 'number' ? `Group #${state.controlledGroupId}` : 'None';
  const lastError = typeof state.lastError === 'string' ? state.lastError.trim() : '';

  const sig = `${status}|${host}|${useTls ? 1 : 0}|${isTailscale ? 1 : 0}|${port}|${configSource}|${hasToken ? 1 : 0}|${tokenPreview}|${groupText}|${lastError}`;
  if (sig === lastConnectionSig) return;
  lastConnectionSig = sig;

  const scheme = useTls ? 'wss' : 'ws';
  setNodeText(els.connStatusValue, `${STATUS_LABELS[status]}${isTailscale ? ' (Tailscale)' : ''}`);
  setNodeText(els.connEndpointValue, `${scheme}://${host}:${port}/ws`);
  setNodeText(els.connSourceValue, CONFIG_SOURCE_LABELS[configSource] || 'Not configured');
  setNodeText(els.connTokenPreview, tokenPreview);
  setNodeText(els.connGroupValue, groupText);

  if (els.inputHost && !hostInputDirty && document.activeElement !== els.inputHost) {
    els.inputHost.value = host;
  }
  if (!portInputDirty && document.activeElement !== els.inputPort) {
    els.inputPort.value = String(port);
  }
  if (els.toggleUseTls) {
    els.toggleUseTls.checked = useTls;
  }

  if (status === 'auth_error') {
    els.connErrorBanner.classList.remove('hidden');
    setNodeText(els.connErrorTitle, 'Authentication Rejected (4001)');
    setNodeText(
      els.connErrorBody,
      lastError || 'The bridge daemon rejected the auth token sent by this extension.'
    );
    setNodeText(
      els.connErrorHint,
      'Run scripts/install.sh from the antigravity-chrome repo, reload the extension in chrome://extensions, or paste the matching token from ~/.antigravity-chrome/config.json below.'
    );
  } else if (configSource === 'none' && !hasToken) {
    els.connErrorBanner.classList.remove('hidden');
    setNodeText(els.connErrorTitle, 'Bridge Token Not Provisioned');
    setNodeText(
      els.connErrorBody,
      lastError || 'extension/config.local.json was not found and no manual token is saved.'
    );
    setNodeText(
      els.connErrorHint,
      'Run scripts/install.sh and reload this extension, or paste your token from ~/.antigravity-chrome/config.json below.'
    );
  } else if (lastError) {
    els.connErrorBanner.classList.remove('hidden');
    setNodeText(
      els.connErrorTitle,
      status === 'disconnected' ? 'Bridge Disconnected' : 'Connection Notice'
    );
    setNodeText(els.connErrorBody, lastError);
    setNodeText(
      els.connErrorHint,
      'Ensure Antigravity has invoked a chrome_* tool (or run node scripts/doctor.mjs), then click Reconnect Now.'
    );
  } else {
    els.connErrorBanner.classList.add('hidden');
  }
}

function flushRender() {
  rafId = null;
  if (isClosing || !pendingState) return;
  const state = pendingState;
  pendingState = null;
  uiState = state;

  renderTopBar(state);
  renderConfirmations(state);
  renderPendingDialog(state);
  dirtyPanels.add('activity');
  dirtyPanels.add('safety');
  dirtyPanels.add('connection');
  renderActivePanel(state);
}

function scheduleStateApply(state) {
  if (!state || isClosing) return;
  pendingState = state;
  if (rafId !== null) return;
  if (typeof window.requestAnimationFrame === 'function') {
    rafId = window.requestAnimationFrame(flushRender);
  } else {
    flushRender();
  }
}

function scheduleActivityFilterRender() {
  if (!uiState || isClosing) return;
  if (searchRafId !== null) return;
  const run = () => {
    searchRafId = null;
    if (uiState && activeTab === 'activity' && !isClosing) {
      dirtyPanels.delete('activity');
      renderActivity(uiState);
    }
  };
  if (typeof window.requestAnimationFrame === 'function') {
    searchRafId = window.requestAnimationFrame(run);
  } else {
    run();
  }
}

function connectUiPort() {
  if (isClosing) return;
  if (portReconnectTimer !== null) {
    window.clearTimeout(portReconnectTimer);
    portReconnectTimer = null;
  }
  try {
    const port = chrome.runtime.connect({ name: 'ui' });
    uiPort = port;

    port.onMessage.addListener((msg) => {
      if (msg?.type === EXT_MSG_TYPES.UI_STATE_PUSH) {
        const snap = extractStateSnapshot(msg.state ?? msg.payload ?? msg.data ?? msg);
        if (snap) {
          scheduleStateApply(snap);
        }
      }
    });

    port.onDisconnect.addListener(() => {
      if (uiPort === port) {
        uiPort = null;
      }
      if (isClosing) return;
      portReconnectTimer = window.setTimeout(() => {
        portReconnectTimer = null;
        if (isClosing) return;
        connectUiPort();
      }, 1000);
    });
  } catch (err) {
    console.warn('[antigravity-chrome/sidepanel] Failed to connect UI port:', err);
  }
}

function cleanup() {
  if (isClosing) return;
  isClosing = true;
  stopCountdownTimer();
  activeCountdownEntries = [];
  if (rafId !== null) {
    window.cancelAnimationFrame(rafId);
    rafId = null;
  }
  if (searchRafId !== null) {
    window.cancelAnimationFrame(searchRafId);
    searchRafId = null;
  }
  if (portReconnectTimer !== null) {
    window.clearTimeout(portReconnectTimer);
    portReconnectTimer = null;
  }
  if (feedbackTimerId !== null) {
    window.clearTimeout(feedbackTimerId);
    feedbackTimerId = null;
  }
  if (replayFeedbackTimerId !== null) {
    window.clearTimeout(replayFeedbackTimerId);
    replayFeedbackTimerId = null;
  }
  if (uiPort) {
    try {
      uiPort.disconnect();
    } catch {
      // Ignore
    }
    uiPort = null;
  }
}

function bindEvents() {
  // Tab switching + keyboard arrow navigation
  for (let i = 0; i < els.tabButtons.length; i++) {
    const btn = els.tabButtons[i];
    btn.addEventListener('click', () => {
      if (btn.dataset.tab) {
        selectTab(btn.dataset.tab);
      }
    });
    btn.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault();
        const dir = e.key === 'ArrowRight' ? 1 : -1;
        const nextIdx = (i + dir + els.tabButtons.length) % els.tabButtons.length;
        const nextBtn = els.tabButtons[nextIdx];
        if (nextBtn?.dataset.tab) {
          selectTab(nextBtn.dataset.tab);
          nextBtn.focus();
        }
      }
    });
  }

  // Top bar pause & stop
  els.btnPauseToggle.addEventListener('click', async () => {
    const nextPaused = !Boolean(uiState?.paused);
    await sendRuntimeMessage({
      type: EXT_MSG_TYPES.UI_SET_PAUSED,
      paused: nextPaused,
    });
  });

  els.btnEmergencyStop.addEventListener('click', async () => {
    await sendRuntimeMessage({
      type: EXT_MSG_TYPES.UI_EMERGENCY_STOP,
    });
  });

  // Session Replay bar controls
  els.btnReplayToggle.addEventListener('click', async () => {
    const isRecording = Boolean(uiState?.replay?.recording);
    await sendRuntimeMessage({
      type: EXT_MSG_TYPES.UI_REPLAY_ACTION,
      action: isRecording ? 'stop' : 'start',
    });
  });

  els.btnReplayExport.addEventListener('click', async () => {
    if (replayExportBusy) return;
    replayExportBusy = true;
    lastReplaySig = '';
    if (uiState) renderReplayBar(uiState);
    try {
      const resp = await sendRuntimeMessage({
        type: EXT_MSG_TYPES.UI_REPLAY_ACTION,
        action: 'export',
        format: 'html',
      });
      const html = resp?.html ?? resp?.data?.html ?? resp?.result?.html;
      const filename =
        resp?.filename ?? resp?.data?.filename ?? resp?.result?.filename ?? '';
      if (typeof html === 'string' && html.length > 0) {
        const downloadedName = triggerHtmlDownload(html, filename);
        showReplayFeedback(`Downloaded ${downloadedName}`);
      } else {
        showReplayFeedback(
          resp?.error?.message || 'No replay frames available to export.',
          true
        );
      }
    } finally {
      replayExportBusy = false;
      lastReplaySig = '';
      if (uiState && activeTab === 'activity') renderReplayBar(uiState);
    }
  });

  els.btnReplayClear.addEventListener('click', async () => {
    await sendRuntimeMessage({
      type: EXT_MSG_TYPES.UI_REPLAY_ACTION,
      action: 'clear',
    });
    showReplayFeedback('Cleared replay frames.');
  });

  // Activity filters & clear
  els.activitySearch.addEventListener('input', () => {
    scheduleActivityFilterRender();
  });

  els.activityErrorsOnly.addEventListener('change', () => {
    scheduleActivityFilterRender();
  });

  els.btnClearLogs.addEventListener('click', async () => {
    expandedLogIds.clear();
    logCardCache.clear();
    lastActivitySig = '';
    await sendRuntimeMessage({
      type: EXT_MSG_TYPES.UI_CLEAR_LOGS,
    });
  });

  // Safety switches
  els.toggleConfirmSensitive.addEventListener('change', async () => {
    await sendRuntimeMessage({
      type: EXT_MSG_TYPES.UI_UPDATE_SETTINGS,
      confirmSensitive: els.toggleConfirmSensitive.checked,
    });
  });

  els.toggleAutoGroup.addEventListener('change', async () => {
    await sendRuntimeMessage({
      type: EXT_MSG_TYPES.UI_UPDATE_SETTINGS,
      autoGroupTabs: els.toggleAutoGroup.checked,
    });
  });

  if (els.toggleCollapseGroup) {
    els.toggleCollapseGroup.addEventListener('change', async () => {
      await sendRuntimeMessage({
        type: EXT_MSG_TYPES.UI_UPDATE_SETTINGS,
        collapseAntigravityGroup: els.toggleCollapseGroup.checked,
      });
    });
  }

  if (els.toggleLendOnly) {
    els.toggleLendOnly.addEventListener('change', async () => {
      await sendRuntimeMessage({
        type: EXT_MSG_TYPES.UI_UPDATE_SETTINGS,
        lendOnly: els.toggleLendOnly.checked,
      });
    });
  }

  els.toggleShowOverlay.addEventListener('change', async () => {
    await sendRuntimeMessage({
      type: EXT_MSG_TYPES.UI_UPDATE_SETTINGS,
      showOverlay: els.toggleShowOverlay.checked,
    });
  });

  // Blocked domains form
  els.formBlockDomain.addEventListener('submit', async (e) => {
    e.preventDefault();
    const pattern = normalizeDomainInput(els.inputBlockDomain.value);
    if (!pattern) return;
    els.inputBlockDomain.value = '';
    await sendRuntimeMessage({
      type: EXT_MSG_TYPES.UI_BLOCK_DOMAIN,
      pattern,
    });
  });

  // Trusted domains form
  els.formTrustDomain.addEventListener('submit', async (e) => {
    e.preventDefault();
    const pattern = normalizeDomainInput(els.inputTrustDomain.value);
    if (!pattern) return;
    els.inputTrustDomain.value = '';
    const existing = Array.isArray(uiState?.trustedDomains) ? uiState.trustedDomains : [];
    const next = existing.includes(pattern) ? existing : [...existing, pattern];
    await sendRuntimeMessage({
      type: EXT_MSG_TYPES.UI_UPDATE_SETTINGS,
      trustedDomains: next,
    });
  });

  // Connection controls
  els.btnReconnectNow.addEventListener('click', async () => {
    await sendRuntimeMessage({
      type: EXT_MSG_TYPES.UI_RECONNECT,
    });
    showConnectionFeedback('Reconnect requested.');
  });

  if (els.inputHost) {
    els.inputHost.addEventListener('input', () => {
      hostInputDirty = true;
    });
  }

  els.inputPort.addEventListener('input', () => {
    portInputDirty = true;
  });

  els.btnToggleTokenVis.addEventListener('click', () => {
    const isPassword = els.inputToken.type === 'password';
    els.inputToken.type = isPassword ? 'text' : 'password';
    els.btnToggleTokenVis.textContent = isPassword ? 'Hide' : 'Show';
    els.btnToggleTokenVis.setAttribute('aria-label', isPassword ? 'Hide token' : 'Show token');
    els.btnToggleTokenVis.setAttribute('aria-pressed', String(isPassword));
  });

  els.formConnection.addEventListener('submit', async (e) => {
    e.preventDefault();
    const hostVal = els.inputHost ? els.inputHost.value.trim() || DEFAULT_HOST : DEFAULT_HOST;
    if (!isValidBridgeHost(hostVal)) {
      showConnectionFeedback('Host must be an IP (127.0.0.1, 100.x.y.z) or hostname (no ws:// prefix).', true);
      return;
    }
    const portVal = Number(els.inputPort.value);
    if (!Number.isInteger(portVal) || portVal < 1 || portVal > 65535) {
      showConnectionFeedback('Port must be an integer between 1 and 65535.', true);
      return;
    }

    const tokenVal = els.inputToken.value.trim();
    const payload = {
      type: EXT_MSG_TYPES.UI_UPDATE_CONNECTION,
      host: hostVal,
      useTls: els.toggleUseTls ? Boolean(els.toggleUseTls.checked) : false,
      port: portVal,
      useLocalConfig: false,
    };
    if (tokenVal.length > 0) {
      payload.token = tokenVal;
    }

    await sendRuntimeMessage(payload);
    hostInputDirty = false;
    portInputDirty = false;
    els.inputToken.value = '';
    els.inputToken.type = 'password';
    els.btnToggleTokenVis.textContent = 'Show';
    els.btnToggleTokenVis.setAttribute('aria-pressed', 'false');
    showConnectionFeedback('Saved connection settings and reconnecting...');
  });

  els.btnUseLocalConfig.addEventListener('click', async () => {
    hostInputDirty = false;
    portInputDirty = false;
    els.inputToken.value = '';
    await sendRuntimeMessage({
      type: EXT_MSG_TYPES.UI_UPDATE_CONNECTION,
      useLocalConfig: true,
    });
    showConnectionFeedback('Switched to extension/config.local.json and reconnecting...');
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stopCountdownTimer();
    } else if (activeCountdownEntries.length > 0) {
      tickCountdowns();
      startCountdownTimer();
    }
  });

  window.addEventListener('pagehide', cleanup);
  window.addEventListener('unload', cleanup);
}

async function init() {
  bindEvents();
  connectUiPort();
  await sendRuntimeMessage({ type: EXT_MSG_TYPES.UI_GET_STATE });
}

init();
