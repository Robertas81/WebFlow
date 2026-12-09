/**
 * Visual flow canvas: node rendering, marquee multi-selection & multi-node drag,
 * port-aware handles (in, out, bypass, true/false branches, error), interactive
 * selectable/deletable Bezier edges with inline delete button, zoom & pan,
 * and auto-expanding canvas bounds.
 */
import {
  $, $$, catalog, state, uid, getNode, slug, pushHistory, saveDraft,
  selectedNodeIds, isNodeSelected, setSelectedNodes, setSelectedEdge, clearSelection,
} from './state.js';
import { validateLocal, computeExecutionPlan, edgePort } from './graph.js';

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
    x = cx - 121 + (Math.random() * 44 - 22);
    y = cy - 60 + (Math.random() * 44 - 22);
  }
  const n = makeNode(type, Math.max(0, x), Math.max(0, y));
  state.bp.nodes.push(n);
  setSelectedNodes([n.id]);
  pushHistory();
  renderNodes();
  callbacks.onGraphChange();
  callbacks.onSelectChange(true);
  saveDraft();
  return n;
}

let clipboard = null; // { nodes: [], edges: [] }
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
  const offsetX = useCursor ? (lastHoverCanvasPos.x - 121 - minX + (pasteCount - 1) * 24) : pasteCount * 44;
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
  // Also preserve internal connections between duplicated blocks
  if (copies.length > 1) {
    for (const e of state.bp.edges.slice()) {
      if (idMap.has(e.from) && idMap.has(e.to)) {
        state.bp.edges.push({
          id: uid('e'),
          from: idMap.get(e.from),
          to: idMap.get(e.to),
          port: edgePort(e),
        });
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

export function syncNodeSelectionClasses() {
  const selSet = new Set(selectedNodeIds());
  for (const el of $$('.node')) {
    el.classList.toggle('selected', selSet.has(el.dataset.id));
  }
}

export function selectNode(id, { switchTab = true, toggle = false } = {}) {
  if (toggle) {
    const cur = selectedNodeIds();
    const next = cur.includes(id) ? cur.filter((x) => x !== id) : cur.concat(id);
    setSelectedNodes(next);
  } else {
    setSelectedNodes([id]);
  }
  syncNodeSelectionClasses();
  renderEdges();
  callbacks.onSelectChange(switchTab);
}

export function selectNodes(ids, { switchTab = true } = {}) {
  setSelectedNodes(ids);
  syncNodeSelectionClasses();
  renderEdges();
  callbacks.onSelectChange(switchTab);
}

export function selectEdge(id) {
  setSelectedEdge(id);
  syncNodeSelectionClasses();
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
    minX = Math.min(minX, n.x);
    minY = Math.min(minY, n.y);
    maxX = Math.max(maxX, n.x + 260);
    maxY = Math.max(maxY, n.y + 160);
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
    maxX = Math.max(maxX, n.x + 600);
    maxY = Math.max(maxY, n.y + 500);
  }
  canvas.style.width = maxX + 'px';
  canvas.style.height = maxY + 'px';
  svg.setAttribute('width', String(maxX));
  svg.setAttribute('height', String(maxY));
}

/* ----------------------------------------------------------- Node render */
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
      badge.title = 'Bypass enabled — block skipped; bypass pointer active';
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
    testBtn.title = 'Test this block in the live browser';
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
      hTrue.title = 'True branch — drag to next block when condition passes';
      const hFalse = document.createElement('div');
      hFalse.className = 'handle out port-false';
      hFalse.dataset.port = 'false';
      hFalse.textContent = 'F';
      hFalse.title = 'False branch — drag to next block when condition is false';
      el.append(hTrue, hFalse);
    } else {
      const hout = document.createElement('div');
      hout.className = 'handle out port-out';
      hout.dataset.port = 'out';
      hout.title = 'Drag to another block to connect';
      el.appendChild(hout);
    }

    const herr = document.createElement('div');
    herr.className = 'handle out port-error';
    herr.dataset.port = 'error';
    herr.title = 'On error — drag to an error-recovery block';
    el.appendChild(herr);

    if (isBypassed) {
      const hBypass = document.createElement('div');
      hBypass.className = 'handle out port-bypass';
      hBypass.dataset.port = 'bypass';
      hBypass.textContent = '⤼';
      hBypass.title = 'Bypass output pointer — drag to target block to skip intermediate blocks';
      el.appendChild(hBypass);
    }

    wrap.appendChild(el);
  }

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

/** Exact cubic Bezier midpoint at t = 0.5 so labels & delete button sit directly on the curve. */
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

