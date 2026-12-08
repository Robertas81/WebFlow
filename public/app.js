'use strict';
/* WebFlow — visual blueprint editor (vanilla JS, no frameworks). */

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => Array.from(el.querySelectorAll(s));

let catalog = {}; // type -> block metadata from the server

const state = {
  bp: emptyBlueprint(),
  sel: { nodeId: null, edgeId: null },
  tab: 'block',
  running: false,
  runId: null,
  seen: 0,
  poll: null,
  nodeStatus: {},
  rec: { id: null, poll: null, status: null },
};

function emptyBlueprint() {
  return {
    name: 'Untitled flow',
    settings: {
      browserPath: '',
      headless: false,
      keepOpen: false,
      stepTimeoutMs: 20000,
      continueOnError: false,
    },
    variables: [],
    nodes: [],
    edges: [],
  };
}

function uid(prefix) {
  return prefix + Math.random().toString(36).slice(2, 9);
}

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function slug(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-');
}

function getNode(id) {
  return state.bp.nodes.find((n) => n.id === id) || null;
}

/* ------------------------------------------------------------------ init */
async function init() {
  bindToolbar();
  bindCanvas();
  bindKeyboard();
  bindTabs();

  try {
    const meta = await (await fetch('/api/blocks')).json();
    catalog = {};
    for (const m of meta) catalog[m.type] = m;
    renderPalette();
  } catch (e) {
    appendLine('lg-fail', 'Could not load block palette: ' + e.message);
  }

  // Restore local draft.
  try {
    const draft = localStorage.getItem('webflow-draft');
    if (draft) {
      const parsed = JSON.parse(draft);
      if (parsed && Array.isArray(parsed.nodes)) state.bp = normalizeBP(parsed);
    }
  } catch { /* ignore */ }

  renderAll();
}

function normalizeBP(bp) {
  const base = emptyBlueprint();
  const out = {
    name: typeof bp.name === 'string' && bp.name ? bp.name : base.name,
    settings: Object.assign(base.settings, bp.settings || {}),
    variables: Array.isArray(bp.variables) ? bp.variables.filter((v) => v && v.name) : [],
    nodes: Array.isArray(bp.nodes) ? bp.nodes.filter((n) => n && n.id && n.type) : [],
    edges: Array.isArray(bp.edges) ? bp.edges.filter((e) => e && e.from && e.to) : [],
  };
  for (const n of out.nodes) {
    if (!n.params || typeof n.params !== 'object') n.params = {};
    if (typeof n.x !== 'number') n.x = 60;
    if (typeof n.y !== 'number') n.y = 60;
    if (!n.title) n.title = (catalog[n.type] && catalog[n.type].label) || n.type;
  }
  return out;
}

function renderAll() {
  $('#bp-name').value = state.bp.name || '';
  renderNodes();
  renderInspector();
}

/* --------------------------------------------------------------- palette */
function renderPalette() {
  const wrap = $('#palette-list');
  wrap.innerHTML = '';
  const cats = {};
  for (const m of Object.values(catalog)) {
    (cats[m.category] = cats[m.category] || []).push(m);
  }
  for (const [cat, items] of Object.entries(cats)) {
    const h = document.createElement('div');
    h.className = 'pal-cat';
    h.textContent = cat;
    wrap.appendChild(h);
    for (const m of items) {
      const b = document.createElement('button');
      b.className = 'pal-item';
      b.innerHTML = '<span class="pal-icon">' + m.icon + '</span><span class="pal-label"></span>';
      b.querySelector('.pal-label').textContent = m.label;
      b.title = m.help || m.label;
      b.addEventListener('click', () => addNodeOfType(m.type));
      wrap.appendChild(b);
    }
  }
}

function makeNode(type, x, y) {
  const meta = catalog[type] || { label: type, params: [] };
  const params = {};
  for (const p of meta.params) {
    params[p.key] = p.default !== undefined ? p.default : (p.type === 'bool' ? false : '');
  }
  return { id: uid('n'), type, title: meta.label, x: Math.round(x), y: Math.round(y), params };
}

function addNodeOfType(type) {
  const wrapEl = $('#canvas-wrap');
  const x = wrapEl.scrollLeft + wrapEl.clientWidth / 2 - 116 + (Math.random() * 44 - 22);
  const y = wrapEl.scrollTop + wrapEl.clientHeight / 2 - 60 + (Math.random() * 44 - 22);
  const n = makeNode(type, Math.max(0, x), Math.max(0, y));
  state.bp.nodes.push(n);
  state.sel = { nodeId: n.id, edgeId: null };
  renderNodes();
  renderBlockTab();
  renderStepsTab();
  saveDraft();
}

/* ----------------------------------------------------------- node render */
function renderNodes() {
  const wrap = $('#nodes');
  wrap.innerHTML = '';
  for (const n of state.bp.nodes) {
    const meta = catalog[n.type] || { label: n.type, icon: '❓', category: 'Unknown', params: [] };
    const el = document.createElement('div');
    el.className = 'node cat-' + slug(meta.category) + (state.sel.nodeId === n.id ? ' selected' : '');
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
    const dot = document.createElement('span');
    dot.className = 'node-dot';
    head.append(icon, title, dot);

    const body = document.createElement('div');
    body.className = 'node-params';
    for (const p of meta.params) {
      const v = n.params[p.key];
      if (v === '' || v === undefined || v === null || v === false) continue;
      const line = document.createElement('div');
      line.className = 'node-param';
      const pk = document.createElement('span');
      pk.className = 'pk';
      pk.textContent = p.label + ':';
      const pv = document.createElement('span');
      pv.className = 'pv';
      const val = p.secret ? '••••••' : String(v);
      pv.textContent = val.length > 42 ? val.slice(0, 42) + '…' : val;
      line.append(pk, pv);
      body.appendChild(line);
    }

    const hin = document.createElement('div');
    hin.className = 'handle in';
    hin.title = 'connection input';
    const hout = document.createElement('div');
    hout.className = 'handle out';
    hout.title = 'drag to another block to connect';

    el.append(head, body, hin, hout);
    wrap.appendChild(el);
  }
  renderEdges();
  renderHint();
}

