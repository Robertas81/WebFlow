'use strict';
/**
 * Cross-platform Chrome/Edge/Chromium launching + page automation over CDP.
 * Zero external dependencies — uses Node's native http/net/WebSocket.
 *
 * Includes:
 *  - Cross-platform browser detection (Windows / macOS / Linux)
 *  - Strict browser executable path allowlist (prevents arbitrary binary spawn)
 *  - Process registry for graceful shutdown (no orphaned Chrome processes)
 *  - Resilient locator engine (CSS, testid=, role=, label=, text=, xpath=,
 *    plus automatic Shadow DOM and same-origin iframe piercing)
 *  - Playwright-style actionability checks (attached, visible, stable, enabled)
 *  - Event-driven navigation & networkIdle waiting via CDP lifecycle events
 *  - Console & failed-network diagnostics capture per step
 *  - AbortSignal support for instant cancellation
 */
const { spawn } = require('child_process');
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const { CDPConnection } = require('./cdp');

const ALLOWED_BROWSER_EXECUTABLES = new Set([
  'chrome',
  'chrome.exe',
  'google-chrome',
  'google-chrome-stable',
  'google-chrome-beta',
  'chromium',
  'chromium-browser',
  'chromium.exe',
  'msedge',
  'msedge.exe',
  'microsoft-edge',
  'microsoft-edge-stable',
  'brave',
  'brave.exe',
  'brave-browser',
  'google chrome',
  'microsoft edge',
  'brave browser',
]);

// Active browser registry so SIGINT/SIGTERM never leaves orphaned Chrome processes.
const activeBrowsers = new Map(); // pid -> { pid, profileDir, keepOpen }

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(new Error('Run aborted'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Run aborted'));
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function commonBrowserPaths() {
  if (process.platform === 'win32') {
    const pf = process.env.PROGRAMFILES || 'C:\\Program Files';
    const pf86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
    const local = process.env.LOCALAPPDATA || '';
    return [
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      local && path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
    ].filter(Boolean);
  }
  if (process.platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    ];
  }
  // Linux / Unix
  const dirs = ['/usr/bin', '/usr/local/bin', '/snap/bin', '/opt/google/chrome', '/opt/microsoft/msedge'];
  const bins = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'microsoft-edge-stable', 'brave-browser'];
  const paths = [];
  for (const b of bins) {
    for (const d of dirs) paths.push(path.join(d, b));
  }
  const envPath = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const d of envPath) {
    for (const b of bins) paths.push(path.join(d, b));
  }
  return Array.from(new Set(paths));
}

function browserLabel(p) {
  const low = String(p).toLowerCase();
  if (low.includes('edge')) return 'Microsoft Edge';
  if (low.includes('brave')) return 'Brave Browser';
  if (low.includes('chromium')) return 'Chromium';
  return 'Google Chrome';
}

function detectBrowser() {
  for (const p of commonBrowserPaths()) {
    try {
      if (fs.existsSync(p) && fs.statSync(p).isFile()) {
        return { exe: p, name: browserLabel(p) };
      }
    } catch { /* ignore */ }
  }
  return null;
}

/**
 * Validate an explicit browserPath to prevent arbitrary binary execution via HTTP API.
 * Allows known Chromium-based browser executables unless WEBFLOW_ALLOW_CUSTOM_BROWSER=1.
 */
function validateBrowserPath(browserPath) {
  const raw = String(browserPath || '').trim();
  if (!raw) return null;
  if (/[\r\n\0]/.test(raw)) throw new Error('Invalid browser path');
  const resolved = path.resolve(raw);
  if (!fs.existsSync(resolved)) throw new Error('Browser path not found: ' + resolved);
  let st;
  try { st = fs.statSync(resolved); } catch { throw new Error('Browser path is not readable: ' + resolved); }
  if (!st.isFile()) throw new Error('Browser path must point to an executable file: ' + resolved);
  if (process.env.WEBFLOW_ALLOW_CUSTOM_BROWSER !== '1') {
    const base = path.basename(resolved).toLowerCase();
    if (!ALLOWED_BROWSER_EXECUTABLES.has(base)) {
      throw new Error(
        'Disallowed browser executable "' + path.basename(resolved) +
        '". Only Chrome/Edge/Chromium/Brave executables are allowed (set WEBFLOW_ALLOW_CUSTOM_BROWSER=1 to override).'
      );
    }
  }
  return resolved;
}

function httpJSON(port, urlPath, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method, timeout: 5000 }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch { reject(new Error('Bad JSON from devtools endpoint: ' + body.slice(0, 120))); }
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

async function waitForDevtools(port, timeoutMs = 25000, signal = null) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (signal && signal.aborted) throw new Error('Run aborted');
    try {
      const v = await httpJSON(port, '/json/version');
      if (v && v.webSocketDebuggerUrl) return v;
    } catch { /* not up yet */ }
    await sleep(250, signal);
  }
  throw new Error('Chrome DevTools endpoint did not become available (port ' + port + ')');
}

function registerBrowser(info) {
  if (info && info.pid) activeBrowsers.set(info.pid, info);
}

