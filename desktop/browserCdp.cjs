// Main-process CDP driver for the panel's <webview> guest tabs.
// Shares the single debugger attachment per webContents (used by Emulation.setEmulatedMedia in main.cjs).
// Tracks console errors, enforces http(s)-only navigation, masks password fields, never reads cookies/storage,
// and immediately interrupts any running agent action on human click/keypress or "Retomar".
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const {
  BROWSER_ELEMENTS_MAX,
  BROWSER_ERRORS_MAX,
  clampScrollAmount,
  clampWaitTimeout,
  findElementByText,
  formatInteractiveElements,
  isAllowedBrowserUrl,
  normalizeScrollDirection,
  pageCheckError,
  sensitivePress,
  trimVisibleText,
} = require('../dist/shared/browserControl.js')

const states = new WeakMap()

function stateOf(view) {
  let st = states.get(view)
  if (!st) {
    st = {
      hooked: false,
      errors: [],
      loadError: null,
      dispatchingInput: 0,
      inputGraceTimer: null,
      activeAction: null,
      focusEmulated: false,
      focusReleaseTimer: null,
      pressedAt: 0,
    }
    states.set(view, st)
  }
  return st
}

function interruptBrowserGuest(view) {
  if (!view) return
  const st = states.get(view)
  if (!st?.activeAction) return
  st.activeAction.interrupted = true
  try {
    st.activeAction.abort()
  } catch {}
}

function attachBrowserGuest(view) {
  if (!view || view.isDestroyed()) return
  const st = stateOf(view)
  if (st.hooked) return
  st.hooked = true
  void inHost(view, FOCUS_KEEPER)

  view.on('console-message', (e) => {
    const level = typeof e === 'object' && e !== null ? e.level : undefined
    const msg = typeof e === 'object' && e !== null ? e.message : ''
    if (level !== 'error' && level !== 3) return
    const clean = String(msg || '').replace(/\s+/g, ' ').trim().slice(0, 500)
    if (!clean) return
    if (st.errors[st.errors.length - 1] === clean) return
    st.errors.push(clean)
    if (st.errors.length > BROWSER_ERRORS_MAX) st.errors.shift()
  })

  view.on('did-start-navigation', (e) => {
    if (e && e.isMainFrame && !e.isSameDocument && !e.isInPlace) {
      st.errors = []
      st.loadError = null
    }
  })
  view.on('did-fail-load', (_e, code, description, _url, isMainFrame) => {
    if (!isMainFrame || code === -3) return // -3: replaced by another navigation
    st.loadError = `load_failed: ${description || code}`
    st.errors = [st.loadError]
  })

  const onHumanInput = () => {
    st.pressedAt = Date.now()
    if (st.dispatchingInput > 0 || !st.activeAction) return
    interruptBrowserGuest(view)
  }

  view.on('input-event', (_e, input) => {
    if (!input || typeof input.type !== 'string') return
    if (input.type === 'mouseDown' || input.type === 'keyDown' || input.type === 'rawKeyDown' || input.type === 'touchStart') {
      onHumanInput()
    }
  })

  view.on('before-input-event', (_e, input) => {
    if (input && input.type === 'keyDown') onHumanInput()
  })

  view.on('destroyed', () => {
    interruptBrowserGuest(view)
    if (st.inputGraceTimer) {
      clearTimeout(st.inputGraceTimer)
      st.inputGraceTimer = null
    }
    if (st.focusReleaseTimer) {
      clearTimeout(st.focusReleaseTimer)
      st.focusReleaseTimer = null
    }
  })
}

/** Whether a page may open a tab now: one per press or key in it, within 5 s, as browsers do. Asking uses the press up. */
function mayOpenTab(view) {
  const st = stateOf(view)
  const ok = Date.now() - st.pressedAt <= 5_000
  st.pressedAt = 0
  return ok
}

// A page that crashed or never answers leaves a command waiting forever: it ends with the page, or after `ms`.
function send(view, method, params, ms = 10_000) {
  return new Promise((resolve, reject) => {
    const end = (settle, value) => {
      clearTimeout(timer)
      view.removeListener('render-process-gone', gone)
      settle(value)
    }
    const gone = () => end(reject, new Error('page_crashed'))
    const timer = setTimeout(() => end(reject, new Error('page_not_responding')), ms)
    view.once('render-process-gone', gone)
    view.debugger.sendCommand(method, params).then((value) => end(resolve, value), (err) => end(reject, err))
  })
}

function ensureDebugger(view) {
  if (!view.debugger.isAttached()) view.debugger.attach('1.3')
}

// A focus-emulated guest counts as visible: a hidden or minimized tab keeps painting and running timers while the
// agent drives it (CDP input needs no OS focus), and unthrottled it gets frames even with the window minimized.
// Released when idle so hidden tabs throttle again.
async function holdFocusEmulation(view, st) {
  if (st.focusReleaseTimer) {
    clearTimeout(st.focusReleaseTimer)
    st.focusReleaseTimer = null
  }
  if (!st.focusEmulated) {
    try { view.setBackgroundThrottling(false) } catch {}
    try {
      await send(view, 'Emulation.setFocusEmulationEnabled', { enabled: true })
    } catch {}
    st.focusEmulated = true
  }
}

const hosts = new Map() // window webContents -> { n, wake, css } while captures keep it drawing
// A browser whose panel is closed is parked off-view (panel.css, browser.css), where nothing is drawn: for the capture it
// comes into the window, unseen and out of reach.
const IN_VIEW = '.panel-bg, .br[data-off] { left: 0 !important; opacity: 0 !important; z-index: -1 !important; }'

// A page inside the window only has a picture while the window itself draws, and Chromium stops that when it is covered or
// minimized: capturePage then fails, or never answers. The window draws in the background just for the capture.
async function capturePage(view) {
  const host = view.hostWebContents ?? view
  let on = hosts.get(host)
  if (!on) {
    hosts.set(host, on = { n: 0, wake: host.getBackgroundThrottling() }) // a window made to always draw stays so
    if (on.wake) host.setBackgroundThrottling(false)
  }
  if (host !== view) on.css ??= host.insertCSS(IN_VIEW).catch(() => null) // the window's own picture may have come first
  on.n++
  const within = (ms, work) => {
    let timer
    return Promise.race([work, new Promise((_, no) => (timer = setTimeout(no, ms, new Error('capture_failed'))))]).finally(() => clearTimeout(timer))
  }
  try {
    await within(1_000, on.css).catch(() => {})
    for (let tries = 0; ; tries++) {
      try {
        // What was drawn before can be an older page: two frames, then the picture.
        await within(500, view.mainFrame.executeJavaScript('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(0))))')).catch(() => {})
        const img = await within(1_000, view.capturePage())
        if (!img.isEmpty()) return img
        throw new Error('capture_failed')
      } catch (err) {
        if (tries === 3 || view.isDestroyed()) throw err
        await new Promise((r) => setTimeout(r, 100))
      }
    }
  } finally {
    if (!--on.n) {
      hosts.delete(host)
      if (on.wake && !host.isDestroyed()) host.setBackgroundThrottling(true)
      void on.css?.then((key) => key && !host.isDestroyed() && host.removeInsertedCSS(key)).catch(() => {})
    }
  }
}

async function withAgentInput(st, fn) {
  if (st.inputGraceTimer) {
    clearTimeout(st.inputGraceTimer)
    st.inputGraceTimer = null
  }
  st.dispatchingInput++
  try {
    return await fn()
  } finally {
    // Keep a short grace window so Electron's queued input-event notifications from our own CDP calls are ignored.
    st.inputGraceTimer = setTimeout(() => {
      st.inputGraceTimer = null
      st.dispatchingInput = Math.max(0, st.dispatchingInput - 1)
    }, 80)
  }
}

async function evalValue(view, expression) {
  const res = await send(view, 'Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: false,
  })
  if (res?.exceptionDetails) {
    throw new Error(res.exceptionDetails.text || 'eval_failed')
  }
  return res?.result?.value
}

function sleepInterruptible(ms, signal) {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(t)
      resolve()
    }
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

