import * as vscode from 'vscode';
import { Agent } from '../core/agent';
import { resolveHost } from '../core/ollama';
import { DaisyConfig, DEFAULT_CONFIG } from '../core/types';
import { createApprovals, registerCommands } from './commands';
import { DaisyChatViewProvider } from './chatViewProvider';
import { DaisyInlineCompletions } from './inlineCompletions';

export function readConfig(): DaisyConfig {
  const cfg = vscode.workspace.getConfiguration('daisy');
  // An explicitly changed setting wins; otherwise OLLAMA_HOST, then the default.
  const configuredHost = cfg.get<string>('ollamaHost');
  const maxToolActions = cfg.get<number>('maxToolActions') ?? DEFAULT_CONFIG.maxToolActions;
  const contextTokens = cfg.get<number>('contextTokens') ?? DEFAULT_CONFIG.contextTokens;
  return {
    ollamaHost: resolveHost(configuredHost && configuredHost !== DEFAULT_CONFIG.ollamaHost ? configuredHost : undefined),
    codingModel: cfg.get<string>('defaultCodingModel') || '',
    reasoningModel: cfg.get<string>('defaultReasoningModel') || '',
    maxToolActions: Math.min(50, Math.max(1, Math.floor(maxToolActions))),
    // Commands always require approval. Keep the core field for API
    // compatibility with older callers, but never allow UI configuration to
    // weaken this boundary.
    requireCommandApproval: true,
    requireEditApproval: true,
    contextTokens: Math.min(131072, Math.max(1024, Math.floor(contextTokens))),
    keepAlive: cfg.get<string>('keepAlive') || DEFAULT_CONFIG.keepAlive,
    useCodeIndex: cfg.get<boolean>('useCodeIndex') ?? true,
    embeddingModel: cfg.get<string>('embeddingModel') || '',
    visionModel: cfg.get<string>('visionModel') || '',
    // Leaving the machine is opt-in; normaliseConfig only accepts a literal true.
    allowNetwork: cfg.get<boolean>('allowNetwork') === true,
    allowedHosts: cfg.get<string[]>('allowedHosts') ?? [],
    commandAllowlist: cfg.get<string[]>('commandAllowlist') ?? [],
    commandDenylist: cfg.get<string[]>('commandDenylist') ?? [],
    summarizeContext: cfg.get<boolean>('summarizeContext') ?? true,
    enableSubagents: cfg.get<boolean>('enableSubagents') === true,
    maxSubagents: cfg.get<number>('maxSubagents') ?? 2,
    enableProjectHooks: cfg.get<boolean>('enableProjectHooks') === true,
  };
}

/**
 * The folder DAISY is currently working in.
 *
 * In a multi-root workspace this follows the active editor, so asking about a
 * file always uses the project that file belongs to. An explicit choice made
 * in the chat header wins until it is cleared.
 */
let pinnedRoot: string | undefined;

export function workspaceRoots(): string[] {
  return (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);
}

export function workspaceRoot(): string | undefined {
  const roots = workspaceRoots();
  if (pinnedRoot && roots.includes(pinnedRoot)) return pinnedRoot;

  const active = vscode.window.activeTextEditor?.document.uri;
  if (active) {
    const folder = vscode.workspace.getWorkspaceFolder(active);
    if (folder) return folder.uri.fsPath;
  }
  return roots[0];
}

export function pinWorkspaceRoot(root: string | undefined): void {
  pinnedRoot = root && workspaceRoots().includes(root) ? root : undefined;
}

/** One agent per workspace folder, so switching roots keeps each history. */
const agents = new Map<string, Agent>();

export function getAgent(): Agent | undefined {
  const root = workspaceRoot();
  if (!root) return undefined;
  let agent = agents.get(root);
  if (!agent) {
    agent = new Agent({ workspaceRoot: root, config: readConfig(), approvals: createApprovals(root), mode: 'plan' });
    agents.set(root, agent);
  } else {
    agent.setConfig(readConfig());
  }
  return agent;
}

export function requireAgent(): Agent | undefined {
  const found = getAgent();
  if (!found) {
    vscode.window.showErrorMessage('DAISY AI: open a folder or workspace first.');
  }
  return found;
}

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('DAISY AI');
  context.subscriptions.push(output);

  const provider = new DaisyChatViewProvider(context.extensionUri, output);
  context.subscriptions.push(provider);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(DaisyChatViewProvider.viewType, provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
  );

  const completions = new DaisyInlineCompletions(output);
  context.subscriptions.push(completions);
  context.subscriptions.push(
    vscode.languages.registerInlineCompletionItemProvider({ pattern: '**' }, completions),
  );

  const invalidate = () => {
    for (const agent of agents.values()) agent.invalidateProject();
  };
  context.subscriptions.push(
    vscode.workspace.onDidCreateFiles(invalidate),
    vscode.workspace.onDidDeleteFiles(invalidate),
    vscode.workspace.onDidRenameFiles(invalidate),
    vscode.workspace.onDidSaveTextDocument(invalidate),
  );
  if (typeof vscode.workspace.onDidChangeWorkspaceFolders === 'function') {
    context.subscriptions.push(
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        for (const [root, agent] of agents) {
          if (!workspaceRoots().includes(root)) agents.delete(root);
          else agent.invalidateProject();
        }
        provider.refreshStatus();
      }),
    );
  }

  registerCommands(context, provider, output, completions);

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('daisy')) {
        getAgent()?.setConfig(readConfig());
        completions.refresh();
        provider.refreshStatus();
      }
    }),
  );
}

export function deactivate(): void {
  agents.clear();
}
