'use strict';
/**
 * Recorder: captures user interactions (clicks, typed values, dropdown choices,
 * form submits) from a real Chrome/Edge window.
 *
 * Key capabilities:
 *  - Primary CDP Runtime.addBinding transport (100% immune to HTTPS Mixed Content,
 *    strict CSP connect-src, and CORS restrictions) with HTTP fetch/sendBeacon fallback
 *  - Broad click detection covering semantic controls, ARIA roles, Shadow DOM
 *    (composedPath), and modern JS-framework clickable div/span/li elements
 *    (cursor: pointer / tabindex / data-testid)
 *  - Resilient locator generation (data-testid / #id / aria-label / name / compact CSS)
 *  - Automatic password/secret field masking into secret variables
 *  - Pause & Resume within an active session, plus attach-to-existing-browser
 *    so users can resume recording right where a finished flow stopped
 *  - Session cap + SSE subscriber notification + profile cleanup
 */
const fs = require('fs');
const { randomUUID } = require('crypto');
const { launchBrowser, killBrowser, attachPage, httpJSON } = require('./browser');

const MAX_SESSIONS = 20;
const BINDING_NAME = '__wfRecEmit';

/** Build the script injected into every document (and evaluated on already-loaded pages). */
function buildRecorderSource(eventUrl) {
  return `(function () {
  window.__wfRecEventUrl = ${JSON.stringify(eventUrl)};
  if (window.__wfRecInstalled) return;
  window.__wfRecInstalled = true;
  var seq = 0;

  function send(kind, data) {
    try {
      var EVENT_URL = window.__wfRecEventUrl;
      var payload = {
        eid: String(Date.now()) + '-' + (++seq) + '-' + Math.random().toString(36).slice(2, 6),
        kind: kind,
        url: location.href,
        t: Date.now()
      };
      for (var k in data) payload[k] = data[k];
      var body = JSON.stringify(payload);
      // Primary channel: CDP Runtime.addBinding (immune to HTTPS/CSP/CORS!)
      if (typeof window.${BINDING_NAME} === 'function') {
        try {
          window.${BINDING_NAME}(body);
          return;
        } catch (e) { /* fall through to HTTP fallback */ }
      }
      var sent = false;
      if (typeof fetch === 'function') {
        fetch(EVENT_URL, {
          method: 'POST',
          mode: 'no-cors',
          keepalive: true,
          headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
          body: body
        }).catch(function () {});
        sent = true;
      }
      if (!sent && navigator.sendBeacon) {
        navigator.sendBeacon(EVENT_URL, new Blob([body], { type: 'text/plain' }));
      }
    } catch (e) { /* never let recording break the page */ }
  }

  function cssEsc(s) {
    return String(s).replace(/[^A-Za-z0-9_-]/g, function (ch) { return '\\\\' + ch; });
  }
  function attrSel(el, name) {
    return '[' + name + '="' + String(el.getAttribute(name)).replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"') + '"]';
  }
  function isStableClass(c) {
    if (!c || c.length > 40) return false;
    if (/^(css-|sc-|jsx-|_|[a-z]{1,2}-[a-f0-9]{5,})/i.test(c)) return false;
    if (/[:\\[\\]\\/]/.test(c)) return false;
    return true;
  }
  function isSecretField(el) {
    if (!el) return false;
    var t = (el.type || '').toLowerCase();
    if (t === 'password') return true;
    var ac = (el.getAttribute && el.getAttribute('autocomplete') || '').toLowerCase();
    if (ac.indexOf('password') >= 0 || ac.indexOf('cc-') >= 0) return true;
    var nm = ((el.name || '') + ' ' + (el.id || '')).toLowerCase();
    if (/passwd|password|secret|token|cvv/.test(nm)) return true;
    return false;
  }
  function selectorFor(el) {
    if (!el || !el.tagName || el.nodeType !== 1) return '';
    var testId = el.getAttribute('data-testid') || el.getAttribute('data-test') || el.getAttribute('data-cy');
    if (testId) return 'testid=' + testId;
    if (el.id && !/^\\d+$/.test(el.id)) return '#' + cssEsc(el.id);
    var aria = el.getAttribute('aria-label');
    if (aria) {
      var ariaSel = el.tagName.toLowerCase() + attrSel(el, 'aria-label');
      try { if (document.querySelectorAll(ariaSel).length === 1) return ariaSel; } catch (e) {}
    }
    var parts = [];
    var node = el;
    while (node && node.nodeType === 1 && parts.length < 6) {
      if (node.id && !/^\\d+$/.test(node.id)) { parts.unshift('#' + cssEsc(node.id)); break; }
      var t = node.tagName.toLowerCase();
      if (node.getAttribute && node.getAttribute('name')) {
        parts.unshift(t + attrSel(node, 'name'));
        node = node.parentElement;
        continue;
      }
      var same = 0, sib = node;
      while ((sib = sib.previousElementSibling)) { if (sib.tagName === node.tagName) same++; }
      var classes = (node.className && typeof node.className === 'string')
        ? node.className.trim().split(/\\s+/).filter(isStableClass)
        : [];
      var cls = classes[0] || '';
      var seg = t + (cls ? '.' + cssEsc(cls) : '');
      if (same > 0) seg += ':nth-of-type(' + (same + 1) + ')';
      parts.unshift(seg);
      node = node.parentElement;
    }
    return parts.join(' > ');
  }

  var INTERACTIVE_SEL =
    'a,button,input,select,textarea,summary,' +
    '[role="button"],[role="link"],[role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"],' +
    '[role="tab"],[role="option"],[role="checkbox"],[role="radio"],[role="switch"],' +
    '[onclick],[tabindex]:not([tabindex="-1"]),[data-testid],[data-test],[data-cy]';

  function findClickableTarget(rawTarget) {
    if (!rawTarget || rawTarget.nodeType !== 1) return null;
    // Skip <label> ONLY when it forwards clicks to an associated input/control
    if (rawTarget.tagName === 'LABEL') {
      if (rawTarget.getAttribute('for') || rawTarget.querySelector('input,select,textarea')) return null;
    }
    var direct = rawTarget.closest ? rawTarget.closest(INTERACTIVE_SEL) : null;
    if (direct) return direct;
    // Fallback for modern React/Vue/Angular apps using clickable <div>/<span>/<li>
    var cur = rawTarget;
    for (var depth = 0; depth < 5 && cur && cur.nodeType === 1; depth++) {
      var tag = cur.tagName;
      if (tag === 'BODY' || tag === 'HTML') break;
      try {
        var st = window.getComputedStyle(cur);
        if (st && st.cursor === 'pointer') return cur;
      } catch (e) {}
      cur = cur.parentElement;
    }
    return null;
  }

  var timers = {};
  function sendInput(sel, el) {
    var secret = isSecretField(el);
    send('input', {
      selector: sel,
      value: secret ? '' : el.value,
      isSecret: secret,
      fieldName: (el.name || el.id || 'password').replace(/[^A-Za-z0-9_]/g, '_') || 'secret'
    });
  }
  function flushPending() {
    for (var sel in timers) {
      var item = timers[sel];
      if (!item) continue;
      clearTimeout(item.t);
      delete timers[sel];
      try { sendInput(sel, item.el); } catch (e) { /* ignore */ }
    }
  }
  window.addEventListener('pagehide', flushPending);
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden') flushPending();
  });

  document.addEventListener('click', function (e) {
    var raw = (e.composedPath && e.composedPath().length) ? e.composedPath()[0] : e.target;
    if (raw && raw.nodeType === 3) raw = raw.parentElement;
    var el = findClickableTarget(raw);
    if (!el || el.disabled) return;
    var sel = selectorFor(el);
    if (!sel) return;
    var text = (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('title') || '')
      .replace(/\\s+/g, ' ').trim().slice(0, 80);
    send('click', { selector: sel, text: text });
  }, true);

  document.addEventListener('input', function (e) {
    var el = (e.composedPath && e.composedPath().length) ? e.composedPath()[0] : e.target;
    if (!el || (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA')) return;
    if (el.type === 'checkbox' || el.type === 'radio') return;
    var sel = selectorFor(el);
    if (!sel) return;
    if (timers[sel]) clearTimeout(timers[sel].t);
    timers[sel] = { el: el, t: setTimeout(function () {
      delete timers[sel];
      sendInput(sel, el);
    }, 450) };
  }, true);

  document.addEventListener('change', function (e) {
    var el = (e.composedPath && e.composedPath().length) ? e.composedPath()[0] : e.target;
    if (!el) return;
    if (el.tagName === 'SELECT') {
      var opt = el.options && el.options[el.selectedIndex] ? el.options[el.selectedIndex] : null;
      send('select', { selector: selectorFor(el), value: el.value, label: opt ? String(opt.textContent || '').replace(/\\s+/g, ' ').trim() : '' });
    } else if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      if (el.type === 'checkbox' || el.type === 'radio') return;
      var sel = selectorFor(el);
      if (timers[sel]) { clearTimeout(timers[sel].t); delete timers[sel]; }
      sendInput(sel, el);
    }
  }, true);

  document.addEventListener('submit', function (e) {
    var f = e.target;
    if (f && f.tagName === 'FORM') send('submit', { selector: selectorFor(f) });
  }, true);
})();`;
}