const DEEP_HELPERS = `
  const isElem = (el) => Boolean(el && el.nodeType === 1 && typeof el.getBoundingClientRect === 'function');
  const frameOffset = (el) => {
    let x = 0, y = 0;
    let win = el && el.ownerDocument && el.ownerDocument.defaultView;
    while (win && win !== window) {
      let fe;
      try { fe = win.frameElement; } catch { break; }
      if (!fe) break;
      const fr = fe.getBoundingClientRect();
      x += fr.left + (fe.clientLeft || 0);
      y += fr.top + (fe.clientTop || 0);
      win = fe.ownerDocument && fe.ownerDocument.defaultView;
    }
    return { x, y };
  };
  const walkRoots = () => {
    const roots = [];
    const seen = new Set();
    const visit = (root) => {
      if (!root || seen.has(root)) return;
      seen.add(root);
      roots.push(root);
      let all;
      try { all = root.querySelectorAll('*'); } catch { return; }
      for (const node of all) {
        if (node.shadowRoot) visit(node.shadowRoot);
        if (node.tagName && node.tagName.toUpperCase() === 'IFRAME') {
          try {
            const cd = node.contentDocument;
            if (cd) visit(cd);
          } catch {}
        }
      }
    };
    visit(document);
    return roots;
  };
  const deepActiveElement = () => {
    let cur = document.activeElement;
    while (cur) {
      if (cur.shadowRoot && cur.shadowRoot.activeElement) {
        cur = cur.shadowRoot.activeElement;
        continue;
      }
      if (/^I?FRAME$/i.test(cur.tagName || '')) {
        try {
          const cd = cur.contentDocument;
          if (cd && cd.activeElement) {
            cur = cd.activeElement;
            continue;
          }
        } catch {}
      }
      break;
    }
    return cur || null;
  };
  const findByRef = (wantRef) => {
    const map = window.__owRefEls;
    if (map instanceof Map) {
      const cached = map.get(wantRef);
      if (isElem(cached) && cached.isConnected) return cached;
    }
    const roots = walkRoots();
    const attrSel = '[data-ow-ref=' + JSON.stringify(wantRef) + ']';
    for (const root of roots) {
      try {
        const hit = root.querySelector(attrSel);
        if (isElem(hit)) {
          if (map instanceof Map) map.set(wantRef, hit);
          return hit;
        }
      } catch {}
    }
    const meta = window.__owRefMeta && window.__owRefMeta[wantRef];
    if (meta) {
      let found = null;
      if (meta.id) {
        for (const root of roots) {
          try {
            const hit = typeof root.getElementById === 'function'
              ? root.getElementById(meta.id)
              : root.querySelector('#' + CSS.escape(meta.id));
            if (isElem(hit)) { found = hit; break; }
          } catch {}
        }
      }
      if (!found && meta.name && meta.tag) {
        const nameSel = meta.tag + '[name=' + JSON.stringify(meta.name) + ']';
        for (const root of roots) {
          try {
            const hit = root.querySelector(nameSel);
            if (isElem(hit)) { found = hit; break; }
          } catch {}
        }
      }
      if (!found && meta.tag && (meta.aria || meta.text)) {
        for (const root of roots) {
          let cands;
          try { cands = root.querySelectorAll(meta.tag); } catch { continue; }
          for (const cand of cands) {
            if (!isElem(cand)) continue;
            const cAria = cand.getAttribute('aria-label') || '';
            const cText = (cand.innerText || cand.textContent || '').trim().slice(0, 80);
            if ((meta.aria && cAria === meta.aria) || (meta.text && cText === meta.text)) {
              found = cand;
              break;
            }
          }
          if (found) break;
        }
      }
      if (isElem(found)) {
        try { found.setAttribute('data-ow-ref', wantRef); } catch {}
        if (map instanceof Map) map.set(wantRef, found);
        return found;
      }
    }
    return null;
  };
`

const READ_PAGE_SCRIPT = `(() => {
  ${DEEP_HELPERS}
  const SEL = 'a[href],button,input:not([type="hidden"]),textarea,select,summary,[role="button"],[role="link"],[role="textbox"],[role="searchbox"],[role="checkbox"],[role="radio"],[role="switch"],[role="combobox"],[role="option"],[role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"],[role="tab"],[role="treeitem"],[role="slider"],[role="spinbutton"],[contenteditable=""],[contenteditable="true"],[contenteditable="plaintext-only"],[tabindex]:not([tabindex="-1"]),[onclick]';
  const NATIVE_TAGS = new Set(['button', 'input', 'textarea', 'select', 'summary']);
  const limit = ${BROWSER_ELEMENTS_MAX};
  if (typeof window.__owRefNext !== 'number') window.__owRefNext = 1;
  if (!window.__owRefMeta || typeof window.__owRefMeta !== 'object') window.__owRefMeta = {};
  if (!(window.__owRefEls instanceof Map)) window.__owRefEls = new Map();
  const roots = walkRoots();
  const activeEl = deepActiveElement();
  const vw = window.innerWidth || (document.documentElement ? document.documentElement.clientWidth : 0) || 0;
  const vh = window.innerHeight || (document.documentElement ? document.documentElement.clientHeight : 0) || 0;
  const inView = [];
  const offView = [];
  const seenEls = new Set();
  // A radio, checkbox or file field drawn by its label (the field itself is invisible): the label is pressed in its place.
  const fieldOf = new Map();
  const shown = (el) => {
    const style = ((el.ownerDocument && el.ownerDocument.defaultView) || window).getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) !== 0 && rect.width >= 1 && rect.height >= 1;
  };

  for (const root of roots) {
    let nodes;
    try { nodes = root.querySelectorAll(SEL); } catch { continue; }
    for (const el of nodes) {
      if (seenEls.has(el)) continue;
      seenEls.add(el);
      if (!isElem(el)) continue;
      if (el.closest && el.closest('[data-ow-overlay]')) continue;
      if (el.isContentEditable && el.parentElement && el.parentElement.isContentEditable) continue;
      const tag = (el.tagName || '').toLowerCase();
      const role = (el.getAttribute('role') || '').trim().toLowerCase();
      const isNative = NATIVE_TAGS.has(tag) || (tag === 'a' && el.hasAttribute('href'));
      if (!isNative && !role && !el.isContentEditable) {
        const aLbl = (el.getAttribute('aria-label') || '').trim();
        const tLen = (el.innerText || '').trim().length;
        if (!aLbl && (tLen < 1 || tLen > 80)) continue;
      }
      let press = el;
      if (tag === 'input' && /^(radio|checkbox|file)$/.test(el.type) && (el.offsetWidth < 3 || el.offsetHeight < 3 || !shown(el))) {
        press = Array.from(el.labels || []).find(shown) || el;
        if (press !== el) fieldOf.set(press, el);
      }
      if (!shown(press)) {
        if (el.type === 'file' && !el.disabled) offView.push(el); // opened by a button of the page: browser_upload needs no place to press
        continue;
      }
      const rect = press.getBoundingClientRect();
      const off = frameOffset(press);
      const top = rect.top + off.y;
      const left = rect.left + off.x;
      const bottom = rect.bottom + off.y;
      const right = rect.right + off.x;
      if (bottom > 0 && right > 0 && top < vh && left < vw) inView.push(press);
      else offView.push(press);
    }
  }

  const ordered = inView.concat(offView).slice(0, limit);
  const elements = [];
  const used = new Set();

  for (const press of ordered) {
    const el = fieldOf.get(press) || press;
    let ref = press.getAttribute('data-ow-ref');
    if (!ref || used.has(ref)) {
      ref = 'e' + (window.__owRefNext++);
      try { press.setAttribute('data-ow-ref', ref); } catch {}
    }
    used.add(ref);
    window.__owRefEls.set(ref, press);

    const tag = (el.tagName || '').toLowerCase();
    const isInput = tag === 'input';
    const type = isInput ? (el.getAttribute('type') || 'text').toLowerCase() : undefined;
    const role = (el.getAttribute('role') || '').trim().toLowerCase();
    const aria = (el.getAttribute('aria-label') || '').trim();
    const rootNode = typeof el.getRootNode === 'function' ? el.getRootNode() : el.ownerDocument;
    const doc = el.ownerDocument || document;

    let label = aria;
    if (!label) {
      const labelledBy = (el.getAttribute('aria-labelledby') || '').trim();
      if (labelledBy) {
        const parts = [];
        for (const id of labelledBy.split(/\\s+/)) {
          if (!id) continue;
          let target = null;
          try {
            if (rootNode && typeof rootNode.getElementById === 'function') target = rootNode.getElementById(id);
            if (!target && doc && typeof doc.getElementById === 'function') target = doc.getElementById(id);
            if (!target && doc !== document) target = document.getElementById(id);
          } catch {}
          if (target) {
            const t = (target.innerText || target.textContent || '').trim();
            if (t) parts.push(t);
          }
        }
        if (parts.length) label = parts.join(' ');
      }
    }
    if (!label && el.id) {
      try {
        const q = 'label[for="' + CSS.escape(el.id) + '"]';
        const lbl = (rootNode && typeof rootNode.querySelector === 'function' ? rootNode.querySelector(q) : null) || doc.querySelector(q);
        if (lbl) label = (lbl.innerText || lbl.textContent || '').trim();
      } catch {}
    }
    if (!label && el.closest) {
      const lbl = el.closest('label');
      if (lbl) label = (lbl.innerText || lbl.textContent || '').trim();
    }
    if (!label) label = (el.getAttribute('title') || '').trim();
    if (!label) label = (el.getAttribute('alt') || '').trim();
    if (!label && type === 'file') label = 'file' + (el.accept ? ' (' + el.accept + ')' : '');

    const placeholder =
      el.getAttribute('placeholder') ||
      el.getAttribute('aria-placeholder') ||
      el.getAttribute('data-placeholder') ||
      (el.firstElementChild ? el.firstElementChild.getAttribute('data-placeholder') : '') ||
      '';

    const text = (el.innerText || el.textContent || '').trim().slice(0, 200);
    let value;
    if (isInput) {
      if (type === 'password') value = el.value ? '••••' : '';
      else if (type !== 'checkbox' && type !== 'radio') value = el.value;
    } else if (tag === 'textarea') {
      value = el.value;
    } else if (tag === 'select') {
      const opt = (el.selectedOptions && el.selectedOptions[0]) || (el.options && el.selectedIndex >= 0 ? el.options[el.selectedIndex] : null);
      value = opt ? (opt.text || opt.value || '').trim() : (el.value || '');
    } else if (el.isContentEditable) {
      value = (el.innerText || '').trim();
    }

    let checked;
    if (isInput && (type === 'checkbox' || type === 'radio')) {
      checked = Boolean(el.checked);
    } else {
      const ariaChecked = el.getAttribute('aria-checked');
      if (ariaChecked === 'true') checked = true;
      else if (ariaChecked === 'false') checked = false;
    }

    const ariaExpanded = el.getAttribute('aria-expanded');
    const expanded = ariaExpanded === 'true' ? true : ariaExpanded === 'false' ? false : undefined;

    const ariaSelected = el.getAttribute('aria-selected');
    const selected = ariaSelected === 'true' ? true : ariaSelected === 'false' ? false : (tag === 'option' ? Boolean(el.selected) : undefined);

    const editable = el.isContentEditable ? true : undefined;
    const focused = el === activeEl ? true : undefined;
    const href = tag === 'a' ? (el.href || '') : undefined;

    window.__owRefMeta[ref] = press === el ? {
      tag,
      id: el.id || '',
      name: el.getAttribute('name') || '',
      type: type || '',
      role,
      aria,
      text: text.slice(0, 80),
    } : { tag: 'label', id: press.id || '', text: (press.innerText || '').trim().slice(0, 80) };
    elements.push({
      ref,
      tag,
      role: role || undefined,
      type,
      label: label || undefined,
      text: text || undefined,
      value,
      placeholder: placeholder || undefined,
      href,
      disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true'),
      checked,
      expanded,
      selected,
      editable,
      focused,
    });
  }

  const textParts = [];
  for (const root of roots) {
    if (root.nodeType === 9 && root.body) {
      const t = (root.body.innerText || '').trim();
      if (t) textParts.push(t);
    } else if (root.nodeType === 11) {
      const t = Array.from(root.children)
        .filter((c) => !/^(STYLE|SCRIPT|TEMPLATE|LINK)$/i.test(c.tagName || ''))
        .map((c) => (c.innerText || '').trim())
        .filter(Boolean)
        .join('\\n');
      if (t) textParts.push(t);
    }
  }

  return {
    url: location.href,
    title: document.title || '',
    loading: document.readyState !== 'complete' || !!document.querySelector('[aria-busy="true"]'),
    text: textParts.join('\\n\\n'),
    elements,
  };
})()`

