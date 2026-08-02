import * as vscode from 'vscode';
import { Agent } from '../core/agent';
import { resolveHost } from '../core/ollama';
import { DaisyConfig, DEFAULT_CONFIG } from '../core/types';
import { createApprovals, registerCommands } from './commands';
import { DaisyChatViewProvider } from './chatViewProvider';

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
    requireCommandApproval: cfg.get<boolean>('requireCommandApproval') ?? true,
    requireEditApproval: cfg.get<boolean>('requireEditApproval') ?? true,
    contextTokens: Math.min(131072, Math.max(1024, Math.floor(contextTokens))),
    keepAlive: cfg.get<string>('keepAlive') || DEFAULT_CONFIG.keepAlive,
  };
}

export function workspaceRoot(): string | undefined {
  const active = vscode.window.activeTextEditor?.document.uri;
  if (active) {
    const folder = vscode.workspace.getWorkspaceFolder(active);
    if (folder) return folder.uri.fsPath;
  }
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

let agent: Agent | undefined;

/** Single shared agent for the whole extension. */
export function getAgent(): Agent | undefined {
  const root = workspaceRoot();
  if (!root) return undefined;
  if (!agent || agent.workspaceRoot !== root) {
    agent = new Agent({ workspaceRoot: root, config: readConfig(), approvals: createApprovals(root), mode: 'plan' });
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
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(DaisyChatViewProvider.viewType, provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
  );

  registerCommands(context, provider, output);

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('daisy')) {
        const current = getAgent();
        current?.setConfig(readConfig());
        provider.refreshStatus();
      }
    }),
  );
}

export function deactivate(): void {
  agent = undefined;
}