function unregisterBrowser(pid) {
  if (pid) activeBrowsers.delete(pid);
}

function killBrowser(pid) {
  if (!pid) return;
  unregisterBrowser(pid);
  try {
    if (process.platform === 'win32') {
      const kill = spawn('taskkill', ['/pid', String(pid), '/T', '/f'], { stdio: 'ignore', detached: true });
      kill.unref();
    } else {
      try { process.kill(-pid, 'SIGTERM'); } catch {
        try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
      }
    }
  } catch { /* best effort */ }
}

function cleanupAllBrowsers() {
  for (const [pid, info] of Array.from(activeBrowsers.entries())) {
    killBrowser(pid);
    if (info && info.profileDir && !info.keepOpen) {
      try { fs.rmSync(info.profileDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
  activeBrowsers.clear();
}

/**
 * Pre-seed Chromium/Edge profile Preferences so native browser bubbles
 * ("Save password?", "Access other apps and services on this device" /
 * Local Network Access, notifications) never interrupt recording or test runs.
 */
function seedProfilePreferences(profileDir) {
  const defaultDir = path.join(profileDir, 'Default');
  const prefFile = path.join(defaultDir, 'Preferences');
  if (fs.existsSync(prefFile)) return;
  fs.mkdirSync(defaultDir, { recursive: true });
  const prefs = {
    credentials_enable_service: false,
    credentials_enable_autosignin: false,
    autofill: {
      profile_enabled: false,
      credit_card_enabled: false,
    },
    profile: {
      password_manager_enabled: false,
      password_manager_leak_detection: false,
      default_content_setting_values: {
        local_network_access: 1,
        notifications: 2,
      },
    },
  };
  fs.writeFileSync(prefFile, JSON.stringify(prefs, null, 2));
}

/**
 * Launch a real Chrome/Edge window with remote debugging enabled.
 * Returns { exe, port, pid, profileDir, headless }.
 */
async function launchBrowser({ browserPath = '', headless = false, profileDir, startUrl = 'about:blank', windowSize = '1280,860', signal = null } = {}) {
  const detected = detectBrowser();
  let exe = null;
  if (browserPath) {
    exe = validateBrowserPath(browserPath);
  } else if (detected) {
    exe = detected.exe;
  }
  if (!exe) throw new Error('No Chrome/Edge/Chromium installation found. Set a browser path in Settings.');

  const port = await freePort();
  fs.mkdirSync(profileDir, { recursive: true });
  seedProfilePreferences(profileDir);

  const disabledFeatures = [
    'Translate',
    'MediaRouter',
    'OptimizationHints',
    'AutofillServerCommunication',
    'PasswordLeakDetection',
    'PasswordManagerOnboarding',
    'LocalNetworkAccessChecks',
    'LocalNetworkAccessChecksWebSockets',
    'LocalNetworkAccessChecksWebRTC',
    'BlockInsecurePrivateNetworkRequests',
    'PrivateNetworkAccessSendPreflights',
    'msEdgeSignInFRE',
    'msEdgeAccountConsistency',
    'msEdgeSync',
    'EdgeSignin',
  ].join(',');

  const args = [
    '--remote-debugging-port=' + port,
    '--user-data-dir=' + profileDir,
    '--no-first-run',
    '--no-default-browser-check',
    '--no-service-autorun',
    '--password-store=basic',
    '--disable-save-password-bubble',
    '--disable-sync',
    '--disable-signin-promo',
    '--disable-notifications',
    '--disable-infobars',
    '--disable-component-update',
    '--disable-background-networking',
    '--disable-session-crashed-bubble',
    '--disable-features=' + disabledFeatures,
    '--edge-skip-compat-layer-relaunch',
    '--disable-popup-blocking',
    '--window-size=' + windowSize,
    '--window-position=48,48',
  ];
  if (headless) args.push('--headless=new', '--disable-gpu', '--hide-scrollbars');
  args.push(startUrl);

  const child = spawn(exe, args, { detached: true, stdio: 'ignore' });
  child.unref();
  const info = { exe, port, pid: child.pid, profileDir, headless };
  registerBrowser(info);
  try {
    await waitForDevtools(port, 25000, signal);
  } catch (e) {
    killBrowser(child.pid);
    throw e;
  }
  return info;
}

/**
 * Shared client-side locator resolver injected into Runtime.evaluate calls.
 * Supports:
 *   - testid=<id>              ([data-testid], [data-test], [data-cy])
 *   - role=<role>[name="..."]  (ARIA role + accessible name)
 *   - label=<text>             (<label> associated input or [aria-label])
 *   - text=<text>              (visible text match, deepest matching element)
 *   - xpath=<expr>             (XPath expression)
 *   - standard CSS selectors   (with automatic Shadow DOM & same-origin iframe piercing)
 */
const LOCATOR_HELPER_JS = `
function __wfResolve(raw) {
  var q = String(raw || '').trim();
  if (!q) return null;

  function collectRoots(doc, out) {
    out.push(doc);
    var all;
    try { all = doc.querySelectorAll('*'); } catch (e) { return; }
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      if (el.shadowRoot) collectRoots(el.shadowRoot, out);
      if (el.tagName === 'IFRAME') {
        try {
          if (el.contentDocument) collectRoots(el.contentDocument, out);
        } catch (e) { /* cross-origin iframe */ }
      }
    }
  }

  function normText(s) {
    return String(s || '').replace(/\\s+/g, ' ').trim();
  }

  function accessibleName(el) {
    var aria = el.getAttribute && el.getAttribute('aria-label');
    if (aria) return normText(aria);
    if (el.id && el.ownerDocument) {
      var lbl = el.ownerDocument.querySelector('label[for="' + el.id.replace(/"/g, '\\\\"') + '"]');
      if (lbl) return normText(lbl.textContent);
    }
    var val = el.tagName === 'INPUT' && (el.type === 'submit' || el.type === 'button') ? el.value : '';
    return normText(el.innerText || el.textContent || val || (el.getAttribute && el.getAttribute('title')) || '');
  }

  function implicitRole(el) {
    var explicit = el.getAttribute && el.getAttribute('role');
    if (explicit) return explicit.toLowerCase();
    var tag = (el.tagName || '').toLowerCase();
    if (tag === 'button') return 'button';
    if (tag === 'a' && el.hasAttribute('href')) return 'link';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'option') return 'option';
    if (/^h[1-6]$/.test(tag)) return 'heading';
    if (tag === 'input') {
      var t = (el.type || 'text').toLowerCase();
      if (t === 'submit' || t === 'button' || t === 'reset') return 'button';
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      return 'textbox';
    }
    return '';
  }

  function searchInRoot(root) {
    if (q.indexOf('testid=') === 0) {
      var id = q.slice(7).trim().replace(/^["']|["']$/g, '');
      var esc = id.replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"');
      return root.querySelector('[data-testid="' + esc + '"],[data-test="' + esc + '"],[data-cy="' + esc + '"]');
    }
    if (q.indexOf('xpath=') === 0) {
      if (!root.evaluate && root.ownerDocument) return null;
      var doc = root.nodeType === 9 ? root : root.ownerDocument;
      if (!doc || !doc.evaluate) return null;
      var res = doc.evaluate(q.slice(6).trim(), root, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null);
      return res.singleNodeValue;
    }
    if (q.indexOf('label=') === 0) {
      var wanted = normText(q.slice(6).replace(/^["']|["']$/g, '')).toLowerCase();
      var labels = root.querySelectorAll('label');
      for (var i = 0; i < labels.length; i++) {
        if (normText(labels[i].textContent).toLowerCase().indexOf(wanted) >= 0) {
          var forId = labels[i].getAttribute('for');
          if (forId) {
            var target = root.querySelector('#' + (window.CSS && CSS.escape ? CSS.escape(forId) : forId));
            if (target) return target;
          }
          var nested = labels[i].querySelector('input,select,textarea');
          if (nested) return nested;
        }
      }
      var ariaEls = root.querySelectorAll('[aria-label]');
      for (var j = 0; j < ariaEls.length; j++) {
        if (normText(ariaEls[j].getAttribute('aria-label')).toLowerCase().indexOf(wanted) >= 0) return ariaEls[j];
      }
      return null;
    }
    if (q.indexOf('role=') === 0) {
      var spec = q.slice(5).trim();
      var m = spec.match(/^([a-zA-Z0-9_-]+)(?:\\[name=["']?([^\\]"']+)["']?\\])?$/);
      if (!m) return null;
      var roleWanted = m[1].toLowerCase();
      var nameWanted = m[2] ? normText(m[2]).toLowerCase() : null;
      var els = root.querySelectorAll('*');
      for (var k = 0; k < els.length; k++) {
        if (implicitRole(els[k]) !== roleWanted) continue;
        if (!nameWanted) return els[k];
        if (accessibleName(els[k]).toLowerCase().indexOf(nameWanted) >= 0) return els[k];
      }
      return null;
    }
    if (q.indexOf('text=') === 0) {
      var txt = q.slice(5).trim();
      var exact = (txt.startsWith('"') && txt.endsWith('"')) || (txt.startsWith("'") && txt.endsWith("'"));
      var needle = normText(exact ? txt.slice(1, -1) : txt).toLowerCase();
      var all = root.querySelectorAll('a,button,label,input,option,[role="button"],[role="menuitem"],[role="tab"],[role="link"],span,div,p,h1,h2,h3,h4,li,td,th');
      var best = null;
      for (var n = 0; n < all.length; n++) {
        var el = all[n];
        var t = normText(el.innerText || el.textContent || el.value || '').toLowerCase();
        var match = exact ? t === needle : t.indexOf(needle) >= 0;
        if (match) {
          if (!best || t.length < normText(best.innerText || best.textContent || '').length) best = el;
        }
      }
      return best;
    }
    // Standard CSS (fast path)
    try { return root.querySelector(q); } catch (e) { return null; }
  }

  // Fast path: check top document first without scanning entire DOM tree
  var fast = searchInRoot(document);
  if (fast) return fast;

  // Fallback: traverse Shadow DOM roots and same-origin iframes
  var roots = [];
  collectRoots(document, roots);
  for (var r = 1; r < roots.length; r++) {
    var found = searchInRoot(roots[r]);
    if (found) return found;
  }
  return null;
}
`;

/** A single browser tab/page driven over CDP. */
class Page {
  constructor(conn) {
    this.conn = conn;
    this._domainsReady = false;
    this._loadWaiters = [];
    this._navWaiters = [];
    this._lifecycleWaiters = [];
    this._consoleErrors = [];
    this._networkErrors = [];
    this._inFlightRequests = new Set();
    this._lastNavAt = 0;
    this._lastUrl = '';
    this._installEventListeners();
  }

  _installEventListeners() {
    this.conn.on('Page.loadEventFired', () => {
      const waiters = this._loadWaiters.splice(0);
      for (const w of waiters) w(true);
    });
    this.conn.on('Page.frameNavigated', (params) => {
      if (params && params.frame && !params.frame.parentId) {
        this._lastNavAt = Date.now();
        this._lastUrl = params.frame.url || '';
        const waiters = this._navWaiters.splice(0);
        for (const w of waiters) w(this._lastUrl);
      }
    });
    this.conn.on('Page.lifecycleEvent', (params) => {
      if (!params || !params.name) return;
      const name = params.name;
      for (let i = this._lifecycleWaiters.length - 1; i >= 0; i--) {
        const w = this._lifecycleWaiters[i];
        if (w.names.includes(name)) {
          this._lifecycleWaiters.splice(i, 1);
          w.resolve(name);
        }
      }
    });
    this.conn.on('Runtime.consoleAPICalled', (params) => {
      if (!params) return;
      if (params.type === 'error' || params.type === 'assert') {
        const text = (params.args || [])
          .map((a) => (a.value !== undefined ? String(a.value) : a.description || a.type || ''))
          .join(' ')
          .slice(0, 300);
        this._consoleErrors.push({ t: Date.now(), type: params.type, text });
        if (this._consoleErrors.length > 100) this._consoleErrors.shift();
      }
    });
    this.conn.on('Runtime.exceptionThrown', (params) => {
      const d = params && params.exceptionDetails;
      if (!d) return;
      const text = ((d.exception && d.exception.description) || d.text || 'Uncaught exception').slice(0, 300);
      this._consoleErrors.push({ t: Date.now(), type: 'exception', text });
      if (this._consoleErrors.length > 100) this._consoleErrors.shift();
    });
    this.conn.on('Network.requestWillBeSent', (params) => {
      if (params && params.requestId) this._inFlightRequests.add(params.requestId);
    });
    this.conn.on('Network.loadingFinished', (params) => {
      if (params && params.requestId) this._inFlightRequests.delete(params.requestId);
    });
    this.conn.on('Network.loadingFailed', (params) => {
      if (!params) return;
      this._inFlightRequests.delete(params.requestId);
      if (params.canceled) return;
      this._networkErrors.push({
        t: Date.now(),
        type: 'failed',
        error: params.errorText || 'Network error',
        resourceType: params.type || '',
      });
      if (this._networkErrors.length > 100) this._networkErrors.shift();
    });
    this.conn.on('Network.responseReceived', (params) => {
      if (!params || !params.response) return;
      const r = params.response;
      if (r.status >= 400) {
        this._networkErrors.push({
          t: Date.now(),
          type: 'http',
          status: r.status,
          url: String(r.url || '').slice(0, 200),
        });
        if (this._networkErrors.length > 100) this._networkErrors.shift();
      }
    });
  }

  async enableDomains({ signal } = {}) {
    if (this._domainsReady) return;
    this._domainsReady = true;
    await this.conn.send('Page.enable', {}, { signal });
    try { await this.conn.send('Page.setLifecycleEventsEnabled', { enabled: true }, { signal }); } catch { /* older browsers */ }
    try { await this.conn.send('Runtime.enable', {}, { signal }); } catch { /* ignore */ }
    try { await this.conn.send('Network.enable', {}, { signal }); } catch { /* ignore */ }
  }

  /** Return and clear accumulated console/network errors since last drain (or inspect since timestamp). */
  getDiagnosticsSince(sinceTs = 0) {
    return {
      consoleErrors: this._consoleErrors.filter((e) => e.t >= sinceTs),
      networkErrors: this._networkErrors.filter((e) => e.t >= sinceTs),
    };
  }

  async close() {
    try { this.conn.close(); } catch { /* already closed */ }
  }

  _waitLoad(timeoutMs, signal) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) { reject(new Error('Run aborted')); return; }
      const entry = (v) => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve(v);
      };
      const onAbort = () => {
        const i = this._loadWaiters.indexOf(entry);
        if (i >= 0) this._loadWaiters.splice(i, 1);
        clearTimeout(timer);
        reject(new Error('Run aborted'));
      };
      const timer = setTimeout(() => {
        const i = this._loadWaiters.indexOf(entry);
        if (i >= 0) this._loadWaiters.splice(i, 1);
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve(false);
      }, timeoutMs);
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      this._loadWaiters.push(entry);
    });
  }

  _waitLifecycle(names, timeoutMs, signal) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) { reject(new Error('Run aborted')); return; }
      const waiter = {
        names,
        resolve: (name) => {
          clearTimeout(timer);
          if (signal) signal.removeEventListener('abort', onAbort);
          resolve(name);
        },
      };
      const onAbort = () => {
        const i = this._lifecycleWaiters.indexOf(waiter);
        if (i >= 0) this._lifecycleWaiters.splice(i, 1);
        clearTimeout(timer);
        reject(new Error('Run aborted'));
      };
      const timer = setTimeout(() => {
        const i = this._lifecycleWaiters.indexOf(waiter);
        if (i >= 0) this._lifecycleWaiters.splice(i, 1);
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve(null);
      }, timeoutMs);
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      this._lifecycleWaiters.push(waiter);
    });
  }

  async goto(url, timeoutMs = 30000, { waitUntil = 'load', signal } = {}) {
    await this.enableDomains({ signal });
    const loaded = waitUntil === 'networkIdle'
      ? this._waitLifecycle(['networkIdle', 'networkAlmostIdle'], timeoutMs, signal).then((r) => Boolean(r))
      : waitUntil === 'domcontentloaded'
        ? this._waitLifecycle(['DOMContentLoaded', 'load'], timeoutMs, signal).then((r) => Boolean(r))
        : this._waitLoad(timeoutMs, signal);

    const navPromise = this.conn.send('Page.navigate', { url }, { timeoutMs, signal });
    const navErrPromise = navPromise.then(
      (r) => (r && r.errorText ? { navError: r.errorText } : new Promise(() => {})),
      (e) => ({ navError: String((e && e.message) || e) }),
    );
    const result = await Promise.race([loaded, navErrPromise]);
    if (result && result.navError) throw new Error('Navigation failed: ' + result.navError + ' — ' + url);
    if (result === false) throw new Error('Page did not finish loading within ' + timeoutMs + ' ms: ' + url);
    try {
      const navRes = await navPromise;
      if (navRes && navRes.errorText) throw new Error('Navigation failed: ' + navRes.errorText + ' — ' + url);
    } catch (e) {
      if (String((e && e.message) || e).startsWith('Navigation failed:')) throw e;
    }
  }

  /**
   * Event-driven navigation wait: listens for CDP frameNavigated / load / networkIdle,
   * while gracefully accepting a fast navigation that already committed just before
   * this step began.
   */
  async waitForNavigation({ timeoutMs = 20000, waitUntil = 'load', signal } = {}) {
    await this.enableDomains({ signal });
    const start = Date.now();
    let startUrl = '';
    try { startUrl = await this.url({ signal }); } catch { startUrl = this._lastUrl; }

    // If a navigation already committed right before this step started (within 1500ms)
    // and the document is already complete, settle quickly.
    const recentlyNavigated = this._lastNavAt > 0 && (start - this._lastNavAt) < 1500;
    const graceMs = recentlyNavigated ? 250 : 900;

    let sawNav = recentlyNavigated;
    const offNav = this.conn.on('Page.frameNavigated', (p) => {
      if (p && p.frame && !p.frame.parentId) sawNav = true;
    });
    const offLoad = this.conn.on('Page.loadEventFired', () => { sawNav = true; });

    try {
      while (Date.now() - start < timeoutMs) {
        if (signal && signal.aborted) throw new Error('Run aborted');
        let st = null;
        try {
          st = await this.evaluate('({ url: location.href, ready: document.readyState })', { signal });
        } catch {
          st = null; // context destroyed during navigation
          sawNav = true;
        }
        if (st) {
          if (st.url !== startUrl) sawNav = true;
          const domReady = waitUntil === 'domcontentloaded'
            ? (st.ready === 'interactive' || st.ready === 'complete')
            : st.ready === 'complete';
          const netIdle = waitUntil !== 'networkIdle' || this._inFlightRequests.size === 0;
          if (domReady && netIdle && (sawNav || Date.now() - start >= graceMs)) {
            return st.url;
          }
        }
        await sleep(100, signal);
      }
      throw new Error('Navigation did not complete within ' + timeoutMs + ' ms' + (sawNav ? '' : ' (page never changed)'));
    } finally {
      offNav();
      offLoad();
    }
  }

  async evaluate(expression, { awaitPromise = false, timeoutMs = 30000, signal } = {}) {
    const res = await this.conn.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise }, { timeoutMs, signal });
    if (res.exceptionDetails) {
      const d = res.exceptionDetails;
      const text = (d.exception && d.exception.description) || d.text || 'JavaScript error';
      throw new Error(text);
    }
    return res.result ? res.result.value : undefined;
  }

  /**
   * Playwright-style actionability wait:
   *  - attached: element exists in DOM / Shadow DOM / same-origin iframe
   *  - visible: non-zero rect, display != none, visibility != hidden, opacity > 0
   *  - enabled: not disabled / aria-disabled != true
   *  - stable: bounding box did not shift across two consecutive checks
   */
  async waitForSelector(selector, { timeoutMs = 15000, visible = false, enabled = false, stable = false, signal } = {}) {
    const start = Date.now();
    const checkExpr = `(() => {
      ${LOCATOR_HELPER_JS}
      const el = __wfResolve(${JSON.stringify(selector)});
      if (!el) return { state: 'missing' };
      const r = el.getBoundingClientRect();
      const win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
      const st = win.getComputedStyle(el);
      ${visible ? `
      if (r.width <= 0 || r.height <= 0 || st.visibility === 'hidden' || st.display === 'none' || parseFloat(st.opacity) === 0) {
        return { state: 'hidden' };
      }` : ''}
      ${enabled ? `
      if (el.disabled || (el.getAttribute && el.getAttribute('aria-disabled') === 'true')) {
        return { state: 'disabled' };
      }` : ''}
      return { state: 'ok', rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } };
    })()`;

    let last = 'missing';
    let prevRect = null;
    while (true) {
      if (signal && signal.aborted) throw new Error('Run aborted');
      try {
        const res = await this.evaluate(checkExpr, { signal });
        if (res && res.state === 'ok') {
          if (!stable) return;
          const r = res.rect;
          if (prevRect && Math.abs(r.x - prevRect.x) <= 1 && Math.abs(r.y - prevRect.y) <= 1 &&
              Math.abs(r.w - prevRect.w) <= 1 && Math.abs(r.h - prevRect.h) <= 1) {
            return;
          }
          prevRect = r;
          last = 'animating';
        } else {
          prevRect = null;
          last = (res && res.state) || 'missing';
        }
      } catch (e) {
        if (signal && signal.aborted) throw e;
        prevRect = null;
        last = 'error: ' + e.message;
      }
      if (Date.now() - start >= timeoutMs) break;
      await sleep(stable && last === 'animating' ? 50 : 120, signal);
    }
    throw new Error('Element ' + selector + ' not ready within ' + timeoutMs + ' ms (last state: ' + last + ')');
  }

  /** Check immediately whether an element exists (and optionally is visible). */
  async hasElement(selector, { visible = false, signal } = {}) {
    return this.evaluate(`(() => {
      ${LOCATOR_HELPER_JS}
      const el = __wfResolve(${JSON.stringify(selector)});
      if (!el) return false;
      ${visible ? `
      const r = el.getBoundingClientRect();
      const win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
      const st = win.getComputedStyle(el);
      if (r.width <= 0 || r.height <= 0 || st.visibility === 'hidden' || st.display === 'none' || parseFloat(st.opacity) === 0) return false;` : ''}
      return true;
    })()`, { signal });
  }

  /**
   * Click an element with auto-wait & actionability checks.
   *  - 'auto' / 'dom': waits for visible & enabled, scrolls into view, then clicks via DOM.
   *  - 'mouse': waits for visible, enabled & stable, hit-tests a clear point, then dispatches real CDP mouse events.
   */
  async click(selector, { mode = 'auto', timeoutMs = 15000, signal } = {}) {
    let waitErr = null;
    if (mode !== 'dom') {
      try {
        await this.waitForSelector(selector, {
          timeoutMs: timeoutMs > 0 ? timeoutMs : 5000,
          visible: true,
          enabled: true,
          stable: mode === 'mouse',
          signal,
        });
      } catch (e) {
        if (signal && signal.aborted) throw e;
        waitErr = e;
      }
    } else if (timeoutMs > 0) {
      await this.waitForSelector(selector, { timeoutMs, visible: false, signal });
    }

    const point = await this.evaluate(`(() => {
      ${LOCATOR_HELPER_JS}
      const el = __wfResolve(${JSON.stringify(selector)});
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'nearest' });
      const r = el.getBoundingClientRect();
      const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
      const doc = el.ownerDocument || document;
      const win = doc.defaultView || window;
      const candidates = [
        [cx, cy],
        [cx, r.y + r.height * 0.72],
        [r.x + r.width * 0.32, cy],
        [r.x + r.width * 0.68, cy],
        [r.x + Math.min(r.width * 0.5, 14), cy],
      ];
      const inView = (px, py) => px >= 0 && py >= 0 && px <= win.innerWidth && py <= win.innerHeight;
      for (const [px, py] of candidates) {
        if (!inView(px, py)) continue;
        const under = doc.elementFromPoint(px, py);
        if (under && (under === el || el.contains(under))) {
          return { x: Math.round(px), y: Math.round(py) };
        }
      }
      return { x: Math.round(cx), y: Math.round(cy) };
    })()`, { signal });

    if (!point) throw waitErr || new Error('Element not found: ' + selector);
    const { x, y } = point;
    if (mode === 'mouse') {
      try {
        await this.conn.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons: 0 }, { signal });
        await sleep(20, signal);
        await this.conn.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 }, { signal });
        await sleep(35, signal);
        await this.conn.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 }, { signal });
        return;
      } catch (e) {
        if (signal && signal.aborted) throw e;
        // fall through to DOM click
      }
    }
    if (mode === 'async') {
      // Fire-and-forget click: returns immediately even if the click handler
      // invokes a blocking print dialog, alert(), or synchronous print-agent call.
      await this.evaluate(`(() => {
        ${LOCATOR_HELPER_JS}
        const el = __wfResolve(${JSON.stringify(selector)});
        if (!el) throw new Error('Element disappeared before click: ' + ${JSON.stringify(selector)});
        setTimeout(() => { try { el.click(); } catch (e) {} }, 0);
      })()`, { signal });
      return;
    }
    await this.evaluate(`(() => {
      ${LOCATOR_HELPER_JS}
      const el = __wfResolve(${JSON.stringify(selector)});
      if (!el) throw new Error('Element disappeared before click: ' + ${JSON.stringify(selector)});
      el.click();
    })()`, { signal });
  }

  /** Set an input/textarea value (framework-safe 'fill' or real CDP 'keys'). */
  async typeText(selector, text, { clear = true, typingMode = 'fill', timeoutMs = 15000, signal } = {}) {
    if (timeoutMs > 0) {
      await this.waitForSelector(selector, { timeoutMs, visible: true, enabled: true, signal });
    }
    if (typingMode === 'keys') {
      await this.evaluate(`(() => {
        ${LOCATOR_HELPER_JS}
        const el = __wfResolve(${JSON.stringify(selector)});
        if (!el) throw new Error('Element not found: ' + ${JSON.stringify(selector)});
        el.scrollIntoView({ block: 'center', inline: 'nearest' });
        el.focus();
        ${clear ? `
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(el, ''); else el.value = '';
        el.dispatchEvent(new Event('input', { bubbles: true }));` : ''}
      })()`, { signal });
      await this.conn.send('Input.insertText', { text: String(text) }, { signal });
      await this.evaluate(`(() => {
        ${LOCATOR_HELPER_JS}
        const el = __wfResolve(${JSON.stringify(selector)});
        if (el) el.dispatchEvent(new Event('change', { bubbles: true }));
      })()`, { signal });
      return String(text);
    }
    return this.evaluate(`(() => {
      ${LOCATOR_HELPER_JS}
      const el = __wfResolve(${JSON.stringify(selector)});
      if (!el) throw new Error('Element not found: ' + ${JSON.stringify(selector)});
      el.scrollIntoView({ block: 'center', inline: 'nearest' });
      el.focus();
      const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype
        : el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      const setter = desc && desc.set;
      ${clear ? `if (setter) setter.call(el, ''); else el.value = '';
      el.dispatchEvent(new Event('input', { bubbles: true }));` : ''}
      const nextVal = ${clear ? JSON.stringify(String(text)) : `(el.value || '') + ${JSON.stringify(String(text))}`};
      if (setter) setter.call(el, nextVal); else el.value = nextVal;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return el.value;
    })()`, { signal });
  }

  async clearText(selector, { timeoutMs = 15000, signal } = {}) {
    if (timeoutMs > 0) {
      await this.waitForSelector(selector, { timeoutMs, visible: true, enabled: true, signal });
    }
    return this.evaluate(`(() => {
      ${LOCATOR_HELPER_JS}
      const el = __wfResolve(${JSON.stringify(selector)});
      if (!el) throw new Error('Element not found: ' + ${JSON.stringify(selector)});
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, ''); else el.value = '';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`, { signal });
  }

  /**
   * Select an option by label / value / index. Auto-waits both for the <select>
   * element AND for the matching <option> to appear (handles AJAX-populated
   * cascading dropdowns). Returns {value, text}.
   */
  async selectOption(selector, { by = 'value', option = '', timeoutMs = 15000, signal } = {}) {
    if (timeoutMs > 0) {
      await this.waitForSelector(selector, { timeoutMs, visible: true, enabled: true, signal });
    }
    const start = Date.now();
    const budget = Math.max(0, Number(timeoutMs) || 0);
    let lastErr = null;
    while (true) {
      if (signal && signal.aborted) throw new Error('Run aborted');
      try {
        return await this.evaluate(`(() => {
          ${LOCATOR_HELPER_JS}
          const sel = __wfResolve(${JSON.stringify(selector)});
          if (!sel) throw new Error('Select element not found: ' + ${JSON.stringify(selector)});
          const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
          const wanted = norm(${JSON.stringify(String(option))});
          const wantedRaw = ${JSON.stringify(String(option))};
          const by = ${JSON.stringify(by)};
          let target = null;
          const opts = Array.prototype.slice.call(sel.options || []);
          for (let i = 0; i < opts.length; i++) {
            const opt = opts[i];
            if (by === 'value' && opt.value === wantedRaw) { target = opt; break; }
            if (by === 'label' && norm(opt.textContent) === wanted) { target = opt; break; }
            if (by === 'index' && String(i) === wanted) { target = opt; break; }
          }
          // Case-insensitive fallback for label if exact match not found
          if (!target && by === 'label') {
            const low = wanted.toLowerCase();
            for (let i = 0; i < opts.length; i++) {
              if (norm(opts[i].textContent).toLowerCase() === low) { target = opts[i]; break; }
            }
          }
          if (!target) {
            const preview = opts.slice(0, 8).map((o) => '"' + norm(o.textContent) + '" (value=' + o.value + ')').join(', ');
            throw new Error(
              'No matching option (' + by + '="' + wantedRaw + '") in ' + ${JSON.stringify(selector)} +
              (preview ? ' — available: ' + preview + (opts.length > 8 ? ' …' : '') : ' (no options loaded)')
            );
          }
          const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
          if (setter) setter.call(sel, target.value); else sel.value = target.value;
          sel.dispatchEvent(new Event('input', { bubbles: true }));
          sel.dispatchEvent(new Event('change', { bubbles: true }));
          return { value: target.value, text: norm(target.textContent) };
        })()`, { signal });
      } catch (e) {
        if (signal && signal.aborted) throw e;
        lastErr = e;
        if (Date.now() - start >= budget) throw lastErr;
        await sleep(180, signal);
      }
    }
  }

  async readText(selector, { timeoutMs = 0, signal } = {}) {
    if (timeoutMs > 0) await this.waitForSelector(selector, { timeoutMs, signal });
    return this.evaluate(`(() => {
      ${LOCATOR_HELPER_JS}
      const el = __wfResolve(${JSON.stringify(selector)});
      if (!el) throw new Error('Element not found: ' + ${JSON.stringify(selector)});
      return (el.textContent || '').trim();
    })()`, { signal });
  }

  async readValue(selector, { timeoutMs = 0, signal } = {}) {
    if (timeoutMs > 0) await this.waitForSelector(selector, { timeoutMs, signal });
    return this.evaluate(`(() => {
      ${LOCATOR_HELPER_JS}
      const el = __wfResolve(${JSON.stringify(selector)});
      if (!el) throw new Error('Element not found: ' + ${JSON.stringify(selector)});
      return el.value;
    })()`, { signal });
  }

  async readAttribute(selector, attr, { timeoutMs = 0, signal } = {}) {
    if (timeoutMs > 0) await this.waitForSelector(selector, { timeoutMs, signal });
    return this.evaluate(`(() => {
      ${LOCATOR_HELPER_JS}
      const el = __wfResolve(${JSON.stringify(selector)});
      if (!el) throw new Error('Element not found: ' + ${JSON.stringify(selector)});
      return el.getAttribute(${JSON.stringify(attr)});
    })()`, { signal });
  }

  async title({ signal } = {}) { return this.evaluate('document.title', { signal }); }
  async url({ signal } = {}) { return this.evaluate('location.href', { signal }); }
  async readyState({ signal } = {}) { return this.evaluate('document.readyState', { signal }); }

  async screenshot(filePath, { signal } = {}) {
    const { data } = await this.conn.send('Page.captureScreenshot', { format: 'png' }, { signal });
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, Buffer.from(data, 'base64'));
    return filePath;
  }
}

