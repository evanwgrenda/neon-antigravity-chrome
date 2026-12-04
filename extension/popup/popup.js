import {
  DEFAULT_HOST,
  DEFAULT_PORT,
  EXT_MSG_TYPES,
  TOOL_NAMES,
  extractHostname,
  findBlockedDomainMatch,
  isRestrictedUrl,
  matchesDomainPattern,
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
  storage: 'Manual override',
  none: 'Not configured',
});

/** @type {any} */
let uiState = null;
/** @type {any} */
let pendingState = null;
/** @type {number | null} */
let rafId = null;
/** @type {chrome.tabs.Tab | null} */
let currentTab = null;
/** @type {number | null} */
let currentWindowId = null;
/** @type {chrome.runtime.Port | null} */
let uiPort = null;
/** @type {number | null} */
let countdownIntervalId = null;
/** @type {number | null} */
let portReconnectTimer = null;
let isClosing = false;

/** @type {Array<{ el: HTMLElement, expiresAt: number, lastText: string }>} */
let activeCountdownTimers = [];

// Per-section render signatures to skip redundant DOM rebuilds during rapid UI_STATE_PUSH bursts
let lastStatusSig = '';
let lastConfirmSig = '';
let lastDialogSig = '';
let lastDomainSig = '';
let lastActivitySig = '';
let lastFooterSig = '';

const els = {
  statusPill: document.getElementById('status-pill'),
  statusLabel: document.getElementById('status-label'),
  pausedChip: document.getElementById('paused-chip'),
  btnOpenSidePanel: document.getElementById('btn-open-sidepanel'),
  confirmationsSection: document.getElementById('confirmations-section'),
  dialogStrip: document.getElementById('dialog-strip'),
  dialogText: document.getElementById('dialog-text'),
  btnPauseToggle: document.getElementById('btn-pause-toggle'),
  svgPause: document.getElementById('svg-pause'),
  svgResume: document.getElementById('svg-resume'),
  pauseLabel: document.getElementById('pause-label'),
  btnEmergencyStop: document.getElementById('btn-emergency-stop'),
  currentDomain: document.getElementById('current-domain'),
  domainBadge: document.getElementById('domain-badge'),
  domainHint: document.getElementById('domain-hint'),
  btnLendToggle: document.getElementById('btn-lend-toggle'),
  btnDomainToggle: document.getElementById('btn-domain-toggle'),
  activityCount: document.getElementById('activity-count'),
  activityList: document.getElementById('activity-list'),
  activityEmpty: document.getElementById('activity-empty'),
  errorStrip: document.getElementById('error-strip'),
  errorText: document.getElementById('error-text'),
  footerPort: document.getElementById('footer-port'),
  footerSource: document.getElementById('footer-source'),
  btnReconnect: document.getElementById('btn-reconnect'),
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
    console.warn('[antigravity-chrome/popup] sendMessage failed:', err);
    return null;
  }
}

function formatDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatCountdown(expiresAt) {
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) return '';
  const remainingSec = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
  return `${remainingSec}s`;
}

function isAlreadyNewestFirst(actionLog) {
  for (let i = 1; i < actionLog.length; i++) {
    const prevTs = typeof actionLog[i - 1]?.ts === 'number' ? actionLog[i - 1].ts : 0;
    const currTs = typeof actionLog[i]?.ts === 'number' ? actionLog[i].ts : 0;
    if (currTs > prevTs) return false;
  }
  return true;
}

function getRecentLogs(actionLog, limit = 5) {
  if (!Array.isArray(actionLog) || actionLog.length === 0) return [];
  if (isAlreadyNewestFirst(actionLog)) {
    return actionLog.slice(0, limit);
  }
  return actionLog
    .map((entry, idx) => ({ entry, idx }))
    .sort((a, b) => {
      const ta = typeof a.entry?.ts === 'number' ? a.entry.ts : 0;
      const tb = typeof b.entry?.ts === 'number' ? b.entry.ts : 0;
      if (tb !== ta) return tb - ta;
      return a.idx - b.idx;
    })
    .slice(0, limit)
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

  const actions = [];
  const sourceSteps = resSteps.length > 0 ? resSteps : paramsSteps;
  for (const step of sourceSteps) {
    if (actions.length >= 4) break;
    if (step && typeof step === 'object' && typeof step.action === 'string') {
      actions.push(shortActionName(step.action));
    }
  }
  const remaining = Math.max(0, totalSteps - actions.length);
  const flowSummary =
    actions.length > 0
      ? `${actions.join(' → ')}${remaining > 0 ? ` (+${remaining})` : ''}`
      : '';

  return {
    totalSteps,
    completedSteps,
    failedSteps,
    badgeLabel,
    flowSummary,
  };
}