const sessions = new Map(); // id -> session
const sessionOrder = [];

function pruneSessions() {
  while (sessionOrder.length > MAX_SESSIONS) {
    const oldId = sessionOrder.shift();
    const s = sessions.get(oldId);
    if (s && s.status !== 'recording' && s.status !== 'paused') {
      sessions.delete(oldId);
    } else if (s) {
      sessionOrder.push(oldId);
      break;
    }
  }
}

function notifySubscribers(session) {
  if (!session.subscribers) return;
  const payload = {
    recorderId: session.id,
    status: session.status,
    url: session.url,
    resumed: !!session.resumed,
    events: session.events,
  };
  for (const fn of Array.from(session.subscribers)) {
    try { fn(payload); } catch { /* ignore */ }
  }
}

function subscribeSession(id, fn) {
  const session = sessions.get(id);
  if (!session) return null;
  if (!session.subscribers) session.subscribers = new Set();
  session.subscribers.add(fn);
  return () => { session.subscribers.delete(fn); };
}

function appendEvent(session, data) {
  if (session.status !== 'recording') return;
  const kind = String((data && data.kind) || '');
  if (!['click', 'input', 'select', 'submit'].includes(kind)) return;
  if (data.eid) {
    if (session.seenEids.has(data.eid)) return;
    session.seenEids.add(data.eid);
    if (session.seenEids.size > 1000) {
      const first = session.seenEids.values().next().value;
      session.seenEids.delete(first);
    }
  }
  const isSecret = Boolean(data && data.isSecret);
  const ev = {
    kind,
    selector: String(data.selector || '').slice(0, 300),
    value: isSecret ? '' : (data.value === undefined ? '' : String(data.value).slice(0, 2000)),
    isSecret,
    fieldName: isSecret ? String(data.fieldName || 'password').replace(/[^A-Za-z0-9_]/g, '_') : '',
    label: String(data.label || '').slice(0, 200),
    text: String(data.text || '').slice(0, 120),
    url: String(data.url || '').slice(0, 500),
    t: Number(data.t) || Date.now(),
  };
  if (!ev.selector) return;
  const last = session.events[session.events.length - 1];
  if (ev.kind === 'input' && last && last.kind === 'input' && last.selector === ev.selector) {
    last.value = ev.value;
    last.isSecret = ev.isSecret;
    last.fieldName = ev.fieldName;
    last.t = ev.t;
    notifySubscribers(session);
    return;
  }
  if (last && last.kind === ev.kind && last.selector === ev.selector && last.value === ev.value && last.isSecret === ev.isSecret) {
    return;
  }
  session.events.push(ev);
  if (session.events.length > 500) session.events.shift();
  notifySubscribers(session);
}

