/**
 * Central client state for the 3-tier hierarchy:
 *   Brick (atomic node) -> Block (grouped bricks + description, savable to palette)
 *   -> Monolit (flow-level group of bricks & blocks + flow description).
 * Includes secret-safe draft persistence and Undo/Redo history.
 */

export const $ = (s, el = document) => el.querySelector(s);
export const $$ = (s, el = document) => Array.from(el.querySelectorAll(s));

export const catalog = {}; // type -> brick metadata from /api/bricks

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
    nodes: [],     // Bricks
    edges: [],     // Connections between bricks
    blocks: [],    // Grouped bricks: { id, title, description, nodeIds: [] }
    monolits: [],  // Flow groups of bricks & blocks: { id, title, description, blockIds: [], nodeIds: [] }
  };
}

export const state = {
  bp: emptyBlueprint(),
  blockTemplates: [], // Saved reusable Blocks shown in the Palette
  sel: { nodeIds: [], blockIds: [], monolitId: null, nodeId: null, edgeId: null },
  tab: 'block',
  zoom: 1,
  running: false,
  runId: null,
  runSource: null,
  seen: 0,
  poll: null,
  nodeStatus: {},
  validation: { valid: true, errors: [], warnings: [] },
  rec: { id: null, source: null, poll: null, status: null, targetMode: 'new', resumed: false },
  lastRun: null,
  history: [],
  historyIndex: -1,
};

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

export function getBlock(id) {
  return (state.bp.blocks || []).find((b) => b.id === id) || null;
}

export function getMonolit(id) {
  return (state.bp.monolits || []).find((m) => m.id === id) || null;
}

export function findBlockForNode(nodeId) {
  return (state.bp.blocks || []).find((b) => (b.nodeIds || []).includes(nodeId)) || null;
}

export function findMonolitForBlock(blockId) {
  return (state.bp.monolits || []).find((m) => (m.blockIds || []).includes(blockId)) || null;
}

export function findMonolitForNode(nodeId) {
  const parentBlock = findBlockForNode(nodeId);
  if (parentBlock) {
    const m = findMonolitForBlock(parentBlock.id);
    if (m) return m;
  }
  return (state.bp.monolits || []).find((m) => (m.nodeIds || []).includes(nodeId)) || null;
}

export function getMonolitAllNodeIds(monolit) {
  if (!monolit) return [];
  const set = new Set(monolit.nodeIds || []);
  for (const bid of monolit.blockIds || []) {
    const b = getBlock(bid);
    if (b) {
      for (const nid of b.nodeIds || []) set.add(nid);
    }
  }
  return Array.from(set).filter((id) => Boolean(getNode(id)));
}

/* ------------------------------------------------------------- Selection */
export function selectedNodeIds() {
  return Array.isArray(state.sel.nodeIds) ? state.sel.nodeIds : (state.sel.nodeId ? [state.sel.nodeId] : []);
}

export function selectedBlockIds() {
  return Array.isArray(state.sel.blockIds) ? state.sel.blockIds : [];
}

export function selectedMonolitId() {
  return state.sel.monolitId || null;
}

export function isNodeSelected(id) {
  return selectedNodeIds().includes(id);
}

export function isBlockSelected(id) {
  return selectedBlockIds().includes(id);
}

export function setSelectedNodes(ids) {
  const uniq = Array.from(new Set((ids || []).filter(Boolean)));
  state.sel = {
    nodeIds: uniq,
    blockIds: [],
    monolitId: null,
    nodeId: uniq.length === 1 ? uniq[0] : (uniq[0] || null),
    edgeId: null,
  };
}

export function setSelectedBlocks(ids) {
  const uniq = Array.from(new Set((ids || []).filter(Boolean)));
  state.sel = {
    nodeIds: [],
    blockIds: uniq,
    monolitId: null,
    nodeId: null,
    edgeId: null,
  };
}

