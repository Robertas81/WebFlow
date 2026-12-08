'use strict';
/**
 * Recorder: opens a real (headed) browser, injects a listener script into every
 * document and captures the user's interactions (clicks, typed values, dropdown
 * choices, form submits). Each captured event is reported back to the server over
 * HTTP (fetch/sendBeacon), which survives cross-page navigation — unlike a CDP
 * binding, which does not propagate to newly created documents.
 *
 * Flow: startRecording() injects the script + navigates; the page POSTs events to
 * /api/record/:id/event; receiveEvent() appends them; stopRecording() closes the
 * browser; eventsToFlow() converts the captured events into a blueprint fragment.
 */
const { launchBrowser, killBrowser, attachPage, httpJSON } = require('./browser');

/** Build the script injected into every document. Reports events to `eventUrl`. */
function buildRecorderSource(eventUrl) {
  return `(function () {
  if (window.__wfRecInstalled) return;
  window.__wfRecInstalled = true;
  var EVENT_URL = ${JSON.stringify(eventUrl)};
  function send(kind, data) {
    try {
      var payload = { kind: kind, url: location.href, t: Date.now() };
      for (var k in data) payload[k] = data[k];
      var body = JSON.stringify(payload);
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
  function selectorFor(el) {
    if (!el || !el.tagName || el.nodeType !== 1) return '';
    if (el.id) return '#' + cssEsc(el.id);
    var parts = [];
    var node = el;
    while (node && node.nodeType === 1 && parts.length < 6) {
      if (node.id) { parts.unshift('#' + cssEsc(node.id)); break; }
      var t = node.tagName.toLowerCase();
      if (node.getAttribute && node.getAttribute('name')) {
        parts.unshift(t + attrSel(node, 'name'));
        node = node.parentElement;
        continue;
      }
      var same = 0, sib = node;
      while ((sib = sib.previousElementSibling)) { if (sib.tagName === node.tagName) same++; }
      var cls = (node.className && typeof node.className === 'string') ? node.className.trim().split(/\\s+/)[0] : '';
      var seg = t + (cls ? '.' + cssEsc(cls) : '');
      if (same > 0) seg += ':nth-of-type(' + (same + 1) + ')';
      parts.unshift(seg);
      node = node.parentElement;
    }
    return parts.join(' > ');
  }
  var timers = {};
  function flushPending() {
    for (var sel in timers) {
      var item = timers[sel];
      if (!item) continue;
      clearTimeout(item.t);
      delete timers[sel];
      try { send('input', { selector: sel, value: item.el.value }); } catch (e) { /* ignore */ }
    }
  }
  // Flush any debounced typing when the document is hidden or unloaded, so a
  // quick "type then navigate" does not lose the field value.
  window.addEventListener('pagehide', flushPending);
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden') flushPending();
  });
  document.addEventListener('click', function (e) {
    var t = e.target;
    if (!t || !t.closest) return;
    if (t.tagName === 'LABEL') return; // the control itself fires its own click
    var el = t.closest('a,button,input,select,textarea,[role="button"],[role="menuitem"],[role="tab"],[role="option"],[onclick]');
    if (!el || el.disabled) return;
    var text = (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('title') || '')
      .replace(/\\s+/g, ' ').trim().slice(0, 80);
    send('click', { selector: selectorFor(el), text: text });
  }, true);
  document.addEventListener('input', function (e) {
    var el = e.target;
    if (!el || (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA')) return;
    if (el.type === 'checkbox' || el.type === 'radio') return;
    var sel = selectorFor(el);
    if (timers[sel]) clearTimeout(timers[sel].t);
    timers[sel] = { el: el, t: setTimeout(function () {
      delete timers[sel];
      send('input', { selector: sel, value: el.value });
    }, 450) };
  }, true);
  document.addEventListener('change', function (e) {
    var el = e.target;
    if (!el) return;
    if (el.tagName === 'SELECT') {
      var opt = el.options && el.options[el.selectedIndex] ? el.options[el.selectedIndex] : null;
      send('select', { selector: selectorFor(el), value: el.value, label: opt ? String(opt.textContent || '').trim() : '' });
    } else if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      if (el.type === 'checkbox' || el.type === 'radio') return;
      var sel = selectorFor(el);
      if (timers[sel]) { clearTimeout(timers[sel].t); delete timers[sel]; } // definite value just arrived
      send('input', { selector: sel, value: el.value });
    }
  }, true);
  document.addEventListener('submit', function (e) {
    var f = e.target;
    if (f && f.tagName === 'FORM') send('submit', { selector: selectorFor(f) });
  }, true);
})();`;
}

const sessions = new Map(); // id -> session

