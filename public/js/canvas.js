/**
 * Visual flow canvas supporting the 3-tier hierarchy:
 *   - Bricks (atomic action nodes)
 *   - Blocks (grouped bricks with description, auto horizontal-center alignment, savable as palette templates)
 *   - Monolits (flow-level groups of bricks & blocks with flow description & shared horizontal-center alignment)
 *
 * Includes marquee multi-selection, group dragging, selectable/deletable Bezier
 * connections with inline ✕ button, drag-and-drop for both Bricks and Saved Blocks,
 * zoom & pan, and auto-expanding canvas bounds.
 */
import {
  $, $$, catalog, state, uid, getNode, getBlock, getMonolit,
  findBlockForNode, getMonolitAllNodeIds, slug, pushHistory, saveDraft,
  pruneContainers, selectedNodeIds, selectedBlockIds, selectedMonolitId,
  isNodeSelected, isBlockSelected, setSelectedNodes, setSelectedBlocks,
  setSelection, setSelectedMonolit, setSelectedEdge, clearSelection,
} from './state.js';
import { validateLocal, computeExecutionPlan, edgePort } from './graph.js';

const BRICK_WIDTH = 242;
const BRICK_VERTICAL_GAP = 42;
const MONOLIT_UNIT_GAP = 44;
const SVG_NS = 'http://www.w3.org/2000/svg';

let callbacks = {
  onSelectChange: () => {},
  onGraphChange: () => {},
  onTestBlock: () => {},
};

export function setCanvasCallbacks(cb) {
  callbacks = Object.assign(callbacks, cb);
}

export function makeNode(type, x, y) {
  const meta = catalog[type] || { label: type, params: [] };
  const params = {};
  for (const p of meta.params || []) {
    params[p.key] = p.default !== undefined ? p.default : (p.type === 'bool' ? false : '');
  }
  return { id: uid('n'), type, title: meta.label, x: Math.round(x), y: Math.round(y), params };
}

export function addNodeOfType(type, pos = null) {
  const wrapEl = $('#canvas-wrap');
  const z = state.zoom || 1;
  let x;
  let y;
  if (pos && typeof pos.x === 'number' && typeof pos.y === 'number') {
    x = pos.x;
    y = pos.y;
  } else {
    const cx = (wrapEl.scrollLeft + wrapEl.clientWidth / 2) / z;
    const cy = (wrapEl.scrollTop + wrapEl.clientHeight / 2) / z;
    x = cx - BRICK_WIDTH / 2 + (Math.random() * 44 - 22);
    y = cy - 60 + (Math.random() * 44 - 22);
  }
  const n = makeNode(type, Math.max(20, x), Math.max(20, y));
  state.bp.nodes.push(n);
  setSelectedNodes([n.id]);
  pushHistory();
  renderNodes();
  callbacks.onGraphChange();
  callbacks.onSelectChange(true);
  saveDraft();
  return n;
}

/* ------------------------------------------- Horizontal Center Alignment */
function measureBrickSize(nodeId) {
  const el = $('.node[data-id="' + nodeId + '"]');
  return {
    w: (el && el.offsetWidth) || BRICK_WIDTH,
    h: (el && el.offsetHeight) || 96,
  };
}

/**
 * Align a set of bricks so all share the same horizontal center axis,
 * and optionally space them evenly vertically (uniform gap between bricks).
 */
export function alignNodesHorizontalCenter(nodeIds, { minCenterX = 160, spaceEvenly = false } = {}) {
  const nodes = (nodeIds || []).map(getNode).filter(Boolean);
  if (!nodes.length) return null;
  let sumCx = 0;
  for (const n of nodes) {
    const { w } = measureBrickSize(n.id);
    sumCx += n.x + w / 2;
  }
  const targetCenterX = Math.max(minCenterX, Math.round(sumCx / nodes.length));

  nodes.sort((a, b) => a.y - b.y);
  for (const n of nodes) {
    const { w } = measureBrickSize(n.id);
    n.x = Math.max(24, Math.round(targetCenterX - w / 2));
  }
  if (spaceEvenly) {
    spaceNodesVerticalEvenly(nodes.map((n) => n.id));
  }
  return targetCenterX;
}

/**
 * Space a set of bricks evenly vertically in top-to-bottom order with a uniform
 * gap (`BRICK_VERTICAL_GAP`) between consecutive bricks.
 */
export function spaceNodesVerticalEvenly(nodeIds, { gap = BRICK_VERTICAL_GAP, minTopY = 72 } = {}) {
  const nodes = (nodeIds || []).map(getNode).filter(Boolean);
  if (nodes.length < 2) return;
  nodes.sort((a, b) => a.y - b.y);
  let cursorY = Math.max(minTopY, Math.round(nodes[0].y));
  for (const n of nodes) {
    n.y = Math.round(cursorY);
    const { h } = measureBrickSize(n.id);
    cursorY += h + gap;
  }
}

/**
 * Space all bricks inside every nested Block evenly vertically, and space all
 * top-level units (Blocks and standalone Bricks) inside a Monolit evenly vertically.
 */
export function spaceMonolitVerticalEvenly(monolit, { brickGap = BRICK_VERTICAL_GAP, unitGap = MONOLIT_UNIT_GAP, minTopY = 96 } = {}) {
  if (!monolit) return;
  const units = [];
  const inBlockNodeIds = new Set();

  for (const bid of monolit.blockIds || []) {
    const b = getBlock(bid);
    if (!b || !b.nodeIds.length) continue;
    const bNodes = b.nodeIds.map(getNode).filter(Boolean).sort((a, c) => a.y - c.y);
    if (!bNodes.length) continue;
    for (const bn of bNodes) inBlockNodeIds.add(bn.id);

    // Space bricks evenly inside each nested Block
    let innerY = Math.round(bNodes[0].y);
    for (const bn of bNodes) {
      bn.y = innerY;
      innerY += measureBrickSize(bn.id).h + brickGap;
    }
    const headerH = b.description && b.description.trim() ? 66 : 48;
    const padBottom = 20;
    const firstTop = bNodes[0].y;
    const last = bNodes[bNodes.length - 1];
    const lastBottom = last.y + measureBrickSize(last.id).h;
    const visualTop = firstTop - headerH;
    const visualHeight = (lastBottom - firstTop) + headerH + padBottom;
    units.push({ kind: 'block', visualTop, visualHeight, nodes: bNodes });
  }

  for (const nid of monolit.nodeIds || []) {
    if (inBlockNodeIds.has(nid)) continue;
    const n = getNode(nid);
    if (!n) continue;
    const { h } = measureBrickSize(n.id);
    units.push({ kind: 'brick', visualTop: n.y, visualHeight: h, nodes: [n] });
  }

  if (!units.length) return;
  units.sort((a, b) => a.visualTop - b.visualTop);

  let cursorTop = Math.max(minTopY, Math.round(units[0].visualTop));
  for (const u of units) {
    const deltaY = Math.round(cursorTop - u.visualTop);
    if (deltaY !== 0) {
      for (const n of u.nodes) n.y += deltaY;
    }
    cursorTop += u.visualHeight + unitGap;
  }
}

