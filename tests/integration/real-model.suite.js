'use strict';
/**
 * End-to-end smoke test against the REAL Ollama on localhost:11434.
 * The fake server proves the wiring; this proves the models actually drive it.
 */
const Module = require('module');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execSync } = require('child_process');

const PROJECT = path.resolve(__dirname, '..', '..');  // repo root
const FAKE_VSCODE = path.join(__dirname, 'fake-vscode.js');
const originalResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request === 'vscode') return FAKE_VSCODE;
  return originalResolve.call(this, request, ...rest);
};
const vscode = require(FAKE_VSCODE);
const { hooks } = vscode;

delete process.env.OLLAMA_HOST; // use the real server

const results = [];
async function test(name, fn) {
  const started = Date.now();
  try {
    await fn();
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    results.push({ name, ok: true });
    console.log(`  PASS  ${name}  (${secs}s)`);
  } catch (err) {
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    results.push({ name, ok: false, error: err.message });
    console.log(`  FAIL  ${name}  (${secs}s)\n        ${err.message}`);
  }
}

function makeWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'daisy-real-'));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'src', 'greet.js'),
    ['function greet(name) {', '  return "Hello " + nam;', '}', '', 'module.exports = { greet };', ''].join('\n'),
  );
  fs.writeFileSync(path.join(root, 'package.json'),
    JSON.stringify({ name: 'greeter', version: '1.0.0' }, null, 2));
  execSync('git init -q && git -c user.email=t@t -c user.name=t add -A && git -c user.email=t@t -c user.name=t commit -qm base',
    { cwd: root, stdio: 'ignore', shell: '/bin/zsh' });
  return root;
}

function attach(providerHost) {
  const posted = [];
  let receive = () => {};
  providerHost.resolveWebviewView({
    webview: {
      options: {}, html: '', cspSource: '', asWebviewUri: (u) => u,
      onDidReceiveMessage(fn) { receive = fn; return { dispose() {} }; },
      postMessage(m) { posted.push(m); return Promise.resolve(true); },
    },
    onDidDispose() { return { dispose() {} }; },
  });
  return { posted, send: (m) => receive(m) };
}

const waitFor = async (fn, ms) => {
  const start = Date.now();
  for (;;) {
    if (fn()) return;
    if (Date.now() - start > ms) throw new Error(`timed out after ${ms / 1000}s`);
    await new Promise((r) => setTimeout(r, 100));
  }
};
const lastPost = (p, t) => [...p].reverse().find((m) => m.type === t);
const textOf = (p, t) => p.filter((m) => m.type === t).map((m) => m.text).join('');

async function main() {
  const root = makeWorkspace();
  vscode.reset(root, {
    'daisy.ollamaHost': 'http://localhost:11434',
    'daisy.defaultCodingModel': '', 'daisy.defaultReasoningModel': '',
    'daisy.maxToolActions': 6, 'daisy.requireCommandApproval': true, 'daisy.requireEditApproval': true,
  });

  const extension = require(path.join(PROJECT, 'dist/extension/extension.js'));
  extension.activate({ subscriptions: [], extensionUri: vscode.Uri.file(PROJECT) });
  const wv = attach(hooks.webviewProvider.provider);
  await wv.send({ type: 'ready' });
  await waitFor(() => lastPost(wv.posted, 'status'), 15000);
  const status = lastPost(wv.posted, 'status');
  console.log(`real Ollama: connected=${status.connected} models=${status.models.join(', ')}`);
  console.log(`auto-selected model: ${status.model}\n`);
  if (!status.connected) {
    throw new Error('real Ollama is not reachable at http://localhost:11434; start Ollama before running test:real');
  }
  if (!status.models.length || !status.model) {
    throw new Error('real Ollama has no compatible local model; pull a tool-capable coding model before running test:real');
  }

  await test('plan mode answers a real question with prose', async () => {
    wv.posted.length = 0;
    await wv.send({ type: 'ask', text: 'What does the greet function in src/greet.js do? Answer in one sentence.' });
    await waitFor(() => lastPost(wv.posted, 'end'), 240000);
    const answer = textOf(wv.posted, 'token').trim();
    if (!answer) throw new Error('the model produced no text at all');
    if (/```daisy-tool/.test(answer)) throw new Error('a raw tool fence leaked into the visible answer');
    console.log(`        model said: ${answer.replace(/\s+/g, ' ').slice(0, 140)}…`);
  });

  await test('plan mode never proposes an edit', async () => {
    if (hooks.diffCalls.length) throw new Error('plan mode opened a diff');
    if (hooks.terminalWrites.length) throw new Error('plan mode ran a command');
  });

  await test('build mode drives a real tool call', async () => {
    hooks.answers.message.push('Apply'); // approve whatever it proposes
    wv.posted.length = 0;
    hooks.diffCalls.length = 0;
    await wv.send({ type: 'mode', mode: 'build' });
    await wv.send({
      type: 'ask',
      text: 'src/greet.js has a typo: it uses `nam` instead of `name`. Fix it with apply_patch.',
    });
    await waitFor(() => lastPost(wv.posted, 'end'), 300000);
    const tools = wv.posted
      .filter((m) => m.type === 'step' && m.step?.kind === 'tool')
      .map((m) => m.step.title)
      .filter((title, index, all) => all.indexOf(title) === index);
    console.log(`        tools used: ${tools.join(' | ') || '(none)'}`);
    if (!tools.length) throw new Error('the real model produced no tool call at all');
  });

  await test('the proposed edit reached the diff view and the file', async () => {
    const after = fs.readFileSync(path.join(root, 'src/greet.js'), 'utf8');
    console.log(`        file now: ${JSON.stringify(after.split('\n')[1])}`);
    if (!hooks.diffCalls.length) throw new Error('no diff was ever opened for review');
    const call = hooks.diffCalls[hooks.diffCalls.length - 1];
    const preview = hooks.contentProviders.get('daisy-preview').provideTextDocumentContent(call.right);
    if (!preview) throw new Error('the diff preview pane would be empty');
    if (!/name/.test(after)) throw new Error('the fix was approved but never written');
  });

  console.log(`\n${'='.repeat(64)}`);
  const failed = results.filter((r) => !r.ok);
  console.log(`${results.length - failed.length}/${results.length} passed`);
  console.log(`workspace: ${root}`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { console.error('SMOKE CRASHED:', e); process.exit(2); });
