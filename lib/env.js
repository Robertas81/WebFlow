'use strict';
/**
 * Minimal zero-dependency .env file loader and secret/environment helpers.
 * Supports ${env.VAR_NAME} references in blueprints so credentials never have
 * to be committed to JSON files.
 */
const fs = require('fs');
const path = require('path');

function parseEnvContent(text) {
  const out = {};
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    let key = line.slice(0, eq).trim();
    if (key.startsWith('export ')) key = key.slice(7).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      const quote = val[0];
      val = val.slice(1, -1);
      if (quote === '"') {
        val = val.replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\t/g, '\t').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
      }
    } else {
      const hash = val.indexOf(' #');
      if (hash >= 0) val = val.slice(0, hash).trim();
    }
    out[key] = val;
  }
  return out;
}

function loadEnvFile(filePath, { override = false } = {}) {
  const target = path.resolve(filePath);
  if (!fs.existsSync(target)) return {};
  const parsed = parseEnvContent(fs.readFileSync(target, 'utf8'));
  for (const [k, v] of Object.entries(parsed)) {
    if (override || !(k in process.env)) process.env[k] = v;
  }
  return parsed;
}

module.exports = { parseEnvContent, loadEnvFile };
