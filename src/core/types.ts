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
  | 'find_symbol'
  | 'write_file'
  | 'apply_patch'
  | 'delete_file'
  | 'rename_file'
  | 'run_command'
  | 'git_status'
  | 'git_diff'
  | 'git_commit'
  | 'read_image'
  | 'fetch_url'
  | 'download_file'
  | 'todo_write'
  | 'todo_read'
  | 'mcp_list'
  | 'mcp_call'
  | 'delegate_tasks'
  | 'start_command'
  | 'command_status'
  | 'stop_command'
  | 'ask_user'
  | 'write_document';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
  /** Base64 image data (no data: prefix). Only vision models read these. */
  images?: string[];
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
  /** Use the cached code index for retrieval when one has been built. */
  useCodeIndex: boolean;
  /** Embedding model used to add semantic scoring to the index. Empty = lexical only. */
  embeddingModel: string;
  /** Vision model for reading images. Empty = auto-detect an installed one. */
  visionModel: string;
  /**
   * Master switch for leaving the machine. Off by default: DAISY is a
   * local-only assistant unless the user deliberately opts in.
   */
  allowNetwork: boolean;
  /** Hosts reachable when network access is on. Empty = ask for every host. */
  allowedHosts: string[];
  /** Direct-process command prefixes that may run without a prompt. */
  commandAllowlist: string[];
  /** Direct-process command prefixes that are blocked even when otherwise approved. */
  commandDenylist: string[];
  /** Compact older conversation turns with the local model instead of silently dropping them. */
  summarizeContext: boolean;
  /** Opt-in because concurrent local inference can exceed available VRAM. */
  enableSubagents: boolean;
  maxSubagents: number;
  /** Execute .daisy/hooks.json entries through the normal command approval boundary. */
  enableProjectHooks: boolean;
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
  useCodeIndex: true,
  embeddingModel: '',
  visionModel: '',
  allowNetwork: false,
  allowedHosts: [],
  commandAllowlist: [],
  commandDenylist: [],
  summarizeContext: true,
  enableSubagents: false,
  maxSubagents: 2,
  enableProjectHooks: false,
};

/** Applies the same defensive limits to CLI, extension, and programmatic use. */
export function normaliseConfig(config: DaisyConfig): DaisyConfig {
  const actions = Number.isFinite(config.maxToolActions) ? Math.floor(config.maxToolActions) : DEFAULT_CONFIG.maxToolActions;
  const tokens = Number.isFinite(config.contextTokens) ? Math.floor(config.contextTokens) : DEFAULT_CONFIG.contextTokens;
  return {
    ...config,
    // Approval is asked for every mutating action. A user may answer "always"
    // for the rest of a session, but configuration can never switch it off.
    requireCommandApproval: true,
    requireEditApproval: true,
    maxToolActions: Math.min(50, Math.max(1, actions)),
    contextTokens: Math.min(131072, Math.max(1024, tokens)),
    keepAlive: /^\d+(?:ms|s|m|h)$/.test(config.keepAlive) ? config.keepAlive : DEFAULT_CONFIG.keepAlive,
    useCodeIndex: config.useCodeIndex !== false,
    embeddingModel: typeof config.embeddingModel === 'string' ? config.embeddingModel : '',
    visionModel: typeof config.visionModel === 'string' ? config.visionModel : '',
    // Opt-in, and only ever by an explicit `true`.
    allowNetwork: config.allowNetwork === true,
    allowedHosts: Array.isArray(config.allowedHosts)
      ? config.allowedHosts.filter((h): h is string => typeof h === 'string' && h.trim().length > 0).map((h) => h.trim().toLowerCase())
      : [],
    commandAllowlist: normaliseRules(config.commandAllowlist),
    commandDenylist: normaliseRules(config.commandDenylist),
    summarizeContext: config.summarizeContext !== false,
    enableSubagents: config.enableSubagents === true,
    maxSubagents: Math.min(3, Math.max(1, Number.isFinite(config.maxSubagents) ? Math.floor(config.maxSubagents) : 2)),
    enableProjectHooks: config.enableProjectHooks === true,
  };
}

function normaliseRules(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim()).filter((item) => item.length > 0 && item.length <= 500))];
}

