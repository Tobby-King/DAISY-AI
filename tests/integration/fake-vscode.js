'use strict';
/**
 * A stand-in for the `vscode` module, complete enough to run DAISY's compiled
 * extension outside VS Code. Everything the extension does is recorded on
 * `hooks` so tests can assert on it, and every user-facing prompt reads its
 * answer from a queue the test controls.
 */
const path = require('path');

const hooks = {
  commands: new Map(),
  outputLines: [],
  messages: [],        // {kind, text, detail, modal, items}
  quickPicks: [],      // {title, placeHolder, items}
  inputBoxes: [],
  terminals: [],
  terminalWrites: [],  // {terminal, text}
  diffCalls: [],       // {left, right, title}
  openedDocs: [],      // {content, language}
  shownDocs: [],
  contentProviders: new Map(),
  externalOpens: [],
  configUpdates: [],   // {key, value, target}
  // Queued answers the fake dialogs return, FIFO.
  answers: { message: [], quickPick: [], inputBox: [] },
  config: {},
  workspaceFolder: undefined,
  activeTextEditor: undefined,
  configListeners: [],
  textDocuments: [],   // open editors; set isDirty to exercise the unsaved guard
  saved: [],           // paths saved via doc.save()
  statusBarItems: [],  // items created by the inline-completion provider
  inlineProviders: [], // {selector, provider}
  clipboard: [],       // text written by the panel's copy button
  progressRuns: [],    // {title, cancellable}
  workspaceFolders: undefined, // set for multi-root tests; falls back to workspaceFolder
};

function reset(workspaceFolder, config) {
  hooks.commands.clear();
  hooks.outputLines.length = 0;
  hooks.messages.length = 0;
  hooks.quickPicks.length = 0;
  hooks.inputBoxes.length = 0;
  hooks.terminals.length = 0;
  hooks.terminalWrites.length = 0;
  hooks.diffCalls.length = 0;
  hooks.openedDocs.length = 0;
  hooks.shownDocs.length = 0;
  hooks.contentProviders.clear();
  hooks.externalOpens.length = 0;
  hooks.configUpdates.length = 0;
  hooks.answers.message.length = 0;
  hooks.answers.quickPick.length = 0;
  hooks.answers.inputBox.length = 0;
  hooks.configListeners.length = 0;
  hooks.textDocuments.length = 0;
  hooks.saved.length = 0;
  hooks.statusBarItems.length = 0;
  hooks.inlineProviders.length = 0;
  hooks.clipboard.length = 0;
  hooks.progressRuns.length = 0;
  hooks.config = Object.assign({}, config);
  hooks.workspaceFolder = workspaceFolder;
  hooks.workspaceFolders = undefined;
  hooks.activeTextEditor = undefined;
}

const disposable = () => ({ dispose() {} });

/* ------------------------------------------------------------------- Uri */

class Uri {
  constructor(scheme, fsPath, p) {
    this.scheme = scheme;
    this.path = p !== undefined ? p : fsPath;
    this.fsPath = fsPath;
  }
  static file(p) {
    return new Uri('file', p, p);
  }
  static from(parts) {
    return new Uri(parts.scheme, parts.path, parts.path);
  }
  static parse(s) {
    const m = /^([a-z-]+):(.*)$/i.exec(s);
    return m ? new Uri(m[1], m[2], m[2]) : new Uri('file', s, s);
  }
  toString() {
    return `${this.scheme}:${this.path}`;
  }
}

/* ---------------------------------------------------------- EventEmitter */

class EventEmitter {
  constructor() {
    this.listeners = [];
    this.event = (fn) => {
      this.listeners.push(fn);
      return disposable();
    };
  }
  fire(value) {
    for (const fn of this.listeners) fn(value);
  }
  dispose() {
    this.listeners.length = 0;
  }
}

/* --------------------------------------------------------------- dialogs */

