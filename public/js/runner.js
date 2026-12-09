/**
 * Run controller & live Run Log powered by Server-Sent Events (SSE) with
 * automatic fallback to polling, clickable failure/capture screenshot
 * thumbnails, and inline browser console/network error diagnostics.
 */
import { $, state, esc, selectedNodeIds } from './state.js';
import { api } from './api.js';
import { applyNodeStatus, selectNode, scrollToNode } from './canvas.js';

let onOpenImage = null;
export function setRunnerImageHandler(fn) {
  onOpenImage = fn;
}

const EVENT_CLASS = {
  node_pass: 'lg-pass',
  node_fail: 'lg-fail',
  node_skip: 'lg-skip',
  run_error: 'lg-fail',
  run_start: 'lg-info',
  run_end: 'lg-info',
  run_stopped: 'lg-warn',
  node_start: 'lg-start',
  log: 'lg-plain',
};

export function setRunUI() {
  $('#btn-run').disabled = state.running;
  const fromBtn = $('#btn-run-from');
  if (fromBtn) fromBtn.disabled = state.running || selectedNodeIds().length !== 1;
  $('#btn-stop').disabled = !state.running;
  $('#run-status').textContent = state.running ? 'running…' : '';
}

export function appendLine(cssClass, text, { nodeId = null, screenshot = null, diagnostics = null, t = null } = {}) {
  const log = $('#log');
  const line = document.createElement('div');
  line.className = 'lg-line ' + cssClass;
  if (nodeId) {
    line.classList.add('clickable');
    line.title = 'Select this block';
    line.addEventListener('click', (e) => {
      if (e.target.closest('.lg-thumb, a')) return;
      selectNode(nodeId);
      scrollToNode(nodeId);
    });
  }
  const time = document.createElement('span');
  time.className = 'lg-time';
  time.textContent = new Date(t || Date.now()).toLocaleTimeString();

  const msg = document.createElement('span');
  msg.className = 'lg-msg';
  msg.textContent = text;

  line.append(time, msg);

  if (screenshot) {
    const thumb = document.createElement('button');
    thumb.className = 'lg-thumb';
    thumb.title = 'View screenshot';
    thumb.innerHTML = '🖼 View shot';
    thumb.addEventListener('click', (e) => {
      e.stopPropagation();
      if (onOpenImage) onOpenImage(screenshot, text);
    });
    line.appendChild(thumb);
  }

  if (diagnostics && ((diagnostics.consoleErrors && diagnostics.consoleErrors.length) || (diagnostics.networkErrors && diagnostics.networkErrors.length))) {
    const cCount = (diagnostics.consoleErrors || []).length;
    const nCount = (diagnostics.networkErrors || []).length;
    const badge = document.createElement('span');
    badge.className = 'lg-diag-badge';
    badge.textContent =
      (cCount ? cCount + ' console err ' : '') +
      (nCount ? nCount + ' net err' : '');
    badge.title = [
      ...(diagnostics.consoleErrors || []).map((e) => '[console] ' + e.text),
      ...(diagnostics.networkErrors || []).map((e) => '[net] ' + (e.status ? 'HTTP ' + e.status + ' ' + e.url : e.error)),
    ].join('\n');
    line.appendChild(badge);
  }

  log.appendChild(line);
  while (log.children.length > 800) log.removeChild(log.firstChild);
  log.scrollTop = log.scrollHeight;
}

export function appendLogEvent(ev) {
  appendLine(EVENT_CLASS[ev.type] || 'lg-plain', ev.msg, {
    nodeId: ev.nodeId || null,
    screenshot: ev.screenshot || null,
    diagnostics: ev.diagnostics || null,
    t: ev.t || null,
  });
}

function closeActiveStream() {
  if (state.runSource) {
    try { state.runSource.close(); } catch { /* ignore */ }
    state.runSource = null;
  }
  if (state.poll) {
    clearInterval(state.poll);
    state.poll = null;
  }
}

export function updateResumeButton(visible, browserOpen = false) {
  const btn = $('#btn-resume-rec');
  if (!btn) return;
  btn.classList.toggle('hidden', !visible);
  if (visible) {
    btn.textContent = browserOpen ? '⏺ Resume recording (live)' : '⏺ Resume recording';
    btn.title = browserOpen
      ? 'Attach recorder immediately to the still-open browser and continue adding steps'
      : 'Replay this flow in a visible browser and resume recording from where it finished';
  }
}

function finishRunUI(payload) {
  closeActiveStream();
  state.running = false;
  setRunUI();
  state.nodeStatus = payload.nodeStatus || state.nodeStatus;
  applyNodeStatus();
  const s = payload.summary || {};
  state.lastRun = {
    id: payload.id || state.runId,
    status: payload.status,
    browserOpen: Boolean(s.browserOpen),
    lastUrl: s.lastUrl || '',
  };
  const secs = payload.finishedAt && payload.startedAt ? ((payload.finishedAt - payload.startedAt) / 1000).toFixed(1) : '?';
  const skipStr = s.skipped ? ', skipped ' + s.skipped : '';
  $('#log-summary').textContent =
    String(payload.status || 'done').toUpperCase() +
    ' — passed ' + (s.passed || 0) + ', failed ' + (s.failed || 0) + skipStr + ' (' + secs + 's)';
  updateResumeButton(state.bp.nodes.length > 0, Boolean(s.browserOpen));
}

