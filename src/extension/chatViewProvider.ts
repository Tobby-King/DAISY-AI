import * as vscode from 'vscode';
import { describeSummary } from '../core/agent';
import { indexAge } from '../core/codeIndex';
import { resolveMentions } from '../core/context';
import { checkpointWarning } from '../core/git';
import { chooseMode } from '../core/intent';
import { OllamaClient } from '../core/ollama';
import { clearSession } from '../core/session';
import { Mode, StepEvent, ToolCall } from '../core/types';
import { getAgent, pinWorkspaceRoot, readConfig, workspaceRoot, workspaceRoots } from './extension';

export class DaisyChatViewProvider implements vscode.WebviewViewProvider {
  static readonly viewType = 'daisy.chatView';

  private view?: vscode.WebviewView;
  /** 'auto' lets each request pick its own mode; the agent still only ever runs plan or build. */
  private mode: Mode | 'auto' = 'auto';
  private modelOverride?: string;
  private controller?: AbortController;
  private activeRun?: Promise<void>;
  private requestSequence = 0;
  private statusSequence = 0;
  private ready: Promise<void>;
  private markReady!: () => void;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly output: vscode.OutputChannel,
  ) {
    this.ready = new Promise<void>((resolve) => (this.markReady = resolve));
  }

  dispose(): void {
    this.requestSequence++;
    this.controller?.abort();
    this.view = undefined;
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true, localResourceRoots: [this.extensionUri] };
    view.webview.html = this.html(view.webview);

    view.webview.onDidReceiveMessage(async (msg: any) => {
      switch (msg?.type) {
        case 'ready':
          this.markReady();
          await this.refreshStatus();
          break;
        case 'ask': {
          const text = String(msg.text ?? '');
          // In auto mode the request itself decides; the choice is announced
          // in the transcript so it is never a surprise.
          if (this.mode === 'auto') {
            const choice = chooseMode(text);
            this.post({ type: 'notice', text: `Auto: ${choice.mode} mode — ${choice.reason}.` });
            await this.ask(text, choice.mode);
          } else {
            await this.ask(text, this.mode);
          }
          break;
        }
        case 'mode':
          this.controller?.abort();
          this.mode = msg.mode === 'build' ? 'build' : msg.mode === 'auto' ? 'auto' : 'plan';
          this.modelOverride = undefined;
          await this.refreshStatus();
          break;
        case 'model':
          this.controller?.abort();
          this.modelOverride = msg.model || undefined;
          break;
        case 'root':
          this.controller?.abort();
          pinWorkspaceRoot(typeof msg.root === 'string' ? msg.root : undefined);
          await this.refreshStatus();
          break;
        case 'stop':
          this.controller?.abort();
          this.post({ type: 'notice', text: 'Stopping…' });
          break;
        case 'clear': {
          const root = workspaceRoot();
          getAgent()?.clearHistory();
          if (root) await clearSession(root);
          this.post({ type: 'cleared' });
          break;
        }
        case 'copy':
          if (typeof msg.text === 'string' && vscode.env.clipboard) {
            await vscode.env.clipboard.writeText(msg.text);
            this.post({ type: 'notice', text: 'Code block copied to the clipboard.' });
          }
          break;
        case 'index':
          await vscode.commands.executeCommand('daisy.buildIndex');
          break;
        case 'undo':
          await vscode.commands.executeCommand('daisy.undoLastChange');
          break;
        case 'refresh':
          await this.refreshStatus();
          break;
      }
    });

    view.onDidDispose(() => {
      this.requestSequence++;
      this.controller?.abort();
      this.view = undefined;
      this.ready = new Promise<void>((resolve) => (this.markReady = resolve));
    });
  }

  private post(message: unknown): void {
    this.view?.webview.postMessage(message);
  }

  /** Wipes the transcript in the panel, used by the clear-conversation command. */
  clearLog(): void {
    this.post({ type: 'cleared' });
  }

  /** Sends the header state: workspace, Ollama status, models, mode, index. */
  async refreshStatus(): Promise<void> {
    const sequence = ++this.statusSequence;
    const root = workspaceRoot();
    const config = readConfig();
    const client = new OllamaClient(config.ollamaHost);
    const running = await client.isRunning();
    const models = running ? await client.listModels() : undefined;
    const index = root ? await indexAge(root) : null;

    let active = this.modelOverride ?? '';
    const agent = getAgent();
    const previewMode: Mode = this.mode === 'auto' ? 'build' : this.mode;
    if (!active && agent) active = await agent.resolveModel(previewMode).catch(() => '');

    // The file list powers @-mentions in the chat box.
    let files: string[] = [];
    if (agent) files = (await agent.project_().catch(() => undefined))?.files ?? [];

    if (sequence !== this.statusSequence) return;
    this.post({
      type: 'status',
      workspace: root ? root.split(/[\\/]/).pop() : 'no folder open',
      roots: workspaceRoots(),
      root: root ?? '',
      host: client.host,
      connected: running,
      error: running ? undefined : `Cannot reach Ollama at ${client.host}`,
      models: models?.success ? models.data!.map((m) => m.name) : [],
      model: active,
      mode: this.mode,
      index: index ? `${index.files} file(s)${index.semantic ? ', semantic' : ''}` : 'no index',
      files,
    });
  }

  async ask(prompt: string, mode: Mode): Promise<void> {
    const sequence = ++this.requestSequence;
    if (this.activeRun) {
      this.controller?.abort();
      await this.activeRun.catch(() => undefined);
    }
    // Several prompts can arrive while the old request is stopping. Only the
    // newest one should start after that shared wait completes.
    if (sequence !== this.requestSequence) return;
    const run = this.runAsk(prompt, mode);
    this.activeRun = run;
    try {
      await run;
    } finally {
      if (this.activeRun === run) this.activeRun = undefined;
    }
  }

  /** Runs a prompt through the shared agent, streaming into the webview. */
  private async runAsk(prompt: string, mode: Mode): Promise<void> {
    const text = prompt.trim();
    if (!text) return;

    await vscode.commands.executeCommand('daisy.chatView.focus');
    await Promise.race([this.ready, new Promise((r) => setTimeout(r, 3000))]);

    if (this.mode !== 'auto' && mode !== this.mode) {
      this.mode = mode;
      await this.refreshStatus();
    }

    const agent = getAgent();
    if (!agent) {
      this.post({ type: 'notice', text: 'Open a folder or workspace before using DAISY.' });
      vscode.window.showErrorMessage('DAISY AI: open a folder or workspace first.');
      return;
    }
    agent.setConfig(readConfig());

    if (!(await agent.ollama.isRunning())) {
      this.post({
        type: 'notice',
        text: `Cannot reach Ollama at ${agent.ollama.host}. Start it with "ollama serve".`,
      });
      await this.refreshStatus();
      return;
    }

    if (mode === 'build') {
      const warning = await checkpointWarning(agent.workspaceRoot);
      if (warning) this.post({ type: 'notice', text: warning });
    }

    const attachments = await this.resolveMentions(agent, text);
    const controller = new AbortController();
    this.controller = controller;

    this.post({ type: 'user', text });
    this.post({ type: 'busy', value: true });
    this.post({ type: 'start' });

    try {
      const result = await agent.run(
        text,
        { mode, model: this.modelOverride, signal: controller.signal, attachments },
        {
          onToken: (token) => this.post({ type: 'token', text: token }),
          onNotice: (notice) => this.post({ type: 'notice', text: notice }),
          onStep: (step: StepEvent) => this.post({ type: 'step', step }),
          onToolStart: (call: ToolCall) => {
            const detail =
              (call.args.path as string) ||
              (call.args.query as string) ||
              (call.args.command as string) ||
              (call.args.glob as string) ||
              '';
            this.output.appendLine(`tool ${call.tool} ${detail}`);
          },
          onToolEnd: (call, res) => {
            if (!res.success) this.output.appendLine(`tool ${call.tool} failed: ${res.error}`);
          },
        },
      );

      const changed = result.summary.changedFiles.map((f) => vscode.workspace.asRelativePath(f));
      this.post({
        type: 'end',
        summary: changed.length ? `Changed ${changed.length} file(s): ${changed.join(', ')}` : '',
        detail: describeSummary(result.summary),
        model: result.model,
        changed: changed.length,
      });
      if (changed.length) agent.invalidateProject();
    } catch (err) {
      const message = (err as Error).message || String(err);
      this.output.appendLine(`error: ${message}`);
      this.post({ type: 'notice', text: message });
      this.post({ type: 'end', summary: '' });
    } finally {
      this.post({ type: 'busy', value: false });
      if (this.controller === controller) this.controller = undefined;
    }
  }

  /**
   * Turns `@src/core/agent.ts` in a prompt into a real workspace path, so an
   * explicit mention always beats whatever the ranker would have chosen.
   */
  private async resolveMentions(agent: ReturnType<typeof getAgent>, text: string): Promise<string[]> {
    if (!agent) return [];
    const project = await agent.project_().catch(() => undefined);
    return resolveMentions(project?.files ?? [], text);
  }

  private html(webview: vscode.Webview): string {
    const nonce = Array.from({ length: 24 }, () =>
      'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'.charAt(Math.floor(Math.random() * 62)),
    ).join('');

    return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy"
      content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>DAISY AI</title>
<style>
  :root { color-scheme: light dark; }
  body {
    margin: 0; padding: 0;
    font-family: var(--vscode-font-family); font-size: var(--vscode-font-size);
    color: var(--vscode-foreground); background: var(--vscode-sideBar-background);
    display: flex; flex-direction: column; height: 100vh;
  }
  header { padding: 8px 10px; border-bottom: 1px solid var(--vscode-panel-border); }
  .row { display: flex; gap: 6px; align-items: center; margin-bottom: 6px; }
  .row:last-child { margin-bottom: 0; }
  .meta { font-size: 11px; opacity: .8; display: flex; justify-content: space-between; gap: 8px; }
  .dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; background: #999; margin-right: 5px; }
  .dot.on { background: #3fb950; } .dot.off { background: #f85149; }
  select, button, textarea {
    font-family: inherit; font-size: 12px;
    background: var(--vscode-input-background); color: var(--vscode-input-foreground);
    border: 1px solid var(--vscode-input-border, transparent); border-radius: 3px; padding: 3px 5px;
  }
  select { flex: 1; min-width: 0; }
  button { cursor: pointer; background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 4px 10px; }
  button:hover { background: var(--vscode-button-hoverBackground); }
  button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  button:disabled { opacity: .5; cursor: default; }
  #log { flex: 1; overflow-y: auto; padding: 10px; display: flex; flex-direction: column; gap: 10px; }
  .msg { white-space: pre-wrap; word-wrap: break-word; line-height: 1.45; }
  .msg.user { background: var(--vscode-textBlockQuote-background); border-left: 2px solid var(--vscode-textLink-foreground); padding: 6px 8px; border-radius: 3px; }
  .msg.tool { font-size: 11px; opacity: .75; font-family: var(--vscode-editor-font-family); }
  .msg.notice { color: var(--vscode-editorWarning-foreground, #d29922); font-size: 12px; }
  .msg.summary { color: var(--vscode-testing-iconPassed, #3fb950); font-size: 12px; }
  .msg code, .msg pre { font-family: var(--vscode-editor-font-family); background: var(--vscode-textCodeBlock-background); }
  /* step list */
  .step { display: block; font-size: 12px; padding: 2px 0 2px 2px; border-left: 2px solid transparent; }
  .step.running { border-left-color: var(--vscode-textLink-foreground); }
  .step.failed { border-left-color: var(--vscode-editorError-foreground, #f85149); }
  .step .head { font-weight: 600; }
  .step .mark { display: inline-block; width: 14px; opacity: .9; }
  .step .why, .step .out { opacity: .7; font-size: 11px; }
  .step .out { display: block; padding-left: 14px; white-space: pre-wrap; }
  .step .took { opacity: .5; font-size: 10px; }
  .step.failed .out { color: var(--vscode-editorError-foreground, #f85149); opacity: .95; }
  /* rendered markdown */
  .md { white-space: normal; }
  .md .para { margin: 0 0 8px 0; white-space: pre-wrap; }
  .md .h { font-weight: 700; margin: 10px 0 4px 0; }
  .md .li { margin: 0 0 3px 0; padding-left: 14px; white-space: pre-wrap; }
  .md .ic { font-family: var(--vscode-editor-font-family); background: var(--vscode-textCodeBlock-background); padding: 0 3px; border-radius: 2px; }
  .md .b { font-weight: 700; }
  .block { position: relative; margin: 0 0 8px 0; }
  .block pre { margin: 0; padding: 8px 8px 8px 10px; overflow-x: auto; border-radius: 3px; font-family: var(--vscode-editor-font-family); font-size: 12px; background: var(--vscode-textCodeBlock-background); }
  .block .copy { position: absolute; top: 4px; right: 4px; font-size: 10px; padding: 1px 6px; }
  footer { padding: 8px 10px; border-top: 1px solid var(--vscode-panel-border); position: relative; }
  textarea { width: 100%; box-sizing: border-box; resize: vertical; min-height: 52px; }
  .hint { font-size: 10px; opacity: .6; margin-top: 4px; }
  .empty { opacity: .6; font-size: 12px; }
  #mentions { position: absolute; bottom: 92px; left: 10px; right: 10px; max-height: 160px; overflow-y: auto;
    background: var(--vscode-editorSuggestWidget-background, var(--vscode-input-background));
    border: 1px solid var(--vscode-panel-border); border-radius: 3px; display: none; z-index: 5; }
  #mentions .item { padding: 3px 8px; font-size: 11px; cursor: pointer; font-family: var(--vscode-editor-font-family); }
  #mentions .item.on { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); }
</style>
</head>
<body>
<header>
  <div class="row">
    <select id="mode" title="Agent mode">
      <option value="auto">Auto (DAISY decides)</option>
      <option value="plan">Plan (read-only)</option>
      <option value="build">Build (can edit)</option>
    </select>
    <button id="stop" class="secondary" disabled title="Stop the current request">Stop</button>
  </div>
  <div class="row">
    <select id="model" title="Model"><option value="">(auto)</option></select>
    <button id="refresh" class="secondary" title="Refresh connection">↻</button>
  </div>
  <div class="row" id="rootrow" style="display:none">
    <select id="root" title="Workspace folder"></select>
  </div>
  <div class="meta">
    <span id="workspace">—</span>
    <span><span id="dot" class="dot"></span><span id="conn">checking…</span></span>
  </div>
</header>

<div id="log"><div class="empty">Ask DAISY about this project. Plan mode reads only; Build mode asks before every change. Type @ to attach a file.</div></div>

<footer>
  <div id="mentions"></div>
  <textarea id="input" rows="2" maxlength="200000" placeholder="Ask DAISY… (Enter to send, Shift+Enter for newline, @ to attach a file)"></textarea>
  <div class="row" style="margin-top:6px">
    <button id="send">Send</button>
    <button id="clear" class="secondary" title="Clear this conversation">Clear</button>
    <button id="index" class="secondary" title="Build the code index">Index</button>
    <button id="undo" class="secondary" title="Undo DAISY's last change">Undo</button>
  </div>
  <div class="hint">Every file edit, command and commit needs your approval.</div>
</footer>

<script nonce="${nonce}">
(function () {
  var vscode = acquireVsCodeApi();
  var log = document.getElementById('log');
  var input = document.getElementById('input');
  var send = document.getElementById('send');
  var stop = document.getElementById('stop');
  var modeSel = document.getElementById('mode');
  var modelSel = document.getElementById('model');
  var rootSel = document.getElementById('root');
  var rootRow = document.getElementById('rootrow');
  var refresh = document.getElementById('refresh');
  var clearBtn = document.getElementById('clear');
  var indexBtn = document.getElementById('index');
  var undoBtn = document.getElementById('undo');
  var mentions = document.getElementById('mentions');
  var dot = document.getElementById('dot');
  var conn = document.getElementById('conn');
  var workspace = document.getElementById('workspace');

  var current = null;          // assistant bubble being streamed into
  var currentText = '';        // its raw text, re-rendered as markdown at the end
  var steps = {};              // step id -> row element
  var files = [];              // project files, for @-mentions
  var history = [];            // replayable transcript, persisted by VS Code
  var restoring = false;

  /* ------------------------------------------------------------- state */

  function save() {
    if (!vscode.setState) return;
    try { vscode.setState({ history: history.slice(-400) }); } catch (e) { /* state is best effort */ }
  }

  function record(entry) {
    if (restoring) return;
    history.push(entry);
    save();
  }

  /* ---------------------------------------------------------- rendering */

  function clearEmpty() {
    var empty = log.querySelector('.empty');
    if (empty && empty.remove) empty.remove();
  }

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function add(cls, text) {
    clearEmpty();
    var node = el('div', 'msg ' + cls, text);
    log.appendChild(node);
    log.scrollTop = log.scrollHeight;
    return node;
  }

  /**
   * Markdown, built as DOM nodes with textContent only — never innerHTML, so a
   * model that emits markup cannot inject anything into the panel.
   */
  function renderMarkdown(host, text) {
    host.textContent = '';
    host.className = 'msg assistant md';
    var lines = String(text).split('\\n');
    var i = 0;
    var para = [];

    function flush() {
      if (!para.length) return;
      var block = el('div', 'para');
      inline(block, para.join('\\n'));
      host.appendChild(block);
      para = [];
    }

    while (i < lines.length) {
      var line = lines[i];
      var fence = /^\\s*\`\`\`(\\w*)\\s*$/.exec(line);
      if (fence) {
        flush();
        var code = [];
        i++;
        while (i < lines.length && !/^\\s*\`\`\`\\s*$/.test(lines[i])) { code.push(lines[i]); i++; }
        i++;
        var wrap = el('div', 'block');
        var pre = el('pre', null, code.join('\\n'));
        var copy = el('button', 'copy secondary', 'Copy');
        copy.addEventListener('click', function (payload) {
          return function () { vscode.postMessage({ type: 'copy', text: payload }); };
        }(code.join('\\n')));
        wrap.appendChild(pre);
        wrap.appendChild(copy);
        host.appendChild(wrap);
        continue;
      }
      var heading = /^\\s*(#{1,4})\\s+(.*)$/.exec(line);
      if (heading) { flush(); host.appendChild(el('div', 'h', heading[2])); i++; continue; }
      var bullet = /^\\s*(?:[-*]|\\d+\\.)\\s+(.*)$/.exec(line);
      if (bullet) {
        flush();
        var li = el('div', 'li');
        inline(li, '• ' + bullet[1]);
        host.appendChild(li);
        i++;
        continue;
      }
      if (!line.trim()) { flush(); i++; continue; }
      para.push(line);
      i++;
    }
    flush();
  }

  /** Inline code and bold, as spans. Everything else stays literal text. */
  function inline(host, text) {
    var parts = String(text).split(/(\`[^\`]+\`|\\*\\*[^*]+\\*\\*)/);
    for (var n = 0; n < parts.length; n++) {
      var part = parts[n];
      if (!part) continue;
      if (part.length > 2 && part.charAt(0) === '\`' && part.charAt(part.length - 1) === '\`') {
        host.appendChild(el('span', 'ic', part.slice(1, -1)));
      } else if (part.length > 4 && part.slice(0, 2) === '**' && part.slice(-2) === '**') {
        host.appendChild(el('span', 'b', part.slice(2, -2)));
      } else {
        host.appendChild(el('span', null, part));
      }
    }
  }

  var MARKS = { running: '▸', done: '✓', failed: '✗', skipped: '–' };

  /** One live row per step: created on "running", updated when it finishes. */
  function renderStep(step) {
    var row = steps[step.id];
    if (!row) {
      clearEmpty();
      row = el('div', 'msg step running');
      log.appendChild(row);
      steps[step.id] = row;
    }
    row.textContent = '';
    row.className = 'msg step ' + step.status;
    row.appendChild(el('span', 'mark', MARKS[step.status] || '·'));
    row.appendChild(el('span', 'head', step.id + '. ' + step.title));
    if (step.detail) row.appendChild(el('span', 'why', '  — ' + step.detail));
    if (step.result) row.appendChild(el('span', 'out', (step.status === 'failed' ? '' : '') + step.result));
    if (step.ms !== undefined && step.ms > 400) {
      row.appendChild(el('span', 'took', '  ' + (step.ms < 1000 ? step.ms + 'ms' : (step.ms / 1000).toFixed(1) + 's')));
    }
    log.scrollTop = log.scrollHeight;
    current = null;
  }

  function finishBubble() {
    if (current && currentText) renderMarkdown(current, currentText);
    current = null;
    currentText = '';
  }

  /* ------------------------------------------------------------ @-files */

  var mentionActive = false;
  var mentionIndex = 0;
  var mentionMatches = [];

  function hideMentions() {
    mentionActive = false;
    mentionMatches = [];
    if (mentions && mentions.style) mentions.style.display = 'none';
  }

  function mentionQuery() {
    var value = input.value || '';
    var at = value.lastIndexOf('@');
    if (at < 0) return null;
    var after = value.slice(at + 1);
    if (/\\s/.test(after)) return null;
    return { at: at, term: after.toLowerCase() };
  }

  function showMentions() {
    if (!mentions) return;
    var query = mentionQuery();
    if (!query) return hideMentions();
    mentionMatches = [];
    for (var i = 0; i < files.length && mentionMatches.length < 8; i++) {
      if (files[i].toLowerCase().indexOf(query.term) >= 0) mentionMatches.push(files[i]);
    }
    if (!mentionMatches.length) return hideMentions();
    mentionActive = true;
    mentionIndex = 0;
    paintMentions();
    if (mentions.style) mentions.style.display = 'block';
  }

  function paintMentions() {
    if (!mentions) return;
    mentions.textContent = '';
    for (var i = 0; i < mentionMatches.length; i++) {
      var item = el('div', 'item' + (i === mentionIndex ? ' on' : ''), mentionMatches[i]);
      item.addEventListener('click', function (file) {
        return function () { applyMention(file); };
      }(mentionMatches[i]));
      mentions.appendChild(item);
    }
  }

  function applyMention(file) {
    var query = mentionQuery();
    if (query) input.value = (input.value || '').slice(0, query.at) + '@' + file + ' ';
    hideMentions();
  }

  /* ------------------------------------------------------------- events */

  function submit() {
    var text = (input.value || '').trim();
    if (!text) return;
    input.value = '';
    hideMentions();
    vscode.postMessage({ type: 'ask', text: text });
  }

  send.addEventListener('click', submit);
  input.addEventListener('keydown', function (e) {
    if (mentionActive && mentionMatches.length) {
      if (e.key === 'ArrowDown') { e.preventDefault(); mentionIndex = (mentionIndex + 1) % mentionMatches.length; paintMentions(); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); mentionIndex = (mentionIndex + mentionMatches.length - 1) % mentionMatches.length; paintMentions(); return; }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) { e.preventDefault(); applyMention(mentionMatches[mentionIndex]); return; }
      if (e.key === 'Escape') { hideMentions(); return; }
    }
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); }
  });
  input.addEventListener('input', function () { showMentions(); });
  stop.addEventListener('click', function () { vscode.postMessage({ type: 'stop' }); });
  refresh.addEventListener('click', function () { vscode.postMessage({ type: 'refresh' }); });
  if (clearBtn) clearBtn.addEventListener('click', function () { vscode.postMessage({ type: 'clear' }); });
  if (indexBtn) indexBtn.addEventListener('click', function () { vscode.postMessage({ type: 'index' }); });
  if (undoBtn) undoBtn.addEventListener('click', function () { vscode.postMessage({ type: 'undo' }); });
  modeSel.addEventListener('change', function () { vscode.postMessage({ type: 'mode', mode: modeSel.value }); });
  modelSel.addEventListener('change', function () { vscode.postMessage({ type: 'model', model: modelSel.value }); });
  if (rootSel) rootSel.addEventListener('change', function () { vscode.postMessage({ type: 'root', root: rootSel.value }); });

  function handle(m) {
    switch (m.type) {
      case 'status':
        workspace.textContent = m.workspace || '—';
        dot.className = 'dot ' + (m.connected ? 'on' : 'off');
        conn.textContent = m.connected ? 'Ollama connected' : (m.error || 'Ollama offline');
        modeSel.value = m.mode || 'plan';
        files = m.files || [];
        var selected = m.model || '';
        modelSel.textContent = '';
        var auto = document.createElement('option');
        auto.value = '';
        auto.textContent = selected ? 'auto · ' + selected : 'auto';
        modelSel.appendChild(auto);
        (m.models || []).forEach(function (name) {
          var opt = document.createElement('option');
          opt.value = name; opt.textContent = name;
          modelSel.appendChild(opt);
        });
        if (rootSel && rootRow) {
          var roots = m.roots || [];
          if (roots.length > 1) {
            if (rootRow.style) rootRow.style.display = 'flex';
            rootSel.textContent = '';
            roots.forEach(function (r) {
              var opt = document.createElement('option');
              opt.value = r; opt.textContent = r.split(/[\\\\/]/).pop() || r;
              rootSel.appendChild(opt);
            });
            rootSel.value = m.root || roots[0];
          } else if (rootRow.style) {
            rootRow.style.display = 'none';
          }
        }
        break;
      case 'user':
        finishBubble();
        add('user', m.text);
        record(m);
        break;
      case 'start':
        current = null;
        currentText = '';
        break;
      case 'token':
        if (!current) { current = add('assistant', ''); currentText = ''; }
        current.insertAdjacentText('beforeend', m.text);
        currentText += m.text;
        log.scrollTop = log.scrollHeight;
        break;
      case 'step':
        finishBubble();
        renderStep(m.step);
        record(m);
        break;
      case 'tool':
        finishBubble();
        add('tool', '· ' + m.text);
        break;
      case 'notice':
        finishBubble();
        add('notice', '! ' + m.text);
        record(m);
        break;
      case 'end':
        if (currentText) record({ type: 'assistant', text: currentText });
        finishBubble();
        if (m.summary) add('summary', m.summary + ' — review the Git diff before committing.');
        else if (m.detail) add('summary', m.detail);
        if (m.summary || m.detail) record({ type: 'summary', text: m.summary ? m.summary + ' — review the Git diff before committing.' : m.detail });
        steps = {};
        break;
      case 'cleared':
        log.textContent = '';
        history = [];
        steps = {};
        current = null;
        currentText = '';
        save();
        log.appendChild(el('div', 'empty', 'Conversation cleared.'));
        break;
      case 'busy':
        send.disabled = m.value;
        stop.disabled = !m.value;
        modeSel.disabled = m.value;
        modelSel.disabled = m.value;
        refresh.disabled = m.value;
        input.disabled = m.value;
        break;
    }
  }

  window.addEventListener('message', function (event) { handle(event.data); });

  /* Replay the transcript VS Code kept from the last time the panel was open. */
  (function restore() {
    if (!vscode.getState) return;
    var state = null;
    try { state = vscode.getState(); } catch (e) { state = null; }
    if (!state || !state.history || !state.history.length) return;
    restoring = true;
    history = state.history;
    for (var i = 0; i < history.length; i++) {
      var entry = history[i];
      if (entry.type === 'assistant') { var bubble = add('assistant', ''); renderMarkdown(bubble, entry.text); }
      else if (entry.type === 'summary') add('summary', entry.text);
      else handle(entry);
    }
    steps = {};
    restoring = false;
  }());

  vscode.postMessage({ type: 'ready' });
}());
</script>
</body>
</html>`;
  }
}