/** Called by the server when the page reports an event over HTTP fallback. */
function receiveEvent(id, data) {
  const session = sessions.get(id);
  if (!session || session.status !== 'recording') return false;
  appendEvent(session, data);
  return true;
}

function scheduleProfileCleanup(profileDir) {
  if (!profileDir) return;
  setTimeout(() => {
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }, 6000).unref?.();
}

async function finalizeSession(session, finalStatus = 'closed', { keepOpen = false } = {}) {
  if (session.status !== 'recording' && session.status !== 'paused') return session;
  session.status = finalStatus;
  session.stoppedAt = Date.now();
  if (session.watch) clearInterval(session.watch);
  session.watch = null;
  if (session.page) {
    try {
      const curUrl = await session.page.url();
      if (curUrl) session.url = curUrl;
    } catch { /* ignore */ }
    try { session.page.conn.close(); } catch { /* ignore */ }
    session.page = null;
  }
  if (session.browser) {
    if (keepOpen) {
      session.keptBrowser = session.browser;
    } else {
      session.keptBrowser = null;
      try { killBrowser(session.browser.pid); } catch { /* ignore */ }
      scheduleProfileCleanup(session.profileDir);
    }
  }
  notifySubscribers(session);
  return session;
}

async function wireRecorderOnPage(session, page, source) {
  await page.enableDomains();
  // Install CDP Runtime.addBinding so events arrive even on strict-CSP / HTTPS sites
  try {
    await page.conn.send('Runtime.addBinding', { name: BINDING_NAME });
  } catch { /* ignore */ }

  page.conn.on('Runtime.bindingCalled', (params) => {
    if (!params || params.name !== BINDING_NAME) return;
    try {
      const data = JSON.parse(params.payload);
      appendEvent(session, data);
    } catch { /* ignore malformed payload */ }
  });

  // Re-ensure binding on main-frame navigations
  page.conn.on('Page.frameNavigated', (params) => {
    if (params && params.frame && !params.frame.parentId) {
      session.url = params.frame.url || session.url;
      page.conn.send('Runtime.addBinding', { name: BINDING_NAME }).catch(() => {});
    }
  });

  await page.conn.send('Page.addScriptToEvaluateOnNewDocument', { source });
}

