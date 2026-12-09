/**
 * Modals: Load/Save/Upload/Download Blueprints, Run History viewer,
 * Pre-flight Validation report, and Screenshot Lightbox.
 */
import { $, state, esc, flashStatus } from './state.js';
import { api } from './api.js';
import { loadPastRunIntoLog } from './runner.js';

export function closeModal() {
  $('#modal-backdrop').classList.add('hidden');
}

export function downloadCurrent() {
  const safeClone = JSON.parse(JSON.stringify(state.bp));
  if (Array.isArray(safeClone.variables)) {
    safeClone.variables = safeClone.variables.map((v) => ({ name: v.name, value: '', secret: !!v.secret }));
  }
  const blob = new Blob([JSON.stringify(safeClone, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = (state.bp.name || 'blueprint').replace(/[^A-Za-z0-9 _.-]/g, '') + '.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

export function openImageModal(src, caption = '') {
  const backdrop = $('#modal-backdrop');
  backdrop.classList.remove('hidden');
  const modal = $('#modal');
  modal.innerHTML =
    '<div class="modal-card modal-wide">' +
    '<div class="modal-title">🖼 Screenshot</div>' +
    '<div class="muted small" style="margin-bottom:10px;">' + esc(caption) + '</div>' +
    '<div class="img-preview-wrap"><img src="' + esc(src) + '" alt="Run screenshot"></div>' +
    '<div class="modal-actions" style="margin-top:12px;">' +
    '<a class="file-btn" href="' + esc(src) + '" target="_blank" rel="noopener">Open in new tab</a>' +
    '<span class="spacer"></span>' +
    '<button id="btn-close-modal">Close</button>' +
    '</div></div>';
  $('#btn-close-modal').addEventListener('click', closeModal);
  backdrop.onclick = (e) => { if (e.target === backdrop) closeModal(); };
}

export function openLoadModal(applyBlueprint) {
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
      const list = await api.listBlueprints();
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
            const bp = await api.getBlueprint(item.name);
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
          await api.deleteBlueprint(item.name);
          openLoadModal(applyBlueprint);
        });
        row.append(info, load, del);
        wrap.appendChild(row);
      }
    } catch (err) {
      $('#bp-list').innerHTML = '<div class="lg-fail">Could not load list: ' + esc(err.message) + '</div>';
    }
  })();
}

export function openHistoryModal() {
  const backdrop = $('#modal-backdrop');
  backdrop.classList.remove('hidden');
  const modal = $('#modal');
  modal.innerHTML =
    '<div class="modal-card">' +
    '<div class="modal-title">📜 Recent runs (persisted)</div>' +
    '<div id="runs-list" class="bp-list"><div class="muted">Loading…</div></div>' +
    '<div class="modal-actions">' +
    '<span class="spacer"></span>' +
    '<button id="btn-close-modal">Close</button>' +
    '</div></div>';

  $('#btn-close-modal').addEventListener('click', closeModal);
  backdrop.onclick = (e) => { if (e.target === backdrop) closeModal(); };

  (async () => {
    try {
      const list = await api.listRuns();
      const wrap = $('#runs-list');
      wrap.innerHTML = '';
      if (!list.length) {
        wrap.innerHTML = '<div class="muted">No runs recorded yet.</div>';
        return;
      }
      for (const item of list) {
        const row = document.createElement('div');
        row.className = 'bp-row';
        const info = document.createElement('div');
        info.className = 'bp-info';
        const nm = document.createElement('div');
        nm.className = 'bp-name2';
        const badgeClass = item.status === 'passed' ? 'lg-pass' : (item.status === 'failed' ? 'lg-fail' : 'lg-warn');
        nm.innerHTML = '<span class="' + badgeClass + '">' + esc(String(item.status || '').toUpperCase()) + '</span> &nbsp;' + esc(item.name || item.id);
        const metaLine = document.createElement('div');
        metaLine.className = 'muted small';
        metaLine.textContent =
          'ID ' + item.id + ' · passed ' + (item.passed || 0) + ', failed ' + (item.failed || 0) +
          (item.skipped ? ', skipped ' + item.skipped : '') +
          (item.startedAt ? ' · ' + new Date(item.startedAt).toLocaleString() : '');
        info.append(nm, metaLine);

        const view = document.createElement('button');
        view.textContent = 'View log';
        view.addEventListener('click', async () => {
          try {
            const full = await api.getRun(item.id);
            loadPastRunIntoLog(full);
            closeModal();
          } catch (err) {
            alert('Could not load run: ' + err.message);
          }
        });
        row.append(info, view);
        wrap.appendChild(row);
      }
    } catch (err) {
      $('#runs-list').innerHTML = '<div class="lg-fail">Could not load runs: ' + esc(err.message) + '</div>';
    }
  })();
}

export async function openValidateModal() {
  const backdrop = $('#modal-backdrop');
  backdrop.classList.remove('hidden');
  const modal = $('#modal');
  modal.innerHTML = '<div class="modal-card"><div class="modal-title">Pre-flight validation</div><div class="muted">Validating…</div></div>';
  backdrop.onclick = (e) => { if (e.target === backdrop) closeModal(); };

  try {
    const res = await api.validateBlueprint(state.bp);
    const items = [];
    for (const e of res.errors || []) items.push('<div class="val-item val-err">✕ ' + esc(e.message) + '</div>');
    for (const w of res.warnings || []) items.push('<div class="val-item val-warn">⚠ ' + esc(w.message) + '</div>');
    if (!items.length) items.push('<div class="val-item val-ok">✓ Blueprint is valid and ready to run!</div>');

    modal.innerHTML =
      '<div class="modal-card">' +
      '<div class="modal-title">Pre-flight validation (' + (res.valid ? 'PASSED' : 'ERRORS FOUND') + ')</div>' +
      '<div class="bp-list">' + items.join('') + '</div>' +
      '<div class="modal-actions">' +
      '<span class="spacer"></span>' +
      '<button id="btn-close-modal">Close</button>' +
      '</div></div>';
    $('#btn-close-modal').addEventListener('click', closeModal);
  } catch (err) {
    modal.innerHTML =
      '<div class="modal-card">' +
      '<div class="modal-title">Validation failed</div>' +
      '<div class="lg-fail">' + esc(err.message) + '</div>' +
      '<div class="modal-actions"><span class="spacer"></span><button id="btn-close-modal">Close</button></div></div>';
    $('#btn-close-modal').addEventListener('click', closeModal);
  }
}