export function setSelection({ nodeIds = [], blockIds = [], monolitId = null, edgeId = null } = {}) {
  const nUniq = Array.from(new Set((nodeIds || []).filter(Boolean)));
  const bUniq = Array.from(new Set((blockIds || []).filter(Boolean)));
  state.sel = {
    nodeIds: nUniq,
    blockIds: bUniq,
    monolitId: monolitId || null,
    nodeId: nUniq.length === 1 && !bUniq.length ? nUniq[0] : (nUniq[0] || null),
    edgeId: edgeId || null,
  };
}

export function setSelectedMonolit(id) {
  state.sel = { nodeIds: [], blockIds: [], monolitId: id || null, nodeId: null, edgeId: null };
}

export function setSelectedEdge(edgeId) {
  state.sel = { nodeIds: [], blockIds: [], monolitId: null, nodeId: null, edgeId: edgeId || null };
}

export function clearSelection() {
  state.sel = { nodeIds: [], blockIds: [], monolitId: null, nodeId: null, edgeId: null };
}

/* --------------------------------------------------------- Normalization */
export function pruneContainers() {
  const nodeIds = new Set((state.bp.nodes || []).map((n) => n.id));
  state.bp.blocks = (state.bp.blocks || [])
    .map((b) => Object.assign({}, b, { nodeIds: (b.nodeIds || []).filter((id) => nodeIds.has(id)) }))
    .filter((b) => b.nodeIds.length > 0);
  const blockIds = new Set(state.bp.blocks.map((b) => b.id));
  state.bp.monolits = (state.bp.monolits || [])
    .map((m) => Object.assign({}, m, {
      blockIds: (m.blockIds || []).filter((id) => blockIds.has(id)),
      nodeIds: (m.nodeIds || []).filter((id) => nodeIds.has(id)),
    }))
    .filter((m) => m.blockIds.length > 0 || m.nodeIds.length > 0);
}

export function normalizeBP(bp) {
  const base = emptyBlueprint();
  const src = bp && typeof bp === 'object' ? bp : {};
  const nodes = Array.isArray(src.nodes) ? src.nodes.filter((n) => n && n.id && n.type) : [];
  for (const n of nodes) {
    if (!n.params || typeof n.params !== 'object') n.params = {};
    if (typeof n.x !== 'number' || !Number.isFinite(n.x)) n.x = 80;
    if (typeof n.y !== 'number' || !Number.isFinite(n.y)) n.y = 60;
    if (!n.title) n.title = (catalog[n.type] && catalog[n.type].label) || n.type;
  }
  const nodeIdSet = new Set(nodes.map((n) => n.id));

  const blocks = Array.isArray(src.blocks)
    ? src.blocks
      .filter((b) => b && b.id)
      .map((b) => ({
        id: String(b.id),
        title: typeof b.title === 'string' && b.title.trim() ? b.title : 'Block',
        description: typeof b.description === 'string' ? b.description : '',
        nodeIds: Array.from(new Set((Array.isArray(b.nodeIds) ? b.nodeIds : []).map(String).filter((id) => nodeIdSet.has(id)))),
      }))
      .filter((b) => b.nodeIds.length > 0)
    : [];
  const blockIdSet = new Set(blocks.map((b) => b.id));

  const monolits = Array.isArray(src.monolits)
    ? src.monolits
      .filter((m) => m && m.id)
      .map((m) => ({
        id: String(m.id),
        title: typeof m.title === 'string' && m.title.trim() ? m.title : 'Monolit',
        description: typeof m.description === 'string' ? m.description : '',
        blockIds: Array.from(new Set((Array.isArray(m.blockIds) ? m.blockIds : []).map(String).filter((id) => blockIdSet.has(id)))),
        nodeIds: Array.from(new Set((Array.isArray(m.nodeIds) ? m.nodeIds : []).map(String).filter((id) => nodeIdSet.has(id)))),
      }))
      .filter((m) => m.blockIds.length > 0 || m.nodeIds.length > 0)
    : [];

  return {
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
    nodes,
    edges: Array.isArray(src.edges)
      ? src.edges.filter((e) => e && e.from && e.to).map((e) => ({
        id: e.id || uid('e'),
        from: String(e.from),
        to: String(e.to),
        port: e.port || 'out',
      }))
      : [],
    blocks,
    monolits,
  };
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
  if (state.history.length > MAX_HISTORY) state.history.shift();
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