function appendEvent(session, data) {
  const kind = String((data && data.kind) || '');
  if (!['click', 'input', 'select', 'submit'].includes(kind)) return;
  const ev = {
    kind,
    selector: String(data.selector || ''),
    value: data.value === undefined ? '' : String(data.value),
    label: String(data.label || ''),
    text: String(data.text || ''),
    url: String(data.url || ''),
    t: Number(data.t) || Date.now(),
  };
  if (!ev.selector) return;
  const last = session.events[session.events.length - 1];
  if (ev.kind === 'input' && last && last.kind === 'input' && last.selector === ev.selector) {
    // Same field retyped (debounce vs change, or a correction): keep one step.
    last.value = ev.value;
    last.t = ev.t;
    return;
  }
  if (last && last.kind === ev.kind && last.selector === ev.selector && last.value === ev.value) {
    return; // exact consecutive duplicate (double-fired click etc.)
  }
  session.events.push(ev);
  if (session.events.length > 500) session.events.shift();
}

/** Called by the server when the page reports an event. */
function receiveEvent(id, data) {
  const session = sessions.get(id);
  if (!session || session.status !== 'recording') return false;
  appendEvent(session, data);
  return true;
}

async function finalizeSession(session) {
  if (session.status !== 'recording') return session;
  session.status = 'closed';
  session.stoppedAt = Date.now();
  if (session.watch) clearInterval(session.watch);
  session.watch = null;
  if (session.page) { try { session.page.conn.close(); } catch { /* ignore */ } }
  if (session.browser) { try { killBrowser(session.browser.pid); } catch { /* ignore */ } }
  return session;
}

/**
 * Launch a browser, navigate to `url` and start capturing interactions.
 * `baseUrl` is used to build the callback URL the page reports events to.
 */
async function startRecording({ url, browserPath = '', headless = false, profileDir, baseUrl = 'http://127.0.0.1:8787', windowSize = '1280,860' } = {}) {
  if (!url) throw new Error('Recording needs a start URL');
  const id = Math.random().toString(36).slice(2, 10);
  const base = String(baseUrl).replace(/\/+$/, '');
  const eventUrl = base + '/api/record/' + id + '/event';
  const source = buildRecorderSource(eventUrl);
  const session = {
    id,
    url,
    status: 'recording',
    events: [],
    startedAt: Date.now(),
    stoppedAt: null,
    browser: null,
    page: null,
    watch: null,
  };

  const browser = await launchBrowser({ browserPath, headless, profileDir, startUrl: 'about:blank', windowSize });
  session.browser = browser;
  const page = await attachPage(browser.port);
  session.page = page;

  // Inject into every document from now on, then navigate to the start URL.
  await page.conn.send('Page.enable');
  await page.conn.send('Page.addScriptToEvaluateOnNewDocument', { source });
  await page.goto(url);

  // Watchdog: if the user closes the Chrome window, finalize automatically.
  session.watch = setInterval(async () => {
    try {
      const list = await httpJSON(browser.port, '/json/list');
      const alive = (list || []).some((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (!alive) await finalizeSession(session);
    } catch {
      await finalizeSession(session);
    }
  }, 1500);

  sessions.set(id, session);
  return session;
}

function getSession(id) {
  return sessions.get(id) || null;
}

async function stopRecording(id) {
  const session = sessions.get(id);
  if (!session) return null;
  if (session.status === 'recording') {
    session.status = 'stopped';
    if (session.watch) clearInterval(session.watch);
    session.watch = null;
    session.stoppedAt = Date.now();
    if (session.page) { try { session.page.conn.close(); } catch { /* ignore */ } }
    if (session.browser) { try { killBrowser(session.browser.pid); } catch { /* ignore */ } }
  }
  return session;
}

/** Convert recorded events into a ready-to-run blueprint fragment. */
function eventsToFlow(events, startUrl) {
  const nodes = [];
  const edges = [];
  const pad = (n) => String(n).padStart(2, '0');
  const addNode = (type, title, params) => {
    const id = 'n' + pad(nodes.length + 1);
    nodes.push({ id, type, title, x: 80, y: 60 + nodes.length * 170, params });
    if (nodes.length > 1) {
      edges.push({ id: 'e' + pad(edges.length), from: nodes[nodes.length - 2].id, to: id });
    }
    return id;
  };
  addNode('browser.open', 'Open portal (recorded)', { url: startUrl });
  for (const ev of events || []) {
    if (ev.kind === 'click') {
      addNode('click.element', 'Click ' + (ev.text || ev.selector), { selector: ev.selector, mode: 'auto' });
    } else if (ev.kind === 'input') {
      addNode('input.text', 'Enter text in ' + ev.selector, { selector: ev.selector, value: ev.value, clear: true });
    } else if (ev.kind === 'select') {
      addNode('select.dropdown', 'Select "' + (ev.label || ev.value) + '"', { selector: ev.selector, by: 'value', option: ev.value, saveTo: '' });
    } else if (ev.kind === 'submit') {
      addNode('wait.navigation', 'Wait for page after submit', { timeoutMs: 0 });
    }
  }
  return { nodes, edges };
}

module.exports = { startRecording, getSession, stopRecording, receiveEvent, eventsToFlow, buildRecorderSource };