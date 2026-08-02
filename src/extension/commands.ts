import * as path from 'path';
import * as vscode from 'vscode';
import { gitDiff, gitStatus, describeStatus } from '../core/git';
import { isWeakAtTools, OllamaClient, suggestModels } from '../core/ollama';
import { Approvals, EditRequest, Mode } from '../core/types';
import { DaisyChatViewProvider } from './chatViewProvider';
import { readConfig, requireAgent, workspaceRoot } from './extension';

const PREVIEW_SCHEME = 'daisy-preview';

/** Serves proposed file contents to VS Code's built-in diff view. */
class PreviewProvider implements vscode.TextDocumentContentProvider {
  private readonly contents = new Map<string, string>();
  private readonly emitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.emitter.event;

  set(key: string, content: string): vscode.Uri {
    this.contents.set(key, content);
    while (this.contents.size > 20) {
      const oldest = this.contents.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.contents.delete(oldest);
    }
    // Uri.from avoids re-encoding paths that contain spaces.
    const uri = vscode.Uri.from({ scheme: PREVIEW_SCHEME, path: key });
    this.emitter.fire(uri);
    return uri;
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.contents.get(uri.path) ?? '';
  }
}

const preview = new PreviewProvider();
let previewCounter = 0;

/* ------------------------------------------------------------ approvals */

export function createApprovals(root: string): Approvals {
  return {
    async approveEdit(req: EditRequest): Promise<boolean> {
      // The core writes straight to disk. If the file has unsaved editor
      // changes, that write would silently discard them — and for a patch the
      // proposed result was computed from the on-disk text anyway, so applying
      // it would be wrong as well as destructive.
      const absolute = path.join(root, req.path);
      const dirty = vscode.workspace.textDocuments.find(
        (doc) => doc.uri.scheme === 'file' && doc.uri.fsPath === absolute && doc.isDirty,
      );
      if (dirty) {
        const choice = await vscode.window.showWarningMessage(
          `${req.path} has unsaved changes. DAISY will not overwrite them.`,
          { modal: true, detail: 'Save the file, then ask DAISY to try again.' },
          'Save Now',
        );
        if (choice === 'Save Now') await dirty.save();
        return false;
      }

      const key = `/${previewCounter++}/${req.path}`;
      const proposed = preview.set(key, req.after);
      const original =
        req.action === 'update'
          ? vscode.Uri.file(path.join(root, req.path))
          : preview.set(`/${previewCounter++}/empty-${path.basename(req.path)}`, '');

      await vscode.commands.executeCommand(
        'vscode.diff',
        original,
        proposed,
        `DAISY: ${req.path} (${req.action})`,
        { preview: true },
      );

      const choice = await vscode.window.showWarningMessage(
        `Apply DAISY's change to ${req.path}?`,
        { modal: true, detail: `Action: ${req.action}\nReason: ${req.reason}` },
        'Apply',
      );
      return choice === 'Apply';
    },

    async approveCommand(command: string, reason: string): Promise<boolean> {
      const choice = await vscode.window.showWarningMessage(
        `Run "${command}" in the workspace?`,
        { modal: true, detail: `Reason: ${reason}` },
        'Run',
      );
      return choice === 'Run';
    },
  };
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
): void {
  const ask = (prompt: string, mode: Mode) => provider.ask(prompt, mode);

  const register = (id: string, handler: (...args: any[]) => any) =>
    context.subscriptions.push(vscode.commands.registerCommand(id, handler));

  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(PREVIEW_SCHEME, preview),
  );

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
      ],
      { title: 'DAISY: Select Model', placeHolder: 'Which model do you want to change?' },
    );
    if (!target) return;

    const suggested = suggestModels(models.data!);
    const describe = (name: string) => {
      if (isWeakAtTools(name)) return 'reasoning-style — ignores tools, answers from memory';
      if (name === suggested.coding) return 'suggested for coding';
      if (name === suggested.reasoning) return 'suggested for reasoning';
      return '';
    };
    const pick = await vscode.window.showQuickPick(
      models.data!.map((m) => ({ label: m.name, description: describe(m.name) })),
      { title: `DAISY: ${target.label}`, placeHolder: 'Choose an installed Ollama model' },
    );
    if (!pick) return;

    await vscode.workspace
      .getConfiguration('daisy')
      .update(target.key, pick.label, vscode.ConfigurationTarget.Workspace);
    requireAgent()?.setConfig(readConfig());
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
}