function renderHint() {
  $('#canvas-hint').classList.toggle('hidden', state.bp.nodes.length > 0);
}

function handlePos(nodeId, which) {
  const el = $('.node[data-id="' + nodeId + '"]');
  const n = getNode(nodeId);
  if (!el || !n) return { x: 0, y: 0 };
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  if (which === 'out') return { x: n.x + w / 2, y: n.y + h };
  return { x: n.x + w / 2, y: n.y };
}

function edgePath(a, b) {
  const dy = Math.max(40, Math.abs(b.y - a.y) / 2);
  return 'M ' + a.x + ' ' + a.y + ' C ' + a.x + ' ' + (a.y + dy) + ', ' + b.x + ' ' + (b.y - dy) + ', ' + b.x + ' ' + b.y;
}

function renderEdges() {
  const svg = $('#edges');
  $$('.edge, .edge-temp', svg).forEach((n) => n.remove());
  for (const e of state.bp.edges) {
    const a = handlePos(e.from, 'out');
    const b = handlePos(e.to, 'in');
    const d = edgePath(a, b);
    const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    g.setAttribute('class', 'edge' + (state.sel.edgeId === e.id ? ' selected' : ''));
    g.dataset.id = e.id;
    const hit = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    hit.setAttribute('d', d);
    hit.setAttribute('class', 'edge-hit');
    const line = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    line.setAttribute('d', d);
    line.setAttribute('class', 'edge-line');
    line.setAttribute('marker-end', 'url(#arrow)');
    g.append(hit, line);
    svg.appendChild(g);
  }
}

function clientToCanvas(cx, cy) {
  const wrapEl = $('#canvas-wrap');
  const rect = wrapEl.getBoundingClientRect();
  return { x: cx - rect.left + wrapEl.scrollLeft, y: cy - rect.top + wrapEl.scrollTop };
}

/* ------------------------------------------------------- canvas controls */
function bindCanvas() {
  const wrapEl = $('#canvas-wrap');
  wrapEl.addEventListener('mousedown', (ev) => {
    if (ev.button !== 0) return;
    const outHandle = ev.target.closest('.handle.out');
    const nodeEl = ev.target.closest('.node');
    if (outHandle && nodeEl) {
      ev.preventDefault();
      startConnect(nodeEl.dataset.id, ev);
      return;
    }
    if (nodeEl) {
      if (ev.target.closest('input, button, select, textarea, a')) return;
      selectNode(nodeEl.dataset.id);
      ev.preventDefault();
      startNodeDrag(nodeEl, ev);
      return;
    }
    const edgeG = ev.target.closest && ev.target.closest('g.edge');
    if (edgeG) {
      selectEdge(edgeG.dataset.id);
      ev.preventDefault();
      return;
    }
    // Empty canvas click: deselect.
    state.sel = { nodeId: null, edgeId: null };
    $$('.node.selected').forEach((el) => el.classList.remove('selected'));
    renderEdges();
    renderBlockTab();
  });
}

function startNodeDrag(el, ev) {
  const n = getNode(el.dataset.id);
  if (!n) return;
  const startX = ev.clientX;
  const startY = ev.clientY;
  const origX = n.x;
  const origY = n.y;
  let moved = false;
  const onMove = (e) => {
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) moved = true;
    n.x = Math.max(0, Math.round(origX + dx));
    n.y = Math.max(0, Math.round(origY + dy));
    el.style.left = n.x + 'px';
    el.style.top = n.y + 'px';
    renderEdges();
  };
  const onUp = () => {
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onUp);
    if (moved) {
      saveDraft();
      renderEdges();
    }
  };
  document.addEventListener('mousemove', onMove);
  document.addEventListener('mouseup', onUp);
}

function startConnect(fromId, ev) {
  const svg = $('#edges');
  const temp = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  temp.setAttribute('class', 'edge-temp');
  svg.appendChild(temp);
  const onMove = (e) => {
    const p1 = handlePos(fromId, 'out');
    const p2 = clientToCanvas(e.clientX, e.clientY);
    temp.setAttribute('d', edgePath(p1, p2));
  };
  const onUp = (e) => {
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onUp);
    temp.remove();
    const targetEl = document.elementFromPoint(e.clientX, e.clientY);
    const targetNode = targetEl && targetEl.closest ? targetEl.closest('.node') : null;
    if (targetNode && targetNode.dataset.id !== fromId) {
      addEdge(fromId, targetNode.dataset.id);
    }
  };
  document.addEventListener('mousemove', onMove);
  document.addEventListener('mouseup', onUp);
  onMove(ev);
}

function addEdge(from, to) {
  if (from === to) return;
  if (state.bp.edges.some((e) => e.from === from && e.to === to)) return;
  state.bp.edges.push({ id: uid('e'), from, to });
  renderEdges();
  renderStepsTab();
  saveDraft();
}

