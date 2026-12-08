'use strict';
/**
 * Chrome/Edge launching + page automation over the DevTools Protocol.
 * Zero dependencies — uses Node's native http/net/WebSocket.
 */
const { spawn } = require('child_process');
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const { CDPConnection } = require('./cdp');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function commonBrowserPaths() {
  const pf = process.env.PROGRAMFILES || 'C:\\Program Files';
  const pf86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
  const local = process.env.LOCALAPPDATA || '';
  return [
    path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    local && path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ].filter(Boolean);
}

function detectBrowser() {
  for (const p of commonBrowserPaths()) {
    try {
      if (fs.existsSync(p)) return { exe: p, name: /edge/i.test(p) ? 'Microsoft Edge' : 'Google Chrome' };
    } catch { /* ignore */ }
  }
  return null;
}

function httpJSON(port, urlPath, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method, timeout: 5000 }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (e) { reject(new Error('Bad JSON from devtools endpoint: ' + body.slice(0, 120))); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('devtools endpoint timeout')));
    req.on('error', reject);
    req.end();
  });
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForDevtools(port, timeoutMs = 25000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const v = await httpJSON(port, '/json/version');
      if (v && v.webSocketDebuggerUrl) return v;
    } catch { /* not up yet */ }
    await sleep(300);
  }
  throw new Error('Chrome DevTools endpoint did not become available (port ' + port + ')');
}

/**
 * Launch a real Chrome/Edge window with remote debugging enabled.
 * Returns { exe, port, pid, profileDir, headless }.
 */
async function launchBrowser({ browserPath = '', headless = false, profileDir, startUrl = 'about:blank', windowSize = '1280,860' } = {}) {
  const detected = detectBrowser();
  let exe = null;
  if (browserPath) {
    if (!fs.existsSync(browserPath)) throw new Error('Browser path not found: ' + browserPath);
    exe = browserPath;
  } else if (detected) {
    exe = detected.exe;
  }
  if (!exe) throw new Error('No Chrome/Edge installation found. Set a browser path in Settings.');

  const port = await freePort();
  fs.mkdirSync(profileDir, { recursive: true });

  const args = [
    '--remote-debugging-port=' + port,
    '--user-data-dir=' + profileDir,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-session-crashed-bubble',
    '--disable-features=Translate,MediaRouter',
    '--disable-popup-blocking',
    '--window-size=' + windowSize,
    '--window-position=48,48',
  ];
  if (headless) args.push('--headless=new', '--disable-gpu', '--hide-scrollbars');
  args.push(startUrl);

  const child = spawn(exe, args, { detached: true, stdio: 'ignore' });
  child.unref();
  await waitForDevtools(port);
  return { exe, port, pid: child.pid, profileDir, headless };
}

function killBrowser(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      const kill = spawn('taskkill', ['/pid', String(pid), '/T', '/f'], { stdio: 'ignore', detached: true });
      kill.unref();
    } else {
      try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
    }
  } catch { /* best effort */ }
}

/** A single browser tab/page driven over CDP. */
class Page {
  constructor(conn) {
    this.conn = conn;
    this._loadListenerInstalled = false;
    this._loadWaiters = [];
  }

  async close() {
    try { this.conn.close(); } catch { /* already closed */ }
  }

  _ensureLoadListener() {
    if (this._loadListenerInstalled) return;
    this._loadListenerInstalled = true;
    this.conn.on('Page.loadEventFired', () => {
      const waiters = this._loadWaiters.splice(0);
      for (const w of waiters) w(true);
    });
  }

  _waitLoad(timeoutMs) {
    return new Promise((resolve) => {
      const entry = (v) => resolve(v);
      this._loadWaiters.push(entry);
      setTimeout(() => {
        const i = this._loadWaiters.indexOf(entry);
        if (i >= 0) {
          this._loadWaiters.splice(i, 1);
          resolve(false);
        }
      }, timeoutMs);
    });
  }

