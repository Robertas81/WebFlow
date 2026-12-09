'use strict';
/**
 * Modular block catalogue. Each block defines:
 *   label, category, icon, help, outputs (ports), params, run(ctx, params)
 *
 * Every block automatically receives universal execution parameters:
 *   - bypass:  skip this block and activate the "bypass" output pointer to
 *              jump around intermediate blocks in the chain
 *   - retries: automatic retry attempts with exponential backoff on failure
 *   - delayMs: optional fixed pause after block completion
 *
 * Interaction & check blocks auto-wait / auto-retry using the global step
 * timeout by default (unless overridden via per-block timeoutMs).
 */
const path = require('path');
const { openNewTab, sleep } = require('./browser');
const { checkSpooler } = require('./spooler');

const COMMON_PARAMS = [
  {
    key: 'bypass',
    label: 'Bypass block',
    type: 'bool',
    default: false,
    section: 'flow',
    help: 'Skip this block during execution and activate its Bypass output pointer to jump directly to a later block in the chain.',
  },
  {
    key: 'retries',
    label: 'Retries on failure',
    type: 'number',
    default: 0,
    section: 'flow',
    help: 'Retry this block up to N times with exponential backoff before failing.',
  },
  {
    key: 'delayMs',
    label: 'Fixed delay (ms)',
    type: 'number',
    default: 0,
    section: 'flow',
    help: 'Pause after this block finishes — helps slow the flow down. 0 = no pause.',
  },
];

function effectiveTimeout(ctx, paramTimeoutMs) {
  const n = Number(paramTimeoutMs);
  return Number.isFinite(n) && n > 0 ? n : ctx.stepTimeout;
}

/** Auto-retrying assertion loop (Playwright-style expect polling). */
async function retryUntil(fn, timeoutMs, signal) {
  const start = Date.now();
  let lastErr = null;
  while (true) {
    if (signal && signal.aborted) throw new Error('Run aborted');
    try {
      return await fn();
    } catch (e) {
      if (signal && signal.aborted) throw e;
      lastErr = e;
    }
    if (Date.now() - start >= timeoutMs) break;
    await sleep(150, signal);
  }
  throw lastErr || new Error('Assertion timed out after ' + timeoutMs + ' ms');
}

