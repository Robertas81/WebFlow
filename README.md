<img width="1414" height="965" alt="image" src="https://github.com/user-attachments/assets/a5cd423d-a7f8-49d9-ad6b-6ddd96de4ed1" />



# 🧩 WebFlow — modular web test builder

A zero-dependency, "constructor"-style app for building and running HTTP web tests
visually. You add **blocks** (open browser, click, type, select…), connect them with
**connections**, define **variables**, and the **steps** are derived from the graph.

Runs a real Chrome/Edge browser via the DevTools Protocol — no browser automation
libraries, no npm packages needed. Node.js 18+ is enough.

## Quick start

**Prerequisite:** Node.js 18 or newer (check with `node -v`). No `npm install` —
the project has zero dependencies.

### Option A — clone with git

```powershell
git clone https://github.com/Robertas81/WebFlow.git
cd WebFlow
node server.js
```

### Option B — download the ZIP (no git needed)

1. On the GitHub page press the green **Code** button → **Download ZIP**.
2. Unzip it to any folder, e.g. `C:\WebFlow`.
3. Open a terminal **in that folder** and start the server:

```powershell
cd C:\WebFlow        ← the folder you unzipped to
node server.js
```

### Start the server

Whichever option you picked, the last command is always:

```powershell
node server.js
```

You should see:

```
WebFlow tester running at http://127.0.0.1:8787
Browser: Google Chrome (C:\Program Files\Google\Chrome\Application\chrome.exe)
Demo site:     http://127.0.0.1:8787/demo/login.html
```

**Leave that terminal window open** — it is the server. Now open
**http://127.0.0.1:8787** in your browser and the editor appears.

> If port 8787 is busy: `$env:PORT=8790; node server.js` (then open
> `http://127.0.0.1:8790` instead).

### Try the bundled demo flow

The demo site (login → dashboard → order form → results) is served from the same
server. In the editor press **Demo flow**, then **▶ Run**:

1. Chrome opens `http://127.0.0.1:8787/demo/login.html`
2. Signs in as `j.thorne@northwind-portal.io` / `N0rthW1nd!Trav3l#2024`
   (variables — the password is masked in the log)
3. Clicks **Menu ▾** (`#header1`) and picks **Order form** (`#line1`)
4. Types `TEST-42` into the free field (`#field1`), selects *Premium* in
   `#dropdown1`, *item1* in `#field2`, *High* in `#dropdown2`, submits
5. Asserts the value appears on the results page and captures a screenshot
   into `screenshots/`

To test against your own sites, replace the selectors/URLs in the blocks — every
field accepts CSS selectors and `${variable}` references.

## ⏺ Record a flow

Don't want to write selectors by hand? Press **⏺ Record** in the toolbar:

1. A Chrome window opens at the **Start URL** you type (tick *Headless* to run it
   invisibly). A small recorder script is injected into the page.
2. **Just use the site normally.** Every click, typed value, dropdown choice and
   form submit is captured live and listed in the editor — and recording survives
   page navigations (including logins), because each new page re-installs the
   recorder and pending keystrokes are flushed before you leave a page.
3. Press **⏹ Stop & add to canvas**. The captured interactions are turned into a
   run of blocks — *Click element*, *Enter text*, *Select dropdown*, *Wait for
   page load* — appended below your existing blocks and fully editable.

Generated selectors prefer stable `#id`s and fall back to `name`/attribute paths,
so they survive minor markup changes. Recorded typing is debounced (one block per
field) and consecutive duplicates are merged. Use *Discard* to throw a recording
away, or *Stop & add to canvas* to import it.

> Recording reports events over HTTP to the same server, so it works no matter how
> many pages you navigate through. The recorded flow is ordinary JSON you can keep
> editing — nothing is locked in.

## How the constructor works

| Concept | What it is |
|---|---|
| **Block** | One action with a parameter form (e.g. *Click element*). Blocks are listed on the left palette, added with a click, dragged around the canvas. |
| **Connection** | Drag from a block's **bottom handle** onto another block. Execution follows connections; the start block is the one with no incoming connection. |
| **Variable** | Named value defined in the **Variables** tab, referenced anywhere as `${name}`. Tick 🔒 to mask the value in the log. **Read value** blocks can overwrite variables while the flow runs. |
| **Step** | The derived execution order — see the **Steps** tab; click a step to jump to its block. |

Editor shortcuts: `Delete` removes the selected block/connection, `Ctrl+S` saves,
`Ctrl+Enter` runs. Work-in-progress is autosaved to your browser's local storage.

## Block catalogue

