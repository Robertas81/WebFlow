/**
 * Live session recorder modal powered by Server-Sent Events (SSE),
 * with password-field masking, automatic secret variable import,
 * New flow vs Existing flow selection, Pause/Resume during recording,
 * and Resume Recording after a finished flow run.
 */
import {
  $, state, uid, esc, emptyBlueprint, clearSelection,
  pushHistory, saveDraft, flashStatus,
} from './state.js';
import { computeExecutionPlan } from './graph.js';
import { api } from './api.js';
import { updateResumeButton } from './runner.js';

let onFlowImported = () => {};
export function setRecorderImportHandler(fn) {
  onFlowImported = fn;
}

const REC_KIND = { click: '🖱️', input: '⌨️', select: '🔽', submit: '🔄' };

function closeModal() {
  $('#modal-backdrop').classList.add('hidden');
}

function stopRecStream() {
  if (state.rec.source) {
    try { state.rec.source.close(); } catch { /* ignore */ }
    state.rec.source = null;
  }
  if (state.rec.poll) {
    clearInterval(state.rec.poll);
    state.rec.poll = null;
  }
}

function targetSelectorHtml(selectedMode, idPrefix = 'rec-target') {
  const hasExisting = state.bp.nodes.length > 0;
  return (
    '<div class="rec-target-group" role="radiogroup" aria-label="Recording target">' +
    '<label class="rec-target-opt' + (selectedMode === 'new' ? ' active' : '') + '">' +
    '<input type="radio" name="' + idPrefix + '" value="new"' + (selectedMode === 'new' ? ' checked' : '') + '>' +
    '<span><b>New flow</b><small class="muted">Start a fresh blueprint with recorded steps</small></span>' +
    '</label>' +
    '<label class="rec-target-opt' + (selectedMode === 'existing' ? ' active' : '') + '">' +
    '<input type="radio" name="' + idPrefix + '" value="existing"' + (selectedMode === 'existing' ? ' checked' : '') + '>' +
    '<span><b>Existing flow</b><small class="muted">' +
    (hasExisting ? 'Append recorded steps to current flow (' + state.bp.nodes.length + ' blocks)' : 'Add recorded steps to current blueprint') +
    '</small></span>' +
    '</label>' +
    '</div>'
  );
}

function bindTargetRadios(container, name, onChange) {
  const radios = container.querySelectorAll('input[name="' + name + '"]');
  for (const r of radios) {
    r.addEventListener('change', () => {
      for (const lbl of container.querySelectorAll('.rec-target-opt')) {
        const inp = lbl.querySelector('input');
        lbl.classList.toggle('active', Boolean(inp && inp.checked));
      }
      if (r.checked) onChange(r.value);
    });
  }
}

