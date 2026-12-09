/**
 * Right-hand inspector panels:
 *  - Block tab (with prominent Bypass toggle & connected bypass target info,
 *    parameters, execution controls, validation alerts, Duplicate/Delete)
 *  - Variables tab (${var} and ${env.VAR} secret management)
 *  - Steps tab (active path, bypassed blocks, bypassed-over chain, auto-arrange)
 *  - Settings tab (browser path, headless, keepOpen, timeout, continueOnError, teardown)
 */
import { $, $$, catalog, state, esc, getNode, pushHistory, saveDraft, selectedNodeIds, flashStatus } from './state.js';
import { computeExecutionPlan, edgePort } from './graph.js';
import { api } from './api.js';
import { renderNodes, selectNode, scrollToNode, deleteNode, deleteNodes, deleteEdge, duplicateNode, duplicateNodes } from './canvas.js';

let inspectorHandlers = {
  onTestBlock: () => {},
  onRunFromBlock: () => {},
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

export function renderBlockTab() {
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

  const selIds = selectedNodeIds();
  if (selIds.length > 1) {
    const nodes = selIds.map(getNode).filter(Boolean);
    const sec = document.createElement('div');
    sec.className = 'insp-section';
    const t = document.createElement('div');
    t.className = 'insp-title';
    t.textContent = nodes.length + ' blocks selected';
    sec.appendChild(t);

    const hint = document.createElement('div');
    hint.className = 'muted small';
    hint.style.marginBottom = '10px';
    hint.textContent = 'Drag any selected block on the canvas to move the whole group together, or apply bulk actions below.';
    sec.appendChild(hint);

    const list = document.createElement('div');
    list.style.marginBottom = '12px';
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
    dupBtn.textContent = 'Duplicate ' + nodes.length + ' blocks (Ctrl+D)';
    dupBtn.addEventListener('click', () => duplicateNodes(selIds));

    const delBtn = document.createElement('button');
    delBtn.className = 'danger';
    delBtn.textContent = 'Delete ' + nodes.length + ' blocks (Del)';
    delBtn.addEventListener('click', () => deleteNodes(selIds));

    actions.append(bypBtn, dupBtn, delBtn);
    sec.appendChild(actions);
    el.appendChild(sec);
    return;
  }

  const n = getNode(selIds[0]);
  if (!n) {
    el.innerHTML = '<div class="hint">Select a block or drag on the empty grid to multi-select blocks.<br><br>' +
      'Click any <b>connection line</b> to select and delete it (click its <b>✕</b> badge or press <b>Delete</b>).<br><br>' +
      'Enable <b>Bypass</b> on any block to skip it and activate its right-side <b>⤼ Bypass pointer</b> to jump past intermediate blocks.</div>';
    return;
  }

  const meta = catalog[n.type] || { params: [], label: n.type };

  // Inline validation alert for this block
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

  // Block identity section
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
  titleInput.addEventListener('change', () => pushHistory());
  titleField.append(titleLabel, titleInput);
  sec.appendChild(titleField);

  const typeLine = document.createElement('div');
  typeLine.className = 'muted small';
  typeLine.textContent = 'Type: ' + n.type + ' (' + meta.label + ')';
  sec.appendChild(typeLine);

  const runActions = document.createElement('div');
  runActions.className = 'block-run-actions';
  const testBlockBtn = document.createElement('button');
  testBlockBtn.className = 'primary small';
  testBlockBtn.textContent = '🧪 Test block';
  testBlockBtn.title = 'Execute only this block in the browser (reuses open browser if active)';
  testBlockBtn.addEventListener('click', () => inspectorHandlers.onTestBlock(n.id));

  const runFromBtn = document.createElement('button');
  runFromBtn.className = 'run small';
  runFromBtn.textContent = '▶ Run from here';
  runFromBtn.title = 'Run the flow starting from this block through the rest of the chain';
  runFromBtn.addEventListener('click', () => inspectorHandlers.onRunFromBlock(n.id));

  runActions.append(testBlockBtn, runFromBtn);
  sec.appendChild(runActions);
  el.appendChild(sec);

  // Prominent Bypass Control card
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
  bypassLabel.innerHTML = '<b>⤼ Bypass block</b>';
  bypassTop.append(bypassCb, bypassLabel);
  bypassCard.appendChild(bypassTop);

  const bypassEdge = state.bp.edges.find((e) => e.from === n.id && edgePort(e) === 'bypass');
  const bypassHelp = document.createElement('div');
  bypassHelp.className = 'muted small';
  if (isBypassed) {
    if (bypassEdge) {
      const tgt = getNode(bypassEdge.to);
      bypassHelp.innerHTML = 'Active: jumps directly to <b>' + esc(tgt ? tgt.title : bypassEdge.to) + '</b> (skipping intermediate blocks).';
      const unlink = document.createElement('button');
      unlink.className = 'small';
      unlink.style.marginTop = '6px';
      unlink.textContent = 'Disconnect bypass wire';
      unlink.addEventListener('click', () => deleteEdge(bypassEdge.id));
      bypassCard.append(bypassHelp, unlink);
    } else {
      bypassHelp.textContent = 'Bypass pointer (⤼) is active on the right edge of this block — drag it to any later block to skip part of the chain, or leave unwired to skip only this block.';
      bypassCard.appendChild(bypassHelp);
    }
  } else {
    bypassHelp.textContent = bypassEdge
      ? 'Bypass is off (saved bypass wire is paused). Toggle on to re-activate.'
      : 'Enable to skip this block and activate its right-side Bypass output pointer.';
    bypassCard.appendChild(bypassHelp);
  }
  el.appendChild(bypassCard);

  // Main parameters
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

  // Flow / Execution parameters (retries, delayMs)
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
  del.textContent = 'Delete block';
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
    el.innerHTML = '<div class="hint">Add blocks to see the execution order here.</div>';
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
  arrange.textContent = '⇊ Auto-arrange blocks';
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
  row.title = 'Select this block';
  row.addEventListener('click', () => {
    selectNode(n.id);
    scrollToNode(n.id);
  });
  return row;
}

export function autoArrange() {
  const { steps, bypassedOver, unconnected } = computeExecutionPlan(state.bp);
  let y = 60;
  for (const s of steps) {
    s.node.x = 80;
    s.node.y = y;
    y += 170;
  }
  let by = 60;
  for (const n of bypassedOver) {
    n.x = 390;
    n.y = by;
    by += 170;
  }
  for (const n of unconnected) {
    n.x = 80;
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
    'Keep the browser window open after completion for manual inspection.');

  const timeout = document.createElement('input');
  timeout.type = 'number';
  timeout.value = s.stepTimeoutMs || 20000;
  timeout.min = 1000;
  timeout.step = 1000;
  mk('Step timeout (ms)', timeout, (i) => { s.stepTimeoutMs = Number(i.value) || 20000; saveDraft(); },
    'Default auto-wait & step budget for blocks whose own Timeout is 0.');

  const cont = document.createElement('input');
  cont.type = 'checkbox';
  cont.checked = !!s.continueOnError;
  mk('Continue on error', cont, (i) => { s.continueOnError = i.checked; saveDraft(); },
    'Keep executing remaining blocks after a failure.');

  const teardown = document.createElement('input');
  teardown.type = 'text';
  teardown.value = s.teardownBlueprint || '';
  teardown.placeholder = 'optional blueprint name (e.g. logout-cleanup)';
  teardown.spellcheck = false;
  mk('Teardown blueprint (finally)', teardown, (i) => { s.teardownBlueprint = i.value.trim(); saveDraft(); },
    'Runs automatically at the end of a run — even after a failure — before closing the browser.');

  el.appendChild(sec);
}
