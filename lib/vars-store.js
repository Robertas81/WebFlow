'use strict';
/**
 * Separate local storage for blueprint variable values (`variables/<name>.vars.json`).
 * The `variables/` directory is gitignored so credentials, URLs, and environment
 * values are never committed or synced to GitHub while `blueprints/<name>.json`
 * retains only the variable schema (`name` + `secret` flag, empty `value`).
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

function varsFilePath(variablesDir, name) {
  if (!variablesDir) return null;
  const raw = String(name || '');
  if (raw.includes('..') || raw.includes('/') || raw.includes('\\') || raw.includes('\0')) return null;
  let n = raw.replace(/\.vars\.json$/i, '').replace(/\.json$/i, '');
  n = n.replace(/[^A-Za-z0-9 _.\-]/g, '').trim();
  if (!n || n === '.' || n === '..') return null;
  const file = n + '.vars.json';
  const full = path.resolve(variablesDir, file);
  const base = path.resolve(variablesDir) + path.sep;
  if (!full.startsWith(base)) return null;
  return { file, full, name: n };
}

function normalizeVarsList(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((v) => v && v.name)
    .map((v) => ({
      name: String(v.name),
      value: v.value === undefined || v.value === null ? '' : String(v.value),
      secret: Boolean(v.secret),
    }));
}

/**
 * Return a copy of `bp` safe for Git: keeps variable names & secret flags so
 * teammates see which variables a flow expects, but strips every `value` to "".
 */
function stripVariableValues(bp) {
  const clone = JSON.parse(JSON.stringify(bp));
  if (Array.isArray(clone.variables)) {
    clone.variables = normalizeVarsList(clone.variables).map((v) => ({
      name: v.name,
      value: '',
      secret: v.secret,
    }));
  }
  return clone;
}

/**
 * Merge variable values loaded from `variables/<name>.vars.json` into a blueprint.
 * Stored local values take precedence over blank blueprint declarations; if no
 * local vars file exists yet, any legacy inline values in the blueprint still work.
 */
function mergeBlueprintVariables(bp, externalVars) {
  const out = Object.assign({}, bp);
  const bpVars = normalizeVarsList(bp.variables);
  const extVars = normalizeVarsList(externalVars);
  if (!extVars.length) {
    out.variables = bpVars;
    return out;
  }
  const extByName = new Map(extVars.map((v) => [v.name, v]));
  const merged = [];
  const seen = new Set();
  for (const v of bpVars) {
    seen.add(v.name);
    const ext = extByName.get(v.name);
    if (ext) {
      merged.push({
        name: v.name,
        value: ext.value !== '' ? ext.value : v.value,
        secret: v.secret || ext.secret,
      });
    } else {
      merged.push(v);
    }
  }
  for (const ext of extVars) {
    if (!seen.has(ext.name)) merged.push(ext);
  }
  out.variables = merged;
  return out;
}

async function readVariablesFile(variablesDir, name) {
  const target = varsFilePath(variablesDir, name);
  if (!target) return [];
  try {
    const raw = JSON.parse(await fsp.readFile(target.full, 'utf8'));
    return normalizeVarsList(raw.variables || raw);
  } catch {
    return [];
  }
}

function readVariablesFileSync(variablesDir, name) {
  const target = varsFilePath(variablesDir, name);
  if (!target) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(target.full, 'utf8'));
    return normalizeVarsList(raw.variables || raw);
  } catch {
    return [];
  }
}

async function writeVariablesFile(variablesDir, name, variables) {
  const target = varsFilePath(variablesDir, name);
  if (!target) return null;
  const clean = normalizeVarsList(variables);
  await fsp.mkdir(variablesDir, { recursive: true });
  const payload = {
    schemaVersion: 1,
    blueprint: target.name,
    variables: clean,
  };
  await fsp.writeFile(target.full, JSON.stringify(payload, null, 2));
  return target;
}

async function deleteVariablesFile(variablesDir, name) {
  const target = varsFilePath(variablesDir, name);
  if (!target) return;
  try { await fsp.unlink(target.full); } catch { /* ignore ENOENT */ }
}

module.exports = {
  varsFilePath,
  normalizeVarsList,
  stripVariableValues,
  mergeBlueprintVariables,
  readVariablesFile,
  readVariablesFileSync,
  writeVariablesFile,
  deleteVariablesFile,
};
