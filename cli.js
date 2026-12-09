#!/usr/bin/env node
'use strict';
/**
 * WebFlow headless CLI runner for CI/CD pipelines.
 *
 * Usage:
 *   node cli.js run <blueprint.json...> [options]
 *   node cli.js validate <blueprint.json...> [--env .env]
 *
 * Options:
 *   --headless           Force headless browser mode (default in CLI: true)
 *   --headed             Show browser window
 *   --retries <N>        Default retries per failed block when block retries=0
 *   --timeout <MS>       Override global stepTimeoutMs
 *   --browser <PATH>     Browser executable path
 *   --env <FILE>         Load environment variables from a .env file
 *   --var <KEY=VALUE>    Override/inject a blueprint variable (repeatable)
 *   --dataset <FILE>     JSON array of variable override objects (data-driven run)
 *   --junit <FILE>       Write JUnit XML report to path
 *   --json <FILE>        Write JSON report to path
 *   --quiet              Reduce per-step stdout logging
 */
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { executeRun } = require('./lib/runner');
const { BLOCK_TYPES } = require('./lib/blocks');
const { normalizeBlueprint, validateBlueprint } = require('./lib/graph');
const { loadEnvFile } = require('./lib/env');
const { readVariablesFileSync, mergeBlueprintVariables } = require('./lib/vars-store');
const { toJUnitXml } = require('./lib/reporters');
const { cleanupAllBrowsers } = require('./lib/browser');

function parseArgs(argv) {
  const args = argv.slice(2);
  const cmd = args[0] && !args[0].startsWith('-') ? args.shift() : 'help';
  const files = [];
  const opts = {
    headless: true,
    retries: 0,
    timeout: 0,
    browser: '',
    envFile: '',
    vars: {},
    dataset: '',
    junit: '',
    json: '',
    quiet: false,
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--headless') opts.headless = true;
    else if (a === '--headed') opts.headless = false;
    else if (a === '--quiet' || a === '-q') opts.quiet = true;
    else if (a === '--retries' && args[i + 1]) opts.retries = Number(args[++i]) || 0;
    else if (a === '--timeout' && args[i + 1]) opts.timeout = Number(args[++i]) || 0;
    else if (a === '--browser' && args[i + 1]) opts.browser = args[++i];
    else if (a === '--env' && args[i + 1]) opts.envFile = args[++i];
    else if (a === '--dataset' && args[i + 1]) opts.dataset = args[++i];
    else if (a === '--junit' && args[i + 1]) opts.junit = args[++i];
    else if (a === '--json' && args[i + 1]) opts.json = args[++i];
    else if (a === '--var' && args[i + 1]) {
      const kv = args[++i];
      const eq = kv.indexOf('=');
      if (eq > 0) opts.vars[kv.slice(0, eq)] = kv.slice(eq + 1);
    } else if (!a.startsWith('-')) {
      files.push(a);
    }
  }
  return { cmd, files, opts };
}

function printUsage() {
  console.log([
    'WebFlow CLI — headless blueprint validator & CI/CD runner',
    '',
    'Commands:',
    '  node cli.js run <blueprint.json...> [options]',
    '  node cli.js validate <blueprint.json...> [--env .env]',
    '',
    'Options:',
    '  --headless | --headed   Run without/with browser window (default: --headless)',
    '  --retries <N>           Apply N retries to blocks with retries=0',
    '  --timeout <MS>          Override stepTimeoutMs',
    '  --browser <PATH>        Custom Chrome/Edge/Chromium path',
    '  --env <FILE>            Load .env file for ${env.VAR} references',
    '  --var <KEY=VALUE>       Override variable (repeatable)',
    '  --dataset <FILE>        JSON array of variable sets for data-driven runs',
    '  --junit <FILE>          Write JUnit XML report',
    '  --json <FILE>           Write JSON report',
    '  --quiet                 Minimal stdout',
  ].join('\n'));
}