function selectNode(id) {
  state.sel = { nodeId: id, edgeId: null };
  $$('.node').forEach((el) => el.classList.toggle('selected', el.dataset.id === id));
  renderEdges();
  renderBlockTab();
  // Show the block tab when a node is picked.
  const btn = $('.tabs button[data-tab="block"]');
  if (btn) btn.click();
}

function selectEdge(id) {
  state.sel = { nodeId: null, edgeId: id };
  $$('.node.selected').forEach((el) => el.classList.remove('selected'));
  renderEdges();
  renderBlockTab();
}

function deleteNode(id) {
  state.bp.nodes = state.bp.nodes.filter((n) => n.id !== id);
  state.bp.edges = state.bp.edges.filter((e) => e.from !== id && e.to !== id);
  if (state.sel.nodeId === id) state.sel = { nodeId: null, edgeId: null };
  delete state.nodeStatus[id];
  renderAll();
  saveDraft();
}

function deleteEdge(id) {
  state.bp.edges = state.bp.edges.filter((e) => e.id !== id);
  if (state.sel.edgeId === id) state.sel = { nodeId: null, edgeId: null };
  renderEdges();
  renderStepsTab();
  renderBlockTab();
  saveDraft();
}

function scrollToNode(id) {
  const n = getNode(id);
  if (!n) return;
  const wrapEl = $('#canvas-wrap');
  wrapEl.scrollTo({ left: Math.max(0, n.x - 180), top: Math.max(0, n.y - 130), behavior: 'smooth' });
}

/* ------------------------------------------------------------- inspector */
function bindTabs() {
  for (const btn of $$('.tabs button')) {
    btn.addEventListener('click', () => {
      state.tab = btn.dataset.tab;
      for (const b of $$('.tabs button')) b.classList.toggle('active', b === btn);
      for (const page of $$('.tab-page')) page.classList.toggle('active', page.id === 'tab-' + state.tab);
    });
  }
}

function renderInspector() {
  renderBlockTab();
  renderVarsTab();
  renderStepsTab();
  renderSettingsTab();
}

function paramField(node, p) {
  const wrap = document.createElement('div');
  wrap.className = 'field';
  const label = document.createElement('label');
  label.textContent = p.label;
  wrap.appendChild(label);
  const cur = node.params[p.key];
  let input;
  if (p.type === 'bool') {
    input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = cur === undefined ? !!p.default : !!cur;
    input.addEventListener('change', () => {
      node.params[p.key] = input.checked;
      renderNodes();
      saveDraft();
    });
    wrap.appendChild(input);
    wrap.classList.add('field-inline');
  } else if (p.type === 'select') {
    input = document.createElement('select');
    for (const opt of p.options || []) {
      const o = document.createElement('option');
      o.value = opt;
      o.textContent = opt;
      input.appendChild(o);
    }
    input.value = cur !== undefined && cur !== '' ? String(cur) : String(p.default || '');
    input.addEventListener('change', () => {
      node.params[p.key] = input.value;
      renderNodes();
      saveDraft();
    });
    wrap.appendChild(input);
  } else if (p.type === 'textarea') {
    input = document.createElement('textarea');
    input.rows = 5;
    input.value = cur == null ? '' : String(cur);
    if (p.placeholder) input.placeholder = p.placeholder;
    input.spellcheck = false;
    input.addEventListener('input', () => {
      node.params[p.key] = input.value;
      renderNodes();
      saveDraft();
    });
    wrap.appendChild(input);
  } else if (p.type === 'number') {
    input = document.createElement('input');
    input.type = 'number';
    input.value = cur === '' || cur === undefined || cur === null ? (p.default !== undefined ? p.default : '') : cur;
    if (p.placeholder) input.placeholder = p.placeholder;
    input.addEventListener('input', () => {
      node.params[p.key] = input.value === '' ? '' : Number(input.value);
      renderNodes();
      saveDraft();
    });
    wrap.appendChild(input);
  } else {
    input = document.createElement('input');
    input.type = p.secret ? 'password' : 'text';
    input.value = cur == null ? '' : String(cur);
    if (p.placeholder) input.placeholder = p.placeholder;
    input.spellcheck = false;
    input.addEventListener('input', () => {
      node.params[p.key] = input.value;
      renderNodes();
      saveDraft();
    });
    wrap.appendChild(input);
  }
  if (p.help) {
    const h = document.createElement('div');
    h.className = 'field-help muted small';
    h.textContent = p.help;
    wrap.appendChild(h);
  }
  return wrap;
}

