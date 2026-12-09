'use strict';
/**
 * Blueprint runner: executes port-aware block graphs (standard flow, per-block
 * bypass pointers, conditional true/false branches, error edges, sub-flows,
 * teardown blueprints), resolves ${variables} & ${env.VAR}, supports per-step
 * retries, instant AbortSignal cancellation, and automatic failure diagnostics
 * (screenshot + browser console errors + failed HTTP/network requests).
 */
const fs = require('fs');
const path = require('path');
const { launchBrowser, killBrowser, unregisterBrowser, attachPage, sleep } = require('./browser');
const { BLOCK_TYPES } = require('./blocks');
const { normalizeBlueprint, buildGraph, pickNextNodeId } = require('./graph');
const { readVariablesFileSync, mergeBlueprintVariables } = require('./vars-store');

function resolveTemplate(value, vars, env = process.env, secretValues = null) {
  if (typeof value !== 'string') return value;
  return value.replace(/\$\{([A-Za-z0-9_.\-]+)\}/g, (match, name) => {
    if (name.startsWith('env.')) {
      const envKey = name.slice(4);
      if (envKey in env) {
        const val = String(env[envKey]);
        if (secretValues && val) secretValues.add(val);
        return val;
      }
      throw new Error('Environment variable ' + match + ' is not set');
    }
    if (name in vars) return String(vars[name]);
    throw new Error('Unknown variable ' + match + ' — define it in the Variables tab');
  });
}

function maskSecrets(text, secrets, vars, extraSecretValues = null, maxLen = 240) {
  let out = String(text);
  for (const s of secrets || []) {
    const v = vars && vars[s];
    if (v) out = out.split(String(v)).join('••••••');
  }
  if (extraSecretValues) {
    for (const v of extraSecretValues) {
      if (v && v.length >= 3) out = out.split(String(v)).join('••••••');
    }
  }
  if (maxLen && out.length > maxLen) out = out.slice(0, maxLen) + '…';
  return out;
}

function withTimeout(promise, ms, message, signal) {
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
      reject(new Error(message));
    }, ms);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    promise.then(
      (v) => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        reject(e);
      }
    );
  });
}

function safeBlueprintFile(blueprintsDir, name) {
  if (!blueprintsDir) return null;
  const raw = String(name || '');
  if (raw.includes('..') || raw.includes('/') || raw.includes('\\') || raw.includes('\0')) return null;
  let n = raw.replace(/\.json$/i, '').replace(/[^A-Za-z0-9 _.\-]/g, '').trim();
  if (!n || n === '.' || n === '..') return null;
  const full = path.resolve(blueprintsDir, n + '.json');
  const base = path.resolve(blueprintsDir) + path.sep;
  if (!full.startsWith(base)) return null;
  return full;
}

/**
 * Execute a full blueprint. Returns structured run summary & step details.
 */
