'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { BLOCK_TYPES } = require('../lib/blocks');
const { normalizeBlueprint, buildGraph, pickNextNodeId, computeExecutionPlan, validateBlueprint } = require('../lib/graph');
const { resolveTemplate, maskSecrets } = require('../lib/runner');
const { parseEnvContent } = require('../lib/env');
const { eventsToFlow } = require('../lib/recorder');
const { validateBrowserPath, seedProfilePreferences } = require('../lib/browser');
const { checkSpooler } = require('../lib/spooler');
const { toJUnitXml } = require('../lib/reporters');
const { blueprintPath, safeStaticResolve, checkMutatingOrigin } = require('../server');

describe('Block catalogue & universal parameters', () => {
  it('attaches bypass, retries, and delayMs parameters to every block type', () => {
    const types = Object.keys(BLOCK_TYPES);
    assert.ok(types.length >= 15);
    for (const type of types) {
      const keys = new Set(BLOCK_TYPES[type].params.map((p) => p.key));
      assert.ok(keys.has('bypass'), `Block ${type} missing bypass parameter`);
      assert.ok(keys.has('retries'), `Block ${type} missing retries parameter`);
      assert.ok(keys.has('delayMs'), `Block ${type} missing delayMs parameter`);
    }
  });
});

describe('Template resolution, .env parsing & secret masking', () => {
  it('resolves blueprint variables and ${env.VAR} references', () => {
    const secretsFound = new Set();
    const out = resolveTemplate(
      'https://${host}/login?token=${env.API_TOKEN}',
      { host: 'example.com' },
      { API_TOKEN: 's3cr3t-tok' },
      secretsFound
    );
    assert.equal(out, 'https://example.com/login?token=s3cr3t-tok');
    assert.ok(secretsFound.has('s3cr3t-tok'));
  });

  it('throws on undefined variable or unset env variable', () => {
    assert.throws(() => resolveTemplate('${missing}', {}, {}), /Unknown variable/);
    assert.throws(() => resolveTemplate('${env.MISSING_KEY}', {}, {}), /not set/);
  });

  it('masks secret variables and extra env secret values', () => {
    const masked = maskSecrets(
      'Login failed for alice with SuperSecret123 and tok_xyz999',
      new Set(['pass']),
      { pass: 'SuperSecret123' },
      new Set(['tok_xyz999'])
    );
    assert.ok(!masked.includes('SuperSecret123'));
    assert.ok(!masked.includes('tok_xyz999'));
    assert.ok(masked.includes('••••••'));
  });

  it('parses .env content cleanly', () => {
    const env = parseEnvContent(`
      # comment
      FOO=bar
      export BAZ="hello\\nworld"
      SINGLE='quoted # not comment'
      INLINE=value # trailing comment
    `);
    assert.equal(env.FOO, 'bar');
    assert.equal(env.BAZ, 'hello\nworld');
    assert.equal(env.SINGLE, 'quoted # not comment');
    assert.equal(env.INLINE, 'value');
  });
});

