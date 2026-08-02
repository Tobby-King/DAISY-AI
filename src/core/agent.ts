import {
  detectProject,
  findRelevantFiles,
  fitToContext,
  LIMITS,
  needsProjectContext,
  ProjectInfo,
  renderProjectInfo,
  trimHistory,
  truncate,
} from './context';
import { OllamaClient, suggestModels } from './ollama';
import { executeTool, PATCH_FORMAT, TOOL_NAMES, TOOL_REFERENCE, ToolContext } from './tools';
import {
  AgentEvents,
  AgentRunResult,
  Approvals,
  ChatMessage,
  DaisyConfig,
  denyAll,
  normaliseConfig,
  Mode,
  RunOptions,
  ToolCall,
  ToolName,
} from './types';

/** How much grounding to gather before the model's first turn. */
const PRELOAD_FILES = 3;
const PRELOAD_CHARS = 12_000;

export interface AgentOptions {
  workspaceRoot: string;
  config: DaisyConfig;
  approvals?: Approvals;
  mode?: Mode;
}

export class Agent {
  ollama: OllamaClient;
  readonly workspaceRoot: string;
  config: DaisyConfig;
  mode: Mode;
  private approvals: Approvals;
  private history: ChatMessage[] = [];
  private project?: ProjectInfo;

  constructor(opts: AgentOptions) {
    this.workspaceRoot = opts.workspaceRoot;
    this.config = normaliseConfig(opts.config);
    this.mode = opts.mode ?? 'plan';
    this.approvals = opts.approvals ?? denyAll;
    this.ollama = new OllamaClient(this.config.ollamaHost);
  }

  setApprovals(approvals: Approvals): void {
    this.approvals = approvals;
  }

  setConfig(config: DaisyConfig): void {
    const normalised = normaliseConfig(config);
    if (normalised.ollamaHost !== this.config.ollamaHost) this.ollama = new OllamaClient(normalised.ollamaHost);
    this.config = normalised;
  }

  clearHistory(): void {
    this.history = [];
  }

  /** Refreshes the cached project summary. */
  async project_(): Promise<ProjectInfo> {
    if (!this.project) this.project = await detectProject(this.workspaceRoot);
    return this.project;
  }

  invalidateProject(): void {
    this.project = undefined;
  }

  /** Chooses the model for a run: explicit override, else mode-based routing. */
  async resolveModel(mode: Mode, override?: string): Promise<string> {
    if (override) return override;
    const preferred = mode === 'plan' ? this.config.reasoningModel : this.config.codingModel;
    if (preferred) return preferred;

    const models = await this.ollama.listModels();
    if (!models.success) throw new Error(models.error);
    const suggested = suggestModels(models.data!);
    return mode === 'plan' ? suggested.reasoning : suggested.coding;
  }

  /**
   * Reads the few files most related to the request before the first model
   * turn. Small local models rarely open a file on their own, so grounding
   * them up front matters more than waiting for a tool call that never comes.
   */
  private async preload(ctx: ToolContext, hints: string[], events: AgentEvents): Promise<string | null> {
    const targets = hints.slice(0, PRELOAD_FILES);
    if (targets.length === 0) return null;

    const excerpts: string[] = [];
    const loaded: string[] = [];
    let budget = PRELOAD_CHARS;

    for (const target of targets) {
      if (budget <= 0) break;
      const result = await executeTool({ tool: 'read_file', args: { path: target } }, ctx);
      if (!result.success) continue;
      const text = truncate(String(result.data ?? ''), Math.min(budget, LIMITS.excerptChars), 'file');
      budget -= text.length;
      excerpts.push(text);
      loaded.push(target);
    }

    if (excerpts.length === 0) return null;
    events.onNotice?.(`Read ${loaded.length} relevant file(s): ${loaded.join(', ')}`);

    return [
      'PRELOADED FILE CONTENTS — DAISY already read these for you. They are the real,',
      'current contents. Base your answer on them and do not call read_file for these paths.',
      '',
      excerpts.join('\n\n'),
    ].join('\n');
  }

