'use strict';
/**
 * The modular block catalogue. Each block = label + category + icon +
 * parameter schema (used by the editor UI) + run() implementation
 * (used by the runner). Add a new entry here and it automatically
 * appears in the editor palette.
 */
const { openNewTab } = require('./browser');

const BLOCK_TYPES = {
  // ---------------------------------------------------------------- Browser
  'browser.open': {
    label: 'Open browser & go to URL',
    category: 'Browser',
    icon: '🌐',
    help: 'Start of the flow: launches Chrome and navigates to the URL.',
    params: [
      { key: 'url', label: 'URL', type: 'text', default: '', placeholder: 'https://example.com  or  ${link1}', help: 'Supports ${variable} references.' },
      { key: 'timeoutMs', label: 'Timeout (ms)', type: 'number', default: 0, help: 'How long to wait for the page to load — a maximum, not a delay: a faster load finishes the step immediately. 0 = use the global step timeout; a positive value overrides it for this block.' },
      { key: 'delayMs', label: 'Fixed delay (ms)', type: 'number', default: 0, help: 'Pause after this block finishes — helps slow the flow down. 0 = no pause (default).' },
    ],
    async run(ctx, p) {
      if (!p.url) throw new Error('No URL given');
      ctx.log('Navigating to ' + p.url);
      await ctx.page.goto(p.url, Number(p.timeoutMs) > 0 ? Number(p.timeoutMs) : ctx.stepTimeout);
    },
  },

  'browser.navigate': {
    label: 'Navigate to URL',
    category: 'Browser',
    icon: '🧭',
    help: 'Navigate the current tab to another URL.',
    params: [
      { key: 'url', label: 'URL', type: 'text', default: '', placeholder: '${link1}' },
      { key: 'timeoutMs', label: 'Timeout (ms)', type: 'number', default: 0, help: 'How long to wait for the page to load — a maximum, not a delay: a faster load finishes the step immediately. 0 = use the global step timeout; a positive value overrides it for this block.' },
      { key: 'delayMs', label: 'Fixed delay (ms)', type: 'number', default: 0, help: 'Pause after this block finishes — helps slow the flow down. 0 = no pause (default).' },
    ],
    async run(ctx, p) {
      if (!p.url) throw new Error('No URL given');
      ctx.log('Navigating to ' + p.url);
      await ctx.page.goto(p.url, Number(p.timeoutMs) > 0 ? Number(p.timeoutMs) : ctx.stepTimeout);
    },
  },

  'browser.newTab': {
    label: 'Open new tab',
    category: 'Browser',
    icon: '🗂️',
    help: 'Opens a new tab and makes it the active page for the following blocks.',
    params: [
      { key: 'url', label: 'URL', type: 'text', default: '', placeholder: 'optional' },
      { key: 'timeoutMs', label: 'Timeout (ms)', type: 'number', default: 0, help: 'How long to wait for the page to load — a maximum, not a delay: a faster load finishes the step immediately. 0 = use the global step timeout; a positive value overrides it for this block.' },
      { key: 'delayMs', label: 'Fixed delay (ms)', type: 'number', default: 0, help: 'Pause after this block finishes — helps slow the flow down. 0 = no pause (default).' },
    ],
    async run(ctx, p) {
      const page = await openNewTab(ctx.browserPort);
      if (p.url) await page.goto(p.url, Number(p.timeoutMs) > 0 ? Number(p.timeoutMs) : ctx.stepTimeout);
      ctx.setPage(page);
      ctx.log('Opened new tab' + (p.url ? ' → ' + p.url : ''));
    },
  },

  // ------------------------------------------------------------------ Input
  'input.text': {
    label: 'Enter text in field',
    category: 'Input',
    icon: '⌨️',
    help: 'Types a value into an input/textarea (fires input & change events, framework-safe).',
    params: [
      { key: 'selector', label: 'CSS selector', type: 'text', default: '', placeholder: '#username', help: 'e.g. #field1, input[name="email"], .btn' },
      { key: 'value', label: 'Value', type: 'text', default: '', placeholder: '${username}' },
      { key: 'clear', label: 'Clear field first', type: 'bool', default: true },
      { key: 'timeoutMs', label: 'Timeout (ms)', type: 'number', default: 0, help: 'How long to wait for the element to appear before acting — a maximum, not a delay: an element already on the page lets the step proceed at once. 0 = act immediately (fails fast if the element is missing). A positive value overrides the global step timeout for this block.' },
      { key: 'delayMs', label: 'Fixed delay (ms)', type: 'number', default: 0, help: 'Pause after this block finishes — helps slow the flow down. 0 = no pause (default).' },
    ],
    async run(ctx, p) {
      if (!p.selector) throw new Error('No selector given');
      const waitMs = Number(p.timeoutMs);
      if (Number.isFinite(waitMs) && waitMs > 0) await ctx.page.waitForSelector(p.selector, { timeoutMs: waitMs });
      await ctx.page.typeText(p.selector, p.value, { clear: p.clear !== false });
      ctx.log('Entered text in ' + p.selector + ' (' + String(p.value).length + ' chars)');
    },
  },

  'input.clear': {
    label: 'Clear field',
    category: 'Input',
    icon: '🧹',
    params: [
      { key: 'selector', label: 'CSS selector', type: 'text', default: '' },
      { key: 'timeoutMs', label: 'Timeout (ms)', type: 'number', default: 0, help: 'How long to wait for the element to appear before acting — a maximum, not a delay: an element already on the page lets the step proceed at once. 0 = act immediately (fails fast if the element is missing). A positive value overrides the global step timeout for this block.' },
      { key: 'delayMs', label: 'Fixed delay (ms)', type: 'number', default: 0, help: 'Pause after this block finishes — helps slow the flow down. 0 = no pause (default).' },
    ],
    async run(ctx, p) {
      const waitMs = Number(p.timeoutMs);
      if (Number.isFinite(waitMs) && waitMs > 0) await ctx.page.waitForSelector(p.selector, { timeoutMs: waitMs });
      await ctx.page.clearText(p.selector);
      ctx.log('Cleared ' + p.selector);
    },
  },

  // ----------------------------------------------------------- Interaction
  'click.element': {
    label: 'Click element',
    category: 'Interaction',
    icon: '🖱️',
    help: 'Clicks a button, link, menu item…',
    params: [
      { key: 'selector', label: 'CSS selector', type: 'text', default: '', placeholder: '#header1' },
      { key: 'mode', label: 'Click mode', type: 'select', options: ['auto', 'mouse', 'dom'], default: 'auto', help: 'auto/dom = reliable element click; mouse = real mouse events' },
      { key: 'timeoutMs', label: 'Wait for element (ms)', type: 'number', default: 0, help: 'How long to wait for the element to appear before clicking — a maximum, not a delay: an element already on the page is clicked at once. 0 = 3000 ms default. Overrides the global step timeout for this block.' },
      { key: 'delayMs', label: 'Fixed delay (ms)', type: 'number', default: 0, help: 'Pause after this block finishes — helps slow the flow down. 0 = no pause (default).' },
    ],
    async run(ctx, p) {
      if (!p.selector) throw new Error('No selector given');
      const waitMs = Number(p.timeoutMs) > 0 ? Number(p.timeoutMs) : 3000;
      await ctx.page.click(p.selector, { mode: p.mode || 'auto', timeoutMs: waitMs });
      ctx.log('Clicked ' + p.selector);
    },
  },

  'select.dropdown': {
    label: 'Select from dropdown',
    category: 'Interaction',
    icon: '🔽',
    help: 'Chooses an option inside a <select> element.',
    params: [
      { key: 'selector', label: 'Select CSS selector', type: 'text', default: '', placeholder: '#dropdown1' },
      { key: 'by', label: 'Match option by', type: 'select', options: ['value', 'label', 'index'], default: 'value' },
      { key: 'option', label: 'Option', type: 'text', default: '', placeholder: 'value, label text or 0-based index' },
      { key: 'saveTo', label: 'Save selected text to variable', type: 'text', default: '', placeholder: 'optional' },
      { key: 'timeoutMs', label: 'Timeout (ms)', type: 'number', default: 0, help: 'How long to wait for the element to appear before acting — a maximum, not a delay: an element already on the page lets the step proceed at once. 0 = act immediately (fails fast if the element is missing). A positive value overrides the global step timeout for this block.' },
      { key: 'delayMs', label: 'Fixed delay (ms)', type: 'number', default: 0, help: 'Pause after this block finishes — helps slow the flow down. 0 = no pause (default).' },
    ],
    async run(ctx, p) {
      if (!p.selector) throw new Error('No selector given');
      const waitMs = Number(p.timeoutMs);
      if (Number.isFinite(waitMs) && waitMs > 0) await ctx.page.waitForSelector(p.selector, { timeoutMs: waitMs });
      const r = await ctx.page.selectOption(p.selector, { by: p.by || 'value', option: p.option });
      ctx.log('Selected "' + r.text + '" in ' + p.selector);
      if (p.saveTo) ctx.setVariable(p.saveTo, r.text);
    },
  },

  'read.field': {
    label: 'Read value into variable',
    category: 'Data',
    icon: '📖',
    help: 'Reads text/value/attribute of an element and stores it in a variable for later steps.',
    params: [
      { key: 'selector', label: 'CSS selector', type: 'text', default: '' },
      { key: 'as', label: 'Read', type: 'select', options: ['text', 'value', 'attribute'], default: 'text' },
      { key: 'attribute', label: 'Attribute name', type: 'text', default: '', placeholder: 'href (only when Read = attribute)' },
      { key: 'saveTo', label: 'Save to variable', type: 'text', default: '' },
      { key: 'timeoutMs', label: 'Timeout (ms)', type: 'number', default: 0, help: 'How long to wait for the element to appear before acting — a maximum, not a delay: an element already on the page lets the step proceed at once. 0 = act immediately (fails fast if the element is missing). A positive value overrides the global step timeout for this block.' },
      { key: 'delayMs', label: 'Fixed delay (ms)', type: 'number', default: 0, help: 'Pause after this block finishes — helps slow the flow down. 0 = no pause (default).' },
    ],
    async run(ctx, p) {
      if (!p.saveTo) throw new Error('No target variable given (parameter "Save to variable")');
      const waitMs = Number(p.timeoutMs);
      if (Number.isFinite(waitMs) && waitMs > 0) await ctx.page.waitForSelector(p.selector, { timeoutMs: waitMs });
      let v;
      if (p.as === 'value') v = await ctx.page.readValue(p.selector);
      else if (p.as === 'attribute') v = await ctx.page.readAttribute(p.selector, p.attribute || 'href');
      else v = await ctx.page.readText(p.selector);
      ctx.setVariable(p.saveTo, v == null ? '' : String(v));
    },
  },

  // ------------------------------------------------------------------ Wait
  'wait.element': {
    label: 'Wait for element',
    category: 'Wait',
    icon: '⏳',
    params: [
      { key: 'selector', label: 'CSS selector', type: 'text', default: '' },
      { key: 'visible', label: 'Must be visible', type: 'bool', default: false },
      { key: 'timeoutMs', label: 'Timeout (ms)', type: 'number', default: 0, help: 'Maximum wait, not a delay — an element already present finishes the step immediately. 0 = use the global step timeout; a positive value overrides it for this block.' },
      { key: 'delayMs', label: 'Fixed delay (ms)', type: 'number', default: 0, help: 'Pause after this block finishes — helps slow the flow down. 0 = no pause (default).' },
    ],
    async run(ctx, p) {
      await ctx.page.waitForSelector(p.selector, {
        timeoutMs: Number(p.timeoutMs) > 0 ? Number(p.timeoutMs) : ctx.stepTimeout,
        visible: !!p.visible,
      });
      ctx.log('Element ' + p.selector + ' ready' + (p.visible ? ' & visible' : ''));
    },
  },

  'wait.navigation': {
    label: 'Wait for page load',
    category: 'Wait',
    icon: '🔄',
    help: 'Waits until the tab navigates to a new URL and finishes loading. Use after clicks that navigate.',
    params: [
      { key: 'timeoutMs', label: 'Timeout (ms)', type: 'number', default: 0, help: 'Maximum wait, not a delay — a page that is already loaded finishes the step immediately. 0 = use the global step timeout; a positive value overrides it for this block.' },
      { key: 'delayMs', label: 'Fixed delay (ms)', type: 'number', default: 0, help: 'Pause after this block finishes — helps slow the flow down. 0 = no pause (default).' },
    ],
    async run(ctx, p) {
      const timeout = Number(p.timeoutMs) > 0 ? Number(p.timeoutMs) : ctx.stepTimeout;
      const startUrl = await ctx.page.url();
      const start = Date.now();
      // If the previous block's navigation already completed before this step
      // started (fast local pages), the URL never changes — accept the settled
      // page after a short grace period instead of waiting forever.
      const graceMs = 1200;
      let sawOtherUrl = false;
      while (Date.now() - start < timeout) {
        let st = null;
        try {
          st = await ctx.page.evaluate('({ url: location.href, ready: document.readyState })');
        } catch {
          st = null; // navigation in progress
        }
        if (st) {
          if (st.url !== startUrl) {
            sawOtherUrl = true;
            if (st.ready === 'complete') {
              // Brief settle so layout + the input pipeline of the freshly
              // navigated page are fully ready before the next block clicks.
              await new Promise((r) => setTimeout(r, 350));
              ctx.log('Page loaded: ' + st.url);
              return;
            }
          } else if (st.ready === 'complete' && Date.now() - start >= graceMs) {
            ctx.log('Page already loaded at ' + st.url);
            return;
          }
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      throw new Error('Navigation did not complete within ' + timeout + ' ms' + (sawOtherUrl ? '' : ' (page never changed)'));
    },
  },

  'wait.fixed': {
    label: 'Fixed delay',
    category: 'Wait',
    icon: '⏱️',
    params: [
      { key: 'ms', label: 'Milliseconds', type: 'number', default: 1000 },
      { key: 'delayMs', label: 'Fixed delay (ms)', type: 'number', default: 0, help: 'Extra pause after this block finishes — helps slow the flow down. 0 = no pause (default).' },
    ],
    async run(ctx, p) {
      const ms = Number(p.ms) || 0;
      await new Promise((r) => setTimeout(r, ms));
      ctx.log('Waited ' + ms + ' ms');
    },
  },

  // ----------------------------------------------------------------- Check
  'assert.text': {
    label: 'Assert text present',
    category: 'Check',
    icon: '✅',
    help: 'Fails the step if the element text does not contain the expected text.',
    params: [
      { key: 'selector', label: 'CSS selector', type: 'text', default: '' },
      { key: 'expected', label: 'Expected text', type: 'text', default: '', placeholder: '${value1}' },
      { key: 'caseSensitive', label: 'Case sensitive', type: 'bool', default: false },
      { key: 'timeoutMs', label: 'Timeout (ms)', type: 'number', default: 0, help: 'How long to wait for the element to appear before acting — a maximum, not a delay: an element already on the page lets the step proceed at once. 0 = act immediately (fails fast if the element is missing). A positive value overrides the global step timeout for this block.' },
      { key: 'delayMs', label: 'Fixed delay (ms)', type: 'number', default: 0, help: 'Pause after this block finishes — helps slow the flow down. 0 = no pause (default).' },
    ],
    async run(ctx, p) {
      const waitMs = Number(p.timeoutMs);
      if (Number.isFinite(waitMs) && waitMs > 0) await ctx.page.waitForSelector(p.selector, { timeoutMs: waitMs });
      const t = await ctx.page.readText(p.selector);
      const hay = p.caseSensitive ? t : t.toLowerCase();
      const needle = p.caseSensitive ? String(p.expected) : String(p.expected).toLowerCase();
      if (!hay.includes(needle)) {
        throw new Error('Text "' + p.expected + '" not found in ' + p.selector + ' (found: "' + t.slice(0, 120) + '")');
      }
      ctx.log('Asserted "' + p.expected + '" in ' + p.selector);
    },
  },

  'assert.url': {
    label: 'Assert URL contains',
    category: 'Check',
    icon: '🔗',
    params: [
      { key: 'expected', label: 'URL contains', type: 'text', default: '' },
      { key: 'delayMs', label: 'Fixed delay (ms)', type: 'number', default: 0, help: 'Pause after this block finishes — helps slow the flow down. 0 = no pause (default).' },
    ],
    async run(ctx, p) {
      const u = await ctx.page.url();
      if (!u.includes(String(p.expected))) throw new Error('URL ' + u + ' does not contain "' + p.expected + '"');
      ctx.log('URL check passed');
    },
  },

  'assert.title': {
    label: 'Assert title contains',
    category: 'Check',
    icon: '🔤',
    params: [
      { key: 'expected', label: 'Title contains', type: 'text', default: '' },
      { key: 'delayMs', label: 'Fixed delay (ms)', type: 'number', default: 0, help: 'Pause after this block finishes — helps slow the flow down. 0 = no pause (default).' },
    ],
    async run(ctx, p) {
      const t = await ctx.page.title();
      if (!t.toLowerCase().includes(String(p.expected).toLowerCase())) throw new Error('Title "' + t + '" does not contain "' + p.expected + '"');
      ctx.log('Title check passed');
    },
  },

  // --------------------------------------------------------------- Capture
  'screenshot.capture': {
    label: 'Take screenshot',
    category: 'Capture',
    icon: '📸',
    help: 'Saves a PNG of the current page into the /screenshots folder.',
    params: [
      { key: 'name', label: 'File name', type: 'text', default: '', placeholder: 'optional — defaults to "shot"' },
      { key: 'delayMs', label: 'Fixed delay (ms)', type: 'number', default: 0, help: 'Pause after this block finishes — helps slow the flow down. 0 = no pause (default).' },
    ],
    async run(ctx, p) {
      const name = String(p.name || 'shot').replace(/[^A-Za-z0-9 _.-]/g, '').trim() || 'shot';
      const file = require('path').join(ctx.screenshotsDir, 'run-' + ctx.runId + '-' + name + '.png');
      await ctx.page.screenshot(file);
      ctx.log('Screenshot saved: ' + file);
    },
  },

  // -------------------------------------------------------------- Advanced
  'script.eval': {
    label: 'Run JavaScript',
    category: 'Advanced',
    icon: '🧪',
    help: 'Evaluates a JavaScript expression in the page. Advanced escape hatch.',
    params: [
      { key: 'expression', label: 'JavaScript expression', type: 'textarea', default: '', placeholder: 'document.title' },
      { key: 'saveTo', label: 'Save result to variable', type: 'text', default: '' },
      { key: 'delayMs', label: 'Fixed delay (ms)', type: 'number', default: 0, help: 'Pause after this block finishes — helps slow the flow down. 0 = no pause (default).' },
    ],
    async run(ctx, p) {
      const r = await ctx.page.evaluate(p.expression, { awaitPromise: true });
      const text = typeof r === 'object' && r !== null ? JSON.stringify(r) : String(r);
      ctx.log('JS result: ' + text.slice(0, 100));
      if (p.saveTo) ctx.setVariable(p.saveTo, text);
    },
  },
};

module.exports = { BLOCK_TYPES };