describe('Graph engine: bypass pointers, branching & validation', () => {
  const chainBp = () => normalizeBlueprint({
    name: 'bypass-test',
    nodes: [
      { id: 'n1', type: 'browser.open', title: 'Open', params: { url: 'http://example.com' } },
      { id: 'n2', type: 'click.element', title: 'Step 2', params: { selector: '#a', bypass: true } },
      { id: 'n3', type: 'click.element', title: 'Step 3', params: { selector: '#b' } },
      { id: 'n4', type: 'assert.title', title: 'Step 4', params: { expected: 'OK' } },
    ],
    edges: [
      { id: 'e1', from: 'n1', to: 'n2', port: 'out' },
      { id: 'e2', from: 'n2', to: 'n3', port: 'out' },
      { id: 'e3', from: 'n3', to: 'n4', port: 'out' },
      { id: 'e4', from: 'n2', to: 'n4', port: 'bypass' },
    ],
  });

  it('jumps across intermediate blocks when bypass is enabled and bypass pointer is wired', () => {
    const bp = chainBp();
    const plan = computeExecutionPlan(bp);
    assert.deepEqual(plan.steps.map((s) => s.node.id), ['n1', 'n2', 'n4']);
    assert.equal(plan.steps[1].bypassed, true);
    assert.equal(plan.steps[2].portFromPrev, 'bypass');
    assert.deepEqual(plan.bypassedOver.map((n) => n.id), ['n3']);
  });

  it('skips only the bypassed block and follows normal out edge when no bypass wire is connected', () => {
    const bp = chainBp();
    bp.edges = bp.edges.filter((e) => e.port !== 'bypass');
    const plan = computeExecutionPlan(bp);
    assert.deepEqual(plan.steps.map((s) => s.node.id), ['n1', 'n2', 'n3', 'n4']);
    assert.equal(plan.steps[1].bypassed, true);
    assert.equal(plan.bypassedOver.length, 0);
  });

  it('ignores saved bypass wire when bypass parameter is disabled', () => {
    const bp = chainBp();
    bp.nodes[1].params.bypass = false;
    const plan = computeExecutionPlan(bp);
    assert.deepEqual(plan.steps.map((s) => s.node.id), ['n1', 'n2', 'n3', 'n4']);
    assert.equal(plan.steps[1].bypassed, false);
  });

  it('routes conditional true/false and error edges accurately', () => {
    const bp = normalizeBlueprint({
      nodes: [
        { id: 'c1', type: 'flow.ifVar', params: { left: 'a', operator: 'equals', right: 'a' } },
        { id: 't1', type: 'wait.fixed', params: { ms: 10 } },
        { id: 'f1', type: 'wait.fixed', params: { ms: 10 } },
        { id: 'err1', type: 'wait.fixed', params: { ms: 10 } },
      ],
      edges: [
        { from: 'c1', to: 't1', port: 'true' },
        { from: 'c1', to: 'f1', port: 'false' },
        { from: 'c1', to: 'err1', port: 'error' },
      ],
    });
    const { outgoingByPort } = buildGraph(bp);
    assert.equal(pickNextNodeId(bp.nodes[0], outgoingByPort, { branch: 'true' }).nextId, 't1');
    assert.equal(pickNextNodeId(bp.nodes[0], outgoingByPort, { branch: 'false' }).nextId, 'f1');
    assert.equal(pickNextNodeId(bp.nodes[0], outgoingByPort, { error: true }).nextId, 'err1');
  });

  it('validates missing params, undefined vars, and self-loops', () => {
    const bp = {
      nodes: [
        { id: 'n1', type: 'browser.open', params: { url: '${undefVar}' } },
        { id: 'n2', type: 'click.element', params: { selector: '' } },
      ],
      edges: [{ from: 'n1', to: 'n1' }],
    };
    const res = validateBlueprint(bp, BLOCK_TYPES, {});
    assert.equal(res.valid, false);
    assert.ok(res.errors.some((e) => e.code === 'UNDEFINED_VAR'));
    assert.ok(res.errors.some((e) => e.code === 'MISSING_PARAM'));
    assert.ok(res.errors.some((e) => e.code === 'SELF_LOOP'));
  });
});

describe('Recorder password masking & flow conversion', () => {
  it('converts secret password events into secret variable references without plaintext', () => {
    const flow = eventsToFlow(
      [
        { kind: 'input', selector: '#username', value: 'alice', isSecret: false },
        { kind: 'input', selector: '#password', value: '', isSecret: true, fieldName: 'password' },
        { kind: 'click', selector: '#loginBtn', text: 'Sign in' },
      ],
      'http://127.0.0.1:8787/demo/login.html'
    );
    assert.equal(flow.variables.length, 1);
    assert.equal(flow.variables[0].name, 'password');
    assert.equal(flow.variables[0].secret, true);
    assert.equal(flow.variables[0].value, '');
    const passNode = flow.nodes.find((n) => n.params.selector === '#password');
    assert.equal(passNode.params.value, '${password}');
  });

  it('records dropdown selections by visible label instead of dynamic numeric value IDs', () => {
    const flow = eventsToFlow(
      [
        { kind: 'select', selector: '#ddlFormat', value: '126163', label: 'C-A_520_WEL_Toshiba.btw' },
        { kind: 'select', selector: '#ddlNoLabel', value: 'opt2', label: '' },
      ],
      'http://127.0.0.1:8787/demo/form.html'
    );
    const fmt = flow.nodes.find((n) => n.params.selector === '#ddlFormat');
    assert.equal(fmt.params.by, 'label');
    assert.equal(fmt.params.option, 'C-A_520_WEL_Toshiba.btw');
    const noLbl = flow.nodes.find((n) => n.params.selector === '#ddlNoLabel');
    assert.equal(noLbl.params.by, 'value');
    assert.equal(noLbl.params.option, 'opt2');
  });
});

