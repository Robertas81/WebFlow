/**
 * HTTP & Server-Sent Events (SSE) API client for WebFlow.
 */

async function jsonFetch(url, opts = {}) {
  const resp = await fetch(url, opts);
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(data.error || 'HTTP ' + resp.status);
  return data;
}

export const api = {
  getHealth: () => jsonFetch('/api/health'),
  getBricks: () => jsonFetch('/api/bricks'),
  getBlocks: () => jsonFetch('/api/blocks'),
  listBlockTemplates: () => jsonFetch('/api/block-templates'),
  saveBlockTemplate: (template) =>
    jsonFetch('/api/block-templates', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ template }),
    }),
  deleteBlockTemplate: (id) =>
    jsonFetch('/api/block-templates/' + encodeURIComponent(id), { method: 'DELETE' }),
  listBlueprints: () => jsonFetch('/api/blueprints'),
  getBlueprint: (name) => jsonFetch('/api/blueprints/' + encodeURIComponent(name)),
  saveBlueprint: (name, blueprint) =>
    jsonFetch('/api/blueprints/' + encodeURIComponent(name), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blueprint }),
    }),
  deleteBlueprint: (name) =>
    jsonFetch('/api/blueprints/' + encodeURIComponent(name), { method: 'DELETE' }),
  getVariables: (name) =>
    jsonFetch('/api/variables/' + encodeURIComponent(name)),
  saveVariables: (name, variables) =>
    jsonFetch('/api/variables/' + encodeURIComponent(name), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ variables }),
    }),
  validateBlueprint: (blueprint) =>
    jsonFetch('/api/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blueprint }),
    }),
  listRuns: () => jsonFetch('/api/runs'),
  getRun: (id) => jsonFetch('/api/runs/' + encodeURIComponent(id)),
  startRun: (blueprint, opts = {}) =>
    jsonFetch('/api/runs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.assign({ blueprint }, opts)),
    }),
  stopRun: (id) =>
    jsonFetch('/api/runs/' + encodeURIComponent(id) + '/stop', { method: 'POST' }),
  startRecord: (payload) =>
    jsonFetch('/api/record', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  resumeRecord: (payload) =>
    jsonFetch('/api/record/resume', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  pauseRecord: (id) =>
    jsonFetch('/api/record/' + encodeURIComponent(id) + '/pause', { method: 'POST' }),
  unpauseRecord: (id) =>
    jsonFetch('/api/record/' + encodeURIComponent(id) + '/resume', { method: 'POST' }),
  getRecord: (id) => jsonFetch('/api/record/' + encodeURIComponent(id)),
  stopRecord: (id, { keepOpen = true } = {}) =>
    jsonFetch('/api/record/' + encodeURIComponent(id) + '/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keepOpen }),
    }),
  openRunStream: (id) => new EventSource('/api/runs/' + encodeURIComponent(id) + '/stream'),
  openRecordStream: (id) => new EventSource('/api/record/' + encodeURIComponent(id) + '/stream'),
};