export function openRecordModal() {
  if (state.rec.id) return;
  const backdrop = $('#modal-backdrop');
  backdrop.classList.remove('hidden');
  const modal = $('#modal');
  const firstOpen = state.bp.nodes.find((n) => n.type === 'browser.open');
  let preset = (state.lastRun && state.lastRun.lastUrl) || (firstOpen && firstOpen.params && firstOpen.params.url) || '';
  if (preset.startsWith('${')) preset = 'http://127.0.0.1:8787/demo/login.html';

  const hasExisting = state.bp.nodes.length > 0;
  let targetMode = hasExisting ? 'existing' : 'new';
  const liveRunOpen = Boolean(state.lastRun && state.lastRun.browserOpen);

  modal.innerHTML =
    '<div class="modal-card">' +
    '<div class="modal-title">⏺ Record a web session</div>' +
    '<div class="muted small" style="margin-bottom:12px;">A visible Chrome/Edge window opens. Interactions are captured directly over CDP (works on HTTPS/strict-CSP sites, custom clickable buttons, and Shadow DOM) with automatic password masking.</div>' +
    '<div class="field"><label>Save recorded steps into</label>' + targetSelectorHtml(targetMode, 'rec-target-start') + '</div>' +
    '<div id="rec-resume-wrap"' + (hasExisting && targetMode === 'existing' ? '' : ' class="hidden"') + '>' +
    '<label class="check"><input id="rec-replay-first" type="checkbox"' + (liveRunOpen ? ' checked' : '') + '><span>' +
    (liveRunOpen
      ? 'Attach directly to the still-open browser from the finished run and resume recording'
      : 'Replay existing flow first, then resume recording from where it finishes') +
    '</span></label>' +
    '</div>' +
    '<div id="rec-url-wrap"' + (hasExisting && targetMode === 'existing' && liveRunOpen ? ' class="hidden"' : '') + '>' +
    '<label class="field"><span>Start URL</span><input id="rec-url" type="text" value="' + esc(preset || 'http://127.0.0.1:8787/demo/login.html') + '" spellcheck="false"></label>' +
    '</div>' +
    '<div class="modal-actions">' +
    '<span class="spacer"></span>' +
    '<button id="btn-rec-cancel">Cancel</button>' +
    '<button id="btn-rec-start" class="primary">⏺ Start recording</button>' +
    '</div></div>';

  const syncVisibility = () => {
    const showResume = hasExisting && targetMode === 'existing';
    const rw = $('#rec-resume-wrap');
    const uw = $('#rec-url-wrap');
    const cb = $('#rec-replay-first');
    if (rw) rw.classList.toggle('hidden', !showResume);
    if (uw) uw.classList.toggle('hidden', showResume && cb && cb.checked);
  };

  bindTargetRadios(modal, 'rec-target-start', (val) => {
    targetMode = val;
    syncVisibility();
  });
  const replayCb = $('#rec-replay-first');
  if (replayCb) replayCb.addEventListener('change', syncVisibility);

  backdrop.onclick = (e) => { if (e.target === backdrop) closeModal(); };
  $('#btn-rec-cancel').addEventListener('click', closeModal);
  $('#btn-rec-start').addEventListener('click', () => {
    if (hasExisting && targetMode === 'existing' && replayCb && replayCb.checked) {
      resumeRecordingFromRun();
      return;
    }
    const url = $('#rec-url').value.trim();
    if (!url) { alert('Enter a start URL'); return; }
    startRecordingSession(url, targetMode);
  });
}

/**
 * Resume recording right where the finished flow ended:
 *  - If the finished run kept its browser open, attaches instantly to that tab.
 *  - Otherwise replays the existing blueprint in a visible window and attaches
 *    the recorder at the ending page so you can keep adding steps seamlessly.
 */
export async function resumeRecordingFromRun() {
  if (state.rec.id || state.running) return;
  const backdrop = $('#modal-backdrop');
  backdrop.classList.remove('hidden');
  const modal = $('#modal');
  const liveRunOpen = Boolean(state.lastRun && state.lastRun.browserOpen);
  modal.innerHTML =
    '<div class="modal-card">' +
    '<div class="modal-title">⏺ Resuming recording…</div>' +
    '<div class="muted small">' +
    (liveRunOpen
      ? 'Attaching recorder directly to the open browser tab…'
      : 'Replaying your existing flow in a visible browser window, then starting recording at the final page…') +
    '</div></div>';
  backdrop.onclick = null;

  let res;
  try {
    res = await api.resumeRecord({
      runId: state.lastRun ? state.lastRun.id : null,
      blueprint: state.bp,
      headless: false,
    });
  } catch (e) {
    closeModal();
    const hint = /not found/i.test(e.message)
      ? '\n\nYour running node server.js is an older version — stop it (Ctrl+C) and restart "node server.js", then reload this page.'
      : '';
    alert('Could not resume recording: ' + e.message + hint);
    return;
  }

  if (state.lastRun) state.lastRun.browserOpen = false;
  const resumeBtn = $('#btn-resume-rec');
  if (resumeBtn) resumeBtn.classList.add('hidden');

  attachStreamAndShow(res.recorderId, 'existing', true);
}