  async run(userMessage: string, opts: RunOptions = {}, events: AgentEvents = {}): Promise<AgentRunResult> {
    const mode = opts.mode ?? this.mode;
    const model = await this.resolveModel(mode, opts.model);
    const project = await this.project_();

    const ctx: ToolContext = {
      workspaceRoot: this.workspaceRoot,
      mode,
      config: this.config,
      approvals: this.approvals,
      changedFiles: new Set<string>(),
      signal: opts.signal,
    };

    // A greeting should not send DAISY reading files across the workspace.
    const hints = needsProjectContext(userMessage)
      ? await findRelevantFiles(this.workspaceRoot, userMessage)
      : [];
    const preloaded = await this.preload(ctx, hints, events);

    const messages: ChatMessage[] = [
      { role: 'system', content: systemPrompt(mode, project, hints) },
      ...trimHistory(this.history),
      ...(preloaded ? [{ role: 'user' as const, content: preloaded }] : []),
      { role: 'user', content: userMessage },
    ];

    const maxActions = Math.max(1, this.config.maxToolActions || 8);
    let actions = 0;
    let finalText = '';
    let consecutiveErrors = 0;
    let lastError = '';
    let remember = false;

    for (let turn = 0; turn <= maxActions; turn++) {
      if (opts.signal?.aborted) {
        events.onNotice?.('Cancelled.');
        break;
      }

      // Hold back the tail of the stream so a tool-call fence is never shown
      // to the user, while still streaming ordinary prose as it arrives.
      let streamed = '';
      let emitted = 0;
      const flush = (all: boolean) => {
        if (streamed.includes(TOOL_FENCE)) return;
        const upTo = all ? streamed.length : streamed.length - (TOOL_FENCE.length - 1);
        if (upTo > emitted) {
          events.onToken?.(streamed.slice(emitted, upTo));
          emitted = upTo;
        }
      };

      const fitted = fitToContext(messages, this.config.contextTokens);
      if (fitted.dropped > 0) {
        events.onNotice?.(`Context full — dropped ${fitted.dropped} earlier step(s).`);
      }

      const reply = await this.ollama.chat({
        model,
        messages: fitted.messages,
        signal: opts.signal,
        contextTokens: this.config.contextTokens,
        keepAlive: this.config.keepAlive,
        onToken: (token) => {
          streamed += token;
          flush(false);
        },
      });

      if (!reply.success) {
        finalText = reply.error!;
        events.onNotice?.(reply.error!);
        break;
      }

      const text = reply.data!;
      if (opts.signal?.aborted) {
        events.onNotice?.('Cancelled.');
        break;
      }
      if (process.env.DAISY_DEBUG) events.onNotice?.(`RAW REPLY:\n${truncate(text, 2000, 'reply')}`);
      const call = extractToolCall(text);

      if (!call) {
        flush(true);
        finalText = stripToolFence(text).trim();
        remember = true;
        break;
      }

      if (actions >= maxActions) {
        events.onNotice?.(`Reached the limit of ${maxActions} tool actions.`);
        finalText = stripToolFence(text).trim() || 'Stopped after reaching the tool action limit.';
        events.onToken?.(finalText);
        remember = true;
        break;
      }

      actions++;
      events.onToolStart?.(call);
      const result = await executeTool(call, ctx);
      events.onToolEnd?.(call, result);

      // A model that repeats the same failing call will otherwise burn the
      // whole budget without making progress.
      if (!result.success) {
        consecutiveErrors = result.error === lastError ? consecutiveErrors + 1 : 1;
        lastError = result.error ?? '';
        if (consecutiveErrors >= 3) {
          const stuck = `Stopped: ${call.tool} failed the same way ${consecutiveErrors} times.\n${lastError}`;
          events.onNotice?.(stuck);
          finalText = stuck;
          remember = true;
          break;
        }
      } else {
        consecutiveErrors = 0;
        lastError = '';
      }

      messages.push({ role: 'assistant', content: text });
      messages.push({
        role: 'user',
        content:
          `TOOL RESULT (${call.tool}) — ${result.success ? 'success' : 'error'}:\n` +
          truncate(result.success ? String(result.data ?? '') : String(result.error), LIMITS.excerptChars, 'result') +
          `\n\nContinue. ${maxActions - actions} tool action(s) remain. Answer directly when you have enough information.`,
      });
    }

    if (remember && !opts.signal?.aborted) {
      this.history.push({ role: 'user', content: userMessage });
      this.history.push({ role: 'assistant', content: finalText });
    }

    return {
      text: finalText,
      changedFiles: [...ctx.changedFiles],
      toolActions: actions,
      model,
    };
  }
}

/* ------------------------------------------------------------- prompting */