function startWatchdog(session, browser) {
  session.watch = setInterval(async () => {
    try {
      const list = await httpJSON(browser.port, '/json/list');
      const alive = (list || []).some((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (!alive) await finalizeSession(session, 'closed');
    } catch {
      await finalizeSession(session, 'closed');
    }
  }, 1500);
  session.watch.unref?.();
}

/**
 * Start a fresh recording session (launches a new visible browser and navigates to `url`).
 */
async function startRecording({ url, browserPath = '', headless = false, profileDir, baseUrl = 'http://127.0.0.1:8787', windowSize = '1280,860' } = {}) {
  if (!url) throw new Error('Recording needs a start URL');
  const id = randomUUID().slice(0, 12);
  const base = String(baseUrl).replace(/\/+$/, '');
  const eventUrl = base + '/api/record/' + id + '/event';
  const source = buildRecorderSource(eventUrl);
  const session = {
    id,
    url,
    profileDir,
    resumed: false,
    status: 'recording',
    events: [],
    seenEids: new Set(),
    startedAt: Date.now(),
    stoppedAt: null,
    browser: null,
    page: null,
    watch: null,
    subscribers: new Set(),
  };

  const browser = await launchBrowser({ browserPath, headless, profileDir, startUrl: 'about:blank', windowSize });
  session.browser = browser;
  const page = await attachPage(browser.port);
  session.page = page;

  await wireRecorderOnPage(session, page, source);
  await page.goto(url);
  startWatchdog(session, browser);

  sessions.set(id, session);
  sessionOrder.push(id);
  pruneSessions();
  return session;
}

/**
 * Attach a recording session to an ALREADY OPEN browser (e.g., right after a
 * flow finishes with keepOpen, or after replaying an existing flow to resume).
 * Injects the recorder immediately into the current page AND future navigations.
 */
async function attachRecording({ browser, baseUrl = 'http://127.0.0.1:8787' } = {}) {
  if (!browser || !browser.port) throw new Error('No open browser available to resume recording');
  const id = randomUUID().slice(0, 12);
  const base = String(baseUrl).replace(/\/+$/, '');
  const eventUrl = base + '/api/record/' + id + '/event';
  const source = buildRecorderSource(eventUrl);

  const page = await attachPage(browser.port);
  let currentUrl = 'about:blank';
  try { currentUrl = await page.url(); } catch { /* ignore */ }

  const session = {
    id,
    url: currentUrl,
    profileDir: browser.profileDir || null,
    resumed: true,
    status: 'recording',
    events: [],
    seenEids: new Set(),
    startedAt: Date.now(),
    stoppedAt: null,
    browser,
    page,
    watch: null,
    subscribers: new Set(),
  };

  await wireRecorderOnPage(session, page, source);
  // Inject immediately into the already-loaded document!
  await page.evaluate(source);
  startWatchdog(session, browser);

  sessions.set(id, session);
  sessionOrder.push(id);
  pruneSessions();
  return session;
}

function getSession(id) {
  return sessions.get(id) || null;
}

function pauseRecording(id) {
  const session = sessions.get(id);
  if (!session || session.status !== 'recording') return null;
  session.status = 'paused';
  notifySubscribers(session);
  return session;
}

function resumeRecording(id) {
  const session = sessions.get(id);
  if (!session || session.status !== 'paused') return null;
  session.status = 'recording';
  notifySubscribers(session);
  return session;
}

async function stopRecording(id, { keepOpen = false } = {}) {
  const session = sessions.get(id);
  if (!session) return null;
  await finalizeSession(session, 'stopped', { keepOpen });
  return session;
}

async function stopAllRecordings() {
  for (const s of sessions.values()) {
    if (s.status === 'recording' || s.status === 'paused') await finalizeSession(s, 'stopped', { keepOpen: false });
  }
}

/**
 * Convert recorded events into a ready-to-run blueprint fragment.
 * Set `includeOpen: false` when resuming/appending onto an already-running flow.
 */
function eventsToFlow(events, startUrl, { includeOpen = true } = {}) {
  const nodes = [];
  const edges = [];
  const variables = [];
  const usedVarNames = new Set();
  const pad = (n) => String(n).padStart(2, '0');
  const addNode = (type, title, params) => {
    const id = 'n' + pad(nodes.length + 1);
    nodes.push({ id, type, title, x: 80, y: 60 + nodes.length * 170, params });
    if (nodes.length > 1) {
      edges.push({ id: 'e' + pad(edges.length + 1), from: nodes[nodes.length - 2].id, to: id, port: 'out' });
    }
    return id;
  };
  if (includeOpen && startUrl) {
    addNode('browser.open', 'Open portal (recorded)', { url: startUrl });
  }
  for (const ev of events || []) {
    if (ev.kind === 'click') {
      addNode('click.element', 'Click ' + (ev.text || ev.selector), { selector: ev.selector, mode: 'auto' });
    } else if (ev.kind === 'input') {
      if (ev.isSecret) {
        let baseName = ev.fieldName || 'password';
        let varName = baseName;
        let idx = 2;
        while (usedVarNames.has(varName)) varName = baseName + '_' + (idx++);
        usedVarNames.add(varName);
        variables.push({ name: varName, value: '', secret: true });
        addNode('input.text', 'Enter secret in ' + ev.selector, { selector: ev.selector, value: '${' + varName + '}', clear: true });
      } else {
        addNode('input.text', 'Enter text in ' + ev.selector, { selector: ev.selector, value: ev.value, clear: true });
      }
    } else if (ev.kind === 'select') {
      const useLabel = Boolean(ev.label && ev.label.trim());
      addNode('select.dropdown', 'Select "' + (useLabel ? ev.label : ev.value) + '"', {
        selector: ev.selector,
        by: useLabel ? 'label' : 'value',
        option: useLabel ? ev.label : ev.value,
        saveTo: '',
      });
    } else if (ev.kind === 'submit') {
      addNode('wait.navigation', 'Wait for page after submit', { timeoutMs: 0 });
    }
  }
  return { nodes, edges, variables };
}

module.exports = {
  startRecording,
  attachRecording,
  pauseRecording,
  resumeRecording,
  getSession,
  stopRecording,
  stopAllRecordings,
  receiveEvent,
  subscribeSession,
  eventsToFlow,
  buildRecorderSource,
};