  async goto(url, timeoutMs = 30000) {
    await this.conn.send('Page.enable');
    this._ensureLoadListener();
    const loaded = this._waitLoad(timeoutMs);
    const navPromise = this.conn.send('Page.navigate', { url });
    // Race the load timer against a navigation-level failure (DNS error,
    // connection refused, bad URL). Page.navigate resolves on commit, so a
    // plain commit result must NOT end the race — only an error does.
    const navErrPromise = navPromise.then(
      (r) => (r && r.errorText ? { navError: r.errorText } : new Promise(() => {})),
      (e) => ({ navError: String((e && e.message) || e) }),
    );
    const result = await Promise.race([loaded, navErrPromise]);
    if (result && result.navError) throw new Error('Navigation failed: ' + result.navError + ' — ' + url);
    if (result === false) throw new Error('Page did not finish loading within ' + timeoutMs + ' ms: ' + url);
    // Load event fired — make sure the navigate command did not report an
    // error late (it resolves on commit, which precedes load).
    try {
      const navRes = await navPromise;
      if (navRes && navRes.errorText) throw new Error('Navigation failed: ' + navRes.errorText + ' — ' + url);
    } catch (e) {
      if (String((e && e.message) || e).startsWith('Navigation failed:')) throw e;
      // command rejected but the load event fired anyway — tolerate.
    }
  }

  async evaluate(expression, { awaitPromise = false } = {}) {
    const res = await this.conn.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise });
    if (res.exceptionDetails) {
      const d = res.exceptionDetails;
      const text = (d.exception && d.exception.description) || d.text || 'JavaScript error';
      throw new Error(text);
    }
    return res.result ? res.result.value : undefined;
  }

  async waitForSelector(selector, { timeoutMs = 15000, visible = false } = {}) {
    const start = Date.now();
    const check = `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return 'missing';
      ${visible ? `const r = el.getBoundingClientRect();
      const st = window.getComputedStyle(el);
      if (r.width <= 0 || r.height <= 0 || st.visibility === 'hidden' || st.display === 'none') return 'hidden';` : ''}
      return 'ok';
    })()`;
    let last = 'missing';
    while (Date.now() - start < timeoutMs) {
      try {
        last = await this.evaluate(check);
      } catch (e) {
        last = 'error: ' + e.message;
      }
      if (last === 'ok') return;
      await sleep(200);
    }
    throw new Error('Element ' + selector + ' not ' + (visible ? 'visible' : 'found') + ' within ' + timeoutMs + ' ms (last state: ' + last + ')');
  }

  /**
   * Click an element.
   *  - 'auto' (default) / 'dom': fire the element's click handler directly via
   *    el.click(). Deterministic — works across navigations and in headless
   *    mode, where synthetic mouse input can be silently dropped.
   *  - 'mouse': dispatch real CDP mouse events at a hit-testable point.
   *    Realistic, but can be dropped right after a navigation in headless mode.
   */
  async click(selector, { mode = 'auto', timeoutMs = 3000 } = {}) {
    let waitErr = null;
    if (mode !== 'dom') {
      // Wait until the element is actually rendered before aiming at it. This
      // bridges the "just opened" gap — e.g. a dropdown item whose menu only
      // just flipped to display:block after the previous click — so we never
      // hit-test / click a zero-size element and dispatch the click into the
      // void. Bounded so genuinely-absent elements still fail fast-ish.
      try {
        await this.waitForSelector(selector, { timeoutMs: timeoutMs > 0 ? timeoutMs : 3000, visible: true });
      } catch (e) { waitErr = e; /* point resolution below still makes the final call */ }
    }
    // Resolve a click point that the browser's hit-test actually lands on this
    // element (or one of its children). Running elementFromPoint here also
    // "warms" the hit-test cache so the synthetic input below is not dropped
    // on elements that only just became visible (e.g. freshly opened dropdowns).
    const point = await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'nearest' });
      const r = el.getBoundingClientRect();
      const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
      const candidates = [
        [cx, cy],
        [cx, r.y + r.height * 0.72],
        [r.x + r.width * 0.32, cy],
        [r.x + r.width * 0.68, cy],
        [r.x + Math.min(r.width * 0.5, 14), cy],
      ];
      const inView = (px, py) => px >= 0 && py >= 0 && px <= window.innerWidth && py <= window.innerHeight;
      for (const [px, py] of candidates) {
        if (!inView(px, py)) continue;
        const under = document.elementFromPoint(px, py);
        if (under && (under === el || el.contains(under))) {
          return { x: Math.round(px), y: Math.round(py) };
        }
      }
      return { x: Math.round(cx), y: Math.round(cy) };
    })()`);
    if (!point) throw waitErr || new Error('Element not found: ' + selector);
    const { x, y } = point;
    if (mode === 'mouse') {
      try {
        await this.conn.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons: 0 });
        await sleep(25);
        await this.conn.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
        await sleep(45);
        await this.conn.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
        return;
      } catch {
        // fall through to DOM click
      }
    }
    await this.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (el) el.click(); })()`);
  }

  /** Set an input/textarea value the React/Vue-safe way and fire input+change events. */
  async typeText(selector, text, { clear = true } = {}) {
    return this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) throw new Error('Element not found: ' + ${JSON.stringify(selector)});
      el.focus();
      const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype
        : el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      ${clear ? `setter.call(el, '');
      el.dispatchEvent(new Event('input', { bubbles: true }));` : ''}
      setter.call(el, ${JSON.stringify(String(text))});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return el.value;
    })()`);
  }

  async clearText(selector) {
    return this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) throw new Error('Element not found: ' + ${JSON.stringify(selector)});
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(el, '');
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
  }

  /** Select an option by value / label / index. Returns {value, text}. */
  async selectOption(selector, { by = 'value', option = '' } = {}) {
    return this.evaluate(`(() => {
      const sel = document.querySelector(${JSON.stringify(selector)});
      if (!sel) throw new Error('Select element not found: ' + ${JSON.stringify(selector)});
      const wanted = ${JSON.stringify(String(option))};
      const by = ${JSON.stringify(by)};
      let target = null;
      const opts = Array.prototype.slice.call(sel.options);
      for (let i = 0; i < opts.length; i++) {
        const opt = opts[i];
        if (by === 'value' && opt.value === wanted) { target = opt; break; }
        if (by === 'label' && opt.textContent.trim() === wanted) { target = opt; break; }
        if (by === 'index' && String(i) === wanted) { target = opt; break; }
      }
      if (!target) throw new Error('No matching option (' + by + '="' + wanted + '") in ' + ${JSON.stringify(selector)});
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
      setter.call(sel, target.value);
      sel.dispatchEvent(new Event('input', { bubbles: true }));
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      return { value: target.value, text: target.textContent.trim() };
    })()`);
  }

  async readText(selector) {
    return this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) throw new Error('Element not found: ' + ${JSON.stringify(selector)});
      return (el.textContent || '').trim();
    })()`);
  }

  async readValue(selector) {
    return this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) throw new Error('Element not found: ' + ${JSON.stringify(selector)});
      return el.value;
    })()`);
  }

  async readAttribute(selector, attr) {
    return this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) throw new Error('Element not found: ' + ${JSON.stringify(selector)});
      return el.getAttribute(${JSON.stringify(attr)});
    })()`);
  }

  async title() { return this.evaluate('document.title'); }
  async url() { return this.evaluate('location.href'); }
  async readyState() { return this.evaluate('document.readyState'); }

  async screenshot(filePath) {
    const { data } = await this.conn.send('Page.captureScreenshot', { format: 'png' });
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, Buffer.from(data, 'base64'));
    return filePath;
  }
}

