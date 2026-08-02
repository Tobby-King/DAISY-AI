'use strict';
/**
 * Runs the webview's own inline <script> — the code that renders the chat panel
 * — against a tiny DOM shim, so the browser half of the extension is exercised
 * too. The script is pulled out of the real generated HTML, not copy-pasted.
 */
const Module = require('module');
const path = require('path');
const fs = require('fs');
const os = require('os');
const assert = require('assert');
const vm = require('vm');

const PROJECT = path.resolve(__dirname, '..', '..');  // repo root
const FAKE_VSCODE = path.join(__dirname, 'fake-vscode.js');
const originalResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request === 'vscode') return FAKE_VSCODE;
  return originalResolve.call(this, request, ...rest);
};
const vscode = require(FAKE_VSCODE);
const { hooks } = vscode;

const results = [];
function test(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
    console.log(`  PASS  ${name}`);
  } catch (err) {
    results.push({ name, ok: false, error: err.message });
    console.log(`  FAIL  ${name}\n        ${err.message}`);
  }
}

/* ------------------------------------------------------------- DOM shim */

function makeElement(id, tag) {
  const el = {
    id, tagName: tag, className: '', textContent: '', innerHTML: '', value: '',
    disabled: false, title: '', scrollTop: 0, scrollHeight: 0,
    children: [], listeners: {},
    appendChild(child) { this.children.push(child); this.scrollHeight += 10; return child; },
    removeChild(child) { this.children = this.children.filter((c) => c !== child); },
    remove() {},
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    dispatch(type, event = {}) { for (const fn of this.listeners[type] || []) fn(event); },
    querySelector(sel) {
      const cls = sel.replace('.', '');
      return this.children.find((c) => String(c.className).split(' ').includes(cls)) || null;
    },
  };
  return el;
}

function makeDom() {
  const byId = {};
  for (const id of ['log', 'input', 'send', 'stop', 'mode', 'model', 'refresh', 'dot', 'conn', 'workspace']) {
    byId[id] = makeElement(id, id === 'input' ? 'TEXTAREA' : 'DIV');
  }
  const created = [];
  const document = {
    getElementById: (id) => byId[id],
    createElement(tag) {
      const el = makeElement(null, tag.toUpperCase());
      created.push(el);
      return el;
    },
  };
  return { document, byId, created };
}

function loadWebviewScript() {
  // Build the real HTML through the real provider, then extract its script.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'daisy-wv-'));
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"wv","version":"1.0.0"}');
  vscode.reset(root, {
    'daisy.ollamaHost': 'http://localhost:11434', 'daisy.defaultCodingModel': '',
    'daisy.defaultReasoningModel': '', 'daisy.maxToolActions': 8,
    'daisy.requireCommandApproval': true, 'daisy.requireEditApproval': true,
  });
  const { DaisyChatViewProvider } = require(path.join(PROJECT, 'dist/extension/chatViewProvider.js'));
  const provider = new DaisyChatViewProvider(vscode.Uri.file(PROJECT), { appendLine() {} });

  let html = '';
  provider.resolveWebviewView({
    webview: {
      options: {}, cspSource: 'vscode-resource:', asWebviewUri: (u) => u,
      set html(v) { html = v; }, get html() { return html; },
      onDidReceiveMessage() { return { dispose() {} }; },
      postMessage() { return Promise.resolve(true); },
    },
    onDidDispose() { return { dispose() {} }; },
  });
  fs.rmSync(root, { recursive: true, force: true });

  const m = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html);
  if (!m) throw new Error('could not find the inline script in the generated HTML');
  return { source: m[1], html };
}

/* ------------------------------------------------------------------ run */

const { source, html } = loadWebviewScript();
const dom = makeDom();
const outbound = [];
let messageHandler = null;