const RAW_BLOCK_TYPES = {
  // ---------------------------------------------------------------- Browser
  'browser.open': {
    label: 'Open browser & go to URL',
    category: 'Browser',
    icon: '🌐',
    help: 'Start of the flow: navigates the browser to the target URL.',
    params: [
      { key: 'url', label: 'URL', type: 'text', default: '', required: true, placeholder: 'https://example.com  or  ${link1}', help: 'Supports ${variable} and ${env.VAR} references.' },
      { key: 'waitUntil', label: 'Wait until', type: 'select', options: ['load', 'domcontentloaded', 'networkIdle'], default: 'load' },
      { key: 'timeoutMs', label: 'Timeout (ms)', type: 'number', default: 0, help: '0 = use the global step timeout.' },
    ],
    async run(ctx, p) {
      if (!p.url) throw new Error('No URL given');
      ctx.log('Navigating to ' + p.url);
      await ctx.page.goto(p.url, effectiveTimeout(ctx, p.timeoutMs), { waitUntil: p.waitUntil || 'load', signal: ctx.signal });
    },
  },

  'browser.navigate': {
    label: 'Navigate to URL',
    category: 'Browser',
    icon: '🧭',
    help: 'Navigate the current tab to another URL.',
    params: [
      { key: 'url', label: 'URL', type: 'text', default: '', required: true, placeholder: '${link1}' },
      { key: 'waitUntil', label: 'Wait until', type: 'select', options: ['load', 'domcontentloaded', 'networkIdle'], default: 'load' },
      { key: 'timeoutMs', label: 'Timeout (ms)', type: 'number', default: 0, help: '0 = use the global step timeout.' },
    ],
    async run(ctx, p) {
      if (!p.url) throw new Error('No URL given');
      ctx.log('Navigating to ' + p.url);
      await ctx.page.goto(p.url, effectiveTimeout(ctx, p.timeoutMs), { waitUntil: p.waitUntil || 'load', signal: ctx.signal });
    },
  },

  'browser.newTab': {
    label: 'Open new tab',
    category: 'Browser',
    icon: '🗂️',
    help: 'Opens a new tab and makes it the active page for the following blocks.',
    params: [
      { key: 'url', label: 'URL', type: 'text', default: '', placeholder: 'optional' },
      { key: 'timeoutMs', label: 'Timeout (ms)', type: 'number', default: 0, help: '0 = use the global step timeout.' },
    ],
    async run(ctx, p) {
      const page = await openNewTab(ctx.browserPort, { signal: ctx.signal });
      if (p.url) await page.goto(p.url, effectiveTimeout(ctx, p.timeoutMs), { signal: ctx.signal });
      ctx.setPage(page);
      ctx.log('Opened new tab' + (p.url ? ' → ' + p.url : ''));
    },
  },

  // ------------------------------------------------------------------ Input
  'input.text': {
    label: 'Enter text in field',
    category: 'Input',
    icon: '⌨️',
    help: 'Auto-waits for the field to be visible & enabled, then enters text. Supports CSS, testid=, label=, role=, text=, xpath=.',
    params: [
      { key: 'selector', label: 'Locator / selector', type: 'text', default: '', required: true, placeholder: '#username  or  label=Username  or  testid=email', help: 'CSS selector or semantic locator (testid=, label=, role=, text=, xpath=).' },
      { key: 'value', label: 'Value', type: 'text', default: '', placeholder: '${username}  or  ${env.APP_USER}' },
      { key: 'clear', label: 'Clear field first', type: 'bool', default: true },
      { key: 'typingMode', label: 'Typing mode', type: 'select', options: ['fill', 'keys'], default: 'fill', help: 'fill = instant React/Vue-safe fill; keys = real CDP keyboard input.' },
      { key: 'timeoutMs', label: 'Auto-wait timeout (ms)', type: 'number', default: 0, help: '0 = auto-wait up to global step timeout.' },
    ],
    async run(ctx, p) {
      if (!p.selector) throw new Error('No selector given');
      await ctx.page.typeText(p.selector, p.value, {
        clear: p.clear !== false,
        typingMode: p.typingMode || 'fill',
        timeoutMs: effectiveTimeout(ctx, p.timeoutMs),
        signal: ctx.signal,
      });
      ctx.log('Entered text in ' + p.selector + ' (' + String(p.value).length + ' chars)');
    },
  },

  'input.clear': {
    label: 'Clear field',
    category: 'Input',
    icon: '🧹',
    params: [
      { key: 'selector', label: 'Locator / selector', type: 'text', default: '', required: true },
      { key: 'timeoutMs', label: 'Auto-wait timeout (ms)', type: 'number', default: 0, help: '0 = auto-wait up to global step timeout.' },
    ],
    async run(ctx, p) {
      if (!p.selector) throw new Error('No selector given');
      await ctx.page.clearText(p.selector, { timeoutMs: effectiveTimeout(ctx, p.timeoutMs), signal: ctx.signal });
      ctx.log('Cleared ' + p.selector);
    },
  },

  // ----------------------------------------------------------- Interaction
  'click.element': {
    label: 'Click element',
    category: 'Interaction',
    icon: '🖱️',
    help: 'Auto-waits for visibility & enabled state, then clicks a button, link, or menu item.',
    params: [
      { key: 'selector', label: 'Locator / selector', type: 'text', default: '', required: true, placeholder: '#header1  or  role=button[name="Sign in"]' },
      { key: 'mode', label: 'Click mode', type: 'select', options: ['auto', 'mouse', 'dom', 'async'], default: 'auto', help: 'auto = actionability wait + DOM click; mouse = real CDP mouse; dom = direct click; async = non-blocking fire-and-forget (for print buttons/dialogs).' },
      { key: 'timeoutMs', label: 'Auto-wait timeout (ms)', type: 'number', default: 0, help: '0 = auto-wait up to global step timeout.' },
    ],
    async run(ctx, p) {
      if (!p.selector) throw new Error('No selector given');
      await ctx.page.click(p.selector, {
        mode: p.mode || 'auto',
        timeoutMs: effectiveTimeout(ctx, p.timeoutMs),
        signal: ctx.signal,
      });
      ctx.log('Clicked ' + p.selector);
    },
  },

  'select.dropdown': {
    label: 'Select from dropdown',
    category: 'Interaction',
    icon: '🔽',
    help: 'Auto-waits for the <select> element and chooses an option.',
    params: [
      { key: 'selector', label: 'Select locator / selector', type: 'text', default: '', required: true, placeholder: '#dropdown1' },
      { key: 'by', label: 'Match option by', type: 'select', options: ['value', 'label', 'index'], default: 'value' },
      { key: 'option', label: 'Option', type: 'text', default: '', required: true, placeholder: 'value, label text or 0-based index' },
      { key: 'saveTo', label: 'Save selected text to variable', type: 'text', default: '', placeholder: 'optional' },
      { key: 'timeoutMs', label: 'Auto-wait timeout (ms)', type: 'number', default: 0, help: '0 = auto-wait up to global step timeout.' },
    ],
    async run(ctx, p) {
      if (!p.selector) throw new Error('No selector given');
      const r = await ctx.page.selectOption(p.selector, {
        by: p.by || 'value',
        option: p.option,
        timeoutMs: effectiveTimeout(ctx, p.timeoutMs),
        signal: ctx.signal,
      });
      ctx.log('Selected "' + r.text + '" in ' + p.selector);
      if (p.saveTo) ctx.setVariable(p.saveTo, r.text);
    },
  },

  // ------------------------------------------------------------------ Data
  'read.field': {
    label: 'Read value into variable',
    category: 'Data',
    icon: '📖',
    help: 'Auto-waits for the element, reads text/value/attribute, and stores it in a variable.',
    params: [
      { key: 'selector', label: 'Locator / selector', type: 'text', default: '', required: true },
      { key: 'as', label: 'Read', type: 'select', options: ['text', 'value', 'attribute'], default: 'text' },
      { key: 'attribute', label: 'Attribute name', type: 'text', default: '', placeholder: 'href (only when Read = attribute)' },
      { key: 'saveTo', label: 'Save to variable', type: 'text', default: '', required: true },
      { key: 'timeoutMs', label: 'Auto-wait timeout (ms)', type: 'number', default: 0, help: '0 = auto-wait up to global step timeout.' },
    ],
    async run(ctx, p) {
      if (!p.saveTo) throw new Error('No target variable given (parameter "Save to variable")');
      const opts = { timeoutMs: effectiveTimeout(ctx, p.timeoutMs), signal: ctx.signal };
      let v;
      if (p.as === 'value') v = await ctx.page.readValue(p.selector, opts);
      else if (p.as === 'attribute') v = await ctx.page.readAttribute(p.selector, p.attribute || 'href', opts);
      else v = await ctx.page.readText(p.selector, opts);
      ctx.setVariable(p.saveTo, v == null ? '' : String(v));
    },
  },

  // ------------------------------------------------------------------ Wait
  'wait.element': {
    label: 'Wait for element',
    category: 'Wait',
    icon: '⏳',
    params: [
      { key: 'selector', label: 'Locator / selector', type: 'text', default: '', required: true },
      { key: 'visible', label: 'Must be visible', type: 'bool', default: false },
      { key: 'timeoutMs', label: 'Timeout (ms)', type: 'number', default: 0, help: '0 = use the global step timeout.' },
    ],
    async run(ctx, p) {
      await ctx.page.waitForSelector(p.selector, {
        timeoutMs: effectiveTimeout(ctx, p.timeoutMs),
        visible: !!p.visible,
        signal: ctx.signal,
      });
      ctx.log('Element ' + p.selector + ' ready' + (p.visible ? ' & visible' : ''));
    },
  },

  'wait.navigation': {
    label: 'Wait for page load',
    category: 'Wait',
    icon: '🔄',
    help: 'Event-driven wait until the tab finishes navigating/loading.',
    params: [
      { key: 'waitUntil', label: 'Wait until', type: 'select', options: ['load', 'domcontentloaded', 'networkIdle'], default: 'load' },
      { key: 'timeoutMs', label: 'Timeout (ms)', type: 'number', default: 0, help: '0 = use the global step timeout.' },
    ],
    async run(ctx, p) {
      const url = await ctx.page.waitForNavigation({
        timeoutMs: effectiveTimeout(ctx, p.timeoutMs),
        waitUntil: p.waitUntil || 'load',
        signal: ctx.signal,
      });
      ctx.log('Page ready: ' + url);
    },
  },

  'wait.fixed': {
    label: 'Fixed delay',
    category: 'Wait',
    icon: '⏱️',
    params: [
      { key: 'ms', label: 'Milliseconds', type: 'number', default: 1000 },
    ],
    async run(ctx, p) {
      const ms = Math.max(0, Number(p.ms) || 0);
      await sleep(ms, ctx.signal);
      ctx.log('Waited ' + ms + ' ms');
    },
  },

  // ----------------------------------------------------------------- Check
  'assert.text': {
    label: 'Assert text present',
    category: 'Check',
    icon: '✅',
    help: 'Auto-retries until the element text contains the expected text (or times out).',
    params: [
      { key: 'selector', label: 'Locator / selector', type: 'text', default: '', required: true },
      { key: 'expected', label: 'Expected text', type: 'text', default: '', required: true, placeholder: '${value1}' },
      { key: 'caseSensitive', label: 'Case sensitive', type: 'bool', default: false },
      { key: 'timeoutMs', label: 'Timeout (ms)', type: 'number', default: 0, help: '0 = auto-retry up to global step timeout.' },
    ],
    async run(ctx, p) {
      const timeoutMs = effectiveTimeout(ctx, p.timeoutMs);
      await retryUntil(async () => {
        const t = await ctx.page.readText(p.selector, { signal: ctx.signal });
        const hay = p.caseSensitive ? t : t.toLowerCase();
        const needle = p.caseSensitive ? String(p.expected) : String(p.expected).toLowerCase();
        if (!hay.includes(needle)) {
          throw new Error('Text "' + p.expected + '" not found in ' + p.selector + ' (found: "' + t.slice(0, 120) + '")');
        }
      }, timeoutMs, ctx.signal);
      ctx.log('Asserted "' + p.expected + '" in ' + p.selector);
    },
  },

  'assert.url': {
    label: 'Assert URL contains',
    category: 'Check',
    icon: '🔗',
    help: 'Auto-retries until the current URL contains the expected substring.',
    params: [
      { key: 'expected', label: 'URL contains', type: 'text', default: '', required: true },
      { key: 'timeoutMs', label: 'Timeout (ms)', type: 'number', default: 0, help: '0 = auto-retry up to global step timeout.' },
    ],
    async run(ctx, p) {
      const timeoutMs = effectiveTimeout(ctx, p.timeoutMs);
      await retryUntil(async () => {
        const u = await ctx.page.url({ signal: ctx.signal });
        if (!u.includes(String(p.expected))) {
          throw new Error('URL ' + u + ' does not contain "' + p.expected + '"');
        }
      }, timeoutMs, ctx.signal);
      ctx.log('URL check passed');
    },
  },

  'assert.title': {
    label: 'Assert title contains',
    category: 'Check',
    icon: '🔤',
    help: 'Auto-retries until the document title contains the expected text.',
    params: [
      { key: 'expected', label: 'Title contains', type: 'text', default: '', required: true },
      { key: 'timeoutMs', label: 'Timeout (ms)', type: 'number', default: 0, help: '0 = auto-retry up to global step timeout.' },
    ],
    async run(ctx, p) {
      const timeoutMs = effectiveTimeout(ctx, p.timeoutMs);
      await retryUntil(async () => {
        const t = await ctx.page.title({ signal: ctx.signal });
        if (!t.toLowerCase().includes(String(p.expected).toLowerCase())) {
          throw new Error('Title "' + t + '" does not contain "' + p.expected + '"');
        }
      }, timeoutMs, ctx.signal);
      ctx.log('Title check passed');
    },
  },

  // ---------------------------------------------------------- Control Flow
  'flow.ifElement': {
    label: 'If element exists',
    category: 'Control Flow',
    icon: '🔀',
    outputs: ['true', 'false'],
    help: 'Checks if an element exists (optionally visible) and branches along the True or False output.',
    params: [
      { key: 'selector', label: 'Locator / selector', type: 'text', default: '', required: true, placeholder: '#cookieBanner' },
      { key: 'visible', label: 'Must be visible', type: 'bool', default: true },
      { key: 'timeoutMs', label: 'Wait briefly (ms)', type: 'number', default: 0, help: 'Optional wait before concluding False (default 0 = immediate check).' },
    ],
    async run(ctx, p) {
      let exists = false;
      const waitMs = Math.max(0, Number(p.timeoutMs) || 0);
      if (waitMs > 0) {
        try {
          await ctx.page.waitForSelector(p.selector, { timeoutMs: waitMs, visible: !!p.visible, signal: ctx.signal });
          exists = true;
        } catch (e) {
          if (ctx.signal && ctx.signal.aborted) throw e;
          exists = false;
        }
      } else {
        exists = await ctx.page.hasElement(p.selector, { visible: !!p.visible, signal: ctx.signal });
      }
      const branch = exists ? 'true' : 'false';
      ctx.log('Condition element ' + p.selector + ' → ' + branch.toUpperCase());
      return { branch };
    },
  },

  'flow.ifVar': {
    label: 'If variable matches',
    category: 'Control Flow',
    icon: '⚖️',
    outputs: ['true', 'false'],
    help: 'Compares a value or ${variable} against an expected value and branches True or False.',
    params: [
      { key: 'left', label: 'Value / ${variable}', type: 'text', default: '', required: true, placeholder: '${status}' },
      { key: 'operator', label: 'Operator', type: 'select', options: ['equals', 'notEquals', 'contains', 'notEmpty', 'gt', 'lt'], default: 'equals' },
      { key: 'right', label: 'Compare to', type: 'text', default: '', placeholder: 'expected value' },
    ],
    async run(ctx, p) {
      const a = String(p.left ?? '');
      const b = String(p.right ?? '');
      const op = p.operator || 'equals';
      let ok = false;
      if (op === 'equals') ok = a === b;
      else if (op === 'notEquals') ok = a !== b;
      else if (op === 'contains') ok = a.includes(b);
      else if (op === 'notEmpty') ok = a.trim().length > 0;
      else if (op === 'gt') ok = Number(a) > Number(b);
      else if (op === 'lt') ok = Number(a) < Number(b);
      const branch = ok ? 'true' : 'false';
      ctx.log('Condition (' + op + ') → ' + branch.toUpperCase());
      return { branch };
    },
  },

  'flow.call': {
    label: 'Call sub-flow',
    category: 'Control Flow',
    icon: '📦',
    help: 'Runs another saved blueprint inside the same browser session, sharing variables (Page Object / reusable module pattern).',
    params: [
      { key: 'blueprint', label: 'Blueprint name', type: 'text', default: '', required: true, placeholder: 'e.g. login-flow' },
    ],
    async run(ctx, p) {
      if (!p.blueprint) throw new Error('No sub-flow blueprint name specified');
      if (typeof ctx.runSubflow !== 'function') throw new Error('Sub-flow execution is not configured');
      await ctx.runSubflow(p.blueprint);
    },
  },

  // --------------------------------------------------------------- Printer
  'printer.spooler': {
    label: 'Printer spooler check',
    category: 'Printer',
    icon: '🖨️',
    help: 'Monitors the OS print spooler (Windows Print Spooler / CUPS) to verify a print job arrived after clicking Print — ideal when the web page gives no feedback.',
    params: [
      { key: 'printerName', label: 'Printer name', type: 'text', default: '', placeholder: 'e.g. TOSHIBA B-EX4T1 (305 dpi) RFID (empty = any)', help: 'Partial or exact printer name. Supports ${variable}.' },
      { key: 'action', label: 'Action', type: 'select', options: ['waitForJob', 'waitAndClear', 'assertEmpty', 'checkStatus'], default: 'waitForJob', help: 'waitForJob = pass when job hits spooler/event log; waitAndClear = verify job then cancel it to save labels; assertEmpty = wait until queue empties; checkStatus = inspect printer status.' },
      { key: 'docContains', label: 'Document name contains', type: 'text', default: '', placeholder: 'optional filter (e.g. 520 or .btw)' },
      { key: 'lookbackSec', label: 'Lookback window (sec)', type: 'number', default: 15, help: 'Also match jobs submitted up to N seconds before this block started.' },
      { key: 'saveTo', label: 'Save job info to variable', type: 'text', default: '', placeholder: 'optional (e.g. lastPrintJob)' },
      { key: 'timeoutMs', label: 'Timeout (ms)', type: 'number', default: 0, help: '0 = use the global step timeout.' },
    ],
    async run(ctx, p) {
      const timeoutMs = effectiveTimeout(ctx, p.timeoutMs);
      const res = await checkSpooler({
        printerName: p.printerName || '',
        action: p.action || 'waitForJob',
        docContains: p.docContains || '',
        lookbackSec: p.lookbackSec !== '' && p.lookbackSec !== undefined ? Number(p.lookbackSec) : 15,
        timeoutMs,
        signal: ctx.signal,
        onLog: (m) => ctx.log(m),
      });
      if (res.job) {
        const j = res.job;
        const summary =
          'Spooler job #' + j.id + ' on "' + j.printer + '"' +
          (j.document ? ' — ' + j.document : '') +
          ' [' + j.status + ']' +
          (res.cleared ? ' (cleared from queue)' : '');
        ctx.log(summary);
        if (p.saveTo) ctx.setVariable(p.saveTo, JSON.stringify(j));
      } else if (res.action === 'checkStatus') {
        ctx.log('Printer "' + res.printer + '" status: ' + res.status + ' (' + res.jobCount + ' job(s) in queue)');
        if (p.saveTo) ctx.setVariable(p.saveTo, JSON.stringify(res));
      } else {
        ctx.log('Printer spooler "' + res.printer + '" is empty');
        if (p.saveTo) ctx.setVariable(p.saveTo, JSON.stringify(res));
      }
    },
  },

  // --------------------------------------------------------------- Capture
  'screenshot.capture': {
    label: 'Take screenshot',
    category: 'Capture',
    icon: '📸',
    help: 'Saves a PNG of the current page into /screenshots (and links it in the run log).',
    params: [
      { key: 'name', label: 'File name', type: 'text', default: '', placeholder: 'optional — defaults to "shot"' },
    ],
    async run(ctx, p) {
      const name = String(p.name || 'shot').replace(/[^A-Za-z0-9 _.-]/g, '').trim() || 'shot';
      const filename = 'run-' + ctx.runId + '-' + name + '.png';
      const file = path.join(ctx.screenshotsDir, filename);
      await ctx.page.screenshot(file, { signal: ctx.signal });
      const url = '/screenshots/' + encodeURIComponent(filename);
      ctx.log('Screenshot saved: ' + filename, { screenshot: url });
    },
  },

  // -------------------------------------------------------------- Advanced
  'script.eval': {
    label: 'Run JavaScript',
    category: 'Advanced',
    icon: '🧪',
    help: 'Evaluates a JavaScript expression in the page. Advanced escape hatch.',
    params: [
      { key: 'expression', label: 'JavaScript expression', type: 'textarea', default: '', required: true, placeholder: 'document.title' },
      { key: 'saveTo', label: 'Save result to variable', type: 'text', default: '' },
    ],
    async run(ctx, p) {
      const r = await ctx.page.evaluate(p.expression, { awaitPromise: true, signal: ctx.signal });
      const text = typeof r === 'object' && r !== null ? JSON.stringify(r) : String(r);
      ctx.log('JS result: ' + text.slice(0, 100));
      if (p.saveTo) ctx.setVariable(p.saveTo, text);
    },
  },
};

// Attach universal parameters (bypass, retries, delayMs) to every block type.
const BLOCK_TYPES = {};
for (const [type, def] of Object.entries(RAW_BLOCK_TYPES)) {
  const existingKeys = new Set((def.params || []).map((p) => p.key));
  const mergedParams = (def.params || []).slice();
  for (const cp of COMMON_PARAMS) {
    if (!existingKeys.has(cp.key)) mergedParams.push(Object.assign({}, cp));
  }
  BLOCK_TYPES[type] = Object.assign({}, def, {
    outputs: def.outputs || ['out'],
    params: mergedParams,
  });
}

module.exports = { BLOCK_TYPES, COMMON_PARAMS };
