/**
 * Right-hand inspector panels for the 3-tier hierarchy:
 *  - Brick / Block / Monolit / Connection selection tab
 *  - Variables tab (saved in gitignored variables/<name>.vars.json)
 *  - Steps tab (active path, bypassed bricks, auto-arrange)
 *  - Settings tab
 */
import {
  $, $$, catalog, state, esc, getNode, getBlock, getMonolit,
  findBlockForNode, findMonolitForNode, getMonolitAllNodeIds,
  pushHistory, saveDraft, selectedNodeIds, selectedBlockIds,
  selectedMonolitId, flashStatus,
} from './state.js';
import { computeExecutionPlan, edgePort } from './graph.js';
import { api } from './api.js';
import {
  renderNodes, renderContainers, selectNode, selectBlock, selectMonolit,
  scrollToNode, deleteNode, deleteNodes, deleteEdge, duplicateNode, duplicateNodes,
  alignNodesHorizontalCenter, alignMonolitHorizontalCenter,
  spaceNodesVerticalEvenly, spaceMonolitVerticalEvenly,
  groupBricksIntoBlock, ungroupBlock, deleteBlock,
  groupIntoMonolit, ungroupMonolit, deleteMonolit,
  buildBlockTemplateFromBlock,
} from './canvas.js';

let inspectorHandlers = {
  onTestBlock: () => {},
  onRunFromBlock: () => {},
  onTemplatesChanged: () => {},
};

export function setInspectorHandlers(handlers) {
  inspectorHandlers = Object.assign(inspectorHandlers, handlers);
}

export function bindTabs() {
  for (const btn of $$('.tabs button')) {
    btn.addEventListener('click', () => {
      state.tab = btn.dataset.tab;
      for (const b of $$('.tabs button')) b.classList.toggle('active', b === btn);
      for (const page of $$('.tab-page')) page.classList.toggle('active', page.id === 'tab-' + state.tab);
    });
  }
}

export function renderInspector() {
  renderBlockTab();
  renderVarsTab();
  renderStepsTab();
  renderSettingsTab();
}