function formatToolDecoration(entry, batchInfo) {
  const action = entry?.action || '';
  const params = entry?.params && typeof entry.params === 'object' ? entry.params : {};
  const res = entry?.resultPreview && typeof entry.resultPreview === 'object' ? entry.resultPreview : {};
  const isErr = entry?.ok === false;

  if (batchInfo) {
    let summaryText = '';
    if (batchInfo.flowSummary) {
      summaryText = batchInfo.flowSummary;
    } else if (entry.summary && entry.summary !== BATCH_ACTION) {
      summaryText = entry.summary;
    } else if (batchInfo.totalSteps > 0) {
      summaryText = `Batch (${batchInfo.badgeLabel})${entry.domain ? ` on ${entry.domain}` : ''}`;
    }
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
  const summaryText =
    rawSummary && rawSummary !== action
      ? rawSummary
      : fallbackSummary || (entry?.errorCode ? `Error: ${entry.errorCode}` : entry?.domain || 'Completed');

  return { badgeLabel, badgeTone, summaryText };
}

function setNodeText(node, text) {
  if (node && node.textContent !== text) {
    node.textContent = text;
  }
}

function clearChildren(node) {
  while (node && node.firstChild) {
    node.removeChild(node.firstChild);
  }
}

function renderStatus(state) {
  const status = STATUS_LABELS[state.connectionStatus] ? state.connectionStatus : 'disconnected';
  const paused = Boolean(state.paused);
  const sig = `${status}|${paused ? 1 : 0}`;
  if (sig === lastStatusSig) return;
  lastStatusSig = sig;

  els.statusPill.className = `status-pill status-${status}`;
  setNodeText(els.statusLabel, STATUS_LABELS[status]);

  els.pausedChip.classList.toggle('hidden', !paused);
  els.btnPauseToggle.classList.toggle('is-paused', paused);
  els.svgPause.classList.toggle('hidden', paused);
  els.svgResume.classList.toggle('hidden', !paused);
  setNodeText(els.pauseLabel, paused ? 'Resume' : 'Pause');
  els.btnPauseToggle.setAttribute('aria-pressed', String(paused));
}

function renderConfirmations(state) {
  const pending = Array.isArray(state.pendingConfirmations) ? state.pendingConfirmations : [];
  const handoffs = Array.isArray(state.pendingHandoffs) ? state.pendingHandoffs : [];
  const sig = [
    ...pending.map((i) => `c:${i.requestId ?? ''}:${i.expiresAt ?? ''}`),
    ...handoffs.map((h) => `h:${h.requestId ?? ''}:${h.expiresAt ?? ''}`),
  ].join('|');
  if (sig === lastConfirmSig) return;
  lastConfirmSig = sig;

  clearChildren(els.confirmationsSection);
  activeCountdownTimers = [];

  if (pending.length === 0 && handoffs.length === 0) {
    els.confirmationsSection.classList.add('hidden');
    stopCountdownTimer();
    return;
  }

  els.confirmationsSection.classList.remove('hidden');
  const frag = document.createDocumentFragment();

  for (const h of handoffs) {
    const card = document.createElement('div');
    card.className = 'confirm-card';
    const head = document.createElement('div');
    head.className = 'confirm-head';
    const title = document.createElement('span');
    title.className = 'confirm-title';
    title.textContent = `Your Turn (${String(h.reason || 'handoff').toUpperCase()})`;
    const timer = document.createElement('span');
    timer.className = 'confirm-timer';
    const expiresAt = typeof h.expiresAt === 'number' ? h.expiresAt : 0;
    const initTxt = formatCountdownRemaining(expiresAt);
    timer.textContent = initTxt;
    if (expiresAt > 0) {
      activeCountdownTimers.push({ el: timer, expiresAt, lastText: initTxt });
    }
    head.append(title, timer);

    const summary = document.createElement('div');
    summary.className = 'confirm-summary';
    summary.textContent = h.message || 'Complete the manual step, then click Continue.';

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
    card.append(head, summary, actions);
    frag.appendChild(card);
  }

  for (const item of pending) {
    const card = document.createElement('div');
    card.className = 'confirm-alert';

    const head = document.createElement('div');
    head.className = 'confirm-head';

    const title = document.createElement('span');
    title.className = 'confirm-title';
    title.textContent = 'Confirmation Required';

    const timer = document.createElement('span');
    timer.className = 'confirm-timer';
    const expiresAt = typeof item.expiresAt === 'number' ? item.expiresAt : 0;
    const initialCountdown = formatCountdown(expiresAt);
    timer.textContent = initialCountdown;
    if (expiresAt > 0) {
      activeCountdownTimers.push({ el: timer, expiresAt, lastText: initialCountdown });
    }

    head.append(title, timer);

    const summary = document.createElement('div');
    summary.className = 'confirm-summary';
    summary.textContent = item.summary || `Approve ${item.action || 'action'}?`;

    const meta = document.createElement('div');
    meta.className = 'confirm-meta';
    if (item.action) {
      const actionChip = document.createElement('span');
      actionChip.className = 'chip chip-neutral mono';
      actionChip.textContent = item.action;
      meta.appendChild(actionChip);
    }
    if (item.domain) {
      const domainChip = document.createElement('span');
      domainChip.className = 'chip chip-accent mono';
      domainChip.textContent = item.domain;
      meta.appendChild(domainChip);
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

    const btnDeny = document.createElement('button');
    btnDeny.type = 'button';
    btnDeny.className = 'btn btn-xs btn-deny';
    btnDeny.textContent = 'Deny';
    btnDeny.addEventListener('click', () => {
      disableCardButtons();
      void sendConfirmDecision(item.requestId, false, false);
    });

    actions.append(btnApprove);

    if (item.domain) {
      const btnTrust = document.createElement('button');
      btnTrust.type = 'button';
      btnTrust.className = 'btn btn-xs btn-trust';
      btnTrust.textContent = 'Trust Domain';
      btnTrust.addEventListener('click', () => {
        disableCardButtons();
        void sendConfirmDecision(item.requestId, true, true);
      });
      actions.appendChild(btnTrust);
    }

    actions.append(btnDeny);
    card.append(head, summary, meta, actions);
    frag.appendChild(card);
  }

  els.confirmationsSection.appendChild(frag);
  startCountdownTimer();
}

function tickCountdowns() {
  if (activeCountdownTimers.length === 0) {
    stopCountdownTimer();
    return;
  }
  for (const entry of activeCountdownTimers) {
    const nextText = formatCountdown(entry.expiresAt);
    if (nextText !== entry.lastText) {
      entry.lastText = nextText;
      entry.el.textContent = nextText;
    }
  }
}

function startCountdownTimer() {
  if (countdownIntervalId !== null || document.hidden || activeCountdownTimers.length === 0) return;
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

function renderPendingDialog(state) {
  const dlg = state?.pendingDialog;
  const sig =
    dlg && typeof dlg === 'object'
      ? `${dlg.tabId ?? ''}|${dlg.type ?? ''}|${dlg.message ?? ''}|${dlg.url ?? ''}`
      : '';
  if (sig === lastDialogSig) return;
  lastDialogSig = sig;

  if (!sig) {
    els.dialogStrip.classList.add('hidden');
    setNodeText(els.dialogText, '');
    els.dialogStrip.title = '';
    return;
  }

  const dialogType = typeof dlg.type === 'string' && dlg.type ? dlg.type : 'dialog';
  const rawMsg = typeof dlg.message === 'string' ? dlg.message.trim() : '';
  const msgPreview = rawMsg.length > 110 ? `${rawMsg.slice(0, 107)}...` : rawMsg;
  const display = msgPreview
    ? `Browser dialog open (${dialogType}): "${msgPreview}"`
    : `Browser dialog open (${dialogType})`;

  setNodeText(els.dialogText, display);
  const host = dlg.url ? extractHostname(dlg.url) : '';
  els.dialogStrip.title = [
    `Browser ${dialogType} dialog`,
    rawMsg ? `Message: ${rawMsg}` : '',
    host ? `Page: ${host}` : '',
    typeof dlg.tabId === 'number' ? `Tab #${dlg.tabId}` : '',
  ]
    .filter(Boolean)
    .join('\n');
  els.dialogStrip.classList.remove('hidden');
}

function syncCurrentTabFromState(state) {
  const active = state?.activeTab;
  if (!active || typeof active.url !== 'string' || !active.url) return;
  // Passively keep active tab URL fresh during navigations without extra chrome.tabs.query calls
  if (!currentTab) {
    currentTab = { id: active.tabId, url: active.url, title: active.title };
  } else if (typeof active.tabId === 'number' && active.tabId === currentTab.id && active.url !== currentTab.url) {
    currentTab = { ...currentTab, url: active.url, title: active.title ?? currentTab.title };
  }
}

function renderCurrentDomain(state) {
  syncCurrentTabFromState(state);
  const url = currentTab?.url || '';
  const blockedDomains = Array.isArray(state?.blockedDomains) ? state.blockedDomains : [];
  const trustedDomains = Array.isArray(state?.trustedDomains) ? state.trustedDomains : [];

  const matchedBlock = url && !isRestrictedUrl(url) ? findBlockedDomainMatch(url, blockedDomains) : null;
  const isTrusted =
    url && !isRestrictedUrl(url) && !matchedBlock
      ? trustedDomains.some((pattern) => matchesDomainPattern(url, pattern))
      : false;

  const sig = `${url}|${matchedBlock || ''}|${isTrusted ? 1 : 0}`;
  if (sig === lastDomainSig) return;
  lastDomainSig = sig;

  if (!url) {
    setNodeText(els.currentDomain, 'No active tab');
    els.domainBadge.classList.add('hidden');
    els.domainHint.classList.add('hidden');
    els.btnDomainToggle.disabled = true;
    setNodeText(els.btnDomainToggle, 'Block Domain');
    delete els.btnDomainToggle.dataset.action;
    delete els.btnDomainToggle.dataset.pattern;
    return;
  }

  if (isRestrictedUrl(url)) {
    const label = url.split('/')[0] || 'chrome:';
    setNodeText(els.currentDomain, label);
    els.domainBadge.className = 'chip chip-neutral';
    setNodeText(els.domainBadge, 'Protected');
    els.domainHint.classList.remove('hidden');
    setNodeText(els.domainHint, 'Chrome blocks automation on browser pages.');
    els.btnDomainToggle.disabled = true;
    setNodeText(els.btnDomainToggle, 'Restricted');
    delete els.btnDomainToggle.dataset.action;
    delete els.btnDomainToggle.dataset.pattern;
    return;
  }

  const hostname = extractHostname(url);
  if (!hostname) {
    setNodeText(els.currentDomain, 'Local or blank page');
    els.domainBadge.classList.add('hidden');
    els.domainHint.classList.add('hidden');
    els.btnDomainToggle.disabled = true;
    setNodeText(els.btnDomainToggle, 'Block Domain');
    delete els.btnDomainToggle.dataset.action;
    delete els.btnDomainToggle.dataset.pattern;
    return;
  }

  setNodeText(els.currentDomain, hostname);
  els.btnDomainToggle.disabled = false;

  if (matchedBlock) {
    els.domainBadge.className = 'chip chip-rose';
    setNodeText(els.domainBadge, 'Blocked');
    if (matchedBlock !== hostname) {
      els.domainHint.classList.remove('hidden');
      setNodeText(els.domainHint, `Matched rule: ${matchedBlock}`);
    } else {
      els.domainHint.classList.add('hidden');
    }
    setNodeText(els.btnDomainToggle, 'Unblock Domain');
    els.btnDomainToggle.dataset.action = 'unblock';
    els.btnDomainToggle.dataset.pattern = matchedBlock;
  } else {
    els.domainHint.classList.add('hidden');
    if (isTrusted) {
      els.domainBadge.className = 'chip chip-emerald';
      setNodeText(els.domainBadge, 'Trusted');
    } else {
      els.domainBadge.className = 'chip chip-neutral';
      setNodeText(els.domainBadge, 'Allowed');
    }
    setNodeText(els.btnDomainToggle, 'Block Domain');
    els.btnDomainToggle.dataset.action = 'block';
    els.btnDomainToggle.dataset.pattern = hostname;
  }
}

function renderRecentActivity(state) {
  const rawLogs = Array.isArray(state.actionLog) ? state.actionLog : [];
  const total = rawLogs.length;
  const recent = getRecentLogs(rawLogs, 5);

  const sig = `${total}|${recent.map((e) => `${e?.id ?? ''}:${e?.ts ?? ''}:${e?.ok ?? ''}`).join(',')}`;
  if (sig === lastActivitySig) return;
  lastActivitySig = sig;

  setNodeText(els.activityCount, total === 1 ? '1 action' : `${total} actions`);
  clearChildren(els.activityList);

  if (recent.length === 0) {
    els.activityEmpty.classList.remove('hidden');
    return;
  }

  els.activityEmpty.classList.add('hidden');
  const frag = document.createDocumentFragment();

  for (const entry of recent) {
    const li = document.createElement('li');
    li.className = 'activity-item';

    const dot = document.createElement('span');
    dot.className = `activity-dot ${entry.ok === false ? 'err' : 'ok'}`;
    dot.setAttribute('aria-label', entry.ok === false ? 'Failed' : 'Succeeded');

    const body = document.createElement('div');
    body.className = 'activity-body';

    const toolRow = document.createElement('div');
    toolRow.className = 'activity-tool-row';

    const tool = document.createElement('span');
    tool.className = 'activity-tool';
    tool.textContent = entry.action || 'unknown';
    toolRow.appendChild(tool);

    const batchInfo = extractBatchInfo(entry);
    const deco = formatToolDecoration(entry, batchInfo);
    if (deco.badgeLabel) {
      const toolBadge = document.createElement('span');
      toolBadge.className = `chip batch-chip ${deco.badgeTone} mono`;
      toolBadge.textContent = deco.badgeLabel;
      toolRow.appendChild(toolBadge);
    }

    const summary = document.createElement('div');
    summary.className = 'activity-summary';
    const summaryText = deco.summaryText;
    summary.textContent = summaryText;
    summary.title =
      batchInfo && entry.summary && entry.summary !== summaryText
        ? `${entry.summary} — ${summaryText}`
        : summaryText;

    body.append(toolRow, summary);

    const dur = document.createElement('span');
    dur.className = 'activity-duration';
    dur.textContent = formatDuration(entry.durationMs);

    li.append(dot, body, dur);
    frag.appendChild(li);
  }

  els.activityList.appendChild(frag);
}

function renderFooterAndError(state) {
  const host = typeof state.host === 'string' && state.host ? state.host : DEFAULT_HOST;
  const port = typeof state.port === 'number' && state.port > 0 ? state.port : DEFAULT_PORT;
  const isTailscale = Boolean(state.isTailscale);
  const sourceKey = state.configSource || 'none';
  const status = state.connectionStatus || 'disconnected';
  const hasToken = Boolean(state.hasToken);
  const rawErr = typeof state.lastError === 'string' ? state.lastError.trim() : '';

  const lentTabIds = Array.isArray(state.lentTabIds) ? state.lentTabIds : [];
  const activeTabId = currentTab?.id ?? state.activeTab?.tabId ?? null;
  if (els.btnLendToggle) {
    const canLend = typeof activeTabId === 'number';
    const isLent = canLend && lentTabIds.includes(activeTabId);
    els.btnLendToggle.disabled = !canLend;
    els.btnLendToggle.dataset.tabId = canLend ? String(activeTabId) : '';
    els.btnLendToggle.dataset.lent = isLent ? '1' : '0';
    setNodeText(els.btnLendToggle, isLent ? 'Revoke Tab' : 'Lend Tab');
  }

  const sig = `${host}|${port}|${isTailscale ? 1 : 0}|${sourceKey}|${status}|${hasToken ? 1 : 0}|${rawErr}`;
  if (sig === lastFooterSig) return;
  lastFooterSig = sig;

  setNodeText(els.footerPort, `${host}:${port}${isTailscale ? ' (TS)' : ''}`);
  setNodeText(els.footerSource, CONFIG_SOURCE_LABELS[sourceKey] || 'Not configured');

  const needsReconnect = status === 'disconnected' || status === 'auth_error';
  els.btnReconnect.classList.toggle('hidden', !needsReconnect);

  let errorMsg = rawErr;
  if (!errorMsg && status === 'auth_error') {
    errorMsg = 'Auth token rejected. Run scripts/install.sh or update token in Side Panel.';
  } else if (!errorMsg && sourceKey === 'none' && !hasToken) {
    errorMsg = 'No bridge token found. Run scripts/install.sh or configure in Side Panel.';
  }

  if (errorMsg) {
    setNodeText(els.errorText, errorMsg);
    els.errorStrip.classList.remove('hidden');
  } else {
    els.errorStrip.classList.add('hidden');
  }
}

function flushRender() {
  rafId = null;
  if (isClosing || !pendingState) return;
  const state = pendingState;
  pendingState = null;
  uiState = state;
  renderStatus(state);
  renderConfirmations(state);
  renderPendingDialog(state);
  renderCurrentDomain(state);
  renderRecentActivity(state);
  renderFooterAndError(state);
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
      }, 800);
    });
  } catch (err) {
    console.warn('[antigravity-chrome/popup] Failed to connect UI port:', err);
  }
}

