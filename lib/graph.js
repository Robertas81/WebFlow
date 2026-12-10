'use strict';
/**
 * Shared blueprint schema normalization, graph construction, bypass-aware
 * execution planning, and static pre-flight validation.
 */

const SCHEMA_VERSION = 1;
const VALID_PORTS = new Set(['out', 'bypass', 'true', 'false', 'error']);

function edgePort(edge) {
  const p = edge && edge.port ? String(edge.port) : 'out';
  return VALID_PORTS.has(p) ? p : 'out';
}

function normalizeBlueprint(bp) {
  const src = (bp && typeof bp === 'object') ? bp : {};
  const settings = Object.assign({
    browserPath: '',
    headless: false,
    keepOpen: false,
    stepTimeoutMs: 20000,
    continueOnError: false,
    teardownBlueprint: '',
  }, src.settings || {});

  const variables = Array.isArray(src.variables)
    ? src.variables.filter((v) => v && v.name).map((v) => ({
      name: String(v.name),
      value: v.value === undefined || v.value === null ? '' : String(v.value),
      secret: Boolean(v.secret),
    }))
    : [];

  const nodes = Array.isArray(src.nodes)
    ? src.nodes.filter((n) => n && n.id && n.type).map((n) => ({
      id: String(n.id),
      type: String(n.type),
      title: typeof n.title === 'string' ? n.title : '',
      x: typeof n.x === 'number' && Number.isFinite(n.x) ? n.x : 80,
      y: typeof n.y === 'number' && Number.isFinite(n.y) ? n.y : 60,
      params: (n.params && typeof n.params === 'object') ? Object.assign({}, n.params) : {},
    }))
    : [];

  const edges = Array.isArray(src.edges)
    ? src.edges.filter((e) => e && e.from && e.to).map((e, idx) => ({
      id: e.id ? String(e.id) : 'e' + (idx + 1),
      from: String(e.from),
      to: String(e.to),
      port: edgePort(e),
    }))
    : [];

  const nodeIdSet = new Set(nodes.map((n) => n.id));

  // Level 2: Blocks (named groups of bricks with description)
  const blocks = Array.isArray(src.blocks)
    ? src.blocks
      .filter((b) => b && b.id)
      .map((b) => ({
        id: String(b.id),
        title: typeof b.title === 'string' && b.title.trim() ? b.title : 'Block',
        description: typeof b.description === 'string' ? b.description : '',
        nodeIds: Array.from(new Set((Array.isArray(b.nodeIds) ? b.nodeIds : []).map(String).filter((id) => nodeIdSet.has(id)))),
      }))
      .filter((b) => b.nodeIds.length > 0)
    : [];

  const blockIdSet = new Set(blocks.map((b) => b.id));

  // Level 3: Monolits (flow-level groups of bricks and/or blocks with flow description)
  const monolits = Array.isArray(src.monolits)
    ? src.monolits
      .filter((m) => m && m.id)
      .map((m) => ({
        id: String(m.id),
        title: typeof m.title === 'string' && m.title.trim() ? m.title : 'Monolit',
        description: typeof m.description === 'string' ? m.description : '',
        blockIds: Array.from(new Set((Array.isArray(m.blockIds) ? m.blockIds : []).map(String).filter((id) => blockIdSet.has(id)))),
        nodeIds: Array.from(new Set((Array.isArray(m.nodeIds) ? m.nodeIds : []).map(String).filter((id) => nodeIdSet.has(id)))),
      }))
      .filter((m) => m.blockIds.length > 0 || m.nodeIds.length > 0)
    : [];

  return {
    schemaVersion: Number(src.schemaVersion) || SCHEMA_VERSION,
    name: typeof src.name === 'string' && src.name ? src.name : 'Untitled flow',
    settings,
    variables,
    nodes,
    edges,
    blocks,
    monolits,
  };
}

/**
 * Build an indexed graph with port-aware outgoing edges.
 * outgoingByPort.get(nodeId) => { out: [], bypass: [], true: [], false: [], error: [] }
 */
