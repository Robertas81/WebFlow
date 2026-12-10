'use strict';
/**
 * WebFlow tester — HTTP server.
 * Serves the visual blueprint editor, demo site, blueprint CRUD, static
 * validation, run/recorder APIs with Server-Sent Events (SSE), and persisted
 * run artifacts. Zero npm dependencies.
 */
const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { randomUUID } = require('crypto');
const { executeRun } = require('./lib/runner');
const { detectBrowser, validateBrowserPath, cleanupAllBrowsers, httpJSON } = require('./lib/browser');
const { BLOCK_TYPES } = require('./lib/blocks');
const { normalizeBlueprint, validateBlueprint } = require('./lib/graph');
const { loadEnvFile } = require('./lib/env');
const { listPrinters } = require('./lib/spooler');
const {
  stripVariableValues,
  mergeBlueprintVariables,
  readVariablesFile,
  writeVariablesFile,
  deleteVariablesFile,
} = require('./lib/vars-store');
const {
  listBlockTemplates,
  saveBlockTemplate,
  deleteBlockTemplate,
} = require('./lib/block-templates');
const recorder = require('./lib/recorder');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function blockCatalog() {
  return Object.entries(BLOCK_TYPES).map(([type, def]) => ({
    type,
    label: def.label,
    category: def.category,
    icon: def.icon,
    help: def.help || '',
    outputs: def.outputs || ['out'],
    params: (def.params || []).map((p) => ({
      key: p.key,
      label: p.label,
      type: p.type || 'text',
      default: p.default !== undefined ? p.default : (p.type === 'bool' ? false : ''),
      options: p.options,
      placeholder: p.placeholder || '',
      help: p.help || '',
      secret: !!p.secret,
      required: !!p.required,
      section: p.section || 'main',
    })),
  }));
}

function sendJSON(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': Buffer.byteLength(body),
  });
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