/** Attach to the first existing page tab. */
async function attachPage(port) {
  const targets = await httpJSON(port, '/json/list');
  const page = (targets || []).find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!page) throw new Error('No page target found in the browser');
  const conn = await CDPConnection.connect(page.webSocketDebuggerUrl);
  return new Page(conn);
}

/** Open a brand new tab and attach to it. */
async function openNewTab(port) {
  const version = await httpJSON(port, '/json/version');
  const bconn = await CDPConnection.connect(version.webSocketDebuggerUrl);
  let targetId;
  try {
    const created = await bconn.send('Target.createTarget', { url: 'about:blank' });
    targetId = created.targetId;
  } finally {
    setTimeout(() => bconn.close(), 2000);
  }
  let wsUrl = null;
  for (let i = 0; i < 60 && !wsUrl; i++) {
    try {
      const targets = await httpJSON(port, '/json/list');
      const t = (targets || []).find((x) => x.targetId === targetId);
      if (t && t.webSocketDebuggerUrl) wsUrl = t.webSocketDebuggerUrl;
    } catch { /* retry */ }
    if (!wsUrl) await sleep(150);
  }
  if (!wsUrl) throw new Error('Could not attach to the newly opened tab');
  const conn = await CDPConnection.connect(wsUrl);
  return new Page(conn);
}

module.exports = {
  detectBrowser,
  launchBrowser,
  killBrowser,
  attachPage,
  openNewTab,
  httpJSON,
  Page,
};