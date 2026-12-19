/**
 * Antigravity Chrome — Isolated-World Content Script & Shadow DOM Overlay
 *
 * Classic MV3 content script (guarded against duplicate injection, `all_frames: true`).
 * Implements:
 * - Stable WeakRef/WeakMap `ref_1..ref_N` element registry ignoring `#__antigravity_chrome_overlay__`
 * - Recursive open Shadow DOM traversal (`includeShadowDom !== false`), fast `checkVisibility()`,
 *   and deferred `getBoundingClientRect()` (`cs_read_page`, `cs_get_page_text`, `cs_find`, `cs_resolve_ref`)
 * - `cs_frame_offset` for parent-to-iframe coordinate translation
 * - `cs_annotate_show` / `cs_annotate_hide` for Set-of-Mark numbered `ref_N` visual badges
 * - `cs_dom_click`, `cs_dom_hover`, `cs_dom_scroll`, `cs_form_input`, throttled `cs_wait`
 * - Polished Shadow DOM active-control overlay (animated border, Pause/Stop pill, click ripple,
 *   15s idle auto-hide, inline confirmation card).
 *
 * Security: NEVER uses `innerHTML` or `outerHTML` — constructs all DOM via safe DOM APIs and `textContent`.
 */

(() => {
  if (globalThis.__ANTIGRAVITY_CHROME_CS_LOADED__) return;
  globalThis.__ANTIGRAVITY_CHROME_CS_LOADED__ = true;

  const OVERLAY_HOST_ID = '__antigravity_chrome_overlay__';
  const OVERLAY_IDLE_HIDE_MS = 15000;
  const UPLOAD_MARKER_ATTR = 'data-ag-upload-target';
  const CHECK_VISIBILITY_OPTS = Object.freeze({
    checkOpacity: true,
    checkVisibilityCSS: true,
  });

  const MSG = Object.freeze({
    CS_PING: 'cs_ping',
    CS_READ_PAGE: 'cs_read_page',
    CS_GET_PAGE_TEXT: 'cs_get_page_text',
    CS_FIND: 'cs_find',
    CS_RESOLVE_REF: 'cs_resolve_ref',
    CS_DOM_CLICK: 'cs_dom_click',
    CS_DOM_HOVER: 'cs_dom_hover',
    CS_DOM_SCROLL: 'cs_dom_scroll',
    CS_FORM_INPUT: 'cs_form_input',
    CS_WAIT: 'cs_wait',
    CS_OVERLAY_UPDATE: 'cs_overlay_update',
    CS_SHOW_CLICK_RIPPLE: 'cs_show_click_ripple',
    CS_CONFIRM_PROMPT: 'cs_confirm_prompt',
    CS_CONFIRM_DISMISS: 'cs_confirm_dismiss',
    CS_ANNOTATE_SHOW: 'cs_annotate_show',
    CS_ANNOTATE_HIDE: 'cs_annotate_hide',
    CS_FRAME_OFFSET: 'cs_frame_offset',
    CS_HANDOFF_PROMPT: 'cs_handoff_prompt',
    CS_HANDOFF_DISMISS: 'cs_handoff_dismiss',
    CS_USER_PAUSE: 'cs_user_pause',
    CS_USER_STOP: 'cs_user_stop',
    CS_CONFIRM_RESPONSE: 'cs_confirm_response',
    CS_HANDOFF_RESPONSE: 'cs_handoff_response',
  });

  const SKIP_TAGS = new Set([
    'SCRIPT',
    'STYLE',
    'NOSCRIPT',
    'TEMPLATE',
    'HEAD',
    'META',
    'LINK',
    'TITLE',
    'BASE',
  ]);

  const INTERACTIVE_TAGS = new Set([
    'A',
    'BUTTON',
    'INPUT',
    'SELECT',
    'TEXTAREA',
    'SUMMARY',
    'OPTION',
    'DETAILS',
  ]);

  const INTERACTIVE_ROLES = new Set([
    'button',
    'link',
    'textbox',
    'searchbox',
    'checkbox',
    'radio',
    'switch',
    'combobox',
    'listbox',
    'option',
    'menuitem',
    'menuitemcheckbox',
    'menuitemradio',
    'tab',
    'slider',
    'spinbutton',
    'treeitem',
  ]);

  const SEMANTIC_ROLES = new Set([
    'heading',
    'navigation',
    'main',
    'banner',
    'contentinfo',
    'complementary',
    'form',
    'dialog',
    'alertdialog',
    'alert',
    'article',
    'region',
    'list',
    'listitem',
    'table',
    'row',
    'columnheader',
    'cell',
    'img',
    'status',
    'progressbar',
  ]);

  const BLOCK_TAGS = new Set([
    'ADDRESS',
    'ARTICLE',
    'ASIDE',
    'BLOCKQUOTE',
    'DD',
    'DETAILS',
    'DIALOG',
    'DIV',
    'DL',
    'DT',
    'FIELDSET',
    'FIGCAPTION',
    'FIGURE',
    'FOOTER',
    'FORM',
    'H1',
    'H2',
    'H3',
    'H4',
    'H5',
    'H6',
    'HEADER',
    'HR',
    'LI',
    'MAIN',
    'NAV',
    'OL',
    'P',
    'PRE',
    'SECTION',
    'TABLE',
    'TBODY',
    'TD',
    'TFOOT',
    'TH',
    'THEAD',
    'TR',
    'UL',
  ]);

  const SENSITIVE_CONTROL_RE =
    /\b(submit|pay|pay\s+now|purchase|buy\s+now|checkout|place\s+order|confirm\s+order|delete|remove|send|transfer|wire|confirm\s+payment)\b/i;

  // --- Stable Element Reference Registry ---

  /** @type {Map<string, WeakRef<Element>>} */
  const refToElement = new Map();
  /** @type {WeakMap<Element, string>} */
  const elementToRef = new WeakMap();
  let nextRefNum = 1;
  let uploadNonceSeq = 0;

  function isOverlayNode(node) {
    if (!node || node.nodeType !== Node.ELEMENT_NODE) return false;
    const el = /** @type {Element} */ (node);
    if (el.id === OVERLAY_HOST_ID) return true;
    try {
      if (typeof el.closest === 'function' && el.closest(`#${OVERLAY_HOST_ID}`)) {
        return true;
      }
      const root = typeof el.getRootNode === 'function' ? el.getRootNode() : null;
      if (root && root instanceof ShadowRoot && root.host?.id === OVERLAY_HOST_ID) {
        return true;
      }
    } catch {
      // Ignore
    }
    return false;
  }

  function getOrAssignRef(el) {
    const existing = elementToRef.get(el);
    if (existing) return existing;
    const ref = `ref_${nextRefNum++}`;
    elementToRef.set(el, ref);
    refToElement.set(ref, new WeakRef(el));
    return ref;
  }

  function resolveElementByRef(ref) {
    if (typeof ref !== 'string' || !ref) return null;
    const weak = refToElement.get(ref);
    if (!weak) return null;
    const el = weak.deref();
    if (!el || !el.isConnected || isOverlayNode(el)) {
      refToElement.delete(ref);
      return null;
    }
    return el;
  }

  // --- DOM Inspection & Accessibility Helpers ---

  function normalizeWhitespace(str) {
    return String(str || '').replace(/\s+/g, ' ').trim();
  }

  function truncateStr(str, maxLen) {
    if (str.length <= maxLen) return str;
    return `${str.slice(0, Math.max(0, maxLen - 1))}…`;
  }

  /**
   * Fast visibility check using Chrome's native C++ `el.checkVisibility()`.
   * Intentionally avoids `el.getBoundingClientRect()` here to prevent layout thrashing
   * across thousands of skipped DOM nodes; callers measure rects lazily only on kept nodes.
   */
  function isElementVisible(el) {
    if (!el || !el.isConnected || isOverlayNode(el)) return false;
    if (el.hasAttribute('hidden')) return false;
    if (el.tagName === 'INPUT' && /** @type {HTMLInputElement} */ (el).type === 'hidden') {
      return false;
    }

    if (typeof el.checkVisibility === 'function') {
      try {
        return el.checkVisibility(CHECK_VISIBILITY_OPTS);
      } catch {
        // Fall through to getComputedStyle fallback
      }
    }

    let style;
    try {
      style = window.getComputedStyle(el);
    } catch {
      return false;
    }

    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') {
      return false;
    }
    if (parseFloat(style.opacity) === 0) {
      return false;
    }
    return true;
  }

  function rectToSummary(r) {
    const x = Math.round(r.left);
    const y = Math.round(r.top);
    const width = Math.round(r.width);
    const height = Math.round(r.height);
    return {
      x,
      y,
      width,
      height,
      cx: Math.round(r.left + r.width / 2),
      cy: Math.round(r.top + r.height / 2),
    };
  }

  function getRectSummary(el) {
    return rectToSummary(el.getBoundingClientRect());
  }

  function getElementRole(el) {
    const explicit = el.getAttribute('role');
    if (explicit) {
      const token = explicit.trim().split(/\s+/)[0]?.toLowerCase();
      if (token) return token;
    }

    const tag = el.tagName;
    if (tag === 'A' && el.hasAttribute('href')) return 'link';
    if (tag === 'BUTTON' || tag === 'SUMMARY') return 'button';
    if (tag === 'TEXTAREA') return 'textbox';
    if (tag === 'SELECT') {
      const sel = /** @type {HTMLSelectElement} */ (el);
      return sel.multiple || sel.size > 1 ? 'listbox' : 'combobox';
    }
    if (tag === 'OPTION') return 'option';
    if (tag === 'INPUT') {
      const type = (/** @type {HTMLInputElement} */ (el).type || 'text').toLowerCase();
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'button' || type === 'submit' || type === 'reset' || type === 'image') return 'button';
      if (type === 'range') return 'slider';
      if (type === 'search') return 'searchbox';
      if (type === 'number') return 'spinbutton';
      if (type === 'hidden') return 'none';
      return 'textbox';
    }
    if (/^H[1-6]$/.test(tag)) return 'heading';
    if (tag === 'IMG') return 'img';
    if (tag === 'NAV') return 'navigation';
    if (tag === 'MAIN') return 'main';
    if (tag === 'HEADER') return 'banner';
    if (tag === 'FOOTER') return 'contentinfo';
    if (tag === 'ASIDE') return 'complementary';
    if (tag === 'FORM') return 'form';
    if (tag === 'UL' || tag === 'OL') return 'list';
    if (tag === 'LI') return 'listitem';
    if (tag === 'TABLE') return 'table';
    if (tag === 'TR') return 'row';
    if (tag === 'TH') return 'columnheader';
    if (tag === 'TD') return 'cell';
    if (tag === 'DIALOG') return 'dialog';
    if (tag === 'ARTICLE') return 'article';
    if (tag === 'SECTION') return 'region';
    if (/** @type {HTMLElement} */ (el).isContentEditable) return 'textbox';
    return tag.toLowerCase();
  }

  /**
   * Determine if an element is interactive.
   * Returns:
   * - `0`: not interactive
   * - `1`: natively / semantically interactive
   * - `2`: heuristic `cursor: pointer` candidate (caller verifies reasonable bounding box lazily)
   */
  function classifyInteractivity(el, role, insideInteractive = false) {
    const tag = el.tagName;
    if (tag === 'INPUT' && (/** @type {HTMLInputElement} */ (el).type || '').toLowerCase() === 'hidden') {
      return 0;
    }
    if (INTERACTIVE_TAGS.has(tag)) {
      if (
        tag === 'A' &&
        !el.hasAttribute('href') &&
        !el.hasAttribute('onclick') &&
        el.getAttribute('tabindex') === null
      ) {
        return 0;
      }
      return 1;
    }
    if (INTERACTIVE_ROLES.has(role)) return 1;
    if (/** @type {HTMLElement} */ (el).isContentEditable) return 1;

    const tabIndex = el.getAttribute('tabindex');
    if (tabIndex !== null && parseInt(tabIndex, 10) >= 0) return 1;

    if (el.hasAttribute('onclick')) return 1;

    // Only probe computed `cursor: pointer` on shallow leaf-like wrappers NOT already inside
    // an interactive ancestor (avoids style lookups on thousands of deep/inherited SPA spans).
    if (
      !insideInteractive &&
      (tag === 'DIV' || tag === 'SPAN' || tag === 'LI' || tag === 'LABEL') &&
      el.childElementCount <= 2
    ) {
      const hasConciseHint =
        el.hasAttribute('aria-label') ||
        el.hasAttribute('title') ||
        hasDirectTextContent(el) ||
        (el.childElementCount > 0 && (el.textContent || '').trim().length > 0 && (el.textContent || '').length <= 160);
      if (hasConciseHint) {
        try {
          if (window.getComputedStyle(el).cursor === 'pointer') {
            return 2;
          }
        } catch {
          // Ignore
        }
      }
    }
    return 0;
  }

  /**
   * Extract visible-ish text without calling `el.innerText` (which forces synchronous CSS layout).
   */
  function getFastElementText(el) {
    if (el.childElementCount === 0) {
      return normalizeWhitespace(el.textContent || '');
    }
    const parts = [];
    const stack = [];
    const children = el.childNodes;
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push(children[i]);
    }
    let collected = 0;
    while (stack.length > 0 && collected < 160) {
      const n = stack.pop();
      if (!n) continue;
      if (n.nodeType === Node.TEXT_NODE) {
        const t = normalizeWhitespace(n.nodeValue || '');
        if (t) {
          parts.push(t);
          collected += t.length + 1;
        }
      } else if (n.nodeType === Node.ELEMENT_NODE) {
        const childEl = /** @type {Element} */ (n);
        if (SKIP_TAGS.has(childEl.tagName) || childEl.hasAttribute('hidden')) continue;
        const grand = childEl.childNodes;
        for (let i = grand.length - 1; i >= 0; i--) {
          stack.push(grand[i]);
        }
      }
    }
    return parts.join(' ');
  }

  function getAccessibleName(el) {
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const rootNode = typeof el.getRootNode === 'function' ? el.getRootNode() : document;
      const parts = [];
      for (const id of labelledBy.trim().split(/\s+/)) {
        const target =
          (rootNode && typeof (/** @type {Document} */ (rootNode).getElementById) === 'function'
            ? /** @type {Document} */ (rootNode).getElementById(id)
            : null) || document.getElementById(id);
        if (target && !isOverlayNode(target)) {
          const txt = normalizeWhitespace(target.textContent || '');
          if (txt) parts.push(txt);
        }
      }
      if (parts.length > 0) return truncateStr(parts.join(' '), 120);
    }

    const ariaLabel = normalizeWhitespace(el.getAttribute('aria-label') || '');
    if (ariaLabel) return truncateStr(ariaLabel, 120);

    const tag = el.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
      const id = el.getAttribute('id');
      if (id) {
        try {
          const rootNode = typeof el.getRootNode === 'function' ? el.getRootNode() : document;
          const queryRoot =
            rootNode && typeof (/** @type {Document} */ (rootNode).querySelector) === 'function'
              ? /** @type {Document} */ (rootNode)
              : document;
          const label = queryRoot.querySelector(`label[for="${CSS.escape(id)}"]`);
          if (label && !isOverlayNode(label)) {
            const txt = normalizeWhitespace(label.textContent || '');
            if (txt) return truncateStr(txt, 120);
          }
        } catch {
          // Ignore invalid CSS.escape
        }
      }
      const parentLabel = el.closest('label');
      if (parentLabel && !isOverlayNode(parentLabel)) {
        const txt = normalizeWhitespace(parentLabel.textContent || '');
        if (txt) return truncateStr(txt, 120);
      }
    }

    if (tag === 'IMG' || (tag === 'INPUT' && /** @type {HTMLInputElement} */ (el).type === 'image')) {
      const alt = normalizeWhitespace(el.getAttribute('alt') || '');
      if (alt) return truncateStr(alt, 120);
    }

    if (tag === 'INPUT') {
      const input = /** @type {HTMLInputElement} */ (el);
      const t = (input.type || '').toLowerCase();
      if ((t === 'button' || t === 'submit' || t === 'reset') && input.value) {
        return truncateStr(normalizeWhitespace(input.value), 120);
      }
    }

    const placeholder = normalizeWhitespace(el.getAttribute('placeholder') || '');
    if (placeholder) return truncateStr(placeholder, 120);

    const title = normalizeWhitespace(el.getAttribute('title') || '');
    if (title) return truncateStr(title, 120);

    if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') {
      const text = getFastElementText(el);
      if (text) return truncateStr(text, 120);
    }

    const nameAttr = normalizeWhitespace(el.getAttribute('name') || '');
    return truncateStr(nameAttr, 120);
  }

  function getElementValue(el) {
    const tag = el.tagName;
    if (tag === 'INPUT') {
      const input = /** @type {HTMLInputElement} */ (el);
      const type = (input.type || 'text').toLowerCase();
      if (type === 'password') {
        return input.value ? '••••••••' : '';
      }
      if (type === 'checkbox' || type === 'radio') {
        return input.checked ? 'true' : 'false';
      }
      if (type === 'button' || type === 'submit' || type === 'reset' || type === 'image') {
        return undefined;
      }
      return truncateStr(String(input.value ?? ''), 120);
    }
    if (tag === 'TEXTAREA') {
      return truncateStr(String(/** @type {HTMLTextAreaElement} */ (el).value ?? ''), 120);
    }
    if (tag === 'SELECT') {
      const sel = /** @type {HTMLSelectElement} */ (el);
      const opt = sel.options[sel.selectedIndex];
      return truncateStr(normalizeWhitespace(opt ? opt.text || opt.value : sel.value || ''), 120);
    }
    if (/** @type {HTMLElement} */ (el).isContentEditable) {
      return truncateStr(normalizeWhitespace(el.textContent || ''), 120);
    }
    return undefined;
  }

  function getElementStates(el) {
    const states = [];
    if (el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') {
      states.push('disabled');
    }
    if (el.tagName === 'INPUT') {
      const input = /** @type {HTMLInputElement} */ (el);
      if (input.type === 'checkbox' || input.type === 'radio') {
        states.push(input.checked ? 'checked' : 'unchecked');
      }
    } else if (el.getAttribute('aria-checked') === 'true') {
      states.push('checked');
    } else if (el.getAttribute('aria-checked') === 'false') {
      states.push('unchecked');
    }

    if (
      el.getAttribute('aria-selected') === 'true' ||
      (el.tagName === 'OPTION' && /** @type {HTMLOptionElement} */ (el).selected)
    ) {
      states.push('selected');
    }
    const expanded = el.getAttribute('aria-expanded');
    if (expanded === 'true') states.push('expanded');
    else if (expanded === 'false') states.push('collapsed');

    if (document.activeElement === el) {
      states.push('focused');
    }
    if (el.hasAttribute('required') || el.getAttribute('aria-required') === 'true') {
      states.push('required');
    }
    if (el.hasAttribute('readonly') || el.getAttribute('aria-readonly') === 'true') {
      states.push('readonly');
    }
    if (el.getAttribute('aria-invalid') === 'true') {
      states.push('invalid');
    }
    return states;
  }

  function inspectControlSensitivity(el, name) {
    const tag = el.tagName.toLowerCase();
    const typeAttr = (el.getAttribute('type') || '').toLowerCase();
    const inputType = tag === 'input' ? (/** @type {HTMLInputElement} */ (el).type || 'text').toLowerCase() : typeAttr;

    const isPassword = tag === 'input' && inputType === 'password';
    const isSubmit =
      (tag === 'input' && inputType === 'submit') ||
      (tag === 'button' && typeAttr === 'submit') ||
      (tag === 'button' && !typeAttr && Boolean(el.closest('form')));

    const isFormControl =
      tag === 'input' ||
      tag === 'textarea' ||
      tag === 'select' ||
      tag === 'button' ||
      /** @type {HTMLElement} */ (el).isContentEditable ||
      Boolean(el.closest('form'));

    const textBlob = normalizeWhitespace(`${name || ''} ${el.textContent || ''}`);
    const matchesKeyword = Boolean(textBlob && textBlob.length <= 120 && SENSITIVE_CONTROL_RE.test(textBlob));
    const isSensitiveControl = isSubmit || isPassword || matchesKeyword;

    return { isSubmit, isSensitiveControl, isPassword, isFormControl };
  }

  function hasDirectTextContent(el) {
    for (let child = el.firstChild; child; child = child.nextSibling) {
      if (child.nodeType === Node.TEXT_NODE && child.nodeValue && /\S/.test(child.nodeValue)) {
        return true;
      }
    }
    return false;
  }

  function formatTreeLine(entry, indentLevel) {
    const indent = '  '.repeat(Math.min(indentLevel, 10));
    const parts = [`${indent}[${entry.ref}] ${entry.role}`];
    if (entry.name) {
      parts.push(`"${entry.name.replace(/"/g, '\\"')}"`);
    }
    if (entry.value !== undefined) {
      parts.push(`value="${String(entry.value).replace(/"/g, '\\"')}"`);
    }
    if (entry.placeholder && entry.placeholder !== entry.name) {
      parts.push(`placeholder="${entry.placeholder.replace(/"/g, '\\"')}"`);
    }
    if (entry.href) {
      parts.push(`href="${truncateStr(entry.href, 80).replace(/"/g, '\\"')}"`);
    }
    if (entry.type && entry.tag === 'input') {
      parts.push(`type=${entry.type}`);
    }
    if (entry.states && entry.states.length > 0) {
      parts.push(`[${entry.states.join(', ')}]`);
    }
    const r = entry.rect;
    parts.push(`(x=${r.x}, y=${r.y}, ${r.width}x${r.height})`);
    return parts.join(' ');
  }

  function querySelectorAllDeep(selector, includeShadowDom = true) {
    const seen = new Set();
    const results = [];
    const visitRoot = (root) => {
      if (!root || typeof root.querySelectorAll !== 'function') return;
      for (const match of root.querySelectorAll(selector)) {
        if (!isOverlayNode(match) && !seen.has(match)) {
          seen.add(match);
          results.push(match);
        }
      }
      if (!includeShadowDom) return;
      for (const el of root.querySelectorAll('*')) {
        if (el.id === OVERLAY_HOST_ID) continue;
        if (el.shadowRoot) {
          visitRoot(el.shadowRoot);
        }
      }
    };
    visitRoot(document);
    return results;
  }

  // --- Content Script Action Handlers ---

  function handleReadPage({
    filter = 'interactive',
    depth = 15,
    refId,
    maxChars = 50000,
    viewportOnly = false,
    includeShadowDom = true,
  }) {
    const walkShadow = includeShadowDom !== false;
    let root;
    if (refId) {
      root = resolveElementByRef(refId);
      if (!root) {
        return {
          ok: false,
          error: {
            code: 'ELEMENT_NOT_FOUND',
            message: `Element ${refId} was not found or is no longer connected to the page.`,
          },
        };
      }
    } else {
      root = document.body || document.documentElement;
    }

    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const elements = [];
    const lines = [];
    let charCount = 0;
    let totalElements = 0;
    let truncated = false;

    const visit = (node, currentDepth, treeIndent, insideInteractive) => {
      if (!node || node.nodeType !== Node.ELEMENT_NODE) return;
      if (currentDepth > depth) return;

      const el = /** @type {Element} */ (node);
      if (el.id === OVERLAY_HOST_ID || SKIP_TAGS.has(el.tagName)) return;

      // Skip SVG internal vector primitives unless the root SVG itself is interactive
      if (el.namespaceURI === 'http://www.w3.org/2000/svg' && el.tagName.toLowerCase() !== 'svg') {
        return;
      }

      // Fast C++ visibility check (no layout reflow / no getBoundingClientRect!)
      if (!isElementVisible(el)) return;

      const role = getElementRole(el);
      const interactiveKind = classifyInteractivity(el, role, insideInteractive);
      const isInteractive = interactiveKind > 0;
      const include =
        filter === 'all'
          ? isInteractive || SEMANTIC_ROLES.has(role) || hasDirectTextContent(el)
          : isInteractive;

      let nextIndent = treeIndent;
      let nextInsideInteractive = insideInteractive || interactiveKind === 1;

      if (include) {
        // Defer getBoundingClientRect() until element actually passes the filter!
        const domRect = el.getBoundingClientRect();
        const hasArea = domRect.width > 0 || domRect.height > 0;
        const validHeuristicSize =
          interactiveKind !== 2 || (domRect.width > 0 && domRect.height > 0 && domRect.width <= 600 && domRect.height <= 160);
        const inViewport =
          !viewportOnly ||
          (domRect.bottom > 0 && domRect.top < vh && domRect.right > 0 && domRect.left < vw);

        if (hasArea && validHeuristicSize && inViewport) {
          totalElements++;
          if (!truncated) {
            const ref = getOrAssignRef(el);
            const name = getAccessibleName(el);
            const value = getElementValue(el);
            const states = getElementStates(el);
            const rect = rectToSummary(domRect);
            const tag = el.tagName.toLowerCase();
            const href = tag === 'a' ? el.getAttribute('href') || undefined : undefined;
            const type =
              tag === 'input' || tag === 'button'
                ? el.getAttribute('type') || (/** @type {HTMLInputElement} */ (el).type || undefined)
                : undefined;
            const placeholder = normalizeWhitespace(el.getAttribute('placeholder') || '') || undefined;

            const record = {
              ref,
              role,
              tag,
              name,
              ...(value !== undefined ? { value } : {}),
              ...(href ? { href } : {}),
              ...(type ? { type } : {}),
              ...(states.length > 0 ? { states } : {}),
              rect,
            };

            const line = formatTreeLine({ ...record, placeholder }, treeIndent);
            if (charCount + line.length + 1 > maxChars) {
              truncated = true;
            } else {
              lines.push(line);
              elements.push(record);
              charCount += line.length + 1;
            }
          }
          nextIndent = treeIndent + 1;
          if (interactiveKind === 2) {
            nextInsideInteractive = true;
          }
        }
      } else if (SEMANTIC_ROLES.has(role)) {
        nextIndent = treeIndent + 1;
      }

      if (walkShadow && el.shadowRoot) {
        for (const child of el.shadowRoot.children) {
          visit(child, currentDepth + 1, nextIndent, nextInsideInteractive);
        }
      }
      for (const child of el.children) {
        visit(child, currentDepth + 1, nextIndent, nextInsideInteractive);
      }
    };

    if (root) {
      visit(root, 0, 0, false);
    }

    return {
      ok: true,
      data: {
        viewport: {
          width: vw,
          height: vh,
          scrollX: Math.round(window.scrollX),
          scrollY: Math.round(window.scrollY),
          devicePixelRatio: window.devicePixelRatio || 1,
        },
        totalElements,
        truncated,
        tree: lines.join('\n'),
        elements,
      },
    };
  }

  function handleGetPageText({ selector, maxChars = 50000, includeShadowDom = true }) {
    const walkShadow = includeShadowDom !== false;
    let root;
    if (selector) {
      try {
        root = document.querySelector(selector);
        if (!root && walkShadow) {
          root = querySelectorAllDeep(selector, true)[0] || null;
        }
      } catch (err) {
        return {
          ok: false,
          error: {
            code: 'INVALID_PARAMS',
            message: `Invalid CSS selector "${selector}": ${err instanceof Error ? err.message : String(err)}`,
          },
        };
      }
      if (!root || isOverlayNode(root)) {
        return {
          ok: false,
          error: {
            code: 'ELEMENT_NOT_FOUND',
            message: `No element matched selector "${selector}".`,
          },
        };
      }
    } else {
      root = document.body || document.documentElement;
    }

    const chunks = [];
    const walk = (node) => {
      if (!node) return;
      if (node.nodeType === Node.TEXT_NODE) {
        const text = normalizeWhitespace(node.nodeValue || '');
        if (text) chunks.push(text);
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const el = /** @type {Element} */ (node);
      if (el.id === OVERLAY_HOST_ID || SKIP_TAGS.has(el.tagName) || el.tagName === 'SVG') return;
      if (!isElementVisible(el)) return;

      if (el.tagName === 'BR') {
        chunks.push('\n');
        return;
      }

      const isBlock = BLOCK_TAGS.has(el.tagName);
      if (isBlock) chunks.push('\n');

      if (walkShadow && el.shadowRoot) {
        for (const child of el.shadowRoot.childNodes) {
          walk(child);
        }
      }
      for (const child of el.childNodes) {
        walk(child);
      }

      if (isBlock) chunks.push('\n');
    };

    if (root) walk(root);

    let text = chunks
      .join(' ')
      .replace(/[ \t]*\n[ \t]*/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    const charCount = text.length;
    let truncated = false;
    if (text.length > maxChars) {
      text = text.slice(0, maxChars);
      truncated = true;
    }

    return {
      ok: true,
      data: {
        charCount,
        truncated,
        text,
      },
    };
  }

  function collectAllElements(root, out = [], includeShadowDom = true) {
    if (!root) return out;
    const stack = [root];
    while (stack.length > 0) {
      const node = stack.pop();
      if (!node || node.nodeType !== Node.ELEMENT_NODE) continue;
      const el = /** @type {Element} */ (node);
      if (el.id === OVERLAY_HOST_ID || SKIP_TAGS.has(el.tagName)) continue;
      out.push(el);
      if (includeShadowDom && el.shadowRoot) {
        const shadowChildren = el.shadowRoot.children;
        for (let i = shadowChildren.length - 1; i >= 0; i--) {
          stack.push(shadowChildren[i]);
        }
      }
      const children = el.children;
      for (let i = children.length - 1; i >= 0; i--) {
        stack.push(children[i]);
      }
    }
    return out;
  }

  function handleFind({ query, role, selector, visibleOnly = true, limit = 20, includeShadowDom = true }) {
    const walkShadow = includeShadowDom !== false;
    let candidates;
    if (selector) {
      try {
        candidates = querySelectorAllDeep(selector, walkShadow);
      } catch (err) {
        return {
          ok: false,
          error: {
            code: 'INVALID_PARAMS',
            message: `Invalid CSS selector "${selector}": ${err instanceof Error ? err.message : String(err)}`,
          },
        };
      }
    } else {
      candidates = collectAllElements(document.body || document.documentElement, [], walkShadow);
    }

    const lowerQuery = typeof query === 'string' ? query.trim().toLowerCase() : '';
    const lowerRole = typeof role === 'string' ? role.trim().toLowerCase() : '';
    const scored = [];

    for (const el of candidates) {
      const elRole = getElementRole(el);
      const tag = el.tagName.toLowerCase();

      // Cheap string filter BEFORE visibility & accessible-name computation.
      if (lowerRole && elRole !== lowerRole && tag !== lowerRole) continue;
      if (visibleOnly && !isElementVisible(el)) continue;

      const name = getAccessibleName(el);
      const text = truncateStr(normalizeWhitespace(el.textContent || ''), 200);
      const value = getElementValue(el);
      const href = tag === 'a' ? el.getAttribute('href') || undefined : undefined;

      let score = classifyInteractivity(el, elRole, false) > 0 ? 10 : 1;

      if (lowerQuery) {
        const lowerName = name.toLowerCase();
        const lowerText = text.toLowerCase();
        const lowerVal = value !== undefined ? String(value).toLowerCase() : '';
        const lowerPlaceholder = (el.getAttribute('placeholder') || '').toLowerCase();
        const lowerTitle = (el.getAttribute('title') || '').toLowerCase();
        const lowerHref = (href || '').toLowerCase();

        if (lowerName === lowerQuery) score += 100;
        else if (lowerName.startsWith(lowerQuery)) score += 60;
        else if (lowerName.includes(lowerQuery)) score += 40;
        else if (lowerPlaceholder.includes(lowerQuery) || lowerTitle.includes(lowerQuery)) score += 30;
        else if (lowerVal.includes(lowerQuery)) score += 25;
        else if (lowerText.includes(lowerQuery)) {
          const penalty = Math.min(20, Math.floor(text.length / 40));
          score += Math.max(5, 25 - penalty);
        } else if (lowerHref.includes(lowerQuery)) {
          score += 10;
        } else {
          continue;
        }
      }

      // Deferred bounding rect check only for actual matches.
      const domRect = el.getBoundingClientRect();
      if (visibleOnly && domRect.width <= 0 && domRect.height <= 0) continue;

      scored.push({
        score,
        el,
        role: elRole,
        tag,
        name,
        text,
        value,
        href,
        rect: rectToSummary(domRect),
      });
    }

    scored.sort((a, b) => b.score - a.score);

    const matches = scored.slice(0, limit).map((item) => {
      const ref = getOrAssignRef(item.el);
      const states = getElementStates(item.el);
      return {
        ref,
        role: item.role,
        tag: item.tag,
        name: item.name,
        text: item.text,
        ...(item.value !== undefined ? { value: item.value } : {}),
        ...(item.href ? { href: item.href } : {}),
        ...(states.length > 0 ? { states } : {}),
        rect: item.rect,
      };
    });

    return {
      ok: true,
      data: {
        count: matches.length,
        matches,
      },
    };
  }

  const FAST_CLICK_SELECTOR =
    'button, a[href], input, select, textarea, summary, [role="button"], [role="link"], [role="menuitem"], [role="tab"], [role="checkbox"], [role="radio"], [role="switch"], [role="option"], [onclick], [tabindex]';

  function scoreCandidateForText(el, lowerQuery, fallbackScan) {
    if (!el || isOverlayNode(el) || !isElementVisible(el)) return -1;
    const tag = el.tagName.toLowerCase();
    const role = getElementRole(el);
    const interactive = classifyInteractivity(el, role, false) > 0;
    if (fallbackScan && !interactive) {
      if (tag === 'body' || tag === 'html' || el.children.length > 6) return -1;
    }

    const name = getAccessibleName(el).toLowerCase();
    const text = normalizeWhitespace(el.textContent || '').toLowerCase();
    const placeholder = (el.getAttribute('placeholder') || '').toLowerCase();
    const title = (el.getAttribute('title') || '').toLowerCase();
    const val = String(getElementValue(el) ?? '').toLowerCase();

    let matchScore = 0;
    if (name === lowerQuery || text === lowerQuery) matchScore = 100;
    else if (name.startsWith(lowerQuery) || text.startsWith(lowerQuery)) matchScore = 60;
    else if (name.includes(lowerQuery)) matchScore = 40;
    else if (placeholder.includes(lowerQuery) || title.includes(lowerQuery)) matchScore = 30;
    else if (val.includes(lowerQuery)) matchScore = 25;
    else if (text.includes(lowerQuery)) {
      const penalty = Math.min(20, Math.floor(text.length / 40));
      matchScore = Math.max(5, 25 - penalty);
    } else {
      return -1;
    }

    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 && rect.height <= 0) return -1;
    return matchScore + (interactive ? 10 : 1);
  }

  function findInteractiveElementByText(query) {
    const lowerQuery = String(query || '').trim().toLowerCase();
    if (!lowerQuery) return null;

    let bestEl = null;
    let bestScore = -1;
    const fastCandidates = querySelectorAllDeep(FAST_CLICK_SELECTOR, true);
    for (const el of fastCandidates) {
      const score = scoreCandidateForText(el, lowerQuery, false);
      if (score > bestScore) {
        bestScore = score;
        bestEl = el;
        if (score >= 110) break;
      }
    }
    if (bestEl) return bestEl;

    const allCandidates = collectAllElements(document.body || document.documentElement, [], true);
    for (const el of allCandidates) {
      const score = scoreCandidateForText(el, lowerQuery, true);
      if (score > bestScore) {
        bestScore = score;
        bestEl = el;
      }
    }
    return bestEl;
  }

  function resolveTargetElement({ ref, text, selector, x, y }) {
    if (ref) {
      const el = resolveElementByRef(ref);
      if (!el) {
        return {
          error: {
            code: 'ELEMENT_NOT_FOUND',
            message: `Element ${ref} no longer exists on the page. Re-run chrome_read_page or chrome_find.`,
          },
        };
      }
      return { el, resolvedRef: ref };
    }

    if (selector) {
      let el = null;
      try {
        const direct = document.querySelector(selector);
        if (direct && !isOverlayNode(direct) && isElementVisible(direct)) {
          el = direct;
        } else {
          const deepMatches = querySelectorAllDeep(selector, true);
          el = deepMatches.find((node) => !isOverlayNode(node) && isElementVisible(node)) || direct || deepMatches[0] || null;
        }
      } catch (err) {
        return {
          error: {
            code: 'INVALID_PARAMS',
            message: `Invalid CSS selector "${selector}": ${err instanceof Error ? err.message : String(err)}`,
          },
        };
      }
      if (!el || isOverlayNode(el)) {
        return {
          error: {
            code: 'ELEMENT_NOT_FOUND',
            message: `No visible element matches selector "${selector}".`,
          },
        };
      }
      return { el, resolvedRef: getOrAssignRef(el) };
    }

    if (text) {
      const el = findInteractiveElementByText(text);
      if (!el) {
        return {
          error: {
            code: 'ELEMENT_NOT_FOUND',
            message: `No visible clickable element matches text "${text}".`,
          },
        };
      }
      return { el, resolvedRef: getOrAssignRef(el) };
    }

    if (typeof x === 'number' && typeof y === 'number') {
      const el = document.elementFromPoint(x, y);
      return { el: el && !isOverlayNode(el) ? el : null, resolvedRef: null };
    }

    return {
      error: {
        code: 'INVALID_PARAMS',
        message: 'Target requires ref, text, selector, or coordinates.',
      },
    };
  }

  function handleResolveRef({
    ref,
    text,
    selector,
    x,
    y,
    scrollIntoView = true,
    checkActiveFormControl = false,
    markForUpload = false,
    clearUploadMarker,
  }) {
    if (clearUploadMarker) {
      try {
        for (const el of querySelectorAllDeep(`[${UPLOAD_MARKER_ATTR}="${CSS.escape(String(clearUploadMarker))}"]`, true)) {
          el.removeAttribute(UPLOAD_MARKER_ATTR);
        }
      } catch {
        // Ignore
      }
      return { ok: true, data: { cleared: true } };
    }

    if (checkActiveFormControl && !ref && !text && !selector) {
      const active = document.activeElement;
      if (!active || active === document.body || active === document.documentElement || isOverlayNode(active)) {
        return {
          ok: true,
          data: {
            isFormControl: false,
            isSubmit: false,
            isSensitiveControl: false,
            isPassword: false,
          },
        };
      }
      const name = getAccessibleName(active);
      const sensitivity = inspectControlSensitivity(active, name);
      return {
        ok: true,
        data: {
          tag: active.tagName.toLowerCase(),
          role: getElementRole(active),
          name,
          ...sensitivity,
        },
      };
    }

    const resolved = resolveTargetElement({ ref, text, selector, x, y });
    if (resolved.error) {
      return { ok: false, error: resolved.error };
    }
    const el = resolved.el;
    if (!el) {
      return { ok: true, data: null };
    }

    let uploadMarker = null;
    if (markForUpload) {
      let fileInput = null;
      if (el.tagName === 'INPUT' && (/** @type {HTMLInputElement} */ (el).type || '').toLowerCase() === 'file') {
        fileInput = el;
      } else if (el.tagName === 'LABEL') {
        const ctrl = /** @type {HTMLLabelElement} */ (el).control;
        if (ctrl && ctrl.tagName === 'INPUT' && (/** @type {HTMLInputElement} */ (ctrl).type || '').toLowerCase() === 'file') {
          fileInput = ctrl;
        }
      }
      if (!fileInput && typeof el.querySelector === 'function') {
        fileInput = el.querySelector('input[type="file"]');
      }
      if (!fileInput) {
        return {
          ok: false,
          error: {
            code: 'INVALID_PARAMS',
            message: `Element ${ref || el.tagName.toLowerCase()} is not a file input (<input type="file">).`,
          },
        };
      }
      uploadMarker = `ag_u_${Date.now()}_${++uploadNonceSeq}`;
      fileInput.setAttribute(UPLOAD_MARKER_ATTR, uploadMarker);
      el = fileInput;
    }

    let domRect = el.getBoundingClientRect();
    if (scrollIntoView && !markForUpload) {
      const offscreen =
        domRect.top < 0 ||
        domRect.left < 0 ||
        domRect.bottom > window.innerHeight ||
        domRect.right > window.innerWidth;
      if (offscreen) {
        try {
          el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        } catch {
          el.scrollIntoView();
        }
        domRect = el.getBoundingClientRect();
      }
    }

    const rect = rectToSummary(domRect);
    const name = getAccessibleName(el);
    const sensitivity = inspectControlSensitivity(el, name);

    return {
      ok: true,
      data: {
        cx: rect.cx,
        cy: rect.cy,
        rect,
        tag: el.tagName.toLowerCase(),
        role: getElementRole(el),
        name,
        ...sensitivity,
        ...(uploadMarker ? { uploadMarker, uploadSelector: `[${UPLOAD_MARKER_ATTR}="${uploadMarker}"]` } : {}),
      },
    };
  }

  /**
   * Locate a child `<iframe>`/`<frame>` in this document matching `frameUrl` and return
   * its client bounding offset so subframe coordinates translate into top-level viewport space.
   */
  function handleFrameOffset({ frameUrl }) {
    if (typeof frameUrl !== 'string' || !frameUrl) {
      return { ok: true, data: { found: false, x: 0, y: 0 } };
    }

    const iframes = querySelectorAllDeep('iframe, frame', true);
    const normalizeUrl = (u) => {
      try {
        const parsed = new URL(u, window.location.href);
        return parsed.href;
      } catch {
        return String(u || '').trim();
      }
    };
    const stripHash = (u) => u.replace(/#.*$/, '').replace(/\/$/, '');

    const targetFull = normalizeUrl(frameUrl);
    const targetStripped = stripHash(targetFull);
    let targetOrigin = '';
    try {
      targetOrigin = new URL(targetFull).origin;
    } catch {
      targetOrigin = '';
    }

    let bestMatch = null;
    let originMatches = [];

    for (const frameEl of iframes) {
      const iframe = /** @type {HTMLIFrameElement} */ (frameEl);
      let liveHref = '';
      try {
        liveHref = iframe.contentWindow?.location?.href || '';
      } catch {
        // Cross-origin frame — fall back to src attribute
      }
      const attrSrc = iframe.getAttribute('src') ? normalizeUrl(iframe.getAttribute('src')) : '';
      const propSrc = iframe.src ? normalizeUrl(iframe.src) : '';

      if (liveHref === targetFull || attrSrc === targetFull || propSrc === targetFull) {
        bestMatch = iframe;
        break;
      }
      if (
        (liveHref && stripHash(liveHref) === targetStripped) ||
        (attrSrc && stripHash(attrSrc) === targetStripped) ||
        (propSrc && stripHash(propSrc) === targetStripped)
      ) {
        bestMatch = iframe;
        continue;
      }
      if (targetOrigin) {
        try {
          const srcOrigin = new URL(attrSrc || propSrc).origin;
          if (srcOrigin === targetOrigin) originMatches.push(iframe);
        } catch {
          // Ignore
        }
      }
    }

    if (!bestMatch && originMatches.length === 1) {
      bestMatch = originMatches[0];
    }

    if (!bestMatch) {
      return { ok: true, data: { found: false, x: 0, y: 0 } };
    }

    const rect = bestMatch.getBoundingClientRect();
    let borderLeft = 0;
    let borderTop = 0;
    try {
      const style = window.getComputedStyle(bestMatch);
      borderLeft = parseFloat(style.borderLeftWidth) || 0;
      borderTop = parseFloat(style.borderTopWidth) || 0;
    } catch {
      // Ignore
    }

    return {
      ok: true,
      data: {
        found: true,
        x: Math.round(rect.left + borderLeft),
        y: Math.round(rect.top + borderTop),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
    };
  }

  function handleDomClick({
    ref,
    text,
    selector,
    x,
    y,
    button = 'left',
    clickCount = 1,
    scrollIntoView = true,
  }) {
    const resolved = resolveTargetElement({ ref, text, selector, x, y });
    if (resolved.error) {
      return { ok: false, error: resolved.error };
    }
    const el = resolved.el;
    if (!el || isOverlayNode(el)) {
      return {
        ok: false,
        error: {
          code: 'ELEMENT_NOT_FOUND',
          message: 'No clickable element found at the target coordinates.',
        },
      };
    }

    let rect = getRectSummary(el);
    if (scrollIntoView && (ref || text || selector)) {
      const outOfView =
        rect.top < 0 ||
        rect.left < 0 ||
        rect.bottom > window.innerHeight ||
        rect.right > window.innerWidth;
      if (outOfView && typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        rect = getRectSummary(el);
      }
    }
    const cx = typeof x === 'number' && !ref && !text && !selector ? x : rect.cx;
    const cy = typeof y === 'number' && !ref && !text && !selector ? y : rect.cy;

    const buttonIndex = button === 'right' ? 2 : button === 'middle' ? 1 : 0;
    const common = {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: cx ?? 0,
      clientY: cy ?? 0,
      button: buttonIndex,
      detail: clickCount,
      view: window,
    };

    try {
      if (typeof (/** @type {HTMLElement} */ (el).focus) === 'function') {
        /** @type {HTMLElement} */ (el).focus({ preventScroll: true });
      }
      for (let i = 1; i <= clickCount; i++) {
        el.dispatchEvent(new PointerEvent('pointerdown', { ...common, detail: i }));
        el.dispatchEvent(new MouseEvent('mousedown', { ...common, detail: i }));
        el.dispatchEvent(new PointerEvent('pointerup', { ...common, detail: i }));
        el.dispatchEvent(new MouseEvent('mouseup', { ...common, detail: i }));
        if (button === 'left') {
          if (i === 1 && clickCount === 1 && typeof (/** @type {HTMLElement} */ (el).click) === 'function') {
            /** @type {HTMLElement} */ (el).click();
          } else {
            el.dispatchEvent(new MouseEvent('click', { ...common, detail: i }));
          }
        } else if (button === 'right') {
          el.dispatchEvent(new MouseEvent('contextmenu', { ...common, detail: i }));
        }
      }
      if (button === 'left' && clickCount >= 2) {
        el.dispatchEvent(new MouseEvent('dblclick', common));
      }
    } catch {
      if (typeof (/** @type {HTMLElement} */ (el).click) === 'function') {
        /** @type {HTMLElement} */ (el).click();
      }
    }

    const resultRef = resolved.resolvedRef || ref;
    return {
      ok: true,
      data: {
        x: cx ?? 0,
        y: cy ?? 0,
        ...(resultRef ? { ref: resultRef } : {}),
        button,
        clickCount,
        method: 'dom',
        target: {
          tag: el.tagName.toLowerCase(),
          role: getElementRole(el),
          name: getAccessibleName(el),
        },
      },
    };
  }

  function handleDomHover({ ref, text, selector, x, y, scrollIntoView = true }) {
    const resolved = resolveTargetElement({ ref, text, selector, x, y });
    if (resolved.error) {
      return { ok: false, error: resolved.error };
    }
    const el = resolved.el;
    if (!el || isOverlayNode(el)) {
      return {
        ok: false,
        error: {
          code: 'ELEMENT_NOT_FOUND',
          message: 'No element found at hover target.',
        },
      };
    }

    let rect = getRectSummary(el);
    if (scrollIntoView && (ref || text || selector)) {
      const outOfView =
        rect.top < 0 ||
        rect.left < 0 ||
        rect.bottom > window.innerHeight ||
        rect.right > window.innerWidth;
      if (outOfView && typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        rect = getRectSummary(el);
      }
    }
    const cx = typeof x === 'number' && !ref && !text && !selector ? x : rect.cx;
    const cy = typeof y === 'number' && !ref && !text && !selector ? y : rect.cy;

    const common = {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: cx ?? 0,
      clientY: cy ?? 0,
      view: window,
    };

    el.dispatchEvent(new PointerEvent('pointerover', common));
    el.dispatchEvent(new PointerEvent('pointerenter', { ...common, bubbles: false }));
    el.dispatchEvent(new MouseEvent('mouseover', common));
    el.dispatchEvent(new MouseEvent('mouseenter', { ...common, bubbles: false }));
    el.dispatchEvent(new MouseEvent('mousemove', common));

    const resultRef = resolved.resolvedRef || ref;
    return {
      ok: true,
      data: {
        x: cx ?? 0,
        y: cy ?? 0,
        ...(resultRef ? { ref: resultRef } : {}),
        method: 'dom',
      },
    };
  }

  function handleDomScroll({ direction, amount = 600, deltaX, deltaY, to, ref, intoView, measureOnly }) {
    const docEl = document.scrollingElement || document.documentElement;

    if (measureOnly) {
      return {
        ok: true,
        data: {
          scrollX: Math.round(window.scrollX),
          scrollY: Math.round(window.scrollY),
          scrollWidth: Math.round(docEl.scrollWidth),
          scrollHeight: Math.round(docEl.scrollHeight),
        },
      };
    }

    let targetEl = null;
    if (ref) {
      targetEl = resolveElementByRef(ref);
      if (!targetEl) {
        return {
          ok: false,
          error: {
            code: 'ELEMENT_NOT_FOUND',
            message: `Element ${ref} no longer exists on the page.`,
          },
        };
      }
      if (intoView) {
        try {
          targetEl.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        } catch {
          targetEl.scrollIntoView();
        }
        return {
          ok: true,
          data: {
            scrollX: Math.round(window.scrollX),
            scrollY: Math.round(window.scrollY),
            scrollWidth: Math.round(docEl.scrollWidth),
            scrollHeight: Math.round(docEl.scrollHeight),
            method: 'dom_fallback',
          },
        };
      }
    }

    let dx = typeof deltaX === 'number' ? deltaX : 0;
    let dy = typeof deltaY === 'number' ? deltaY : 0;
    if (direction === 'down') dy = amount;
    else if (direction === 'up') dy = -amount;
    else if (direction === 'right') dx = amount;
    else if (direction === 'left') dx = -amount;

    if (targetEl) {
      if (to === 'top') targetEl.scrollTop = 0;
      else if (to === 'bottom') targetEl.scrollTop = targetEl.scrollHeight;
      else targetEl.scrollBy({ left: dx, top: dy, behavior: 'instant' });

      return {
        ok: true,
        data: {
          scrollX: Math.round(targetEl.scrollLeft),
          scrollY: Math.round(targetEl.scrollTop),
          scrollWidth: Math.round(targetEl.scrollWidth),
          scrollHeight: Math.round(targetEl.scrollHeight),
          method: 'dom_fallback',
        },
      };
    }

    if (to === 'top') {
      window.scrollTo({ left: window.scrollX, top: 0, behavior: 'instant' });
    } else if (to === 'bottom') {
      window.scrollTo({ left: window.scrollX, top: docEl.scrollHeight, behavior: 'instant' });
    } else {
      window.scrollBy({ left: dx, top: dy, behavior: 'instant' });
    }

    return {
      ok: true,
      data: {
        scrollX: Math.round(window.scrollX),
        scrollY: Math.round(window.scrollY),
        scrollWidth: Math.round(docEl.scrollWidth),
        scrollHeight: Math.round(docEl.scrollHeight),
        method: 'dom_fallback',
      },
    };
  }

  function setNativeProperty(proto, el, prop, val) {
    const desc = Object.getOwnPropertyDescriptor(proto, prop);
    if (desc && typeof desc.set === 'function') {
      desc.set.call(el, val);
    } else {
      el[prop] = val;
    }
  }

  function handleFormInput({ ref, selector, allowActiveFallback = false, value, append = false, submit = false }) {
    let el = null;
    let resolvedRef = ref;
    if (ref || selector) {
      const resolved = resolveTargetElement({ ref, selector });
      if (resolved.error) {
        return { ok: false, error: resolved.error };
      }
      el = resolved.el;
      resolvedRef = resolved.resolvedRef || ref;
    } else if (allowActiveFallback) {
      const active = document.activeElement;
      if (active && active !== document.body && active !== document.documentElement && !isOverlayNode(active)) {
        el = active;
        resolvedRef = getOrAssignRef(active);
      } else {
        return {
          ok: false,
          error: {
            code: 'NO_ACTIVE_INPUT',
            message: 'No editable active element is focused.',
          },
        };
      }
    }
    if (!el) {
      return {
        ok: false,
        error: {
          code: 'ELEMENT_NOT_FOUND',
          message: `Element ${ref || selector || ''} no longer exists on the page.`,
        },
      };
    }

    try {
      const rect = el.getBoundingClientRect();
      if (rect.top < 0 || rect.bottom > window.innerHeight || rect.left < 0 || rect.right > window.innerWidth) {
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      }
    } catch {
      // Ignore
    }
    if (typeof (/** @type {HTMLElement} */ (el).focus) === 'function' && document.activeElement !== el) {
      /** @type {HTMLElement} */ (el).focus({ preventScroll: true });
    }

    const tag = el.tagName.toLowerCase();

    if (tag === 'input') {
      const input = /** @type {HTMLInputElement} */ (el);
      const type = (input.type || 'text').toLowerCase();

      if (type === 'checkbox' || type === 'radio') {
        const checked = typeof value === 'boolean' ? value : value === 'true' || value === 1;
        setNativeProperty(HTMLInputElement.prototype, input, 'checked', checked);
        input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        input.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
        return {
          ok: true,
          data: {
            ref,
            tag,
            type,
            value: checked,
            checked: input.checked,
          },
        };
      }

      const strVal = append ? `${input.value || ''}${String(value)}` : String(value);
      setNativeProperty(HTMLInputElement.prototype, input, 'value', strVal);
      input.dispatchEvent(
        new InputEvent('input', {
          bubbles: true,
          composed: true,
          inputType: 'insertText',
          data: String(value),
        })
      );
      input.dispatchEvent(new Event('change', { bubbles: true, composed: true }));

      if (submit && input.form) {
        if (typeof input.form.requestSubmit === 'function') {
          input.form.requestSubmit();
        } else {
          input.form.submit();
        }
      }

      return {
        ok: true,
        data: {
          ref,
          tag,
          type,
          value: type === 'password' ? '••••••••' : input.value,
        },
      };
    }

    if (tag === 'textarea') {
      const textarea = /** @type {HTMLTextAreaElement} */ (el);
      const strVal = append ? `${textarea.value || ''}${String(value)}` : String(value);
      setNativeProperty(HTMLTextAreaElement.prototype, textarea, 'value', strVal);
      textarea.dispatchEvent(
        new InputEvent('input', {
          bubbles: true,
          composed: true,
          inputType: 'insertText',
          data: String(value),
        })
      );
      textarea.dispatchEvent(new Event('change', { bubbles: true, composed: true }));

      if (submit) {
        if (textarea.form && typeof textarea.form.requestSubmit === 'function') {
          textarea.form.requestSubmit();
        } else {
          textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
          textarea.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
        }
      }

      return {
        ok: true,
        data: {
          ...(resolvedRef ? { ref: resolvedRef } : {}),
          tag,
          value: textarea.value,
        },
      };
    }

    if (tag === 'select') {
      const select = /** @type {HTMLSelectElement} */ (el);
      const targetStr = String(value);
      let matchedVal = null;

      for (const opt of Array.from(select.options)) {
        if (opt.value === targetStr) {
          matchedVal = opt.value;
          break;
        }
      }
      if (matchedVal === null) {
        const lower = targetStr.trim().toLowerCase();
        for (const opt of Array.from(select.options)) {
          if (normalizeWhitespace(opt.textContent || '').toLowerCase() === lower) {
            matchedVal = opt.value;
            break;
          }
        }
      }

      if (matchedVal === null) {
        return {
          ok: false,
          error: {
            code: 'INVALID_PARAMS',
            message: `Option "${targetStr}" not found in <select> element ${resolvedRef || ''}.`,
          },
        };
      }

      setNativeProperty(HTMLSelectElement.prototype, select, 'value', matchedVal);
      select.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      select.dispatchEvent(new Event('change', { bubbles: true, composed: true }));

      return {
        ok: true,
        data: {
          ...(resolvedRef ? { ref: resolvedRef } : {}),
          tag,
          value: select.value,
        },
      };
    }

    if (/** @type {HTMLElement} */ (el).isContentEditable) {
      const htmlEl = /** @type {HTMLElement} */ (el);
      const strVal = append ? `${htmlEl.textContent || ''}${String(value)}` : String(value);
      htmlEl.textContent = strVal;
      htmlEl.dispatchEvent(
        new InputEvent('input', {
          bubbles: true,
          composed: true,
          inputType: 'insertText',
          data: String(value),
        })
      );
      htmlEl.dispatchEvent(new Event('change', { bubbles: true, composed: true }));

      if (submit) {
        htmlEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
        htmlEl.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
      }

      return {
        ok: true,
        data: {
          ...(resolvedRef ? { ref: resolvedRef } : {}),
          tag,
          type: 'contenteditable',
          value: htmlEl.textContent || '',
        },
      };
    }

    return {
      ok: false,
      error: {
        code: allowActiveFallback ? 'NO_ACTIVE_INPUT' : 'INVALID_PARAMS',
        message: `Element ${resolvedRef || ''} (<${tag}>) is not a supported editable form control.`,
      },
    };
  }

  function pageContainsVisibleText(needle) {
    const lowerNeedle = needle.toLowerCase();
    // Fast negative short-circuit before walking the DOM with visibility checks.
    const rawBodyText = (document.body || document.documentElement)?.textContent || '';
    if (!rawBodyText.toLowerCase().includes(lowerNeedle)) {
      return false;
    }
    const res = handleGetPageText({ maxChars: 200000 });
    if (!res.ok) return false;
    return res.data.text.toLowerCase().includes(lowerNeedle);
  }

  function handleWait({ selector, text, textGone, timeoutMs = 10000 }) {
    const startedAt = Date.now();

    // Validate selector syntax up front
    if (selector) {
      try {
        document.querySelector(selector);
      } catch (err) {
        return Promise.resolve({
          ok: false,
          error: {
            code: 'INVALID_PARAMS',
            message: `Invalid CSS selector "${selector}": ${err instanceof Error ? err.message : String(err)}`,
          },
        });
      }
    }

    const checkCondition = () => {
      if (selector) {
        const matches = querySelectorAllDeep(selector, true);
        const visibleMatch = matches.some((el) => {
          if (isOverlayNode(el) || !isElementVisible(el)) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 || r.height > 0;
        });
        if (!visibleMatch) return false;
      }
      if (text) {
        if (!pageContainsVisibleText(text)) return false;
      }
      if (textGone) {
        if (pageContainsVisibleText(textGone)) return false;
      }
      return true;
    };

    const describeCondition = () => {
      const parts = [];
      if (selector) parts.push(`selector:${selector}`);
      if (text) parts.push(`text:${text}`);
      if (textGone) parts.push(`textGone:${textGone}`);
      return parts.join(' & ') || 'wait';
    };

    if (checkCondition()) {
      return Promise.resolve({
        ok: true,
        data: {
          matched: true,
          condition: describeCondition(),
          elapsedMs: Date.now() - startedAt,
          url: window.location.href,
        },
      });
    }

    return new Promise((resolve) => {
      let done = false;
      let observer = null;
      let pollId = null;
      let timeoutId = null;
      let evalThrottleId = null;

      const finish = (response) => {
        if (done) return;
        done = true;
        if (observer) observer.disconnect();
        if (pollId !== null) clearInterval(pollId);
        if (timeoutId !== null) clearTimeout(timeoutId);
        if (evalThrottleId !== null) clearTimeout(evalThrottleId);
        resolve(response);
      };

      const evaluate = () => {
        if (done) return;
        if (checkCondition()) {
          finish({
            ok: true,
            data: {
              matched: true,
              condition: describeCondition(),
              elapsedMs: Date.now() - startedAt,
              url: window.location.href,
            },
          });
        }
      };

      // Coalesce high-frequency React/SPA DOM mutation bursts instead of walking DOM per mutation.
      const scheduleEvaluate = () => {
        if (done || evalThrottleId !== null) return;
        evalThrottleId = setTimeout(() => {
          evalThrottleId = null;
          evaluate();
        }, 40);
      };

      observer = new MutationObserver(scheduleEvaluate);
      observer.observe(document.documentElement || document, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
      });

      pollId = setInterval(evaluate, 200);
      timeoutId = setTimeout(() => {
        finish({
          ok: false,
          error: {
            code: 'TIMEOUT',
            message: `Timed out after ${timeoutMs}ms waiting for ${describeCondition()}.`,
          },
        });
      }, timeoutMs);
    });
  }

  // --- Shadow DOM Active-Control Overlay & Set-of-Mark Annotations ---

  const OVERLAY_CSS = `
    :host {
      all: initial;
      position: fixed;
      inset: 0;
      pointer-events: none;
      z-index: 2147483647;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, sans-serif;
    }

    @keyframes ag-border-pulse {
      0%, 100% {
        box-shadow: inset 0 0 0 2.5px rgba(99, 102, 241, 0.85), inset 0 0 24px rgba(124, 58, 237, 0.28);
      }
      50% {
        box-shadow: inset 0 0 0 3px rgba(139, 92, 246, 0.98), inset 0 0 34px rgba(99, 102, 241, 0.4);
      }
    }

    @keyframes ag-dot-pulse {
      0%, 100% { transform: scale(1); opacity: 1; }
      50% { transform: scale(1.35); opacity: 0.65; }
    }

    @keyframes ag-ripple {
      0% { transform: translate(-50%, -50%) scale(0.25); opacity: 0.95; }
      100% { transform: translate(-50%, -50%) scale(1.75); opacity: 0; }
    }

    .ag-frame {
      position: fixed;
      inset: 0;
      pointer-events: none;
      opacity: 0;
      transition: opacity 220ms ease;
      box-shadow: inset 0 0 0 2.5px rgba(99, 102, 241, 0.85), inset 0 0 24px rgba(124, 58, 237, 0.28);
    }

    .ag-frame.visible {
      opacity: 1;
      animation: ag-border-pulse 2.4s ease-in-out infinite;
    }

    .ag-frame.paused {
      animation: none;
      box-shadow: inset 0 0 0 2.5px rgba(245, 158, 11, 0.85), inset 0 0 20px rgba(245, 158, 11, 0.22);
    }

    .ag-pill {
      position: fixed;
      bottom: 18px;
      left: 50%;
      transform: translateX(-50%) translateY(16px);
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 8px 10px 8px 14px;
      border-radius: 999px;
      background: rgba(15, 23, 42, 0.86);
      color: #F8FAFC;
      border: 1px solid rgba(129, 140, 248, 0.42);
      box-shadow: 0 12px 32px rgba(2, 6, 23, 0.45), 0 0 0 1px rgba(255, 255, 255, 0.06) inset;
      backdrop-filter: blur(14px);
      -webkit-backdrop-filter: blur(14px);
      pointer-events: auto;
      opacity: 0;
      visibility: hidden;
      transition: opacity 180ms ease, transform 200ms cubic-bezier(0.22, 1, 0.36, 1), visibility 180ms ease;
      max-width: min(92vw, 560px);
    }

    .ag-pill.visible {
      opacity: 1;
      visibility: visible;
      transform: translateX(-50%) translateY(0);
    }

    .ag-dot {
      width: 9px;
      height: 9px;
      border-radius: 50%;
      background: #818CF8;
      box-shadow: 0 0 10px rgba(129, 140, 248, 0.9);
      flex-shrink: 0;
    }

    .ag-dot.active {
      background: #34D399;
      box-shadow: 0 0 10px rgba(52, 211, 153, 0.95);
      animation: ag-dot-pulse 1.1s ease-in-out infinite;
    }

    .ag-dot.paused {
      background: #F59E0B;
      box-shadow: 0 0 10px rgba(245, 158, 11, 0.85);
      animation: none;
    }

    .ag-brand {
      font-size: 12px;
      font-weight: 650;
      letter-spacing: 0.01em;
      color: #E0E7FF;
      flex-shrink: 0;
    }

    .ag-sep {
      width: 1px;
      height: 14px;
      background: rgba(148, 163, 184, 0.3);
      flex-shrink: 0;
    }

    .ag-label {
      font-size: 12px;
      color: #CBD5E1;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      max-width: 260px;
    }

    .ag-actions {
      display: flex;
      align-items: center;
      gap: 6px;
      margin-left: 4px;
      flex-shrink: 0;
    }

    .ag-btn {
      appearance: none;
      border: 1px solid rgba(148, 163, 184, 0.3);
      background: rgba(30, 41, 59, 0.85);
      color: #F1F5F9;
      font-size: 11px;
      font-weight: 600;
      line-height: 1;
      padding: 6px 10px;
      border-radius: 999px;
      cursor: pointer;
      transition: background 140ms ease, border-color 140ms ease, transform 100ms ease;
    }

    .ag-btn:hover {
      background: rgba(51, 65, 85, 0.95);
      border-color: rgba(165, 180, 252, 0.55);
    }

    .ag-btn:active {
      transform: scale(0.96);
    }

    .ag-btn-stop {
      border-color: rgba(248, 113, 113, 0.45);
      background: rgba(127, 29, 29, 0.72);
      color: #FEE2E2;
    }

    .ag-btn-stop:hover {
      background: rgba(185, 28, 28, 0.9);
      border-color: rgba(252, 165, 165, 0.7);
    }

    .ag-ripple {
      position: fixed;
      width: 34px;
      height: 34px;
      border-radius: 50%;
      border: 2.5px solid #818CF8;
      background: rgba(124, 58, 237, 0.18);
      box-shadow: 0 0 14px rgba(99, 102, 241, 0.7);
      pointer-events: none;
      animation: ag-ripple 450ms cubic-bezier(0.16, 1, 0.3, 1) forwards;
    }

    .ag-annotations-layer {
      position: fixed;
      inset: 0;
      pointer-events: none;
    }

    .ag-som-box {
      position: fixed;
      border: 1.5px solid rgba(79, 70, 229, 0.82);
      background: rgba(99, 102, 241, 0.06);
      border-radius: 3px;
      pointer-events: none;
    }

    .ag-som-badge {
      position: fixed;
      padding: 1px 5px;
      border-radius: 4px;
      background: #4F46E5;
      color: #FFFFFF;
      border: 1px solid #FFFFFF;
      box-shadow: 0 2px 6px rgba(2, 6, 23, 0.55);
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 10px;
      font-weight: 700;
      line-height: 1.3;
      letter-spacing: 0.01em;
      white-space: nowrap;
      pointer-events: none;
    }

    .ag-confirm-card {
      position: fixed;
      bottom: 72px;
      left: 50%;
      transform: translateX(-50%) translateY(12px);
      width: min(92vw, 400px);
      padding: 14px 16px;
      border-radius: 14px;
      background: rgba(15, 23, 42, 0.94);
      color: #F8FAFC;
      border: 1px solid rgba(129, 140, 248, 0.52);
      box-shadow: 0 18px 46px rgba(2, 6, 23, 0.6), 0 0 0 1px rgba(255, 255, 255, 0.06) inset;
      backdrop-filter: blur(16px);
      -webkit-backdrop-filter: blur(16px);
      pointer-events: auto;
      opacity: 0;
      visibility: hidden;
      transition: opacity 180ms ease, transform 200ms cubic-bezier(0.22, 1, 0.36, 1), visibility 180ms ease;
    }

    .ag-confirm-card.visible {
      opacity: 1;
      visibility: visible;
      transform: translateX(-50%) translateY(0);
    }

    .ag-confirm-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 8px;
    }

    .ag-confirm-title {
      font-size: 13px;
      font-weight: 700;
      color: #E0E7FF;
    }

    .ag-confirm-timer {
      font-size: 11px;
      font-weight: 600;
      color: #FBBF24;
      background: rgba(245, 158, 11, 0.14);
      border: 1px solid rgba(245, 158, 11, 0.35);
      border-radius: 999px;
      padding: 2px 8px;
    }

    .ag-confirm-meta {
      font-size: 11px;
      color: #94A3B8;
      margin-bottom: 6px;
      word-break: break-word;
    }

    .ag-confirm-summary {
      font-size: 12.5px;
      line-height: 1.45;
      color: #F1F5F9;
      margin-bottom: 12px;
      word-break: break-word;
    }

    .ag-confirm-buttons {
      display: flex;
      flex-wrap: wrap;
      justify-content: flex-end;
      gap: 8px;
    }

    .ag-btn-approve {
      border-color: rgba(52, 211, 153, 0.5);
      background: rgba(6, 95, 70, 0.85);
      color: #ECFDF5;
    }

    .ag-btn-approve:hover {
      background: rgba(4, 120, 87, 0.95);
    }

    .ag-btn-trust {
      border-color: rgba(129, 140, 248, 0.55);
      background: rgba(67, 56, 202, 0.82);
      color: #EEF2FF;
    }

    .ag-btn-trust:hover {
      background: rgba(79, 70, 229, 0.95);
    }
  `;

  let overlayState = null;

  function ensureOverlay() {
    if (overlayState && overlayState.host.isConnected) {
      return overlayState;
    }

    const host = document.createElement('div');
    host.id = OVERLAY_HOST_ID;
    host.setAttribute('aria-hidden', 'true');
    const shadow = host.attachShadow({ mode: 'open' });

    const styleEl = document.createElement('style');
    styleEl.textContent = OVERLAY_CSS;
    shadow.appendChild(styleEl);

    // Viewport glow frame
    const frame = document.createElement('div');
    frame.className = 'ag-frame';
    shadow.appendChild(frame);

    // Set-of-Mark annotations layer
    const annotationsLayer = document.createElement('div');
    annotationsLayer.className = 'ag-annotations-layer';
    shadow.appendChild(annotationsLayer);

    // Inline confirmation modal card
    const confirmCard = document.createElement('div');
    confirmCard.className = 'ag-confirm-card';

    const confirmHeader = document.createElement('div');
    confirmHeader.className = 'ag-confirm-header';
    const confirmTitle = document.createElement('span');
    confirmTitle.className = 'ag-confirm-title';
    confirmTitle.textContent = 'Confirm Sensitive Action';
    const confirmTimer = document.createElement('span');
    confirmTimer.className = 'ag-confirm-timer';
    confirmTimer.textContent = '60s';
    confirmHeader.appendChild(confirmTitle);
    confirmHeader.appendChild(confirmTimer);

    const confirmMeta = document.createElement('div');
    confirmMeta.className = 'ag-confirm-meta';

    const confirmSummary = document.createElement('div');
    confirmSummary.className = 'ag-confirm-summary';

    const confirmButtons = document.createElement('div');
    confirmButtons.className = 'ag-confirm-buttons';

    const btnDeny = document.createElement('button');
    btnDeny.type = 'button';
    btnDeny.className = 'ag-btn ag-btn-stop';
    btnDeny.textContent = 'Deny';

    const btnTrust = document.createElement('button');
    btnTrust.type = 'button';
    btnTrust.className = 'ag-btn ag-btn-trust';
    btnTrust.textContent = 'Trust Domain & Approve';

    const btnApprove = document.createElement('button');
    btnApprove.type = 'button';
    btnApprove.className = 'ag-btn ag-btn-approve';
    btnApprove.textContent = 'Approve';

    confirmButtons.appendChild(btnDeny);
    confirmButtons.appendChild(btnTrust);
    confirmButtons.appendChild(btnApprove);

    confirmCard.appendChild(confirmHeader);
    confirmCard.appendChild(confirmMeta);
    confirmCard.appendChild(confirmSummary);
    confirmCard.appendChild(confirmButtons);
    shadow.appendChild(confirmCard);

    // Floating control pill
    const pill = document.createElement('div');
    pill.className = 'ag-pill';

    const dot = document.createElement('span');
    dot.className = 'ag-dot';

    const brand = document.createElement('span');
    brand.className = 'ag-brand';
    brand.textContent = 'Antigravity';

    const sep = document.createElement('span');
    sep.className = 'ag-sep';

    const label = document.createElement('span');
    label.className = 'ag-label';
    label.textContent = 'Controlling tab';

    const actions = document.createElement('div');
    actions.className = 'ag-actions';

    const btnPause = document.createElement('button');
    btnPause.type = 'button';
    btnPause.className = 'ag-btn';
    btnPause.textContent = 'Pause';
    btnPause.addEventListener('click', (e) => {
      e.stopPropagation();
      try {
        chrome.runtime.sendMessage({ type: MSG.CS_USER_PAUSE });
      } catch {
        // Ignore if extension context invalidated
      }
    });

    const btnStop = document.createElement('button');
    btnStop.type = 'button';
    btnStop.className = 'ag-btn ag-btn-stop';
    btnStop.textContent = 'Stop';
    btnStop.addEventListener('click', (e) => {
      e.stopPropagation();
      try {
        chrome.runtime.sendMessage({ type: MSG.CS_USER_STOP });
      } catch {
        // Ignore
      }
      hideOverlay();
    });

    actions.appendChild(btnPause);
    actions.appendChild(btnStop);

    pill.appendChild(dot);
    pill.appendChild(brand);
    pill.appendChild(sep);
    pill.appendChild(label);
    pill.appendChild(actions);
    shadow.appendChild(pill);

    // Click ripple container
    const rippleLayer = document.createElement('div');
    shadow.appendChild(rippleLayer);

    (document.documentElement || document.body).appendChild(host);

    const state = {
      host,
      shadow,
      frame,
      annotationsLayer,
      pill,
      dot,
      label,
      btnPause,
      confirmCard,
      confirmMeta,
      confirmSummary,
      confirmTimer,
      btnApprove,
      btnTrust,
      btnDeny,
      rippleLayer,
      idleHideTimer: null,
      activeConfirmRequestId: null,
      confirmCountdownTimer: null,
      activeHandoffRequestId: null,
      handoffCountdownTimer: null,
      handoffMode: false,
    };

    const sendConfirmDecision = (approved, trustDomain) => {
      if (state.handoffMode) {
        const reqId = state.activeHandoffRequestId;
        if (!reqId) return;
        dismissHandoffPrompt(reqId);
        try {
          chrome.runtime.sendMessage({
            type: MSG.CS_HANDOFF_RESPONSE,
            requestId: reqId,
            resumed: Boolean(approved),
          });
        } catch {
          // Ignore
        }
        return;
      }
      const reqId = state.activeConfirmRequestId;
      if (!reqId) return;
      dismissConfirmPrompt(reqId);
      try {
        chrome.runtime.sendMessage({
          type: MSG.CS_CONFIRM_RESPONSE,
          requestId: reqId,
          approved,
          trustDomain,
        });
      } catch {
        // Ignore
      }
    };

    btnApprove.addEventListener('click', (e) => {
      e.stopPropagation();
      sendConfirmDecision(true, false);
    });
    btnTrust.addEventListener('click', (e) => {
      e.stopPropagation();
      sendConfirmDecision(true, true);
    });
    btnDeny.addEventListener('click', (e) => {
      e.stopPropagation();
      sendConfirmDecision(false, false);
    });

    overlayState = state;
    return state;
  }

  function clearIdleHideTimer() {
    if (overlayState?.idleHideTimer !== null && overlayState?.idleHideTimer !== undefined) {
      clearTimeout(overlayState.idleHideTimer);
      overlayState.idleHideTimer = null;
    }
  }

  function scheduleIdleHide() {
    clearIdleHideTimer();
    if (!overlayState) return;
    if (overlayState.activeConfirmRequestId) return;
    overlayState.idleHideTimer = setTimeout(() => {
      hideOverlay();
    }, OVERLAY_IDLE_HIDE_MS);
  }

  function hideOverlay() {
    if (!overlayState) return;
    clearIdleHideTimer();
    overlayState.frame.classList.remove('visible', 'paused');
    overlayState.pill.classList.remove('visible');
    overlayState.dot.classList.remove('active', 'paused');
  }

  function updateOverlay({ visible, active, paused, actionLabel }) {
    if (!visible) {
      hideOverlay();
      return;
    }
    const ui = ensureOverlay();
    ui.frame.classList.add('visible');
    ui.frame.classList.toggle('paused', Boolean(paused));
    ui.pill.classList.add('visible');

    ui.dot.classList.toggle('active', Boolean(active) && !paused);
    ui.dot.classList.toggle('paused', Boolean(paused));

    ui.label.textContent = actionLabel || (paused ? 'Paused by user' : active ? 'Working...' : 'Ready');
    ui.btnPause.disabled = Boolean(paused);
    ui.btnPause.textContent = paused ? 'Paused' : 'Pause';

    if (active) {
      clearIdleHideTimer();
    } else {
      scheduleIdleHide();
    }
  }

  function showClickRipple(x, y) {
    if (typeof x !== 'number' || typeof y !== 'number') return;
    const ui = ensureOverlay();
    const ring = document.createElement('div');
    ring.className = 'ag-ripple';
    ring.style.left = `${x}px`;
    ring.style.top = `${y}px`;
    ui.rippleLayer.appendChild(ring);
    setTimeout(() => {
      ring.remove();
    }, 480);
  }

  /**
   * Render Set-of-Mark numbered `ref_N` badges over visible interactive elements inside
   * the Shadow DOM overlay using pure DOM builders (zero `innerHTML`).
   */
  function handleAnnotateShow({ maxBadges = 80, includeShadowDom = true, extraAnnotations = [] }) {
    const readRes = handleReadPage({
      filter: 'interactive',
      depth: 15,
      viewportOnly: true,
      maxChars: 100000,
      includeShadowDom: includeShadowDom !== false,
    });
    if (!readRes.ok) return readRes;

    const topItems = readRes.data.elements.map((el) => ({
      ref: el.ref,
      role: el.role,
      name: el.name,
      rect: el.rect,
    }));
    const merged = Array.isArray(extraAnnotations) && extraAnnotations.length > 0
      ? [...topItems, ...extraAnnotations]
      : topItems;

    const cap = Math.max(1, Math.min(200, Number(maxBadges) || 80));
    const annotations = merged.slice(0, cap);

    const ui = ensureOverlay();
    ui.annotationsLayer.replaceChildren();

    const frag = document.createDocumentFragment();
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    for (const item of annotations) {
      const r = item.rect;
      if (!r || (r.width <= 0 && r.height <= 0)) continue;

      const box = document.createElement('div');
      box.className = 'ag-som-box';
      box.style.left = `${Math.max(0, r.x)}px`;
      box.style.top = `${Math.max(0, r.y)}px`;
      box.style.width = `${Math.max(2, Math.min(vw - Math.max(0, r.x), r.width))}px`;
      box.style.height = `${Math.max(2, Math.min(vh - Math.max(0, r.y), r.height))}px`;
      frag.appendChild(box);

      const badge = document.createElement('div');
      badge.className = 'ag-som-badge';
      badge.textContent = String(item.ref);
      const badgeLeft = Math.max(2, Math.min(vw - 44, r.x));
      const badgeTop = Math.max(2, Math.min(vh - 18, r.y > 16 ? r.y - 14 : r.y + 2));
      badge.style.left = `${badgeLeft}px`;
      badge.style.top = `${badgeTop}px`;
      frag.appendChild(badge);
    }

    ui.annotationsLayer.appendChild(frag);
    return {
      ok: true,
      data: {
        annotations,
      },
    };
  }

  function handleAnnotateHide() {
    if (overlayState?.annotationsLayer) {
      overlayState.annotationsLayer.replaceChildren();
    }
    return { ok: true };
  }

  function showConfirmPrompt({ requestId, action, summary, domain, timeoutMs = 60000 }) {
    const ui = ensureOverlay();
    clearIdleHideTimer();

    if (ui.confirmCountdownTimer !== null) {
      clearInterval(ui.confirmCountdownTimer);
      ui.confirmCountdownTimer = null;
    }

    ui.activeConfirmRequestId = requestId;
    ui.confirmMeta.textContent = domain ? `${action} • ${domain}` : String(action || '');
    ui.confirmSummary.textContent = String(summary || 'Approve sensitive browser action?');
    ui.btnTrust.style.display = domain ? '' : 'none';

    const expiresAt = Date.now() + Math.max(1000, Number(timeoutMs) || 60000);
    const updateCountdown = () => {
      const secs = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
      ui.confirmTimer.textContent = `${secs}s`;
      if (secs <= 0 && ui.activeConfirmRequestId === requestId) {
        dismissConfirmPrompt(requestId);
      }
    };
    updateCountdown();
    ui.confirmCountdownTimer = setInterval(updateCountdown, 500);

    ui.frame.classList.add('visible');
    ui.pill.classList.add('visible');
    ui.confirmCard.classList.add('visible');
  }

  function dismissConfirmPrompt(requestId) {
    if (!overlayState) return;
    if (requestId && overlayState.activeConfirmRequestId !== requestId) return;
    overlayState.activeConfirmRequestId = null;
    if (overlayState.confirmCountdownTimer !== null) {
      clearInterval(overlayState.confirmCountdownTimer);
      overlayState.confirmCountdownTimer = null;
    }
    overlayState.confirmCard.classList.remove('visible');
    scheduleIdleHide();
  }

  function showHandoffPrompt({ requestId, reason = 'custom', message = '', domain = '', timeoutMs = 300000 }) {
    const state = ensureOverlay();
    clearIdleHide();
    if (state.handoffCountdownTimer !== null) {
      clearInterval(state.handoffCountdownTimer);
      state.handoffCountdownTimer = null;
    }

    state.handoffMode = true;
    state.activeHandoffRequestId = requestId;
    const titleNode = state.confirmCard.querySelector('.ag-confirm-title');
    if (titleNode) {
      titleNode.textContent = `Your Turn (${String(reason).toUpperCase()})`;
    }
    state.confirmMeta.textContent = domain ? `Human handoff on ${domain}` : 'Human handoff requested';
    state.confirmSummary.textContent = message || 'Complete the manual step, then click Continue Agent.';
    state.btnTrust.style.display = 'none';
    state.btnApprove.textContent = 'Continue Agent';
    state.btnDeny.textContent = 'Cancel';

    const deadline = Date.now() + Math.max(5000, Number(timeoutMs) || 300000);
    const updateCountdown = () => {
      const remainingSec = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      state.confirmTimer.textContent = `${remainingSec}s`;
      if (remainingSec <= 0 && state.handoffCountdownTimer !== null) {
        clearInterval(state.handoffCountdownTimer);
        state.handoffCountdownTimer = null;
      }
    };
    updateCountdown();
    state.handoffCountdownTimer = setInterval(updateCountdown, 500);

    state.confirmCard.classList.add('visible');
  }

  function dismissHandoffPrompt(requestId) {
    if (!overlayState) return;
    if (requestId && overlayState.activeHandoffRequestId && overlayState.activeHandoffRequestId !== requestId) {
      return;
    }
    overlayState.activeHandoffRequestId = null;
    overlayState.handoffMode = false;
    if (overlayState.handoffCountdownTimer !== null) {
      clearInterval(overlayState.handoffCountdownTimer);
      overlayState.handoffCountdownTimer = null;
    }
    const titleNode = overlayState.confirmCard.querySelector('.ag-confirm-title');
    if (titleNode) {
      titleNode.textContent = 'Confirm Sensitive Action';
    }
    overlayState.btnTrust.style.display = '';
    overlayState.btnApprove.textContent = 'Approve';
    overlayState.btnDeny.textContent = 'Deny';
    overlayState.confirmCard.classList.remove('visible');
    scheduleIdleHide();
  }

  // --- Chrome Runtime Message Listener ---

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg.type !== 'string') return false;

    try {
      switch (msg.type) {
        case MSG.CS_PING:
          sendResponse({ ok: true, ready: true });
          return false;

        case MSG.CS_READ_PAGE:
          sendResponse(handleReadPage(msg));
          return false;

        case MSG.CS_GET_PAGE_TEXT:
          sendResponse(handleGetPageText(msg));
          return false;

        case MSG.CS_FIND:
          sendResponse(handleFind(msg));
          return false;

        case MSG.CS_RESOLVE_REF:
          sendResponse(handleResolveRef(msg));
          return false;

        case MSG.CS_FRAME_OFFSET:
          sendResponse(handleFrameOffset(msg));
          return false;

        case MSG.CS_DOM_CLICK:
          sendResponse(handleDomClick(msg));
          return false;

        case MSG.CS_DOM_HOVER:
          sendResponse(handleDomHover(msg));
          return false;

        case MSG.CS_DOM_SCROLL:
          sendResponse(handleDomScroll(msg));
          return false;

        case MSG.CS_FORM_INPUT:
          sendResponse(handleFormInput(msg));
          return false;

        case MSG.CS_WAIT:
          handleWait(msg)
            .then((res) => sendResponse(res))
            .catch((err) =>
              sendResponse({
                ok: false,
                error: {
                  code: 'EXECUTION_ERROR',
                  message: err instanceof Error ? err.message : String(err),
                },
              })
            );
          return true;

        case MSG.CS_OVERLAY_UPDATE:
          updateOverlay(msg);
          sendResponse({ ok: true });
          return false;

        case MSG.CS_SHOW_CLICK_RIPPLE:
          showClickRipple(msg.x, msg.y);
          sendResponse({ ok: true });
          return false;

        case MSG.CS_ANNOTATE_SHOW:
          sendResponse(handleAnnotateShow(msg));
          return false;

        case MSG.CS_ANNOTATE_HIDE:
          sendResponse(handleAnnotateHide());
          return false;

        case MSG.CS_CONFIRM_PROMPT:
          showConfirmPrompt(msg);
          sendResponse({ ok: true });
          return false;

        case MSG.CS_CONFIRM_DISMISS:
          dismissConfirmPrompt(msg.requestId);
          sendResponse({ ok: true });
          return false;

        case MSG.CS_HANDOFF_PROMPT:
          showHandoffPrompt(msg);
          sendResponse({ ok: true });
          return false;

        case MSG.CS_HANDOFF_DISMISS:
          dismissHandoffPrompt(msg.requestId);
          sendResponse({ ok: true });
          return false;

        default:
          return false;
      }
    } catch (err) {
      sendResponse({
        ok: false,
        error: {
          code: 'EXECUTION_ERROR',
          message: err instanceof Error ? err.message : String(err),
        },
      });
      return false;
    }
  });
})();
