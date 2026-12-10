'use strict';
/**
 * Persistent store for reusable Block templates (`block-templates/*.json`).
 * A Block template bundles a named group of bricks (title, description,
 * relative brick layout, and internal edges) so it appears in the Palette's
 * "Saved Blocks" section and can be clicked or dragged onto any flow grid.
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { randomUUID } = require('crypto');

function templateFilePath(dir, idOrName) {
  if (!dir) return null;
  const raw = String(idOrName || '');
  if (raw.includes('..') || raw.includes('/') || raw.includes('\\') || raw.includes('\0')) return null;
  let clean = raw.replace(/\.json$/i, '').replace(/[^A-Za-z0-9 _.\-]/g, '').trim();
  if (!clean || clean === '.' || clean === '..') return null;
  const file = clean + '.json';
  const full = path.resolve(dir, file);
  const base = path.resolve(dir) + path.sep;
  if (!full.startsWith(base)) return null;
  return { file, full, id: clean };
}

function normalizeTemplate(tpl) {
  const src = tpl && typeof tpl === 'object' ? tpl : {};
  const id = String(src.id || ('blk-' + randomUUID().slice(0, 8))).replace(/[^A-Za-z0-9 _.\-]/g, '').trim() || ('blk-' + randomUUID().slice(0, 8));
  const title = String(src.title || 'Saved Block').trim() || 'Saved Block';
  const description = String(src.description || '');
  const nodes = Array.isArray(src.nodes)
    ? src.nodes.filter((n) => n && n.id && n.type).map((n) => ({
      id: String(n.id),
      type: String(n.type),
      title: typeof n.title === 'string' ? n.title : '',
      dx: Number.isFinite(Number(n.dx)) ? Number(n.dx) : (Number.isFinite(Number(n.x)) ? Number(n.x) : 0),
      dy: Number.isFinite(Number(n.dy)) ? Number(n.dy) : (Number.isFinite(Number(n.y)) ? Number(n.y) : 0),
      params: (n.params && typeof n.params === 'object') ? Object.assign({}, n.params) : {},
    }))
    : [];
  const nodeIdSet = new Set(nodes.map((n) => n.id));
  const edges = Array.isArray(src.edges)
    ? src.edges
      .filter((e) => e && nodeIdSet.has(String(e.from)) && nodeIdSet.has(String(e.to)))
      .map((e, i) => ({
        id: e.id ? String(e.id) : 'te' + (i + 1),
        from: String(e.from),
        to: String(e.to),
        port: e.port ? String(e.port) : 'out',
      }))
    : [];

  return {
    schemaVersion: 1,
    id,
    title,
    description,
    updatedAt: Number(src.updatedAt) || Date.now(),
    nodes,
    edges,
  };
}

async function listBlockTemplates(dir) {
  await fsp.mkdir(dir, { recursive: true });
  const files = await fsp.readdir(dir);
  const items = [];
  for (const f of files) {
    if (!f.endsWith('.json')) continue;
    try {
      const raw = JSON.parse(await fsp.readFile(path.join(dir, f), 'utf8'));
      items.push(normalizeTemplate(raw));
    } catch { /* ignore invalid json */ }
  }
  items.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return items;
}

async function saveBlockTemplate(dir, tpl) {
  const norm = normalizeTemplate(Object.assign({}, tpl, { updatedAt: Date.now() }));
  if (!norm.nodes.length) throw new Error('Block template must contain at least one brick');
  const target = templateFilePath(dir, norm.id);
  if (!target) throw new Error('Invalid block template ID');
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(target.full, JSON.stringify(norm, null, 2));
  return norm;
}

async function deleteBlockTemplate(dir, id) {
  const target = templateFilePath(dir, id);
  if (!target) return false;
  try {
    await fsp.unlink(target.full);
    return true;
  } catch (e) {
    if (e && e.code === 'ENOENT') return false;
    throw e;
  }
}

module.exports = {
  templateFilePath,
  normalizeTemplate,
  listBlockTemplates,
  saveBlockTemplate,
  deleteBlockTemplate,
};