function locateRefScript(ref, focus) {
  return `(() => {
    ${DEEP_HELPERS}
    const wantRef = ${JSON.stringify(ref)};
    const el = findByRef(wantRef);
    if (!isElem(el)) return { ok: false };
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return { ok: false };
    const off = frameOffset(el);
    const left = r.left + off.x;
    const top = r.top + off.y;
    if (${focus ? 'true' : 'false'}) {
      try { el.focus(); } catch {}
    }
    const NON_TEXT_INPUTS = new Set(['checkbox', 'radio', 'file', 'button', 'submit', 'reset', 'image', 'hidden', 'range', 'color']);
    const tagU = (el.tagName || '').toUpperCase();
    const inputType = tagU === 'INPUT' ? (el.getAttribute('type') || 'text').toLowerCase() : '';
    const textField = tagU === 'TEXTAREA' || (tagU === 'INPUT' && !NON_TEXT_INPUTS.has(inputType));
    const editable = Boolean(el.isContentEditable);
    const isSelect = tagU === 'SELECT';
    // A label standing for its field is pressed at its start when a link of its text ("the terms") sits in the middle.
    const inner = tagU === 'LABEL' && el.ownerDocument.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return {
      ok: true,
      x: Math.round(left + (inner && inner !== el && inner.closest('a[href],button') ? Math.min(12, r.width / 2) : r.width / 2)),
      y: Math.round(top + r.height / 2),
      rect: { left: Math.round(left), top: Math.round(top), width: Math.round(r.width), height: Math.round(r.height) },
      editable,
      textField,
      isSelect,
    };
  })()`
}

// What pressing `key` ('Click', 'Enter', 'Space'), or writing ('Type'), would set off, for shared/browserControl.ts sensitivePress. No ref: whatever has the focus.
function pressTargetScript(ref, key) {
  return `(() => {
    ${DEEP_HELPERS}
    const key = ${JSON.stringify(key)};
    const el = ${ref ? `findByRef(${JSON.stringify(ref)})` : 'deepActiveElement()'};
    if (!el) return null;
    const tagOf = (e) => (e.tagName || '').toLowerCase();
    const attr = (e, n) => (e.getAttribute(n) || '').trim();
    const words = (n) => ((n && (n.innerText || n.textContent)) || '').trim().slice(0, 120);
    const typeOf = (e) => tagOf(e) === 'input' ? (attr(e, 'type') || 'text').toLowerCase() : '';
    const isButton = (e) => /^(button|submit|reset|image)$/.test(typeOf(e));
    const multiline = tagOf(el) === 'textarea' || Boolean(el.isContentEditable);
    const text = (e) => tagOf(e) === 'textarea' || e.isContentEditable || (tagOf(e) === 'input' && !isButton(e) && !/^(checkbox|radio|file|range|color)$/.test(typeOf(e)));
    const describe = (e) => {
      const root = e.getRootNode();
      const by = attr(e, 'aria-labelledby').split(/\\s+/).filter(Boolean).map((id) => words(root.getElementById && root.getElementById(id))).join(' ').trim();
      const pic = e.querySelector('img[alt]');
      const label = attr(e, 'aria-label') || by || words(e.labels && e.labels[0]) || attr(e, 'title') || attr(e, 'alt') || (isButton(e) ? e.value || '' : '') || (pic ? attr(pic, 'alt') : '');
      const own = text(e) ? '' : words(e); // what is written in a field is not its name
      return { tag: tagOf(e), type: typeOf(e), label, text: own, placeholder: attr(e, 'placeholder') || attr(e, 'aria-placeholder') || attr(e, 'data-placeholder'), href: label || own ? '' : e.href || '',
        hint: [attr(e, 'autocomplete'), attr(e, 'name'), attr(e, 'id')].join(' ') };
    };
    if (key === 'Click') return { element: describe(el) };
    if (/^i?frame$/.test(tagOf(el)) && !el.contentDocument) return key === 'Space' ? null : { unseen: true };
    if (key === 'Type') return text(el) ? { element: describe(el), write: true } : null;
    if (el === el.ownerDocument.body && !multiline) return null;
    const field = text(el) || (tagOf(el) === 'input' && !isButton(el));
    if (key === 'Space') return text(el) || /^(a|select)$/.test(tagOf(el)) ? null : { element: describe(el) };
    if (tagOf(el) === 'select' || (key === 'Shift+Enter' && multiline)) return null; // there it is only a new line
    if (!field) return { element: describe(el) };
    const search = typeOf(el) === 'search' || /^(searchbox|combobox)$/.test(attr(el, 'role')) || attr(el, 'enterkeyhint') === 'search' || Boolean(el.closest('[role=search],search'));
    const isPress = (e) => tagOf(e) === 'button' || isButton(e) || attr(e, 'role') === 'button';
    const form = el.form || el.closest('form');
    let all = form ? [...form.elements, ...form.querySelectorAll('input[type=image],[role=button]')].filter(isPress) : [];
    // No form: the page's script decides what Enter does, most likely the button beside the field.
    // ponytail: a box with many buttons is a list or a toolbar, not the field's own; read the page's key listeners if one gets through.
    if (!form && !search && !/search|filter|busca|pesquis|filtr/i.test(Object.values(describe(el)).join(' '))) {
      const parentOf = (n) => n.parentElement || (n.getRootNode && n.getRootNode().host) || null;
      const named = (e) => /[a-z\u00c0-\u024f]{2}/i.test(words(e));
      for (let box = parentOf(el); box; box = parentOf(box)) {
        const found = [...box.querySelectorAll('button,input,[role=button]')].filter(isPress);
        if (!found.length) continue;
        if (found.length > 6) break;
        all = found;
        if (found.some(named)) break;
      }
    }
    const submit = form && all.find((e) => /^(submit|image)$/.test(e.type));
    return { element: describe(el), enter: {
      submit: submit ? describe(submit) : null,
      others: multiline || !submit ? all.filter((e) => e !== submit).map(describe) : [],
      multiline,
      search,
    } };
  })()`
}