/**
 * Align all bricks and nested blocks inside a Monolit to a single shared
 * horizontal center axis, and space all internal bricks & top-level units
 * evenly vertically.
 */
export function alignMonolitHorizontalCenter(monolit, { spaceEvenly = true } = {}) {
  if (!monolit) return null;
  const allIds = getMonolitAllNodeIds(monolit);
  const allNodes = allIds.map(getNode).filter(Boolean);
  if (!allNodes.length) return null;

  let sumCx = 0;
  for (const n of allNodes) {
    const { w } = measureBrickSize(n.id);
    sumCx += n.x + w / 2;
  }
  const targetCenterX = Math.max(200, Math.round(sumCx / allNodes.length));

  for (const n of allNodes) {
    const { w } = measureBrickSize(n.id);
    n.x = Math.max(48, Math.round(targetCenterX - w / 2));
  }

  if (spaceEvenly) {
    spaceMonolitVerticalEvenly(monolit);
  }
  return targetCenterX;
}

/* ------------------------------------------- Grouping: Blocks & Monolits */
export function groupBricksIntoBlock(nodeIds, { title = '', description = '' } = {}) {
  const uniq = Array.from(new Set((nodeIds || []).filter((id) => Boolean(getNode(id)))));
  if (uniq.length < 2) return null;

  // Remove these bricks from any existing block so each brick belongs to at most 1 block
  const idSet = new Set(uniq);
  for (const b of state.bp.blocks || []) {
    b.nodeIds = (b.nodeIds || []).filter((id) => !idSet.has(id));
  }
  pruneContainers();

  // Align horizontal centers AND space evenly vertically
  alignNodesHorizontalCenter(uniq, { minCenterX: 165, spaceEvenly: true });

  const block = {
    id: uid('blk'),
    title: title || ('Block ' + ((state.bp.blocks || []).length + 1)),
    description: description || '',
    nodeIds: uniq,
  };
  state.bp.blocks.push(block);
  setSelectedBlocks([block.id]);
  pushHistory();
  renderNodes();
  callbacks.onGraphChange();
  callbacks.onSelectChange(true);
  saveDraft();
  return block;
}

export function ungroupBlock(blockId) {
  const b = getBlock(blockId);
  if (!b) return;
  const memberNodes = (b.nodeIds || []).slice();
  state.bp.blocks = (state.bp.blocks || []).filter((x) => x.id !== blockId);
  for (const m of state.bp.monolits || []) {
    if ((m.blockIds || []).includes(blockId)) {
      m.blockIds = m.blockIds.filter((id) => id !== blockId);
      // Keep former block's bricks inside the parent monolit
      m.nodeIds = Array.from(new Set((m.nodeIds || []).concat(memberNodes)));
    }
  }
  pruneContainers();
  setSelectedNodes(memberNodes);
  pushHistory();
  renderNodes();
  callbacks.onGraphChange();
  callbacks.onSelectChange(true);
  saveDraft();
}

export function deleteBlock(blockId, { deleteBricks = false } = {}) {
  const b = getBlock(blockId);
  if (!b) return;
  const memberNodes = (b.nodeIds || []).slice();
  state.bp.blocks = (state.bp.blocks || []).filter((x) => x.id !== blockId);
  for (const m of state.bp.monolits || []) {
    m.blockIds = (m.blockIds || []).filter((id) => id !== blockId);
  }
  if (deleteBricks && memberNodes.length) {
    const delSet = new Set(memberNodes);
    state.bp.nodes = state.bp.nodes.filter((n) => !delSet.has(n.id));
    state.bp.edges = state.bp.edges.filter((e) => !delSet.has(e.from) && !delSet.has(e.to));
    for (const id of delSet) delete state.nodeStatus[id];
  }
  pruneContainers();
  clearSelection();
  pushHistory();
  renderNodes();
  callbacks.onGraphChange();
  callbacks.onSelectChange(false);
  saveDraft();
}

export function groupIntoMonolit({ nodeIds = [], blockIds = [], title = '', description = '' } = {}) {
  const chosenBlockIds = new Set((blockIds || []).filter((id) => Boolean(getBlock(id))));
  const chosenNodeIds = new Set((nodeIds || []).filter((id) => Boolean(getNode(id))));

  // If any selected brick belongs to an existing Block, include that whole Block cleanly
  for (const nid of Array.from(chosenNodeIds)) {
    const parentBlk = findBlockForNode(nid);
    if (parentBlk) {
      chosenBlockIds.add(parentBlk.id);
      chosenNodeIds.delete(nid);
    }
  }
  // Remove any nodeId already inside one of chosenBlockIds
  for (const bid of chosenBlockIds) {
    const b = getBlock(bid);
    if (b) {
      for (const nid of b.nodeIds || []) chosenNodeIds.delete(nid);
    }
  }

  const totalUnits = chosenBlockIds.size + chosenNodeIds.size;
  if (totalUnits < 2 && !(chosenBlockIds.size === 1 && chosenNodeIds.size === 0 && (getBlock(Array.from(chosenBlockIds)[0])?.nodeIds?.length || 0) >= 2)) {
    return null;
  }

  // Detach from any previous monolits
  for (const m of state.bp.monolits || []) {
    m.blockIds = (m.blockIds || []).filter((id) => !chosenBlockIds.has(id));
    m.nodeIds = (m.nodeIds || []).filter((id) => !chosenNodeIds.has(id));
  }
  pruneContainers();

  const monolit = {
    id: uid('mon'),
    title: title || ('Monolit ' + ((state.bp.monolits || []).length + 1)),
    description: description || '',
    blockIds: Array.from(chosenBlockIds),
    nodeIds: Array.from(chosenNodeIds),
  };

  alignMonolitHorizontalCenter(monolit);

  state.bp.monolits.push(monolit);
  setSelectedMonolit(monolit.id);
  pushHistory();
  renderNodes();
  callbacks.onGraphChange();
  callbacks.onSelectChange(true);
  saveDraft();
  return monolit;
}

export function ungroupMonolit(monolitId) {
  const m = getMonolit(monolitId);
  if (!m) return;
  const bIds = (m.blockIds || []).slice();
  const nIds = (m.nodeIds || []).slice();
  state.bp.monolits = (state.bp.monolits || []).filter((x) => x.id !== monolitId);
  setSelection({ nodeIds: nIds, blockIds: bIds });
  pushHistory();
  renderNodes();
  callbacks.onGraphChange();
  callbacks.onSelectChange(true);
  saveDraft();
}

export function deleteMonolit(monolitId, { deleteContents = false } = {}) {
  const m = getMonolit(monolitId);
  if (!m) return;
  const allNodeIds = getMonolitAllNodeIds(m);
  const bIds = new Set(m.blockIds || []);
  state.bp.monolits = (state.bp.monolits || []).filter((x) => x.id !== monolitId);
  if (deleteContents) {
    state.bp.blocks = (state.bp.blocks || []).filter((b) => !bIds.has(b.id));
    const delSet = new Set(allNodeIds);
    state.bp.nodes = state.bp.nodes.filter((n) => !delSet.has(n.id));
    state.bp.edges = state.bp.edges.filter((e) => !delSet.has(e.from) && !delSet.has(e.to));
    for (const id of delSet) delete state.nodeStatus[id];
  }
  pruneContainers();
  clearSelection();
  pushHistory();
  renderNodes();
  callbacks.onGraphChange();
  callbacks.onSelectChange(false);
  saveDraft();
}

