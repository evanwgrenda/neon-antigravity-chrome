/**
 * Antigravity Chrome — Browser Data Helpers (Downloads, History, Bookmarks)
 *
 * Implements:
 * - `chrome_downloads` (`list` & `wait`)
 * - `chrome_history_search`
 * - `chrome_bookmarks_search`
 */

import { ERROR_CODES } from '../shared/protocol.mjs';

function codedError(code, message, details) {
  const err = new Error(message);
  err.code = code;
  if (details && typeof details === 'object') {
    err.details = details;
  }
  return err;
}

function formatDownloadItem(item) {
  return {
    id: item.id,
    filename: item.filename || '',
    url: item.finalUrl || item.url || '',
    state: item.state || 'in_progress',
    bytesReceived: typeof item.bytesReceived === 'number' ? item.bytesReceived : 0,
    totalBytes: typeof item.totalBytes === 'number' ? item.totalBytes : -1,
    mime: item.mime || '',
    startTime: item.startTime || '',
    ...(item.endTime ? { endTime: item.endTime } : {}),
    ...(item.error ? { error: item.error } : {}),
  };
}

function matchesDownloadQuery(item, query) {
  if (!query) return true;
  const lower = query.toLowerCase();
  return (
    String(item.filename || '').toLowerCase().includes(lower) ||
    String(item.url || '').toLowerCase().includes(lower) ||
    String(item.finalUrl || '').toLowerCase().includes(lower)
  );
}

/**
 * Implementation of `chrome_downloads` (`list` & `wait`).
 * @param {{
 *   action?: 'list' | 'wait',
 *   query?: string,
 *   state?: 'in_progress' | 'interrupted' | 'complete',
 *   limit?: number,
 *   timeoutMs?: number,
 * }} [params]
 * @param {AbortSignal} [signal]
 */
export async function handleDownloads(params = {}, signal) {
  if (!chrome.downloads) {
    throw codedError(ERROR_CODES.EXECUTION_ERROR, 'chrome.downloads API is unavailable.');
  }

  const action = params.action === 'wait' ? 'wait' : 'list';
  const query = typeof params.query === 'string' && params.query.trim() ? params.query.trim() : undefined;

  if (action === 'list') {
    const limit = typeof params.limit === 'number' ? params.limit : 20;
    const searchQuery = {
      orderBy: ['-startTime'],
      limit,
      ...(query ? { query: [query] } : {}),
      ...(params.state ? { state: params.state } : {}),
    };
    const items = (await chrome.downloads.search(searchQuery)) || [];
    const downloads = items.slice(0, limit).map(formatDownloadItem);
    return {
      action: 'list',
      count: downloads.length,
      downloads,
    };
  }

  // action === 'wait': watch for a matching download to reach 'complete' or 'interrupted'.
  const timeoutMs = typeof params.timeoutMs === 'number' ? params.timeoutMs : 30_000;
  const startedAt = Date.now();

  // Track any currently in-progress matching downloads so we finish immediately when one completes.
  const inProgress = (await chrome.downloads.search({ state: 'in_progress', orderBy: ['-startTime'], limit: 20 })) || [];
  const trackedIds = new Set(
    inProgress.filter((d) => matchesDownloadQuery(d, query)).map((d) => d.id)
  );

  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      chrome.downloads.onCreated?.removeListener(onCreated);
      chrome.downloads.onChanged?.removeListener(onChanged);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const finishOk = (item) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        action: 'wait',
        download: formatDownloadItem(item),
      });
    };

    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onCreated = (item) => {
      if (settled || !item) return;
      if (!matchesDownloadQuery(item, query)) return;
      trackedIds.add(item.id);
      if (item.state === 'complete' || item.state === 'interrupted') {
        finishOk(item);
      }
    };

    const onChanged = (delta) => {
      if (settled || !delta || typeof delta.id !== 'number') return;
      const nextState = delta.state?.current;
      if (nextState !== 'complete' && nextState !== 'interrupted') return;

      void chrome.downloads
        .search({ id: delta.id })
        .then((found) => {
          const item = found?.[0];
          if (!item) return;
          if (!trackedIds.has(delta.id) && !matchesDownloadQuery(item, query)) return;
          // Ignore ancient downloads completed prior to wait start unless explicitly tracked.
          if (!trackedIds.has(delta.id) && item.startTime) {
            const itemMs = Date.parse(item.startTime);
            if (Number.isFinite(itemMs) && itemMs < startedAt - 2_000) return;
          }
          finishOk(item);
        })
        .catch(() => {});
    };

    const onAbort = () => {
      finishErr(codedError(ERROR_CODES.PAUSED_BY_USER, 'Download wait cancelled.'));
    };

    if (signal?.aborted) {
      finishErr(codedError(ERROR_CODES.PAUSED_BY_USER, 'Download wait cancelled.'));
      return;
    }

    chrome.downloads.onCreated?.addListener(onCreated);
    chrome.downloads.onChanged?.addListener(onChanged);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    timer = setTimeout(() => {
      finishErr(
        codedError(
          ERROR_CODES.TIMEOUT,
          `Timed out after ${timeoutMs}ms waiting for download to finish.`,
          { timeoutMs, query }
        )
      );
    }, timeoutMs);
  });
}

/**
 * Implementation of `chrome_history_search`.
 * @param {{ query?: string, maxResults?: number, startTime?: number, endTime?: number }} [params]
 */
export async function searchHistory(params = {}) {
  if (!chrome.history?.search) {
    throw codedError(ERROR_CODES.EXECUTION_ERROR, 'chrome.history API is unavailable.');
  }

  const query = typeof params.query === 'string' ? params.query : '';
  const maxResults = typeof params.maxResults === 'number' ? params.maxResults : 20;
  const searchParams = {
    text: query,
    maxResults,
    ...(typeof params.startTime === 'number' ? { startTime: params.startTime } : {}),
    ...(typeof params.endTime === 'number' ? { endTime: params.endTime } : {}),
  };

  const rawItems = (await chrome.history.search(searchParams)) || [];
  const items = rawItems.slice(0, maxResults).map((item) => ({
    id: String(item.id ?? ''),
    url: item.url || '',
    title: item.title || '',
    lastVisitTime: typeof item.lastVisitTime === 'number' ? item.lastVisitTime : 0,
    visitCount: typeof item.visitCount === 'number' ? item.visitCount : 0,
    typedCount: typeof item.typedCount === 'number' ? item.typedCount : 0,
  }));

  return {
    query,
    count: items.length,
    items,
  };
}

/**
 * Implementation of `chrome_bookmarks_search`.
 * @param {{ query: string, maxResults?: number }} params
 */
export async function searchBookmarks(params) {
  if (!chrome.bookmarks?.search) {
    throw codedError(ERROR_CODES.EXECUTION_ERROR, 'chrome.bookmarks API is unavailable.');
  }

  const query = String(params.query || '');
  const maxResults = typeof params.maxResults === 'number' ? params.maxResults : 20;

  const rawItems = (await chrome.bookmarks.search(query)) || [];
  const items = rawItems.slice(0, maxResults).map((item) => ({
    id: String(item.id ?? ''),
    title: item.title || '',
    url: item.url || '',
    ...(item.parentId !== undefined ? { parentId: String(item.parentId) } : {}),
    ...(typeof item.dateAdded === 'number' ? { dateAdded: item.dateAdded } : {}),
  }));

  return {
    query,
    count: items.length,
    items,
  };
}