async function startRecordingSession(url, targetMode) {
  const backdrop = $('#modal-backdrop');
  const modal = $('#modal');
  modal.innerHTML = '<div class="modal-card"><div class="modal-title">⏺ Starting…</div><div class="muted small">Launching the browser window…</div></div>';
  backdrop.onclick = null;

  let res;
  try {
    res = await api.startRecord({ url, headless: false, browserPath: state.bp.settings.browserPath || '' });
  } catch (e) {
    closeModal();
    alert('Could not start recording: ' + e.message);
    return;
  }

  attachStreamAndShow(res.recorderId, targetMode || 'new', false);
}

function attachStreamAndShow(recId, targetMode, resumed) {
  state.rec = { id: recId, source: null, poll: null, status: 'recording', targetMode, resumed: !!resumed, lastCount: 0 };
  renderRecordingShell();

  if (typeof EventSource !== 'undefined') {
    const es = api.openRecordStream(recId);
    state.rec.source = es;
    es.addEventListener('update', (e) => handleRecordUpdate(JSON.parse(e.data)));
    es.onerror = () => {
      if (state.rec.id && (state.rec.status === 'recording' || state.rec.status === 'paused')) {
        stopRecStream();
        state.rec.poll = setInterval(pollRecordingFallback, 800);
      }
    };
  } else {
    state.rec.poll = setInterval(pollRecordingFallback, 800);
  }
}

function stopButtonLabel(count = null) {
  const isNew = state.rec.targetMode === 'new';
  if (count !== null) {
    return isNew
      ? '⬇ Create new flow (' + count + ' step' + (count === 1 ? '' : 's') + ')'
      : '⬇ Add ' + count + ' step' + (count === 1 ? '' : 's') + ' to existing flow';
  }
  return isNew ? '⏹ Stop & create new flow' : '⏹ Stop & add to existing flow';
}

function updatePauseButton() {
  const btn = $('#btn-rec-pause');
  const title = $('#rec-status-title');
  const isPaused = state.rec.status === 'paused';
  if (btn) btn.textContent = isPaused ? '▶ Resume' : '⏸ Pause';
  if (title) title.textContent = isPaused ? '⏸ Paused' : (state.rec.resumed ? '⏺ Recording (resumed)' : '⏺ Recording');
}

function renderRecordingShell() {
  const modal = $('#modal');
  modal.innerHTML =
    '<div class="modal-card">' +
    '<div class="modal-title"><span id="rec-status-title">' + (state.rec.resumed ? '⏺ Recording (resumed)' : '⏺ Recording') + '</span> <span id="rec-count" class="muted small"></span></div>' +
    '<div class="muted small">Interact with the browser window. Captured steps appear live (passwords are masked).</div>' +
    '<div id="rec-list" class="rec-list"><div class="muted">Waiting for the first interaction…</div></div>' +
    '<div class="field"><label>Import target</label>' + targetSelectorHtml(state.rec.targetMode, 'rec-target-live') + '</div>' +
    '<div class="modal-actions">' +
    '<button id="btn-rec-pause">⏸ Pause</button>' +
    '<span class="spacer"></span>' +
    '<button id="btn-rec-discard">✕ Discard</button>' +
    '<button id="btn-rec-stop" class="primary">' + esc(stopButtonLabel()) + '</button>' +
    '</div></div>';

  bindTargetRadios(modal, 'rec-target-live', (val) => {
    state.rec.targetMode = val;
    const stopBtn = $('#btn-rec-stop');
    const ended = state.rec.status !== 'recording' && state.rec.status !== 'paused';
    if (stopBtn) stopBtn.textContent = stopButtonLabel(ended ? (state.rec.lastCount ?? 0) : null);
  });
  $('#btn-rec-pause').addEventListener('click', togglePauseRecording);
  $('#btn-rec-discard').addEventListener('click', discardRecording);
  $('#btn-rec-stop').addEventListener('click', () => finishRecording(true));
}