| Category | Blocks |
|---|---|
| Browser | Open browser & go to URL · Navigate to URL · Open new tab |
| Input | Enter text in field · Clear field |
| Interaction | Click element (auto mouse or DOM) · Select from dropdown (value/label/index, can save to variable) |
| Wait | Wait for element · Wait for page load · Fixed delay |
| Check | Assert text present · Assert URL contains · Assert title contains |
| Data | Read value/attribute into variable |
| Capture | Take screenshot (saved to `screenshots/`) |
| Advanced | Run JavaScript expression (result can go to a variable) |

Adding a new block = adding one entry to `lib/blocks.js` (label + parameters +
`run()` implementation); it appears in the palette automatically.

## Blueprint format

Blueprints are plain JSON — editable, versionable, portable:

```json
{
  "name": "my-flow",
  "settings": {
    "browserPath": "",          // empty = auto-detect Chrome, then Edge
    "headless": false,          // run without a visible window
    "keepOpen": false,          // keep the browser open after the run
    "stepTimeoutMs": 20000,
    "continueOnError": false
  },
  "variables": [
    { "name": "link1", "value": "https://example.com/login", "secret": false },
    { "name": "password", "value": "s3cret", "secret": true }
  ],
  "nodes": [
    { "id": "n01", "type": "browser.open", "title": "Open login",
      "x": 80, "y": 60, "params": { "url": "${link1}" } }
  ],
  "edges": [ { "id": "e01", "from": "n01", "to": "n02" } ]
}
```

Save/load through the UI (💾 Save / Load, upload/download buttons in the Load
dialog). Files live in `blueprints/`.

## API

| Method & path | Purpose |
|---|---|
| `GET /api/health` | Liveness check |
| `GET /api/blocks` | Block catalogue (drives the palette) |
| `GET/POST/DELETE /api/blueprints[/:name]` | List / save / delete blueprints |
| `POST /api/runs` | Start a run (`{blueprint}`) → `{runId}` |
| `GET /api/runs/:id` | Events, per-node status, summary |
| `POST /api/runs/:id/stop` | Request a stop |
| `POST /api/record` | Start a recording session (`{url, headless}`) → `{recorderId, url}` |
| `GET /api/record/:id` | Recording status + captured events so far |
| `POST /api/record/:id/event` | (internal) recorder page reports one interaction |
| `POST /api/record/:id/stop` | Finish recording → `{flow}` (a ready-to-edit blueprint) |

## Troubleshooting

- **"Cannot find Chrome or Edge"** — set the executable path in Settings
  (⚙), e.g. `C:\Program Files\Google\Chrome\Application\chrome.exe`.
- **A step times out** — every block that waits for something (navigate,
  click, enter text, select, read, assert, *Wait for element*) has its own
  **Timeout (ms)** parameter: `0` = follow the global *Step timeout (ms)* from
  Settings, a positive value = wait that long for this block only (it overrides
  the global limit for the step). Raise the global value, set a per-block
  timeout, or add a *Wait for element* block before the failing step.
- **"I set Timeout 5000 / 10000 but the run is still fast"** — expected:
  the timeout is a **maximum wait before failing**, not a pause. When the
  element or page is already ready (always true on the local demo), the step
  finishes immediately, so a healthy run takes the same time whatever value
  you set — the value only changes how long a block waits *before it fails*.
  To deliberately pause, set a block's **Fixed delay (ms)** parameter or add a
  *Fixed delay* block.
- **Slow the whole flow down** — every block also has a **Fixed delay (ms)**
  parameter (default `0` = no pause): after that block finishes, the flow
  pauses for that long. Handy for demos and for following a run step by
  step. For a standalone pause between steps, keep using the *Fixed delay*
  block.
- **Click does nothing** — switch the block's *Click mode* to `dom`.
- **Port 8787 in use** — `$env:PORT=8790; node server.js`.
- Runs are executed in an isolated browser profile under `.chrome-profiles/`,
  deleted after each run unless *Keep browser open* is enabled.

## Project layout

```
server.js            HTTP server + REST API
lib/cdp.js           minimal Chrome DevTools Protocol client
lib/browser.js       browser launch/attach, page actions (click/type/select/…)
lib/blocks.js        block catalogue (the "constructor parts")
lib/runner.js        graph walker + ${variable} resolution + timeouts
lib/recorder.js      session recorder: injects a capture script, builds flows
public/              editor UI (vanilla JS, no frameworks)
public/demo/         bundled demo site used by the sample blueprint
blueprints/          saved blueprints
screenshots/         captures from screenshot blocks
```