function nextAnswer(kind, record) {
  const queue = hooks.answers[kind];
  const answer = queue.length ? queue.shift() : undefined;
  return typeof answer === 'function' ? answer(record) : answer;
}

function messageFn(kind) {
  return async function (text, ...rest) {
    let options = {};
    let items = rest;
    if (rest.length && typeof rest[0] === 'object' && rest[0] !== null && !Array.isArray(rest[0])) {
      options = rest[0];
      items = rest.slice(1);
    }
    const record = { kind, text, detail: options.detail, modal: !!options.modal, items };
    hooks.messages.push(record);
    return nextAnswer('message', record);
  };
}

/* -------------------------------------------------------------- terminal */

class Terminal {
  constructor(opts) {
    this.name = opts.name;
    this.cwd = opts.cwd;
    this.shown = false;
  }
  show() {
    this.shown = true;
  }
  sendText(text) {
    hooks.terminalWrites.push({ terminal: this.name, text });
  }
  dispose() {}
}

/* -------------------------------------------------------------- commands */

const commands = {
  registerCommand(id, handler) {
    hooks.commands.set(id, handler);
    return disposable();
  },
  async executeCommand(id, ...args) {
    if (id === 'vscode.diff') {
      hooks.diffCalls.push({ left: args[0], right: args[1], title: args[2] });
      return undefined;
    }
    if (id.endsWith('.focus')) return undefined; // view focus is a no-op here
    const handler = hooks.commands.get(id);
    if (!handler) throw new Error(`Fake vscode: no command registered for "${id}"`);
    return handler(...args);
  },
};

/* ------------------------------------------------------------- workspace */

const workspace = {
  get textDocuments() {
    return hooks.textDocuments;
  },
  get workspaceFolders() {
    if (hooks.workspaceFolders) {
      return hooks.workspaceFolders.map((folder, index) => ({
        uri: Uri.file(folder),
        name: path.basename(folder),
        index,
      }));
    }
    return hooks.workspaceFolder
      ? [{ uri: Uri.file(hooks.workspaceFolder), name: path.basename(hooks.workspaceFolder), index: 0 }]
      : undefined;
  },
  /** Returns the folder containing `uri`, mirroring VS Code's multi-root lookup. */
  getWorkspaceFolder(uri) {
    const folders = workspace.workspaceFolders || [];
    const target = typeof uri === 'string' ? uri : uri && uri.fsPath;
    if (!target) return undefined;
    return folders.find((f) => target === f.uri.fsPath || target.startsWith(f.uri.fsPath + path.sep));
  },
  getConfiguration(section) {
    return {
      get(key, fallback) {
        const full = `${section}.${key}`;
        return Object.prototype.hasOwnProperty.call(hooks.config, full) ? hooks.config[full] : fallback;
      },
      async update(key, value, target) {
        hooks.config[`${section}.${key}`] = value;
        hooks.configUpdates.push({ key, value, target });
        const event = { affectsConfiguration: (s) => `${section}.${key}`.startsWith(s) };
        for (const fn of hooks.configListeners) await fn(event);
      },
    };
  },
  asRelativePath(target) {
    const p = typeof target === 'string' ? target : target.fsPath;
    return hooks.workspaceFolder && p.startsWith(hooks.workspaceFolder)
      ? path.relative(hooks.workspaceFolder, p)
      : p;
  },
  async openTextDocument(opts) {
    const doc = {
      getText: () => opts.content,
      languageId: opts.language,
      uri: Uri.parse(`untitled:doc-${hooks.openedDocs.length}`),
    };
    hooks.openedDocs.push({ content: opts.content, language: opts.language });
    return doc;
  },
  async showTextDocument(doc) {
    hooks.shownDocs.push(doc);
  },
  registerTextDocumentContentProvider(scheme, provider) {
    hooks.contentProviders.set(scheme, provider);
    return disposable();
  },
  onDidChangeConfiguration(fn) {
    hooks.configListeners.push(fn);
    return disposable();
  },
  onDidCreateFiles() { return disposable(); },
  onDidDeleteFiles() { return disposable(); },
  onDidRenameFiles() { return disposable(); },
  onDidSaveTextDocument() { return disposable(); },
  onDidCloseTextDocument() { return disposable(); },
  onDidChangeWorkspaceFolders() { return disposable(); },
};

