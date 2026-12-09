/**
 * Central client state, secret-safe local draft persistence, Undo/Redo history,
 * and blueprint normalization helpers.
 */

export const $ = (s, el = document) => el.querySelector(s);
export const $$ = (s, el = document) => Array.from(el.querySelectorAll(s));

export const catalog = {}; // type -> block metadata from /api/blocks

export function emptyBlueprint() {
  return {
    schemaVersion: 1,
    name: 'Untitled flow',
    settings: {
      browserPath: '',
      headless: false,
      keepOpen: false,
      stepTimeoutMs: 20000,
      continueOnError: false,
      teardownBlueprint: '',
    },
    variables: [],
    nodes: [],
    edges: [],
  };
}

export const state = {
  bp: emptyBlueprint(),
  sel: { nodeIds: [], nodeId: null, edgeId: null },
  tab: 'block',
  zoom: 1,
  running: false,
  runId: null,
  runSource: null,
  seen: 0,
  poll: null,
  nodeStatus: {},
  validation: { valid: true, errors: [], warnings: [] },
  rec: { id: null, source: null, poll: null, status: null },
  history: [],
  historyIndex: -1,
};

export function selectedNodeIds() {
  return Array.isArray(state.sel.nodeIds) ? state.sel.nodeIds : (state.sel.nodeId ? [state.sel.nodeId] : []);
}

export function isNodeSelected(id) {
  return selectedNodeIds().includes(id);
}

export function setSelectedNodes(ids) {
  const uniq = Array.from(new Set((ids || []).filter(Boolean)));
  state.sel = { nodeIds: uniq, nodeId: uniq.length === 1 ? uniq[0] : (uniq[0] || null), edgeId: null };
}

export function setSelectedEdge(edgeId) {
  state.sel = { nodeIds: [], nodeId: null, edgeId: edgeId || null };
}

export function clearSelection() {
  state.sel = { nodeIds: [], nodeId: null, edgeId: null };
}

export function uid(prefix) {
  return prefix + Math.random().toString(36).slice(2, 9);
}

export function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function slug(s) {
  return String(s || 'unknown').toLowerCase().replace(/[^a-z0-9]+/g, '-');
}

export function getNode(id) {
  return state.bp.nodes.find((n) => n.id === id) || null;
}

export function normalizeBP(bp) {
  const base = emptyBlueprint();
  const src = bp && typeof bp === 'object' ? bp : {};
  const out = {
    schemaVersion: Number(src.schemaVersion) || 1,
    name: typeof src.name === 'string' && src.name ? src.name : base.name,
    settings: Object.assign(base.settings, src.settings || {}),
    variables: Array.isArray(src.variables)
      ? src.variables.filter((v) => v && v.name).map((v) => ({
        name: String(v.name),
        value: v.value === undefined || v.value === null ? '' : String(v.value),
        secret: Boolean(v.secret),
      }))
      : [],
    nodes: Array.isArray(src.nodes) ? src.nodes.filter((n) => n && n.id && n.type) : [],
    edges: Array.isArray(src.edges)
      ? src.edges.filter((e) => e && e.from && e.to).map((e) => ({
        id: e.id || uid('e'),
        from: String(e.from),
        to: String(e.to),
        port: e.port || 'out',
      }))
      : [],
  };
  for (const n of out.nodes) {
    if (!n.params || typeof n.params !== 'object') n.params = {};
    if (typeof n.x !== 'number' || !Number.isFinite(n.x)) n.x = 80;
    if (typeof n.y !== 'number' || !Number.isFinite(n.y)) n.y = 60;
    if (!n.title) n.title = (catalog[n.type] && catalog[n.type].label) || n.type;
  }
  return out;
}

/* ---------------------------------------------------------- Undo / Redo */
const MAX_HISTORY = 60;

function snapshotBP() {
  return JSON.stringify(state.bp);
}

export function resetHistory() {
  state.history = [snapshotBP()];
  state.historyIndex = 0;
  updateUndoButtons();
}

export function pushHistory() {
  const snap = snapshotBP();
  if (state.history[state.historyIndex] === snap) return;
  state.history = state.history.slice(0, state.historyIndex + 1);
  state.history.push(snap);
  if (state.history.length > MAX_HISTORY) {
    state.history.shift();
  }
  state.historyIndex = state.history.length - 1;
  updateUndoButtons();
}

export function canUndo() {
  return state.historyIndex > 0;
}

export function canRedo() {
  return state.historyIndex >= 0 && state.historyIndex < state.history.length - 1;
}

export function undo() {
  if (!canUndo()) return false;
  state.historyIndex--;
  state.bp = normalizeBP(JSON.parse(state.history[state.historyIndex]));
  clearSelection();
  updateUndoButtons();
  saveDraft();
  return true;
}

export function redo() {
  if (!canRedo()) return false;
  state.historyIndex++;
  state.bp = normalizeBP(JSON.parse(state.history[state.historyIndex]));
  clearSelection();
  updateUndoButtons();
  saveDraft();
  return true;
}

export function updateUndoButtons() {
  const u = $('#btn-undo');
  const r = $('#btn-redo');
  if (u) u.disabled = !canUndo();
  if (r) r.disabled = !canRedo();
}

/* ------------------------------------------ Secret-safe draft persistence */
let draftTimer = null;

function sanitizeDraftForStorage(bp) {
  const clone = JSON.parse(JSON.stringify(bp));
  // Never store plaintext secret variable values in browser localStorage.
  if (Array.isArray(clone.variables)) {
    for (const v of clone.variables) {
      if (v && v.secret) v.value = '';
    }
  }
  return clone;
}

export function saveDraft() {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => {
    try {
      localStorage.setItem('webflow-draft', JSON.stringify(sanitizeDraftForStorage(state.bp)));
    } catch { /* storage full/blocked */ }
  }, 350);
}

export function loadDraft() {
  try {
    const raw = localStorage.getItem('webflow-draft');
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed.nodes)) return normalizeBP(parsed);
  } catch { /* ignore */ }
  return null;
}

export function flashStatus(msg, isError = false) {
  const el = $('#flash');
  if (!el) return;
  el.textContent = msg;
  el.classList.toggle('flash-err', !!isError);
  el.classList.add('show');
  clearTimeout(flashStatus._t);
  flashStatus._t = setTimeout(() => el.classList.remove('show'), 2800);
}