/* ------------------------------------------- Saved Block Templates */
export function buildBlockTemplateFromBlock(blockId) {
  const b = getBlock(blockId);
  if (!b) return null;
  const memberNodes = (b.nodeIds || []).map(getNode).filter(Boolean);
  if (!memberNodes.length) return null;
  const minX = Math.min(...memberNodes.map((n) => n.x));
  const minY = Math.min(...memberNodes.map((n) => n.y));
  const idSet = new Set(memberNodes.map((n) => n.id));
  const tplNodes = memberNodes
    .slice()
    .sort((a, c) => a.y - c.y)
    .map((n) => ({
      id: n.id,
      type: n.type,
      title: n.title || '',
      dx: Math.round(n.x - minX),
      dy: Math.round(n.y - minY),
      params: JSON.parse(JSON.stringify(n.params || {})),
    }));
  const tplEdges = state.bp.edges
    .filter((e) => idSet.has(e.from) && idSet.has(e.to))
    .map((e) => ({ id: e.id, from: e.from, to: e.to, port: edgePort(e) }));
  return {
    title: b.title || 'Saved Block',
    description: b.description || '',
    nodes: tplNodes,
    edges: tplEdges,
  };
}

export function instantiateBlockTemplate(template, pos = null) {
  if (!template || !Array.isArray(template.nodes) || !template.nodes.length) return null;
  const wrapEl = $('#canvas-wrap');
  const z = state.zoom || 1;
  const baseX = pos && typeof pos.x === 'number'
    ? Math.max(40, Math.round(pos.x))
    : Math.max(40, Math.round((wrapEl.scrollLeft + wrapEl.clientWidth / 2) / z - BRICK_WIDTH / 2));
  const baseY = pos && typeof pos.y === 'number'
    ? Math.max(70, Math.round(pos.y))
    : Math.max(70, Math.round((wrapEl.scrollTop + wrapEl.clientHeight / 2) / z - 80));

  const idMap = new Map();
  const newNodeIds = [];
  for (const tn of template.nodes) {
    const nid = uid('n');
    idMap.set(tn.id, nid);
    newNodeIds.push(nid);
    state.bp.nodes.push({
      id: nid,
      type: tn.type,
      title: tn.title || (catalog[tn.type] && catalog[tn.type].label) || tn.type,
      x: Math.max(24, Math.round(baseX + (Number(tn.dx) || 0))),
      y: Math.max(60, Math.round(baseY + (Number(tn.dy) || 0))),
      params: JSON.parse(JSON.stringify(tn.params || {})),
    });
  }
  for (const te of template.edges || []) {
    const from = idMap.get(te.from);
    const to = idMap.get(te.to);
    if (from && to) state.bp.edges.push({ id: uid('e'), from, to, port: edgePort(te) });
  }

  alignNodesHorizontalCenter(newNodeIds, { minCenterX: Math.max(165, baseX + BRICK_WIDTH / 2), spaceEvenly: true });

  const block = {
    id: uid('blk'),
    title: template.title || 'Block',
    description: template.description || '',
    nodeIds: newNodeIds,
  };
  state.bp.blocks.push(block);
  setSelectedBlocks([block.id]);
  pushHistory();
  renderNodes();
  callbacks.onGraphChange();
  callbacks.onSelectChange(true);
  saveDraft();
  return block;
}

/* ------------------------------------------- Copy / Paste / Duplicate */
let clipboard = null;
let lastHoverCanvasPos = null;
let pasteCount = 0;

export function copySelectedNodes() {
  const ids = selectedNodeIds();
  if (!ids.length) return 0;
  const idSet = new Set(ids);
  const nodes = ids.map(getNode).filter(Boolean).map((n) => JSON.parse(JSON.stringify(n)));
  const edges = state.bp.edges
    .filter((e) => idSet.has(e.from) && idSet.has(e.to))
    .map((e) => JSON.parse(JSON.stringify(e)));
  clipboard = { nodes, edges };
  pasteCount = 0;
  return nodes.length;
}

export function pasteClipboardNodes() {
  if (!clipboard || !clipboard.nodes.length) return [];
  pasteCount++;
  const minX = Math.min(...clipboard.nodes.map((n) => n.x));
  const minY = Math.min(...clipboard.nodes.map((n) => n.y));
  const useCursor = Boolean(lastHoverCanvasPos);
  const offsetX = useCursor ? (lastHoverCanvasPos.x - BRICK_WIDTH / 2 - minX + (pasteCount - 1) * 24) : pasteCount * 44;
  const offsetY = useCursor ? (lastHoverCanvasPos.y - 36 - minY + (pasteCount - 1) * 24) : pasteCount * 44;

  const idMap = new Map();
  const created = [];
  for (const orig of clipboard.nodes) {
    const copy = {
      id: uid('n'),
      type: orig.type,
      title: orig.title || orig.type,
      x: Math.max(0, Math.round(orig.x + offsetX)),
      y: Math.max(0, Math.round(orig.y + offsetY)),
      params: JSON.parse(JSON.stringify(orig.params || {})),
    };
    idMap.set(orig.id, copy.id);
    state.bp.nodes.push(copy);
    created.push(copy);
  }
  for (const e of clipboard.edges) {
    if (idMap.has(e.from) && idMap.has(e.to)) {
      state.bp.edges.push({ id: uid('e'), from: idMap.get(e.from), to: idMap.get(e.to), port: edgePort(e) });
    }
  }
  setSelectedNodes(created.map((c) => c.id));
  pushHistory();
  renderNodes();
  callbacks.onGraphChange();
  callbacks.onSelectChange(true);
  saveDraft();
  return created;
}

export function duplicateNode(id) {
  return duplicateNodes([id]);
}

export function duplicateNodes(ids) {
  const idList = Array.from(new Set((ids || []).filter(Boolean)));
  if (!idList.length) return [];
  const idMap = new Map();
  const copies = [];
  for (const id of idList) {
    const orig = getNode(id);
    if (!orig) continue;
    const copy = {
      id: uid('n'),
      type: orig.type,
      title: (orig.title || orig.type) + (idList.length === 1 ? ' (copy)' : ''),
      x: Math.round(orig.x + 44),
      y: Math.round(orig.y + 44),
      params: JSON.parse(JSON.stringify(orig.params || {})),
    };
    idMap.set(orig.id, copy.id);
    state.bp.nodes.push(copy);
    copies.push(copy);
  }
  if (copies.length > 1) {
    for (const e of state.bp.edges.slice()) {
      if (idMap.has(e.from) && idMap.has(e.to)) {
        state.bp.edges.push({ id: uid('e'), from: idMap.get(e.from), to: idMap.get(e.to), port: edgePort(e) });
      }
    }
  }
  if (copies.length) {
    setSelectedNodes(copies.map((c) => c.id));
    pushHistory();
    renderNodes();
    callbacks.onGraphChange();
    callbacks.onSelectChange(true);
    saveDraft();
  }
  return copies;
}

