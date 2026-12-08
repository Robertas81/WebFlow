'use strict';
/**
 * WebFlow tester — HTTP server.
 * Serves the visual blueprint editor, the demo site, blueprint CRUD and
 * the run API. Zero npm dependencies.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { executeRun } = require('./lib/runner');
const { detectBrowser } = require('./lib/browser');
const { BLOCK_TYPES } = require('./lib/blocks');
const recorder = require('./lib/recorder');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const BLUEPRINTS_DIR = path.join(ROOT, 'blueprints');
const SCREENSHOTS_DIR = path.join(ROOT, 'screenshots');
const PROFILES_DIR = path.join(ROOT, '.chrome-profiles');
const PORT = Number(process.env.PORT) || 8787;
const HOST = process.env.HOST || '127.0.0.1';

for (const d of [BLUEPRINTS_DIR, SCREENSHOTS_DIR, PROFILES_DIR]) {
  try { fs.mkdirSync(d, { recursive: true }); } catch { /* ignore */ }
}
// Clean leftover browser profiles from crashed runs.
try {
  for (const name of fs.readdirSync(PROFILES_DIR)) {
    fs.rmSync(path.join(PROFILES_DIR, name), { recursive: true, force: true });
  }
} catch { /* ignore */ }

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

const runs = new Map(); // id -> run
const RUN_ORDER = [];

function sendJSON(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function sendError(res, code, msg) {
  sendJSON(res, code, { error: msg });
}

function readBody(req, limit = 5 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('Request body too large'));
        req.destroy();
      } else {
        chunks.push(c);
      }
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function blueprintPath(name) {
  let n = String(name || '').replace(/\.json$/i, '');
  n = n.replace(/[^A-Za-z0-9 _.\-]/g, '').trim();
  if (!n) return null;
  const file = n + '.json';
  const full = path.join(BLUEPRINTS_DIR, file);
  if (!path.resolve(full).startsWith(path.resolve(BLUEPRINTS_DIR) + path.sep)) return null;
  return { file, full };
}

function blockCatalog() {
  return Object.entries(BLOCK_TYPES).map(([type, def]) => ({
    type,
    label: def.label,
    category: def.category,
    icon: def.icon,
    help: def.help || '',
    params: (def.params || []).map((p) => ({
      key: p.key,
      label: p.label,
      type: p.type || 'text',
      default: p.default !== undefined ? p.default : (p.type === 'bool' ? false : ''),
      options: p.options,
      placeholder: p.placeholder || '',
      help: p.help || '',
      secret: !!p.secret,
    })),
  }));
}