function renderBlockTab() {
  const el = $('#tab-block');
  el.innerHTML = '';

  if (state.sel.edgeId) {
    const e = state.bp.edges.find((x) => x.id === state.sel.edgeId);
    if (!e) {
      el.innerHTML = '<div class="hint">This connection no longer exists.</div>';
      return;
    }
    const from = getNode(e.from);
    const to = getNode(e.to);
    const sec = document.createElement('div');
    sec.className = 'insp-section';
    const info = document.createElement('div');
    info.className = 'edge-info';
    info.innerHTML = '<b>Connection</b><br>' + esc(from ? from.title : e.from) + ' &nbsp;⟶&nbsp; ' + esc(to ? to.title : e.to);
    const del = document.createElement('button');
    del.className = 'danger';
    del.textContent = 'Delete connection';
    del.addEventListener('click', () => deleteEdge(e.id));
    sec.append(info, del);
    el.appendChild(sec);
    return;
  }

  const n = getNode(state.sel.nodeId);
  if (!n) {
    el.innerHTML = '<div class="hint">Select a block on the canvas to edit it.<br><br>' +
      'Drag from a block\'s <b>bottom handle</b> onto another block to create a connection. ' +
      'The <b>Steps</b> tab shows the resulting execution order.</div>';
    return;
  }

  const meta = catalog[n.type] || { params: [], label: n.type };

  const sec = document.createElement('div');
  sec.className = 'insp-section';
  const title0 = document.createElement('div');
  title0.className = 'insp-title';
  title0.textContent = 'Block';
  sec.appendChild(title0);

  const titleField = document.createElement('div');
  titleField.className = 'field';
  const titleLabel = document.createElement('label');
  titleLabel.textContent = 'Title';
  const titleInput = document.createElement('input');
  titleInput.type = 'text';
  titleInput.value = n.title || '';
  titleInput.addEventListener('input', () => {
    n.title = titleInput.value;
    renderNodes();
    renderStepsTab();
    saveDraft();
  });
  titleField.append(titleLabel, titleInput);
  sec.appendChild(titleField);

  const typeLine = document.createElement('div');
  typeLine.className = 'muted small';
  typeLine.textContent = 'Type: ' + n.type + ' (' + meta.label + ')';
  sec.appendChild(typeLine);
  el.appendChild(sec);

  const psec = document.createElement('div');
  psec.className = 'insp-section';
  const ptitle = document.createElement('div');
  ptitle.className = 'insp-title';
  ptitle.textContent = 'Parameters';
  psec.appendChild(ptitle);
  for (const p of meta.params) psec.appendChild(paramField(n, p));
  el.appendChild(psec);

  const del = document.createElement('button');
  del.className = 'danger';
  del.textContent = 'Delete block';
  del.addEventListener('click', () => deleteNode(n.id));
  el.appendChild(del);
}

/* ------------------------------------------------------------- variables */
function renderVarsTab() {
  const el = $('#tab-vars');
  el.innerHTML = '';
  const note = document.createElement('div');
  note.className = 'muted small';
  note.style.marginBottom = '10px';
  note.textContent = 'Reference variables in any block field as ${name}. Read blocks can overwrite them while the flow runs.';
  el.appendChild(note);

  for (const v of state.bp.variables) el.appendChild(varRow(v));

  const add = document.createElement('button');
  add.textContent = '+ Add variable';
  add.addEventListener('click', () => {
    state.bp.variables.push({ name: 'var' + (state.bp.variables.length + 1), value: '', secret: false });
    renderVarsTab();
    renderNodes();
    saveDraft();
  });
  el.appendChild(add);
}

function varRow(v) {
  const row = document.createElement('div');
  row.className = 'var-row';

  const name = document.createElement('input');
  name.type = 'text';
  name.value = v.name;
  name.placeholder = 'name';
  name.title = 'Variable name — referenced as ${' + v.name + '}';
  name.addEventListener('change', () => renameVar(v, name.value));

  const val = document.createElement('input');
  val.type = v.secret ? 'password' : 'text';
  val.value = v.value || '';
  val.placeholder = v.secret ? 'secret value' : 'value';
  val.spellcheck = false;
  val.addEventListener('change', () => {
    v.value = val.value;
    renderNodes();
    saveDraft();
  });

  const secLabel = document.createElement('label');
  secLabel.className = 'var-secret';
  secLabel.title = 'Secret — value is masked in the log';
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.checked = !!v.secret;
  cb.addEventListener('change', () => {
    v.secret = cb.checked;
    renderVarsTab();
    renderNodes();
    saveDraft();
  });
  secLabel.appendChild(cb);
  secLabel.append(' 🔒');

  const del = document.createElement('button');
  del.className = 'danger small';
  del.textContent = '✕';
  del.title = 'Delete variable';
  del.addEventListener('click', () => {
    state.bp.variables = state.bp.variables.filter((x) => x !== v);
    renderVarsTab();
    renderNodes();
    saveDraft();
  });

  row.append(name, val, secLabel, del);
  return row;
}

function renameVar(v, newName) {
  newName = String(newName).trim();
  if (!newName || newName === v.name) return;
  const old = v.name;
  v.name = newName;
  for (const n of state.bp.nodes) {
    for (const k of Object.keys(n.params)) {
      if (typeof n.params[k] === 'string') {
        n.params[k] = n.params[k].split('${' + old + '}').join('${' + newName + '}');
      }
    }
  }
  renderVarsTab();
  renderNodes();
  renderBlockTab();
  saveDraft();
}

/* ----------------------------------------------------------------- steps */
function computeSteps() {
  const nodes = state.bp.nodes;
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const incoming = new Map(nodes.map((n) => [n.id, 0]));
  const outgoing = new Map(nodes.map((n) => [n.id, []]));
  for (const e of state.bp.edges) {
    if (!byId.has(e.from) || !byId.has(e.to)) continue;
    outgoing.get(e.from).push(e.to);
    incoming.set(e.to, (incoming.get(e.to) || 0) + 1);
  }
  let starts = nodes.filter((n) => incoming.get(n.id) === 0);
  if (!starts.length && nodes.length) starts = [nodes[0]];
  const steps = [];
  const visited = new Set();
  let cur = starts[0] || null;
  while (cur && !visited.has(cur.id)) {
    visited.add(cur.id);
    steps.push(cur);
    const nexts = outgoing.get(cur.id) || [];
    cur = nexts[0] ? byId.get(nexts[0]) : null;
  }
  const unconnected = nodes.filter((n) => !visited.has(n.id));
  return { steps, unconnected };
}