export function deleteNode(id) {
  deleteNodes([id]);
}

export function deleteNodes(ids) {
  const toDelete = new Set((ids || []).filter(Boolean));
  if (!toDelete.size) return;
  state.bp.nodes = state.bp.nodes.filter((n) => !toDelete.has(n.id));
  state.bp.edges = state.bp.edges.filter((e) => !toDelete.has(e.from) && !toDelete.has(e.to));
  for (const id of toDelete) delete state.nodeStatus[id];
  pruneContainers();
  const remaining = selectedNodeIds().filter((id) => !toDelete.has(id));
  if (remaining.length) setSelectedNodes(remaining);
  else clearSelection();
  pushHistory();
  renderNodes();
  callbacks.onGraphChange();
  callbacks.onSelectChange(false);
  saveDraft();
}

export function deleteEdge(id) {
  state.bp.edges = state.bp.edges.filter((e) => e.id !== id);
  if (state.sel.edgeId === id) clearSelection();
  pushHistory();
  renderEdges();
  callbacks.onGraphChange();
  callbacks.onSelectChange(false);
  saveDraft();
}

export function addEdge(from, to, port = 'out') {
  if (from === to) return;
  const p = port || 'out';
  if (p !== 'out') {
    state.bp.edges = state.bp.edges.filter((e) => !(e.from === from && edgePort(e) === p));
  } else if (state.bp.edges.some((e) => e.from === from && e.to === to && edgePort(e) === 'out')) {
    return;
  }
  state.bp.edges.push({ id: uid('e'), from, to, port: p });
  pushHistory();
  renderEdges();
  callbacks.onGraphChange();
  callbacks.onSelectChange(false);
  saveDraft();
}

export function syncSelectionClasses() {
  const nSet = new Set(selectedNodeIds());
  const bSet = new Set(selectedBlockIds());
  const mId = selectedMonolitId();
  for (const el of $$('.node')) el.classList.toggle('selected', nSet.has(el.dataset.id));
  for (const el of $$('.block-frame')) el.classList.toggle('selected', bSet.has(el.dataset.blockId));
  for (const el of $$('.monolit-frame')) el.classList.toggle('selected', el.dataset.monolitId === mId);
}

export function selectNode(id, { switchTab = true, toggle = false } = {}) {
  if (toggle) {
    const curN = selectedNodeIds();
    const curB = selectedBlockIds();
    const nextN = curN.includes(id) ? curN.filter((x) => x !== id) : curN.concat(id);
    setSelection({ nodeIds: nextN, blockIds: curB });
  } else {
    setSelectedNodes([id]);
  }
  syncSelectionClasses();
  renderEdges();
  callbacks.onSelectChange(switchTab);
}

export function selectBlock(id, { switchTab = true, toggle = false } = {}) {
  if (toggle) {
    const curN = selectedNodeIds();
    const curB = selectedBlockIds();
    const nextB = curB.includes(id) ? curB.filter((x) => x !== id) : curB.concat(id);
    setSelection({ nodeIds: curN, blockIds: nextB });
  } else {
    setSelectedBlocks([id]);
  }
  syncSelectionClasses();
  renderEdges();
  callbacks.onSelectChange(switchTab);
}

export function selectMonolit(id, { switchTab = true } = {}) {
  setSelectedMonolit(id);
  syncSelectionClasses();
  renderEdges();
  callbacks.onSelectChange(switchTab);
}

export function selectNodes(ids, { switchTab = true } = {}) {
  setSelectedNodes(ids);
  syncSelectionClasses();
  renderEdges();
  callbacks.onSelectChange(switchTab);
}

export function selectEdge(id) {
  setSelectedEdge(id);
  syncSelectionClasses();
  renderEdges();
  callbacks.onSelectChange(true);
}

export function scrollToNode(id) {
  const n = getNode(id);
  if (!n) return;
  const wrapEl = $('#canvas-wrap');
  const z = state.zoom || 1;
  wrapEl.scrollTo({
    left: Math.max(0, n.x * z - wrapEl.clientWidth / 2 + 120 * z),
    top: Math.max(0, n.y * z - wrapEl.clientHeight / 2 + 60 * z),
    behavior: 'smooth',
  });
}

/* ----------------------------------------------------------- Zoom & Pan */
export function setZoom(nextZoom) {
  const z = Math.max(0.35, Math.min(1.6, Math.round(nextZoom * 100) / 100));
  state.zoom = z;
  const canvas = $('#canvas');
  if (canvas) {
    canvas.style.transform = `scale(${z})`;
    canvas.style.transformOrigin = '0 0';
  }
  const label = $('#zoom-level');
  if (label) label.textContent = Math.round(z * 100) + '%';
  updateCanvasBounds();
}

export function fitToView() {
  if (!state.bp.nodes.length) { setZoom(1); return; }
  const wrapEl = $('#canvas-wrap');
  let minX = Infinity, minY = Infinity, maxX = 0, maxY = 0;
  for (const n of state.bp.nodes) {
    minX = Math.min(minX, n.x - 60);
    minY = Math.min(minY, n.y - 90);
    maxX = Math.max(maxX, n.x + 300);
    maxY = Math.max(maxY, n.y + 180);
  }
  const w = Math.max(300, maxX - minX + 120);
  const h = Math.max(300, maxY - minY + 120);
  const z = Math.min(1, Math.max(0.4, Math.min(wrapEl.clientWidth / w, wrapEl.clientHeight / h)));
  setZoom(z);
  wrapEl.scrollTo({ left: Math.max(0, (minX - 40) * z), top: Math.max(0, (minY - 40) * z), behavior: 'smooth' });
}

function updateCanvasBounds() {
  const canvas = $('#canvas');
  const svg = $('#edges');
  if (!canvas || !svg) return;
  let maxX = 3600;
  let maxY = 2600;
  for (const n of state.bp.nodes) {
    maxX = Math.max(maxX, n.x + 650);
    maxY = Math.max(maxY, n.y + 550);
  }
  canvas.style.width = maxX + 'px';
  canvas.style.height = maxY + 'px';
  svg.setAttribute('width', String(maxX));
  svg.setAttribute('height', String(maxY));
}

/* ------------------------------------------- Container Frame Rendering */
function computeBlockBounds(block) {
  const members = (block.nodeIds || []).map(getNode).filter(Boolean);
  if (!members.length) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of members) {
    const { w, h } = measureBrickSize(n.id);
    minX = Math.min(minX, n.x);
    minY = Math.min(minY, n.y);
    maxX = Math.max(maxX, n.x + w);
    maxY = Math.max(maxY, n.y + h);
  }
  const padX = 22;
  const headerH = block.description && block.description.trim() ? 66 : 48;
  const padBottom = 20;
  return {
    x: Math.max(8, Math.round(minX - padX)),
    y: Math.max(8, Math.round(minY - headerH)),
    w: Math.round((maxX - minX) + padX * 2),
    h: Math.round((maxY - minY) + headerH + padBottom),
  };
}