function moveCaretToEndScript(ref) {
  return `(() => {
    ${DEEP_HELPERS}
    const el = findByRef(${JSON.stringify(ref)});
    if (!isElem(el)) return false;
    const tag = (el.tagName || '').toUpperCase();
    const doc = el.ownerDocument || document;
    const win = doc.defaultView || window;
    try { el.focus(); } catch {}
    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      try {
        const len = typeof el.value === 'string' ? el.value.length : 0;
        if (typeof el.setSelectionRange === 'function') el.setSelectionRange(len, len);
      } catch {}
    } else if (el.isContentEditable) {
      try {
        const range = doc.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        const sel = win.getSelection && win.getSelection();
        if (sel) {
          sel.removeAllRanges();
          sel.addRange(range);
        }
      } catch {}
    }
    return true;
  })()`
}

function selectAllContentScript(ref) {
  return `(() => {
    ${DEEP_HELPERS}
    const el = findByRef(${JSON.stringify(ref)});
    if (!isElem(el)) return false;
    const tag = (el.tagName || '').toUpperCase();
    const doc = el.ownerDocument || document;
    const win = doc.defaultView || window;
    try { el.focus(); } catch {}
    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      try {
        if (typeof el.select === 'function') el.select();
      } catch {}
    } else if (el.isContentEditable) {
      try {
        const range = doc.createRange();
        range.selectNodeContents(el);
        const sel = win.getSelection && win.getSelection();
        if (sel) {
          sel.removeAllRanges();
          sel.addRange(range);
        }
      } catch {}
    }
    return true;
  })()`
}

function readElementValueScript(ref) {
  return `(() => {
    ${DEEP_HELPERS}
    const el = findByRef(${JSON.stringify(ref)});
    if (!isElem(el)) return '';
    const tag = (el.tagName || '').toUpperCase();
    if (tag === 'INPUT') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'password') return el.value ? '••••' : '';
      return String(el.value || '').slice(0, 300);
    }
    if (tag === 'TEXTAREA') return String(el.value || '').slice(0, 300);
    if (tag === 'SELECT') {
      const opt = el.selectedOptions && el.selectedOptions[0];
      return String(opt ? opt.text : el.value || '').trim().slice(0, 300);
    }
    return String(el.innerText || el.textContent || '').trim().slice(0, 300);
  })()`
}

const MARK_MUTATIONS_SCRIPT = `(() => {
  if (!window.__owMutObs) {
    window.__owMut = 0;
    const isOverlay = (n) => Boolean(n && n.nodeType === 1 && (n.hasAttribute('data-ow-overlay') || (typeof n.id === 'string' && n.id.startsWith('__ow-'))));
    window.__owMutObs = new MutationObserver((recs) => {
      for (const r of recs) {
        const t = r.target.nodeType === 1 ? r.target : r.target.parentElement;
        if (t && t.closest && t.closest('[data-ow-overlay]')) continue;
        if (r.type === 'attributes' && r.attributeName === 'data-ow-ref') continue;
        if (r.type === 'childList' && Array.from(r.addedNodes).every(isOverlay) && Array.from(r.removedNodes).every(isOverlay)) continue;
        window.__owMut++;
      }
    });
    if (document.documentElement) {
      window.__owMutObs.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true });
    }
  }
  return window.__owMut;
})()`

async function markMutations(view) {
  try {
    const n = await evalValue(view, MARK_MUTATIONS_SCRIPT)
    return typeof n === 'number' ? n : -1
  } catch {
    return -1
  }
}

async function readMutations(view) {
  try {
    const n = await evalValue(view, `typeof window.__owMut === 'number' ? window.__owMut : -1`)
    return typeof n === 'number' ? n : -1
  } catch {
    return -1
  }
}

async function settle(view, signal, beforeUrl, beforeMut) {
  await sleepInterruptible(60, signal)
  if (signal.aborted || view.isDestroyed()) {
    return { changed: false, url: view.isDestroyed() ? '' : view.getURL(), title: view.isDestroyed() ? '' : view.getTitle() }
  }
  if (typeof view.isLoadingMainFrame === 'function' && view.isLoadingMainFrame()) {
    await new Promise((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        view.removeListener('did-stop-loading', finish)
        view.removeListener('did-fail-load', finish)
        signal.removeEventListener('abort', finish)
        resolve()
      }
      const timer = setTimeout(finish, 8_000)
      view.once('did-stop-loading', finish)
      view.once('did-fail-load', finish)
      signal.addEventListener('abort', finish, { once: true })
    })
  }
  if (signal.aborted || view.isDestroyed()) {
    return { changed: false, url: view.isDestroyed() ? '' : view.getURL(), title: view.isDestroyed() ? '' : view.getTitle() }
  }
  const pollStart = Date.now()
  let lastCount = await readMutations(view)
  let stableSince = Date.now()
  while (!signal.aborted && !view.isDestroyed()) {
    const now = Date.now()
    if (now - stableSince >= 150 || now - pollStart >= 1500) break
    await sleepInterruptible(50, signal)
    if (signal.aborted || view.isDestroyed()) break
    const cur = await readMutations(view)
    if (cur !== lastCount) {
      lastCount = cur
      stableSince = Date.now()
    }
  }
  const url = view.isDestroyed() ? '' : view.getURL()
  const title = view.isDestroyed() ? '' : view.getTitle()
  const urlChanged = typeof beforeUrl === 'string' && url !== beforeUrl
  const mutChanged = lastCount < 0 || (typeof beforeMut === 'number' && beforeMut >= 0 ? (lastCount - beforeMut) > 0 : false)
  return {
    changed: urlChanged || mutChanged,
    url,
    title,
  }
}

async function resolveRef(view, reqLike, roles) {
  const ref = typeof reqLike?.ref === 'string' ? reqLike.ref.trim() : ''
  if (ref) return ref
  const target = typeof reqLike?.target === 'string' ? reqLike.target.trim() : ''
  if (!target) return null
  const raw = await evalValue(view, READ_PAGE_SCRIPT)
  const elements = formatInteractiveElements(Array.isArray(raw?.elements) ? raw.elements : [])
  return findElementByText(elements, target, roles ? { roles } : undefined)?.ref || null
}