function renderStepsTab() {
  const el = $('#tab-steps');
  el.innerHTML = '';
  if (!state.bp.nodes.length) {
    el.innerHTML = '<div class="hint">Add blocks to see the step order here.</div>';
    return;
  }
  const { steps, unconnected } = computeSteps();

  const head = document.createElement('div');
  head.className = 'insp-section';
  const t = document.createElement('div');
  t.className = 'insp-title';
  t.textContent = 'Execution order (' + steps.length + ' step' + (steps.length === 1 ? '' : 's') + ')';
  head.appendChild(t);

  const list = document.createElement('div');
  steps.forEach((n, i) => list.appendChild(stepRow(String(i + 1), n)));
  if (unconnected.length) {
    const sep = document.createElement('div');
    sep.className = 'muted small step-sep';
    sep.textContent = 'Not connected to the flow:';
    list.appendChild(sep);
    unconnected.forEach((n) => list.appendChild(stepRow('—', n)));
  }
  head.appendChild(list);

  const arrange = document.createElement('button');
  arrange.textContent = '⇊ Auto-arrange blocks';
  arrange.style.marginTop = '8px';
  arrange.addEventListener('click', autoArrange);
  head.appendChild(arrange);
  el.appendChild(head);
}

function stepRow(num, n) {
  const meta = catalog[n.type] || { icon: '❓', label: n.type };
  const row = document.createElement('button');
  row.className = 'step-row';
  row.innerHTML = '<span class="step-num">' + esc(num) + '</span><span class="step-icon">' + meta.icon + '</span><span class="step-title"></span>';
  row.querySelector('.step-title').textContent = n.title || meta.label;
  row.title = 'Select this block';
  row.addEventListener('click', () => {
    selectNode(n.id);
    scrollToNode(n.id);
  });
  return row;
}

function autoArrange() {
  const { steps, unconnected } = computeSteps();
  let y = 60;
  for (const n of steps.concat(unconnected)) {
    n.x = 80;
    n.y = y;
    y += 170;
  }
  renderNodes();
  saveDraft();
}

/* -------------------------------------------------------------- settings */
function renderSettingsTab() {
  const el = $('#tab-settings');
  el.innerHTML = '';
  const s = state.bp.settings;

  const sec = document.createElement('div');
  sec.className = 'insp-section';
  const t = document.createElement('div');
  t.className = 'insp-title';
  t.textContent = 'Run settings';
  sec.appendChild(t);

  const mk = (labelText, inputEl, onChange, helpText) => {
    const f = document.createElement('div');
    f.className = 'field';
    const l = document.createElement('label');
    l.textContent = labelText;
    f.appendChild(l);
    f.appendChild(inputEl);
    if (helpText) {
      const h = document.createElement('div');
      h.className = 'muted small';
      h.textContent = helpText;
      f.appendChild(h);
    }
    inputEl.addEventListener('input', () => onChange(inputEl));
    inputEl.addEventListener('change', () => onChange(inputEl));
    sec.appendChild(f);
  };

  const pathInput = document.createElement('input');
  pathInput.type = 'text';
  pathInput.value = s.browserPath || '';
  pathInput.placeholder = 'auto-detect (Chrome → Edge)';
  pathInput.spellcheck = false;
  mk('Browser executable path', pathInput, (i) => { s.browserPath = i.value.trim(); saveDraft(); },
    'Leave empty to auto-detect Google Chrome or Microsoft Edge.');

  const headless = document.createElement('input');
  headless.type = 'checkbox';
  headless.checked = !!s.headless;
  mk('Headless mode', headless, (i) => { s.headless = i.checked; saveDraft(); },
    'Run the browser without a visible window.');

  const keepOpen = document.createElement('input');
  keepOpen.type = 'checkbox';
  keepOpen.checked = !!s.keepOpen;
  mk('Keep browser open after run', keepOpen, (i) => { s.keepOpen = i.checked; saveDraft(); },
    'The browser stays open so you can inspect the final state (close it manually).');

  const timeout = document.createElement('input');
  timeout.type = 'number';
  timeout.value = s.stepTimeoutMs || 20000;
  timeout.min = 1000;
  timeout.step = 1000;
  mk('Step timeout (ms)', timeout, (i) => { s.stepTimeoutMs = Number(i.value) || 20000; saveDraft(); },
    'Maximum time a single block may take before it fails.');

  const cont = document.createElement('input');
  cont.type = 'checkbox';
  cont.checked = !!s.continueOnError;
  mk('Continue on error', cont, (i) => { s.continueOnError = i.checked; saveDraft(); },
    'Keep executing the remaining blocks after a failure.');

  el.appendChild(sec);
}

/* --------------------------------------------------------------- toolbar */
function bindToolbar() {
  $('#btn-new').addEventListener('click', () => {
    if (state.bp.nodes.length && !confirm('Start a new blueprint? Unsaved changes will be lost.')) return;
    state.bp = emptyBlueprint();
    state.sel = { nodeId: null, edgeId: null };
    state.nodeStatus = {};
    renderAll();
    saveDraft();
  });
  $('#btn-save').addEventListener('click', saveToServer);
  $('#btn-load').addEventListener('click', openLoadModal);
  $('#btn-demo').addEventListener('click', loadDemo);
  $('#btn-settings').addEventListener('click', () => {
    const btn = $('.tabs button[data-tab="settings"]');
    if (btn) btn.click();
  });
  $('#btn-run').addEventListener('click', startRun);
  $('#btn-stop').addEventListener('click', stopRun);
  $('#btn-record').addEventListener('click', openRecordModal);
  $('#btn-clear-log').addEventListener('click', () => { $('#log').innerHTML = ''; });

  const nameInput = $('#bp-name');
  nameInput.addEventListener('input', () => {
    state.bp.name = nameInput.value;
    saveDraft();
  });
}