/** Attach to the first existing page tab and enable observability domains. */
async function attachPage(port, { signal } = {}) {
  const targets = await httpJSON(port, '/json/list');
  const pageTarget = (targets || []).find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!pageTarget) throw new Error('No page target found in the browser');
  const conn = await CDPConnection.connect(pageTarget.webSocketDebuggerUrl, 10000, { signal });
  const page = new Page(conn);
  await page.enableDomains({ signal });
  return page;
}

/** Open a brand new tab and attach to it. */
async function openNewTab(port, { signal } = {}) {
  const version = await httpJSON(port, '/json/version');
  const bconn = await CDPConnection.connect(version.webSocketDebuggerUrl, 10000, { signal });
  let targetId;
  try {
    const created = await bconn.send('Target.createTarget', { url: 'about:blank' }, { signal });
    targetId = created.targetId;
  } finally {
    setTimeout(() => bconn.close(), 1500).unref?.();
  }
  let wsUrl = null;
  for (let i = 0; i < 60 && !wsUrl; i++) {
    if (signal && signal.aborted) throw new Error('Run aborted');
    try {
      const targets = await httpJSON(port, '/json/list');
      const t = (targets || []).find((x) => x.targetId === targetId);
      if (t && t.webSocketDebuggerUrl) wsUrl = t.webSocketDebuggerUrl;
    } catch { /* retry */ }
    if (!wsUrl) await sleep(150, signal);
  }
  if (!wsUrl) throw new Error('Could not attach to the newly opened tab');
  const conn = await CDPConnection.connect(wsUrl, 10000, { signal });
  const page = new Page(conn);
  await page.enableDomains({ signal });
  return page;
}

module.exports = {
  detectBrowser,
  validateBrowserPath,
  seedProfilePreferences,
  launchBrowser,
  killBrowser,
  cleanupAllBrowsers,
  unregisterBrowser,
  attachPage,
  openNewTab,
  httpJSON,
  sleep,
  Page,
  ALLOWED_BROWSER_EXECUTABLES,
};