// Person and agent share one keyboard focus: a press moves it into the page, and CDP keys and text go to whatever holds it,
// even the message the person is writing. So a press hands the focus back at once and keys go straight to the page.
// Built on two MIT projects credited in legal/THIRD_PARTY_NOTICES.md.
// This runs in the app's window. It also hides the round trip from the app: a rename box would save, an open menu close.
// Window listeners run in the order they were added, so it goes in when the tab opens, before any menu does.
// ponytail: an open IME composition is committed by the press; wait for its end if someone who types with one reports it.
const FOCUS_KEEPER = `(globalThis.__owFocusKeeper ??= (() => {
  const pressed = new Map() // pages an agent is pressing on
  let from = null, returning = false, held = false, telling = false
  const taken = () => { const el = document.activeElement; try { return el !== from && el?.tagName === 'WEBVIEW' && pressed.has(el.getWebContentsId()) } catch { return false } }
  const settle = () => {
    if (!pressed.size) return
    if (!taken()) {
      const left = held && document.activeElement !== from ? from : null
      held = false
      from = document.activeElement
      telling = true
      try { if (left) for (const type of ['blur', 'focusout']) left.dispatchEvent(new FocusEvent(type, { bubbles: type === 'focusout' })) } finally { telling = false }
      return
    }
    held = false
    returning = true
    try { from !== document.body && from?.isConnected ? from.focus({ preventScroll: true }) : document.activeElement.blur() } finally { returning = false }
  }
  // A blur that names no next element may be the page's doing: hold it back until settle sees where the focus went.
  const onMove = (e) => {
    if (!pressed.size || telling) return
    const away = (e.type === 'blur' || e.type === 'focusout') && (!e.relatedTarget || e.relatedTarget.tagName === 'WEBVIEW')
    if (returning || away) e.stopImmediatePropagation()
    if (away && !returning && e.target === from) held = true
    setTimeout(settle)
  }
  for (const type of ['blur', 'focusout', 'focus', 'focusin']) addEventListener(type, onMove, true)
  return {
    hold(id) {
      if (!pressed.size) from = document.activeElement
      pressed.set(id, (pressed.get(id) ?? 0) + 1)
    },
    // The move can reach the app a moment after the press is answered, hence the second look.
    release(id) {
      settle()
      setTimeout(() => {
        settle()
        const left = (pressed.get(id) ?? 0) - 1
        left > 0 ? pressed.set(id, left) : pressed.delete(id)
      }, 50)
    },
  }
})())`
async function inHost(view, script) {
  const host = view.hostWebContents
  if (host && !host.isDestroyed()) await host.executeJavaScript(`${script}; 0`).catch(() => {})
}

async function dispatchRealClick(view, x, y, check) {
  const mouse = (type, more) => send(view, 'Input.dispatchMouseEvent', { type, x, y, ...more })
  await mouse('mouseMoved')
  await inHost(view, `${FOCUS_KEEPER}.hold(${view.id})`)
  try {
    check()
    await mouse('mousePressed', { button: 'left', buttons: 1, clickCount: 1 })
    await mouse('mouseReleased', { button: 'left', clickCount: 1 })
  } finally {
    void inHost(view, `${FOCUS_KEEPER}.release(${view.id})`)
  }
}

/** Before anything is written: `check` with the field that has the focus right now. */
async function checkFocus(view, check) {
  const field = await evalValue(view, pressTargetScript(null, 'Type'))
  // What is there cannot be seen, and Electron's insertText crashes the app.
  if (field?.unseen) throw new Error('focus_in_cross_site_frame')
  check(field)
}

async function dispatchText(view, text, check) {
  await checkFocus(view, check)
  await view.insertText(text)
}

const AGENT_COLORS = ['#6366f1', '#0ea5e9', '#10b981', '#f59e0b', '#ec4899', '#8b5cf6', '#14b8a6', '#f97316']
function agentColorOf(agent) {
  const idx = typeof agent?.color === 'number' && agent.color >= 1 ? (agent.color - 1) % AGENT_COLORS.length : 0
  return AGENT_COLORS[idx] || AGENT_COLORS[0]
}

function showAgentCursorScript(loc, agent, kind) {
  const color = agentColorOf(agent)
  const label = typeof agent?.name === 'string' && agent.name.trim() ? agent.name.trim().slice(0, 24) : 'IA'
  return `(() => {
    const x = ${Number(loc.x) || 0};
    const y = ${Number(loc.y) || 0};
    const rect = ${JSON.stringify(loc.rect || null)};
    const color = ${JSON.stringify(color)};
    const label = ${JSON.stringify(label)};
    const kind = ${JSON.stringify(kind)};
    // The browser's top layer, put back on top every time: a modal <dialog> of the page covers any z-index.
    const bare = 'margin:0;border:0;padding:0;background:none;overflow:visible;';
    const onTop = (el) => { try { el.popover = 'manual'; if (el.matches(':popover-open')) el.hidePopover(); el.showPopover(); } catch {} };
    let cur = document.getElementById('__ow-ai-cursor');
    if (!cur) {
      cur = document.createElement('div');
      cur.id = '__ow-ai-cursor';
      cur.setAttribute('data-ow-overlay', '1');
      cur.style.cssText = bare + 'position:fixed;inset:0 auto auto 0;z-index:2147483647;pointer-events:none;transition:transform 220ms cubic-bezier(0.22,1,0.36,1),opacity 180ms ease;will-change:transform;display:flex;align-items:flex-start;gap:4px;';
      cur.innerHTML = '<svg width="18" height="18" viewBox="0 0 18 18" style="filter:drop-shadow(0 1px 2px rgba(0,0,0,0.35))"><path d="M2 2 L15 8.5 L9.2 10.2 L7.5 16 Z" fill="' + color + '" stroke="#fff" stroke-width="1.4" stroke-linejoin="round"/></svg>'
        + '<span data-ow-label="1" style="margin-top:10px;padding:2px 7px;border-radius:999px;font:600 11px/1.3 system-ui,-apple-system,sans-serif;color:#fff;background:' + color + ';box-shadow:0 2px 6px rgba(0,0,0,0.25);white-space:nowrap;"></span>';
      document.documentElement.appendChild(cur);
    }
    const lblEl = cur.querySelector('[data-ow-label]');
    if (lblEl) {
      lblEl.textContent = kind === 'type' ? label + ' ✎' : label;
      lblEl.style.background = color;
    }
    const pathEl = cur.querySelector('path');
    if (pathEl) pathEl.setAttribute('fill', color);
    cur.style.opacity = '1';
    cur.style.transform = 'translate3d(' + x + 'px,' + y + 'px,0)';
    if (window.__owCursorTimer) clearTimeout(window.__owCursorTimer);
    window.__owCursorTimer = setTimeout(() => {
      const c = document.getElementById('__ow-ai-cursor');
      if (c) c.style.opacity = '0';
    }, 2400);
    if (rect) {
      let hl = document.getElementById('__ow-ai-highlight');
      if (!hl) {
        hl = document.createElement('div');
        hl.id = '__ow-ai-highlight';
        hl.setAttribute('data-ow-overlay', '1');
        hl.style.cssText = bare + 'position:fixed;inset:auto;z-index:2147483646;pointer-events:none;border-radius:6px;transition:opacity 220ms ease-out;';
        document.documentElement.appendChild(hl);
      }
      hl.style.left = rect.left + 'px';
      hl.style.top = rect.top + 'px';
      hl.style.width = rect.width + 'px';
      hl.style.height = rect.height + 'px';
      hl.style.border = '2px solid ' + color;
      hl.style.background = color + '1a';
      onTop(hl);
      hl.style.opacity = '1';
      if (window.__owHlTimer) clearTimeout(window.__owHlTimer);
      window.__owHlTimer = setTimeout(() => {
        const h = document.getElementById('__ow-ai-highlight');
        if (h) h.style.opacity = '0';
      }, 650);
    }
    if (kind === 'click') {
      const rip = document.createElement('div');
      rip.setAttribute('data-ow-overlay', '1');
      rip.style.cssText = bare + 'position:fixed;inset:' + (y - 10) + 'px auto auto ' + (x - 10) + 'px;width:20px;height:20px;border-radius:999px;border:2px solid ' + color + ';pointer-events:none;z-index:2147483646;transform:scale(0.4);opacity:0.9;transition:transform 260ms ease-out,opacity 260ms ease-out;';
      document.documentElement.appendChild(rip);
      onTop(rip);
      requestAnimationFrame(() => {
        rip.style.transform = 'scale(1.8)';
        rip.style.opacity = '0';
      });
      setTimeout(() => rip.remove(), 300);
    }
    onTop(cur);
    return true;
  })()`
}