/* ---------------------------------------------------------------- window */

const window = {
  get activeTextEditor() {
    return hooks.activeTextEditor;
  },
  get terminals() {
    return hooks.terminals;
  },
  createOutputChannel(name) {
    return {
      name,
      appendLine: (line) => hooks.outputLines.push(line),
      append: (line) => hooks.outputLines.push(line),
      show() {},
      dispose() {},
    };
  },
  registerWebviewViewProvider(id, provider) {
    hooks.webviewProvider = { id, provider };
    return disposable();
  },
  createTerminal(opts) {
    const terminal = new Terminal(opts);
    hooks.terminals.push(terminal);
    return terminal;
  },
  async showTextDocument(doc) {
    hooks.shownDocs.push(doc);
    return { document: doc };
  },
  showErrorMessage: messageFn('error'),
  showWarningMessage: messageFn('warning'),
  showInformationMessage: messageFn('info'),
  async showQuickPick(items, options) {
    const resolved = await items;
    const record = { title: options && options.title, placeHolder: options && options.placeHolder, items: resolved };
    hooks.quickPicks.push(record);
    return nextAnswer('quickPick', record);
  },
  async showInputBox(options) {
    hooks.inputBoxes.push(options || {});
    return nextAnswer('inputBox', options || {});
  },
  createStatusBarItem(alignment, priority) {
    const item = {
      alignment,
      priority,
      text: '',
      tooltip: '',
      command: '',
      shown: false,
      show() { item.shown = true; },
      hide() { item.shown = false; },
      dispose() {},
    };
    hooks.statusBarItems.push(item);
    return item;
  },
  /** Runs the task straight through; progress and cancellation are recorded only. */
  async withProgress(options, task) {
    hooks.progressRuns.push({ title: options && options.title, cancellable: !!(options && options.cancellable) });
    const token = { isCancellationRequested: false, onCancellationRequested() { return disposable(); } };
    return task({ report() {} }, token);
  },
};

/* ------------------------------------------------------------- languages */

const languages = {
  registerInlineCompletionItemProvider(selector, provider) {
    hooks.inlineProviders.push({ selector, provider });
    return disposable();
  },
};

/** An open editor document, as `workspace.textDocuments` would report it. */
function openDocument(fsPath, { dirty = false } = {}) {
  const doc = {
    uri: Uri.file(fsPath),
    isDirty: dirty,
    async save() {
      doc.isDirty = false;
      hooks.saved.push(fsPath);
      return true;
    },
  };
  hooks.textDocuments.push(doc);
  return doc;
}

module.exports = {
  hooks,
  reset,
  openDocument,
  Uri,
  EventEmitter,
  commands,
  workspace,
  window,
  languages,
  env: {
    async openExternal(uri) {
      hooks.externalOpens.push(uri.toString());
      return true;
    },
    clipboard: {
      async writeText(text) {
        hooks.clipboard.push(text);
      },
    },
  },
  ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
  Disposable: { from: () => disposable() },
  ViewColumn: { One: 1, Two: 2 },
  StatusBarAlignment: { Left: 1, Right: 2 },
  ProgressLocation: { SourceControl: 1, Window: 10, Notification: 15 },
  Position: class Position {
    constructor(line, character) {
      this.line = line;
      this.character = character;
    }
  },
  Range: class Range {
    constructor(start, end) {
      this.start = start;
      this.end = end;
    }
  },
  InlineCompletionItem: class InlineCompletionItem {
    constructor(insertText, range) {
      this.insertText = insertText;
      this.range = range;
    }
  },
};