async function queryActiveTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    currentTab = tab || null;
    if (typeof tab?.windowId === 'number') {
      currentWindowId = tab.windowId;
    }
  } catch (err) {
    console.warn('[antigravity-chrome/popup] tabs.query failed:', err);
  }
  if (currentWindowId === null && chrome.windows?.getCurrent) {
    try {
      const win = await chrome.windows.getCurrent();
      if (typeof win?.id === 'number') {
        currentWindowId = win.id;
      }
    } catch {
      // Ignore
    }
  }
  if (uiState && !isClosing) {
    renderCurrentDomain(uiState);
  }
}

function cleanup() {
  if (isClosing) return;
  isClosing = true;
  stopCountdownTimer();
  activeCountdownTimers = [];
  if (rafId !== null) {
    window.cancelAnimationFrame(rafId);
    rafId = null;
  }
  if (portReconnectTimer !== null) {
    window.clearTimeout(portReconnectTimer);
    portReconnectTimer = null;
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
  els.btnOpenSidePanel.addEventListener('click', async () => {
    try {
      let winId = currentWindowId;
      if (typeof winId !== 'number') {
        const win = await chrome.windows.getCurrent();
        winId = win?.id ?? null;
      }
      if (typeof winId === 'number' && chrome.sidePanel?.open) {
        await chrome.sidePanel.open({ windowId: winId });
        window.close();
      }
    } catch (err) {
      console.warn('[antigravity-chrome/popup] sidePanel.open failed:', err);
    }
  });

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

  if (els.btnLendToggle) {
    els.btnLendToggle.addEventListener('click', async () => {
      const tabId = Number(els.btnLendToggle.dataset.tabId);
      if (!Number.isInteger(tabId)) return;
      const isLent = els.btnLendToggle.dataset.lent === '1';
      await sendRuntimeMessage({
        type: isLent ? EXT_MSG_TYPES.UI_UNLEND_TAB : EXT_MSG_TYPES.UI_LEND_TAB,
        tabId,
      });
    });
  }

  els.btnDomainToggle.addEventListener('click', async () => {
    const action = els.btnDomainToggle.dataset.action;
    const pattern = els.btnDomainToggle.dataset.pattern;
    if (!pattern) return;

    if (action === 'unblock') {
      await sendRuntimeMessage({
        type: EXT_MSG_TYPES.UI_UNBLOCK_DOMAIN,
        pattern,
      });
    } else if (action === 'block') {
      await sendRuntimeMessage({
        type: EXT_MSG_TYPES.UI_BLOCK_DOMAIN,
        pattern,
      });
    }
  });

  els.btnReconnect.addEventListener('click', async () => {
    await sendRuntimeMessage({
      type: EXT_MSG_TYPES.UI_RECONNECT,
    });
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stopCountdownTimer();
    } else if (activeCountdownTimers.length > 0) {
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
  await Promise.all([
    queryActiveTab(),
    sendRuntimeMessage({ type: EXT_MSG_TYPES.UI_GET_STATE }),
  ]);
}

init();
