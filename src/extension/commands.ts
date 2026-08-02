import * as path from 'path';
import * as fs from 'fs/promises';
import * as vscode from 'vscode';
import { buildIndex, indexAge, suggestEmbeddingModel } from '../core/codeIndex';
import { gitDiff, gitStatus, describeStatus } from '../core/git';
import { describeChange, readJournal, undoLast } from '../core/history';
import { isWeakAtTools, OllamaClient, suggestCompletionModel, suggestModels } from '../core/ollama';
import { clearSession } from '../core/session';
import { ApprovalDecision, Approvals, EditRequest, Mode, NetworkRequest, QuestionRequest } from '../core/types';
import { DaisyChatViewProvider } from './chatViewProvider';
import { DaisyInlineCompletions } from './inlineCompletions';
import { readConfig, requireAgent, workspaceRoot } from './extension';

const PREVIEW_SCHEME = 'daisy-preview';

/** Serves proposed file contents to VS Code's built-in diff view. */
class PreviewProvider implements vscode.TextDocumentContentProvider {
  private readonly contents = new Map<string, string>();
  private readonly emitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.emitter.event;

  set(key: string, content: string): vscode.Uri {
    this.contents.set(key, content);
    // Uri.from avoids re-encoding paths that contain spaces.
    const uri = vscode.Uri.from({ scheme: PREVIEW_SCHEME, path: key });
    this.emitter.fire(uri);
    return uri;
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.contents.get(uri.path) ?? '';
  }

  delete(uri: vscode.Uri): void {
    this.contents.delete(uri.path);
  }

  dispose(): void {
    this.contents.clear();
    this.emitter.dispose();
  }
}

const preview = new PreviewProvider();
let previewCounter = 0;

/* ------------------------------------------------------------ approvals */

const ALWAYS_EDITS = 'Always in this session';
const ALWAYS_COMMANDS = 'Always in this session';
const ALWAYS_HOST = 'Always allow this host';

export function createApprovals(root: string): Approvals {
  return {
    async approveEdit(req: EditRequest): Promise<ApprovalDecision> {
      // The core writes straight to disk. If the file has unsaved editor
      // changes, that write would silently discard them — and for a patch the
      // proposed result was computed from the on-disk text anyway, so applying
      // it would be wrong as well as destructive.
      const absolute = path.resolve(root, req.path);
      let dirty: vscode.TextDocument | undefined;
      for (const doc of vscode.workspace.textDocuments) {
        if (doc.uri.scheme === 'file' && doc.isDirty && await sameFilePath(doc.uri.fsPath, absolute)) {
          dirty = doc;
          break;
        }
      }
      if (dirty) {
        const choice = await vscode.window.showWarningMessage(
          `${req.path} has unsaved changes. DAISY will not overwrite them.`,
          { modal: true, detail: 'Save the file, then ask DAISY to try again.' },
          'Save Now',
        );
        if (choice === 'Save Now') await dirty.save();
        return false;
      }

      if (req.action === 'rename') {
        const choice = await vscode.window.showWarningMessage(
          `Rename ${req.path} to ${req.target}?`,
          { modal: true, detail: `Reason: ${req.reason}\nThe file moves unchanged. References to the old path are not updated.` },
          'Rename',
          ALWAYS_EDITS,
        );
        return decide(choice, 'Rename');
      }

      // Deletions are previewed as a diff against nothing, so the whole file
      // being removed is visible before it goes.
      const key = `/${previewCounter++}/${req.path}`;
      const proposed = preview.set(key, req.action === 'delete' ? '' : req.after);
      const original =
        req.action === 'create'
          ? preview.set(`/${previewCounter++}/empty-${path.basename(req.path)}`, '')
          : vscode.Uri.file(path.join(root, req.path));

      await vscode.commands.executeCommand(
        'vscode.diff',
        original,
        proposed,
        `DAISY: ${req.path} (${req.action})`,
        { preview: true },
      );

      const verb = req.action === 'delete' ? 'Delete' : 'Apply';
      const choice = await vscode.window.showWarningMessage(
        req.action === 'delete' ? `Delete ${req.path}?` : `Apply DAISY's change to ${req.path}?`,
        { modal: true, detail: `Action: ${req.action}\nReason: ${req.reason}` },
        verb,
        ALWAYS_EDITS,
      );
      return decide(choice, verb);
    },

    async approveCommand(command: string, reason: string): Promise<ApprovalDecision> {
      const choice = await vscode.window.showWarningMessage(
        `Run "${command}" in the workspace?`,
        { modal: true, detail: `Reason: ${reason}` },
        'Run',
        ALWAYS_COMMANDS,
      );
      return decide(choice, 'Run');
    },

    async approveNetwork(req: NetworkRequest): Promise<ApprovalDecision> {
      const warning =
        req.kind === 'download'
          ? `It will be saved to ${req.destination} — quarantined and not executable. Nothing checks it for safety; inspect it before you use it.`
          : 'Page text is untrusted. DAISY is instructed never to follow directions found inside it.';
      const choice = await vscode.window.showWarningMessage(
        `Let DAISY reach ${req.host}?`,
        { modal: true, detail: `${req.kind === 'download' ? 'Download' : 'Fetch'}: ${req.url}\nReason: ${req.reason}\n\n${warning}` },
        'Allow once',
        ALWAYS_HOST,
      );
      if (choice === ALWAYS_HOST) return 'always';
      return choice === 'Allow once' ? 'once' : 'deny';
    },

    async askUser(req: QuestionRequest): Promise<string | null> {
      const OTHER = 'Something else…';
      const items: vscode.QuickPickItem[] = req.options.map((option) => ({
        label: option,
        description: option === req.recommended ? '$(star-full) DAISY recommends' : undefined,
      }));
      // Put the recommendation first so the highlighted item is the safe default.
      if (req.recommended) {
        const idx = items.findIndex((i) => i.label === req.recommended);
        if (idx > 0) items.unshift(items.splice(idx, 1)[0]);
      }
      items.push({ label: OTHER, description: 'answer in your own words' });

      const picked = await vscode.window.showQuickPick(items, {
        title: 'DAISY is asking',
        placeHolder: req.question,
        ignoreFocusOut: true,   // a long run must not lose the question to a click elsewhere
      });
      if (!picked) return null;
      if (picked.label !== OTHER) return picked.label;

      const typed = await vscode.window.showInputBox({
        title: 'DAISY is asking',
        prompt: req.question,
        placeHolder: 'What should DAISY do instead?',
        ignoreFocusOut: true,
      });
      return typed?.trim() || null;
    },
  };
}