async function executeRun({
  runId,
  blueprint,
  screenshotsDir,
  profilesDir,
  runsDir = null,
  blueprintsDir = null,
  variablesDir = null,
  onEvent = () => {},
  signal = null,
  isStopped = null,
  varOverrides = null,
  env = process.env,
  startNodeId = null,
  singleNodeId = null,
  attachBrowser = null,
} = {}) {
  const bp = normalizeBlueprint(blueprint);
  const settings = Object.assign({}, bp.settings || {});
  if (singleNodeId) settings.keepOpen = true;
  if (attachBrowser && startNodeId) settings.keepOpen = true;
  const vars = {};
  const secrets = new Set();
  const extraSecretValues = new Set();

  for (const v of bp.variables || []) {
    if (!v || !v.name) continue;
    vars[v.name] = v.value === undefined || v.value === null ? '' : String(v.value);
    if (v.secret) secrets.add(v.name);
  }
  if (varOverrides && typeof varOverrides === 'object') {
    for (const [k, v] of Object.entries(varOverrides)) {
      vars[k] = v === undefined || v === null ? '' : String(v);
    }
  }

  const stepTimeout = Math.max(1000, Number(settings.stepTimeoutMs) || 20000);
  const continueOnError = !!settings.continueOnError;
  const startedAt = Date.now();
  const runArtifactDir = runsDir ? path.join(runsDir, 'run-' + runId) : null;
  if (runArtifactDir) {
    try { fs.mkdirSync(runArtifactDir, { recursive: true }); } catch { /* ignore */ }
  }

  const events = [];
  const emit = (type, msg, extra) => {
    const safeMsg = maskSecrets(msg, secrets, vars, extraSecretValues, 500);
    const ev = Object.assign({ t: Date.now(), type, msg: safeMsg }, extra || {});
    events.push(ev);
    onEvent(ev);
  };

  const checkAborted = () => Boolean((signal && signal.aborted) || (isStopped && isStopped()));

  let browser = null;
  let page = null;
  let lastUrl = '';
  let keptBrowser = null;
  let status = 'passed';
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  const nodeStatus = {};
  const stepResults = [];
  const profileDir = path.join(profilesDir, 'profile-' + runId);

  async function captureFailureDiagnostics(nodeId, sinceTs) {
    const diag = page ? page.getDiagnosticsSince(sinceTs) : { consoleErrors: [], networkErrors: [] };
    let screenshotUrl = null;
    if (page && runArtifactDir) {
      const fileName = 'fail-' + String(nodeId).replace(/[^A-Za-z0-9_-]/g, '_') + '-' + Date.now() + '.png';
      const filePath = path.join(runArtifactDir, fileName);
      try {
        await page.screenshot(filePath);
        screenshotUrl = '/runs/run-' + encodeURIComponent(runId) + '/' + encodeURIComponent(fileName);
      } catch { /* page might already be dead */ }
    }
    return {
      screenshot: screenshotUrl,
      consoleErrors: diag.consoleErrors.slice(-10),
      networkErrors: diag.networkErrors.slice(-10),
    };
  }

  async function walkBlueprint(targetBp, { depth = 0, labelPrefix = '', trackNodeStatus = true, startId = null, onlyNodeId = null } = {}) {
    if (depth > 5) throw new Error('Sub-flow recursion limit exceeded (max depth 5)');
    const { byId, outgoingByPort, starts } = buildGraph(targetBp);
    let current = onlyNodeId
      ? byId.get(onlyNodeId)
      : (startId ? byId.get(startId) : starts[0]);
    if (!current) {
      throw new Error(onlyNodeId || startId ? 'Selected start block not found in blueprint' : 'Blueprint has no blocks');
    }
    const visited = new Set();

    while (current) {
      if (checkAborted()) {
        status = 'stopped';
        emit('run_stopped', 'Run stopped by user');
        return;
      }
      if (visited.has(current.id)) {
        emit('log', 'Cycle detected in connections — stopping here');
        break;
      }
      visited.add(current.id);

      const def = BLOCK_TYPES[current.type];
      const title = labelPrefix + (current.title || (def && def.label) || current.type);
      // When testing a single block explicitly, execute it even if bypass is toggled on
      const isBypassed = !onlyNodeId && Boolean(current.params && current.params.bypass);

      // Handle per-block Bypass switch & bypass output pointer
      if (isBypassed) {
        if (trackNodeStatus) nodeStatus[current.id] = 'skipped';
        skipped++;
        const { nextId, portUsed } = pickNextNodeId(current, outgoingByPort, { bypassed: true });
        const nextNode = nextId ? byId.get(nextId) : null;
        const jumpNote = portUsed === 'bypass' && nextNode
          ? ' ⤼ bypass pointer → "' + (nextNode.title || nextNode.id) + '"'
          : ' (skipped)';
        stepResults.push({
          nodeId: current.id,
          type: current.type,
          title,
          status: 'skipped',
          durationMs: 0,
          bypassed: true,
          bypassTarget: portUsed === 'bypass' ? nextId : null,
        });
        emit('node_skip', '⤼ ' + title + jumpNote, { nodeId: current.id, bypassTarget: portUsed === 'bypass' ? nextId : null });
        current = nextNode || null;
        continue;
      }

      if (!def) {
        if (trackNodeStatus) nodeStatus[current.id] = 'failed';
        failed++;
        const msg = 'Unknown block type: ' + current.type;
        stepResults.push({ nodeId: current.id, type: current.type, title, status: 'failed', durationMs: 0, error: msg });
        emit('node_fail', '✗ ' + msg, { nodeId: current.id });
        if (!continueOnError) {
          status = 'failed';
          break;
        }
        const { nextId } = pickNextNodeId(current, outgoingByPort, {});
        current = nextId ? byId.get(nextId) || null : null;
        continue;
      }

      const stepStart = Date.now();
      if (trackNodeStatus) nodeStatus[current.id] = 'running';
      emit('node_start', '▶ ' + title, { nodeId: current.id });

      const maxRetries = Math.max(0, Math.min(10, Number(current.params && current.params.retries) || 0));
      let stepError = null;
      let outcome = null;

      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        if (checkAborted()) {
          stepError = new Error('Run aborted');
          break;
        }
        if (attempt > 0) {
          const backoffMs = Math.min(3000, 250 * Math.pow(2, attempt - 1));
          emit('log', 'Retrying "' + title + '" (attempt ' + (attempt + 1) + '/' + (maxRetries + 1) + ') after ' + backoffMs + ' ms…', { nodeId: current.id });
          try { await sleep(backoffMs, signal); } catch (e) { stepError = e; break; }
        }
        try {
          const params = {};
          for (const [k, v] of Object.entries(current.params || {})) {
            params[k] = resolveTemplate(v, vars, env, extraSecretValues);
          }
          let budget = stepTimeout;
          const ownTimeout = Number(params.timeoutMs);
          if (Number.isFinite(ownTimeout) && ownTimeout > 0) budget = ownTimeout + 2000;
          outcome = await withTimeout(
            def.run(ctx, params, { node: current, def }),
            budget,
            '"' + title + '" timed out after ' + budget + ' ms',
            signal
          );
          const delayMs = Number(params.delayMs);
          if (Number.isFinite(delayMs) && delayMs > 0) {
            emit('log', 'Fixed delay ' + delayMs + ' ms');
            await sleep(delayMs, signal);
          }
          stepError = null;
          break;
        } catch (e) {
          stepError = e;
          if (checkAborted()) break;
        }
      }

      const durationMs = Date.now() - stepStart;

      if (!stepError) {
        if (trackNodeStatus) nodeStatus[current.id] = 'passed';
        passed++;
        const branch = outcome && outcome.branch ? outcome.branch : null;
        stepResults.push({ nodeId: current.id, type: current.type, title, status: 'passed', durationMs, branch });
        emit('node_pass', '✓ ' + title + ' (' + durationMs + ' ms)', { nodeId: current.id, durationMs, branch });
        if (onlyNodeId) break;
        const { nextId } = pickNextNodeId(current, outgoingByPort, { branch });
        current = nextId ? byId.get(nextId) || null : null;
      } else if (checkAborted()) {
        status = 'stopped';
        emit('run_stopped', 'Run stopped by user');
        return;
      } else {
        if (trackNodeStatus) nodeStatus[current.id] = 'failed';
        failed++;
        const errMsg = maskSecrets(stepError.message || String(stepError), secrets, vars, extraSecretValues, 400);
        const diagnostics = await captureFailureDiagnostics(current.id, stepStart);
        stepResults.push({
          nodeId: current.id,
          type: current.type,
          title,
          status: 'failed',
          durationMs,
          error: errMsg,
          screenshot: diagnostics.screenshot,
          consoleErrors: diagnostics.consoleErrors,
          networkErrors: diagnostics.networkErrors,
        });
        emit('node_fail', '✗ ' + title + ' — ' + errMsg, {
          nodeId: current.id,
          durationMs,
          screenshot: diagnostics.screenshot,
          diagnostics: {
            consoleErrors: diagnostics.consoleErrors,
            networkErrors: diagnostics.networkErrors,
          },
        });
        if (diagnostics.consoleErrors.length) {
          emit('log', '  Console errors (' + diagnostics.consoleErrors.length + '): ' + diagnostics.consoleErrors[0].text, { nodeId: current.id });
        }
        if (diagnostics.networkErrors.length) {
          const ne = diagnostics.networkErrors[0];
          emit('log', '  Network failure (' + diagnostics.networkErrors.length + '): ' + (ne.status ? 'HTTP ' + ne.status + ' ' + ne.url : ne.error), { nodeId: current.id });
        }
        if (onlyNodeId) {
          status = 'failed';
          break;
        }

        // Check if an explicit error-handling branch is connected
        const { nextId: errorNextId } = pickNextNodeId(current, outgoingByPort, { error: true });
        if (errorNextId && byId.has(errorNextId)) {
          emit('log', 'Following error branch → "' + (byId.get(errorNextId).title || errorNextId) + '"', { nodeId: current.id });
          current = byId.get(errorNextId);
          continue;
        }
        if (!continueOnError) {
          status = 'failed';
          break;
        }
        const { nextId } = pickNextNodeId(current, outgoingByPort, {});
        current = nextId ? byId.get(nextId) || null : null;
      }
    }
  }

  let ctx = null;

  try {
    const modeLabel = singleNodeId
      ? 'Test block "' + singleNodeId + '"'
      : (startNodeId ? 'Run "' + (bp.name || 'untitled') + '" from block ' + startNodeId : 'Run "' + (bp.name || 'untitled') + '" — ' + (bp.nodes || []).length + ' block(s)');
    emit('run_start', modeLabel);

    if (attachBrowser && attachBrowser.port) {
      browser = attachBrowser;
      emit('log', 'Attached to live browser (pid ' + browser.pid + ', debug port ' + browser.port + ')');
      page = await attachPage(browser.port, { signal });
    } else {
      browser = await launchBrowser({
        browserPath: settings.browserPath,
        headless: !!settings.headless,
        profileDir,
        startUrl: 'about:blank',
        signal,
      });
      emit('log', 'Browser launched: ' + path.basename(browser.exe) + ' (pid ' + browser.pid + ', debug port ' + browser.port + ')');
      page = await attachPage(browser.port, { signal });

      // If starting mid-flow or testing a non-open block without a live browser,
      // open the blueprint's first browser.open URL first so the page isn't about:blank.
      const targetId = singleNodeId || startNodeId;
      if (targetId) {
        const targetNode = (bp.nodes || []).find((n) => n.id === targetId);
        if (targetNode && targetNode.type !== 'browser.open' && targetNode.type !== 'browser.navigate') {
          const openNode = (bp.nodes || []).find((n) => n.type === 'browser.open' && n.params && n.params.url);
          if (openNode) {
            try {
              const startUrl = resolveTemplate(openNode.params.url, vars, env, extraSecretValues);
              if (startUrl) {
                emit('log', 'Opening flow start URL before executing selected block: ' + startUrl);
                await page.goto(startUrl, stepTimeout, { signal });
              }
            } catch { /* let the target block report its own error if needed */ }
          }
        }
      }
    }

    ctx = {
      get page() { return page; },
      get signal() { return signal; },
      browserPort: browser.port,
      vars,
      secrets,
      settings,
      stepTimeout,
      screenshotsDir,
      runId,
      log: (m, extra) => emit('log', m, extra),
      setVariable: (name, value) => {
        vars[name] = value === undefined || value === null ? '' : String(value);
        emit('log', 'Variable ' + name + ' = ' + (secrets.has(name) ? '••••••' : maskSecrets(vars[name], secrets, vars, extraSecretValues)));
      },
      setPage: (p) => { page = p; },
      runSubflow: async (bpName) => {
        const file = safeBlueprintFile(blueprintsDir, bpName);
        if (!file || !fs.existsSync(file)) throw new Error('Sub-flow blueprint not found: ' + bpName);
        const subRaw = JSON.parse(fs.readFileSync(file, 'utf8'));
        const subExtVars = variablesDir ? readVariablesFileSync(variablesDir, bpName) : [];
        const subBp = normalizeBlueprint(mergeBlueprintVariables(subRaw, subExtVars));
        for (const v of subBp.variables || []) {
          if (v && v.name && !(v.name in vars)) {
            vars[v.name] = v.value || '';
            if (v.secret) secrets.add(v.name);
          }
        }
        emit('log', 'Entering sub-flow "' + (subBp.name || bpName) + '"');
        await walkBlueprint(subBp, { depth: 1, labelPrefix: '[' + bpName + '] ', trackNodeStatus: false });
        emit('log', 'Finished sub-flow "' + (subBp.name || bpName) + '"');
      },
    };

    await walkBlueprint(bp, { depth: 0, trackNodeStatus: true, startId: startNodeId, onlyNodeId: singleNodeId });

    if (status === 'passed' && failed > 0) status = 'failed';
  } catch (e) {
    if (checkAborted()) {
      status = 'stopped';
      emit('run_stopped', 'Run stopped by user');
    } else {
      status = 'failed';
      emit('run_error', e.message || String(e));
    }
  } finally {
    // Run optional teardown blueprint even after failure (unless stopped by user)
    if (page && settings.teardownBlueprint && !checkAborted()) {
      const tdFile = safeBlueprintFile(blueprintsDir, settings.teardownBlueprint);
      if (tdFile && fs.existsSync(tdFile)) {
        try {
          emit('log', 'Running teardown blueprint "' + settings.teardownBlueprint + '"…');
          const tdBp = normalizeBlueprint(JSON.parse(fs.readFileSync(tdFile, 'utf8')));
          await walkBlueprint(tdBp, { depth: 1, labelPrefix: '[teardown] ', trackNodeStatus: false });
        } catch (tdErr) {
          emit('log', 'Teardown error: ' + tdErr.message);
        }
      }
    }

    if (page) {
      try { lastUrl = await page.url(); } catch { /* ignore */ }
      try { await page.close(); } catch { /* ignore */ }
    }
    if (browser) {
      if (settings.keepOpen) {
        keptBrowser = { exe: browser.exe, port: browser.port, pid: browser.pid, profileDir: browser.profileDir };
        unregisterBrowser(browser.pid);
        emit('log', 'Browser kept open for inspection / resume recording (pid ' + browser.pid + ', debug port ' + browser.port + ')');
      } else {
        killBrowser(browser.pid);
        emit('log', 'Browser closed');
        setTimeout(() => {
          try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch { /* ignore */ }
        }, 8000).unref?.();
      }
    }
  }

  const finishedAt = Date.now();
  emit('run_end', 'Run ' + status + ': ' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped');

  const summary = {
    runId,
    name: bp.name || 'untitled',
    status,
    startedAt,
    finishedAt,
    durationMs: finishedAt - startedAt,
    passed,
    failed,
    skipped,
    lastUrl,
    browserOpen: Boolean(keptBrowser),
    keptBrowser,
    nodeStatus,
    steps: stepResults,
  };

  if (runArtifactDir) {
    try {
      const serializable = Object.assign({}, summary, { keptBrowser: undefined, events });
      fs.writeFileSync(path.join(runArtifactDir, 'report.json'), JSON.stringify(serializable, null, 2));
    } catch { /* ignore */ }
  }

  return summary;
}

module.exports = { executeRun, buildGraph, resolveTemplate, maskSecrets };