function computeMonolitBounds(monolit) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const coveredNodes = new Set();
  for (const bid of monolit.blockIds || []) {
    const b = getBlock(bid);
    if (!b) continue;
    for (const nid of b.nodeIds || []) coveredNodes.add(nid);
    const bb = computeBlockBounds(b);
    if (!bb) continue;
    minX = Math.min(minX, bb.x);
    minY = Math.min(minY, bb.y);
    maxX = Math.max(maxX, bb.x + bb.w);
    maxY = Math.max(maxY, bb.y + bb.h);
  }
  for (const nid of monolit.nodeIds || []) {
    if (coveredNodes.has(nid)) continue;
    const n = getNode(nid);
    if (!n) continue;
    const { w, h } = measureBrickSize(n.id);
    minX = Math.min(minX, n.x);
    minY = Math.min(minY, n.y);
    maxX = Math.max(maxX, n.x + w);
    maxY = Math.max(maxY, n.y + h);
  }
  if (!Number.isFinite(minX)) return null;
  const padX = 28;
  const headerH = monolit.description && monolit.description.trim() ? 84 : 56;
  const padBottom = 26;
  return {
    x: Math.max(4, Math.round(minX - padX)),
    y: Math.max(4, Math.round(minY - headerH)),
    w: Math.round((maxX - minX) + padX * 2),
    h: Math.round((maxY - minY) + headerH + padBottom),
  };
}

export function renderContainers() {
  const blocksWrap = $('#blocks');
  const monolitsWrap = $('#monolits');
  if (!blocksWrap || !monolitsWrap) return;
  blocksWrap.innerHTML = '';
  monolitsWrap.innerHTML = '';

  for (const b of state.bp.blocks || []) {
    const rect = computeBlockBounds(b);
    if (!rect) continue;
    const frame = document.createElement('div');
    frame.className = 'block-frame' + (isBlockSelected(b.id) ? ' selected' : '');
    frame.dataset.blockId = b.id;
    frame.style.left = rect.x + 'px';
    frame.style.top = rect.y + 'px';
    frame.style.width = rect.w + 'px';
    frame.style.height = rect.h + 'px';

    const head = document.createElement('div');
    head.className = 'block-head';
    head.title = 'Click to select Block · Drag to move all bricks inside · Shift+Click to multi-select for Monolit';

    const topRow = document.createElement('div');
    topRow.className = 'container-head-row';
    const tag = document.createElement('span');
    tag.className = 'container-pill pill-block';
    tag.textContent = 'BLOCK';
    const title = document.createElement('span');
    title.className = 'container-title';
    title.textContent = b.title || 'Block';
    const count = document.createElement('span');
    count.className = 'container-count';
    count.textContent = (b.nodeIds || []).length + ' bricks';
    topRow.append(tag, title, count);
    head.appendChild(topRow);

    if (b.description && b.description.trim()) {
      const desc = document.createElement('div');
      desc.className = 'container-desc';
      desc.textContent = b.description.trim();
      desc.title = b.description.trim();
      head.appendChild(desc);
    }

    frame.appendChild(head);
    blocksWrap.appendChild(frame);
  }

  for (const m of state.bp.monolits || []) {
    const rect = computeMonolitBounds(m);
    if (!rect) continue;
    const frame = document.createElement('div');
    frame.className = 'monolit-frame' + (selectedMonolitId() === m.id ? ' selected' : '');
    frame.dataset.monolitId = m.id;
    frame.style.left = rect.x + 'px';
    frame.style.top = rect.y + 'px';
    frame.style.width = rect.w + 'px';
    frame.style.height = rect.h + 'px';

    const head = document.createElement('div');
    head.className = 'monolit-head';
    head.title = 'Click to select Monolit · Drag to move entire flow group';

    const topRow = document.createElement('div');
    topRow.className = 'container-head-row';
    const tag = document.createElement('span');
    tag.className = 'container-pill pill-monolit';
    tag.textContent = 'MONOLIT';
    const title = document.createElement('span');
    title.className = 'container-title';
    title.textContent = m.title || 'Monolit';
    const count = document.createElement('span');
    count.className = 'container-count';
    const bCount = (m.blockIds || []).length;
    const totalBricks = getMonolitAllNodeIds(m).length;
    count.textContent = (bCount ? bCount + ' block' + (bCount === 1 ? '' : 's') + ' · ' : '') + totalBricks + ' bricks';
    topRow.append(tag, title, count);
    head.appendChild(topRow);

    if (m.description && m.description.trim()) {
      const desc = document.createElement('div');
      desc.className = 'container-desc monolit-desc';
      desc.textContent = m.description.trim();
      desc.title = m.description.trim();
      head.appendChild(desc);
    }

    frame.appendChild(head);
    monolitsWrap.appendChild(frame);
  }
}

/* ----------------------------------------------------------- Brick render */
export function renderNodes() {
  updateCanvasBounds();
  const wrap = $('#nodes');
  wrap.innerHTML = '';

  const validation = validateLocal(state.bp, catalog);
  state.validation = validation;
  const plan = computeExecutionPlan(state.bp);
  const bypassedOverIds = new Set(plan.bypassedOver.map((n) => n.id));

  for (const n of state.bp.nodes) {
    const meta = catalog[n.type] || { label: n.type, icon: '❓', category: 'Unknown', outputs: ['out'], params: [] };
    const isBypassed = Boolean(n.params && n.params.bypass);
    const isSkippedOver = !isBypassed && bypassedOverIds.has(n.id);
    const issues = validation.nodeIssues.get(n.id);

    const el = document.createElement('div');
    el.className = 'node cat-' + slug(meta.category) +
      (isNodeSelected(n.id) ? ' selected' : '') +
      (isBypassed ? ' is-bypassed' : '') +
      (isSkippedOver ? ' is-bypassed-over' : '');

    const st = state.nodeStatus[n.id];
    if (st) el.classList.add('st-' + st);
    el.dataset.id = n.id;
    el.style.left = n.x + 'px';
    el.style.top = n.y + 'px';

    const head = document.createElement('div');
    head.className = 'node-head';
    const icon = document.createElement('span');
    icon.className = 'node-icon';
    icon.textContent = meta.icon;
    const title = document.createElement('span');
    title.className = 'node-title';
    title.textContent = n.title || meta.label;
    title.title = n.title || meta.label;
    head.append(icon, title);

    if (isBypassed) {
      const badge = document.createElement('span');
      badge.className = 'node-badge badge-bypass';
      badge.textContent = '⤼ BYPASS';
      badge.title = 'Bypass enabled — brick skipped; bypass pointer active';
      head.appendChild(badge);
    } else if (issues && issues.errors.length) {
      const badge = document.createElement('span');
      badge.className = 'node-badge badge-err';
      badge.textContent = '!';
      badge.title = issues.errors.join('\n');
      head.appendChild(badge);
    } else if (issues && issues.warnings.length) {
      const badge = document.createElement('span');
      badge.className = 'node-badge badge-warn';
      badge.textContent = '⚠';
      badge.title = issues.warnings.join('\n');
      head.appendChild(badge);
    }

    const testBtn = document.createElement('button');
    testBtn.className = 'node-test-btn';
    testBtn.type = 'button';
    testBtn.textContent = 'Test';
    testBtn.title = 'Test this brick in the live browser';
    testBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      selectNode(n.id, { switchTab: true });
      callbacks.onTestBlock(n.id);
    });

    const dot = document.createElement('span');
    dot.className = 'node-dot';
    head.append(testBtn, dot);

    const body = document.createElement('div');
    body.className = 'node-params';
    for (const p of meta.params || []) {
      if (p.key === 'bypass') continue;
      const v = n.params[p.key];
      if (v === '' || v === undefined || v === null || v === false || (p.type === 'number' && Number(v) === 0)) continue;
      const line = document.createElement('div');
      line.className = 'node-param';
      const pk = document.createElement('span');
      pk.className = 'pk';
      pk.textContent = p.label + ':';
      const pv = document.createElement('span');
      pv.className = 'pv';
      const val = p.secret ? '••••••' : String(v);
      pv.textContent = val.length > 38 ? val.slice(0, 38) + '…' : val;
      line.append(pk, pv);
      body.appendChild(line);
    }

    const hin = document.createElement('div');
    hin.className = 'handle in';
    hin.title = 'Connection input';
    el.append(head, body, hin);

    const outputs = meta.outputs || ['out'];
    if (outputs.includes('true') && outputs.includes('false')) {
      const hTrue = document.createElement('div');
      hTrue.className = 'handle out port-true';
      hTrue.dataset.port = 'true';
      hTrue.textContent = 'T';
      hTrue.title = 'True branch — drag to next brick when condition passes';
      const hFalse = document.createElement('div');
      hFalse.className = 'handle out port-false';
      hFalse.dataset.port = 'false';
      hFalse.textContent = 'F';
      hFalse.title = 'False branch — drag to next brick when condition is false';
      el.append(hTrue, hFalse);
    } else {
      const hout = document.createElement('div');
      hout.className = 'handle out port-out';
      hout.dataset.port = 'out';
      hout.title = 'Drag to another brick to connect';
      el.appendChild(hout);
    }

    const herr = document.createElement('div');
    herr.className = 'handle out port-error';
    herr.dataset.port = 'error';
    herr.title = 'On error — drag to an error-recovery brick';
    el.appendChild(herr);

    if (isBypassed) {
      const hBypass = document.createElement('div');
      hBypass.className = 'handle out port-bypass';
      hBypass.dataset.port = 'bypass';
      hBypass.textContent = '⤼';
      hBypass.title = 'Bypass output pointer — drag to target brick to skip intermediate bricks';
      el.appendChild(hBypass);
    }

    wrap.appendChild(el);
  }

  renderContainers();
  renderEdges();
  renderHint();
  updateValidationBadge();
}