const sandbox = {
  document: dom.document,
  acquireVsCodeApi: () => ({ postMessage: (m) => outbound.push(m) }),
  window: {
    addEventListener(type, fn) { if (type === 'message') messageHandler = fn; },
  },
  console,
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(source, sandbox, { timeout: 5000 });

const deliver = (payload) => messageHandler({ data: payload });
const lastOut = () => outbound[outbound.length - 1];
/** Objects made inside the vm sandbox have a foreign prototype, so compare by value. */
const sameMessage = (actual, expected) => {
  const norm = (o) => JSON.stringify(Object.keys(Object(o)).sort().map((k) => [k, o[k]]));
  assert.strictEqual(norm(actual), norm(expected),
    `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
};
const logChildren = () => dom.byId.log.children;
const lastLog = () => logChildren()[logChildren().length - 1];

console.log('Webview script (runs inside the panel)\n');

test('the script boots and announces itself as ready', () => {
  sameMessage(lastOut(), { type: 'ready' });
});

test('a status message paints the header', () => {
  deliver({
    type: 'status', workspace: 'my-project', connected: true,
    models: ['qwen2.5-coder:7b', 'deepseek-r1:7b'], model: 'qwen2.5-coder:7b', mode: 'plan',
  });
  assert.strictEqual(dom.byId.workspace.textContent, 'my-project');
  assert.strictEqual(dom.byId.dot.className, 'dot on', 'connection dot should be green');
  assert.strictEqual(dom.byId.conn.textContent, 'Ollama connected');
  assert.strictEqual(dom.byId.mode.value, 'plan');
  const options = dom.byId.model.children;
  assert.strictEqual(options.length, 3, 'expected auto + 2 models');
  assert.strictEqual(options[0].textContent, 'auto · qwen2.5-coder:7b');
  assert.strictEqual(options[1].textContent, 'qwen2.5-coder:7b');
});

test('an offline status shows the error and a red dot', () => {
  deliver({ type: 'status', workspace: 'my-project', connected: false, error: 'Cannot reach Ollama at http://localhost:11434', models: [], mode: 'plan' });
  assert.strictEqual(dom.byId.dot.className, 'dot off');
  assert.ok(/Cannot reach Ollama/.test(dom.byId.conn.textContent));
});

test('Enter sends the prompt and clears the box; Shift+Enter does not', () => {
  outbound.length = 0;
  dom.byId.input.value = 'hello daisy';
  let prevented = false;
  dom.byId.input.dispatch('keydown', { key: 'Enter', shiftKey: false, preventDefault: () => (prevented = true) });
  assert.ok(prevented, 'Enter should suppress the newline');
  sameMessage(lastOut(), { type: 'ask', text: 'hello daisy' });
  assert.strictEqual(dom.byId.input.value, '', 'input not cleared');

  outbound.length = 0;
  dom.byId.input.value = 'line one';
  dom.byId.input.dispatch('keydown', { key: 'Enter', shiftKey: true, preventDefault: () => {} });
  assert.strictEqual(outbound.length, 0, 'Shift+Enter must not send');
});

test('an empty or whitespace-only prompt is not sent', () => {
  outbound.length = 0;
  dom.byId.input.value = '   ';
  dom.byId.send.dispatch('click');
  assert.strictEqual(outbound.length, 0, 'blank prompt was sent');
});

test('streamed tokens accumulate into one assistant bubble', () => {
  deliver({ type: 'user', text: 'explain this' });
  deliver({ type: 'start' });
  deliver({ type: 'token', text: 'The ' });
  deliver({ type: 'token', text: 'average ' });
  deliver({ type: 'token', text: 'function.' });
  const bubble = lastLog();
  assert.strictEqual(bubble.className, 'msg assistant');
  assert.strictEqual(bubble.textContent, 'The average function.', 'tokens did not concatenate');
});

test('a tool line breaks the bubble so later tokens start fresh', () => {
  deliver({ type: 'tool', text: 'read_file · src/math.js' });
  assert.strictEqual(lastLog().className, 'msg tool');
  assert.strictEqual(lastLog().textContent, '· read_file · src/math.js');
  deliver({ type: 'token', text: 'Now I see it.' });
  assert.strictEqual(lastLog().className, 'msg assistant');
  assert.strictEqual(lastLog().textContent, 'Now I see it.', 'tokens leaked into the previous bubble');
});

test('notices render as warnings', () => {
  deliver({ type: 'notice', text: 'Cancelled.' });
  assert.strictEqual(lastLog().className, 'msg notice');
  assert.strictEqual(lastLog().textContent, '! Cancelled.');
});

test('an end summary nudges the user toward the Git diff', () => {
  deliver({ type: 'end', summary: 'Changed 1 file(s): src/math.js' });
  assert.strictEqual(lastLog().className, 'msg summary');
  assert.ok(/review the Git diff before committing/i.test(lastLog().textContent));
});

test('an end with no changes adds nothing', () => {
  const before = logChildren().length;
  deliver({ type: 'end', summary: '' });
  assert.strictEqual(logChildren().length, before, 'empty summary still added a row');
});

test('busy toggles Send and Stop in opposite directions', () => {
  deliver({ type: 'busy', value: true });
  assert.strictEqual(dom.byId.send.disabled, true, 'Send should be disabled while busy');
  assert.strictEqual(dom.byId.stop.disabled, false, 'Stop should be enabled while busy');
  deliver({ type: 'busy', value: false });
  assert.strictEqual(dom.byId.send.disabled, false);
  assert.strictEqual(dom.byId.stop.disabled, true);
});

test('the Stop button posts a stop message', () => {
  outbound.length = 0;
  dom.byId.stop.dispatch('click');
  sameMessage(lastOut(), { type: 'stop' });
});

test('the refresh button posts a refresh message', () => {
  outbound.length = 0;
  dom.byId.refresh.dispatch('click');
  sameMessage(lastOut(), { type: 'refresh' });
});

test('changing mode and model posts them to the extension', () => {
  outbound.length = 0;
  dom.byId.mode.value = 'build';
  dom.byId.mode.dispatch('change');
  sameMessage(lastOut(), { type: 'mode', mode: 'build' });
  dom.byId.model.value = 'deepseek-r1:7b';
  dom.byId.model.dispatch('change');
  sameMessage(lastOut(), { type: 'model', model: 'deepseek-r1:7b' });
});

test('message text is set as textContent, never innerHTML (no HTML injection)', () => {
  deliver({ type: 'user', text: '<img src=x onerror="alert(1)">' });
  const bubble = lastLog();
  assert.strictEqual(bubble.textContent, '<img src=x onerror="alert(1)">');
  assert.strictEqual(bubble.innerHTML, '', 'markup was written as HTML — XSS risk');
});

test('the CSP forbids remote script and the panel loads no external assets', () => {
  const csp = /content="([^"]+)"/.exec(html)[1];
  assert.ok(/default-src 'none'/.test(csp), 'default-src is not locked down');
  assert.ok(!/script-src[^;]*\*/.test(csp), 'script-src allows a wildcard');
  assert.ok(!/<script[^>]+src=/.test(html), 'the panel pulls in an external script');
  assert.ok(!/https?:\/\//.test(html.replace(/https?:\/\/localhost[^"' ]*/g, '')), 'the panel references a remote URL');
});

const failed = results.filter((r) => !r.ok);
console.log(`\n${'='.repeat(64)}`);
console.log(`${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