const SVG_NS = 'http://www.w3.org/2000/svg';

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

    // Inline delete button right on the selected connection line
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

  // Track pointer position over the grid for cursor-targeted Ctrl+V paste
  wrapEl.addEventListener('mousemove', (ev) => {
    lastHoverCanvasPos = clientToCanvas(ev.clientX, ev.clientY);
  });
  wrapEl.addEventListener('mouseleave', () => {
    lastHoverCanvasPos = null;
  });

  // Drag-and-drop blocks from the left palette directly onto the flow grid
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
    if (!types.includes('application/x-webflow-block') && !types.includes('text/plain')) return;
    ev.preventDefault();
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'copy';
    wrapEl.classList.add('drag-over');
    const pt = clientToCanvas(ev.clientX, ev.clientY);
    if (!dropGhost) {
      dropGhost = document.createElement('div');
      dropGhost.className = 'drop-preview';
      dropGhost.textContent = 'Drop block here';
      $('#canvas').appendChild(dropGhost);
    }
    dropGhost.style.left = Math.max(0, Math.round(pt.x - 121)) + 'px';
    dropGhost.style.top = Math.max(0, Math.round(pt.y - 36)) + 'px';
  });

  wrapEl.addEventListener('dragleave', (ev) => {
    if (!wrapEl.contains(ev.relatedTarget)) clearDropGhost();
  });

  wrapEl.addEventListener('drop', (ev) => {
    const blockType =
      (ev.dataTransfer && ev.dataTransfer.getData('application/x-webflow-block')) ||
      (ev.dataTransfer && ev.dataTransfer.getData('text/plain')) ||
      '';
    clearDropGhost();
    if (!blockType || !catalog[blockType]) return;
    ev.preventDefault();
    const pt = clientToCanvas(ev.clientX, ev.clientY);
    addNodeOfType(blockType, {
      x: Math.max(0, Math.round(pt.x - 121)),
      y: Math.max(0, Math.round(pt.y - 36)),
    });
  });

  wrapEl.addEventListener('mousedown', (ev) => {
    // Ignore clicks inside floating zoom bar
    if (ev.target.closest('#zoom-bar')) return;

    // Middle-mouse or Space+left-click pan
    if (ev.button === 1 || (ev.button === 0 && spacePanning)) {
      ev.preventDefault();
      startCanvasPan(wrapEl, ev);
      return;
    }
    if (ev.button !== 0) return;

    // Inline delete button on a selected connection line
    const edgeDel = ev.target.closest && ev.target.closest('g.edge-del-btn');
    if (edgeDel) {
      ev.preventDefault();
      ev.stopPropagation();
      deleteEdge(edgeDel.dataset.edgeId);
      return;
    }

    const outHandle = ev.target.closest && ev.target.closest('.handle.out');
    const nodeEl = ev.target.closest && ev.target.closest('.node');
    if (outHandle && nodeEl) {
      ev.preventDefault();
      startConnect(nodeEl.dataset.id, outHandle.dataset.port || 'out', ev);
      return;
    }

    if (nodeEl) {
      if (ev.target.closest('input, button, select, textarea, a')) return;
      const nid = nodeEl.dataset.id;
      const multiKey = ev.shiftKey || ev.ctrlKey || ev.metaKey;
      if (multiKey) {
        selectNode(nid, { toggle: true });
        ev.preventDefault();
        if (isNodeSelected(nid)) startMultiNodeDrag(ev);
        return;
      }
      // If clicking a node that is already part of a multi-selection, preserve the group so drag moves all of them!
      if (!isNodeSelected(nid)) {
        selectNode(nid);
      }
      ev.preventDefault();
      startMultiNodeDrag(ev, nid);
      return;
    }

    const edgeG = ev.target.closest && ev.target.closest('g.edge');
    if (edgeG) {
      selectEdge(edgeG.dataset.id);
      ev.preventDefault();
      return;
    }

    // Empty canvas mousedown: start marquee multi-select box!
    ev.preventDefault();
    startMarqueeSelect(ev);
  });
}

function startMarqueeSelect(ev) {
  const canvas = $('#canvas');
  const start = clientToCanvas(ev.clientX, ev.clientY);
  const additive = ev.shiftKey || ev.ctrlKey || ev.metaKey;
  const baseSel = additive ? selectedNodeIds().slice() : [];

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

    const hitIds = [];
    for (const n of state.bp.nodes) {
      const el = $('.node[data-id="' + n.id + '"]');
      const nw = el ? el.offsetWidth : 242;
      const nh = el ? el.offsetHeight : 90;
      const intersects = n.x < x2 && (n.x + nw) > x1 && n.y < y2 && (n.y + nh) > y1;
      if (intersects) hitIds.push(n.id);
    }

    const combined = additive ? baseSel.concat(hitIds) : hitIds;
    setSelectedNodes(combined);
    syncNodeSelectionClasses();
    renderEdges();
  };

  const onUp = () => {
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onUp);
    box.remove();
    if (!dragging) {
      if (!additive) {
        clearSelection();
        syncNodeSelectionClasses();
        renderEdges();
      }
      callbacks.onSelectChange(false);
    } else {
      callbacks.onSelectChange(selectedNodeIds().length > 0);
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

function startMultiNodeDrag(ev, clickedId = null) {
  const ids = selectedNodeIds();
  if (!ids.length) return;
  const items = [];
  let minOrigX = Infinity;
  let minOrigY = Infinity;
  for (const id of ids) {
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
    // Clamp group movement so no block goes negative
    if (minOrigX + dx < 0) dx = -minOrigX;
    if (minOrigY + dy < 0) dy = -minOrigY;
    for (const item of items) {
      item.n.x = Math.round(item.origX + dx);
      item.n.y = Math.round(item.origY + dy);
      item.el.style.left = item.n.x + 'px';
      item.el.style.top = item.n.y + 'px';
    }
    renderEdges();
  };

  const onUp = () => {
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onUp);
    if (moved) {
      pushHistory();
      updateCanvasBounds();
      saveDraft();
      renderEdges();
    } else if (clickedId && ids.length > 1) {
      // Plain click (without dragging) on one block inside a multi-selection narrows selection to that block
      selectNode(clickedId);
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
