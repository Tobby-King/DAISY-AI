import * as vscode from 'vscode';
import { checkpointWarning } from '../core/git';
import { OllamaClient } from '../core/ollama';
import { Mode, ToolCall } from '../core/types';
import { getAgent, readConfig, workspaceRoot } from './extension';

export class DaisyChatViewProvider implements vscode.WebviewViewProvider {
  static readonly viewType = 'daisy.chatView';

  private view?: vscode.WebviewView;
  private mode: Mode = 'plan';
  private modelOverride?: string;
  private controller?: AbortController;
  private activeRun?: Promise<void>;
  private requestSequence = 0;
  private ready: Promise<void>;
  private markReady!: () => void;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly output: vscode.OutputChannel,
  ) {
    this.ready = new Promise<void>((resolve) => (this.markReady = resolve));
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
        case 'ask':
          await this.ask(String(msg.text ?? ''), this.mode);
          break;
        case 'mode':
          this.mode = msg.mode === 'build' ? 'build' : 'plan';
          this.modelOverride = undefined;
          await this.refreshStatus();
          break;
        case 'model':
          this.modelOverride = msg.model || undefined;
          break;
        case 'stop':
          this.controller?.abort();
          this.post({ type: 'notice', text: 'Stopping…' });
          break;
        case 'refresh':
          await this.refreshStatus();
          break;
      }
    });

    view.onDidDispose(() => {
      this.view = undefined;
      this.ready = new Promise<void>((resolve) => (this.markReady = resolve));
    });
  }

  private post(message: unknown): void {
    this.view?.webview.postMessage(message);
  }

  /** Sends the header state: workspace, Ollama status, models, mode. */
  async refreshStatus(): Promise<void> {
    const root = workspaceRoot();
    const config = readConfig();
    const client = new OllamaClient(config.ollamaHost);
    const running = await client.isRunning();
    const models = running ? await client.listModels() : undefined;

    let active = this.modelOverride ?? '';
    if (!active) {
      const agent = getAgent();
      if (agent) active = await agent.resolveModel(this.mode).catch(() => '');
    }

    this.post({
      type: 'status',
      workspace: root ? root.split(/[\\/]/).pop() : 'no folder open',
      host: client.host,
      connected: running,
      error: running ? undefined : `Cannot reach Ollama at ${client.host}`,
      models: models?.success ? models.data!.map((m) => m.name) : [],
      model: active,
      mode: this.mode,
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

    if (mode !== this.mode) {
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

    const controller = new AbortController();
    this.controller = controller;

    this.post({ type: 'user', text });
    this.post({ type: 'busy', value: true });
    this.post({ type: 'start' });

    try {
      const result = await agent.run(
        text,
        { mode, model: this.modelOverride, signal: controller.signal },
        {
          onToken: (token) => this.post({ type: 'token', text: token }),
          onNotice: (notice) => this.post({ type: 'notice', text: notice }),
          onToolStart: (call: ToolCall) => {
            const detail =
              (call.args.path as string) ||
              (call.args.query as string) ||
              (call.args.command as string) ||
              (call.args.glob as string) ||
              '';
            this.output.appendLine(`tool ${call.tool} ${detail}`);
            this.post({ type: 'tool', text: `${call.tool}${detail ? ` · ${detail}` : ''}` });
          },
          onToolEnd: (call, res) => {
            if (!res.success) this.post({ type: 'notice', text: `${call.tool}: ${res.error}` });
          },
        },
      );

      const summary = result.changedFiles.length
        ? `Changed ${result.changedFiles.length} file(s): ` +
          result.changedFiles.map((f) => vscode.workspace.asRelativePath(f)).join(', ')
        : '';
      this.post({ type: 'end', summary, model: result.model });
      if (result.changedFiles.length) agent.invalidateProject();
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
  footer { padding: 8px 10px; border-top: 1px solid var(--vscode-panel-border); }
  textarea { width: 100%; box-sizing: border-box; resize: vertical; min-height: 52px; }
  .hint { font-size: 10px; opacity: .6; margin-top: 4px; }
  .empty { opacity: .6; font-size: 12px; }
</style>
</head>
<body>
<header>
  <div class="row">
    <select id="mode" title="Agent mode">
      <option value="plan">Plan (read-only)</option>
      <option value="build">Build (can edit)</option>
    </select>
    <button id="stop" class="secondary" disabled title="Stop the current request">Stop</button>
  </div>
  <div class="row">
    <select id="model" title="Model"><option value="">(auto)</option></select>
    <button id="refresh" class="secondary" title="Refresh connection">↻</button>
  </div>
  <div class="meta">
    <span id="workspace">—</span>
    <span><span id="dot" class="dot"></span><span id="conn">checking…</span></span>
  </div>
</header>

<div id="log"><div class="empty">Ask DAISY about this project. Plan mode reads only; Build mode asks before every change.</div></div>

<footer>
  <textarea id="input" rows="2" placeholder="Ask DAISY… (Enter to send, Shift+Enter for newline)"></textarea>
  <div class="row" style="margin-top:6px">
    <button id="send">Send</button>
  </div>
  <div class="hint">Every file edit and command needs your approval.</div>
</footer>

<script nonce="${nonce}">
(function () {
  const vscode = acquireVsCodeApi();
  const log = document.getElementById('log');
  const input = document.getElementById('input');
  const send = document.getElementById('send');
  const stop = document.getElementById('stop');
  const modeSel = document.getElementById('mode');
  const modelSel = document.getElementById('model');
  const refresh = document.getElementById('refresh');
  const dot = document.getElementById('dot');
  const conn = document.getElementById('conn');
  const workspace = document.getElementById('workspace');
  let current = null;

  function clearEmpty() {
    const empty = log.querySelector('.empty');
    if (empty) empty.remove();
  }

  function add(cls, text) {
    clearEmpty();
    const el = document.createElement('div');
    el.className = 'msg ' + cls;
    el.textContent = text;
    log.appendChild(el);
    log.scrollTop = log.scrollHeight;
    return el;
  }

  function submit() {
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    vscode.postMessage({ type: 'ask', text: text });
  }

  send.addEventListener('click', submit);
  input.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); }
  });
  stop.addEventListener('click', function () { vscode.postMessage({ type: 'stop' }); });
  refresh.addEventListener('click', function () { vscode.postMessage({ type: 'refresh' }); });
  modeSel.addEventListener('change', function () { vscode.postMessage({ type: 'mode', mode: modeSel.value }); });
  modelSel.addEventListener('change', function () { vscode.postMessage({ type: 'model', model: modelSel.value }); });

  window.addEventListener('message', function (event) {
    const m = event.data;
    switch (m.type) {
      case 'status':
        workspace.textContent = m.workspace || '—';
        dot.className = 'dot ' + (m.connected ? 'on' : 'off');
        conn.textContent = m.connected ? 'Ollama connected' : (m.error || 'Ollama offline');
        modeSel.value = m.mode || 'plan';
        var selected = m.model || '';
        modelSel.innerHTML = '';
        var auto = document.createElement('option');
        auto.value = '';
        auto.textContent = selected ? 'auto · ' + selected : 'auto';
        modelSel.appendChild(auto);
        (m.models || []).forEach(function (name) {
          var opt = document.createElement('option');
          opt.value = name; opt.textContent = name;
          modelSel.appendChild(opt);
        });
        break;
      case 'user':
        add('user', m.text);
        current = null;
        break;
      case 'start':
        current = null;
        break;
      case 'token':
        if (!current) current = add('assistant', '');
        current.textContent += m.text;
        log.scrollTop = log.scrollHeight;
        break;
      case 'tool':
        add('tool', '· ' + m.text);
        current = null;
        break;
      case 'notice':
        add('notice', '! ' + m.text);
        current = null;
        break;
      case 'end':
        if (m.summary) add('summary', m.summary + ' — review the Git diff before committing.');
        current = null;
        break;
      case 'busy':
        send.disabled = m.value;
        stop.disabled = !m.value;
        break;
    }
  });

  vscode.postMessage({ type: 'ready' });
}());
</script>
</body>
</html>`;
  }
}