function paramField(node, p) {
  const wrap = document.createElement('div');
  wrap.className = 'field';
  const label = document.createElement('label');
  label.textContent = p.label + (p.required ? ' *' : '');
  wrap.appendChild(label);
  const cur = node.params[p.key];
  let input;

  if (p.type === 'bool') {
    input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = cur === undefined ? !!p.default : !!cur;
    input.addEventListener('change', () => {
      node.params[p.key] = input.checked;
      pushHistory();
      renderNodes();
      renderStepsTab();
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
      pushHistory();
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
    input.addEventListener('change', () => pushHistory());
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
    input.addEventListener('change', () => pushHistory());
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
    input.addEventListener('change', () => pushHistory());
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

function renderMonolitInspector(el, monolit) {
  const sec = document.createElement('div');
  sec.className = 'insp-section';

  const heading = document.createElement('div');
  heading.className = 'insp-title';
  heading.innerHTML = '<span class="container-pill pill-monolit">MONOLIT</span> &nbsp;Flow Group';
  sec.appendChild(heading);

  const titleField = document.createElement('div');
  titleField.className = 'field';
  const tl = document.createElement('label');
  tl.textContent = 'Monolit title';
  const ti = document.createElement('input');
  ti.type = 'text';
  ti.value = monolit.title || '';
  ti.placeholder = 'e.g. Order Print End-to-End Flow';
  ti.addEventListener('input', () => {
    monolit.title = ti.value;
    renderContainers();
    saveDraft();
  });
  ti.addEventListener('change', () => pushHistory());
  titleField.append(tl, ti);
  sec.appendChild(titleField);

  const descField = document.createElement('div');
  descField.className = 'field';
  const dl = document.createElement('label');
  dl.textContent = 'Flow description';
  const di = document.createElement('textarea');
  di.rows = 5;
  di.value = monolit.description || '';
  di.placeholder = 'Describe the overall flow, purpose, prerequisites, and expected result…';
  di.addEventListener('input', () => {
    monolit.description = di.value;
    renderContainers();
    saveDraft();
  });
  di.addEventListener('change', () => pushHistory());
  descField.append(dl, di);
  sec.appendChild(descField);

  const actions = document.createElement('div');
  actions.style.display = 'flex';
  actions.style.flexDirection = 'column';
  actions.style.gap = '8px';

  const layoutRow = document.createElement('div');
  layoutRow.className = 'block-run-actions';
  const alignBtn = document.createElement('button');
  alignBtn.className = 'small';
  alignBtn.textContent = '⇔ Align centers';
  alignBtn.title = 'Align horizontal centers of all blocks & bricks inside this Monolit';
  alignBtn.addEventListener('click', () => {
    alignMonolitHorizontalCenter(monolit, { spaceEvenly: false });
    pushHistory();
    renderNodes();
    saveDraft();
    flashStatus('Aligned horizontal centers in Monolit');
  });

  const spaceBtn = document.createElement('button');
  spaceBtn.className = 'small';
  spaceBtn.textContent = '↕ Space evenly';
  spaceBtn.title = 'Space all blocks & bricks evenly vertically inside this Monolit';
  spaceBtn.addEventListener('click', () => {
    alignMonolitHorizontalCenter(monolit, { spaceEvenly: true });
    pushHistory();
    renderNodes();
    saveDraft();
    flashStatus('Aligned & spaced Monolit evenly vertically');
  });
  layoutRow.append(alignBtn, spaceBtn);

  const ungroupBtn = document.createElement('button');
  ungroupBtn.textContent = 'Ungroup Monolit (keep contents)';
  ungroupBtn.addEventListener('click', () => ungroupMonolit(monolit.id));

  const delBtn = document.createElement('button');
  delBtn.className = 'danger';
  delBtn.textContent = 'Delete Monolit & all contents';
  delBtn.addEventListener('click', () => {
    if (!confirm('Delete Monolit "' + (monolit.title || 'Monolit') + '" and all blocks/bricks inside it?')) return;
    deleteMonolit(monolit.id, { deleteContents: true });
  });

  actions.append(layoutRow, ungroupBtn, delBtn);
  sec.appendChild(actions);
  el.appendChild(sec);

  // Member overview
  const memSec = document.createElement('div');
  memSec.className = 'insp-section';
  const mt = document.createElement('div');
  mt.className = 'insp-title';
  const allBricks = getMonolitAllNodeIds(monolit);
  mt.textContent = 'Inside Monolit (' + (monolit.blockIds || []).length + ' blocks · ' + allBricks.length + ' bricks)';
  memSec.appendChild(mt);

  for (const bid of monolit.blockIds || []) {
    const b = getBlock(bid);
    if (!b) continue;
    const row = document.createElement('button');
    row.className = 'step-row';
    row.innerHTML = '<span class="container-pill pill-block">BLK</span><span class="step-title"></span>';
    row.querySelector('.step-title').textContent = b.title + ' (' + (b.nodeIds || []).length + ' bricks)';
    row.addEventListener('click', () => selectBlock(b.id));
    memSec.appendChild(row);
  }
  const inBlockIds = new Set();
  for (const bid of monolit.blockIds || []) {
    const b = getBlock(bid);
    if (b) for (const nid of b.nodeIds || []) inBlockIds.add(nid);
  }
  for (const nid of monolit.nodeIds || []) {
    if (inBlockIds.has(nid)) continue;
    const n = getNode(nid);
    if (!n) continue;
    const meta = catalog[n.type] || { icon: '❓', label: n.type };
    const row = document.createElement('button');
    row.className = 'step-row';
    row.innerHTML = '<span class="step-icon">' + meta.icon + '</span><span class="step-title"></span>';
    row.querySelector('.step-title').textContent = n.title || meta.label;
    row.addEventListener('click', () => { selectNode(n.id); scrollToNode(n.id); });
    memSec.appendChild(row);
  }
  el.appendChild(memSec);
}

function renderBlockGroupInspector(el, block) {
  const sec = document.createElement('div');
  sec.className = 'insp-section';

  const heading = document.createElement('div');
  heading.className = 'insp-title';
  heading.innerHTML = '<span class="container-pill pill-block">BLOCK</span> &nbsp;Grouped Bricks (' + (block.nodeIds || []).length + ')';
  sec.appendChild(heading);

  const titleField = document.createElement('div');
  titleField.className = 'field';
  const tl = document.createElement('label');
  tl.textContent = 'Block title';
  const ti = document.createElement('input');
  ti.type = 'text';
  ti.value = block.title || '';
  ti.placeholder = 'e.g. Login sequence';
  ti.addEventListener('input', () => {
    block.title = ti.value;
    renderContainers();
    saveDraft();
  });
  ti.addEventListener('change', () => pushHistory());
  titleField.append(tl, ti);
  sec.appendChild(titleField);

  const descField = document.createElement('div');
  descField.className = 'field';
  const dl = document.createElement('label');
  dl.textContent = 'Description';
  const di = document.createElement('textarea');
  di.rows = 4;
  di.value = block.description || '';
  di.placeholder = 'Describe what this Block does…';
  di.addEventListener('input', () => {
    block.description = di.value;
    renderContainers();
    saveDraft();
  });
  di.addEventListener('change', () => pushHistory());
  descField.append(dl, di);
  sec.appendChild(descField);

  const actions = document.createElement('div');
  actions.style.display = 'flex';
  actions.style.flexDirection = 'column';
  actions.style.gap = '8px';

  const saveTplBtn = document.createElement('button');
  saveTplBtn.className = 'primary';
  saveTplBtn.textContent = '⭐ Save Block to Palette';
  saveTplBtn.title = 'Save this Block as a reusable template in the Saved Blocks palette section';
  saveTplBtn.addEventListener('click', async () => {
    const tpl = buildBlockTemplateFromBlock(block.id);
    if (!tpl) return;
    try {
      const saved = await api.saveBlockTemplate(tpl);
      state.blockTemplates = [saved].concat((state.blockTemplates || []).filter((t) => t.id !== saved.id));
      inspectorHandlers.onTemplatesChanged();
      flashStatus('Saved Block "' + saved.title + '" to Palette');
    } catch (e) {
      flashStatus('Could not save Block template: ' + e.message, true);
    }
  });

  const layoutRow = document.createElement('div');
  layoutRow.className = 'block-run-actions';
  const alignBtn = document.createElement('button');
  alignBtn.className = 'small';
  alignBtn.textContent = '⇔ Align centers';
  alignBtn.title = 'Align horizontal centers of all bricks in this Block';
  alignBtn.addEventListener('click', () => {
    alignNodesHorizontalCenter(block.nodeIds, { spaceEvenly: false });
    pushHistory();
    renderNodes();
    saveDraft();
    flashStatus('Aligned brick horizontal centers');
  });

  const spaceBtn = document.createElement('button');
  spaceBtn.className = 'small';
  spaceBtn.textContent = '↕ Space evenly';
  spaceBtn.title = 'Align horizontal centers & space bricks evenly vertically';
  spaceBtn.addEventListener('click', () => {
    alignNodesHorizontalCenter(block.nodeIds, { spaceEvenly: true });
    pushHistory();
    renderNodes();
    saveDraft();
    flashStatus('Aligned & spaced bricks evenly vertically');
  });
  layoutRow.append(alignBtn, spaceBtn);

  const ungroupBtn = document.createElement('button');
  ungroupBtn.textContent = 'Ungroup Block (keep bricks)';
  ungroupBtn.addEventListener('click', () => ungroupBlock(block.id));

  const delBtn = document.createElement('button');
  delBtn.className = 'danger';
  delBtn.textContent = 'Delete Block & its bricks';
  delBtn.addEventListener('click', () => {
    if (!confirm('Delete Block "' + (block.title || 'Block') + '" and all ' + (block.nodeIds || []).length + ' bricks inside?')) return;
    deleteBlock(block.id, { deleteBricks: true });
  });

  actions.append(saveTplBtn, layoutRow, ungroupBtn, delBtn);
  sec.appendChild(actions);
  el.appendChild(sec);

  // Member bricks list
  const memSec = document.createElement('div');
  memSec.className = 'insp-section';
  const mt = document.createElement('div');
  mt.className = 'insp-title';
  mt.textContent = 'Bricks in this Block';
  memSec.appendChild(mt);
  for (const nid of block.nodeIds || []) {
    const n = getNode(nid);
    if (!n) continue;
    const meta = catalog[n.type] || { icon: '❓', label: n.type };
    const row = document.createElement('button');
    row.className = 'step-row';
    row.innerHTML = '<span class="step-icon">' + meta.icon + '</span><span class="step-title"></span>';
    row.querySelector('.step-title').textContent = n.title || meta.label;
    row.addEventListener('click', () => { selectNode(n.id); scrollToNode(n.id); });
    memSec.appendChild(row);
  }
  el.appendChild(memSec);
}

export function renderBlockTab() {
  const el = $('#tab-block');
  el.innerHTML = '';

  // 1. Selected connection edge
  if (state.sel.edgeId) {
    const e = state.bp.edges.find((x) => x.id === state.sel.edgeId);
    if (!e) {
      el.innerHTML = '<div class="hint">This connection no longer exists.</div>';
      return;
    }
    const from = getNode(e.from);
    const to = getNode(e.to);
    const port = edgePort(e);
    const sec = document.createElement('div');
    sec.className = 'insp-section';
    const info = document.createElement('div');
    info.className = 'edge-info';
    info.innerHTML =
      '<b>Connection (' + esc(port) + ')</b><br>' +
      esc(from ? from.title : e.from) + ' &nbsp;⟶&nbsp; ' + esc(to ? to.title : e.to);
    const del = document.createElement('button');
    del.className = 'danger';
    del.textContent = 'Delete connection (Del)';
    del.addEventListener('click', () => deleteEdge(e.id));
    sec.append(info, del);
    el.appendChild(sec);
    return;
  }

  // 2. Selected Monolit
  const monolitId = selectedMonolitId();
  if (monolitId) {
    const m = getMonolit(monolitId);
    if (m) {
      renderMonolitInspector(el, m);
      return;
    }
  }

  const selNodeIds = selectedNodeIds();
  const selBlockIds = selectedBlockIds();

  // 3. Single selected Block (no additional bricks selected)
  if (selBlockIds.length === 1 && selNodeIds.length === 0) {
    const b = getBlock(selBlockIds[0]);
    if (b) {
      renderBlockGroupInspector(el, b);
      return;
    }
  }

  // 4. Multi-selection (multiple bricks, multiple blocks, or mixed bricks + blocks)
  const totalSelected = selNodeIds.length + selBlockIds.length;
  if (totalSelected > 1) {
    const nodes = selNodeIds.map(getNode).filter(Boolean);
    const blocks = selBlockIds.map(getBlock).filter(Boolean);
    const sec = document.createElement('div');
    sec.className = 'insp-section';
    const t = document.createElement('div');
    t.className = 'insp-title';
    const parts = [];
    if (blocks.length) parts.push(blocks.length + ' block' + (blocks.length === 1 ? '' : 's'));
    if (nodes.length) parts.push(nodes.length + ' brick' + (nodes.length === 1 ? '' : 's'));
    t.textContent = parts.join(' + ') + ' selected';
    sec.appendChild(t);

    const hint = document.createElement('div');
    hint.className = 'muted small';
    hint.style.marginBottom = '10px';
    hint.textContent = 'Group selected bricks into a reusable Block, or combine bricks & blocks into a Monolit (auto-aligns horizontal centers).';
    sec.appendChild(hint);

    const groupActions = document.createElement('div');
    groupActions.style.display = 'flex';
    groupActions.style.flexDirection = 'column';
    groupActions.style.gap = '8px';
    groupActions.style.marginBottom = '12px';

    if (nodes.length >= 2 && blocks.length === 0) {
      const mkBlockBtn = document.createElement('button');
      mkBlockBtn.className = 'primary';
      mkBlockBtn.textContent = '🧱 Group into Block (Ctrl+G)';
      mkBlockBtn.title = 'Group selected bricks into a Block and align their horizontal centers';
      mkBlockBtn.addEventListener('click', () => {
        const blk = groupBricksIntoBlock(selNodeIds);
        if (blk) flashStatus('Grouped ' + nodes.length + ' bricks into "' + blk.title + '" (centers aligned)');
      });
      groupActions.appendChild(mkBlockBtn);
    }

    const mkMonolitBtn = document.createElement('button');
    mkMonolitBtn.className = 'monolit-btn';
    mkMonolitBtn.textContent = '🏛 Group into Monolit';
    mkMonolitBtn.title = 'Group selected bricks and/or blocks into a Monolit and align all horizontal centers';
    mkMonolitBtn.addEventListener('click', () => {
      const m = groupIntoMonolit({ nodeIds: selNodeIds, blockIds: selBlockIds });
      if (m) flashStatus('Grouped into Monolit "' + m.title + '" (centers aligned)');
    });
    groupActions.appendChild(mkMonolitBtn);

    if (nodes.length >= 2) {
      const layoutRow = document.createElement('div');
      layoutRow.className = 'block-run-actions';
      const alignBtn = document.createElement('button');
      alignBtn.className = 'small';
      alignBtn.textContent = '⇔ Align centers';
      alignBtn.addEventListener('click', () => {
        alignNodesHorizontalCenter(selNodeIds, { spaceEvenly: false });
        pushHistory();
        renderNodes();
        saveDraft();
        flashStatus('Aligned horizontal centers');
      });
      const spaceBtn = document.createElement('button');
      spaceBtn.className = 'small';
      spaceBtn.textContent = '↕ Space evenly';
      spaceBtn.addEventListener('click', () => {
        spaceNodesVerticalEvenly(selNodeIds);
        pushHistory();
        renderNodes();
        saveDraft();
        flashStatus('Spaced bricks evenly vertically');
      });
      layoutRow.append(alignBtn, spaceBtn);
      groupActions.appendChild(layoutRow);
    }
    sec.appendChild(groupActions);

    const list = document.createElement('div');
    list.style.marginBottom = '12px';
    for (const b of blocks) {
      const row = document.createElement('button');
      row.className = 'step-row';
      row.innerHTML = '<span class="container-pill pill-block">BLK</span><span class="step-title"></span>';
      row.querySelector('.step-title').textContent = b.title + ' (' + (b.nodeIds || []).length + ' bricks)';
      row.addEventListener('click', () => selectBlock(b.id));
      list.appendChild(row);
    }
    for (const n of nodes) {
      const meta = catalog[n.type] || { icon: '❓', label: n.type };
      const row = document.createElement('button');
      row.className = 'step-row';
      row.innerHTML = '<span class="step-icon">' + meta.icon + '</span><span class="step-title"></span>';
      row.querySelector('.step-title').textContent = n.title || meta.label;
      row.addEventListener('click', () => selectNode(n.id));
      list.appendChild(row);
    }
    sec.appendChild(list);

    if (nodes.length) {
      const allBypassed = nodes.every((n) => Boolean(n.params && n.params.bypass));
      const actions = document.createElement('div');
      actions.style.display = 'flex';
      actions.style.flexDirection = 'column';
      actions.style.gap = '8px';

      const bypBtn = document.createElement('button');
      bypBtn.textContent = allBypassed ? '⤼ Disable Bypass on selected' : '⤼ Enable Bypass on selected';
      bypBtn.addEventListener('click', () => {
        for (const n of nodes) n.params.bypass = !allBypassed;
        pushHistory();
        renderNodes();
        renderBlockTab();
        renderStepsTab();
        saveDraft();
      });

      const dupBtn = document.createElement('button');
      dupBtn.textContent = 'Duplicate ' + nodes.length + ' bricks (Ctrl+D)';
      dupBtn.addEventListener('click', () => duplicateNodes(selNodeIds));

      const delBtn = document.createElement('button');
      delBtn.className = 'danger';
      delBtn.textContent = 'Delete ' + nodes.length + ' bricks (Del)';
      delBtn.addEventListener('click', () => deleteNodes(selNodeIds));

      actions.append(bypBtn, dupBtn, delBtn);
      sec.appendChild(actions);
    }
    el.appendChild(sec);
    return;
  }

  // 5. Single selected Brick
  const n = getNode(selNodeIds[0]);
  if (!n) {
    el.innerHTML = '<div class="hint">Select a <b>brick</b>, <b>Block</b>, or <b>Monolit</b> — or drag on the empty grid to multi-select bricks.<br><br>' +
      '<b>Hierarchy:</b><br>' +
      '• <b>Bricks</b> = individual test actions<br>' +
      '• <b>Blocks</b> = grouped bricks (savable to Palette)<br>' +
      '• <b>Monolits</b> = grouped bricks &amp; blocks describing a flow</div>';
    return;
  }

  const meta = catalog[n.type] || { params: [], label: n.type };

  const issues = state.validation && state.validation.nodeIssues && state.validation.nodeIssues.get(n.id);
  if (issues && (issues.errors.length || issues.warnings.length)) {
    const box = document.createElement('div');
    box.className = 'val-box ' + (issues.errors.length ? 'val-box-err' : 'val-box-warn');
    for (const msg of issues.errors) {
      const d = document.createElement('div');
      d.textContent = '✕ ' + msg;
      box.appendChild(d);
    }
    for (const msg of issues.warnings) {
      const d = document.createElement('div');
      d.textContent = '⚠ ' + msg;
      box.appendChild(d);
    }
    el.appendChild(box);
  }

  // Parent Block / Monolit breadcrumbs
  const parentBlock = findBlockForNode(n.id);
  const parentMonolit = findMonolitForNode(n.id);
  if (parentBlock || parentMonolit) {
    const crumbs = document.createElement('div');
    crumbs.className = 'parent-crumbs';
    if (parentBlock) {
      const btn = document.createElement('button');
      btn.className = 'small';
      btn.innerHTML = '<span class="container-pill pill-block">BLOCK</span> ' + esc(parentBlock.title);
      btn.addEventListener('click', () => selectBlock(parentBlock.id));
      crumbs.appendChild(btn);
    }
    if (parentMonolit) {
      const btn = document.createElement('button');
      btn.className = 'small';
      btn.innerHTML = '<span class="container-pill pill-monolit">MONOLIT</span> ' + esc(parentMonolit.title);
      btn.addEventListener('click', () => selectMonolit(parentMonolit.id));
      crumbs.appendChild(btn);
    }
    el.appendChild(crumbs);
  }

  const sec = document.createElement('div');
  sec.className = 'insp-section';
  const title0 = document.createElement('div');
  title0.className = 'insp-title';
  title0.textContent = 'Brick';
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
  titleInput.addEventListener('change', () => pushHistory());
  titleField.append(titleLabel, titleInput);
  sec.appendChild(titleField);

  const typeLine = document.createElement('div');
  typeLine.className = 'muted small';
  typeLine.textContent = 'Type: ' + n.type + ' (' + meta.label + ')';
  sec.appendChild(typeLine);

  const runActions = document.createElement('div');
  runActions.className = 'block-run-actions';
  const testBrickBtn = document.createElement('button');
  testBrickBtn.className = 'primary small';
  testBrickBtn.textContent = '🧪 Test brick';
  testBrickBtn.title = 'Execute only this brick in the browser (reuses open browser if active)';
  testBrickBtn.addEventListener('click', () => inspectorHandlers.onTestBlock(n.id));

  const runFromBtn = document.createElement('button');
  runFromBtn.className = 'run small';
  runFromBtn.textContent = '▶ Run from here';
  runFromBtn.title = 'Run the flow starting from this brick through the rest of the chain';
  runFromBtn.addEventListener('click', () => inspectorHandlers.onRunFromBlock(n.id));

  runActions.append(testBrickBtn, runFromBtn);
  sec.appendChild(runActions);
  el.appendChild(sec);

  // Bypass Control card
  const bypassCard = document.createElement('div');
  const isBypassed = Boolean(n.params && n.params.bypass);
  bypassCard.className = 'bypass-card' + (isBypassed ? ' active' : '');

  const bypassTop = document.createElement('label');
  bypassTop.className = 'bypass-toggle';
  const bypassCb = document.createElement('input');
  bypassCb.type = 'checkbox';
  bypassCb.checked = isBypassed;
  bypassCb.addEventListener('change', () => {
    n.params.bypass = bypassCb.checked;
    pushHistory();
    renderNodes();
    renderBlockTab();
    renderStepsTab();
    saveDraft();
  });
  const bypassLabel = document.createElement('span');
  bypassLabel.innerHTML = '<b>⤼ Bypass brick</b>';
  bypassTop.append(bypassCb, bypassLabel);
  bypassCard.appendChild(bypassTop);

  const bypassEdge = state.bp.edges.find((e) => e.from === n.id && edgePort(e) === 'bypass');
  const bypassHelp = document.createElement('div');
  bypassHelp.className = 'muted small';
  if (isBypassed) {
    if (bypassEdge) {
      const tgt = getNode(bypassEdge.to);
      bypassHelp.innerHTML = 'Active: jumps directly to <b>' + esc(tgt ? tgt.title : bypassEdge.to) + '</b> (skipping intermediate bricks).';
      const unlink = document.createElement('button');
      unlink.className = 'small';
      unlink.style.marginTop = '6px';
      unlink.textContent = 'Disconnect bypass wire';
      unlink.addEventListener('click', () => deleteEdge(bypassEdge.id));
      bypassCard.append(bypassHelp, unlink);
    } else {
      bypassHelp.textContent = 'Bypass pointer (⤼) is active on the right edge of this brick — drag it to any later brick to skip part of the chain.';
      bypassCard.appendChild(bypassHelp);
    }
  } else {
    bypassHelp.textContent = bypassEdge
      ? 'Bypass is off (saved bypass wire is paused). Toggle on to re-activate.'
      : 'Enable to skip this brick and activate its right-side Bypass output pointer.';
    bypassCard.appendChild(bypassHelp);
  }
  el.appendChild(bypassCard);

  const mainParams = (meta.params || []).filter((p) => p.section !== 'flow');
  if (mainParams.length) {
    const psec = document.createElement('div');
    psec.className = 'insp-section';
    const ptitle = document.createElement('div');
    ptitle.className = 'insp-title';
    ptitle.textContent = 'Parameters';
    psec.appendChild(ptitle);
    for (const p of mainParams) psec.appendChild(paramField(n, p));
    el.appendChild(psec);
  }

  const flowParams = (meta.params || []).filter((p) => p.section === 'flow' && p.key !== 'bypass');
  if (flowParams.length) {
    const fsec = document.createElement('div');
    fsec.className = 'insp-section';
    const ftitle = document.createElement('div');
    ftitle.className = 'insp-title';
    ftitle.textContent = 'Execution & Retry';
    fsec.appendChild(ftitle);
    for (const p of flowParams) fsec.appendChild(paramField(n, p));
    el.appendChild(fsec);
  }

  const btnRow = document.createElement('div');
  btnRow.style.display = 'flex';
  btnRow.style.gap = '8px';
  const dup = document.createElement('button');
  dup.textContent = 'Duplicate (Ctrl+D)';
  dup.addEventListener('click', () => duplicateNode(n.id));
  const del = document.createElement('button');
  del.className = 'danger';
  del.textContent = 'Delete brick';
  del.addEventListener('click', () => deleteNode(n.id));
  btnRow.append(dup, del);
  el.appendChild(btnRow);
}

/* ------------------------------------------------------------- Variables */
export function renderVarsTab() {
  const el = $('#tab-vars');
  el.innerHTML = '';
  const bpName = (state.bp.name || 'untitled').trim() || 'untitled';
  const note = document.createElement('div');
  note.className = 'muted small';
  note.style.marginBottom = '10px';
  note.innerHTML =
    'Values are saved locally in <code>variables/' + esc(bpName) + '.vars.json</code> (gitignored — never synced to GitHub). ' +
    'Reference as <code>${name}</code> or <code>${env.VAR}</code>.';
  el.appendChild(note);

  for (const v of state.bp.variables) el.appendChild(varRow(v));

  const btnRow = document.createElement('div');
  btnRow.style.display = 'flex';
  btnRow.style.gap = '8px';
  btnRow.style.marginTop = '8px';

  const add = document.createElement('button');
  add.textContent = '+ Add variable';
  add.addEventListener('click', () => {
    state.bp.variables.push({ name: 'var' + (state.bp.variables.length + 1), value: '', secret: false });
    pushHistory();
    renderVarsTab();
    renderNodes();
    saveDraft();
  });

  const saveVars = document.createElement('button');
  saveVars.className = 'primary';
  saveVars.textContent = '💾 Save variables';
  saveVars.title = 'Save variable values to local gitignored variables/' + bpName + '.vars.json';
  saveVars.addEventListener('click', async () => {
    try {
      const res = await api.saveVariables(bpName, state.bp.variables);
      flashStatus('Saved variables → ' + (res.varsFile || 'variables/'));
    } catch (e) {
      flashStatus('Save variables failed: ' + e.message, true);
    }
  });

  btnRow.append(add, saveVars);
  el.appendChild(btnRow);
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
  val.placeholder = v.secret ? 'secret value (or use ${env.VAR})' : 'value';
  val.spellcheck = false;
  val.addEventListener('change', () => {
    v.value = val.value;
    pushHistory();
    renderNodes();
    saveDraft();
  });

  const secLabel = document.createElement('label');
  secLabel.className = 'var-secret';
  secLabel.title = 'Secret — value is masked in logs and stripped from localStorage';
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.checked = !!v.secret;
  cb.addEventListener('change', () => {
    v.secret = cb.checked;
    pushHistory();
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
    pushHistory();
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
    for (const k of Object.keys(n.params || {})) {
      if (typeof n.params[k] === 'string') {
        n.params[k] = n.params[k].split('${' + old + '}').join('${' + newName + '}');
      }
    }
  }
  pushHistory();
  renderVarsTab();
  renderNodes();
  renderBlockTab();
  saveDraft();
}

/* ----------------------------------------------------------------- Steps */
export function renderStepsTab() {
  const el = $('#tab-steps');
  el.innerHTML = '';
  if (!state.bp.nodes.length) {
    el.innerHTML = '<div class="hint">Add bricks to see the execution order here.</div>';
    return;
  }
  const { steps, bypassedOver, unconnected } = computeExecutionPlan(state.bp);

  const head = document.createElement('div');
  head.className = 'insp-section';
  const activeCount = steps.filter((s) => !s.bypassed).length;
  const t = document.createElement('div');
  t.className = 'insp-title';
  t.textContent = 'Execution order (' + activeCount + ' active · ' + steps.length + ' in path)';
  head.appendChild(t);

  const list = document.createElement('div');
  let stepIdx = 0;
  for (const s of steps) {
    const label = s.bypassed ? '⤼' : String(++stepIdx);
    list.appendChild(stepRow(label, s.node, s.bypassed ? 'step-bypassed' : '', s.portFromPrev));
  }

  if (bypassedOver.length) {
    const sep = document.createElement('div');
    sep.className = 'muted small step-sep';
    sep.textContent = 'Skipped via bypass / alternate branch (' + bypassedOver.length + '):';
    list.appendChild(sep);
    bypassedOver.forEach((n) => list.appendChild(stepRow('⊘', n, 'step-skipped-over')));
  }

  if (unconnected.length) {
    const sep = document.createElement('div');
    sep.className = 'muted small step-sep';
    sep.textContent = 'Not connected to the flow (' + unconnected.length + '):';
    list.appendChild(sep);
    unconnected.forEach((n) => list.appendChild(stepRow('—', n, 'step-unconnected')));
  }
  head.appendChild(list);

  const arrange = document.createElement('button');
  arrange.textContent = '⇊ Auto-arrange bricks';
  arrange.style.marginTop = '8px';
  arrange.addEventListener('click', autoArrange);
  head.appendChild(arrange);
  el.appendChild(head);
}

function stepRow(num, n, extraClass = '', portFromPrev = null) {
  const meta = catalog[n.type] || { icon: '❓', label: n.type };
  const row = document.createElement('button');
  row.className = 'step-row ' + extraClass;
  const tag = portFromPrev && portFromPrev !== 'out' ? ' <span class="step-port-tag">' + esc(portFromPrev) + '</span>' : '';
  row.innerHTML =
    '<span class="step-num">' + esc(num) + '</span>' +
    '<span class="step-icon">' + meta.icon + '</span>' +
    '<span class="step-title"></span>' + tag;
  row.querySelector('.step-title').textContent = n.title || meta.label;
  row.title = 'Select this brick';
  row.addEventListener('click', () => {
    selectNode(n.id);
    scrollToNode(n.id);
  });
  return row;
}

export function autoArrange() {
  const { steps, bypassedOver, unconnected } = computeExecutionPlan(state.bp);
  let y = 80;
  for (const s of steps) {
    s.node.x = 120;
    s.node.y = y;
    y += 170;
  }
  let by = 80;
  for (const n of bypassedOver) {
    n.x = 440;
    n.y = by;
    by += 170;
  }
  for (const n of unconnected) {
    n.x = 120;
    n.y = y;
    y += 170;
  }
  pushHistory();
  renderNodes();
  saveDraft();
}

/* -------------------------------------------------------------- Settings */
export function renderSettingsTab() {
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
    inputEl.addEventListener('change', () => { onChange(inputEl); pushHistory(); });
    sec.appendChild(f);
  };

  const pathInput = document.createElement('input');
  pathInput.type = 'text';
  pathInput.value = s.browserPath || '';
  pathInput.placeholder = 'auto-detect (Chrome → Edge → Chromium)';
  pathInput.spellcheck = false;
  mk('Browser executable path', pathInput, (i) => { s.browserPath = i.value.trim(); saveDraft(); },
    'Leave empty to auto-detect Chrome, Edge, Chromium, or Brave (cross-platform).');

  const headless = document.createElement('input');
  headless.type = 'checkbox';
  headless.checked = !!s.headless;
  mk('Headless mode', headless, (i) => { s.headless = i.checked; saveDraft(); },
    'Run the browser without a visible window.');

  const keepOpen = document.createElement('input');
  keepOpen.type = 'checkbox';
  keepOpen.checked = !!s.keepOpen;
  mk('Keep browser open after run', keepOpen, (i) => { s.keepOpen = i.checked; saveDraft(); },
    'Keep the browser window open after completion for inspection or resuming recording.');

  const timeout = document.createElement('input');
  timeout.type = 'number';
  timeout.value = s.stepTimeoutMs || 20000;
  timeout.min = 1000;
  timeout.step = 1000;
  mk('Step timeout (ms)', timeout, (i) => { s.stepTimeoutMs = Number(i.value) || 20000; saveDraft(); },
    'Default auto-wait & step budget for bricks whose own Timeout is 0.');

  const cont = document.createElement('input');
  cont.type = 'checkbox';
  cont.checked = !!s.continueOnError;
  mk('Continue on error', cont, (i) => { s.continueOnError = i.checked; saveDraft(); },
    'Keep executing remaining bricks after a failure.');

  const teardown = document.createElement('input');
  teardown.type = 'text';
  teardown.value = s.teardownBlueprint || '';
  teardown.placeholder = 'optional blueprint name (e.g. logout-cleanup)';
  teardown.spellcheck = false;
  mk('Teardown blueprint (finally)', teardown, (i) => { s.teardownBlueprint = i.value.trim(); saveDraft(); },
    'Runs automatically at the end of a run — even after a failure — before closing the browser.');

  el.appendChild(sec);
}