export function applyNodeStatus() {
  for (const el of $$('.node')) {
    el.classList.remove('st-running', 'st-passed', 'st-failed', 'st-skipped');
    const st = state.nodeStatus[el.dataset.id];
    if (st) el.classList.add('st-' + st);
  }
}

function renderHint() {
  $('#canvas-hint').classList.toggle('hidden', state.bp.nodes.length > 0);
}

function updateValidationBadge() {
  const btn = $('#btn-validate');
  if (!btn) return;
  const eCount = state.validation.errors.length;
  const wCount = state.validation.warnings.length;
  if (eCount > 0) {
    btn.textContent = '✕ ' + eCount + ' error' + (eCount === 1 ? '' : 's');
    btn.className = 'val-btn val-err';
  } else if (wCount > 0) {
    btn.textContent = '⚠ ' + wCount + ' warn';
    btn.className = 'val-btn val-warn';
  } else {
    btn.textContent = '✓ Valid';
    btn.className = 'val-btn val-ok';
  }
}

/* ----------------------------------------------------------- Edge geometry */
function handlePos(nodeId, port) {
  const el = $('.node[data-id="' + nodeId + '"]');
  const n = getNode(nodeId);
  if (!el || !n) return { x: 0, y: 0 };
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  if (port === 'in') return { x: n.x + w / 2, y: n.y };
  if (port === 'bypass') return { x: n.x + w, y: n.y + h / 2 };
  if (port === 'true') return { x: n.x + w * 0.34, y: n.y + h };
  if (port === 'false') return { x: n.x + w * 0.66, y: n.y + h };
  if (port === 'error') return { x: n.x + 16, y: n.y + h };
  return { x: n.x + w / 2, y: n.y + h };
}

function edgeControlPoints(a, b, port = 'out') {
  if (port === 'bypass') {
    const arc = Math.max(85, Math.min(240, Math.abs(b.y - a.y) * 0.32 + 70));
    const c1x = a.x + arc;
    const c1y = a.y;
    const c2x = b.x + (b.x <= a.x + 40 ? arc * 0.75 : -40);
    const c2y = b.y - Math.max(55, Math.min(130, Math.abs(b.y - a.y) * 0.25));
    return { c1x, c1y, c2x, c2y };
  }
  const dy = Math.max(44, Math.abs(b.y - a.y) / 2);
  return { c1x: a.x, c1y: a.y + dy, c2x: b.x, c2y: b.y - dy };
}

function edgePath(a, b, port = 'out') {
  const { c1x, c1y, c2x, c2y } = edgeControlPoints(a, b, port);
  return `M ${a.x} ${a.y} C ${c1x} ${c1y}, ${c2x} ${c2y}, ${b.x} ${b.y}`;
}

function edgeMidpoint(a, b, port = 'out') {
  const { c1x, c1y, c2x, c2y } = edgeControlPoints(a, b, port);
  return {
    x: 0.125 * a.x + 0.375 * c1x + 0.375 * c2x + 0.125 * b.x,
    y: 0.125 * a.y + 0.375 * c1y + 0.375 * c2y + 0.125 * b.y,
  };
}

const PORT_META = {
  out: { marker: 'url(#arrow)', label: '' },
  bypass: { marker: 'url(#arrow-bypass)', label: 'bypass' },
  true: { marker: 'url(#arrow-true)', label: 'true' },
  false: { marker: 'url(#arrow-false)', label: 'false' },
  error: { marker: 'url(#arrow-error)', label: 'on error' },
};

