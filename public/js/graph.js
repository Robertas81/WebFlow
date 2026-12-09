/**
 * Client-side graph execution planner (bypass-aware & branch-aware) and
 * instant pre-flight validator mirroring lib/graph.js.
 */

export function edgePort(e) {
  return (e && e.port) ? String(e.port) : 'out';
}

export function buildGraph(bp) {
  const nodes = bp.nodes || [];
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const incoming = new Map(nodes.map((n) => [n.id, 0]));
  const outgoingByPort = new Map(
    nodes.map((n) => [n.id, { out: [], bypass: [], true: [], false: [], error: [] }])
  );

  for (const e of bp.edges || []) {
    if (!byId.has(e.from) || !byId.has(e.to)) continue;
    const p = edgePort(e);
    if (outgoingByPort.get(e.from)[p]) outgoingByPort.get(e.from)[p].push(e.to);
    incoming.set(e.to, (incoming.get(e.to) || 0) + 1);
  }

  let starts = nodes.filter((n) => (incoming.get(n.id) || 0) === 0);
  if (!starts.length && nodes.length) starts = [nodes[0]];
  return { byId, outgoingByPort, incoming, starts };
}

export function computeExecutionPlan(bp) {
  const { byId, outgoingByPort, starts } = buildGraph(bp);
  const steps = [];
  const visited = new Set();
  let hasCycle = false;

  let cur = starts[0] || null;
  let portFromPrev = null;
  while (cur) {
    if (visited.has(cur.id)) {
      hasCycle = true;
      break;
    }
    visited.add(cur.id);
    const bypassed = Boolean(cur.params && cur.params.bypass);
    steps.push({ node: cur, bypassed, portFromPrev });

    const ports = outgoingByPort.get(cur.id) || { out: [], bypass: [], true: [], false: [], error: [] };
    if (bypassed) {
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

  const reachableAny = new Set();
  const q = starts.length ? [starts[0].id] : [];
  while (q.length) {
    const id = q.shift();
    if (reachableAny.has(id)) continue;
    reachableAny.add(id);
    const ports = outgoingByPort.get(id);
    if (!ports) continue;
    for (const arr of [ports.out, ports.bypass, ports.true, ports.false, ports.error]) {
      for (const to of arr) {
        if (!reachableAny.has(to)) q.push(to);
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

export function validateLocal(bp, catalog) {
  const errors = [];
  const warnings = [];
  const nodeIssues = new Map(); // nodeId -> { errors: [], warnings: [] }

  const addIssue = (isErr, item) => {
    (isErr ? errors : warnings).push(item);
    if (item.nodeId) {
      if (!nodeIssues.has(item.nodeId)) nodeIssues.set(item.nodeId, { errors: [], warnings: [] });
      (isErr ? nodeIssues.get(item.nodeId).errors : nodeIssues.get(item.nodeId).warnings).push(item.message);
    }
  };

  if (!bp.nodes || !bp.nodes.length) {
    return { valid: true, errors: [], warnings: [], nodeIssues };
  }

  const varNames = new Set((bp.variables || []).map((v) => v.name).filter(Boolean));
  for (const n of bp.nodes) {
    if (n.params && typeof n.params.saveTo === 'string' && n.params.saveTo.trim()) {
      varNames.add(n.params.saveTo.trim());
    }
  }

  for (const n of bp.nodes) {
    const meta = catalog[n.type];
    if (!meta) {
      addIssue(true, { nodeId: n.id, message: 'Unknown block type "' + n.type + '"' });
      continue;
    }
    const isBypassed = Boolean(n.params && n.params.bypass);
    for (const p of meta.params || []) {
      const v = n.params[p.key];
      if (p.required && (v === undefined || v === null || String(v).trim() === '')) {
        addIssue(!isBypassed, {
          nodeId: n.id,
          message: 'Missing required "' + p.label + '"',
        });
      }
      if (typeof v === 'string') {
        const re = /\$\{([A-Za-z0-9_.\-]+)\}/g;
        let m;
        while ((m = re.exec(v)) !== null) {
          const ref = m[1];
          if (!ref.startsWith('env.') && !varNames.has(ref)) {
            addIssue(!isBypassed, {
              nodeId: n.id,
              message: 'Undefined variable ${' + ref + '}',
            });
          }
        }
      }
    }
  }

  const plan = computeExecutionPlan(bp);
  if (plan.hasCycle) {
    warnings.push({ message: 'Connection cycle detected; execution stops when revisiting a block.' });
  }
  if (plan.unconnected.length) {
    warnings.push({ message: plan.unconnected.length + ' block(s) are not connected to the flow.' });
  }

  return { valid: errors.length === 0, errors, warnings, nodeIssues };
}
