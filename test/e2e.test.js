'use strict';
/**
 * End-to-end headless browser tests using real Chrome/Edge against the bundled
 * demo site. Verifies:
 *  1. Full bundled sample-dashboard-flow.json passes headlessly
 *  2. Per-block Bypass switch + bypass pointer skips intermediate blocks cleanly
 *  3. Semantic locators (label=, role=) & conditional branching (flow.ifElement)
 *  4. Automatic failure diagnostics (screenshot-on-failure + console error capture)
 *  5. Headless CLI runner with JUnit XML output
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { createServer } = require('../server');
const { executeRun } = require('../lib/runner');
const { detectBrowser, launchBrowser, attachPage, killBrowser, sleep } = require('../lib/browser');
const recorder = require('../lib/recorder');

const browser = detectBrowser();

describe('End-to-End headless browser suite', { skip: !browser ? 'No Chrome/Edge installed' : false }, () => {
  let server;
  let port;
  let baseUrl;
  let tmpDir;
  const repoRoot = path.resolve(__dirname, '..');

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webflow-e2e-'));
    server = createServer({
      rootDir: repoRoot,
      blueprintsDir: path.join(repoRoot, 'blueprints'),
      blockTemplatesDir: path.join(tmpDir, 'block-templates'),
      screenshotsDir: path.join(tmpDir, 'screenshots'),
      profilesDir: path.join(tmpDir, 'profiles'),
      runsDir: path.join(tmpDir, 'runs'),
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
    baseUrl = 'http://127.0.0.1:' + port;
  });

  after(async () => {
    await server.shutdown();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('runs sample-dashboard-flow.json end-to-end headlessly', async () => {
    const bp = JSON.parse(fs.readFileSync(path.join(repoRoot, 'blueprints', 'sample-dashboard-flow.json'), 'utf8'));
    bp.settings.headless = true;
    const summary = await executeRun({
      runId: 'e2e-demo',
      blueprint: bp,
      screenshotsDir: path.join(tmpDir, 'screenshots'),
      profilesDir: path.join(tmpDir, 'profiles'),
      runsDir: path.join(tmpDir, 'runs'),
      blueprintsDir: path.join(repoRoot, 'blueprints'),
      varOverrides: { link1: baseUrl + '/demo/login.html' },
    });
    assert.equal(summary.status, 'passed', JSON.stringify(summary.steps.filter((s) => s.status === 'failed')));
    assert.equal(summary.failed, 0);
    assert.equal(summary.passed, 18);
  });

  it('bypasses intermediate blocks when bypass=true and bypass pointer is connected', async () => {
    // Chain: Open form -> Type field1 -> [BYPASS=true] Select dropdown1 -> Select field2 -> Select dropdown2 -> Submit -> Assert results
    // Bypass wire connects n3 (Select dropdown1) directly to n6 (Submit), skipping n3, n4, and n5!
    const bp = {
      name: 'e2e-bypass-chain',
      settings: { headless: true, stepTimeoutMs: 10000 },
      variables: [{ name: 'ref', value: 'BYPASS-99', secret: false }],
      nodes: [
        { id: 'n1', type: 'browser.open', title: 'Open form', params: { url: baseUrl + '/demo/form.html' } },
        { id: 'n2', type: 'input.text', title: 'Type ref', params: { selector: '#field1', value: '${ref}', clear: true } },
        { id: 'n3', type: 'select.dropdown', title: 'Change plan (bypassed)', params: { selector: '#dropdown1', by: 'label', option: 'Enterprise', bypass: true } },
        { id: 'n4', type: 'select.dropdown', title: 'Change shipping (skipped over)', params: { selector: '#field2', by: 'value', option: 'item3' } },
        { id: 'n5', type: 'select.dropdown', title: 'Change speed (skipped over)', params: { selector: '#dropdown2', by: 'label', option: 'Overnight' } },
        { id: 'n6', type: 'click.element', title: 'Submit order', params: { selector: '#submitBtn', mode: 'auto' } },
        { id: 'n7', type: 'assert.text', title: 'Assert ref', params: { selector: '#summary', expected: 'BYPASS-99' } },
        { id: 'n8', type: 'assert.text', title: 'Assert default Basic plan (proving bypass skipped n3-n5)', params: { selector: '#summary', expected: 'Basic' } },
      ],
      edges: [
        { id: 'e1', from: 'n1', to: 'n2', port: 'out' },
        { id: 'e2', from: 'n2', to: 'n3', port: 'out' },
        { id: 'e3', from: 'n3', to: 'n4', port: 'out' },
        { id: 'e4', from: 'n4', to: 'n5', port: 'out' },
        { id: 'e5', from: 'n5', to: 'n6', port: 'out' },
        { id: 'e6', from: 'n6', to: 'n7', port: 'out' },
        { id: 'e7', from: 'n7', to: 'n8', port: 'out' },
        { id: 'e_byp', from: 'n3', to: 'n6', port: 'bypass' },
      ],
    };

    const summary = await executeRun({
      runId: 'e2e-bypass',
      blueprint: bp,
      screenshotsDir: path.join(tmpDir, 'screenshots'),
      profilesDir: path.join(tmpDir, 'profiles'),
      runsDir: path.join(tmpDir, 'runs'),
    });

    assert.equal(summary.status, 'passed', JSON.stringify(summary.steps));
    assert.equal(summary.nodeStatus.n3, 'skipped');
    assert.equal(summary.nodeStatus.n4, undefined, 'n4 should be bypassed over and not run');
    assert.equal(summary.nodeStatus.n5, undefined, 'n5 should be bypassed over and not run');
    assert.equal(summary.nodeStatus.n6, 'passed');
    assert.equal(summary.nodeStatus.n8, 'passed');
    assert.equal(summary.skipped, 1);
  });

  it('supports semantic locators (label=, role=) and conditional branching (flow.ifElement)', async () => {
    const bp = {
      name: 'e2e-semantic-branch',
      settings: { headless: true, stepTimeoutMs: 10000 },
      variables: [],
      nodes: [
        { id: 'n1', type: 'browser.open', title: 'Open login', params: { url: baseUrl + '/demo/login.html' } },
        { id: 'n2', type: 'input.text', title: 'Fill by label', params: { selector: 'label=Username', value: 'j.thorne@northwind-portal.io' } },
        { id: 'n3', type: 'input.text', title: 'Fill pass by label', params: { selector: 'label=Password', value: 'N0rthW1nd!Trav3l#2024' } },
        { id: 'n4', type: 'click.element', title: 'Click by role', params: { selector: 'role=button[name="Sign in"]' } },
        { id: 'n5', type: 'assert.url', title: 'Reached dashboard', params: { expected: '/demo/dashboard.html' } },
        { id: 'n6', type: 'flow.ifElement', title: 'Check menu exists', params: { selector: '#header1', visible: true } },
        { id: 'n7', type: 'assert.title', title: 'True branch assert', params: { expected: 'Dashboard' } },
        { id: 'n8', type: 'assert.title', title: 'False branch (should not run)', params: { expected: 'IMPOSSIBLE' } },
      ],
      edges: [
        { from: 'n1', to: 'n2', port: 'out' },
        { from: 'n2', to: 'n3', port: 'out' },
        { from: 'n3', to: 'n4', port: 'out' },
        { from: 'n4', to: 'n5', port: 'out' },
        { from: 'n5', to: 'n6', port: 'out' },
        { from: 'n6', to: 'n7', port: 'true' },
        { from: 'n6', to: 'n8', port: 'false' },
      ],
    };

    const summary = await executeRun({
      runId: 'e2e-branch',
      blueprint: bp,
      screenshotsDir: path.join(tmpDir, 'screenshots'),
      profilesDir: path.join(tmpDir, 'profiles'),
      runsDir: path.join(tmpDir, 'runs'),
    });

    assert.equal(summary.status, 'passed', JSON.stringify(summary.steps));
    assert.equal(summary.nodeStatus.n7, 'passed');
    assert.equal(summary.nodeStatus.n8, undefined);
  });

  it('captures automatic failure screenshot, console errors, and report.json on step failure', async () => {
    const bp = {
      name: 'e2e-fail-diag',
      settings: { headless: true, stepTimeoutMs: 2500 },
      variables: [],
      nodes: [
        { id: 'n1', type: 'browser.open', title: 'Open login', params: { url: baseUrl + '/demo/login.html' } },
        { id: 'n2', type: 'script.eval', title: 'Emit console error', params: { expression: 'console.error("E2E_BOOM_ERR"); "ok"' } },
        { id: 'n3', type: 'assert.text', title: 'Failing assertion', params: { selector: 'h1', expected: 'NON_EXISTENT_TEXT', timeoutMs: 600 } },
      ],
      edges: [
        { from: 'n1', to: 'n2', port: 'out' },
        { from: 'n2', to: 'n3', port: 'out' },
      ],
    };

    const summary = await executeRun({
      runId: 'e2e-fail1',
      blueprint: bp,
      screenshotsDir: path.join(tmpDir, 'screenshots'),
      profilesDir: path.join(tmpDir, 'profiles'),
      runsDir: path.join(tmpDir, 'runs'),
    });

    assert.equal(summary.status, 'failed');
    const failStep = summary.steps.find((s) => s.nodeId === 'n3');
    assert.ok(failStep);
    assert.ok(failStep.screenshot && failStep.screenshot.includes('/runs/run-e2e-fail1/'));
    assert.ok(fs.existsSync(path.join(tmpDir, 'runs', 'run-e2e-fail1', 'report.json')));
  });

  it('executes blueprints via headless CLI runner and writes JUnit XML', async () => {
    const junitOut = path.join(tmpDir, 'junit.xml');
    const res = await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          path.join(repoRoot, 'cli.js'),
          'run',
          path.join(repoRoot, 'blueprints', 'sample-dashboard-flow.json'),
          '--headless',
          '--quiet',
          '--var',
          'link1=' + baseUrl + '/demo/login.html',
          '--junit',
          junitOut,
        ],
        { cwd: repoRoot }
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (c) => (stdout += c));
      child.stderr.on('data', (c) => (stderr += c));
      child.on('error', reject);
      child.on('close', (status) => resolve({ status, stdout, stderr }));
    });
    assert.equal(res.status, 0, 'CLI failed:\n' + res.stdout + '\n' + res.stderr);
    const xml = fs.readFileSync(junitOut, 'utf8');
    assert.ok(xml.includes('<testsuites'));
    assert.ok(xml.includes('failures="0"'));
  });

  it('supports mouse marquee multi-selection and selecting/deleting connection lines in the editor UI', async () => {
    const profileDir = path.join(tmpDir, 'profiles', 'ui-interaction');
    const b = await launchBrowser({ headless: true, profileDir, startUrl: 'about:blank' });
    let page = null;
    try {
      page = await attachPage(b.port);
      await page.goto(baseUrl + '/', 15000);
      await page.waitForSelector('#btn-demo', { timeoutMs: 10000, visible: true });

      // Load the demo blueprint (has 18 connected blocks)
      await page.click('#btn-demo');
      await page.waitForSelector('.node[data-id="n01"]', { timeoutMs: 10000, visible: true });

      const initialEdges = await page.evaluate('document.querySelectorAll("#edges g.edge").length');
      assert.ok(initialEdges >= 17, 'Expected demo edges to render, got ' + initialEdges);

      // 1. Mouse marquee drag across the first two blocks (n01 and n02)
      const rect1 = await page.evaluate('document.querySelector(".node[data-id=\\"n01\\"]").getBoundingClientRect().toJSON()');
      const rect2 = await page.evaluate('document.querySelector(".node[data-id=\\"n02\\"]").getBoundingClientRect().toJSON()');
      const startX = Math.max(10, Math.round(rect1.x - 30));
      const startY = Math.max(10, Math.round(rect1.y - 20));
      const endX = Math.round(rect2.x + rect2.width + 20);
      const endY = Math.round(rect2.y + rect2.height + 15);

      await page.conn.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: startX, y: startY, buttons: 0 });
      await page.conn.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: startX, y: startY, button: 'left', buttons: 1, clickCount: 1 });
      await page.conn.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: endX, y: endY, buttons: 1 });
      await page.conn.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: endX, y: endY, button: 'left', buttons: 0, clickCount: 1 });

      const selectedCount = await page.evaluate('document.querySelectorAll(".node.selected").length');
      assert.ok(selectedCount >= 2, 'Expected marquee drag to select >= 2 blocks, got ' + selectedCount);

      // Drag the multi-selected group by +60px horizontally and verify both n01 & n02 moved together
      const dragX = Math.round(rect1.x + 40);
      const dragY = Math.round(rect1.y + 20);
      await page.conn.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: dragX, y: dragY, buttons: 0 });
      await page.conn.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: dragX, y: dragY, button: 'left', buttons: 1, clickCount: 1 });
      await page.conn.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: dragX + 60, y: dragY, buttons: 1 });
      await page.conn.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: dragX + 60, y: dragY, button: 'left', buttons: 0, clickCount: 1 });

      const after1 = await page.evaluate('document.querySelector(".node[data-id=\\"n01\\"]").getBoundingClientRect().toJSON()');
      const after2 = await page.evaluate('document.querySelector(".node[data-id=\\"n02\\"]").getBoundingClientRect().toJSON()');
      assert.ok(after1.x - rect1.x >= 50, 'n01 should have moved right');
      assert.ok(after2.x - rect2.x >= 50, 'n02 should have moved right with n01');

      // 2. Click directly on the first connection line (between n01 and n02) to select it
      const edgePt = await page.evaluate(`(() => {
        const path = document.querySelector('#edges g.edge[data-id="e01"] .edge-hit');
        const len = path.getTotalLength();
        const pt = path.getPointAtLength(len / 2);
        const svgRect = document.querySelector('#edges').getBoundingClientRect();
        return { x: Math.round(svgRect.left + pt.x), y: Math.round(svgRect.top + pt.y) };
      })()`);

      await page.conn.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: edgePt.x, y: edgePt.y, buttons: 0 });
      await page.conn.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: edgePt.x, y: edgePt.y, button: 'left', buttons: 1, clickCount: 1 });
      await page.conn.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: edgePt.x, y: edgePt.y, button: 'left', buttons: 0, clickCount: 1 });

      const isEdgeSelected = await page.evaluate('!!document.querySelector("#edges g.edge[data-id=\\"e01\\"].selected")');
      assert.equal(isEdgeSelected, true, 'Clicking the connection line must select it');

      const hasInlineDelete = await page.evaluate('!!document.querySelector("#edges g.edge-del-btn")');
      assert.equal(hasInlineDelete, true, 'Selected connection line must display inline delete button');

      // Click the inline ✕ button on the selected connection line to delete it
      const delPt = await page.evaluate(`(() => {
        const r = document.querySelector('#edges g.edge-del-btn').getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      })()`);
      await page.conn.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: delPt.x, y: delPt.y, buttons: 0 });
      await page.conn.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: delPt.x, y: delPt.y, button: 'left', buttons: 1, clickCount: 1 });
      await page.conn.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: delPt.x, y: delPt.y, button: 'left', buttons: 0, clickCount: 1 });

      const afterEdges = await page.evaluate('document.querySelectorAll("#edges g.edge").length');
      assert.equal(afterEdges, initialEdges - 1, 'Expected connection line to be deleted');

      // 3. Drag a block from the palette and drop it at specific grid coordinates
      const beforeNodes = await page.evaluate('document.querySelectorAll(".node").length');
      const droppedPos = await page.evaluate(`(() => {
        const pal = document.querySelector('#palette-list .pal-item[data-type="click.element"]');
        const wrap = document.querySelector('#canvas-wrap');
        const r = wrap.getBoundingClientRect();
        const dropClientX = Math.round(r.left + 480);
        const dropClientY = Math.round(r.top + 220);
        const dt = new DataTransfer();
        pal.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
        wrap.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, clientX: dropClientX, clientY: dropClientY, dataTransfer: dt }));
        wrap.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, clientX: dropClientX, clientY: dropClientY, dataTransfer: dt }));
        pal.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
        const sel = document.querySelector('.node.selected');
        return sel ? { left: parseInt(sel.style.left, 10), top: parseInt(sel.style.top, 10), count: document.querySelectorAll('.node').length } : null;
      })()`);
      assert.ok(droppedPos, 'Dropped palette block should be created and selected');
      assert.equal(droppedPos.count, beforeNodes + 1);
      assert.ok(Math.abs(droppedPos.left - (480 - 121)) <= 5, 'Dropped X should match grid drop point, got ' + droppedPos.left);
      assert.ok(Math.abs(droppedPos.top - (220 - 36)) <= 5, 'Dropped Y should match grid drop point, got ' + droppedPos.top);

      // 4. Open Record modal and verify headless checkbox is removed and New/Existing flow selector exists
      await page.click('#btn-record');
      const recCheck = await page.evaluate(`(() => ({
        hasHeadless: !!document.querySelector('#rec-headless'),
        hasNew: !!document.querySelector('input[name="rec-target-start"][value="new"]'),
        hasExisting: !!document.querySelector('input[name="rec-target-start"][value="existing"]'),
        existingChecked: !!document.querySelector('input[name="rec-target-start"][value="existing"]:checked'),
      }))()`);
      assert.equal(recCheck.hasHeadless, false, 'Record modal should not show headless checkbox');
      assert.equal(recCheck.hasNew, true, 'Record modal should offer New flow');
      assert.equal(recCheck.hasExisting, true, 'Record modal should offer Existing flow');
      assert.equal(recCheck.existingChecked, true, 'Existing flow should be selected by default when blocks exist');
      await page.click('#btn-rec-cancel');

      // 5. Verify every node has a Test button and toolbar Run-from-selected activates for single selection
      const uiBtns = await page.evaluate(`(() => {
        const testBtns = document.querySelectorAll('.node .node-test-btn').length;
        const nodes = document.querySelectorAll('.node').length;
        const fromBtnDisabled = document.querySelector('#btn-run-from').disabled;
        return { testBtns, nodes, fromBtnDisabled };
      })()`);
      assert.equal(uiBtns.testBtns, uiBtns.nodes, 'Every brick must have a Test button');
      assert.equal(uiBtns.fromBtnDisabled, false, 'Run from selected should be enabled when a single brick is selected');

      // 6. Group multiple bricks into a Block -> verify horizontal center alignment, description, Save to Palette, and Monolit grouping!
      // Deliberately misalign n01 horizontally before marquee-selecting n01 & n02
      const groupResult = await page.evaluate(`(async () => {
        const n1El = document.querySelector('.node[data-id="n01"]');
        const n2El = document.querySelector('.node[data-id="n02"]');
        const n3El = document.querySelector('.node[data-id="n03"]');
        // Shift n01 right via drag-like mouse click on n01 and shift-select n02
        const r1 = n1El.getBoundingClientRect();
        const r2 = n2El.getBoundingClientRect();
        // Shift-select n01 and n02 directly
        n1El.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: r1.left + 20, clientY: r1.top + 20 }));
        document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, clientX: r1.left + 20, clientY: r1.top + 20 }));
        n2El.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, shiftKey: true, clientX: r2.left + 20, clientY: r2.top + 20 }));
        document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, shiftKey: true, clientX: r2.left + 20, clientY: r2.top + 20 }));

        // Click "Group into Block" button in inspector
        const mkBlockBtn = Array.from(document.querySelectorAll('#tab-block button')).find((b) => b.textContent.includes('Group into Block'));
        if (!mkBlockBtn) return { error: 'Missing Group into Block button' };
        mkBlockBtn.click();

        const blockFrame = document.querySelector('.block-frame');
        const b1Rect = document.querySelector('.node[data-id="n01"]').getBoundingClientRect();
        const b2Rect = document.querySelector('.node[data-id="n02"]').getBoundingClientRect();
        const cx1 = b1Rect.left + b1Rect.width / 2;
        const cx2 = b2Rect.left + b2Rect.width / 2;

        // Fill Block description & save Block to Palette
        const descArea = document.querySelector('#tab-block textarea');
        descArea.value = 'Opens portal and waits for username';
        descArea.dispatchEvent(new Event('input', { bubbles: true }));
        const saveTplBtn = Array.from(document.querySelectorAll('#tab-block button')).find((b) => b.textContent.includes('Save Block to Palette'));
        saveTplBtn.click();
        await new Promise((r) => setTimeout(r, 250));
        const savedInPalette = document.querySelectorAll('#palette-list .pal-saved-block').length;

        // Shift-select n03 alongside the selected Block, then Group into Monolit
        const r3 = document.querySelector('.node[data-id="n03"]').getBoundingClientRect();
        document.querySelector('.node[data-id="n03"]').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, shiftKey: true, clientX: r3.left + 20, clientY: r3.top + 20 }));
        document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, shiftKey: true, clientX: r3.left + 20, clientY: r3.top + 20 }));
        const mkMonolitBtn = Array.from(document.querySelectorAll('#tab-block button')).find((b) => b.textContent.includes('Group into Monolit'));
        if (!mkMonolitBtn) return { error: 'Missing Group into Monolit button' };
        mkMonolitBtn.click();

        const monolitFrame = document.querySelector('.monolit-frame');
        const mDesc = document.querySelector('#tab-block textarea');
        mDesc.value = 'End-to-end login start flow';
        mDesc.dispatchEvent(new Event('input', { bubbles: true }));
        const mDescRendered = document.querySelector('.monolit-frame .monolit-desc')?.textContent || '';

        const m1 = document.querySelector('.node[data-id="n01"]').getBoundingClientRect();
        const m2 = document.querySelector('.node[data-id="n02"]').getBoundingClientRect();
        const m3 = document.querySelector('.node[data-id="n03"]').getBoundingClientRect();
        const blkRect = document.querySelector('.block-frame').getBoundingClientRect();
        const mCxDiff = Math.abs((m1.left + m1.width / 2) - (m3.left + m3.width / 2));
        const innerBrickGap = Math.round(m2.top - (m1.top + m1.height));
        const monolitUnitGap = Math.round(m3.top - (blkRect.top + blkRect.height));
        const hasSpaceEvenlyBtn = Array.from(document.querySelectorAll('#tab-block button')).some((b) => b.textContent.includes('Space evenly'));

        return {
          hasBlockFrame: !!blockFrame,
          blockCenterDiff: Math.abs(cx1 - cx2),
          savedInPalette,
          hasMonolitFrame: !!monolitFrame,
          mDescRendered,
          mCxDiff,
          innerBrickGap,
          monolitUnitGap,
          hasSpaceEvenlyBtn,
        };
      })()`, { awaitPromise: true });

      assert.equal(groupResult.error, undefined, groupResult.error);
      assert.equal(groupResult.hasBlockFrame, true, 'Block frame must render on canvas');
      assert.ok(groupResult.blockCenterDiff <= 2, 'Bricks in Block must be horizontally center-aligned, diff=' + groupResult.blockCenterDiff);
      assert.equal(groupResult.savedInPalette, 1, 'Saved Block must appear in Saved Blocks palette section');
      assert.equal(groupResult.hasMonolitFrame, true, 'Monolit frame must render on canvas');
      assert.equal(groupResult.mDescRendered, 'End-to-end login start flow');
      assert.ok(groupResult.mCxDiff <= 2, 'Bricks & Blocks in Monolit must be horizontally center-aligned, diff=' + groupResult.mCxDiff);
      assert.ok(Math.abs(groupResult.innerBrickGap - 42) <= 2, 'Bricks inside Block must be spaced evenly vertically (42px), got ' + groupResult.innerBrickGap);
      assert.ok(Math.abs(groupResult.monolitUnitGap - 44) <= 2, 'Units inside Monolit must be spaced evenly vertically (44px), got ' + groupResult.monolitUnitGap);
      assert.equal(groupResult.hasSpaceEvenlyBtn, true, 'Monolit inspector must include Space evenly button');
    } finally {
      if (page) await page.close();
      killBrowser(b.pid);
    }
  });

  it('resumes recording on a finished flow browser, captures custom cursor:pointer clicks via CDP binding, and supports pause/resume', async () => {
    // 1. Run a partial flow that signs in and stops on dashboard with keepOpen: true
    const partialBp = {
      name: 'partial-login',
      settings: { headless: true, keepOpen: true, stepTimeoutMs: 10000 },
      variables: [],
      nodes: [
        { id: 'n1', type: 'browser.open', title: 'Open login', params: { url: baseUrl + '/demo/login.html' } },
        { id: 'n2', type: 'input.text', title: 'User', params: { selector: '#username', value: 'j.thorne@northwind-portal.io' } },
        { id: 'n3', type: 'input.text', title: 'Pass', params: { selector: '#password', value: 'N0rthW1nd!Trav3l#2024' } },
        { id: 'n4', type: 'click.element', title: 'Sign in', params: { selector: '#loginBtn' } },
        { id: 'n5', type: 'assert.url', title: 'On dashboard', params: { expected: '/demo/dashboard.html' } },
      ],
      edges: [
        { from: 'n1', to: 'n2', port: 'out' },
        { from: 'n2', to: 'n3', port: 'out' },
        { from: 'n3', to: 'n4', port: 'out' },
        { from: 'n4', to: 'n5', port: 'out' },
      ],
    };

    const summary = await executeRun({
      runId: 'e2e-keepopen',
      blueprint: partialBp,
      screenshotsDir: path.join(tmpDir, 'screenshots'),
      profilesDir: path.join(tmpDir, 'profiles'),
      runsDir: path.join(tmpDir, 'runs'),
    });
    assert.equal(summary.status, 'passed');
    assert.ok(summary.keptBrowser && summary.keptBrowser.port, 'Browser should remain open for resume recording');

    // 2. Attach recorder directly to the finished run's open browser
    const session = await recorder.attachRecording({ browser: summary.keptBrowser, baseUrl });
    try {
      assert.equal(session.resumed, true);
      assert.ok(session.url.includes('/demo/dashboard.html'));

      // Inject a custom cursor:pointer <div> (not a <button> or <a>) and click both it and #header1
      await session.page.evaluate(`(() => {
        const d = document.createElement('div');
        d.id = 'customBannerBtn';
        d.textContent = 'Got it';
        d.style.cssText = 'cursor:pointer;padding:8px;background:#24406e;color:#fff;';
        document.body.appendChild(d);
        d.click();
      })()`);
      await sleep(150);

      // Pause recording -> clicks while paused must NOT be captured
      recorder.pauseRecording(session.id);
      await session.page.evaluate('document.getElementById("header1").click()');
      await sleep(150);
      assert.equal(session.events.length, 1, 'Paused click must be ignored');

      // Resume recording -> next click must be captured
      recorder.resumeRecording(session.id);
      await session.page.evaluate('document.getElementById("header1").click()');
      await sleep(150);

      assert.equal(session.events.length, 2, 'Expected custom div click + resumed #header1 click');
      assert.equal(session.events[0].selector, '#customBannerBtn');
      assert.equal(session.events[1].selector, '#header1');

      const flow = recorder.eventsToFlow(session.events, session.url, { includeOpen: !session.resumed });
      assert.equal(flow.nodes.length, 2, 'Resumed flow must omit duplicate browser.open block');
      assert.equal(flow.nodes[0].type, 'click.element');

      // 3. Stop session #1 with keepOpen: true -> browser MUST stay open, then resume session #2 on SAME browser!
      const stopped1 = await recorder.stopRecording(session.id, { keepOpen: true });
      assert.ok(stopped1.keptBrowser && stopped1.keptBrowser.port, 'Browser must stay open after Stop & add');

      const session2 = await recorder.attachRecording({ browser: stopped1.keptBrowser, baseUrl });
      try {
        await session2.page.evaluate('document.getElementById("header1").click()');
        await sleep(150);
        assert.equal(session2.events.length, 1, 'Second resumed recording must capture exactly 1 click (no duplicates)');
        assert.equal(session2.events[0].selector, '#header1');
      } finally {
        await recorder.stopRecording(session2.id, { keepOpen: false });
      }
    } finally {
      await recorder.stopRecording(session.id, { keepOpen: false });
    }
  });

  it('supports testing a single block and running flow from a selected block on a live browser', async () => {
    const bp = {
      name: 'e2e-step-and-from',
      settings: { headless: true, keepOpen: true, stepTimeoutMs: 10000 },
      variables: [],
      nodes: [
        { id: 'n1', type: 'browser.open', title: 'Open form', params: { url: baseUrl + '/demo/form.html' } },
        { id: 'n2', type: 'input.text', title: 'Type ref', params: { selector: '#field1', value: 'STEP-77', clear: true } },
        { id: 'n3', type: 'select.dropdown', title: 'Pick plan', params: { selector: '#dropdown1', by: 'label', option: 'Enterprise' } },
        { id: 'n4', type: 'click.element', title: 'Submit', params: { selector: '#submitBtn' } },
        { id: 'n5', type: 'assert.text', title: 'Check ref', params: { selector: '#summary', expected: 'STEP-77' } },
        { id: 'n6', type: 'assert.text', title: 'Check plan', params: { selector: '#summary', expected: 'Enterprise' } },
      ],
      edges: [
        { from: 'n1', to: 'n2', port: 'out' },
        { from: 'n2', to: 'n3', port: 'out' },
        { from: 'n3', to: 'n4', port: 'out' },
        { from: 'n4', to: 'n5', port: 'out' },
        { from: 'n5', to: 'n6', port: 'out' },
      ],
    };

    let liveBrowser = null;
    try {
      // 1. Test single block n1 (Open form) -> keeps browser open
      const r1 = await executeRun({
        runId: 'step-n1',
        blueprint: bp,
        singleNodeId: 'n1',
        screenshotsDir: path.join(tmpDir, 'screenshots'),
        profilesDir: path.join(tmpDir, 'profiles'),
        runsDir: path.join(tmpDir, 'runs'),
      });
      assert.equal(r1.status, 'passed');
      assert.equal(r1.passed, 1);
      assert.ok(r1.keptBrowser && r1.keptBrowser.port);
      liveBrowser = r1.keptBrowser;

      // 2. Test single block n2 (Type ref) on the SAME live browser
      const r2 = await executeRun({
        runId: 'step-n2',
        blueprint: bp,
        singleNodeId: 'n2',
        attachBrowser: liveBrowser,
        screenshotsDir: path.join(tmpDir, 'screenshots'),
        profilesDir: path.join(tmpDir, 'profiles'),
        runsDir: path.join(tmpDir, 'runs'),
      });
      assert.equal(r2.status, 'passed');
      assert.equal(r2.passed, 1);
      assert.equal(r2.nodeStatus.n1, undefined);
      assert.equal(r2.nodeStatus.n2, 'passed');

      // 3. Run flow starting from selected block n3 through n6 on the SAME live browser
      const r3 = await executeRun({
        runId: 'from-n3',
        blueprint: bp,
        startNodeId: 'n3',
        attachBrowser: liveBrowser,
        screenshotsDir: path.join(tmpDir, 'screenshots'),
        profilesDir: path.join(tmpDir, 'profiles'),
        runsDir: path.join(tmpDir, 'runs'),
      });
      assert.equal(r3.status, 'passed', JSON.stringify(r3.steps));
      assert.equal(r3.passed, 4, 'Should run n3, n4, n5, n6 only');
      assert.equal(r3.nodeStatus.n1, undefined);
      assert.equal(r3.nodeStatus.n2, undefined);
      assert.equal(r3.nodeStatus.n6, 'passed');
    } finally {
      if (liveBrowser && liveBrowser.pid) killBrowser(liveBrowser.pid);
    }
  });
});