async function saveToServer() {
  const name = (state.bp.name || 'untitled').trim() || 'untitled';
  try {
    const resp = await fetch('/api/blueprints/' + encodeURIComponent(name), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blueprint: state.bp }),
    });
    const j = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(j.error || 'HTTP ' + resp.status);
    flashStatus('Saved ✓');
  } catch (e) {
    flashStatus('Save failed: ' + e.message);
  }
}

async function loadDemo() {
  if (state.bp.nodes.length && !confirm('Replace the current blueprint with the demo flow?')) return;
  try {
    const r = await fetch('/api/blueprints/sample-dashboard-flow.json');
    if (!r.ok) throw new Error('HTTP ' + r.status);
    applyBlueprint(await r.json());
    flashStatus('Demo blueprint loaded — press ▶ Run');
  } catch (err) {
    alert('Could not load the demo blueprint: ' + err.message);
  }
}

function applyBlueprint(bp) {
  state.bp = normalizeBP(bp);
  state.sel = { nodeId: null, edgeId: null };
  state.nodeStatus = {};
  renderAll();
  saveDraft();
}

function openLoadModal() {
  const backdrop = $('#modal-backdrop');
  backdrop.classList.remove('hidden');
  const modal = $('#modal');
  modal.innerHTML =
    '<div class="modal-card">' +
    '<div class="modal-title">Load blueprint</div>' +
    '<div id="bp-list" class="bp-list"><div class="muted">Loading…</div></div>' +
    '<div class="modal-actions">' +
    '<label class="file-btn">⬆ Upload file<input type="file" id="file-input" accept=".json,application/json" hidden></label>' +
    '<button id="btn-download">⬇ Download current</button>' +
    '<span class="spacer"></span>' +
    '<button id="btn-close-modal">Close</button>' +
    '</div></div>';

  $('#btn-close-modal').addEventListener('click', closeModal);
  $('#btn-download').addEventListener('click', downloadCurrent);
  $('#file-input').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const text = await file.text();
      applyBlueprint(JSON.parse(text));
      closeModal();
      flashStatus('Blueprint loaded from file');
    } catch (err) {
      alert('Could not parse file: ' + err.message);
    }
  });
  backdrop.onclick = (e) => { if (e.target === backdrop) closeModal(); };

  (async () => {
    try {
      const list = await (await fetch('/api/blueprints')).json();
      const wrap = $('#bp-list');
      wrap.innerHTML = '';
      if (!list.length) {
        wrap.innerHTML = '<div class="muted">No saved blueprints yet. Use 💾 Save to store one.</div>';
        return;
      }
      for (const item of list) {
        const row = document.createElement('div');
        row.className = 'bp-row';
        const info = document.createElement('div');
        info.className = 'bp-info';
        const nm = document.createElement('div');
        nm.className = 'bp-name2';
        nm.textContent = item.displayName || item.name;
        const metaLine = document.createElement('div');
        metaLine.className = 'muted small';
        metaLine.textContent = (item.nodeCount != null ? item.nodeCount + ' blocks · ' : '') + new Date(item.mtime).toLocaleString();
        info.append(nm, metaLine);
        const load = document.createElement('button');
        load.textContent = 'Load';
        load.addEventListener('click', async () => {
          try {
            const bp = await (await fetch('/api/blueprints/' + encodeURIComponent(item.name))).json();
            applyBlueprint(bp);
            closeModal();
            flashStatus('Loaded "' + (item.displayName || item.name) + '"');
          } catch (err) {
            alert('Load failed: ' + err.message);
          }
        });
        const del = document.createElement('button');
        del.className = 'danger small';
        del.textContent = '✕';
        del.title = 'Delete this blueprint';
        del.addEventListener('click', async () => {
          if (!confirm('Delete blueprint "' + (item.displayName || item.name) + '"?')) return;
          await fetch('/api/blueprints/' + encodeURIComponent(item.name), { method: 'DELETE' });
          openLoadModal();
        });
        row.append(info, load, del);
        wrap.appendChild(row);
      }
    } catch (err) {
      $('#bp-list').innerHTML = '<div class="lg-fail">Could not load list: ' + esc(err.message) + '</div>';
    }
  })();
}

function closeModal() {
  $('#modal-backdrop').classList.add('hidden');
}

