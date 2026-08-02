'use strict';
/**
 * Drives DAISY's *compiled* extension (dist/extension/extension.js) against a
 * fake `vscode` module and a scripted Ollama server. Nothing here is a
 * re-implementation: every assertion runs the real shipped code.
 */
const Module = require('module');
const path = require('path');
const fs = require('fs');
const os = require('os');
const assert = require('assert');

const PROJECT = path.resolve(__dirname, '..', '..');  // repo root
const FAKE_VSCODE = path.join(__dirname, 'fake-vscode.js');

// Make `require('vscode')` resolve to the fake before loading the extension.
const originalResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request === 'vscode') return FAKE_VSCODE;
  return originalResolve.call(this, request, ...rest);
};

const vscode = require(FAKE_VSCODE);
const { hooks } = vscode;
const { createFakeOllama, fence } = require(path.join(__dirname, 'fake-ollama.js'));

/* ------------------------------------------------------------ test runner */

const results = [];
let currentGroup = '';
const group = (name) => (currentGroup = name);

async function test(name, fn) {
  try {
    await fn();
    results.push({ group: currentGroup, name, ok: true });
    console.log(`  PASS  ${name}`);
  } catch (err) {
    results.push({ group: currentGroup, name, ok: false, error: err.message });
    console.log(`  FAIL  ${name}\n        ${String(err.message).split('\n').join('\n        ')}`);
  }
}

/* ------------------------------------------------------------- workspace */

function makeWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'daisy-ws-'));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'src', 'math.js'),
    [
      'function average(numbers) {',
      '  let total = 0;',
      '  for (let i = 0; i <= numbers.length; i++) {',
      '    total += numbers[i];',
      '  }',
      '  return total / numbers.length;',
      '}',
      '',
      'module.exports = { average };',
      '',
    ].join('\n'),
  );
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'ws', version: '1.0.0', scripts: { test: 'node -e "0"' } }, null, 2),
  );
  return root;
}

const CONFIG = {
  'daisy.ollamaHost': 'http://localhost:11434',
  'daisy.defaultCodingModel': '',
  'daisy.defaultReasoningModel': '',
  'daisy.maxToolActions': 8,
  'daisy.requireCommandApproval': true,
  'daisy.requireEditApproval': true,
};

function makeContext() {
  return { subscriptions: [], extensionUri: vscode.Uri.file(PROJECT), extensionPath: PROJECT };
}

/** A minimal stand-in for a VS Code editor with an optional selection. */
function makeEditor(root, relPath, startLine, endLine) {
  const full = path.join(root, relPath);
  const text = fs.readFileSync(full, 'utf8');
  const lines = text.split('\n');
  const hasSelection = startLine !== undefined;
  return {
    document: {
      uri: vscode.Uri.file(full),
      languageId: 'javascript',
      getText: (sel) => (sel && !sel.isEmpty ? lines.slice(startLine, endLine + 1).join('\n') : text),
    },
    selection: {
      isEmpty: !hasSelection,
      start: { line: startLine || 0, character: 0 },
      end: { line: endLine || 0, character: 0 },
    },
  };
}

/** A minimal text document, enough for the inline completion provider. */
function makeDocument(text, languageId = 'javascript') {
  return {
    uri: vscode.Uri.file('/tmp/daisy-doc.js'),
    languageId,
    getText: () => text,
    offsetAt: (position) => {
      const lines = text.split('\n');
      let offset = 0;
      for (let i = 0; i < position.line && i < lines.length; i++) offset += lines[i].length + 1;
      return offset + position.character;
    },
  };
}

/** A cancellation token, optionally already cancelled. */
function cancellation(cancelled = false) {
  return {
    isCancellationRequested: cancelled,
    onCancellationRequested() {
      return { dispose() {} };
    },
  };
}

/** Captures everything the extension posts to the webview. */
function makeWebviewView() {
  const posted = [];
  let receive = () => {};
  const view = {
    webview: {
      options: {},
      html: '',
      cspSource: 'vscode-resource:',
      asWebviewUri: (u) => u,
      onDidReceiveMessage(fn) {
        receive = fn;
        return { dispose() {} };
      },
      postMessage(msg) {
        posted.push(msg);
        return Promise.resolve(true);
      },
    },
    onDidDispose() {
      return { dispose() {} };
    },
    show() {},
  };
  return { view, posted, send: (msg) => receive(msg) };
}

const waitFor = async (fn, ms = 8000) => {
  const start = Date.now();
  for (;;) {
    if (fn()) return true;
    if (Date.now() - start > ms) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 20));
  }
};

const lastPost = (posted, type) => [...posted].reverse().find((m) => m.type === type);
const textOf = (posted, type) =>
  posted.filter((m) => m.type === type).map((m) => m.text).join('');

/* ------------------------------------------------------------------ main */