async function togglePauseRecording() {
  const id = state.rec.id;
  if (!id) return;
  try {
    if (state.rec.status === 'paused') {
      const r = await api.unpauseRecord(id);
      state.rec.status = r.status;
    } else if (state.rec.status === 'recording') {
      const r = await api.pauseRecord(id);
      state.rec.status = r.status;
    }
    updatePauseButton();
  } catch { /* ignore */ }
}

function renderRecordingList(events) {
  const wrap = $('#rec-list');
  if (!wrap) return;
  const count = $('#rec-count');
  if (count) count.textContent = events.length + ' captured';
  if (!events.length) {
    wrap.innerHTML = '<div class="muted">Waiting for the first interaction…</div>';
    return;
  }
  wrap.innerHTML = '';
  for (const ev of events) {
    const row = document.createElement('div');
    row.className = 'rec-row';
    let desc = ev.selector;
    if (ev.kind === 'input') {
      desc = ev.isSecret
        ? ev.selector + ' = 🔒 secret (${' + (ev.fieldName || 'password') + '})'
        : ev.selector + ' = "' + String(ev.value).slice(0, 40) + '"';
    } else if (ev.kind === 'select') {
      desc = ev.selector + ' → ' + (ev.label || ev.value);
    } else if (ev.kind === 'submit') {
      desc = ev.selector + ' submitted';
    } else if (ev.text) {
      desc = ev.selector + '  (' + ev.text + ')';
    }
    const kind = document.createElement('span');
    kind.className = 'rec-kind';
    kind.textContent = REC_KIND[ev.kind] || '•';
    const d = document.createElement('span');
    d.className = 'rec-desc';
    d.textContent = desc;
    row.append(kind, d);
    wrap.appendChild(row);
  }
  wrap.scrollTop = wrap.scrollHeight;
}

function handleRecordUpdate(s) {
  state.rec.status = s.status;
  const count = (s.events || []).length;
  state.rec.lastCount = count;
  renderRecordingList(s.events || []);
  updatePauseButton();
  if (s.status !== 'recording' && s.status !== 'paused') {
    stopRecStream();
    const actions = $('#modal .modal-actions');
    if (actions) {
      actions.innerHTML =
        '<span class="muted small">Recording ended (' + count + ' captured).</span>' +
        '<span class="spacer"></span>' +
        '<button id="btn-rec-discard">✕ Discard</button>' +
        '<button id="btn-rec-stop" class="primary">' + esc(stopButtonLabel(count)) + '</button>';
      $('#btn-rec-discard').addEventListener('click', discardRecording);
      $('#btn-rec-stop').addEventListener('click', () => finishRecording(true));
    }
  }
}

async function pollRecordingFallback() {
  const id = state.rec.id;
  if (!id) return;
  try {
    const s = await api.getRecord(id);
    handleRecordUpdate(s);
  } catch { /* transient */ }
}

async function discardRecording() {
  const id = state.rec.id;
  const wasResumed = !!state.rec.resumed;
  stopRecStream();
  state.rec = { id: null, source: null, poll: null, status: null, targetMode: 'new', resumed: false };
  if (id) {
    try {
      // Keep the browser open if we resumed on an existing live browser; otherwise close on Discard
      const res = await api.stopRecord(id, { keepOpen: wasResumed });
      if (res && res.browserOpen) {
        state.lastRun = { id: state.lastRun ? state.lastRun.id : null, status: 'recorded', browserOpen: true, lastUrl: res.url || '' };
        updateResumeButton(true, true);
      }
    } catch { /* ignore */ }
  }
  closeModal();
  flashStatus('Recording discarded');
}