function buildGraph(bp) {
  const nodes = bp.nodes || [];
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const incoming = new Map(nodes.map((n) => [n.id, 0]));
  const outgoing = new Map(nodes.map((n) => [n.id, []]));
  const outgoingByPort = new Map(nodes.map((n) => [n.id, { out: [], bypass: [], true: [], false: [], error: [] }]));

  for (const e of bp.edges || []) {
    if (!byId.has(e.from) || !byId.has(e.to)) continue;
    const port = edgePort(e);
    outgoing.get(e.from).push(e.to);
    outgoingByPort.get(e.from)[port].push(e.to);
    // Bypass and error edges don't prevent a node from being considered downstream,
    // and normal/branch edges count as incoming.
    incoming.set(e.to, (incoming.get(e.to) || 0) + 1);
  }

  let starts = nodes.filter((n) => (incoming.get(n.id) || 0) === 0);
  if (!starts.length && nodes.length) starts = [nodes[0]];
  return { byId, outgoing, outgoingByPort, incoming, starts };
}

/**
 * Resolve the next target node ID(s) from a node given execution outcome.
 *  - When node.params.bypass === true:
 *      follow 'bypass' edge if connected, otherwise fall back to 'out' edge.
 *  - When outcome.branch ('true' | 'false') is provided:
 *      follow matching branch edge if connected, else 'out'.
 *  - When outcome.error === true:
 *      follow 'error' edge if connected, else null (caller handles failure).
 */
function pickNextNodeId(node, outgoingByPort, outcome = {}) {
  const ports = outgoingByPort.get(node.id);
  if (!ports) return { nextId: null, portUsed: null };

  if (outcome.bypassed) {
    if (ports.bypass.length) return { nextId: ports.bypass[0], portUsed: 'bypass' };
    if (ports.out.length) return { nextId: ports.out[0], portUsed: 'out' };
    return { nextId: null, portUsed: null };
  }
  if (outcome.error) {
    if (ports.error.length) return { nextId: ports.error[0], portUsed: 'error' };
    return { nextId: null, portUsed: null };
  }
  if (outcome.branch && ports[outcome.branch] && ports[outcome.branch].length) {
    return { nextId: ports[outcome.branch][0], portUsed: outcome.branch };
  }
  if (ports.out.length) return { nextId: ports.out[0], portUsed: 'out' };
  return { nextId: null, portUsed: null };
}

/**
 * Compute the static preview of execution order, accounting for active bypass
 * switches and reachable branches.
 * Returns { steps: [{ node, bypassed, portFromPrev }], bypassedOver: Node[], unconnected: Node[], hasCycle: boolean }.
 */
function computeExecutionPlan(bp) {
  const { byId, outgoingByPort, starts } = buildGraph(bp);
  const steps = [];
  const visited = new Set();
  let hasCycle = false;

  // Walk primary active path respecting bypass flags
  let cur = starts[0] || null;
  let portFromPrev = null;
  while (cur) {
    if (visited.has(cur.id)) {
      hasCycle = true;
      break;
    }
    visited.add(cur.id);
    const isBypassed = Boolean(cur.params && cur.params.bypass);
    steps.push({ node: cur, bypassed: isBypassed, portFromPrev });

    const ports = outgoingByPort.get(cur.id) || { out: [], bypass: [], true: [], false: [], error: [] };
    if (isBypassed) {
      if (ports.bypass.length) {
        cur = byId.get(ports.bypass[0]) || null;
        portFromPrev = 'bypass';
      } else if (ports.out.length) {
        cur = byId.get(ports.out[0]) || null;
        portFromPrev = 'out';
      } else {
        cur = null;
      }
    } else if (ports.out.length) {
      cur = byId.get(ports.out[0]) || null;
      portFromPrev = 'out';
    } else if (ports.true.length) {
      cur = byId.get(ports.true[0]) || null;
      portFromPrev = 'true';
    } else if (ports.false.length) {
      cur = byId.get(ports.false[0]) || null;
      portFromPrev = 'false';
    } else {
      cur = null;
    }
  }

  // Determine which remaining nodes are reachable via normal edges (e.g. bypassed-over chain or alternate branch)
  const reachableAny = new Set();
  const queue = starts.length ? [starts[0].id] : [];
  while (queue.length) {
    const id = queue.shift();
    if (reachableAny.has(id)) continue;
    reachableAny.add(id);
    const ports = outgoingByPort.get(id);
    if (!ports) continue;
    for (const arr of [ports.out, ports.bypass, ports.true, ports.false, ports.error]) {
      for (const to of arr) {
        if (!reachableAny.has(to)) queue.push(to);
      }
    }
  }

  const bypassedOver = [];
  const unconnected = [];
  for (const n of bp.nodes || []) {
    if (visited.has(n.id)) continue;
    if (reachableAny.has(n.id)) bypassedOver.push(n);
    else unconnected.push(n);
  }

  return { steps, bypassedOver, unconnected, hasCycle };
}