async function main() {
  const ollama = createFakeOllama();
  const host = await ollama.listen();
  process.env.OLLAMA_HOST = host; // resolveHost() prefers the env var
  // Sessions, undo journals and the index must never touch the real home
  // directory — or the workspace under test.
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'daisy-state-'));
  process.env.DAISY_STATE_DIR = stateDir;
  console.log(`fake Ollama listening on ${host}\n`);

  const extension = require(path.join(PROJECT, 'dist/extension/extension.js'));

  let root = makeWorkspace();
  vscode.reset(root, CONFIG);
  let context = makeContext();

  /* ============================================================ activation */
  group('Activation');

  await test('activate() runs without throwing (circular imports resolve)', () => {
    extension.activate(context);
  });

  await test('registers every contributed command', () => {
    const expected = [
      'daisy.openChat', 'daisy.explainSelection', 'daisy.fixSelection',
      'daisy.refactorSelection', 'daisy.generateTests', 'daisy.explainFile',
      'daisy.planChange', 'daisy.showGitDiff', 'daisy.selectModel', 'daisy.checkOllama',
      'daisy.undoLastChange', 'daisy.buildIndex', 'daisy.indexStatus',
      'daisy.toggleInlineCompletions', 'daisy.clearConversation',
    ];
    const missing = expected.filter((id) => !hooks.commands.has(id));
    assert.deepStrictEqual(missing, [], `missing: ${missing.join(', ')}`);
    const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT, 'package.json'), 'utf8'));
    const declared = pkg.contributes.commands.map((c) => c.command).sort();
    assert.deepStrictEqual([...hooks.commands.keys()].sort(), declared,
      'registered commands must match package.json exactly');
  });

  await test('registers the daisy-preview content provider', () => {
    assert.ok(hooks.contentProviders.has('daisy-preview'), 'no daisy-preview provider');
  });

  await test('registers the chat webview provider under daisy.chatView', () => {
    assert.strictEqual(hooks.webviewProvider.id, 'daisy.chatView');
  });

  await test('cross-module call through the circular import works at runtime', () => {
    // commands.js -> extension.js -> commands.js; all three must be live.
    assert.strictEqual(extension.workspaceRoot(), root);
    assert.strictEqual(extension.readConfig().ollamaHost, host);
    assert.ok(extension.getAgent(), 'getAgent() returned undefined');
  });

  /* =============================================================== webview */
  group('Chat webview');

  const wv = makeWebviewView();
  const provider = hooks.webviewProvider.provider;

  await test('resolveWebviewView produces HTML with a CSP nonce and inline script', () => {
    provider.resolveWebviewView(wv.view);
    const html = wv.view.webview.html;
    assert.ok(html.includes('Content-Security-Policy'), 'no CSP meta tag');
    const nonce = /nonce-([A-Za-z0-9]+)/.exec(html);
    assert.ok(nonce, 'no nonce in CSP');
    assert.ok(html.includes(`<script nonce="${nonce[1]}">`), 'script nonce does not match CSP nonce');
    assert.ok(wv.view.webview.options.enableScripts, 'scripts not enabled');
    assert.ok(html.includes('acquireVsCodeApi'), 'webview script missing');
  });

  await test('"ready" message triggers a status post with models and connection', async () => {
    await wv.send({ type: 'ready' });
    await waitFor(() => lastPost(wv.posted, 'status'));
    const status = lastPost(wv.posted, 'status');
    assert.strictEqual(status.connected, true, 'should be connected to fake Ollama');
    assert.strictEqual(status.workspace, path.basename(root));
    assert.deepStrictEqual(status.models, ['qwen2.5-coder:7b', 'deepseek-r1:7b']);
    assert.strictEqual(status.mode, 'auto');
    // suggestModels() now routes reasoning to a *tool-capable* model, so with
    // this model set both modes land on qwen — deepseek-r1 is never auto-picked.
    assert.strictEqual(status.model, 'qwen2.5-coder:7b', 'auto mode preview should route to the tool-capable model');
  });

  await test('reasoning routing skips deepseek-r1 in favour of a tool-capable model', () => {
    const { suggestModels } = require(path.join(PROJECT, 'dist/core/ollama.js'));
    const only = suggestModels([{ name: 'deepseek-r1:7b', size: 1 }, { name: 'qwen2.5-coder:7b', size: 1 }]);
    assert.strictEqual(only.reasoning, 'qwen2.5-coder:7b', 'deepseek-r1 must not be the reasoning pick');
    const withLlama = suggestModels([
      { name: 'qwen2.5-coder:7b', size: 1 }, { name: 'deepseek-r1:7b', size: 1 }, { name: 'llama3.1:8b', size: 1 },
    ]);
    assert.strictEqual(withLlama.coding, 'qwen2.5-coder:7b');
    assert.strictEqual(withLlama.reasoning, 'llama3.1:8b', 'a tool-capable llama should win reasoning');
  });

  await test('a plain question streams tokens and ends cleanly', async () => {
    wv.posted.length = 0;
    ollama.state.script = ['This project computes averages.'];
    await wv.send({ type: 'ask', text: 'What does this project do?' });
    await waitFor(() => lastPost(wv.posted, 'end'));
    assert.ok(lastPost(wv.posted, 'user'), 'no user echo');
    assert.ok(textOf(wv.posted, 'token').includes('computes averages'), 'tokens not streamed');
    const busy = wv.posted.filter((m) => m.type === 'busy').map((m) => m.value);
    assert.deepStrictEqual(busy, [true, false], 'busy must toggle on then off');
  });

  await test('a tool call surfaces a step in the transcript', async () => {
    wv.posted.length = 0;
    ollama.state.script = [
      fence({ tool: 'read_file', args: { path: 'src/math.js' } }),
      'The average function has an off-by-one error.',
    ];
    await wv.send({ type: 'ask', text: 'Check src/math.js for bugs' });
    await waitFor(() => lastPost(wv.posted, 'end'));

    const steps = wv.posted.filter((m) => m.type === 'step').map((m) => m.step);
    assert.ok(steps.length > 3, `expected a narrated run, got ${steps.length} step(s)`);
    const read = steps.filter((s) => /^Read src\/math\.js$/.test(s.title));
    assert.ok(read.length >= 2, `no read_file step, got: ${steps.map((s) => s.title)}`);
    assert.strictEqual(read[0].status, 'running', 'a step must be announced before it runs');
    assert.strictEqual(read[read.length - 1].status, 'done', 'a finished step must report its outcome');
    assert.ok(read[read.length - 1].result, 'a finished step must carry a result line');
    assert.ok(steps.some((s) => s.kind === 'summary'), 'the run must end with a summary step');
    assert.ok(hooks.outputLines.some((l) => l.startsWith('tool read_file')), 'output channel not written');
  });

  await test('a greeting does not send DAISY reading files', async () => {
    // Regression: "HELLO" against a folder of several projects used to preload
    // an unrelated notebook and spend the context window on it.
    wv.posted.length = 0;
    ollama.state.script = ['Hi! Ask me anything about this project.'];
    await wv.send({ type: 'ask', text: 'HELLO' });
    await waitFor(() => lastPost(wv.posted, 'end'));

    const notices = wv.posted.filter((m) => m.type === 'notice').map((m) => m.text);
    assert.ok(!notices.some((n) => /relevant file/i.test(n)),
      `a greeting still preloaded files: ${JSON.stringify(notices)}`);
    // The system prompt *mentions* PRELOADED FILE CONTENTS as instructions, so
    // only the user turns tell us whether anything was actually preloaded.
    const userTurns = ollama.state.requests[ollama.state.requests.length - 1].messages
      .filter((m) => m.role === 'user').map((m) => m.content).join('\n');
    assert.ok(!/PRELOADED FILE CONTENTS — DAISY already read/.test(userTurns),
      'file contents were preloaded for a greeting');
  });

  await test('a real question still gets grounded in the project', async () => {
    wv.posted.length = 0;
    ollama.state.script = ['It sums the array and divides by its length.'];
    await wv.send({ type: 'ask', text: 'what does the average function in src/math.js do?' });
    await waitFor(() => lastPost(wv.posted, 'end'));

    const userTurns = ollama.state.requests[ollama.state.requests.length - 1].messages
      .filter((m) => m.role === 'user').map((m) => m.content).join('\n');
    assert.ok(/PRELOADED FILE CONTENTS — DAISY already read/.test(userTurns), 'a real question lost its grounding');
    assert.ok(/function average/.test(userTurns), 'the relevant file was not preloaded');
  });

  await test('mode switch to build is reflected in status', async () => {
    wv.posted.length = 0;
    await wv.send({ type: 'mode', mode: 'build' });
    await waitFor(() => lastPost(wv.posted, 'status'));
    const status = lastPost(wv.posted, 'status');
    assert.strictEqual(status.mode, 'build');
    assert.strictEqual(status.model, 'qwen2.5-coder:7b', 'build mode should route to the coding model');
    await wv.send({ type: 'mode', mode: 'plan' });
  });

  await test('an explicit model override is used and survives until the mode changes', async () => {
    wv.posted.length = 0;
    await wv.send({ type: 'model', model: 'deepseek-r1:7b' });
    ollama.state.script = ['Answered by the override.'];
    await wv.send({ type: 'ask', text: 'ping' });
    await waitFor(() => lastPost(wv.posted, 'end'));
    const req = ollama.state.requests[ollama.state.requests.length - 1];
    assert.strictEqual(req.model, 'deepseek-r1:7b', 'the picked model was ignored');
    assert.strictEqual(lastPost(wv.posted, 'end').model, 'deepseek-r1:7b', 'end payload reports the wrong model');

    // Switching mode clears the override (chatViewProvider resets it).
    await wv.send({ type: 'mode', mode: 'plan' });
    ollama.state.script = ['Back to auto.'];
    wv.posted.length = 0;
    await wv.send({ type: 'ask', text: 'ping again' });
    await waitFor(() => lastPost(wv.posted, 'end'));
    const req2 = ollama.state.requests[ollama.state.requests.length - 1];
    assert.strictEqual(req2.model, 'qwen2.5-coder:7b', 'override should reset on mode change');
  });

  // The Stop button is exercised in three parts: the abort, the feedback it
  // gives, and what the cancelled turn leaves behind in the conversation.
  let stopPosted = [];

  await test('stop truly aborts the stream and unblocks the UI', async () => {
    wv.posted.length = 0;
    ollama.state.tokenDelayMs = 40;
    const scripted = 'x'.repeat(1200);
    ollama.state.script = [scripted];
    const started = Date.now();
    const run = wv.send({ type: 'ask', text: 'Write something long' });
    await waitFor(() => wv.posted.some((m) => m.type === 'token'));
    await wv.send({ type: 'stop' });
    await waitFor(() => lastPost(wv.posted, 'end'), 10000);
    await run;
    ollama.state.tokenDelayMs = 0;
    stopPosted = [...wv.posted];

    const received = textOf(wv.posted, 'token');
    assert.ok(received.length < scripted.length,
      `stream was not truncated (${received.length}/${scripted.length} chars arrived)`);
    assert.ok(Date.now() - started < 2000, 'stop did not shorten the run');
    assert.strictEqual(lastPost(wv.posted, 'busy').value, false, 'stayed busy after stop');
    assert.ok(lastPost(wv.posted, 'end'), 'run never ended');
  });

  await test('stop tells the user the run was cancelled', () => {
    const notices = stopPosted.filter((m) => m.type === 'notice').map((m) => m.text);
    assert.ok(notices.some((n) => /stopping/i.test(n)), 'no "Stopping…" feedback');
    assert.ok(notices.some((n) => /cancel/i.test(n)),
      `only "Stopping…" is shown; the run never confirms it stopped. Notices: ${JSON.stringify(notices)}`);
  });

  await test('an aborted partial reply is not kept as the answer', async () => {
    ollama.state.script = ['Follow-up answer.'];
    wv.posted.length = 0;
    await wv.send({ type: 'ask', text: 'what did you just say?' });
    await waitFor(() => lastPost(wv.posted, 'end'));
    const req = ollama.state.requests[ollama.state.requests.length - 1];
    const assistantTurns = req.messages.filter((m) => m.role === 'assistant').map((m) => m.content);
    const truncated = assistantTurns.find((c) => /^x+$/.test(c.trim()));
    assert.ok(!truncated,
      `the cancelled run's partial output was stored in history as a complete answer: ${JSON.stringify(String(truncated).slice(0, 40))}…`);
  });

  /* ========================================================= edit approval */
  group('Diff approval flow');

  await test('an update opens a real-vs-proposed diff and applies on Apply', async () => {
    const before = fs.readFileSync(path.join(root, 'src/math.js'), 'utf8');
    hooks.diffCalls.length = 0;
    hooks.answers.message.push('Apply');
    ollama.state.script = [
      fence({
        tool: 'apply_patch',
        args: {
          path: 'src/math.js',
          reason: 'fix the off-by-one',
          patch: '<<<<<<< SEARCH\n  for (let i = 0; i <= numbers.length; i++) {\n=======\n  for (let i = 0; i < numbers.length; i++) {\n>>>>>>> REPLACE',
        },
      }),
      'Fixed the loop bound.',
    ];
    wv.posted.length = 0;
    await wv.send({ type: 'mode', mode: 'build' });
    await wv.send({ type: 'ask', text: 'Fix the off-by-one in src/math.js' });
    await waitFor(() => lastPost(wv.posted, 'end'));

    assert.strictEqual(hooks.diffCalls.length, 1, 'vscode.diff was not opened');
    const call = hooks.diffCalls[0];
    assert.strictEqual(call.left.scheme, 'file', 'left pane must be the real file');
    assert.strictEqual(call.left.fsPath, path.join(root, 'src/math.js'));
    assert.strictEqual(call.right.scheme, 'daisy-preview', 'right pane must be the preview');
    assert.ok(/math\.js \(update\)/.test(call.title), `unexpected diff title: ${call.title}`);

    const provided = hooks.contentProviders.get('daisy-preview').provideTextDocumentContent(call.right);
    assert.ok(provided.includes('i < numbers.length'), 'preview does not contain the proposed text');
    assert.ok(provided.length > 0, 'preview pane would render EMPTY');

    const after = fs.readFileSync(path.join(root, 'src/math.js'), 'utf8');
    assert.notStrictEqual(after, before, 'file was not modified after Apply');
    assert.ok(after.includes('i < numbers.length'), 'patch not applied');

    const summary = lastPost(wv.posted, 'end').summary;
    assert.ok(/src\/math\.js/.test(summary), `changed-file summary missing: ${summary}`);
  });

  await test('dismissing the modal leaves the file untouched', async () => {
    const before = fs.readFileSync(path.join(root, 'src/math.js'), 'utf8');
    hooks.answers.message.push(undefined); // user pressed Escape
    ollama.state.script = [
      fence({
        tool: 'apply_patch',
        args: {
          path: 'src/math.js',
          reason: 'rename the variable',
          patch: '<<<<<<< SEARCH\n  let total = 0;\n=======\n  let sum = 0;\n>>>>>>> REPLACE',
        },
      }),
      'You declined the change.',
    ];
    wv.posted.length = 0;
    await wv.send({ type: 'ask', text: 'Rename total to sum' });
    await waitFor(() => lastPost(wv.posted, 'end'));
    const after = fs.readFileSync(path.join(root, 'src/math.js'), 'utf8');
    assert.strictEqual(after, before, 'file changed despite the user declining');
    assert.strictEqual(lastPost(wv.posted, 'end').summary, '', 'declined edit was reported as a change');
  });

  await test('creating a new file diffs against an empty left pane', async () => {
    hooks.diffCalls.length = 0;
    hooks.answers.message.push('Apply');
    ollama.state.script = [
      fence({
        tool: 'write_file',
        args: { path: 'src/strings.js', reason: 'add a helper', content: 'exports.cap = (s) => s.toUpperCase();\n' },
      }),
      'Created src/strings.js.',
    ];
    wv.posted.length = 0;
    await wv.send({ type: 'ask', text: 'Create src/strings.js' });
    await waitFor(() => lastPost(wv.posted, 'end'));

    assert.strictEqual(hooks.diffCalls.length, 1, 'no diff opened for a create');
    const call = hooks.diffCalls[0];
    assert.strictEqual(call.left.scheme, 'daisy-preview', 'left pane should be an empty preview, not a file');
    assert.ok(/\(create\)/.test(call.title), `unexpected title: ${call.title}`);
    const providerFn = hooks.contentProviders.get('daisy-preview');
    assert.strictEqual(providerFn.provideTextDocumentContent(call.left), '', 'left pane should be empty');
    assert.ok(providerFn.provideTextDocumentContent(call.right).includes('toUpperCase'), 'right pane empty');
    assert.ok(fs.existsSync(path.join(root, 'src/strings.js')), 'file was not created');
  });

  await test('preview URIs stay unique so a second diff does not show stale content', () => {
    const p = hooks.contentProviders.get('daisy-preview');
    const seen = new Set(hooks.diffCalls.map((c) => c.right.path));
    assert.strictEqual(seen.size, hooks.diffCalls.length, 'preview keys collided');
    assert.strictEqual(p.provideTextDocumentContent(vscode.Uri.from({ scheme: 'daisy-preview', path: '/nope' })), '',
      'unknown preview key should render empty, not throw');
  });

  await test('an edit to a file with unsaved changes is refused, not applied', async () => {
    // The core writes straight to disk, so applying over a dirty editor would
    // silently discard the user's own work.
    const target = path.join(root, 'src/math.js');
    const before = fs.readFileSync(target, 'utf8');
    vscode.openDocument(target, { dirty: true });

    hooks.diffCalls.length = 0;
    hooks.messages.length = 0;
    hooks.answers.message.push(undefined); // dismiss the "unsaved changes" warning
    ollama.state.script = [
      fence({
        tool: 'apply_patch',
        args: {
          path: 'src/math.js',
          reason: 'tidy the loop',
          patch: '<<<<<<< SEARCH\n  let total = 0;\n=======\n  let sum = 0;\n>>>>>>> REPLACE',
        },
      }),
      'I stopped because the file has unsaved changes.',
    ];
    wv.posted.length = 0;
    await wv.send({ type: 'ask', text: 'Tidy up src/math.js' });
    await waitFor(() => lastPost(wv.posted, 'end'));

    const warned = hooks.messages.find((m) => /unsaved changes/i.test(m.text));
    assert.ok(warned, 'no warning about the unsaved file');
    assert.ok(warned.items.includes('Save Now'), 'no "Save Now" option offered');
    assert.strictEqual(hooks.diffCalls.length, 0, 'a diff was opened despite the unsaved guard');
    assert.strictEqual(fs.readFileSync(target, 'utf8'), before, 'the unsaved file was overwritten');
  });

  await test('choosing "Save Now" saves the file and still declines that edit', async () => {
    hooks.textDocuments.length = 0;
    const target = path.join(root, 'src/math.js');
    const doc = vscode.openDocument(target, { dirty: true });
    const before = fs.readFileSync(target, 'utf8');

    hooks.answers.message.push('Save Now');
    ollama.state.script = [
      fence({
        tool: 'apply_patch',
        args: {
          path: 'src/math.js',
          reason: 'tidy the loop',
          patch: '<<<<<<< SEARCH\n  let total = 0;\n=======\n  let sum = 0;\n>>>>>>> REPLACE',
        },
      }),
      'Saved — ask me again and I will apply it.',
    ];
    wv.posted.length = 0;
    await wv.send({ type: 'ask', text: 'Tidy up src/math.js again' });
    await waitFor(() => lastPost(wv.posted, 'end'));

    assert.ok(hooks.saved.includes(target), 'the document was not saved');
    assert.strictEqual(doc.isDirty, false, 'the document is still marked dirty');
    assert.strictEqual(fs.readFileSync(target, 'utf8'), before,
      'the edit should still be declined on this pass, so the user can re-ask');
    hooks.textDocuments.length = 0;
  });

  /* ==================================================== command execution */
  group('Command integration');

  await test('an approved command runs as a captured workspace process', async () => {
    hooks.answers.message.push('Run');
    ollama.state.script = [
      fence({ tool: 'run_command', args: { command: 'npm test', reason: 'validate the fix' } }),
      'Started the test run.',
    ];
    wv.posted.length = 0;
    await wv.send({ type: 'ask', text: 'Run the tests' });
    await waitFor(() => lastPost(wv.posted, 'end'));

    const modal = hooks.messages.filter((m) => m.modal).pop();
    assert.ok(/npm test/.test(modal.text), `no approval modal for the command: ${modal && modal.text}`);
    assert.strictEqual(hooks.terminals.length, 0, 'captured commands should not create a terminal');
    assert.strictEqual(hooks.terminalWrites.length, 0, 'captured commands should not write to a terminal');
    const resultRequest = ollama.state.requests[ollama.state.requests.length - 1];
    assert.ok(resultRequest.messages.some((m) => /Exit code 0/.test(m.content)),
      'the command result was not returned to the model');
  });

  await test('a second command also runs without creating a terminal', async () => {
    hooks.answers.message.push('Run');
    ollama.state.script = [
      fence({ tool: 'run_command', args: { command: 'npm run build', reason: 'check the build' } }),
      'Started the build.',
    ];
    wv.posted.length = 0;
    await wv.send({ type: 'ask', text: 'Build it' });
    await waitFor(() => lastPost(wv.posted, 'end'));
    assert.strictEqual(hooks.terminals.length, 0, 'a terminal was unexpectedly created');
    assert.strictEqual(hooks.terminalWrites.length, 0);
  });

  await test('declining a command runs nothing', async () => {
    hooks.answers.message.push(undefined);
    ollama.state.script = [
      fence({ tool: 'run_command', args: { command: 'node -e "process.exit(0)"', reason: 'check runtime' } }),
      'Understood, not running it.',
    ];
    wv.posted.length = 0;
    const writesBefore = hooks.terminalWrites.length;
    await wv.send({ type: 'ask', text: 'Clean the build dir' });
    await waitFor(() => lastPost(wv.posted, 'end'));
    assert.strictEqual(hooks.terminalWrites.length, writesBefore, 'a declined command was executed');
    await wv.send({ type: 'mode', mode: 'plan' });
  });

  /* ============================================ delete, rename and commit */
  group('Destructive tools');

  await test('a delete is previewed against an empty pane and needs approval', async () => {
    fs.writeFileSync(path.join(root, 'src', 'stale.js'), 'module.exports = 1;\n');
    hooks.diffCalls.length = 0;
    hooks.answers.message.push('Delete');
    ollama.state.script = [
      fence({ tool: 'delete_file', args: { path: 'src/stale.js', reason: 'no longer imported' } }),
      'Removed the unused file.',
    ];
    wv.posted.length = 0;
    await wv.send({ type: 'mode', mode: 'build' });
    await wv.send({ type: 'ask', text: 'Delete src/stale.js' });
    await waitFor(() => lastPost(wv.posted, 'end'));

    const call = hooks.diffCalls[hooks.diffCalls.length - 1];
    assert.ok(/stale\.js \(delete\)/.test(call.title), `unexpected diff title: ${call && call.title}`);
    const proposed = hooks.contentProviders.get('daisy-preview').provideTextDocumentContent(call.right);
    assert.strictEqual(proposed, '', 'the right pane of a delete must be empty');
    assert.strictEqual(fs.existsSync(path.join(root, 'src', 'stale.js')), false, 'the file was not deleted');
  });

  await test('the deletion can be undone from the command palette', async () => {
    hooks.answers.message.push('Undo');
    await vscode.commands.executeCommand('daisy.undoLastChange');
    assert.strictEqual(fs.existsSync(path.join(root, 'src', 'stale.js')), true, 'undo did not restore the file');
    assert.strictEqual(fs.readFileSync(path.join(root, 'src', 'stale.js'), 'utf8'), 'module.exports = 1;\n');
    fs.unlinkSync(path.join(root, 'src', 'stale.js'));
  });

  await test('declining a delete keeps the file', async () => {
    fs.writeFileSync(path.join(root, 'src', 'keep.js'), 'keep me\n');
    hooks.answers.message.push(undefined);
    ollama.state.script = [
      fence({ tool: 'delete_file', args: { path: 'src/keep.js', reason: 'tidy up' } }),
      'Left it in place.',
    ];
    wv.posted.length = 0;
    await wv.send({ type: 'ask', text: 'Delete src/keep.js' });
    await waitFor(() => lastPost(wv.posted, 'end'));
    assert.strictEqual(fs.existsSync(path.join(root, 'src', 'keep.js')), true, 'a declined delete removed the file');
  });

  await test('a rename moves the file and is reversible', async () => {
    hooks.answers.message.push('Rename');
    ollama.state.script = [
      fence({ tool: 'rename_file', args: { path: 'src/keep.js', target: 'src/kept.js', reason: 'clearer name' } }),
      'Renamed it.',
    ];
    wv.posted.length = 0;
    await wv.send({ type: 'ask', text: 'Rename src/keep.js to src/kept.js' });
    await waitFor(() => lastPost(wv.posted, 'end'));
    assert.strictEqual(fs.existsSync(path.join(root, 'src', 'kept.js')), true, 'the rename did not happen');

    hooks.answers.message.push('Undo');
    await vscode.commands.executeCommand('daisy.undoLastChange');
    assert.strictEqual(fs.existsSync(path.join(root, 'src', 'keep.js')), true, 'undo did not reverse the rename');
    fs.unlinkSync(path.join(root, 'src', 'keep.js'));
  });

  await test('"Always in this session" stops DAISY asking again', async () => {
    hooks.answers.message.push('Always in this session');
    ollama.state.script = [
      fence({ tool: 'write_file', args: { path: 'src/first.js', content: 'exports.a = 1;\n', reason: 'first' } }),
      fence({ tool: 'write_file', args: { path: 'src/second.js', content: 'exports.b = 2;\n', reason: 'second' } }),
      'Wrote both files.',
    ];
    const modalsBefore = hooks.messages.filter((m) => m.modal).length;
    wv.posted.length = 0;
    await wv.send({ type: 'ask', text: 'Create two modules' });
    await waitFor(() => lastPost(wv.posted, 'end'));

    const modalsAsked = hooks.messages.filter((m) => m.modal).length - modalsBefore;
    assert.strictEqual(modalsAsked, 1, `expected one approval for two edits, got ${modalsAsked}`);
    assert.ok(fs.existsSync(path.join(root, 'src', 'first.js')), 'the first file was not written');
    assert.ok(fs.existsSync(path.join(root, 'src', 'second.js')), 'the second edit was not auto-approved');
  });

  await test('an "always" answer never reaches disk', () => {
    const stateFiles = fs.existsSync(stateDir) ? fs.readdirSync(stateDir) : [];
    const contents = stateFiles
      .flatMap((dir) => {
        const full = path.join(stateDir, dir);
        return fs.statSync(full).isDirectory()
          ? fs.readdirSync(full).map((f) => fs.readFileSync(path.join(full, f), 'utf8'))
          : [fs.readFileSync(full, 'utf8')];
      })
      .join('');
    assert.ok(!/alwaysEdits|alwaysCommands/.test(contents), 'a session approval was persisted');
  });

  /* ================================================== index and workspace */
  group('Code index');

  await test('Build Code Index indexes the workspace and reports it', async () => {
    hooks.answers.message.push('Lexical only');
    await vscode.commands.executeCommand('daisy.buildIndex');
    const info = hooks.messages.filter((m) => m.kind === 'info').pop();
    assert.ok(/indexed \d+ file/i.test(info.text), `unexpected index message: ${info && info.text}`);
    assert.ok(hooks.progressRuns.length > 0, 'indexing should report progress');
  });

  await test('the index is written outside the workspace', () => {
    const inside = fs.readdirSync(root);
    assert.ok(!inside.some((f) => f.startsWith('.daisy')), `DAISY wrote state into the project: ${inside}`);
    assert.ok(fs.existsSync(path.join(stateDir, 'index')), 'no index was cached in the state directory');
  });

  await test('Code Index Status reports what was built', async () => {
    await vscode.commands.executeCommand('daisy.indexStatus');
    const info = hooks.messages.filter((m) => m.kind === 'info').pop();
    assert.ok(/DAISY index: \d+ file/.test(info.text), `unexpected status: ${info && info.text}`);
  });

  await test('find_symbol answers from the index', async () => {
    ollama.state.script = [
      fence({ tool: 'find_symbol', args: { name: 'average' } }),
      'It is declared in src/math.js.',
    ];
    wv.posted.length = 0;
    await wv.send({ type: 'ask', text: 'Where is average declared?' });
    await waitFor(() => lastPost(wv.posted, 'end'));
    const resultRequest = ollama.state.requests[ollama.state.requests.length - 1];
    assert.ok(
      resultRequest.messages.some((m) => /src\/math\.js: average/.test(m.content)),
      'the symbol location was not returned to the model',
    );
  });

  /* ==================================================== inline completions */
  group('Inline suggestions');

  await test('the provider is registered but silent while switched off', async () => {
    assert.strictEqual(hooks.inlineProviders.length, 1, 'no inline completion provider was registered');
    const { provider } = hooks.inlineProviders[0];
    const result = await provider.provideInlineCompletionItems(
      makeDocument('const total ='),
      { line: 0, character: 14 },
      {},
      cancellation(),
    );
    assert.strictEqual(result, undefined, 'suggestions were made while the feature is off');
  });

  await test('once enabled it returns a suggestion from the local model', async () => {
    await vscode.commands.executeCommand('daisy.toggleInlineCompletions');
    ollama.state.completion = ' numbers.reduce((a, b) => a + b, 0);';
    const { provider } = hooks.inlineProviders[0];
    const result = await provider.provideInlineCompletionItems(
      makeDocument('const total ='),
      { line: 0, character: 14 },
      {},
      cancellation(),
    );
    assert.ok(result && result.length === 1, 'no suggestion was produced');
    assert.ok(/reduce/.test(result[0].insertText), `unexpected suggestion: ${result && result[0].insertText}`);
    const sent = ollama.state.completions[ollama.state.completions.length - 1];
    assert.ok(sent.prompt.includes('const total ='), 'the prefix was not sent');
    assert.strictEqual(sent.stream, false, 'inline completions must not stream');
  });

  await test('a cancelled request produces nothing', async () => {
    const { provider } = hooks.inlineProviders[0];
    const token = cancellation(true);
    const result = await provider.provideInlineCompletionItems(
      makeDocument('const x ='),
      { line: 0, character: 9 },
      {},
      token,
    );
    assert.strictEqual(result, undefined, 'a cancelled request still suggested something');
    await vscode.commands.executeCommand('daisy.toggleInlineCompletions');
  });

  /* ====================================================== editor commands */
  /* ============================================== questions and documents */
  group('Asking the user');

  await test('ask_user offers the options with the recommendation pinned first', async () => {
    hooks.quickPicks.length = 0;
    // Answer with whichever item the extension put at the top.
    hooks.answers.quickPick.push((rec) => rec.items[0]);
    ollama.state.script = [
      fence({
        tool: 'ask_user',
        args: {
          question: 'Where should the cache live?',
          options: ['In-memory', 'Redis', 'On disk'],
          recommended: 'Redis',
          reason: 'they have different operational costs',
        },
      }),
      'Going with Redis as you chose.',
    ];
    wv.posted.length = 0;
    await wv.send({ type: 'ask', text: 'add a cache' });
    await waitFor(() => lastPost(wv.posted, 'end'), 15000);

    assert.strictEqual(hooks.quickPicks.length, 1, 'no question was put to the user');
    const pick = hooks.quickPicks[0];
    assert.ok(/Where should the cache live/.test(pick.placeHolder), 'the question is not shown');
    assert.strictEqual(pick.items[0].label, 'Redis', 'the recommendation should be the default choice');
    assert.ok(/recommend/i.test(pick.items[0].description), 'the recommendation is not marked');
    assert.strictEqual(pick.items[pick.items.length - 1].label, 'Something else…', 'no free-text escape hatch');

    const sent = ollama.state.requests[ollama.state.requests.length - 1].messages
      .filter((m) => m.role === 'user').map((m) => m.content).join('\n');
    assert.ok(/The user chose: Redis/.test(sent), 'the answer never reached the model');
  });

  await test('answering "Something else…" sends the typed reply back', async () => {
    hooks.answers.quickPick.push((rec) => rec.items.find((i) => i.label === 'Something else…'));
    hooks.answers.inputBox.push('Use SQLite, we already ship it');
    ollama.state.script = [
      fence({ tool: 'ask_user', args: { question: 'Which store?', options: ['Redis', 'Postgres'], recommended: 'Redis' } }),
      'SQLite it is.',
    ];
    wv.posted.length = 0;
    await wv.send({ type: 'ask', text: 'pick a store' });
    await waitFor(() => lastPost(wv.posted, 'end'), 15000);
    const sent = ollama.state.requests[ollama.state.requests.length - 1].messages
      .filter((m) => m.role === 'user').map((m) => m.content).join('\n');
    assert.ok(/The user chose: Use SQLite/.test(sent), 'the free-text answer was lost');
  });

  await test('dismissing the question tells the model to carry on, not to stall', async () => {
    hooks.answers.quickPick.push(undefined); // user pressed Escape
    ollama.state.script = [
      fence({ tool: 'ask_user', args: { question: 'Which store?', options: ['Redis', 'Postgres'], recommended: 'Redis' } }),
      'Proceeding with Redis, my recommendation.',
    ];
    wv.posted.length = 0;
    await wv.send({ type: 'ask', text: 'pick a store' });
    await waitFor(() => lastPost(wv.posted, 'end'), 15000);
    const sent = ollama.state.requests[ollama.state.requests.length - 1].messages
      .filter((m) => m.role === 'user').map((m) => m.content).join('\n');
    assert.ok(/did not choose/.test(sent), 'a dismissed question should still unblock the run');
    assert.ok(!/error/i.test(lastPost(wv.posted, 'end').summary || ''), 'dismissal was treated as a failure');
  });

  group('Documents');

  // An earlier test granted "Always in this session", which would silently
  // auto-approve everything below. These tests are about the approval itself.
  const resetPolicy = () => {
    const agent = extension.getAgent();
    agent.policy.alwaysEdits = false;
    agent.policy.alwaysCommands = false;
  };
  resetPolicy();

  await test('write_document produces a real PDF after approval', async () => {
    hooks.answers.message.push('Apply');
    ollama.state.script = [
      fence({
        tool: 'write_document',
        args: {
          path: 'docs/report.pdf',
          title: 'Bug Report',
          content: '# Findings\n\n- the loop bound is wrong\n\nDetail follows.',
          reason: 'the user asked for a report',
        },
      }),
      'Wrote docs/report.pdf.',
    ];
    wv.posted.length = 0;
    await wv.send({ type: 'mode', mode: 'build' });
    await wv.send({ type: 'ask', text: 'write me a PDF report' });
    await waitFor(() => lastPost(wv.posted, 'end'), 20000);

    const file = path.join(root, 'docs/report.pdf');
    assert.ok(fs.existsSync(file), 'the PDF was not written');
    const bytes = fs.readFileSync(file);
    assert.strictEqual(bytes.subarray(0, 5).toString('latin1'), '%PDF-', 'the file is not a PDF');
    assert.ok(bytes.length > 500, 'the PDF is suspiciously small');

    // The approval showed the source text, since a PDF has no readable diff.
    const shown = hooks.diffCalls[hooks.diffCalls.length - 1];
    const preview = hooks.contentProviders.get('daisy-preview').provideTextDocumentContent(shown.right);
    assert.ok(/loop bound is wrong/.test(preview), 'the user could not review what would be rendered');
  });

  await test('declining leaves no document behind', async () => {
    resetPolicy();
    hooks.answers.message.push(undefined);
    ollama.state.script = [
      fence({ tool: 'write_document', args: { path: 'docs/secret.docx', content: '# No', reason: 'test' } }),
      'You declined.',
    ];
    wv.posted.length = 0;
    await wv.send({ type: 'ask', text: 'write a word doc' });
    await waitFor(() => lastPost(wv.posted, 'end'), 20000);
    assert.ok(!fs.existsSync(path.join(root, 'docs/secret.docx')), 'a declined document was still written');
  });

  await test('read_file extracts text from the PDF it just wrote', async () => {
    ollama.state.script = [
      fence({ tool: 'read_file', args: { path: 'docs/report.pdf' } }),
      'The report lists one finding.',
    ];
    wv.posted.length = 0;
    await wv.send({ type: 'mode', mode: 'plan' });
    await wv.send({ type: 'ask', text: 'what does docs/report.pdf say?' });
    await waitFor(() => lastPost(wv.posted, 'end'), 30000);
    const sent = ollama.state.requests[ollama.state.requests.length - 1].messages
      .filter((m) => m.role === 'user').map((m) => m.content).join('\n');
    assert.ok(/extracted text/.test(sent), 'the PDF was not read as a document');
    assert.ok(/loop bound is wrong/.test(sent), 'the PDF text never reached the model');
  });

  await test('a Word document survives the esbuild bundle, both written and read', async () => {
    // mammoth and docx are bundled into the shipped extension; this proves the
    // bundle did not mangle them, which unit tests running through tsx cannot.
    resetPolicy();
    hooks.answers.message.push('Apply');
    ollama.state.script = [
      fence({
        tool: 'write_document',
        args: {
          path: 'docs/notes.docx',
          title: 'Handover Notes',
          content: '# Context\n\n- the retry loop is unbounded\n\nOwner: the platform team.',
          reason: 'the user asked for a Word document',
        },
      }),
      'Wrote docs/notes.docx.',
    ];
    wv.posted.length = 0;
    await wv.send({ type: 'mode', mode: 'build' });
    await wv.send({ type: 'ask', text: 'write me a word document' });
    await waitFor(() => lastPost(wv.posted, 'end'), 30000);

    const file = path.join(root, 'docs/notes.docx');
    assert.ok(fs.existsSync(file), 'the .docx was not written');
    const head = fs.readFileSync(file).subarray(0, 2).toString('latin1');
    assert.strictEqual(head, 'PK', 'a .docx must be a zip archive');

    ollama.state.script = [
      fence({ tool: 'read_file', args: { path: 'docs/notes.docx' } }),
      'The notes mention an unbounded retry loop.',
    ];
    wv.posted.length = 0;
    await wv.send({ type: 'mode', mode: 'plan' });
    await wv.send({ type: 'ask', text: 'what is in docs/notes.docx?' });
    await waitFor(() => lastPost(wv.posted, 'end'), 30000);
    const sent = ollama.state.requests[ollama.state.requests.length - 1].messages
      .filter((m) => m.role === 'user').map((m) => m.content).join('\n');
    assert.ok(/retry loop is unbounded/.test(sent), 'the Word text never reached the model');
  });

  await test('plan mode refuses to write a document', async () => {
    ollama.state.script = [
      fence({ tool: 'write_document', args: { path: 'docs/nope.pdf', content: '# No', reason: 'test' } }),
      'I cannot write in plan mode.',
    ];
    wv.posted.length = 0;
    await wv.send({ type: 'ask', text: 'write a pdf' });
    await waitFor(() => lastPost(wv.posted, 'end'), 20000);
    assert.ok(!fs.existsSync(path.join(root, 'docs/nope.pdf')), 'plan mode wrote a file');
  });

  group('Editor commands');

  const promptFor = () => {
    const req = ollama.state.requests[ollama.state.requests.length - 1];
    return req.messages[req.messages.length - 1].content;
  };
  const systemFor = () => {
    const req = ollama.state.requests[ollama.state.requests.length - 1];
    return req.messages[0].content;
  };

  await test('Explain Selected Code sends the selection in plan mode', async () => {
    hooks.activeTextEditor = makeEditor(root, 'src/math.js', 0, 6);
    ollama.state.script = ['It sums an array and divides by its length.'];
    wv.posted.length = 0;
    await vscode.commands.executeCommand('daisy.explainSelection');
    await waitFor(() => lastPost(wv.posted, 'end'));
    const prompt = promptFor();
    assert.ok(/Explain this javascript code from src\/math\.js:1-7/.test(prompt), `bad prompt: ${prompt.slice(0, 120)}`);
    assert.ok(prompt.includes('function average'), 'the selected code was not included');
    assert.ok(/MODE: PLAN/.test(systemFor()), 'explain must run read-only');
  });

  await test('Fix Selected Code switches the agent into build mode', async () => {
    ollama.state.script = ['The loop bound is wrong.'];
    wv.posted.length = 0;
    await vscode.commands.executeCommand('daisy.fixSelection');
    await waitFor(() => lastPost(wv.posted, 'end'));
    assert.ok(/MODE: BUILD/.test(systemFor()), 'fix must run in build mode');
    assert.ok(/apply_patch/.test(promptFor()), 'fix prompt should steer toward apply_patch');
  });

  await test('Refactor Selected Code runs in build mode', async () => {
    ollama.state.script = ['Extracted a helper.'];
    wv.posted.length = 0;
    await vscode.commands.executeCommand('daisy.refactorSelection');
    await waitFor(() => lastPost(wv.posted, 'end'));
    assert.ok(/Refactor this javascript code/.test(promptFor()));
    assert.ok(/MODE: BUILD/.test(systemFor()));
  });

  await test('Generate Tests asks for the project test layout', async () => {
    ollama.state.script = ['Here are the tests.'];
    wv.posted.length = 0;
    await vscode.commands.executeCommand('daisy.generateTests');
    await waitFor(() => lastPost(wv.posted, 'end'));
    assert.ok(/Write tests for this javascript code/.test(promptFor()));
    assert.ok(/list_files/.test(promptFor()), 'should tell the model to inspect the layout first');
  });

  await test('Explain Current File uses the whole file, not a selection', async () => {
    hooks.activeTextEditor = makeEditor(root, 'src/math.js'); // no selection
    ollama.state.script = ['This file exports average().'];
    wv.posted.length = 0;
    await vscode.commands.executeCommand('daisy.explainFile');
    await waitFor(() => lastPost(wv.posted, 'end'));
    assert.ok(/Read src\/math\.js and explain/.test(promptFor()), `bad prompt: ${promptFor().slice(0, 120)}`);
  });

  await test('Plan Project Change reads the input box and plans', async () => {
    hooks.answers.inputBox.push('Add input validation');
    ollama.state.script = ['1. Validate inputs.\n2. Add tests.'];
    wv.posted.length = 0;
    await vscode.commands.executeCommand('daisy.planChange');
    await waitFor(() => lastPost(wv.posted, 'end'));
    assert.ok(/numbered implementation plan for: Add input validation/.test(promptFor()));
    assert.ok(/MODE: PLAN/.test(systemFor()));
  });

  await test('Plan Project Change does nothing when the input box is dismissed', async () => {
    hooks.answers.inputBox.push(undefined);
    const before = ollama.state.requests.length;
    await vscode.commands.executeCommand('daisy.planChange');
    assert.strictEqual(ollama.state.requests.length, before, 'a dismissed input box still ran the agent');
  });

  await test('editor commands warn instead of throwing with no open editor', async () => {
    hooks.activeTextEditor = undefined;
    hooks.messages.length = 0;
    await vscode.commands.executeCommand('daisy.explainSelection');
    const warn = hooks.messages.pop();
    assert.ok(warn && /open a file first/i.test(warn.text), 'no "open a file first" warning');
  });

  /* ======================================================= other commands */
  group('Model, connection and Git commands');

  await test('Check Ollama Connection reports the installed models', async () => {
    hooks.messages.length = 0;
    hooks.outputLines.length = 0;
    await vscode.commands.executeCommand('daisy.checkOllama');
    const info = hooks.messages.find((m) => m.kind === 'info');
    assert.ok(info && /qwen2\.5-coder:7b/.test(info.text), `no model list in the toast: ${info && info.text}`);
    assert.ok(hooks.outputLines.some((l) => /^Connected\. Models:/.test(l)), 'output channel missing the connect line');
  });

  await test('Check Ollama Connection offers the download page when Ollama is down', async () => {
    const goodHost = process.env.OLLAMA_HOST;
    process.env.OLLAMA_HOST = 'http://127.0.0.1:1'; // nothing listening
    hooks.messages.length = 0;
    hooks.answers.message.push('Open Download Page');
    await vscode.commands.executeCommand('daisy.checkOllama');
    const err = hooks.messages.find((m) => m.kind === 'error');
    assert.ok(err && /cannot reach Ollama/i.test(err.text), 'no unreachable error');
    assert.ok(err.items.includes('Open Download Page'), 'no download button');
    assert.ok(hooks.externalOpens.some((u) => /ollama\.com\/download/.test(u)), 'download page not opened');
    process.env.OLLAMA_HOST = goodHost;
  });

  await test('Select Model writes the chosen model to workspace settings', async () => {
    hooks.quickPicks.length = 0;
    hooks.messages.length = 0;
    hooks.answers.quickPick.push((rec) => rec.items.find((i) => i.key === 'defaultCodingModel'));
    hooks.answers.quickPick.push((rec) => rec.items.find((i) => i.label === 'qwen2.5-coder:7b'));
    await vscode.commands.executeCommand('daisy.selectModel');

    assert.strictEqual(hooks.quickPicks.length, 2, 'expected two quick picks');
    const suggested = hooks.quickPicks[1].items.find((i) => i.label === 'qwen2.5-coder:7b');
    assert.strictEqual(suggested.description, 'suggested for coding', 'coding suggestion not tagged');
    const update = hooks.configUpdates.pop();
    assert.strictEqual(update.key, 'defaultCodingModel');
    assert.strictEqual(update.value, 'qwen2.5-coder:7b');
    assert.strictEqual(update.target, vscode.ConfigurationTarget.Workspace);
    assert.ok(hooks.messages.some((m) => m.kind === 'info' && /Coding model set to/.test(m.text)));
  });

  await test('Select Model aborts cleanly when the picker is dismissed', async () => {
    const before = hooks.configUpdates.length;
    hooks.answers.quickPick.push(undefined);
    await vscode.commands.executeCommand('daisy.selectModel');
    assert.strictEqual(hooks.configUpdates.length, before, 'dismissing still wrote settings');
  });

  await test('changing configuration refreshes the agent and status', async () => {
    wv.posted.length = 0;
    await vscode.workspace.getConfiguration('daisy').update('maxToolActions', 3);
    await waitFor(() => lastPost(wv.posted, 'status'));
    assert.strictEqual(extension.getAgent().config.maxToolActions, 3, 'agent did not pick up the new config');
  });

  await test('keeping a task list does not spend the tool-action budget', async () => {
    // Regression: against qwen2.5-coder:7b a plan run spent five of its eight
    // actions rewriting its own todo list and stopped having done no work.
    await vscode.workspace.getConfiguration('daisy').update('maxToolActions', 2);
    const todo = (task) => fence({ tool: 'todo_write', args: { items: [{ task, status: 'in_progress' }] } });
    ollama.state.script = [
      todo('Look at the maths'),
      todo('Look at the maths, really'),
      todo('Still looking'),
      fence({ tool: 'read_file', args: { path: 'src/math.js' } }),
      'The loop bound is off by one.',
    ];
    wv.posted.length = 0;
    await wv.send({ type: 'ask', text: 'What is wrong with average()?' });
    await waitFor(() => lastPost(wv.posted, 'end'), 15000);

    const titles = wv.posted.filter((m) => m.type === 'step').map((m) => m.step.title);
    assert.ok(
      titles.some((t) => /^Read src\/math\.js$/.test(t)),
      `the real work never ran — steps were: ${titles.join(', ')}`,
    );
    const notices = wv.posted.filter((m) => m.type === 'notice').map((m) => m.text);
    assert.ok(!notices.some((n) => /Reached the limit/.test(n)), 'todo writes still exhausted the budget');
    await vscode.workspace.getConfiguration('daisy').update('maxToolActions', 8);
  });

  await test('a model that only writes notes still terminates', async () => {
    await vscode.workspace.getConfiguration('daisy').update('maxToolActions', 2);
    const todo = (n) => fence({ tool: 'todo_write', args: { items: [{ task: `Note ${n}`, status: 'pending' }] } });
    ollama.state.script = Array.from({ length: 40 }, (_, i) => todo(i));
    wv.posted.length = 0;
    await wv.send({ type: 'ask', text: 'Plan the work' });
    await waitFor(() => lastPost(wv.posted, 'end'), 20000);

    const writes = wv.posted.filter((m) => m.type === 'step' && /^Todo write$/.test(m.step.title)).length;
    // Two events per step (running, finished), so the free allowance plus the
    // paid ones must still be a small, bounded number.
    assert.ok(writes / 2 <= 12, `todo writes were not bounded: ${writes / 2}`);
    await vscode.workspace.getConfiguration('daisy').update('maxToolActions', 8);
  });

  await test('Show Git Diff warns when the folder is not a Git repo', async () => {
    hooks.messages.length = 0;
    hooks.openedDocs.length = 0;
    await vscode.commands.executeCommand('daisy.showGitDiff');
    assert.strictEqual(hooks.openedDocs.length, 0, 'opened a diff document for a non-repo');
    assert.ok(hooks.messages.some((m) => m.kind === 'warning'), 'no warning for a non-repo folder');
  });

  await test('Show Git Diff opens a diff document in a real repo', async () => {
    const { execSync } = require('child_process');
    const opts = { cwd: root, stdio: 'ignore' };
    execSync('git init -q', opts);
    execSync('git -c user.email=t@t -c user.name=t add -A', opts);
    execSync('git -c user.email=t@t -c user.name=t commit -qm base', opts);
    fs.appendFileSync(path.join(root, 'src/math.js'), '\n// touched by the test\n');

    hooks.openedDocs.length = 0;
    hooks.shownDocs.length = 0;
    await vscode.commands.executeCommand('daisy.showGitDiff');
    assert.strictEqual(hooks.openedDocs.length, 1, 'no diff document opened');
    const doc = hooks.openedDocs[0];
    assert.strictEqual(doc.language, 'diff', 'document language is not "diff"');
    assert.ok(doc.content.startsWith('# '), 'missing the status header');
    assert.ok(/touched by the test/.test(doc.content), 'diff body does not include the change');
    assert.strictEqual(hooks.shownDocs.length, 1, 'document was never shown');
  });

  /* ===================================================== no-folder guards */
  group('No-folder guards');

  await test('commands refuse to run with no folder open', async () => {
    vscode.reset(undefined, CONFIG);
    const ctx2 = makeContext();
    extension.deactivate();
    extension.activate(ctx2);
    hooks.messages.length = 0;
    await vscode.commands.executeCommand('daisy.showGitDiff');
    assert.ok(hooks.messages.some((m) => /open a folder or workspace first/i.test(m.text)),
      'no guard message with no workspace');
    assert.strictEqual(extension.getAgent(), undefined, 'agent built without a workspace');
  });

  /* ================================================================ report */
  await ollama.close();
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${'='.repeat(64)}`);
  console.log(`${results.length - failed.length}/${results.length} passed`);
  if (failed.length) {
    console.log('\nFailures:');
    for (const f of failed) console.log(`  [${f.group}] ${f.name}\n      ${f.error}`);
  }
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error('HARNESS CRASHED:', err);
  process.exit(2);
});