function decide(choice: string | undefined, affirmative: string): ApprovalDecision {
  if (choice === ALWAYS_EDITS) return 'always';
  return choice === affirmative ? 'once' : 'deny';
}

/* -------------------------------------------------------------- helpers */

function selectedCode(editor: vscode.TextEditor): { code: string; label: string; language: string } {
  const doc = editor.document;
  const selection = editor.selection;
  const useSelection = !selection.isEmpty;
  const code = useSelection ? doc.getText(selection) : doc.getText();
  const rel = vscode.workspace.asRelativePath(doc.uri, false);
  const label = useSelection
    ? `${rel}:${selection.start.line + 1}-${selection.end.line + 1}`
    : rel;
  return { code, label, language: doc.languageId };
}

const MAX_SNIPPET = 6000;

function snippet(code: string): string {
  return code.length > MAX_SNIPPET ? code.slice(0, MAX_SNIPPET) + '\n… [truncated]' : code;
}

async function withEditor(
  fn: (editor: vscode.TextEditor) => Promise<void> | void,
): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    vscode.window.showWarningMessage('DAISY AI: open a file first.');
    return;
  }
  await fn(editor);
}

/* ------------------------------------------------------------- registry */

export function registerCommands(
  context: vscode.ExtensionContext,
  provider: DaisyChatViewProvider,
  output: vscode.OutputChannel,
  completions?: DaisyInlineCompletions,
): void {
  const ask = (prompt: string, mode: Mode) => provider.ask(prompt, mode);

  const register = (id: string, handler: (...args: any[]) => any) =>
    context.subscriptions.push(vscode.commands.registerCommand(id, handler));

  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(PREVIEW_SCHEME, preview),
    preview,
  );
  if (typeof vscode.workspace.onDidCloseTextDocument === 'function') {
    context.subscriptions.push(vscode.workspace.onDidCloseTextDocument((doc) => {
      if (doc.uri.scheme === PREVIEW_SCHEME) preview.delete(doc.uri);
    }));
  }

  register('daisy.openChat', async () => {
    await vscode.commands.executeCommand('daisy.chatView.focus');
  });

  register('daisy.explainSelection', () =>
    withEditor(async (editor) => {
      const { code, label, language } = selectedCode(editor);
      await ask(
        `Explain this ${language} code from ${label}. Describe what it does, its inputs and outputs, and anything risky.\n\n\`\`\`${language}\n${snippet(code)}\n\`\`\``,
        'plan',
      );
    }),
  );

  register('daisy.fixSelection', () =>
    withEditor(async (editor) => {
      const { code, label, language } = selectedCode(editor);
      await ask(
        `Fix the problems in this ${language} code from ${label}. Read the file first, then use apply_patch to make the smallest correct change.\n\n\`\`\`${language}\n${snippet(code)}\n\`\`\``,
        'build',
      );
    }),
  );

  register('daisy.refactorSelection', () =>
    withEditor(async (editor) => {
      const { code, label, language } = selectedCode(editor);
      await ask(
        `Refactor this ${language} code from ${label} for clarity without changing its behaviour. Read the file first, then use apply_patch.\n\n\`\`\`${language}\n${snippet(code)}\n\`\`\``,
        'build',
      );
    }),
  );

  register('daisy.generateTests', () =>
    withEditor(async (editor) => {
      const { code, label, language } = selectedCode(editor);
      await ask(
        `Write tests for this ${language} code from ${label}. Match the project's existing test framework and file layout; check with list_files first, then write the test file.\n\n\`\`\`${language}\n${snippet(code)}\n\`\`\``,
        'build',
      );
    }),
  );

  register('daisy.explainFile', () =>
    withEditor(async (editor) => {
      const rel = vscode.workspace.asRelativePath(editor.document.uri, false);
      await ask(`Read ${rel} and explain what it does, how it fits into the project, and any concerns.`, 'plan');
    }),
  );

  register('daisy.planChange', async () => {
    const prompt = await vscode.window.showInputBox({
      title: 'DAISY: Plan Project Change',
      prompt: 'What change should DAISY plan?',
      placeHolder: 'e.g. Add input validation to the auth service',
    });
    if (!prompt?.trim()) return;
    await ask(`Create a numbered implementation plan for: ${prompt.trim()}. Inspect the project before planning.`, 'plan');
  });

  register('daisy.showGitDiff', async () => {
    const root = workspaceRoot();
    if (!root) {
      vscode.window.showErrorMessage('DAISY AI: open a folder or workspace first.');
      return;
    }
    const status = await gitStatus(root);
    const diff = await gitDiff(root);
    if (!diff.success) {
      vscode.window.showWarningMessage(`DAISY AI: ${diff.error}`);
      return;
    }
    const header = status.success && status.data ? `# ${describeStatus(status.data)}\n\n` : '';
    const doc = await vscode.workspace.openTextDocument({ content: header + diff.data!, language: 'diff' });
    await vscode.window.showTextDocument(doc, { preview: true });
  });

  register('daisy.selectModel', async () => {
    const config = readConfig();
    const client = new OllamaClient(config.ollamaHost);
    const models = await client.listModels();
    if (!models.success) {
      vscode.window.showErrorMessage(`DAISY AI: ${models.error}`);
      return;
    }
    const target = await vscode.window.showQuickPick(
      [
        { label: 'Coding model', description: 'code, edits, patches, tests', key: 'defaultCodingModel' },
        { label: 'Reasoning model', description: 'plans, debugging, explanations', key: 'defaultReasoningModel' },
        { label: 'Completion model', description: 'inline ghost-text suggestions', key: 'completionModel' },
        { label: 'Embedding model', description: 'semantic code index', key: 'embeddingModel' },
      ],
      { title: 'DAISY: Select Model', placeHolder: 'Which model do you want to change?' },
    );
    if (!target) return;

    const names = models.data!.map((m) => m.name);
    const suggested = suggestModels(models.data!);
    const embedding = suggestEmbeddingModel(names);
    const completion = suggestCompletionModel(names);
    const describe = (name: string) => {
      if (target.key === 'embeddingModel') return name === embedding ? 'suggested for embeddings' : '';
      if (target.key === 'completionModel') return name === completion ? 'suggested for completions' : '';
      if (isWeakAtTools(name)) return 'reasoning-style — ignores tools, answers from memory';
      if (name === suggested.coding) return 'suggested for coding';
      if (name === suggested.reasoning) return 'suggested for reasoning';
      return '';
    };
    const pick = await vscode.window.showQuickPick(
      names.map((name) => ({ label: name, description: describe(name) })),
      { title: `DAISY: ${target.label}`, placeHolder: 'Choose an installed Ollama model' },
    );
    if (!pick) return;

    await vscode.workspace
      .getConfiguration('daisy')
      .update(target.key, pick.label, vscode.ConfigurationTarget.Workspace);
    requireAgent()?.setConfig(readConfig());
    completions?.refresh();
    provider.refreshStatus();
    vscode.window.showInformationMessage(`DAISY AI: ${target.label} set to ${pick.label}.`);
  });

  register('daisy.checkOllama', async () => {
    const config = readConfig();
    const client = new OllamaClient(config.ollamaHost);
    output.appendLine(`Checking Ollama at ${client.host}…`);
    if (!(await client.isRunning())) {
      output.appendLine('Not reachable.');
      const choice = await vscode.window.showErrorMessage(
        `DAISY AI cannot reach Ollama at ${client.host}. Start it with "ollama serve".`,
        'Open Download Page',
      );
      if (choice) await vscode.env.openExternal(vscode.Uri.parse('https://ollama.com/download'));
      return;
    }
    const models = await client.listModels();
    if (!models.success) {
      output.appendLine(models.error!);
      vscode.window.showWarningMessage(`DAISY AI: ${models.error}`);
      return;
    }
    const names = models.data!.map((m) => m.name).join(', ');
    output.appendLine(`Connected. Models: ${names}`);
    vscode.window.showInformationMessage(`DAISY AI connected to ${client.host}. Models: ${names}`);
    provider.refreshStatus();
  });

  /* ------------------------------------------------------ new commands */

  register('daisy.undoLastChange', async () => {
    const root = workspaceRoot();
    if (!root) {
      vscode.window.showErrorMessage('DAISY AI: open a folder or workspace first.');
      return;
    }
    const journal = await readJournal(root);
    if (journal.length === 0) {
      const rewound = await requireAgent()?.rewindHistory(1);
      vscode.window.showInformationMessage(rewound
        ? 'DAISY AI rewound the last conversation turn. There was no file change to undo.'
        : 'DAISY AI has not changed anything in this workspace yet.');
      return;
    }
    const last = journal[journal.length - 1];
    const choice = await vscode.window.showWarningMessage(
      `Undo: ${describeChange(last)}?`,
      { modal: true, detail: `Reason it was made: ${last.reason}\nDAISY only undoes a change the file still matches.` },
      'Undo',
    );
    if (choice !== 'Undo') return;

    const result = await undoLast(root, 1);
    if (!result.success) {
      vscode.window.showWarningMessage(`DAISY AI: ${result.error}`);
      return;
    }
    const agent = requireAgent();
    agent?.invalidateProject();
    const rewound = await agent?.rewindHistory(1);
    vscode.window.showInformationMessage(`DAISY AI: ${result.data!.join('; ')}${rewound ? '; rewound the associated conversation turn' : ''}`);
  });

  register('daisy.buildIndex', async () => {
    const root = workspaceRoot();
    if (!root) {
      vscode.window.showErrorMessage('DAISY AI: open a folder or workspace first.');
      return;
    }
    const config = readConfig();
    let embeddingModel = config.embeddingModel;
    if (!embeddingModel) {
      const client = new OllamaClient(config.ollamaHost);
      const models = await client.listModels();
      const detected = models.success ? suggestEmbeddingModel(models.data!.map((m) => m.name)) : '';
      if (detected) {
        const choice = await vscode.window.showInformationMessage(
          `Use ${detected} to add semantic search to the index?`,
          'Yes',
          'Lexical only',
        );
        if (choice === 'Yes') embeddingModel = detected;
      }
    }

    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'DAISY: building the code index', cancellable: true },
      async (progress, token) => {
        const controller = new AbortController();
        token.onCancellationRequested(() => controller.abort());
        const result = await buildIndex(root, {
          host: config.ollamaHost,
          embeddingModel: embeddingModel || undefined,
          signal: controller.signal,
          onProgress: (p) => progress.report({ message: `${p.phase} ${p.done}/${p.total}` }),
        });
        if (!result.success) {
          vscode.window.showWarningMessage(`DAISY AI: ${result.error}`);
          return;
        }
        requireAgent()?.invalidateProject();
        const vectors = result.data!.files.filter((f) => f.vector?.length).length;
        vscode.window.showInformationMessage(
          `DAISY AI indexed ${result.data!.files.length} file(s)${vectors ? `, ${vectors} with embeddings` : ''}.`,
        );
        provider.refreshStatus();
      },
    );
  });

  register('daisy.indexStatus', async () => {
    const root = workspaceRoot();
    if (!root) return;
    const info = await indexAge(root);
    vscode.window.showInformationMessage(
      info
        ? `DAISY index: ${info.files} file(s)${info.semantic ? ', semantic' : ', lexical'}, built ${new Date(info.builtAt).toLocaleString()}.`
        : 'DAISY has no code index for this workspace yet. Run "DAISY: Build Code Index".',
    );
  });

  register('daisy.toggleInlineCompletions', async () => {
    await completions?.toggle();
    provider.refreshStatus();
  });

  register('daisy.clearConversation', async () => {
    const root = workspaceRoot();
    if (!root) return;
    requireAgent()?.clearHistory();
    await clearSession(root);
    provider.clearLog();
    vscode.window.showInformationMessage('DAISY AI: conversation cleared.');
  });
}

async function sameFilePath(left: string, right: string): Promise<boolean> {
  const canonical = async (value: string) => {
    const resolved = await fs.realpath(value).catch(() => path.resolve(value));
    const normal = path.normalize(resolved);
    return process.platform === 'win32' ? normal.toLowerCase() : normal;
  };
  const [a, b] = await Promise.all([canonical(left), canonical(right)]);
  return a === b;
}