/**
 * Static pre-flight blueprint validator.
 * Checks schema, unknown block types, required parameters, variable references
 * (including ${env.VAR}), cycles, duplicate variables, and invalid edges.
 */
function validateBlueprint(bp, blockTypes, env = process.env) {
  const errors = [];
  const warnings = [];
  const norm = normalizeBlueprint(bp);

  if (!norm.nodes.length) {
    errors.push({ code: 'EMPTY_BLUEPRINT', message: 'Blueprint must contain at least one brick.' });
    return { valid: false, errors, warnings };
  }

  // Collect defined variables (declared + dynamically written by saveTo params)
  const varNames = new Set();
  const dupVars = new Set();
  for (const v of norm.variables) {
    if (varNames.has(v.name)) dupVars.add(v.name);
    varNames.add(v.name);
  }
  for (const name of dupVars) {
    warnings.push({ code: 'DUPLICATE_VARIABLE', message: 'Duplicate variable definition: "' + name + '"' });
  }
  for (const n of norm.nodes) {
    if (n.params && typeof n.params.saveTo === 'string' && n.params.saveTo.trim()) {
      varNames.add(n.params.saveTo.trim());
    }
  }

  const nodeIds = new Set();
  for (const n of norm.nodes) {
    if (nodeIds.has(n.id)) {
      errors.push({ code: 'DUPLICATE_NODE_ID', nodeId: n.id, message: 'Duplicate block ID: ' + n.id });
    }
    nodeIds.add(n.id);

    const def = blockTypes && blockTypes[n.type];
    if (!def) {
      errors.push({ code: 'UNKNOWN_BLOCK', nodeId: n.id, message: 'Unknown block type "' + n.type + '"' });
      continue;
    }

    const isBypassed = Boolean(n.params && n.params.bypass);

    // Check required parameters (skip strict check on bypassed blocks, only warn)
    for (const p of def.params || []) {
      const val = n.params[p.key];
      if (p.required && (val === undefined || val === null || String(val).trim() === '')) {
        const entry = {
          code: 'MISSING_PARAM',
          nodeId: n.id,
          param: p.key,
          message: 'Block "' + (n.title || def.label) + '" is missing required parameter "' + p.label + '"',
        };
        if (isBypassed) warnings.push(entry);
        else errors.push(entry);
      }

      // Check ${variable} and ${env.VAR} references
      if (typeof val === 'string') {
        const re = /\$\{([A-Za-z0-9_.\-]+)\}/g;
        let m;
        while ((m = re.exec(val)) !== null) {
          const ref = m[1];
          if (ref.startsWith('env.')) {
            const envKey = ref.slice(4);
            if (!(envKey in env)) {
              const entry = {
                code: 'MISSING_ENV',
                nodeId: n.id,
                param: p.key,
                message: 'Environment variable ${' + ref + '} is not currently set',
              };
              if (isBypassed) warnings.push(entry);
              else warnings.push(entry); // warn so blueprints using CI env vars still save/validate cleanly
            }
          } else if (!varNames.has(ref)) {
            const entry = {
              code: 'UNDEFINED_VAR',
              nodeId: n.id,
              param: p.key,
              message: 'Undefined variable ${' + ref + '} in "' + (n.title || def.label) + '"',
            };
            if (isBypassed) warnings.push(entry);
            else errors.push(entry);
          }
        }
      }
    }
  }

  // Validate edges
  for (const e of norm.edges) {
    if (!nodeIds.has(e.from) || !nodeIds.has(e.to)) {
      warnings.push({ code: 'DANGLING_EDGE', edgeId: e.id, message: 'Connection references a missing block.' });
    }
    if (e.from === e.to) {
      errors.push({ code: 'SELF_LOOP', nodeId: e.from, edgeId: e.id, message: 'Block cannot connect to itself.' });
    }
  }

  const plan = computeExecutionPlan(norm);
  if (plan.hasCycle) {
    warnings.push({ code: 'CYCLE_DETECTED', message: 'Flow contains a connection cycle; execution will stop when revisiting a block.' });
  }
  if (plan.unconnected.length) {
    warnings.push({
      code: 'UNCONNECTED_NODES',
      message: plan.unconnected.length + ' block(s) are not connected to the main flow and will not run.',
    });
  }

  return { valid: errors.length === 0, errors, warnings, plan };
}

module.exports = {
  SCHEMA_VERSION,
  VALID_PORTS,
  edgePort,
  normalizeBlueprint,
  buildGraph,
  pickNextNodeId,
  computeExecutionPlan,
  validateBlueprint,
};
