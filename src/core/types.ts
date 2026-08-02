export interface ToolResult<T> {
  success: boolean;
  data?: T;
  error?: string;
}

export const ok = <T>(data: T): ToolResult<T> => ({ success: true, data });
export const fail = <T = never>(error: string): ToolResult<T> => ({ success: false, error });

export type Mode = 'plan' | 'build';

export type ToolName =
  | 'list_files'
  | 'read_file'
  | 'search_text'
  | 'write_file'
  | 'apply_patch'
  | 'run_command'
  | 'git_status'
  | 'git_diff';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface OllamaModel {
  name: string;
  size: number;
  family?: string;
}

export interface DaisyConfig {
  ollamaHost: string;
  codingModel: string;
  reasoningModel: string;
  maxToolActions: number;
  requireCommandApproval: boolean;
  requireEditApproval: boolean;
  /** Context window requested from Ollama. Its own default is only 4096, which
   *  silently truncates DAISY's system prompt and preloaded files. */
  contextTokens: number;
  /** How long Ollama keeps the model in memory between requests. */
  keepAlive: string;
}

export const DEFAULT_CONFIG: DaisyConfig = {
  ollamaHost: 'http://localhost:11434',
  codingModel: '',
  reasoningModel: '',
  maxToolActions: 8,
  requireCommandApproval: true,
  requireEditApproval: true,
  // 8192 covers only the first ~3 tool actions; a full 8-action run reaches
  // ~16.5k tokens. Verified to load on a 16 GB M1 at 5.5 GB resident.
  contextTokens: 16384,
  keepAlive: '30m',
};

/** Applies the same defensive limits to CLI, extension, and programmatic use. */
export function normaliseConfig(config: DaisyConfig): DaisyConfig {
  const actions = Number.isFinite(config.maxToolActions) ? Math.floor(config.maxToolActions) : DEFAULT_CONFIG.maxToolActions;
  const tokens = Number.isFinite(config.contextTokens) ? Math.floor(config.contextTokens) : DEFAULT_CONFIG.contextTokens;
  return {
    ...config,
    maxToolActions: Math.min(50, Math.max(1, actions)),
    contextTokens: Math.min(131072, Math.max(1024, tokens)),
    keepAlive: /^\d+(?:ms|s|m|h)$/.test(config.keepAlive) ? config.keepAlive : DEFAULT_CONFIG.keepAlive,
  };
}

/** A proposed file change awaiting user approval. */
export interface EditRequest {
  path: string;
  action: 'create' | 'update';
  reason: string;
  before: string;
  after: string;
}

/**
 * Host-specific approval surface. The CLI implements it with prompts, the
 * extension with VS Code dialogs and the built-in diff view.
 */
export interface Approvals {
  approveEdit(req: EditRequest): Promise<boolean>;
  approveCommand(command: string, reason: string): Promise<boolean>;
  /** Optional host-specific executor used after approval. */
  execute?(command: string): Promise<ToolResult<string>>;
}

/** Approves nothing — used for plan mode and tests. */
export const denyAll: Approvals = {
  async approveEdit() {
    return false;
  },
  async approveCommand() {
    return false;
  },
};

export interface ToolCall {
  tool: ToolName;
  args: Record<string, unknown>;
}

export interface AgentEvents {
  onToken?(text: string): void;
  onNotice?(text: string): void;
  onToolStart?(call: ToolCall): void;
  onToolEnd?(call: ToolCall, result: ToolResult<unknown>): void;
}

export interface RunOptions {
  mode?: Mode;
  model?: string;
  signal?: AbortSignal;
}

export interface AgentRunResult {
  text: string;
  changedFiles: string[];
  toolActions: number;
  model: string;
}
