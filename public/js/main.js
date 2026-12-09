/**
 * WebFlow modular editor entry point.
 */
import {
  $, catalog, state, emptyBlueprint, normalizeBP,
  resetHistory, undo, redo, updateUndoButtons,
  saveDraft, loadDraft, flashStatus, selectedNodeIds, clearSelection,
} from './state.js';
import { api } from './api.js';
import {
  bindCanvas, setCanvasCallbacks, renderNodes, addNodeOfType,
  deleteNodes, deleteEdge, duplicateNodes, setZoom, fitToView, selectNodes,
  copySelectedNodes, pasteClipboardNodes,
} from './canvas.js';
import { bindTabs, renderInspector, renderBlockTab, renderStepsTab, setInspectorHandlers } from './inspector.js';
import { startRun, testBlock, runFromBlock, stopRun, setRunUI, appendLine, setRunnerImageHandler, updateResumeButton } from './runner.js';
import { openRecordModal, resumeRecordingFromRun, setRecorderImportHandler } from './recorder.js';
import { openLoadModal, openHistoryModal, openValidateModal, openImageModal } from './modals.js';

function renderAll() {
  $('#bp-name').value = state.bp.name || '';
  renderNodes();
  renderInspector();
  updateUndoButtons();
}

function applyBlueprint(bp) {
  state.bp = normalizeBP(bp);
  clearSelection();
  state.nodeStatus = {};
  resetHistory();
  renderAll();
  saveDraft();
}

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
      b.draggable = true;
      b.dataset.type = m.type;
      b.innerHTML = '<span class="pal-icon">' + m.icon + '</span><span class="pal-label"></span>';
      b.querySelector('.pal-label').textContent = m.label;
      b.title = (m.help ? m.help + ' — ' : '') + 'Drag onto the grid or click to add';
      b.addEventListener('click', () => addNodeOfType(m.type));
      b.addEventListener('dragstart', (ev) => {
        if (!ev.dataTransfer) return;
        ev.dataTransfer.setData('application/x-webflow-block', m.type);
        ev.dataTransfer.setData('text/plain', m.type);
        ev.dataTransfer.effectAllowed = 'copy';
        b.classList.add('dragging');
      });
      b.addEventListener('dragend', () => b.classList.remove('dragging'));
      wrap.appendChild(b);
    }
  }
}

async function saveToServer() {
  const name = (state.bp.name || 'untitled').trim() || 'untitled';
  try {
    await api.saveBlueprint(name, state.bp);
    flashStatus('Saved ✓');
  } catch (e) {
    flashStatus('Save failed: ' + e.message, true);
  }
}

async function loadDemo() {
  if (state.bp.nodes.length && !confirm('Replace the current blueprint with the demo flow?')) return;
  try {
    const bp = await api.getBlueprint('sample-dashboard-flow');
    applyBlueprint(bp);
    flashStatus('Demo blueprint loaded — press ▶ Run');
  } catch (err) {
    alert('Could not load the demo blueprint: ' + err.message);
  }
}

function bindToolbar() {
  $('#btn-new').addEventListener('click', () => {
    if (state.bp.nodes.length && !confirm('Start a new blueprint? Unsaved changes will be lost.')) return;
    applyBlueprint(emptyBlueprint());
  });
  $('#btn-save').addEventListener('click', saveToServer);
  $('#btn-load').addEventListener('click', () => openLoadModal(applyBlueprint));
  $('#btn-history').addEventListener('click', openHistoryModal);
  $('#btn-validate').addEventListener('click', openValidateModal);
  $('#btn-demo').addEventListener('click', loadDemo);
  $('#btn-settings').addEventListener('click', () => {
    const btn = $('.tabs button[data-tab="settings"]');
    if (btn) btn.click();
  });
  $('#btn-undo').addEventListener('click', () => { if (undo()) renderAll(); });
  $('#btn-redo').addEventListener('click', () => { if (redo()) renderAll(); });
  $('#btn-zoom-out').addEventListener('click', () => setZoom(state.zoom - 0.15));
  $('#btn-zoom-reset').addEventListener('click', () => setZoom(1));
  $('#btn-zoom-in').addEventListener('click', () => setZoom(state.zoom + 0.15));
  $('#btn-zoom-fit').addEventListener('click', fitToView);
  $('#btn-run').addEventListener('click', () => startRun());
  $('#btn-run-from').addEventListener('click', () => {
    const sel = selectedNodeIds();
    if (sel.length === 1) runFromBlock(sel[0]);
  });
  $('#btn-stop').addEventListener('click', stopRun);
  $('#btn-record').addEventListener('click', openRecordModal);
  $('#btn-resume-rec').addEventListener('click', resumeRecordingFromRun);
  $('#btn-clear-log').addEventListener('click', () => { $('#log').innerHTML = ''; });

  const nameInput = $('#bp-name');
  nameInput.addEventListener('input', () => {
    state.bp.name = nameInput.value;
    saveDraft();
  });
}