async function finishRecording(importFlow) {
  const id = state.rec.id;
  const targetMode = state.rec.targetMode || 'existing';
  const wasResumed = !!state.rec.resumed;
  if (!id) return;
  stopRecStream();
  let result;
  try {
    // Keep the browser window open after "Stop & add to existing flow" / "Stop & create new flow"
    // so you can continue interacting, testing blocks, or click Resume recording again!
    result = await api.stopRecord(id, { keepOpen: Boolean(importFlow) });
  } catch (e) {
    state.rec = { id: null, source: null, poll: null, status: null, targetMode: 'new', resumed: false };
    closeModal();
    alert('Could not stop recording: ' + e.message);
    return;
  }
  state.rec = { id: null, source: null, poll: null, status: null, targetMode: 'new', resumed: false };
  closeModal();

  // Keep "⏺ Resume recording (live)" active for the next recording while browser stays open!
  if (result && result.browserOpen) {
    state.lastRun = {
      id: state.lastRun ? state.lastRun.id : null,
      status: 'recorded',
      browserOpen: true,
      lastUrl: result.url || '',
    };
    updateResumeButton(true, true);
  }

  if (!importFlow) return;
  const added = importRecordedFlow(result.flow, targetMode, wasResumed);
  if (added) {
    flashStatus(
      targetMode === 'new'
        ? 'Created new flow with ' + added + ' recorded block(s) — browser kept open'
        : 'Added ' + added + ' recorded block(s) — browser kept open for next recording'
    );
  } else {
    flashStatus('Recording stopped (no new interactions) — browser kept open');
  }
}

function importRecordedFlow(flow, targetMode = 'existing', connectToTail = false) {
  const nodes = (flow && Array.isArray(flow.nodes)) ? flow.nodes : [];
  if (!nodes.length) return 0;

  // Identify the last block in the existing flow before appending so resumed steps connect automatically
  let tailNodeId = null;
  if (targetMode === 'existing' && connectToTail && state.bp.nodes.length) {
    const plan = computeExecutionPlan(state.bp);
    if (plan.steps.length) tailNodeId = plan.steps[plan.steps.length - 1].node.id;
    else tailNodeId = state.bp.nodes[state.bp.nodes.length - 1].id;
  }

  if (targetMode === 'new') {
    const preservedSettings = Object.assign({}, state.bp.settings || {});
    state.bp = emptyBlueprint();
    state.bp.name = 'Recorded flow';
    state.bp.settings = Object.assign(state.bp.settings, preservedSettings);
    state.nodeStatus = {};
    clearSelection();
  }

  const existingVarNames = new Set(state.bp.variables.map((v) => v.name));
  for (const v of (flow.variables || [])) {
    if (v && v.name && !existingVarNames.has(v.name)) {
      state.bp.variables.push({ name: v.name, value: '', secret: !!v.secret });
      existingVarNames.add(v.name);
    }
  }

  let maxY = 0;
  for (const n of state.bp.nodes) maxY = Math.max(maxY, (n.y || 0) + 140);
  let y = state.bp.nodes.length ? maxY + 40 : 60;
  const idMap = new Map();
  let firstNewId = null;
  for (const n of nodes) {
    const nid = uid('n');
    if (!firstNewId) firstNewId = nid;
    idMap.set(n.id, nid);
    state.bp.nodes.push({
      id: nid,
      type: n.type,
      title: n.title,
      x: 80,
      y,
      params: n.params || {},
    });
    y += 170;
  }
  if (tailNodeId && firstNewId) {
    state.bp.edges.push({ id: uid('e'), from: tailNodeId, to: firstNewId, port: 'out' });
  }
  for (const e of (flow.edges || [])) {
    const from = idMap.get(e.from);
    const to = idMap.get(e.to);
    if (from && to) state.bp.edges.push({ id: uid('e'), from, to, port: e.port || 'out' });
  }
  pushHistory();
  onFlowImported();
  saveDraft();
  return nodes.length;
}
