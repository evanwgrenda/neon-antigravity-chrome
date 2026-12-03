/**
 * Antigravity Chrome — Screenshot Controller (Viewport, Full-Page, Element Crop & Set-of-Mark)
 *
 * Implements `chrome_screenshot`:
 * - Default JPEG (quality 75) with explicit `'png'` support
 * - Fast `chrome.tabs.captureVisibleTab` + parallel viewport metrics when possible
 * - `annotate: true`: renders Set-of-Mark `ref_N` badges via `CS_ANNOTATE_SHOW`, captures
 *   screenshot, and ALWAYS cleans up via `CS_ANNOTATE_HIDE` in `finally`
 * - `ref` (+ optional `padding`, default 8): resolves element rect (including subframe refs),
 *   clamps clip rectangle to viewport, and captures via CDP `Page.captureScreenshot({ clip })`
 */

import { ERROR_CODES, EXT_MSG_TYPES, makeError } from '../shared/protocol.mjs';
import { cdpCaptureScreenshot } from './cdp.mjs';
import {
  resolveRefInTab,
  sendToContentScript,
  trySendToContentScript,
} from './tabs.mjs';

/**
 * Fast viewport dimensions + DPR probe.
 * @param {number} tabId
 * @param {chrome.tabs.Tab} tab
 */
export async function getViewportMetricsFast(tabId, tab) {
  try {
    const res = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => ({
        width: window.innerWidth,
        height: window.innerHeight,
        devicePixelRatio: window.devicePixelRatio || 1,
      }),
    });
    if (res?.[0]?.result) {
      return res[0].result;
    }
  } catch {
    // Fallback to tab metadata
  }
  return {
    width: tab?.width || 0,
    height: tab?.height || 0,
    devicePixelRatio: 1,
  };
}

/**
 * Capture a screenshot of `tab` supporting `format`, `quality`, `fullPage`, `clip`,
 * `annotate` (Set-of-Mark badges with guaranteed cleanup), and `ref` (element crop).
 *
 * @param {chrome.tabs.Tab} tab
 * @param {{
 *   format?: 'jpeg' | 'png',
 *   quality?: number,
 *   fullPage?: boolean,
 *   clip?: { x: number, y: number, width: number, height: number },
 *   annotate?: boolean,
 *   ref?: string,
 *   padding?: number,
 * }} [params]
 */
export async function captureTabScreenshot(tab, params = {}) {
  const format = params.format === 'png' ? 'png' : 'jpeg';
  const quality = typeof params.quality === 'number' ? params.quality : 75;
  const fullPage = Boolean(params.fullPage);
  let clip = params.clip;

  // Element-cropped screenshot (`ref` + optional `padding`, default 8)
  if (typeof params.ref === 'string' && params.ref.length > 0 && !clip) {
    const resolved = await resolveRefInTab(tab.id, params.ref, { scrollIntoView: true });
    if (!resolved?.ok || !resolved.data?.rect) {
      const errObj =
        resolved?.error ||
        makeError(ERROR_CODES.ELEMENT_NOT_FOUND, `Element ${params.ref} was not found.`);
      const err = new Error(errObj.message);
      err.code = errObj.code;
      throw err;
    }

    const r = resolved.data.rect;
    const padding = typeof params.padding === 'number' ? Math.max(0, Math.min(200, params.padding)) : 8;
    const metrics = await getViewportMetricsFast(tab.id, tab);
    const maxW = metrics.width || tab.width || 4096;
    const maxH = metrics.height || tab.height || 4096;

    const x = Math.max(0, Math.floor(r.x - padding));
    const y = Math.max(0, Math.floor(r.y - padding));
    const right = Math.min(maxW, Math.ceil(r.x + r.width + padding));
    const bottom = Math.min(maxH, Math.ceil(r.y + r.height + padding));

    clip = {
      x,
      y,
      width: Math.max(1, right - x),
      height: Math.max(1, bottom - y),
    };
  }

  let annotations;
  let badgesShown = false;

  if (params.annotate === true) {
    const showRes = await sendToContentScript(
      tab.id,
      {
        type: EXT_MSG_TYPES.CS_ANNOTATE_SHOW,
        includeShadowDom: true,
      },
      { frameId: 0 }
    );
    if (showRes?.ok && Array.isArray(showRes.data?.annotations)) {
      annotations = showRes.data.annotations;
      badgesShown = true;
    }
  }

  try {
    // Prefer chrome.tabs.captureVisibleTab for visible viewport screenshots on the active tab
    // (avoids attaching chrome.debugger and Chrome's debugging infobar).
    if (!fullPage && !clip && tab.active && tab.windowId !== undefined) {
      try {
        const opts = format === 'jpeg' ? { format: 'jpeg', quality } : { format: 'png' };
        const [dataUrl, metrics] = await Promise.all([
          chrome.tabs.captureVisibleTab(tab.windowId, opts),
          getViewportMetricsFast(tab.id, tab),
        ]);
        const base64 = dataUrl.replace(/^data:image\/[^;]+;base64,/, '');
        return {
          base64,
          mimeType: format === 'jpeg' ? 'image/jpeg' : 'image/png',
          tabId: tab.id,
          url: tab.url || '',
          title: tab.title || '',
          width: metrics.width,
          height: metrics.height,
          devicePixelRatio: metrics.devicePixelRatio,
          fullPage: false,
          method: 'captureVisibleTab',
          ...(annotations ? { annotations } : {}),
        };
      } catch {
        // Fall through to CDP capture if captureVisibleTab fails (e.g. unfocused window)
      }
    }

    const cdpRes = await cdpCaptureScreenshot(tab.id, { format, quality, fullPage, clip });
    return {
      ...cdpRes,
      tabId: tab.id,
      url: tab.url || '',
      title: tab.title || '',
      ...(annotations ? { annotations } : {}),
    };
  } finally {
    if (badgesShown) {
      await trySendToContentScript(
        tab.id,
        { type: EXT_MSG_TYPES.CS_ANNOTATE_HIDE },
        { frameId: 0, autoInject: false }
      );
    }
  }
}