function bindKeyboard() {
  document.addEventListener('keydown', (e) => {
    const tag = (e.target.tagName || '').toLowerCase();
    const typing = tag === 'input' || tag === 'textarea' || tag === 'select';
    const mod = e.ctrlKey || e.metaKey;

    if ((e.key === 'Delete' || e.key === 'Backspace') && !typing) {
      const selIds = selectedNodeIds();
      if (selIds.length) deleteNodes(selIds);
      else if (state.sel.edgeId) deleteEdge(state.sel.edgeId);
      e.preventDefault();
    } else if (mod && e.key.toLowerCase() === 'a' && !typing) {
      if (state.bp.nodes.length) {
        e.preventDefault();
        selectNodes(state.bp.nodes.map((n) => n.id));
      }
    } else if (mod && e.key.toLowerCase() === 's') {
      e.preventDefault();
      saveToServer();
    } else if (mod && e.key === 'Enter') {
      e.preventDefault();
      startRun();
    } else if (mod && e.key.toLowerCase() === 'z' && !e.shiftKey && !typing) {
      e.preventDefault();
      if (undo()) renderAll();
    } else if (mod && (e.key.toLowerCase() === 'y' || (e.shiftKey && e.key.toLowerCase() === 'z')) && !typing) {
      e.preventDefault();
      if (redo()) renderAll();
    } else if (mod && e.key.toLowerCase() === 'c' && !typing) {
      const n = copySelectedNodes();
      if (n) {
        e.preventDefault();
        flashStatus('Copied ' + n + ' block' + (n === 1 ? '' : 's'));
      }
    } else if (mod && e.key.toLowerCase() === 'v' && !typing) {
      const pasted = pasteClipboardNodes();
      if (pasted.length) {
        e.preventDefault();
        flashStatus('Pasted ' + pasted.length + ' block' + (pasted.length === 1 ? '' : 's'));
      }
    } else if (mod && e.key.toLowerCase() === 'd' && !typing) {
      const selIds = selectedNodeIds();
      if (selIds.length) {
        e.preventDefault();
        duplicateNodes(selIds);
      }
    }
  });
}

async function init() {
  setCanvasCallbacks({
    onSelectChange: (switchTab) => {
      renderBlockTab();
      setRunUI();
      if (switchTab) {
        const btn = $('.tabs button[data-tab="block"]');
        if (btn) btn.click();
      }
    },
    onGraphChange: () => {
      renderStepsTab();
    },
    onTestBlock: (nodeId) => testBlock(nodeId),
  });
  setInspectorHandlers({
    onTestBlock: (nodeId) => testBlock(nodeId),
    onRunFromBlock: (nodeId) => runFromBlock(nodeId),
  });
  setRunnerImageHandler(openImageModal);
  setRecorderImportHandler(() => renderAll());

  bindToolbar();
  bindCanvas();
  bindKeyboard();
  bindTabs();

  try {
    const meta = await api.getBlocks();
    for (const m of meta) catalog[m.type] = m;
    renderPalette();
  } catch (e) {
    appendLine('lg-fail', 'Could not load block palette: ' + e.message);
  }

  const draft = loadDraft();
  if (draft) state.bp = draft;
  resetHistory();
  setZoom(1);
  renderAll();

  // Detect any still-open browser from a previous run even after page reload
  try {
    const health = await api.getHealth();
    if (health && health.liveBrowser) {
      state.lastRun = { id: health.liveBrowser.runId, status: 'passed', browserOpen: true, lastUrl: health.liveBrowser.url || '' };
      updateResumeButton(true, true);
    }
  } catch { /* ignore */ }
}

init();
