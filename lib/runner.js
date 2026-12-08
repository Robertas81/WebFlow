'use strict';
/**
 * Blueprint runner: walks the block graph (nodes + connections), resolves
 * ${variables}, executes each block with a timeout and emits events.
 */
const fs = require('fs');
const path = require('path');
const { launchBrowser, killBrowser, attachPage } = require('./browser');
const { BLOCK_TYPES } = require('./blocks');

function resolveTemplate(value, vars) {
  if (typeof value !== 'string') return value;
  return value.replace(/\$\{([A-Za-z0-9_.\-]+)\}/g, (match, name) => {
    if (name in vars) return String(vars[name]);
    throw new Error('Unknown variable ' + match + ' — define it in the Variables tab');
  });
}

function maskSecrets(text, secrets, vars) {
  let out = String(text);
  for (const s of secrets) {
    const v = vars[s];
    if (v) out = out.split(String(v)).join('••••••');
  }
  if (out.length > 160) out = out.slice(0, 160) + '…';
  return out;
}

function buildGraph(bp) {
  const nodes = bp.nodes || [];
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const incoming = new Map(nodes.map((n) => [n.id, 0]));
  const outgoing = new Map(nodes.map((n) => [n.id, []]));
  for (const e of bp.edges || []) {
    if (!byId.has(e.from) || !byId.has(e.to)) continue;
    outgoing.get(e.from).push(e.to);
    incoming.set(e.to, (incoming.get(e.to) || 0) + 1);
  }
  let starts = nodes.filter((n) => (incoming.get(n.id) || 0) === 0);
  if (!starts.length && nodes.length) starts = [nodes[0]];
  return { byId, outgoing, starts };
}

function withTimeout(promise, ms, message) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); }
    );
  });
}

/**
 * Execute a full blueprint. Returns summary {status, passed, failed, nodeStatus}.
 */
async function executeRun({ runId, blueprint, screenshotsDir, profilesDir, onEvent, isStopped }) {
  const settings = blueprint.settings || {};
  const vars = {};
  const secrets = new Set();
  for (const v of blueprint.variables || []) {
    if (!v || !v.name) continue;
    vars[v.name] = v.value === undefined || v.value === null ? '' : String(v.value);
    if (v.secret) secrets.add(v.name);
  }
  const stepTimeout = Math.max(1000, Number(settings.stepTimeoutMs) || 20000);
  const continueOnError = !!settings.continueOnError;
  const emit = (type, msg, extra) => onEvent(Object.assign({ t: Date.now(), type, msg: String(msg) }, extra || {}));

  let browser = null;
  let page = null;
  let status = 'passed';
  let passed = 0;
  let failed = 0;
  const nodeStatus = {};
  const profileDir = path.join(profilesDir, 'profile-' + runId);

  try {
    emit('run_start', 'Run "' + (blueprint.name || 'untitled') + '" — ' + (blueprint.nodes || []).length + ' block(s)');
    browser = await launchBrowser({
      browserPath: settings.browserPath,
      headless: !!settings.headless,
      profileDir,
      startUrl: 'about:blank',
    });
    emit('log', 'Browser launched: ' + path.basename(browser.exe) + ' (pid ' + browser.pid + ', debug port ' + browser.port + ')');
    page = await attachPage(browser.port);

    const ctx = {
      get page() { return page; },
      browserPort: browser.port,
      vars,
      secrets,
      settings,
      stepTimeout,
      screenshotsDir,
      runId,
      log: (m) => emit('log', m),
      setVariable: (name, value) => {
        vars[name] = value === undefined || value === null ? '' : String(value);
        emit('log', 'Variable ' + name + ' = ' + (secrets.has(name) ? '••••••' : maskSecrets(vars[name], secrets, vars)));
      },
      setPage: (p) => { page = p; },
    };

    const { outgoing, starts } = buildGraph(blueprint);
    let current = starts[0];
    if (!current) throw new Error('Blueprint has no blocks');
    const visited = new Set();

    while (current) {
      if (isStopped && isStopped()) {
        status = 'stopped';
        emit('run_stopped', 'Run stopped by user');
        break;
      }
      if (visited.has(current.id)) {
        emit('log', 'Cycle detected in connections — stopping here');
        break;
      }
      visited.add(current.id);

      const def = BLOCK_TYPES[current.type];
      const title = current.title || (def && def.label) || current.type;

      if (!def) {
        nodeStatus[current.id] = 'failed';
        failed++;
        emit('node_fail', 'Unknown block type: ' + current.type, { nodeId: current.id });
      } else {
        nodeStatus[current.id] = 'running';
        emit('node_start', '▶ ' + title, { nodeId: current.id });
        try {
          const params = {};
          for (const [k, v] of Object.entries(current.params || {})) {
            params[k] = resolveTemplate(v, vars);
          }
          // Per-block timeout override: a positive timeoutMs on the block governs
          // this step instead of the global step timeout. A small margin is added
          // so the block's own (more precise) error message surfaces first.
          let budget = stepTimeout;
          const ownTimeout = Number(params.timeoutMs);
          if (Number.isFinite(ownTimeout) && ownTimeout > 0) budget = ownTimeout + 2000;
          await withTimeout(def.run(ctx, params, { node: current, def }), budget, '"' + title + '" timed out after ' + budget + ' ms');
          // Per-block fixed delay (default 0 = none): pause after the block
          // succeeded so flows can be deliberately slowed down.
          const delayMs = Number(params.delayMs);
          if (Number.isFinite(delayMs) && delayMs > 0) {
            emit('log', 'Fixed delay ' + delayMs + ' ms');
            await new Promise((r) => setTimeout(r, delayMs));
          }
          nodeStatus[current.id] = 'passed';
          passed++;
          emit('node_pass', '✓ ' + title, { nodeId: current.id });
        } catch (e) {
          nodeStatus[current.id] = 'failed';
          failed++;
          emit('node_fail', '✗ ' + title + ' — ' + e.message, { nodeId: current.id });
          if (!continueOnError) {
            status = 'failed';
            break;
          }
        }
      }

      const nexts = outgoing.get(current.id) || [];
      if (nexts.length > 1) emit('log', '"' + title + '" has ' + nexts.length + ' outgoing connections; following the first one');
      current = nexts.length ? (blueprint.nodes || []).find((n) => n.id === nexts[0]) || null : null;
    }

    if (status === 'passed' && failed > 0) status = 'failed';
  } catch (e) {
    status = 'failed';
    emit('run_error', e.message);
  } finally {
    if (page) { try { await page.close(); } catch { /* ignore */ } }
    if (browser) {
      if (settings.keepOpen) {
        emit('log', 'Browser kept open for inspection (pid ' + browser.pid + ', debug port ' + browser.port + ')');
      } else {
        killBrowser(browser.pid);
        emit('log', 'Browser closed');
        setTimeout(() => {
          try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch { /* locked — temp dir, ignore */ }
        }, 8000).unref?.();
      }
    }
  }

  emit('run_end', 'Run ' + status + ': ' + passed + ' passed, ' + failed + ' failed');
  return { status, passed, failed, skipped: 0, nodeStatus };
}

module.exports = { executeRun, buildGraph, resolveTemplate };