async function main() {
  const { cmd, files, opts } = parseArgs(process.argv);
  if (cmd === 'help' || !files.length) {
    printUsage();
    process.exit(cmd === 'help' ? 0 : 2);
  }

  const rootDir = __dirname;
  if (opts.envFile) loadEnvFile(opts.envFile, { override: true });
  else loadEnvFile(path.join(rootDir, '.env'), { override: false });

  if (cmd === 'validate') {
    let anyInvalid = false;
    for (const f of files) {
      const full = path.resolve(f);
      const raw = JSON.parse(fs.readFileSync(full, 'utf8'));
      const res = validateBlueprint(raw, BLOCK_TYPES, process.env);
      console.log((res.valid ? '✓ VALID   ' : '✗ INVALID ') + f);
      for (const e of res.errors) console.error('  ERROR: ' + e.message);
      for (const w of res.warnings) console.warn('  WARN:  ' + w.message);
      if (!res.valid) anyInvalid = true;
    }
    process.exit(anyInvalid ? 1 : 0);
  }

  if (cmd !== 'run') {
    console.error('Unknown command: ' + cmd);
    printUsage();
    process.exit(2);
  }

  let datasetRows = [null];
  if (opts.dataset) {
    const parsed = JSON.parse(fs.readFileSync(path.resolve(opts.dataset), 'utf8'));
    if (!Array.isArray(parsed) || !parsed.length) {
      console.error('Dataset file must contain a non-empty JSON array of objects');
      process.exit(2);
    }
    datasetRows = parsed;
  }

  const screenshotsDir = path.join(rootDir, 'screenshots');
  const profilesDir = path.join(rootDir, '.chrome-profiles');
  const runsDir = path.join(rootDir, 'runs');
  const blueprintsDir = path.join(rootDir, 'blueprints');
  const variablesDir = path.join(rootDir, 'variables');
  for (const d of [screenshotsDir, profilesDir, runsDir]) fs.mkdirSync(d, { recursive: true });

  const allSummaries = [];
  let anyFailed = false;

  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      cleanupAllBrowsers();
      process.exit(130);
    });
  }

  for (const f of files) {
    const full = path.resolve(f);
    const raw = JSON.parse(fs.readFileSync(full, 'utf8'));
    const bpKey = path.basename(full, '.json');
    const extVars = readVariablesFileSync(variablesDir, bpKey);
    const bp = normalizeBlueprint(mergeBlueprintVariables(raw, extVars));
    bp.settings.headless = opts.headless;
    bp.settings.keepOpen = false;
    if (opts.timeout > 0) bp.settings.stepTimeoutMs = opts.timeout;
    if (opts.browser) bp.settings.browserPath = opts.browser;
    if (opts.retries > 0) {
      for (const n of bp.nodes) {
        if (!n.params.retries) n.params.retries = opts.retries;
      }
    }

    for (let idx = 0; idx < datasetRows.length; idx++) {
      const row = datasetRows[idx];
      const mergedVars = Object.assign({}, row || {}, opts.vars);
      const datasetLabel = row ? (row._name || ('row-' + (idx + 1))) : null;
      const runId = randomUUID().slice(0, 8);

      if (!opts.quiet) {
        console.log('\n=== Running ' + (bp.name || f) + (datasetLabel ? ' [' + datasetLabel + ']' : '') + ' (run ' + runId + ') ===');
      }

      const summary = await executeRun({
        runId,
        blueprint: bp,
        screenshotsDir,
        profilesDir,
        runsDir,
        blueprintsDir,
        variablesDir,
        varOverrides: mergedVars,
        env: process.env,
        onEvent: (ev) => {
          if (opts.quiet && ev.type !== 'node_fail' && ev.type !== 'run_error' && ev.type !== 'run_end') return;
          console.log('  ' + ev.msg);
        },
      });
      if (datasetLabel) summary.datasetLabel = datasetLabel;
      allSummaries.push(summary);
      if (summary.status !== 'passed') anyFailed = true;
    }
  }

  if (opts.junit) {
    const outPath = path.resolve(opts.junit);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, toJUnitXml(allSummaries));
    if (!opts.quiet) console.log('\nWrote JUnit report: ' + outPath);
  }
  if (opts.json) {
    const outPath = path.resolve(opts.json);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify({ generatedAt: new Date().toISOString(), runs: allSummaries }, null, 2));
    if (!opts.quiet) console.log('Wrote JSON report: ' + outPath);
  }

  process.exit(anyFailed ? 1 : 0);
}

main().catch((e) => {
  console.error('CLI fatal error:', e.message || e);
  cleanupAllBrowsers();
  process.exit(1);
});