function downloadCurrent() {
  const blob = new Blob([JSON.stringify(state.bp, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = (state.bp.name || 'blueprint').replace(/[^A-Za-z0-9 _.-]/g, '') + '.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

/* -------------------------------------------------------------- recorder */
const REC_KIND = { click: '🖱️', input: '⌨️', select: '🔽', submit: '🔄' };

function openRecordModal() {
  if (state.rec.id) return;
  const backdrop = $('#modal-backdrop');
  backdrop.classList.remove('hidden');
  const modal = $('#modal');
  // Prefill with the first "open" block's URL, else the demo login page.
  const firstOpen = state.bp.nodes.find((n) => n.type === 'browser.open');
  let preset = firstOpen && firstOpen.params && firstOpen.params.url ? firstOpen.params.url : '';
  if (preset.startsWith('${')) preset = 'http://127.0.0.1:8787/demo/login.html';
  modal.innerHTML =
    '<div class="modal-card">' +
    '<div class="modal-title">⏺ Record a web session</div>' +
    '<div class="muted small">A Chrome window opens. Perform your clicks / typing there — every interaction is captured and turned into blocks you can keep editing.</div>' +
    '<label class="field"><span>Start URL</span><input id="rec-url" type="text" value="' + esc(preset || 'http://127.0.0.1:8787/demo/login.html') + '" spellcheck="false"></label>' +
    '<label class="check"><input id="rec-headless" type="checkbox"><span>Headless (no visible window — recording works but you cannot interact)</span></label>' +
    '<div class="modal-actions">' +
    '<span class="spacer"></span>' +
    '<button id="btn-rec-cancel">Cancel</button>' +
    '<button id="btn-rec-start" class="primary">⏺ Start recording</button>' +
    '</div></div>';
  backdrop.onclick = (e) => { if (e.target === backdrop) closeModal(); };
  $('#btn-rec-cancel').addEventListener('click', closeModal);
  $('#btn-rec-start').addEventListener('click', () => {
    const url = $('#rec-url').value.trim();
    if (!url) { alert('Enter a start URL'); return; }
    startRecordingSession(url, $('#rec-headless').checked);
  });
}

async function startRecordingSession(url, headless) {
  const backdrop = $('#modal-backdrop');
  const modal = $('#modal');
  modal.innerHTML = '<div class="modal-card"><div class="modal-title">⏺ Starting…</div><div class="muted small">Launching the browser window…</div></div>';
  backdrop.onclick = null; // never dismiss mid-recording by accident
  let recId;
  try {
    const resp = await fetch('/api/record', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, headless: !!headless, browserPath: state.bp.settings.browserPath || '' }),
    });
    const j = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(j.error || 'HTTP ' + resp.status);
    recId = j.recorderId;
  } catch (e) {
    closeModal();
    alert('Could not start recording: ' + e.message);
    return;
  }
  state.rec = { id: recId, poll: setInterval(pollRecording, 800), status: 'recording' };
  renderRecordingShell();
  pollRecording();
}

function renderRecordingShell() {
  const modal = $('#modal');
  modal.innerHTML =
    '<div class="modal-card">' +
    '<div class="modal-title">⏺ Recording <span id="rec-count" class="muted small"></span></div>' +
    '<div class="muted small">Interact with the Chrome window. Captured steps appear here live.</div>' +
    '<div id="rec-list" class="rec-list"><div class="muted">Waiting for the first interaction…</div></div>' +
    '<div class="modal-actions">' +
    '<span class="spacer"></span>' +
    '<button id="btn-rec-discard">✕ Discard</button>' +
    '<button id="btn-rec-stop" class="primary">⏹ Stop &amp; add to canvas</button>' +
    '</div></div>';
  $('#btn-rec-discard').addEventListener('click', discardRecording);
  $('#btn-rec-stop').addEventListener('click', () => finishRecording(true));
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
    if (ev.kind === 'input') desc = ev.selector + ' = "' + String(ev.value).slice(0, 40) + '"';
    else if (ev.kind === 'select') desc = ev.selector + ' → ' + (ev.label || ev.value);
    else if (ev.kind === 'submit') desc = ev.selector + ' submitted';
    else if (ev.text) desc = ev.selector + '  (' + ev.text + ')';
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

async function pollRecording() {
  const id = state.rec.id;
  if (!id) return;
  let s;
  try {
    const resp = await fetch('/api/record/' + encodeURIComponent(id));
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    s = await resp.json();
  } catch (e) {
    return; // transient — keep polling
  }
  state.rec.status = s.status;
  renderRecordingList(s.events || []);
  if (s.status !== 'recording') {
    stopRecPoll();
    const actions = $('#modal .modal-actions');
    if (actions) {
      actions.innerHTML =
        '<span class="muted small">Recording ended (' + (s.events || []).length + ' captured).</span>' +
        '<span class="spacer"></span>' +
        '<button id="btn-rec-discard">✕ Discard</button>' +
        '<button id="btn-rec-stop" class="primary">⬇ Add ' + (s.events || []).length + ' step(s) to canvas</button>';
      $('#btn-rec-discard').addEventListener('click', discardRecording);
      $('#btn-rec-stop').addEventListener('click', () => finishRecording(true));
    }
  }
}

function stopRecPoll() {
  if (state.rec.poll) clearInterval(state.rec.poll);
  state.rec.poll = null;
}

async function discardRecording() {
  const id = state.rec.id;
  stopRecPoll();
  state.rec = { id: null, poll: null, status: null };
  if (id) { try { await fetch('/api/record/' + encodeURIComponent(id) + '/stop', { method: 'POST' }); } catch { /* ignore */ } }
  closeModal();
  flashStatus('Recording discarded');
}

async function finishRecording(importFlow) {
  const id = state.rec.id;
  if (!id) return;
  stopRecPoll();
  let result;
  try {
    const resp = await fetch('/api/record/' + encodeURIComponent(id) + '/stop', { method: 'POST' });
    result = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(result.error || 'HTTP ' + resp.status);
  } catch (e) {
    state.rec = { id: null, poll: null, status: null };
    closeModal();
    alert('Could not stop recording: ' + e.message);
    return;
  }
  state.rec = { id: null, poll: null, status: null };
  closeModal();
  if (!importFlow) return;
  const added = importRecordedFlow(result.flow);
  if (added) flashStatus('Recorded ' + added + ' interaction(s) → ' + added + ' block(s) added to canvas');
  else flashStatus('Recording captured no interactions');
}

function importRecordedFlow(flow) {
  const nodes = (flow && Array.isArray(flow.nodes)) ? flow.nodes : [];
  if (!nodes.length) return 0;
  let maxY = 0;
  for (const n of state.bp.nodes) maxY = Math.max(maxY, (n.y || 0) + 140);
  let y = state.bp.nodes.length ? maxY + 40 : 60;
  const idMap = new Map();
  for (const n of nodes) {
    const nid = uid('n');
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
  for (const e of (flow.edges || [])) {
    const from = idMap.get(e.from);
    const to = idMap.get(e.to);
    if (from && to) state.bp.edges.push({ id: uid('e'), from, to });
  }
  renderAll();
  saveDraft();
  return nodes.length;
}

/* -------------------------------------------------------------- run/poll */
function setRunUI() {
  $('#btn-run').disabled = state.running;
  $('#btn-stop').disabled = !state.running;
  $('#run-status').textContent = state.running ? 'running…' : '';
}

async function startRun() {
  if (state.running) return;
  state.running = true;
  state.nodeStatus = {};
  state.seen = 0;
  setRunUI();
  $('#log').innerHTML = '';
  $('#log-summary').textContent = '';
  let runId;
  try {
    const resp = await fetch('/api/runs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blueprint: state.bp }),
    });
    const j = await resp.json();
    if (!resp.ok) throw new Error(j.error || 'HTTP ' + resp.status);
    runId = j.runId;
  } catch (e) {
    state.running = false;
    setRunUI();
    appendLine('lg-fail', 'Run failed to start: ' + e.message);
    return;
  }
  state.runId = runId;
  appendLine('lg-info', 'Run ' + runId + ' started — launching browser…');
  state.poll = setInterval(pollRun, 400);
}

async function pollRun() {
  let r;
  try {
    r = await (await fetch('/api/runs/' + state.runId)).json();
  } catch {
    return;
  }
  const events = r.events || [];
  for (let i = state.seen; i < events.length; i++) appendLogEvent(events[i]);
  state.seen = events.length;

  state.nodeStatus = r.nodeStatus || {};
  applyNodeStatus();

  if (r.status !== 'running') {
    clearInterval(state.poll);
    state.poll = null;
    state.running = false;
    setRunUI();
    const s = r.summary || {};
    const secs = r.finishedAt && r.startedAt ? ((r.finishedAt - r.startedAt) / 1000).toFixed(1) : '?';
    $('#log-summary').textContent = r.status.toUpperCase() + ' — passed ' + (s.passed || 0) + ', failed ' + (s.failed || 0) + ' (' + secs + 's)';
    if (r.status !== 'stopped') appendLine(r.status === 'passed' ? 'lg-pass' : 'lg-fail', 'Run ' + r.status + ' in ' + secs + 's');
  }
}

function applyNodeStatus() {
  for (const el of $$('.node')) {
    el.classList.remove('st-running', 'st-passed', 'st-failed', 'st-skipped');
    const st = state.nodeStatus[el.dataset.id];
    if (st) el.classList.add('st-' + st);
  }
}

async function stopRun() {
  if (!state.runId) return;
  try {
    await fetch('/api/runs/' + state.runId + '/stop', { method: 'POST' });
    appendLine('lg-warn', 'Stop requested — finishing the current block…');
  } catch { /* ignore */ }
}

/* ------------------------------------------------------------------- log */
const EVENT_CLASS = {
  node_pass: 'lg-pass',
  node_fail: 'lg-fail',
  run_error: 'lg-fail',
  run_start: 'lg-info',
  run_end: 'lg-info',
  run_stopped: 'lg-warn',
  node_start: 'lg-start',
  log: 'lg-plain',
};

function appendLine(cssClass, text, nodeId) {
  const log = $('#log');
  const line = document.createElement('div');
  line.className = 'lg-line ' + cssClass;
  if (nodeId) {
    line.classList.add('clickable');
    line.title = 'Select this block';
    line.addEventListener('click', () => {
      selectNode(nodeId);
      scrollToNode(nodeId);
    });
  }
  const time = document.createElement('span');
  time.className = 'lg-time';
  time.textContent = new Date().toLocaleTimeString();
  const msg = document.createElement('span');
  msg.className = 'lg-msg';
  msg.textContent = text;
  line.append(time, msg);
  log.appendChild(line);
  while (log.children.length > 600) log.removeChild(log.firstChild);
  log.scrollTop = log.scrollHeight;
}

function appendLogEvent(ev) {
  appendLine(EVENT_CLASS[ev.type] || 'lg-plain', ev.msg, ev.nodeId);
}

/* -------------------------------------------------------------- keyboard */
function bindKeyboard() {
  document.addEventListener('keydown', (e) => {
    const tag = (e.target.tagName || '').toLowerCase();
    const typing = tag === 'input' || tag === 'textarea' || tag === 'select';
    if ((e.key === 'Delete' || e.key === 'Backspace') && !typing) {
      if (state.sel.nodeId) deleteNode(state.sel.nodeId);
      else if (state.sel.edgeId) deleteEdge(state.sel.edgeId);
      e.preventDefault();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      saveToServer();
    } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      startRun();
    }
  });
}

/* ----------------------------------------------------------------- draft */
let draftTimer = null;
function saveDraft() {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => {
    try {
      localStorage.setItem('webflow-draft', JSON.stringify(state.bp));
    } catch { /* storage full/blocked — ignore */ }
  }, 400);
}

function flashStatus(msg) {
  const el = $('#flash');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(flashStatus._t);
  flashStatus._t = setTimeout(() => el.classList.remove('show'), 2600);
}

init();