export function renderEdges() {
  const svg = $('#edges');
  $$('.edge, .edge-temp', svg).forEach((n) => n.remove());
  for (const e of state.bp.edges) {
    const port = edgePort(e);
    const fromNode = getNode(e.from);
    const inactive = port === 'bypass' && !(fromNode && fromNode.params && fromNode.params.bypass);
    const isSel = state.sel.edgeId === e.id;
    const a = handlePos(e.from, port);
    const b = handlePos(e.to, 'in');
    const d = edgePath(a, b, port);
    const mid = edgeMidpoint(a, b, port);
    const pm = PORT_META[port] || PORT_META.out;

    const g = document.createElementNS(SVG_NS, 'g');
    g.setAttribute(
      'class',
      'edge edge-port-' + port + (isSel ? ' selected' : '') + (inactive ? ' edge-inactive' : '')
    );
    g.dataset.id = e.id;

    const hit = document.createElementNS(SVG_NS, 'path');
    hit.setAttribute('d', d);
    hit.setAttribute('class', 'edge-hit');

    const line = document.createElementNS(SVG_NS, 'path');
    line.setAttribute('d', d);
    line.setAttribute('class', 'edge-line');
    line.setAttribute('marker-end', pm.marker);
    g.append(hit, line);

    if (pm.label && !isSel) {
      const txt = document.createElementNS(SVG_NS, 'text');
      txt.setAttribute('x', String(Math.round(mid.x)));
      txt.setAttribute('y', String(Math.round(mid.y - 6)));
      txt.setAttribute('class', 'edge-label edge-label-' + port);
      txt.textContent = inactive ? pm.label + ' (off)' : pm.label;
      g.appendChild(txt);
    }

    if (isSel) {
      const delG = document.createElementNS(SVG_NS, 'g');
      delG.setAttribute('class', 'edge-del-btn');
      delG.setAttribute('transform', `translate(${Math.round(mid.x)}, ${Math.round(mid.y)})`);
      delG.dataset.edgeId = e.id;

      const title = document.createElementNS(SVG_NS, 'title');
      title.textContent = 'Delete connection (or press Delete)';
      const circle = document.createElementNS(SVG_NS, 'circle');
      circle.setAttribute('r', '11');
      circle.setAttribute('class', 'edge-del-bg');
      const xTxt = document.createElementNS(SVG_NS, 'text');
      xTxt.setAttribute('class', 'edge-del-x');
      xTxt.setAttribute('text-anchor', 'middle');
      xTxt.setAttribute('dominant-baseline', 'central');
      xTxt.textContent = '✕';
      delG.append(title, circle, xTxt);
      g.appendChild(delG);
    }

    svg.appendChild(g);
  }
}

function clientToCanvas(cx, cy) {
  const wrapEl = $('#canvas-wrap');
  const rect = wrapEl.getBoundingClientRect();
  const z = state.zoom || 1;
  return {
    x: (cx - rect.left + wrapEl.scrollLeft) / z,
    y: (cy - rect.top + wrapEl.scrollTop) / z,
  };
}

/* ------------------------------------------------------- Canvas controls */
export function bindCanvas() {
  const wrapEl = $('#canvas-wrap');
  let spacePanning = false;

  document.addEventListener('keydown', (e) => {
    const tag = (e.target.tagName || '').toLowerCase();
    if (e.code === 'Space' && tag !== 'input' && tag !== 'textarea' && tag !== 'select') {
      spacePanning = true;
      wrapEl.classList.add('panning');
    }
  });
  document.addEventListener('keyup', (e) => {
    if (e.code === 'Space') {
      spacePanning = false;
      wrapEl.classList.remove('panning');
    }
  });

  wrapEl.addEventListener('wheel', (ev) => {
    if (!ev.ctrlKey && !ev.metaKey) return;
    ev.preventDefault();
    const delta = ev.deltaY < 0 ? 0.1 : -0.1;
    setZoom((state.zoom || 1) + delta);
  }, { passive: false });

  wrapEl.addEventListener('mousemove', (ev) => {
    lastHoverCanvasPos = clientToCanvas(ev.clientX, ev.clientY);
  });
  wrapEl.addEventListener('mouseleave', () => {
    lastHoverCanvasPos = null;
  });

  // Drag-and-drop from Palette: supports BOTH individual Bricks and Saved Blocks!
  let dropGhost = null;
  function clearDropGhost() {
    wrapEl.classList.remove('drag-over');
    if (dropGhost) {
      dropGhost.remove();
      dropGhost = null;
    }
  }

  wrapEl.addEventListener('dragover', (ev) => {
    const types = ev.dataTransfer && ev.dataTransfer.types ? Array.from(ev.dataTransfer.types) : [];
    const isTpl = types.includes('application/x-webflow-block-template');
    const isBrick = types.includes('application/x-webflow-block') || types.includes('text/plain');
    if (!isTpl && !isBrick) return;
    ev.preventDefault();
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'copy';
    wrapEl.classList.add('drag-over');
    const pt = clientToCanvas(ev.clientX, ev.clientY);
    if (!dropGhost) {
      dropGhost = document.createElement('div');
      dropGhost.className = 'drop-preview' + (isTpl ? ' drop-preview-block' : '');
      dropGhost.textContent = isTpl ? 'Drop saved Block here' : 'Drop brick here';
      $('#canvas').appendChild(dropGhost);
    }
    dropGhost.style.left = Math.max(0, Math.round(pt.x - BRICK_WIDTH / 2)) + 'px';
    dropGhost.style.top = Math.max(0, Math.round(pt.y - 36)) + 'px';
  });

  wrapEl.addEventListener('dragleave', (ev) => {
    if (!wrapEl.contains(ev.relatedTarget)) clearDropGhost();
  });

  wrapEl.addEventListener('drop', (ev) => {
    const tplId = ev.dataTransfer && ev.dataTransfer.getData('application/x-webflow-block-template');
    const brickType =
      (ev.dataTransfer && ev.dataTransfer.getData('application/x-webflow-block')) ||
      (ev.dataTransfer && ev.dataTransfer.getData('text/plain')) ||
      '';
    clearDropGhost();
    if (tplId) {
      const tpl = (state.blockTemplates || []).find((t) => t.id === tplId);
      if (tpl) {
        ev.preventDefault();
        const pt = clientToCanvas(ev.clientX, ev.clientY);
        instantiateBlockTemplate(tpl, {
          x: Math.max(24, Math.round(pt.x - BRICK_WIDTH / 2)),
          y: Math.max(70, Math.round(pt.y - 36)),
        });
      }
      return;
    }
    if (!brickType || !catalog[brickType]) return;
    ev.preventDefault();
    const pt = clientToCanvas(ev.clientX, ev.clientY);
    addNodeOfType(brickType, {
      x: Math.max(0, Math.round(pt.x - BRICK_WIDTH / 2)),
      y: Math.max(0, Math.round(pt.y - 36)),
    });
  });

  wrapEl.addEventListener('mousedown', (ev) => {
    if (ev.target.closest('#zoom-bar')) return;

    if (ev.button === 1 || (ev.button === 0 && spacePanning)) {
      ev.preventDefault();
      startCanvasPan(wrapEl, ev);
      return;
    }
    if (ev.button !== 0) return;

    // 1. Inline delete button on selected edge
    const edgeDel = ev.target.closest && ev.target.closest('g.edge-del-btn');
    if (edgeDel) {
      ev.preventDefault();
      ev.stopPropagation();
      deleteEdge(edgeDel.dataset.edgeId);
      return;
    }

    // 2. Brick output handle (drag-to-connect)
    const outHandle = ev.target.closest && ev.target.closest('.handle.out');
    const nodeEl = ev.target.closest && ev.target.closest('.node');
    if (outHandle && nodeEl) {
      ev.preventDefault();
      startConnect(nodeEl.dataset.id, outHandle.dataset.port || 'out', ev);
      return;
    }

    // 3. Brick card click / drag
    if (nodeEl) {
      if (ev.target.closest('input, button, select, textarea, a')) return;
      const nid = nodeEl.dataset.id;
      const multiKey = ev.shiftKey || ev.ctrlKey || ev.metaKey;
      if (multiKey) {
        selectNode(nid, { toggle: true });
        ev.preventDefault();
        if (isNodeSelected(nid)) startNodeGroupDrag(ev, selectedNodeIds());
        return;
      }
      if (!isNodeSelected(nid)) selectNode(nid);
      ev.preventDefault();
      startNodeGroupDrag(ev, selectedNodeIds(), nid);
      return;
    }

    // 4. Connection line click
    const edgeG = ev.target.closest && ev.target.closest('g.edge');
    if (edgeG) {
      selectEdge(edgeG.dataset.id);
      ev.preventDefault();
      return;
    }

    // 5. Block header click / drag (moves all member bricks together!)
    const blockHead = ev.target.closest && ev.target.closest('.block-head');
    if (blockHead) {
      const frame = blockHead.closest('.block-frame');
      const bid = frame && frame.dataset.blockId;
      if (bid) {
        const multiKey = ev.shiftKey || ev.ctrlKey || ev.metaKey;
        if (multiKey) {
          selectBlock(bid, { toggle: true });
        } else if (!isBlockSelected(bid)) {
          selectBlock(bid);
        }
        ev.preventDefault();
        const moveIds = new Set(selectedNodeIds());
        for (const sbId of selectedBlockIds()) {
          const b = getBlock(sbId);
          if (b) for (const nid of b.nodeIds || []) moveIds.add(nid);
        }
        startNodeGroupDrag(ev, Array.from(moveIds));
        return;
      }
    }

    // 6. Monolit header click / drag (moves entire monolit: nested blocks + bricks!)
    const monolitHead = ev.target.closest && ev.target.closest('.monolit-head');
    if (monolitHead) {
      const frame = monolitHead.closest('.monolit-frame');
      const mid = frame && frame.dataset.monolitId;
      if (mid) {
        selectMonolit(mid);
        ev.preventDefault();
        const m = getMonolit(mid);
        startNodeGroupDrag(ev, getMonolitAllNodeIds(m));
        return;
      }
    }

    // 7. Empty canvas drag -> marquee multi-selection
    ev.preventDefault();
    startMarqueeSelect(ev);
  });
}