async function handleApi(req, res, u) {
  const p = u.pathname;

  if (p === '/api/health') {
    return sendJSON(res, 200, { ok: true, node: process.version, platform: process.platform, browser: detectBrowser() });
  }

  if (p === '/api/blocks') {
    return sendJSON(res, 200, blockCatalog());
  }

  if (p === '/api/blueprints' && req.method === 'GET') {
    const items = [];
    for (const f of fs.readdirSync(BLUEPRINTS_DIR)) {
      if (!f.endsWith('.json')) continue;
      const st = fs.statSync(path.join(BLUEPRINTS_DIR, f));
      let nodeCount = null;
      let name = null;
      try {
        const j = JSON.parse(fs.readFileSync(path.join(BLUEPRINTS_DIR, f), 'utf8'));
        nodeCount = Array.isArray(j.nodes) ? j.nodes.length : null;
        name = typeof j.name === 'string' ? j.name : null;
      } catch { /* ignore */ }
      items.push({ name: f.replace(/\.json$/i, ''), displayName: name, size: st.size, mtime: st.mtimeMs, nodeCount });
    }
    items.sort((a, b) => b.mtime - a.mtime);
    return sendJSON(res, 200, items);
  }

  let m = p.match(/^\/api\/blueprints\/([^/]+)$/);
  if (m) {
    const decoded = decodeURIComponent(m[1]);
    const target = blueprintPath(decoded);
    if (!target) return sendError(res, 400, 'Invalid blueprint name');
    if (req.method === 'GET') {
      if (!fs.existsSync(target.full)) return sendError(res, 404, 'Blueprint not found');
      try {
        return sendJSON(res, 200, JSON.parse(fs.readFileSync(target.full, 'utf8')));
      } catch {
        return sendError(res, 500, 'Blueprint file is not valid JSON');
      }
    }
    if (req.method === 'POST') {
      let body;
      try { body = JSON.parse(await readBody(req)); } catch { return sendError(res, 400, 'Invalid JSON body'); }
      const bp = body.blueprint || body;
      if (!bp || typeof bp !== 'object' || !Array.isArray(bp.nodes)) return sendError(res, 400, 'Blueprint must contain a nodes array');
      fs.writeFileSync(target.full, JSON.stringify(bp, null, 2));
      return sendJSON(res, 200, { ok: true, name: target.file.replace(/\.json$/i, '') });
    }
    if (req.method === 'DELETE') {
      if (!fs.existsSync(target.full)) return sendError(res, 404, 'Blueprint not found');
      fs.unlinkSync(target.full);
      return sendJSON(res, 200, { ok: true });
    }
  }

  if (p === '/api/runs' && req.method === 'POST') {
    let body;
    try { body = JSON.parse(await readBody(req)); } catch { return sendError(res, 400, 'Invalid JSON body'); }
    const bp = body.blueprint || body;
    if (!bp || !Array.isArray(bp.nodes) || !bp.nodes.length) return sendError(res, 400, 'Blueprint must contain at least one block');
    const runId = randomUUID().slice(0, 8);
    const run = {
      id: runId,
      status: 'running',
      name: bp.name || 'untitled',
      startedAt: Date.now(),
      finishedAt: null,
      events: [],
      nodeStatus: {},
      summary: null,
      stop: false,
    };
    runs.set(runId, run);
    RUN_ORDER.push(runId);
    while (RUN_ORDER.length > 25) {
      const old = RUN_ORDER.shift();
      runs.delete(old);
    }
    executeRun({
      runId,
      blueprint: bp,
      screenshotsDir: SCREENSHOTS_DIR,
      profilesDir: PROFILES_DIR,
      onEvent: (ev) => {
        run.events.push(ev);
        if (run.events.length > 1000) run.events.splice(0, run.events.length - 1000);
        if (ev.type === 'node_start' && ev.nodeId) run.nodeStatus[ev.nodeId] = 'running';
        if (ev.type === 'node_pass' && ev.nodeId) run.nodeStatus[ev.nodeId] = 'passed';
        if (ev.type === 'node_fail' && ev.nodeId) run.nodeStatus[ev.nodeId] = 'failed';
      },
      isStopped: () => run.stop,
    })
      .then((summary) => {
        run.status = summary.status;
        run.summary = summary;
        run.nodeStatus = summary.nodeStatus;
        run.finishedAt = Date.now();
      })
      .catch((e) => {
        run.status = 'failed';
        run.events.push({ t: Date.now(), type: 'run_error', msg: 'Runner crashed: ' + e.message });
        run.finishedAt = Date.now();
      });
    return sendJSON(res, 200, { runId });
  }

  m = p.match(/^\/api\/runs\/([^/]+)$/);
  if (m && req.method === 'GET') {
    const run = runs.get(m[1]);
    if (!run) return sendError(res, 404, 'Run not found');
    return sendJSON(res, 200, {
      id: run.id,
      name: run.name,
      status: run.status,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      events: run.events,
      nodeStatus: run.nodeStatus,
      summary: run.summary,
    });
  }

  m = p.match(/^\/api\/runs\/([^/]+)\/stop$/);
  if (m && req.method === 'POST') {
    const run = runs.get(m[1]);
    if (!run) return sendError(res, 404, 'Run not found');
    run.stop = true;
    return sendJSON(res, 200, { ok: true });
  }

  // ---------------------------------------------------------------- recorder
  if (p === '/api/record' && req.method === 'POST') {
    let body;
    try { body = JSON.parse(await readBody(req)); } catch { return sendError(res, 400, 'Invalid JSON body'); }
    const url = String(body.url || '').trim();
    if (!url) return sendError(res, 400, 'Recording needs a start URL');
    const recId = randomUUID().slice(0, 8);
    try {
      const session = await recorder.startRecording({
        url,
        browserPath: String(body.browserPath || ''),
        headless: !!body.headless,
        profileDir: path.join(PROFILES_DIR, 'rec-' + recId),
        baseUrl: 'http://' + HOST + ':' + PORT,
      });
      return sendJSON(res, 200, { recorderId: session.id, url: session.url });
    } catch (e) {
      return sendError(res, 500, e.message);
    }
  }

  // Event reporter called from inside the recorded page (fetch/sendBeacon).
  m = p.match(/^\/api\/record\/([^/]+)\/event$/);
  if (m && req.method === 'POST') {
    let data;
    try { data = JSON.parse(await readBody(req)); } catch { data = null; }
    const accepted = data ? recorder.receiveEvent(m[1], data) : false;
    res.writeHead(accepted ? 204 : 200, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    res.end(accepted ? '' : 'ignored');
    return;
  }

  m = p.match(/^\/api\/record\/([^/]+)\/stop$/);
  if (m && req.method === 'POST') {
    const session = await recorder.stopRecording(m[1]);
    if (!session) return sendError(res, 404, 'Recording session not found');
    const flow = recorder.eventsToFlow(session.events, session.url);
    return sendJSON(res, 200, { recorderId: session.id, status: session.status, events: session.events, flow });
  }

  m = p.match(/^\/api\/record\/([^/]+)$/);
  if (m && req.method === 'GET') {
    const session = recorder.getSession(m[1]);
    if (!session) return sendError(res, 404, 'Recording session not found');
    return sendJSON(res, 200, {
      recorderId: session.id,
      status: session.status,
      url: session.url,
      events: session.events,
    });
  }

  return sendError(res, 404, 'Not found');
}

function serveStatic(req, res, u) {
  let p = decodeURIComponent(u.pathname);
  let base = PUBLIC_DIR;
  if (p.startsWith('/screenshots/')) {
    base = SCREENSHOTS_DIR;
    p = p.slice('/screenshots'.length);
  }
  if (p === '/' || p === '') p = '/index.html';
  const full = path.resolve(base, '.' + p);
  if (!full.startsWith(path.resolve(base))) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    return res.end('Forbidden');
  }
  fs.stat(full, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Not found');
    }
    const ext = path.extname(full).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store',
      'Content-Length': st.size,
    });
    fs.createReadStream(full).pipe(res);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
    if (u.pathname.startsWith('/api/')) return await handleApi(req, res, u);
    return serveStatic(req, res, u);
  } catch (e) {
    try { sendError(res, 500, e.message); } catch { /* ignore */ }
  }
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error('Port ' + PORT + ' is already in use. Start on another port with:  $env:PORT=8790; node server.js');
    process.exit(1);
  }
  throw e;
});

server.listen(PORT, HOST, () => {
  console.log('WebFlow tester running at http://' + HOST + ':' + PORT);
  const b = detectBrowser();
  if (b) console.log('Browser: ' + b.name + ' (' + b.exe + ')');
  else console.log('WARNING: no Chrome/Edge found — set a browser path in Settings.');
  console.log('Demo site:     http://' + HOST + ':' + PORT + '/demo/login.html');
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    console.log('\nShutting down…');
    process.exit(0);
  });
}