describe('Security guards & JUnit reporter', () => {
  it('rejects non-browser executables in validateBrowserPath', () => {
    assert.throws(() => validateBrowserPath(process.execPath), /Disallowed browser executable/);
  });

  it('pre-seeds isolated browser profile preferences to suppress password & local-network-access popups', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-pref-'));
    try {
      seedProfilePreferences(dir);
      const prefs = JSON.parse(fs.readFileSync(path.join(dir, 'Default', 'Preferences'), 'utf8'));
      assert.equal(prefs.credentials_enable_service, false);
      assert.equal(prefs.profile.password_manager_enabled, false);
      assert.equal(prefs.profile.default_content_setting_values.local_network_access, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prevents static path traversal and sibling directory prefix bypass', () => {
    const base = path.resolve(__dirname, '..', 'public');
    assert.equal(safeStaticResolve(base, '/../package.json'), null);
    assert.equal(safeStaticResolve(base, '/../../etc/passwd'), null);
    assert.ok(safeStaticResolve(base, '/index.html').startsWith(base + path.sep));
    assert.equal(blueprintPath(base, '../../evil'), null);
  });

  it('rejects cross-origin mutating requests', () => {
    assert.ok(checkMutatingOrigin({ headers: { host: '127.0.0.1:8787', origin: 'https://evil.example' } }, '127.0.0.1'));
    assert.equal(checkMutatingOrigin({ headers: { host: '127.0.0.1:8787', origin: 'http://127.0.0.1:8787' } }, '127.0.0.1'), null);
    assert.equal(checkMutatingOrigin({ headers: { host: 'localhost:8787' } }, '127.0.0.1'), null);
  });

  it('generates valid JUnit XML with passed, skipped, and failed steps', () => {
    const xml = toJUnitXml([
      {
        name: 'demo-suite',
        status: 'failed',
        durationMs: 1250,
        passed: 1,
        failed: 1,
        skipped: 1,
        steps: [
          { nodeId: 'n1', title: 'Open', status: 'passed', durationMs: 300 },
          { nodeId: 'n2', title: 'Bypassed step', status: 'skipped', bypassed: true, durationMs: 0 },
          {
            nodeId: 'n3',
            title: 'Assert',
            status: 'failed',
            durationMs: 950,
            error: 'Text not found',
            consoleErrors: [{ text: 'ReferenceError: boom' }],
          },
        ],
      },
    ]);
    assert.ok(xml.includes('<testsuites'));
    assert.ok(xml.includes('<skipped message="Bypassed"/>'));
    assert.ok(xml.includes('<failure message="Text not found">'));
    assert.ok(xml.includes('ReferenceError: boom'));
  });
});

describe('Printer spooler block & Pirmas Flow validation', () => {
  it('waits for a print job in the spooler and supports waitAndClear', async () => {
    let calls = 0;
    let removed = null;
    const res = await checkSpooler({
      printerName: 'TOSHIBA B-EX4T1',
      action: 'waitAndClear',
      docContains: 'Toshiba',
      timeoutMs: 3000,
      _deps: {
        listPrintJobs: async () => {
          calls++;
          if (calls < 2) return [];
          return [{
            id: 42,
            printer: 'TOSHIBA B-EX4T1 (305 dpi) RFID',
            document: 'C-A_520_WEL_Toshiba.btw',
            status: 'Printing',
            pages: 1,
            size: 14200,
            submittedAt: Date.now(),
          }];
        },
        listRecentPrintedEvents: async () => [],
        removePrintJob: async (printer, id) => { removed = { printer, id }; return true; },
      },
    });
    assert.equal(res.job.id, 42);
    assert.equal(res.cleared, true);
    assert.deepEqual(removed, { printer: 'TOSHIBA B-EX4T1 (305 dpi) RFID', id: 42 });
  });

  it('falls back to PrintService Operational event log for fast-printing thermal labels', async () => {
    const res = await checkSpooler({
      printerName: 'TOSHIBA B-EX4T1',
      action: 'waitForJob',
      timeoutMs: 1000,
      _deps: {
        listPrintJobs: async () => [],
        listRecentPrintedEvents: async () => [{
          id: 3071,
          printer: 'TOSHIBA B-EX4T1',
          document: 'Document 42 printed on TOSHIBA B-EX4T1 (305 dpi) RFID',
          status: 'Printed (Event 307)',
          submittedAt: Date.now(),
          fromEventLog: true,
        }],
      },
    });
    assert.equal(res.job.fromEventLog, true);
    assert.equal(res.job.id, 3071);
  });

  it('validates blueprint with async click linked to printer.spooler', () => {
    const bp = {
      name: 'print-flow-check',
      nodes: [
        { id: 'n1', type: 'click.element', title: 'Click #btnPrint', params: { selector: '#btnPrint', mode: 'async' } },
        { id: 'n2', type: 'printer.spooler', title: 'Check Spooler', params: { printerName: 'TOSHIBA', action: 'waitForJob' } },
      ],
      edges: [{ id: 'e1', from: 'n1', to: 'n2', port: 'out' }],
    };
    const val = validateBlueprint(bp, BLOCK_TYPES, {});
    assert.equal(val.valid, true, JSON.stringify(val.errors));
  });
});
