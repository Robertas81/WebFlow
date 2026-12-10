'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createServer } = require('../server');

function request(port, method, urlPath, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const reqHeaders = Object.assign({}, headers);
    if (payload !== null && !reqHeaders['Content-Type']) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method, headers: reqHeaders }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch { /* non-json */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

describe('HTTP Server API & security integration', () => {
  let server;
  let port;
  let tmpDir;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webflow-api-'));
    server = createServer({
      rootDir: path.resolve(__dirname, '..'),
      blueprintsDir: path.join(tmpDir, 'blueprints'),
      blockTemplatesDir: path.join(tmpDir, 'block-templates'),
      variablesDir: path.join(tmpDir, 'variables'),
      screenshotsDir: path.join(tmpDir, 'screenshots'),
      profilesDir: path.join(tmpDir, 'profiles'),
      runsDir: path.join(tmpDir, 'runs'),
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
  });

  after(async () => {
    await server.shutdown();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('serves /api/health and /api/blocks with bypass params', async () => {
    const h = await request(port, 'GET', '/api/health');
    assert.equal(h.status, 200);
    assert.equal(h.json.ok, true);

    const b = await request(port, 'GET', '/api/blocks');
    assert.equal(b.status, 200);
    assert.ok(Array.isArray(b.json) && b.json.length >= 15);
    assert.ok(b.json.every((blk) => blk.params.some((p) => p.key === 'bypass')));
  });

  it('supports blueprint CRUD, separate gitignored variables file, and pre-flight validation', async () => {
    const bp = {
      name: 'crud-test',
      variables: [
        { name: 'u', value: 'http://127.0.0.1', secret: false },
        { name: 'pw', value: 'TopSecret123!', secret: true },
      ],
      nodes: [{ id: 'n1', type: 'browser.open', title: 'Open', params: { url: '${u}' } }],
      edges: [],
    };
    const val = await request(port, 'POST', '/api/validate', { body: { blueprint: bp } });
    assert.equal(val.status, 200);
    assert.equal(val.json.valid, true);

    const save = await request(port, 'POST', '/api/blueprints/crud-test', { body: { blueprint: bp } });
    assert.equal(save.status, 200);
    assert.equal(save.json.ok, true);
    assert.equal(save.json.varsFile, 'variables/crud-test.vars.json');

    // Verify blueprint JSON on disk has NO variable values (safe for GitHub!)
    const diskBp = JSON.parse(fs.readFileSync(path.join(tmpDir, 'blueprints', 'crud-test.json'), 'utf8'));
    assert.equal(diskBp.variables.find((v) => v.name === 'u').value, '');
    assert.equal(diskBp.variables.find((v) => v.name === 'pw').value, '');

    // Verify variable values were saved in separate variables/crud-test.vars.json
    const diskVars = JSON.parse(fs.readFileSync(path.join(tmpDir, 'variables', 'crud-test.vars.json'), 'utf8'));
    assert.equal(diskVars.variables.find((v) => v.name === 'pw').value, 'TopSecret123!');

    // Verify GET /api/blueprints/:name transparently merges local values back for the editor/runner
    const got = await request(port, 'GET', '/api/blueprints/crud-test');
    assert.equal(got.status, 200);
    assert.equal(got.json.schemaVersion, 1);
    assert.equal(got.json.variables.find((v) => v.name === 'pw').value, 'TopSecret123!');

    // Verify dedicated /api/variables/:name endpoint updates local vars file
    const saveV = await request(port, 'POST', '/api/variables/crud-test', {
      body: { variables: [{ name: 'u', value: 'http://localhost', secret: false }, { name: 'pw', value: 'UpdatedPw', secret: true }] },
    });
    assert.equal(saveV.status, 200);
    const got2 = await request(port, 'GET', '/api/blueprints/crud-test');
    assert.equal(got2.json.variables.find((v) => v.name === 'pw').value, 'UpdatedPw');

    const list = await request(port, 'GET', '/api/blueprints');
    assert.ok(list.json.some((x) => x.name === 'crud-test'));

    const del = await request(port, 'DELETE', '/api/blueprints/crud-test');
    assert.equal(del.status, 200);
    assert.equal(fs.existsSync(path.join(tmpDir, 'variables', 'crud-test.vars.json')), false);
  });

  it('blocks cross-origin mutations, arbitrary browserPath executables, and static traversal', async () => {
    const csrf = await request(port, 'POST', '/api/blueprints/evil', {
      headers: { Origin: 'https://attacker.invalid' },
      body: { blueprint: { nodes: [] } },
    });
    assert.equal(csrf.status, 403);

    const badBrowser = await request(port, 'POST', '/api/runs', {
      body: {
        blueprint: {
          name: 'bad-bin',
          settings: { browserPath: process.execPath },
          nodes: [{ id: 'n1', type: 'browser.open', params: { url: 'http://127.0.0.1' } }],
          edges: [],
        },
      },
    });
    assert.equal(badBrowser.status, 400);
    assert.match(badBrowser.json.error, /Disallowed browser executable/);

    const trav = await request(port, 'GET', '/..%2fpackage.json');
    assert.equal(trav.status, 403);
  });

  it('serves modular ES frontend files', async () => {
    const idx = await request(port, 'GET', '/');
    assert.equal(idx.status, 200);
    assert.ok(idx.text.includes('type="module" src="/js/main.js"'));

    const mainJs = await request(port, 'GET', '/js/main.js');
    assert.equal(mainJs.status, 200);
    assert.match(mainJs.headers['content-type'], /javascript/);
  });

  it('registers POST /api/record/resume and validates input (never returns 404 Not found)', async () => {
    const r = await request(port, 'POST', '/api/record/resume', { body: {} });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /Resume recording requires/);
  });

  it('supports /api/bricks alias and Saved Block templates CRUD + blocks/monolits persistence', async () => {
    const bricks = await request(port, 'GET', '/api/bricks');
    assert.equal(bricks.status, 200);
    assert.ok(Array.isArray(bricks.json) && bricks.json.length >= 15);

    const saved = await request(port, 'POST', '/api/block-templates', {
      body: {
        template: {
          title: 'Login Block',
          description: 'Enters credentials and clicks sign in',
          nodes: [
            { id: 'n1', type: 'input.text', title: 'User', dx: 0, dy: 0, params: { selector: '#u', value: '${user}' } },
            { id: 'n2', type: 'click.element', title: 'Submit', dx: 0, dy: 120, params: { selector: '#go' } },
          ],
          edges: [{ id: 'e1', from: 'n1', to: 'n2', port: 'out' }],
        },
      },
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.title, 'Login Block');
    assert.equal(saved.json.description, 'Enters credentials and clicks sign in');

    const list = await request(port, 'GET', '/api/block-templates');
    assert.equal(list.status, 200);
    assert.ok(list.json.some((t) => t.id === saved.json.id));

    const del = await request(port, 'DELETE', '/api/block-templates/' + encodeURIComponent(saved.json.id));
    assert.equal(del.status, 200);
  });
});