function systemPrompt(mode: Mode, project: ProjectInfo, hints: string[]): string {
  const modeRules =
    mode === 'plan'
      ? [
          'MODE: PLAN (read-only).',
          'You may only use: list_files, read_file, search_text, git_status, git_diff.',
          'You must not write files, patch files or run commands.',
          'Investigate first, then answer with an explanation or a numbered implementation plan.',
        ]
      : [
          'MODE: BUILD.',
          'You may use every tool. Every file change and command requires the user\'s approval.',
          'Read a file before patching it. Prefer apply_patch over write_file for existing files.',
          'After changing code, propose a validation command such as "npm run build" or "npm test".',
          'Never delete files. Never run git push or git commit.',
        ];

  return [
    'You are DAISY AI, a local coding assistant running on the user\'s machine through Ollama.',
    '',
    modeRules.join('\n'),
    '',
    'TOOLS — to use one, reply with ONLY this fenced block and nothing else:',
    '```daisy-tool',
    '{"tool": "read_file", "args": {"path": "src/index.ts"}}',
    '```',
    'One tool call per reply. Its result comes back to you as a TOOL RESULT message.',
    'When you have gathered enough information, reply with prose only and no tool block.',
    '',
    TOOL_REFERENCE,
    '',
    PATCH_FORMAT,
    '',
    'HOW TO ANSWER',
    '- Some file contents may already be supplied to you as PRELOADED FILE CONTENTS. Anything not',
    '  shown there you have NOT seen — the list below gives real paths only, not their contents.',
    '- If answering needs a file you have not been shown, call read_file FIRST. Never describe what',
    '  a file "likely", "probably" or "may" contain — read it, then describe what is actually there.',
    '- Never invent a path. Use a path from the list below, or from a list_files / search_text result.',
    '- Once you have read what you need, stop calling tools and answer.',
    '',
    'PROJECT',
    renderProjectInfo(project),
    hints.length ? `\nMost relevant to this request: ${hints.join(', ')}` : '',
    '',
    'RULES',
    '- Work only inside the workspace. Paths are relative to the project root.',
    '- Never read .env files, keys or credentials.',
    '- Read before you edit; do not guess file contents.',
    '- Be concise. Use short paragraphs and numbered steps.',
  ]
    .filter(Boolean)
    .join('\n');
}

export const TOOL_FENCE = '```daisy-tool';
// The closing fence is optional: models often stop generating without it.
const FENCE = /```daisy-tool\s*([\s\S]*?)(?:```|$)/;

/**
 * Extracts the first tool call from a model reply.
 *
 * Local models routinely emit JSON that `JSON.parse` rejects — raw newlines
 * and unescaped quotes inside a patch string are the common case — so a
 * lenient scanner backs up the strict parse rather than dropping the call.
 */
export function extractToolCall(text: string): ToolCall | null {
  const fenced = FENCE.exec(text);
  const raw = (fenced ? fenced[1] : bareJsonCandidate(text))?.trim();
  if (!raw) return null;

  let tool: ToolName | null = null;
  let args: Record<string, unknown> = {};

  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed?.tool === 'string') {
      tool = (parsed.tool as string).trim() as ToolName;
      if (parsed.args && typeof parsed.args === 'object') {
        args = parsed.args as Record<string, unknown>;
      } else {
        // Models frequently flatten the call: {"tool":"…","path":"…","patch":"…"}
        const { tool: _tool, args: _args, ...rest } = parsed;
        args = rest;
      }
    }
  } catch {
    /* fall through to the lenient scan */
  }

  if (!tool) {
    const named = /"tool"\s*:\s*"([a-z_]+)"/.exec(raw);
    if (!named) return null;
    tool = named[1] as ToolName;
  }
  if (!TOOL_NAMES.includes(tool)) return null;

  if (Object.keys(args).length === 0) args = looseArgs(raw);
  return { tool, args };
}

const LOOSE_KEYS = ['path', 'patch', 'content', 'command', 'query', 'glob', 'reason'];

/**
 * Pulls `"key": "value"` pairs out of near-JSON, treating a quote as the end
 * of a value only when a comma or closing brace follows it. That tolerates
 * both raw newlines and unescaped quotes inside the value.
 */
export function looseArgs(raw: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};

  for (const key of LOOSE_KEYS) {
    const opener = new RegExp(`"${key}"\\s*:\\s*"`).exec(raw);
    if (!opener) continue;

    let i = opener.index + opener[0].length;
    let value = '';
    while (i < raw.length) {
      const ch = raw[i];
      if (ch === '\\' && i + 1 < raw.length) {
        const next = raw[i + 1];
        value += next === 'n' ? '\n' : next === 't' ? '\t' : next === 'r' ? '\r' : next;
        i += 2;
        continue;
      }
      if (ch === '"' && /^\s*(?:[,}]|$)/.test(raw.slice(i + 1))) break;
      value += ch;
      i++;
    }
    if (value) out[key] = value;
  }
  return out;
}

/** Some models emit the JSON without the fence; accept a lone object. */
function bareJsonCandidate(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  if (!/"tool"\s*:/.test(trimmed)) return null;
  return trimmed;
}

export function stripToolFence(text: string): string {
  // Matches FENCE: an unterminated block runs to the end of the reply.
  return text.replace(/```daisy-tool[\s\S]*?(?:```|$)/g, '').trim();
}