// Page key name -> Electron's name, for those that differ.
const KEY_CODES = { ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right', ' ': 'Space' }
const MODIFIERS = { alt: 'alt', option: 'alt', control: 'control', ctrl: 'control', meta: 'meta', cmd: 'meta', command: 'meta', shift: 'shift' }

function splitKeyCombo(rawKey) {
  const parts = String(rawKey || '').split('+').map((s) => s.trim()).filter(Boolean)
  return { main: parts.pop(), parts }
}

async function dispatchKeyCombo(view, rawKey, check) {
  const { main, parts } = splitKeyCombo(rawKey)
  if (!main) return
  const modifiers = parts.map((p) => MODIFIERS[p.toLowerCase()]).filter(Boolean)
  const keyCode = KEY_CODES[main] ?? main
  const typed = !modifiers.length && (main.length === 1 || main === 'Enter' || main === 'Space')
  const paste = (/^v$/i.test(main) && modifiers.some((m) => m !== 'shift' && m !== 'alt')) || (/^insert$/i.test(main) && modifiers.includes('shift'))
  if (paste || (typed && main !== 'Enter')) await checkFocus(view, check)
  else check()
  // skipIfUnhandled: a key the page ignores never reaches the app's own shortcuts.
  for (const type of ['keyDown', ...(typed ? ['char'] : []), 'keyUp']) view.sendInputEvent({ type, keyCode, modifiers, skipIfUnhandled: true })
  await evalValue(view, '0') // answers once the page has handled them
}

async function runBrowserCdp(view, req, shotsDir) {
  if (!view || view.isDestroyed()) return { ok: false, error: 'tab_not_ready' }
  if (!req || typeof req !== 'object' || typeof req.op !== 'string') return { ok: false, error: 'bad_request' }

  attachBrowserGuest(view)
  const st = stateOf(view)
  if (view.isCrashed() && req.op !== 'navigate') return { ok: false, error: 'page_crashed: navigate again to reload it' }

  // Interrupt any stale action before starting a new one.
  if (st.activeAction) interruptBrowserGuest(view)

  const ac = new AbortController()
  const action = { interrupted: false, abort: () => ac.abort() }
  st.activeAction = action

  // The page that is open right now, looked at again before each press, key, text or file.
  // `target` is what would be pressed or written in, as read on the page itself: a name the agent gave, an old ref or a key says nothing of it.
  const check = (target) => {
    const error = pageCheckError(req, view.getURL())
    if (error) throw new Error(error)
    const hit = sensitivePress(target, view.getURL())
    if (hit && hit.reason !== req.sensitive && !req.approved?.includes(hit.reason)) throw new Error(`sensitive:${hit.reason}:${hit.label}`)
  }
  const guard = async (ref, key) => check(await evalValue(view, pressTargetScript(ref, key)))
  // Typing can change what Enter does. The text is already there, so this one is not asked and repeated.
  const submit = async () => {
    await guard(null, 'Enter').catch((err) => {
      throw /^sensitive:/.test(err?.message) ? new Error('typed_not_sent: the text is in the field, but it was not sent. Use browser_key with Enter, so the person can be asked') : err
    })
    await dispatchKeyCombo(view, 'Enter', check)
  }
  const interrupted = () => action.interrupted || ac.signal.aborted || view.isDestroyed()

  try {
    ensureDebugger(view)
    const held = holdFocusEmulation(view, st)
    if (req.op !== 'navigate') await held // answers only once a page is there
    check()

    if (req.op === 'read') {
      if (interrupted()) return { ok: false, error: 'interrupted' }
      const raw = await evalValue(view, READ_PAGE_SCRIPT)
      if (interrupted()) return { ok: false, error: 'interrupted' }
      const { text, truncated } = trimVisibleText(String(raw?.text ?? ''))
      const elements = formatInteractiveElements(Array.isArray(raw?.elements) ? raw.elements : [])
      let screenshot
      if (req.screenshot === true && shotsDir) {
        const png = (await capturePage(view)).toPNG()
        if (interrupted()) return { ok: false, error: 'interrupted' }
        fs.mkdirSync(shotsDir, { recursive: true })
        screenshot = path.join(shotsDir, `browser-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.png`)
        fs.writeFileSync(screenshot, png)
      }
      return {
        ok: true,
        data: {
          url: String(raw?.url ?? view.getURL() ?? ''),
          title: String(raw?.title ?? view.getTitle() ?? ''),
          loading: raw?.loading === true,
          text,
          ...(truncated ? { textTruncated: true } : {}),
          elements,
          errors: [...st.errors],
          ...(screenshot ? { screenshot } : {}),
        },
      }
    }

    if (req.op === 'navigate') {
      const url = typeof req.url === 'string' ? req.url.trim() : ''
      if (!isAllowedBrowserUrl(url)) return { ok: false, error: 'bad_url' }
      if (interrupted()) return { ok: false, error: 'interrupted' }
      const beforeUrl = view.getURL()
      // A second navigation landing on one still loading can crash the page's process: that one stops first.
      if (!req.mounted && view.isLoadingMainFrame()) {
        const stopped = new Promise((resolve) => view.once('did-stop-loading', resolve))
        view.stop()
        await Promise.race([stopped, sleepInterruptible(2_000, ac.signal)])
      }
      let late = false, status = 0 // of the page that came; 0 = none did (a download, an empty answer)
      const arrived = (_e, _url, code) => (status = code || 200)
      view.once('did-navigate', arrived)
      const loaded = new Promise((resolve) => {
        let done = false
        const finish = () => {
          if (done) return
          done = true
          clearTimeout(timer)
          view.removeListener('did-stop-loading', finish)
          view.removeListener('did-fail-load', finish)
          ac.signal.removeEventListener('abort', finish)
          resolve()
        }
        const timer = setTimeout(() => {
          late = true
          finish()
        }, 15_000)
        if (req.mounted && !view.isLoadingMainFrame()) return finish()
        view.once('did-stop-loading', finish)
        view.once('did-fail-load', finish)
        ac.signal.addEventListener('abort', finish, { once: true })
      })
      // A tab the app just opened at this address is already loading it; a second load at once can kill the page.
      if (!req.mounted) void send(view, 'Page.navigate', { url }, 15_000).catch(() => {})
      await loaded
      view.removeListener('did-navigate', arrived)
      if (interrupted()) return { ok: false, error: 'interrupted' }
      if (st.loadError) return { ok: false, error: st.loadError }
      if (late) return { ok: false, error: 'load_timeout: no answer in 15 s; it may still be loading, use browser_wait' }
      const settled = await settle(view, ac.signal, beforeUrl)
      if (interrupted()) return { ok: false, error: 'interrupted' }
      if (view.isDestroyed() || view.isCrashed()) return { ok: false, error: 'page_crashed: navigate again to reload it' }
      return { ok: true, data: { ...settled, changed: Boolean(req.mounted || status), ...(status >= 400 ? { status } : {}) } }
    }

    if (req.op === 'screenshot') {
      if (interrupted()) return { ok: false, error: 'interrupted' }
      const png = (await capturePage(view)).toPNG()
      if (interrupted()) return { ok: false, error: 'interrupted' }
      let screenshot
      if (shotsDir) {
        fs.mkdirSync(shotsDir, { recursive: true })
        screenshot = path.join(shotsDir, `browser-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.png`)
        fs.writeFileSync(screenshot, png)
      }
      return {
        ok: true,
        data: {
          url: view.getURL(),
          title: view.getTitle(),
          imageBase64: png.toString('base64'),
          ...(screenshot ? { screenshot } : {}),
        },
      }
    }

    if (req.op === 'back' || req.op === 'forward' || req.op === 'reload') {
      if (interrupted()) return { ok: false, error: 'interrupted' }
      if (req.op === 'back' && !view.canGoBack()) {
        return { ok: true, data: { url: view.getURL(), title: view.getTitle(), moved: false } }
      }
      if (req.op === 'forward' && !view.canGoForward()) {
        return { ok: true, data: { url: view.getURL(), title: view.getTitle(), moved: false } }
      }
      const beforeUrl = view.getURL()
      const beforeMut = await markMutations(view)
      const loaded = new Promise((resolve) => {
        let done = false
        const finish = () => {
          if (done) return
          done = true
          clearTimeout(timer)
          view.removeListener('did-stop-loading', finish)
          view.removeListener('did-fail-load', finish)
          ac.signal.removeEventListener('abort', finish)
          resolve()
        }
        const timer = setTimeout(finish, 10_000)
        view.once('did-stop-loading', finish)
        view.once('did-fail-load', finish)
        ac.signal.addEventListener('abort', finish, { once: true })
      })
      if (req.op === 'back') view.goBack()
      else if (req.op === 'forward') view.goForward()
      else view.reload()
      await loaded
      if (interrupted()) return { ok: false, error: 'interrupted' }
      const settled = await settle(view, ac.signal, beforeUrl, beforeMut)
      if (interrupted()) return { ok: false, error: 'interrupted' }
      return { ok: true, data: { ...settled, moved: true } }
    }

    if (req.op === 'click') {
      const hasRef = typeof req.ref === 'string' && req.ref.trim().length > 0
      const target = typeof req.target === 'string' ? req.target.trim() : ''
      if (!hasRef && !target) return { ok: false, error: 'bad_request' }
      if (interrupted()) return { ok: false, error: 'interrupted' }
      const ref = await resolveRef(view, req)
      if (interrupted()) return { ok: false, error: 'interrupted' }
      if (!ref) return { ok: false, error: target ? `target_not_found: ${target}` : 'ref_not_found' }
      const loc = await evalValue(view, locateRefScript(ref, false))
      if (interrupted()) return { ok: false, error: 'interrupted' }
      if (!loc?.ok) return { ok: false, error: 'ref_not_found' }
      await guard(ref, 'Click')
      const beforeUrl = view.getURL()
      const beforeMut = await markMutations(view)
      try { await evalValue(view, showAgentCursorScript(loc, req.agent, 'click')) } catch {}
      await withAgentInput(st, async () => {
        await dispatchRealClick(view, loc.x, loc.y, check)
      })
      if (interrupted()) return { ok: false, error: 'interrupted' }
      const settled = await settle(view, ac.signal, beforeUrl, beforeMut)
      if (interrupted()) return { ok: false, error: 'interrupted' }
      return { ok: true, data: { ref, ...settled } }
    }

    if (req.op === 'type') {
      const hasRef = typeof req.ref === 'string' && req.ref.trim().length > 0
      const target = typeof req.target === 'string' ? req.target.trim() : ''
      const text = typeof req.text === 'string' ? req.text : ''
      if (!hasRef && !target) return { ok: false, error: 'bad_request' }
      if (interrupted()) return { ok: false, error: 'interrupted' }
      const ref = await resolveRef(view, req)
      if (interrupted()) return { ok: false, error: 'interrupted' }
      if (!ref) return { ok: false, error: target ? `target_not_found: ${target}` : 'ref_not_found' }
      const loc = await evalValue(view, locateRefScript(ref, true))
      if (interrupted()) return { ok: false, error: 'interrupted' }
      if (!loc?.ok) return { ok: false, error: 'ref_not_found' }
      await guard(ref, loc.textField || loc.editable ? 'Type' : 'Click')
      if (req.submit === true) await guard(ref, 'Enter')
      const beforeUrl = view.getURL()
      const beforeMut = await markMutations(view)
      try { await evalValue(view, showAgentCursorScript(loc, req.agent, 'type')) } catch {}
      await withAgentInput(st, async () => {
        await dispatchRealClick(view, loc.x, loc.y, check)
        try { await evalValue(view, moveCaretToEndScript(ref)) } catch {}
        if (text.length > 0) {
          await dispatchText(view, text, check)
        }
        if (req.submit === true) await submit()
      })
      if (interrupted()) return { ok: false, error: 'interrupted' }
      const settled = await settle(view, ac.signal, beforeUrl, beforeMut)
      if (interrupted()) return { ok: false, error: 'interrupted' }
      let value = ''
      try { value = String((await evalValue(view, readElementValueScript(ref))) ?? '') } catch {}
      return { ok: true, data: { ref, typed: text.length, submitted: req.submit === true, value, ...settled } }
    }

    if (req.op === 'fill') {
      const fields = Array.isArray(req.fields) ? req.fields : []
      if (!fields.length) return { ok: false, error: 'bad_request' }
      const beforeUrl = view.getURL()
      const beforeMut = await markMutations(view)
      const filled = []
      const last = req.submit === true ? await resolveRef(view, fields[fields.length - 1]) : null
      if (last) await guard(last, 'Enter')
      for (const f of fields) {
        if (interrupted()) return { ok: false, error: 'interrupted' }
        const hasRef = typeof f?.ref === 'string' && f.ref.trim().length > 0
        const target = typeof f?.target === 'string' ? f.target.trim() : ''
        const value = typeof f?.value === 'string' ? f.value : ''
        if (!hasRef && !target) return { ok: false, error: 'bad_request' }
        const ref = await resolveRef(view, f)
        if (interrupted()) return { ok: false, error: 'interrupted' }
        if (!ref) return { ok: false, error: target ? `target_not_found: ${target}` : 'ref_not_found' }
        const loc = await evalValue(view, locateRefScript(ref, true))
        if (interrupted()) return { ok: false, error: 'interrupted' }
        if (!loc?.ok) return { ok: false, error: 'ref_not_found' }
        await guard(ref, loc.textField || loc.editable ? 'Type' : 'Click')
        try { await evalValue(view, showAgentCursorScript(loc, req.agent, 'type')) } catch {}
        await withAgentInput(st, async () => {
          await dispatchRealClick(view, loc.x, loc.y, check)
          try { await evalValue(view, selectAllContentScript(ref)) } catch {}
          if (value.length > 0) {
            await dispatchText(view, value, check)
          } else {
            await dispatchKeyCombo(view, 'Backspace', check)
          }
        })
        filled.push(ref)
      }
      if (req.submit === true) {
        await withAgentInput(st, submit)
      }
      if (interrupted()) return { ok: false, error: 'interrupted' }
      const settled = await settle(view, ac.signal, beforeUrl, beforeMut)
      if (interrupted()) return { ok: false, error: 'interrupted' }
      const values = []
      for (const ref of filled) {
        let val = ''
        try { val = String((await evalValue(view, readElementValueScript(ref))) ?? '') } catch {}
        values.push({ ref, value: val })
      }
      return { ok: true, data: { filled, values, submitted: req.submit === true, ...settled } }
    }

    if (req.op === 'select') {
      const hasRef = typeof req.ref === 'string' && req.ref.trim().length > 0
      const target = typeof req.target === 'string' ? req.target.trim() : ''
      if (!hasRef && !target) return { ok: false, error: 'bad_request' }
      if (interrupted()) return { ok: false, error: 'interrupted' }
      const ref = await resolveRef(view, req)
      if (interrupted()) return { ok: false, error: 'interrupted' }
      if (!ref) return { ok: false, error: target ? `target_not_found: ${target}` : 'ref_not_found' }
      const loc = await evalValue(view, locateRefScript(ref, true))
      if (interrupted()) return { ok: false, error: 'interrupted' }
      if (!loc?.ok) return { ok: false, error: 'ref_not_found' }
      const beforeUrl = view.getURL()
      const beforeMut = await markMutations(view)
      try { await evalValue(view, showAgentCursorScript(loc, req.agent, 'click')) } catch {}
      if (loc.isSelect) {
        check()
        const res = await evalValue(view, `(() => {
          ${DEEP_HELPERS}
          const el = findByRef(${JSON.stringify(ref)});
          if (!isElem(el) || (el.tagName || '').toUpperCase() !== 'SELECT') return { ok: false, error: 'not_select' };
          const wantVal = ${JSON.stringify(typeof req.value === 'string' ? req.value : null)};
          const wantLbl = ${JSON.stringify(typeof req.label === 'string' ? req.label : null)};
          const opts = Array.from(el.options || []);
          let picked = null;
          if (wantVal !== null) picked = opts.find((o) => o.value === wantVal) || null;
          if (!picked && wantLbl !== null) {
            const low = wantLbl.trim().toLowerCase();
            picked = opts.find((o) => o.text.trim().toLowerCase() === low) || opts.find((o) => o.text.trim().toLowerCase().includes(low)) || null;
          }
          if (!picked) return { ok: false, error: 'option_not_found' };
          el.value = picked.value;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return { ok: true, value: picked.value, label: picked.text.trim() };
        })()`)
        if (interrupted()) return { ok: false, error: 'interrupted' }
        if (!res?.ok) return { ok: false, error: res?.error || 'option_not_found' }
        const settled = await settle(view, ac.signal, beforeUrl, beforeMut)
        if (interrupted()) return { ok: false, error: 'interrupted' }
        return { ok: true, data: { ref, value: res.value, label: res.label, ...settled } }
      }
      const want = typeof req.label === 'string' && req.label.trim()
        ? req.label.trim()
        : (typeof req.value === 'string' ? req.value.trim() : '')
      if (!want) return { ok: false, error: 'bad_request' }
      await guard(ref, 'Click')
      await withAgentInput(st, async () => {
        await dispatchRealClick(view, loc.x, loc.y, check)
      })
      if (interrupted()) return { ok: false, error: 'interrupted' }
      await settle(view, ac.signal, beforeUrl, beforeMut)
      if (interrupted()) return { ok: false, error: 'interrupted' }
      const raw = await evalValue(view, READ_PAGE_SCRIPT)
      if (interrupted()) return { ok: false, error: 'interrupted' }
      const elements = formatInteractiveElements(Array.isArray(raw?.elements) ? raw.elements : [])
      const optionRoles = ['option', 'menuitem', 'menuitemradio', 'menuitemcheckbox', 'treeitem']
      let picked = findElementByText(elements, want, { roles: optionRoles })
      if (!picked) {
        picked = findElementByText(elements.filter((e) => e.ref !== ref), want)
      }
      if (!picked) {
        await withAgentInput(st, async () => {
          await dispatchKeyCombo(view, 'Escape', check)
        })
        const roleSet = new Set(optionRoles)
        const avail = elements
          .filter((e) => roleSet.has(e.role || e.tag))
          .map((e) => e.label || e.text || e.value || '')
          .filter(Boolean)
          .slice(0, 20)
        return { ok: false, error: 'option_not_found; available: ' + avail.join(', ') }
      }
      const optLoc = await evalValue(view, locateRefScript(picked.ref, false))
      if (interrupted()) return { ok: false, error: 'interrupted' }
      if (!optLoc?.ok) return { ok: false, error: 'ref_not_found' }
      await guard(picked.ref, 'Click').catch((err) => {
        throw /^sensitive:/.test(err?.message) ? new Error(`sensitive_option: the list is open, nothing was chosen. Use browser_click with ref ${picked.ref}, so the person can be asked`) : err
      })
      const optBeforeUrl = view.getURL()
      const optBeforeMut = await markMutations(view)
      try { await evalValue(view, showAgentCursorScript(optLoc, req.agent, 'click')) } catch {}
      await withAgentInput(st, async () => {
        await dispatchRealClick(view, optLoc.x, optLoc.y, check)
      })
      if (interrupted()) return { ok: false, error: 'interrupted' }
      const settled = await settle(view, ac.signal, optBeforeUrl, optBeforeMut)
      if (interrupted()) return { ok: false, error: 'interrupted' }
      const name = picked.label || picked.text || picked.value || want
      return { ok: true, data: { ref, option: name, ...settled } }
    }

    if (req.op === 'key') {
      const key = typeof req.key === 'string' ? req.key.trim() : ''
      if (!key) return { ok: false, error: 'bad_request' }
      if (interrupted()) return { ok: false, error: 'interrupted' }
      const { main = '', parts } = splitKeyCombo(key)
      if (/^(enter|return|numpadenter|space)$/i.test(main)) await guard(null, /^space$/i.test(main) ? 'Space' : /^shift$/i.test(parts.join('+')) ? 'Shift+Enter' : 'Enter')
      const beforeUrl = view.getURL()
      const beforeMut = await markMutations(view)
      await withAgentInput(st, async () => {
        await dispatchKeyCombo(view, key, check)
      })
      if (interrupted()) return { ok: false, error: 'interrupted' }
      const settled = await settle(view, ac.signal, beforeUrl, beforeMut)
      if (interrupted()) return { ok: false, error: 'interrupted' }
      return { ok: true, data: { key, ...settled } }
    }

    if (req.op === 'upload') {
      const ref = typeof req.ref === 'string' ? req.ref.trim() : ''
      const filePath = typeof req.path === 'string' ? req.path : ''
      if (!ref || !filePath) return { ok: false, error: 'bad_request' }
      if (interrupted()) return { ok: false, error: 'interrupted' }
      const loc = await evalValue(view, locateRefScript(ref, false))
      if (interrupted()) return { ok: false, error: 'interrupted' }
      if (loc?.ok) try { await evalValue(view, showAgentCursorScript(loc, req.agent, 'click')) } catch {}
      const field = await send(view, 'Runtime.evaluate', { expression: `(() => {
        ${DEEP_HELPERS}
        const el = findByRef(${JSON.stringify(ref)});
        const input = el && el.tagName === 'LABEL' ? el.control : el;
        return input && input.type === 'file' ? input : null;
      })()` })
      const objectId = field?.result?.objectId
      if (!objectId) return { ok: false, error: 'ref_not_found' }
      check()
      await send(view, 'DOM.setFileInputFiles', { objectId, files: [filePath] })
      return { ok: true, data: { ref, uploaded: path.basename(filePath) } }
    }

    if (req.op === 'scroll') {
      const dir = normalizeScrollDirection(req.direction)
      const amount = clampScrollAmount(req.amount)
      const dx = dir === 'left' ? -amount : dir === 'right' ? amount : 0
      const dy = dir === 'up' ? -amount : dir === 'down' ? amount : 0
      if (interrupted()) return { ok: false, error: 'interrupted' }
      const pos = await evalValue(
        view,
        `(() => { window.scrollBy(${dx}, ${dy}); return { x: Math.round(window.scrollX), y: Math.round(window.scrollY), scrollHeight: document.documentElement.scrollHeight, scrollWidth: document.documentElement.scrollWidth }; })()`,
      )
      if (interrupted()) return { ok: false, error: 'interrupted' }
      return { ok: true, data: pos && typeof pos === 'object' ? pos : { x: 0, y: 0 } }
    }

    if (req.op === 'wait') {
      const text = typeof req.text === 'string' && req.text.trim() ? req.text.trim() : null
      const selector = typeof req.selector === 'string' && req.selector.trim() ? req.selector.trim() : null
      const timeout = clampWaitTimeout(req.timeout)
      const started = Date.now()
      const deadline = started + timeout
      const checkExpr = `(() => {
        ${DEEP_HELPERS}
        const wantSel = ${JSON.stringify(selector)};
        const wantText = ${JSON.stringify(text)};
        if (!wantSel && !wantText) {
          const done = document.readyState === 'complete' && !document.querySelector('[aria-busy="true"]');
          return { matched: done, loading: !done };
        }
        const roots = walkRoots();
        if (wantSel) {
          let foundVisible = false;
          for (const root of roots) {
            let el = null;
            try { el = root.querySelector(wantSel); } catch { continue; }
            if (!el) continue;
            if (isElem(el)) {
              const win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
              const r = el.getBoundingClientRect();
              const s = win.getComputedStyle(el);
              if (s.display === 'none' || s.visibility === 'hidden' || (r.width < 1 && r.height < 1)) continue;
            }
            foundVisible = true;
            break;
          }
          if (!foundVisible) return { matched: false };
        }
        if (wantText) {
          let foundText = false;
          for (const root of roots) {
            if (root.nodeType === 9 && root.body) {
              if ((root.body.innerText || '').includes(wantText)) {
                foundText = true;
                break;
              }
            } else if (root.nodeType === 11) {
              const t = Array.from(root.children)
                .filter((c) => !/^(STYLE|SCRIPT|TEMPLATE|LINK)$/i.test(c.tagName || ''))
                .map((c) => (c.innerText || '').trim())
                .filter(Boolean)
                .join('\\n');
              if (t.includes(wantText)) {
                foundText = true;
                break;
              }
            }
          }
          if (!foundText) return { matched: false };
        }
        const loading = document.readyState !== 'complete' || !!document.querySelector('[aria-busy="true"]');
        return { matched: true, loading };
      })()`
      while (true) {
        if (interrupted()) return { ok: false, error: 'interrupted' }
        const res = await evalValue(view, checkExpr)
        if (interrupted()) return { ok: false, error: 'interrupted' }
        if (res?.matched === true) {
          return { ok: true, data: { matched: true, elapsedMs: Date.now() - started, loading: res.loading === true } }
        }
        const left = deadline - Date.now()
        if (left <= 0) return { ok: false, error: 'timeout' }
        await sleepInterruptible(Math.min(200, left), ac.signal)
      }
    }

    return { ok: false, error: 'bad_request' }
  } catch (err) {
    if (interrupted()) return { ok: false, error: 'interrupted' }
    return { ok: false, error: String(err?.message ?? err) }
  } finally {
    if (st.activeAction === action) st.activeAction = null
    if (st.focusReleaseTimer) clearTimeout(st.focusReleaseTimer)
    st.focusReleaseTimer = setTimeout(() => {
      st.focusReleaseTimer = null
      st.focusEmulated = false
      if (view.isDestroyed()) return
      view.setBackgroundThrottling(true)
      if (view.debugger.isAttached()) {
        send(view, 'Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => {})
      }
    }, 15_000)
  }
}

module.exports = { attachBrowserGuest, capturePage, interruptBrowserGuest, mayOpenTab, runBrowserCdp }