function isLocalHostname(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

/**
 * Guard mutating endpoints against cross-origin CSRF / DNS rebinding from
 * arbitrary websites open in the user's browser.
 */
function checkMutatingOrigin(req, allowedHost) {
  const hostHeader = String(req.headers.host || '');
  const hostOnly = hostHeader.replace(/:\d+$/, '');
  if (hostOnly && !isLocalHostname(hostOnly) && hostOnly !== allowedHost) {
    return 'Forbidden Host header';
  }
  const origin = req.headers.origin;
  if (origin) {
    try {
      const ou = new URL(origin);
      if (!isLocalHostname(ou.hostname) && ou.hostname !== allowedHost) {
        return 'Cross-origin mutation rejected';
      }
    } catch {
      return 'Invalid Origin header';
    }
  }
  return null;
}

function blueprintPath(blueprintsDir, name) {
  const raw = String(name || '');
  if (raw.includes('..') || raw.includes('/') || raw.includes('\\') || raw.includes('\0')) return null;
  let n = raw.replace(/\.json$/i, '');
  n = n.replace(/[^A-Za-z0-9 _.\-]/g, '').trim();
  if (!n || n === '.' || n === '..') return null;
  const file = n + '.json';
  const full = path.resolve(blueprintsDir, file);
  const base = path.resolve(blueprintsDir) + path.sep;
  if (!full.startsWith(base)) return null;
  return { file, full };
}

function safeStaticResolve(baseDir, relUrlPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(relUrlPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  const cleaned = decoded === '/' || decoded === '' ? '/index.html' : decoded;
  const resolvedBase = path.resolve(baseDir);
  const full = path.resolve(resolvedBase, '.' + cleaned);
  if (full !== resolvedBase && !full.startsWith(resolvedBase + path.sep)) return null;
  return full;
}

function createServer(opts = {}) {
  const ROOT = opts.rootDir || __dirname;
  const PUBLIC_DIR = opts.publicDir || path.join(ROOT, 'public');
  const BLUEPRINTS_DIR = opts.blueprintsDir || path.join(ROOT, 'blueprints');
  const BLOCK_TEMPLATES_DIR = opts.blockTemplatesDir || path.join(ROOT, 'block-templates');
  const VARIABLES_DIR = opts.variablesDir || path.join(ROOT, 'variables');
  const SCREENSHOTS_DIR = opts.screenshotsDir || path.join(ROOT, 'screenshots');
  const PROFILES_DIR = opts.profilesDir || path.join(ROOT, '.chrome-profiles');
  const RUNS_DIR = opts.runsDir || path.join(ROOT, 'runs');
  const HOST = opts.host || process.env.HOST || '127.0.0.1';

  for (const d of [BLUEPRINTS_DIR, BLOCK_TEMPLATES_DIR, VARIABLES_DIR, SCREENSHOTS_DIR, PROFILES_DIR, RUNS_DIR]) {
    try { fs.mkdirSync(d, { recursive: true }); } catch { /* ignore */ }
  }

  // Load local .env if present (without overriding existing process.env)
  try { loadEnvFile(path.join(ROOT, '.env'), { override: false }); } catch { /* ignore */ }

  // Clean leftover browser profiles from crashed runs on startup.
  if (opts.cleanProfiles !== false) {
    try {
      for (const name of fs.readdirSync(PROFILES_DIR)) {
        fs.rmSync(path.join(PROFILES_DIR, name), { recursive: true, force: true });
      }
    } catch { /* ignore */ }
  }

  const runs = new Map(); // id -> run state
  const RUN_ORDER = [];
  let keptRecorderBrowser = null; // { browser, url, id } kept open after stopping a recording

  function broadcastRun(run, eventName, payload) {
    if (!run.subscribers || !run.subscribers.size) return;
    const frame = 'event: ' + eventName + '\ndata: ' + JSON.stringify(payload) + '\n\n';
    for (const res of Array.from(run.subscribers)) {
      try {
        res.write(frame);
      } catch {
        run.subscribers.delete(res);
      }
    }
  }

  async function listPersistedRuns() {
    const out = [];
    const seen = new Set();
    for (const id of RUN_ORDER.slice().reverse()) {
      const r = runs.get(id);
      if (!r) continue;
      seen.add(id);
      out.push({
        id: r.id,
        name: r.name,
        status: r.status,
        startedAt: r.startedAt,
        finishedAt: r.finishedAt,
        passed: r.summary ? r.summary.passed : 0,
        failed: r.summary ? r.summary.failed : 0,
        skipped: r.summary ? r.summary.skipped : 0,
      });
    }
    try {
      const entries = await fsp.readdir(RUNS_DIR);
      for (const dir of entries) {
        if (!dir.startsWith('run-')) continue;
        const id = dir.slice(4);
        if (seen.has(id)) continue;
        const reportPath = path.join(RUNS_DIR, dir, 'report.json');
        try {
          const j = JSON.parse(await fsp.readFile(reportPath, 'utf8'));
          out.push({
            id: j.runId || id,
            name: j.name || 'untitled',
            status: j.status || 'unknown',
            startedAt: j.startedAt || 0,
            finishedAt: j.finishedAt || 0,
            passed: j.passed || 0,
            failed: j.failed || 0,
            skipped: j.skipped || 0,
          });
        } catch { /* ignore corrupt report */ }
      }
    } catch { /* ignore */ }
    out.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
    return out.slice(0, 50);
  }

  async function findLiveRunBrowser(preferredRunId = null) {
    const candidates = [];
    if (preferredRunId && runs.has(String(preferredRunId))) {
      candidates.push({ kind: 'run', ref: runs.get(String(preferredRunId)) });
    }
    if (keptRecorderBrowser && keptRecorderBrowser.browser) {
      candidates.push({ kind: 'recorder', ref: keptRecorderBrowser });
    }
    for (const id of RUN_ORDER.slice().reverse()) {
      const r = runs.get(id);
      if (r && r.keptBrowser && !candidates.some((c) => c.ref === r)) {
        candidates.push({ kind: 'run', ref: r });
      }
    }
    for (const item of candidates) {
      const browser = item.kind === 'recorder' ? item.ref.browser : item.ref.keptBrowser;
      if (!browser || !browser.port) continue;
      try {
        const list = await httpJSON(browser.port, '/json/list');
        const pageTarget = (list || []).find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (pageTarget) {
          return {
            kind: item.kind,
            run: item.kind === 'run' ? item.ref : null,
            id: item.ref.id,
            browser,
            url: pageTarget.url || item.ref.url || (item.ref.summary && item.ref.summary.lastUrl) || '',
            release: () => {
              if (item.kind === 'recorder') keptRecorderBrowser = null;
              else if (item.ref) item.ref.keptBrowser = null;
            },
          };
        }
      } catch {
        if (item.kind === 'recorder') keptRecorderBrowser = null;
        else if (item.ref) item.ref.keptBrowser = null;
      }
    }
    return null;
  }

  async function handleApi(req, res, u) {
    const p = u.pathname;
    const isMutating = req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS';
    const isRecorderEventCallback = /^\/api\/record\/[^/]+\/event$/.test(p);

    if (isMutating && !isRecorderEventCallback) {
      const originErr = checkMutatingOrigin(req, HOST);
      if (originErr) return sendError(res, 403, originErr);
    }

    if (p === '/api/health' && req.method === 'GET') {
      const live = await findLiveRunBrowser();
      return sendJSON(res, 200, {
        ok: true,
        node: process.version,
        platform: process.platform,
        browser: detectBrowser(),
        liveBrowser: live ? { runId: live.run ? live.run.id : null, url: live.url } : null,
      });
    }

    if ((p === '/api/blocks' || p === '/api/bricks') && req.method === 'GET') {
      return sendJSON(res, 200, blockCatalog());
    }

    // Saved Block templates (reusable grouped bricks in the palette)
    if (p === '/api/block-templates' && req.method === 'GET') {
      return sendJSON(res, 200, await listBlockTemplates(BLOCK_TEMPLATES_DIR));
    }

    if (p === '/api/block-templates' && req.method === 'POST') {
      let body;
      try { body = JSON.parse(await readBody(req)); } catch { return sendError(res, 400, 'Invalid JSON body'); }
      try {
        const saved = await saveBlockTemplate(BLOCK_TEMPLATES_DIR, body.template || body);
        return sendJSON(res, 200, saved);
      } catch (e) {
        return sendError(res, 400, e.message);
      }
    }

    let tplMatch = p.match(/^\/api\/block-templates\/([^/]+)$/);
    if (tplMatch && req.method === 'DELETE') {
      let decoded;
      try { decoded = decodeURIComponent(tplMatch[1]); } catch { return sendError(res, 400, 'Invalid template ID'); }
      const ok = await deleteBlockTemplate(BLOCK_TEMPLATES_DIR, decoded);
      if (!ok) return sendError(res, 404, 'Block template not found');
      return sendJSON(res, 200, { ok: true });
    }

    if (p === '/api/printers' && req.method === 'GET') {
      return sendJSON(res, 200, await listPrinters());
    }

    if (p === '/api/validate' && req.method === 'POST') {
      let body;
      try { body = JSON.parse(await readBody(req)); } catch { return sendError(res, 400, 'Invalid JSON body'); }
      const bp = body.blueprint || body;
      const result = validateBlueprint(bp, BLOCK_TYPES, process.env);
      return sendJSON(res, 200, {
        valid: result.valid,
        errors: result.errors,
        warnings: result.warnings,
      });
    }

    if (p === '/api/blueprints' && req.method === 'GET') {
      const items = [];
      const files = await fsp.readdir(BLUEPRINTS_DIR);
      for (const f of files) {
        if (!f.endsWith('.json')) continue;
        const full = path.join(BLUEPRINTS_DIR, f);
        let st;
        try { st = await fsp.stat(full); } catch { continue; }
        let nodeCount = null;
        let name = null;
        try {
          const j = JSON.parse(await fsp.readFile(full, 'utf8'));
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
      let decoded;
      try { decoded = decodeURIComponent(m[1]); } catch { return sendError(res, 400, 'Invalid blueprint name'); }
      const target = blueprintPath(BLUEPRINTS_DIR, decoded);
      if (!target) return sendError(res, 400, 'Invalid blueprint name');
      const bpKey = target.file.replace(/\.json$/i, '');
      if (req.method === 'GET') {
        try {
          const raw = JSON.parse(await fsp.readFile(target.full, 'utf8'));
          const extVars = await readVariablesFile(VARIABLES_DIR, bpKey);
          return sendJSON(res, 200, mergeBlueprintVariables(raw, extVars));
        } catch (e) {
          if (e && e.code === 'ENOENT') return sendError(res, 404, 'Blueprint not found');
          return sendError(res, 500, 'Blueprint file is not valid JSON');
        }
      }
      if (req.method === 'POST') {
        let body;
        try { body = JSON.parse(await readBody(req)); } catch { return sendError(res, 400, 'Invalid JSON body'); }
        const bp = body.blueprint || body;
        if (!bp || typeof bp !== 'object' || !Array.isArray(bp.nodes)) return sendError(res, 400, 'Blueprint must contain a nodes array');
        const normalized = normalizeBlueprint(bp);
        // Save variable values ONLY in gitignored variables/<name>.vars.json
        await writeVariablesFile(VARIABLES_DIR, bpKey, normalized.variables);
        // Save blueprint structure with stripped variable values so Git never receives secrets/values
        await fsp.writeFile(target.full, JSON.stringify(stripVariableValues(normalized), null, 2));
        return sendJSON(res, 200, { ok: true, name: bpKey, varsFile: 'variables/' + bpKey + '.vars.json' });
      }
      if (req.method === 'DELETE') {
        try {
          await fsp.unlink(target.full);
          await deleteVariablesFile(VARIABLES_DIR, bpKey);
          return sendJSON(res, 200, { ok: true });
        } catch (e) {
          if (e && e.code === 'ENOENT') return sendError(res, 404, 'Blueprint not found');
          return sendError(res, 500, e.message);
        }
      }
    }

    // Dedicated local variables endpoint (reads/writes gitignored variables/<name>.vars.json)
    m = p.match(/^\/api\/variables\/([^/]+)$/);
    if (m) {
      let decoded;
      try { decoded = decodeURIComponent(m[1]); } catch { return sendError(res, 400, 'Invalid blueprint name'); }
      const target = blueprintPath(BLUEPRINTS_DIR, decoded);
      if (!target) return sendError(res, 400, 'Invalid blueprint name');
      const bpKey = target.file.replace(/\.json$/i, '');
      if (req.method === 'GET') {
        const variables = await readVariablesFile(VARIABLES_DIR, bpKey);
        return sendJSON(res, 200, { blueprint: bpKey, varsFile: 'variables/' + bpKey + '.vars.json', variables });
      }
      if (req.method === 'POST') {
        let body;
        try { body = JSON.parse(await readBody(req)); } catch { return sendError(res, 400, 'Invalid JSON body'); }
        const vars = Array.isArray(body) ? body : body.variables;
        if (!Array.isArray(vars)) return sendError(res, 400, 'Body must contain a variables array');
        await writeVariablesFile(VARIABLES_DIR, bpKey, vars);
        return sendJSON(res, 200, { ok: true, blueprint: bpKey, varsFile: 'variables/' + bpKey + '.vars.json' });
      }
    }

    // ------------------------------------------------------------------ runs
    if (p === '/api/runs' && req.method === 'GET') {
      return sendJSON(res, 200, await listPersistedRuns());
    }

    if (p === '/api/runs' && req.method === 'POST') {
      let body;
      try { body = JSON.parse(await readBody(req)); } catch { return sendError(res, 400, 'Invalid JSON body'); }
      const bp = normalizeBlueprint(body.blueprint || body);
      if (!bp.nodes.length) return sendError(res, 400, 'Blueprint must contain at least one block');

      const startNodeId = body.startNodeId ? String(body.startNodeId) : null;
      const singleNodeId = body.singleNodeId ? String(body.singleNodeId) : null;
      if (startNodeId && !bp.nodes.some((n) => n.id === startNodeId)) {
        return sendError(res, 400, 'Selected start block not found in blueprint');
      }
      if (singleNodeId && !bp.nodes.some((n) => n.id === singleNodeId)) {
        return sendError(res, 400, 'Selected test block not found in blueprint');
      }

      // Validate explicit browserPath upfront to reject arbitrary binary execution
      if (bp.settings && bp.settings.browserPath) {
        try {
          validateBrowserPath(bp.settings.browserPath);
        } catch (e) {
          return sendError(res, 400, e.message);
        }
      }

      // When testing a single block or running from a selected block, attach to any
      // already-open browser from a previous run/test/recording so it runs live on the current page!
      let attachBrowser = null;
      if (singleNodeId || startNodeId || body.reuseBrowser) {
        const live = await findLiveRunBrowser(body.runId || null);
        if (live) {
          attachBrowser = live.browser;
          live.release(); // transfer ownership to the new run
        }
      }

      const runId = randomUUID().slice(0, 8);
      const ac = new AbortController();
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
        abortController: ac,
        subscribers: new Set(),
      };
      runs.set(runId, run);
      RUN_ORDER.push(runId);
      while (RUN_ORDER.length > 50) {
        const old = RUN_ORDER.shift();
        const oldRun = runs.get(old);
        if (oldRun && oldRun.status !== 'running') runs.delete(old);
      }

      executeRun({
        runId,
        blueprint: bp,
        screenshotsDir: SCREENSHOTS_DIR,
        profilesDir: PROFILES_DIR,
        runsDir: RUNS_DIR,
        blueprintsDir: BLUEPRINTS_DIR,
        variablesDir: VARIABLES_DIR,
        signal: ac.signal,
        startNodeId,
        singleNodeId,
        attachBrowser,
        onEvent: (ev) => {
          run.events.push(ev);
          if (run.events.length > 1000) run.events.splice(0, run.events.length - 1000);
          if (ev.type === 'node_start' && ev.nodeId) run.nodeStatus[ev.nodeId] = 'running';
          if (ev.type === 'node_pass' && ev.nodeId) run.nodeStatus[ev.nodeId] = 'passed';
          if (ev.type === 'node_fail' && ev.nodeId) run.nodeStatus[ev.nodeId] = 'failed';
          if (ev.type === 'node_skip' && ev.nodeId) run.nodeStatus[ev.nodeId] = 'skipped';
          broadcastRun(run, 'event', { event: ev, nodeStatus: run.nodeStatus });
        },
        isStopped: () => run.stop,
      })
        .then((summary) => {
          run.status = summary.status;
          run.keptBrowser = summary.keptBrowser || null;
          run.summary = Object.assign({}, summary, { keptBrowser: undefined });
          run.nodeStatus = summary.nodeStatus;
          run.finishedAt = summary.finishedAt || Date.now();
          broadcastRun(run, 'done', {
            id: run.id,
            status: run.status,
            startedAt: run.startedAt,
            finishedAt: run.finishedAt,
            nodeStatus: run.nodeStatus,
            summary: run.summary,
          });
          for (const sub of Array.from(run.subscribers)) {
            try { sub.end(); } catch { /* ignore */ }
          }
          run.subscribers.clear();
        })
        .catch((e) => {
          run.status = 'failed';
          const ev = { t: Date.now(), type: 'run_error', msg: 'Runner crashed: ' + e.message };
          run.events.push(ev);
          run.finishedAt = Date.now();
          broadcastRun(run, 'event', { event: ev, nodeStatus: run.nodeStatus });
          broadcastRun(run, 'done', { id: run.id, status: run.status, startedAt: run.startedAt, finishedAt: run.finishedAt, nodeStatus: run.nodeStatus, summary: run.summary });
          for (const sub of Array.from(run.subscribers)) {
            try { sub.end(); } catch { /* ignore */ }
          }
          run.subscribers.clear();
        });

      return sendJSON(res, 200, { runId });
    }

    m = p.match(/^\/api\/runs\/([^/]+)\/stream$/);
    if (m && req.method === 'GET') {
      const run = runs.get(m[1]);
      if (!run) return sendError(res, 404, 'Run not found');
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write('event: snapshot\ndata: ' + JSON.stringify({
        id: run.id,
        status: run.status,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
        events: run.events,
        nodeStatus: run.nodeStatus,
        summary: run.summary,
      }) + '\n\n');
      if (run.status !== 'running') {
        res.write('event: done\ndata: ' + JSON.stringify({
          id: run.id,
          status: run.status,
          startedAt: run.startedAt,
          finishedAt: run.finishedAt,
          nodeStatus: run.nodeStatus,
          summary: run.summary,
        }) + '\n\n');
        res.end();
        return;
      }
      run.subscribers.add(res);
      const hb = setInterval(() => {
        try { res.write(': keepalive\n\n'); } catch { clearInterval(hb); run.subscribers.delete(res); }
      }, 15000);
      hb.unref?.();
      req.on('close', () => {
        clearInterval(hb);
        run.subscribers.delete(res);
      });
      return;
    }

    m = p.match(/^\/api\/runs\/([^/]+)$/);
    if (m && req.method === 'GET') {
      const run = runs.get(m[1]);
      if (run) {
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
      // Fall back to persisted report.json on disk
      const cleanId = m[1].replace(/[^A-Za-z0-9_-]/g, '');
      const reportPath = path.join(RUNS_DIR, 'run-' + cleanId, 'report.json');
      try {
        const j = JSON.parse(await fsp.readFile(reportPath, 'utf8'));
        return sendJSON(res, 200, {
          id: j.runId || cleanId,
          name: j.name,
          status: j.status,
          startedAt: j.startedAt,
          finishedAt: j.finishedAt,
          events: j.events || [],
          nodeStatus: j.nodeStatus || {},
          summary: j,
        });
      } catch {
        return sendError(res, 404, 'Run not found');
      }
    }

    m = p.match(/^\/api\/runs\/([^/]+)\/stop$/);
    if (m && req.method === 'POST') {
      const run = runs.get(m[1]);
      if (!run) return sendError(res, 404, 'Run not found');
      run.stop = true;
      try { run.abortController.abort(); } catch { /* ignore */ }
      return sendJSON(res, 200, { ok: true });
    }

    // -------------------------------------------------------------- recorder
    if (p === '/api/record' && req.method === 'POST') {
      let body;
      try { body = JSON.parse(await readBody(req)); } catch { return sendError(res, 400, 'Invalid JSON body'); }
      const url = String(body.url || '').trim();
      if (!url) return sendError(res, 400, 'Recording needs a start URL');
      const bpPath = String(body.browserPath || '');
      if (bpPath) {
        try { validateBrowserPath(bpPath); } catch (e) { return sendError(res, 400, e.message); }
      }
      const recId = randomUUID().slice(0, 8);
      const addr = server.address();
      const listenPort = (addr && typeof addr === 'object' ? addr.port : null) || Number(process.env.PORT) || 8787;
      try {
        const session = await recorder.startRecording({
          url,
          browserPath: bpPath,
          headless: !!body.headless,
          profileDir: path.join(PROFILES_DIR, 'rec-' + recId),
          baseUrl: 'http://' + HOST + ':' + listenPort,
        });
        return sendJSON(res, 200, { recorderId: session.id, url: session.url, resumed: false });
      } catch (e) {
        return sendError(res, 500, e.message);
      }
    }

    // Resume recording from a finished run's live browser, OR replay blueprint then attach recorder.
    if (p === '/api/record/resume' && req.method === 'POST') {
      let body;
      try { body = JSON.parse(await readBody(req)); } catch { return sendError(res, 400, 'Invalid JSON body'); }
      const addr = server.address();
      const listenPort = (addr && typeof addr === 'object' ? addr.port : null) || Number(process.env.PORT) || 8787;
      const baseUrl = 'http://' + HOST + ':' + listenPort;

      // Fast path: attach directly to the already-open browser from a finished run or recording
      const live = await findLiveRunBrowser(body.runId || null);
      if (live) {
        try {
          const browserRef = live.browser;
          live.release(); // hand off ownership to recorder session
          const session = await recorder.attachRecording({ browser: browserRef, baseUrl });
          return sendJSON(res, 200, { recorderId: session.id, url: session.url, resumed: true, attachedLive: true });
        } catch (e) {
          return sendError(res, 500, e.message);
        }
      }

      // Replay path: run the existing blueprint in a visible window with keepOpen=true, then attach recorder
      const bpRaw = body.blueprint;
      if (!bpRaw || !Array.isArray(bpRaw.nodes) || !bpRaw.nodes.length) {
        return sendError(res, 400, 'Resume recording requires an open run browser or a blueprint with at least one block');
      }
      const bp = normalizeBlueprint(bpRaw);
      if (bp.settings && bp.settings.browserPath) {
        try { validateBrowserPath(bp.settings.browserPath); } catch (e) { return sendError(res, 400, e.message); }
      }
      bp.settings.headless = !!body.headless;
      bp.settings.keepOpen = true;

      try {
        const replayRunId = 'res-' + randomUUID().slice(0, 6);
        const summary = await executeRun({
          runId: replayRunId,
          blueprint: bp,
          screenshotsDir: SCREENSHOTS_DIR,
          profilesDir: PROFILES_DIR,
          runsDir: RUNS_DIR,
          blueprintsDir: BLUEPRINTS_DIR,
          variablesDir: VARIABLES_DIR,
        });
        if (!summary.keptBrowser) {
          return sendError(res, 500, 'Browser did not stay open after replaying the flow');
        }
        const session = await recorder.attachRecording({ browser: summary.keptBrowser, baseUrl });
        return sendJSON(res, 200, {
          recorderId: session.id,
          url: session.url,
          resumed: true,
          attachedLive: false,
          replayStatus: summary.status,
        });
      } catch (e) {
        return sendError(res, 500, e.message);
      }
    }

    m = p.match(/^\/api\/record\/([^/]+)\/pause$/);
    if (m && req.method === 'POST') {
      const session = recorder.pauseRecording(m[1]);
      if (!session) return sendError(res, 404, 'Active recording session not found');
      return sendJSON(res, 200, { recorderId: session.id, status: session.status });
    }

    m = p.match(/^\/api\/record\/([^/]+)\/resume$/);
    if (m && req.method === 'POST') {
      const session = recorder.resumeRecording(m[1]);
      if (!session) return sendError(res, 404, 'Paused recording session not found');
      return sendJSON(res, 200, { recorderId: session.id, status: session.status });
    }

    // Event reporter called from inside the recorded page (fetch/sendBeacon).
    m = p.match(/^\/api\/record\/([^/]+)\/event$/);
    if (m && req.method === 'POST') {
      let data;
      try { data = JSON.parse(await readBody(req, 256 * 1024)); } catch { data = null; }
      const accepted = data ? recorder.receiveEvent(m[1], data) : false;
      res.writeHead(accepted ? 204 : 200, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
      res.end(accepted ? '' : 'ignored');
      return;
    }

    m = p.match(/^\/api\/record\/([^/]+)\/stream$/);
    if (m && req.method === 'GET') {
      const session = recorder.getSession(m[1]);
      if (!session) return sendError(res, 404, 'Recording session not found');
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
      });
      const sendPayload = (pl) => {
        res.write('event: update\ndata: ' + JSON.stringify(pl) + '\n\n');
        if (pl.status !== 'recording' && pl.status !== 'paused') res.end();
      };
      sendPayload({ recorderId: session.id, status: session.status, url: session.url, resumed: !!session.resumed, events: session.events });
      if (session.status !== 'recording' && session.status !== 'paused') return;
      const unsub = recorder.subscribeSession(m[1], sendPayload);
      const hb = setInterval(() => {
        try { res.write(': keepalive\n\n'); } catch { clearInterval(hb); if (unsub) unsub(); }
      }, 15000);
      hb.unref?.();
      req.on('close', () => {
        clearInterval(hb);
        if (unsub) unsub();
      });
      return;
    }

    m = p.match(/^\/api\/record\/([^/]+)\/stop$/);
    if (m && req.method === 'POST') {
      let body = {};
      try {
        const raw = await readBody(req);
        if (raw && raw.trim()) body = JSON.parse(raw);
      } catch { body = {}; }
      const keepOpen = body.keepOpen !== undefined ? Boolean(body.keepOpen) : true;
      const session = await recorder.stopRecording(m[1], { keepOpen });
      if (!session) return sendError(res, 404, 'Recording session not found');
      if (keepOpen && session.keptBrowser) {
        keptRecorderBrowser = { id: session.id, browser: session.keptBrowser, url: session.url };
      }
      const flow = recorder.eventsToFlow(session.events, session.url, { includeOpen: !session.resumed });
      return sendJSON(res, 200, {
        recorderId: session.id,
        status: session.status,
        resumed: !!session.resumed,
        browserOpen: Boolean(keepOpen && session.keptBrowser),
        url: session.url,
        events: session.events,
        flow,
      });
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
    let rel = u.pathname;
    let base = PUBLIC_DIR;
    if (rel.startsWith('/screenshots/')) {
      base = SCREENSHOTS_DIR;
      rel = rel.slice('/screenshots'.length);
    } else if (rel.startsWith('/runs/')) {
      base = RUNS_DIR;
      rel = rel.slice('/runs'.length);
    }
    const full = safeStaticResolve(base, rel);
    if (!full) {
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
        'X-Content-Type-Options': 'nosniff',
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

  server.shutdown = async () => {
    for (const run of runs.values()) {
      if (run.status === 'running') {
        run.stop = true;
        try { run.abortController.abort(); } catch { /* ignore */ }
      }
      for (const sub of Array.from(run.subscribers || [])) {
        try { sub.end(); } catch { /* ignore */ }
      }
    }
    await recorder.stopAllRecordings();
    cleanupAllBrowsers();
    await new Promise((resolve) => server.close(() => resolve()));
  };

  return server;
}

if (require.main === module) {
  const PORT = Number(process.env.PORT) || 8787;
  const HOST = process.env.HOST || '127.0.0.1';
  const server = createServer({ host: HOST });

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

  let shuttingDown = false;
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log('\nShutting down cleanly (closing active browsers)…');
      try { await server.shutdown(); } catch { /* ignore */ }
      process.exit(0);
    });
  }
}

module.exports = { createServer, blueprintPath, safeStaticResolve, checkMutatingOrigin, blockCatalog };