export async function startRun({ startNodeId = null, singleNodeId = null } = {}) {
  if (state.running) return;
  closeActiveStream();
  state.running = true;
  if (singleNodeId) {
    // Preserve other blocks' status dots when testing a single block interactively
    state.nodeStatus[singleNodeId] = 'running';
  } else {
    state.nodeStatus = {};
  }
  state.seen = 0;
  const prevRunId = state.lastRun ? state.lastRun.id : null;
  state.lastRun = null;
  updateResumeButton(false);
  setRunUI();
  applyNodeStatus();
  if (!singleNodeId) $('#log').innerHTML = '';
  $('#log-summary').textContent = '';

  let runId;
  try {
    const opts = {};
    if (startNodeId) opts.startNodeId = startNodeId;
    if (singleNodeId) opts.singleNodeId = singleNodeId;
    if ((startNodeId || singleNodeId) && prevRunId) opts.runId = prevRunId;
    const j = await api.startRun(state.bp, opts);
    runId = j.runId;
  } catch (e) {
    state.running = false;
    setRunUI();
    appendLine('lg-fail', 'Run failed to start: ' + e.message);
    return;
  }

  state.runId = runId;
  const startMsg = singleNodeId
    ? 'Testing single block (run ' + runId + ')…'
    : (startNodeId ? 'Run ' + runId + ' started from selected block…' : 'Run ' + runId + ' started — launching browser…');
  appendLine('lg-info', startMsg);

  // Prefer Server-Sent Events for real-time zero-polling updates
  if (typeof EventSource !== 'undefined') {
    const es = api.openRunStream(runId);
    state.runSource = es;
    let receivedSnapshot = false;

    es.addEventListener('snapshot', (e) => {
      receivedSnapshot = true;
      const snap = JSON.parse(e.data);
      const events = snap.events || [];
      for (let i = state.seen; i < events.length; i++) appendLogEvent(events[i]);
      state.seen = events.length;
      state.nodeStatus = singleNodeId
        ? Object.assign({}, state.nodeStatus, snap.nodeStatus || {})
        : (snap.nodeStatus || {});
      applyNodeStatus();
    });

    es.addEventListener('event', (e) => {
      const msg = JSON.parse(e.data);
      if (msg.event) {
        appendLogEvent(msg.event);
        state.seen++;
      }
      if (msg.nodeStatus) {
        state.nodeStatus = singleNodeId
          ? Object.assign({}, state.nodeStatus, msg.nodeStatus)
          : msg.nodeStatus;
        applyNodeStatus();
      }
    });

    es.addEventListener('done', (e) => {
      const payload = JSON.parse(e.data);
      if (singleNodeId && payload.nodeStatus) {
        payload.nodeStatus = Object.assign({}, state.nodeStatus, payload.nodeStatus);
      }
      finishRunUI(payload);
    });

    es.onerror = () => {
      if (!state.running) {
        closeActiveStream();
        return;
      }
      if (!receivedSnapshot || es.readyState === EventSource.CLOSED) {
        closeActiveStream();
        state.poll = setInterval(pollRunFallback, 500);
      }
    };
  } else {
    state.poll = setInterval(pollRunFallback, 450);
  }
}

export function testBlock(nodeId) {
  if (!nodeId) return;
  return startRun({ singleNodeId: nodeId });
}

export function runFromBlock(nodeId) {
  if (!nodeId) return;
  return startRun({ startNodeId: nodeId });
}

async function pollRunFallback() {
  if (!state.runId) return;
  let r;
  try {
    r = await api.getRun(state.runId);
  } catch {
    return;
  }
  const events = r.events || [];
  for (let i = state.seen; i < events.length; i++) appendLogEvent(events[i]);
  state.seen = events.length;
  state.nodeStatus = r.nodeStatus || {};
  applyNodeStatus();
  if (r.status !== 'running') finishRunUI(r);
}

export async function stopRun() {
  if (!state.runId) return;
  try {
    await api.stopRun(state.runId);
    appendLine('lg-warn', 'Stop requested — aborting current block immediately…');
  } catch { /* ignore */ }
}

export function loadPastRunIntoLog(run) {
  $('#log').innerHTML = '';
  for (const ev of run.events || []) appendLogEvent(ev);
  state.nodeStatus = run.nodeStatus || {};
  applyNodeStatus();
  const s = run.summary || {};
  const secs = run.finishedAt && run.startedAt ? ((run.finishedAt - run.startedAt) / 1000).toFixed(1) : '?';
  $('#log-summary').textContent =
    'HISTORY [' + esc(run.id) + '] ' + String(run.status || '').toUpperCase() +
    ' — passed ' + (s.passed || 0) + ', failed ' + (s.failed || 0) + ', skipped ' + (s.skipped || 0) + ' (' + secs + 's)';
}