export type EditAction = 'create' | 'update' | 'delete' | 'rename';

/** A proposed file change awaiting user approval. */
export interface EditRequest {
  path: string;
  action: EditAction;
  reason: string;
  before: string;
  after: string;
  /** Destination path, for a rename. */
  target?: string;
}

/**
 * A user's answer to an approval request.
 *
 * `always` approves this action and every later action of the same kind for
 * the rest of the session. It is never persisted to disk and never survives a
 * restart — the host holds it in memory only.
 */
export type ApprovalDecision = boolean | 'once' | 'always' | 'deny';

export function isApproved(decision: ApprovalDecision): boolean {
  return decision === true || decision === 'once' || decision === 'always';
}

/**
 * Host-specific approval surface. The CLI implements it with prompts, the
 * extension with VS Code dialogs and the built-in diff view.
 */
/**
 * A question the model wants answered before it commits to an approach, with a
 * recommendation and a way to say something else entirely.
 */
export interface QuestionRequest {
  question: string;
  options: string[];
  /** The model's own pick, if it has one. Must appear in options. */
  recommended?: string;
  /** Why it is asking, shown alongside the choices. */
  reason?: string;
}

export interface Approvals {
  approveEdit(req: EditRequest): Promise<ApprovalDecision>;
  approveCommand(command: string, reason: string): Promise<ApprovalDecision>;
  /**
   * Leaving the machine is its own decision, separate from editing files, so
   * "always allow edits" never silently grants network access. Approval is
   * per-host: agreeing to one domain says nothing about the next.
   */
  approveNetwork?(request: NetworkRequest): Promise<ApprovalDecision>;
  /**
   * Puts a question to the user and returns their answer, or null if they
   * dismissed it. Hosts that cannot ask leave this undefined, and the tool
   * tells the model to decide for itself rather than stalling.
   */
  askUser?(request: QuestionRequest): Promise<string | null>;
}

export interface NetworkRequest {
  kind: 'fetch' | 'download';
  url: string;
  host: string;
  reason: string;
  /** Where a download will land, relative to the workspace. */
  destination?: string;
}

/** Approves nothing — used for plan mode and tests. */
export const denyAll: Approvals = {
  async approveEdit() {
    return false;
  },
  async approveCommand() {
    return false;
  },
  async approveNetwork() {
    return false;
  },
};

export interface ToolCall {
  tool: ToolName;
  args: Record<string, unknown>;
}

/* ----------------------------------------------------------------- steps */

export type StepKind =
  | 'scan'
  | 'context'
  | 'think'
  | 'tool'
  | 'approval'
  | 'summary';

export type StepStatus = 'running' | 'done' | 'failed' | 'skipped';

/**
 * One line of "here is what I am doing". Hosts render these as a live,
 * numbered activity list: the same step id is emitted first as `running`
 * and later as `done` or `failed`.
 */
export interface StepEvent {
  id: number;
  kind: StepKind;
  /** Short imperative label: "Read src/core/agent.ts". */
  title: string;
  /** Why this step is happening, shown while it runs. */
  detail?: string;
  /** One-line outcome, shown when it finishes. */
  result?: string;
  status: StepStatus;
  /** Wall-clock duration in milliseconds, present once finished. */
  ms?: number;
  /** Remaining tool budget, for tool steps. */
  remaining?: number;
}

export interface RunSummary {
  steps: number;
  toolActions: number;
  changedFiles: string[];
  commands: Array<{ command: string; passed: boolean }>;
  ms: number;
  model: string;
}

export interface AgentEvents {
  onToken?(text: string): void;
  onNotice?(text: string): void;
  onToolStart?(call: ToolCall): void;
  onToolEnd?(call: ToolCall, result: ToolResult<unknown>): void;
  /** Step-by-step narration of the run. */
  onStep?(step: StepEvent): void;
  /** Final accounting, emitted once per run. */
  onSummary?(summary: RunSummary): void;
}

export interface RunOptions {
  mode?: Mode;
  model?: string;
  signal?: AbortSignal;
  /** Extra files to preload, e.g. from @-mentions in the chat box. */
  attachments?: string[];
}

export interface AgentRunResult {
  text: string;
  changedFiles: string[];
  toolActions: number;
  model: string;
  summary: RunSummary;
}
