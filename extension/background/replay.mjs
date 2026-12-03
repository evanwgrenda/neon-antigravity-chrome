/**
 * Antigravity Chrome — Session Replay Recorder & Self-Contained HTML/JSON Exporter
 *
 * Captures a ring-buffered timeline of agent actions (with optional JPEG/PNG thumbnails)
 * and exports either structured JSON or a standalone, zero-dependency, dark-themed
 * interactive HTML filmstrip viewer with strict XSS escaping.
 */

const DEFAULT_MAX_FRAMES = 60;
const MIN_MAX_FRAMES = 1;
const MAX_ALLOWED_FRAMES = 200;

/**
 * Strictly escape HTML special characters so untrusted page titles, URLs, summaries,
 * or error messages can never inject markup or script tags into exported HTML.
 * @param {unknown} raw
 * @returns {string}
 */
export function escapeHtml(raw) {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Safely serialize JSON for embedding inside an inline `<script>` tag.
 * Escapes `<`, `>`, `&`, U+2028, and U+2029 so `</script>` or `<script>` sequences
 * can never appear literally in the HTML output.
 * @param {unknown} value
 * @returns {string}
 */
function safeJsonForScriptTag(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function clampMaxFrames(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_MAX_FRAMES;
  return Math.max(MIN_MAX_FRAMES, Math.min(MAX_ALLOWED_FRAMES, Math.round(n)));
}

function sanitizeMimeType(mime) {
  return mime === 'image/png' ? 'image/png' : 'image/jpeg';
}

function sanitizeBase64(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  return raw.replace(/[^A-Za-z0-9+/=]/g, '');
}

function buildFilename(ext) {
  const slug = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  return `antigravity-replay-${slug}.${ext}`;
}

export class ReplayRecorder {
  /**
   * @param {{ onChange?: () => void }} [options]
   */
  constructor(options = {}) {
    this._onChange = options.onChange;
    this._recording = false;
    this._startedAt = null;
    this._stoppedAt = null;
    this._captureThumbnails = true;
    this._maxFrames = DEFAULT_MAX_FRAMES;
    this._stepSeq = 0;
    /** @type {Array<Record<string, unknown>>} */
    this._frames = [];
  }

  get isRecording() {
    return this._recording;
  }

  get captureThumbnails() {
    return this._captureThumbnails;
  }

  /**
   * Start (or reconfigure) replay recording.
   * @param {{ captureThumbnails?: boolean, maxFrames?: number }} [opts]
   */
  start(opts = {}) {
    if (opts.captureThumbnails !== undefined) {
      this._captureThumbnails = Boolean(opts.captureThumbnails);
    } else if (!this._recording) {
      this._captureThumbnails = true;
    }
    if (opts.maxFrames !== undefined) {
      this._maxFrames = clampMaxFrames(opts.maxFrames);
    }

    this._recording = true;
    if (!this._startedAt) {
      this._startedAt = Date.now();
    }
    this._stoppedAt = null;

    if (this._frames.length > this._maxFrames) {
      this._frames.splice(0, this._frames.length - this._maxFrames);
    }

    this._onChange?.();
    return this.status();
  }

  /**
   * Stop recording while keeping captured frames available for export.
   */
  stop() {
    this._recording = false;
    this._stoppedAt = Date.now();
    this._onChange?.();
    return this.status();
  }

  /**
   * Clear all buffered frames.
   */
  clear() {
    this._frames = [];
    this._stepSeq = 0;
    this._startedAt = this._recording ? Date.now() : null;
    this._stoppedAt = null;
    this._onChange?.();
    return this.status();
  }

  /**
   * Return current recorder status snapshot (shared with UI state push & `chrome_session_replay`).
   */
  status() {
    return {
      recording: this._recording,
      frameCount: this._frames.length,
      startedAt: this._startedAt,
      stoppedAt: this._stoppedAt,
      captureThumbnails: this._captureThumbnails,
      maxFrames: this._maxFrames,
    };
  }

  /**
   * Record one executed browser step into the ring buffer when recording is active.
   * @param {{
   *   action: string,
   *   summary?: string,
   *   domain?: string,
   *   url?: string,
   *   title?: string,
   *   tabId?: number | null,
   *   ok: boolean,
   *   durationMs?: number,
   *   errorCode?: string | null,
   *   thumbnailBase64?: string | null,
   *   thumbnailMimeType?: string,
   * }} step
   */
  recordStep(step) {
    if (!this._recording) return null;

    const cleanThumb = sanitizeBase64(step.thumbnailBase64 || '');
    const frame = {
      index: ++this._stepSeq,
      ts: Date.now(),
      action: String(step.action || 'unknown'),
      summary: String(step.summary || step.action || ''),
      domain: String(step.domain || ''),
      url: String(step.url || ''),
      title: String(step.title || ''),
      tabId: typeof step.tabId === 'number' ? step.tabId : null,
      ok: Boolean(step.ok),
      durationMs: Math.max(0, Math.round(Number(step.durationMs) || 0)),
      errorCode: step.ok ? null : (step.errorCode ? String(step.errorCode) : 'EXECUTION_ERROR'),
      ...(cleanThumb
        ? {
            thumbnailBase64: cleanThumb,
            thumbnailMimeType: sanitizeMimeType(step.thumbnailMimeType),
          }
        : {}),
    };

    this._frames.push(frame);
    if (this._frames.length > this._maxFrames) {
      this._frames.splice(0, this._frames.length - this._maxFrames);
    }

    this._onChange?.();
    return frame;
  }

  /**
   * Export captured replay frames as `'html'` (standalone interactive filmstrip) or `'json'`.
   * @param {{ format?: 'html' | 'json' }} [opts]
   */
  export(opts = {}) {
    const format = opts.format === 'json' ? 'json' : 'html';
    if (format === 'json') {
      return {
        format: 'json',
        filename: buildFilename('json'),
        frameCount: this._frames.length,
        recording: this._recording,
        startedAt: this._startedAt,
        stoppedAt: this._stoppedAt,
        frames: this._frames.map((f) => ({ ...f })),
      };
    }

    const html = this._renderStandaloneHtml();
    return {
      format: 'html',
      filename: buildFilename('html'),
      frameCount: this._frames.length,
      byteLength: html.length,
      html,
    };
  }

  _renderStandaloneHtml() {
    const totalFrames = this._frames.length;
    const errorCount = this._frames.filter((f) => !f.ok).length;
    const totalDurationMs = this._frames.reduce((sum, f) => sum + (Number(f.durationMs) || 0), 0);
    const startedLabel = this._startedAt ? new Date(this._startedAt).toISOString() : 'N/A';

    const first = this._frames[0] || null;
    const initialTitle = first ? `${first.action} — ${first.summary}` : 'No frames recorded';

    // Pre-escaped static fallback summary rows (also useful when viewed without JS)
    const staticSummaryItems = this._frames
      .map((f, idx) => {
        const statusClass = f.ok ? 'ok' : 'err';
        const statusText = f.ok ? 'OK' : escapeHtml(f.errorCode || 'ERR');
        return `<li class="noscript-item ${statusClass}">#${idx + 1} [${statusText}] <strong>${escapeHtml(f.action)}</strong> — ${escapeHtml(f.summary)} (${escapeHtml(f.domain || 'browser')}, ${Number(f.durationMs) || 0}ms)</li>`;
      })
      .join('\n');

    const safePayload = safeJsonForScriptTag({
      startedAt: this._startedAt,
      stoppedAt: this._stoppedAt,
      frameCount: totalFrames,
      frames: this._frames,
    });

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Antigravity Chrome Session Replay (${totalFrames} frames)</title>
<style>
  :root {
    --bg: #0b1020;
    --surface: #121a30;
    --surface-2: #182340;
    --border: rgba(148, 163, 184, 0.22);
    --text: #f1f5f9;
    --muted: #94a3b8;
    --accent: #6366f1;
    --accent-2: #8b5cf6;
    --ok: #10b981;
    --err: #ef4444;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: radial-gradient(circle at top, #172042 0%, var(--bg) 55%);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, sans-serif;
    min-height: 100vh;
    display: flex;
    flex-direction: column;
  }
  header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 14px 22px;
    background: rgba(11, 16, 32, 0.85);
    border-bottom: 1px solid var(--border);
    backdrop-filter: blur(12px);
  }
  .brand { display: flex; align-items: center; gap: 10px; font-weight: 700; font-size: 15px; }
  .brand-badge {
    width: 26px; height: 26px; border-radius: 7px;
    background: linear-gradient(135deg, var(--accent), var(--accent-2));
    display: grid; place-items: center; font-size: 13px; color: #fff;
  }
  .stats { display: flex; flex-wrap: wrap; gap: 10px; font-size: 12px; color: var(--muted); }
  .pill {
    padding: 4px 10px; border-radius: 999px;
    background: var(--surface-2); border: 1px solid var(--border); color: var(--text);
  }
  main {
    flex: 1;
    max-width: 1180px;
    width: 100%;
    margin: 0 auto;
    padding: 18px 20px 24px;
    display: grid;
    gap: 16px;
  }
  .stage {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 14px;
    overflow: hidden;
    display: grid;
    grid-template-columns: minmax(0, 1fr) 320px;
  }
  @media (max-width: 860px) { .stage { grid-template-columns: 1fr; } }
  .viewport {
    background: #070b16;
    min-height: 360px;
    max-height: 62vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 12px;
  }
  .viewport img {
    max-width: 100%;
    max-height: 58vh;
    border-radius: 8px;
    border: 1px solid rgba(255,255,255,0.08);
    box-shadow: 0 12px 32px rgba(0,0,0,0.45);
  }
  .empty-preview { color: var(--muted); font-size: 13px; text-align: center; padding: 32px; }
  .meta {
    padding: 16px;
    border-left: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    gap: 10px;
    font-size: 13px;
  }
  .meta-row { display: flex; flex-direction: column; gap: 3px; }
  .meta-label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); }
  .meta-val { color: var(--text); word-break: break-word; }
  .badge {
    display: inline-block; padding: 3px 8px; border-radius: 999px;
    font-size: 11px; font-weight: 700; width: fit-content;
  }
  .badge.ok { background: rgba(16, 185, 129, 0.16); color: #34d399; border: 1px solid rgba(16, 185, 129, 0.35); }
  .badge.err { background: rgba(239, 68, 68, 0.16); color: #f87171; border: 1px solid rgba(239, 68, 68, 0.35); }
  .controls {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 12px 16px;
    display: flex;
    align-items: center;
    gap: 10px;
  }
  button {
    appearance: none; border: 1px solid var(--border); background: var(--surface-2);
    color: var(--text); font-size: 12px; font-weight: 600; padding: 7px 12px;
    border-radius: 8px; cursor: pointer;
  }
  button:hover:not(:disabled) { border-color: var(--accent); background: #223057; }
  button:disabled { opacity: 0.45; cursor: default; }
  .scrubber { flex: 1; accent-color: var(--accent); }
  .step-counter { font-variant-numeric: tabular-nums; font-size: 12px; color: var(--muted); min-width: 72px; text-align: right; }
  .filmstrip {
    display: flex;
    gap: 10px;
    overflow-x: auto;
    padding: 6px 2px 10px;
  }
  .thumb {
    flex: 0 0 156px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 8px;
    cursor: pointer;
    display: flex;
    flex-direction: column;
    gap: 6px;
    text-align: left;
  }
  .thumb.active { border-color: var(--accent); box-shadow: 0 0 0 2px rgba(99, 102, 241, 0.35); }
  .thumb-img-wrap {
    height: 78px; border-radius: 6px; background: #070b16;
    display: flex; align-items: center; justify-content: center; overflow: hidden;
  }
  .thumb-img-wrap img { width: 100%; height: 100%; object-fit: cover; }
  .thumb-title { font-size: 11px; font-weight: 600; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .thumb-sub { font-size: 10px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .noscript-list { font-size: 12px; color: var(--muted); padding-left: 18px; }
</style>
</head>
<body>
<header>
  <div class="brand">
    <span class="brand-badge">A</span>
    <span>Antigravity Chrome — Session Replay</span>
  </div>
  <div class="stats">
    <span class="pill">${totalFrames} frame${totalFrames === 1 ? '' : 's'}</span>
    <span class="pill">${errorCount} error${errorCount === 1 ? '' : 's'}</span>
    <span class="pill">${totalDurationMs} ms total</span>
    <span class="pill">Started ${escapeHtml(startedLabel)}</span>
  </div>
</header>
<main>
  <section class="stage">
    <div class="viewport" id="viewport">
      <div class="empty-preview" id="empty-preview">${escapeHtml(initialTitle)}</div>
    </div>
    <aside class="meta">
      <div class="meta-row"><span class="meta-label">Status</span><span class="badge ok" id="meta-status">OK</span></div>
      <div class="meta-row"><span class="meta-label">Action</span><span class="meta-val" id="meta-action">-</span></div>
      <div class="meta-row"><span class="meta-label">Summary</span><span class="meta-val" id="meta-summary">-</span></div>
      <div class="meta-row"><span class="meta-label">Domain</span><span class="meta-val" id="meta-domain">-</span></div>
      <div class="meta-row"><span class="meta-label">Page Title</span><span class="meta-val" id="meta-title">-</span></div>
      <div class="meta-row"><span class="meta-label">URL</span><span class="meta-val" id="meta-url">-</span></div>
      <div class="meta-row"><span class="meta-label">Duration / Time</span><span class="meta-val" id="meta-timing">-</span></div>
    </aside>
  </section>
  <section class="controls">
    <button type="button" id="btn-prev">Prev</button>
    <button type="button" id="btn-play">Play</button>
    <button type="button" id="btn-next">Next</button>
    <input class="scrubber" id="scrubber" type="range" min="0" max="${Math.max(0, totalFrames - 1)}" value="0" ${totalFrames === 0 ? 'disabled' : ''}>
    <span class="step-counter" id="step-counter">${totalFrames > 0 ? `1 / ${totalFrames}` : '0 / 0'}</span>
  </section>
  <section class="filmstrip" id="filmstrip"></section>
  <noscript><ol class="noscript-list">${staticSummaryItems}</ol></noscript>
</main>
<script>
(() => {
  const DATA = ${safePayload};
  const frames = Array.isArray(DATA.frames) ? DATA.frames : [];
  let idx = 0;
  let playTimer = null;

  const viewport = document.getElementById('viewport');
  const scrubber = document.getElementById('scrubber');
  const counter = document.getElementById('step-counter');
  const btnPrev = document.getElementById('btn-prev');
  const btnNext = document.getElementById('btn-next');
  const btnPlay = document.getElementById('btn-play');
  const filmstrip = document.getElementById('filmstrip');
  const metaStatus = document.getElementById('meta-status');
  const metaAction = document.getElementById('meta-action');
  const metaSummary = document.getElementById('meta-summary');
  const metaDomain = document.getElementById('meta-domain');
  const metaTitle = document.getElementById('meta-title');
  const metaUrl = document.getElementById('meta-url');
  const metaTiming = document.getElementById('meta-timing');

  const thumbEls = [];

  function stopPlay() {
    if (playTimer !== null) {
      clearInterval(playTimer);
      playTimer = null;
      btnPlay.textContent = 'Play';
    }
  }

  function renderFrame(nextIndex) {
    if (frames.length === 0) {
      btnPrev.disabled = true;
      btnNext.disabled = true;
      btnPlay.disabled = true;
      return;
    }
    idx = Math.max(0, Math.min(frames.length - 1, nextIndex));
    const f = frames[idx];

    scrubber.value = String(idx);
    counter.textContent = (idx + 1) + ' / ' + frames.length;
    btnPrev.disabled = idx === 0;
    btnNext.disabled = idx === frames.length - 1;

    viewport.replaceChildren();
    if (f.thumbnailBase64) {
      const img = document.createElement('img');
      img.alt = f.action || 'Frame';
      img.src = 'data:' + (f.thumbnailMimeType || 'image/jpeg') + ';base64,' + f.thumbnailBase64;
      viewport.appendChild(img);
    } else {
      const empty = document.createElement('div');
      empty.className = 'empty-preview';
      empty.textContent = 'No screenshot thumbnail captured for this step.';
      viewport.appendChild(empty);
    }

    metaStatus.className = 'badge ' + (f.ok ? 'ok' : 'err');
    metaStatus.textContent = f.ok ? 'OK' : (f.errorCode || 'ERROR');
    metaAction.textContent = f.action || '-';
    metaSummary.textContent = f.summary || '-';
    metaDomain.textContent = f.domain || '-';
    metaTitle.textContent = f.title || '-';
    metaUrl.textContent = f.url || '-';
    metaTiming.textContent = (f.durationMs || 0) + ' ms • ' + new Date(f.ts).toLocaleTimeString();

    for (let i = 0; i < thumbEls.length; i++) {
      thumbEls[i].classList.toggle('active', i === idx);
    }
    if (thumbEls[idx] && typeof thumbEls[idx].scrollIntoView === 'function') {
      thumbEls[idx].scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
    }
  }

  frames.forEach((f, i) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'thumb';
    const wrap = document.createElement('div');
    wrap.className = 'thumb-img-wrap';
    if (f.thumbnailBase64) {
      const img = document.createElement('img');
      img.alt = 'Step ' + (i + 1);
      img.src = 'data:' + (f.thumbnailMimeType || 'image/jpeg') + ';base64,' + f.thumbnailBase64;
      wrap.appendChild(img);
    } else {
      const span = document.createElement('span');
      span.className = 'thumb-sub';
      span.textContent = '#' + (i + 1);
      wrap.appendChild(span);
    }
    const title = document.createElement('div');
    title.className = 'thumb-title';
    title.textContent = (i + 1) + '. ' + (f.action || '');
    const sub = document.createElement('div');
    sub.className = 'thumb-sub';
    sub.textContent = f.summary || f.domain || '';
    btn.append(wrap, title, sub);
    btn.addEventListener('click', () => { stopPlay(); renderFrame(i); });
    filmstrip.appendChild(btn);
    thumbEls.push(btn);
  });

  btnPrev.addEventListener('click', () => { stopPlay(); renderFrame(idx - 1); });
  btnNext.addEventListener('click', () => { stopPlay(); renderFrame(idx + 1); });
  scrubber.addEventListener('input', () => { stopPlay(); renderFrame(Number(scrubber.value)); });
  btnPlay.addEventListener('click', () => {
    if (playTimer !== null) {
      stopPlay();
      return;
    }
    if (idx >= frames.length - 1) idx = -1;
    btnPlay.textContent = 'Pause';
    playTimer = setInterval(() => {
      if (idx >= frames.length - 1) {
        stopPlay();
      } else {
        renderFrame(idx + 1);
      }
    }, 900);
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft') { stopPlay(); renderFrame(idx - 1); }
    else if (e.key === 'ArrowRight') { stopPlay(); renderFrame(idx + 1); }
  });

  renderFrame(0);
})();
</script>
</body>
</html>`;
  }
}