function startMarqueeSelect(ev) {
  const canvas = $('#canvas');
  const start = clientToCanvas(ev.clientX, ev.clientY);
  const additive = ev.shiftKey || ev.ctrlKey || ev.metaKey;
  const baseNodes = additive ? selectedNodeIds().slice() : [];
  const baseBlocks = additive ? selectedBlockIds().slice() : [];

  const box = document.createElement('div');
  box.className = 'selection-box';
  box.style.display = 'none';
  canvas.appendChild(box);

  let dragging = false;

  const onMove = (e) => {
    const cur = clientToCanvas(e.clientX, e.clientY);
    const x1 = Math.min(start.x, cur.x);
    const y1 = Math.min(start.y, cur.y);
    const x2 = Math.max(start.x, cur.x);
    const y2 = Math.max(start.y, cur.y);
    const w = x2 - x1;
    const h = y2 - y1;

    if (!dragging && (w > 4 || h > 4)) {
      dragging = true;
      box.style.display = 'block';
    }
    if (!dragging) return;

    box.style.left = x1 + 'px';
    box.style.top = y1 + 'px';
    box.style.width = w + 'px';
    box.style.height = h + 'px';

    const hitNodes = [];
    for (const n of state.bp.nodes) {
      const { w: nw, h: nh } = measureBrickSize(n.id);
      if (n.x < x2 && (n.x + nw) > x1 && n.y < y2 && (n.y + nh) > y1) hitNodes.push(n.id);
    }

    setSelection({
      nodeIds: additive ? baseNodes.concat(hitNodes) : hitNodes,
      blockIds: additive ? baseBlocks : [],
    });
    syncSelectionClasses();
    renderEdges();
  };

  const onUp = () => {
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onUp);
    box.remove();
    if (!dragging) {
      if (!additive) {
        clearSelection();
        syncSelectionClasses();
        renderEdges();
      }
      callbacks.onSelectChange(false);
    } else {
      callbacks.onSelectChange(selectedNodeIds().length > 0 || selectedBlockIds().length > 0);
    }
  };

  document.addEventListener('mousemove', onMove);
  document.addEventListener('mouseup', onUp);
}

function startCanvasPan(wrapEl, ev) {
  const startX = ev.clientX;
  const startY = ev.clientY;
  const origLeft = wrapEl.scrollLeft;
  const origTop = wrapEl.scrollTop;
  const onMove = (e) => {
    wrapEl.scrollLeft = origLeft - (e.clientX - startX);
    wrapEl.scrollTop = origTop - (e.clientY - startY);
  };
  const onUp = () => {
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onUp);
  };
  document.addEventListener('mousemove', onMove);
  document.addEventListener('mouseup', onUp);
}

function startNodeGroupDrag(ev, nodeIds, clickedSingleNodeId = null) {
  const uniq = Array.from(new Set((nodeIds || []).filter(Boolean)));
  if (!uniq.length) return;
  const items = [];
  let minOrigX = Infinity;
  let minOrigY = Infinity;
  for (const id of uniq) {
    const n = getNode(id);
    const el = $('.node[data-id="' + id + '"]');
    if (!n || !el) continue;
    items.push({ n, el, origX: n.x, origY: n.y });
    minOrigX = Math.min(minOrigX, n.x);
    minOrigY = Math.min(minOrigY, n.y);
  }
  if (!items.length) return;

  const startX = ev.clientX;
  const startY = ev.clientY;
  let moved = false;

  const onMove = (e) => {
    const z = state.zoom || 1;
    let dx = (e.clientX - startX) / z;
    let dy = (e.clientY - startY) / z;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) moved = true;
    if (minOrigX + dx < 24) dx = 24 - minOrigX;
    if (minOrigY + dy < 40) dy = 40 - minOrigY;
    for (const item of items) {
      item.n.x = Math.round(item.origX + dx);
      item.n.y = Math.round(item.origY + dy);
      item.el.style.left = item.n.x + 'px';
      item.el.style.top = item.n.y + 'px';
    }
    renderContainers();
    renderEdges();
  };

  const onUp = () => {
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onUp);
    if (moved) {
      pushHistory();
      updateCanvasBounds();
      saveDraft();
      renderContainers();
      renderEdges();
    } else if (clickedSingleNodeId && uniq.length > 1) {
      selectNode(clickedSingleNodeId);
    }
  };

  document.addEventListener('mousemove', onMove);
  document.addEventListener('mouseup', onUp);
}

function startConnect(fromId, port, ev) {
  const svg = $('#edges');
  const temp = document.createElementNS(SVG_NS, 'path');
  temp.setAttribute('class', 'edge-temp edge-temp-' + port);
  svg.appendChild(temp);
  const onMove = (e) => {
    const p1 = handlePos(fromId, port);
    const p2 = clientToCanvas(e.clientX, e.clientY);
    temp.setAttribute('d', edgePath(p1, p2, port));
  };
  const onUp = (e) => {
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onUp);
    temp.remove();
    const targetEl = document.elementFromPoint(e.clientX, e.clientY);
    const targetNode = targetEl && targetEl.closest ? targetEl.closest('.node') : null;
    if (targetNode && targetNode.dataset.id !== fromId) {
      addEdge(fromId, targetNode.dataset.id, port);
    }
  };
  document.addEventListener('mousemove', onMove);
  document.addEventListener('mouseup', onUp);
  onMove(ev);
}
