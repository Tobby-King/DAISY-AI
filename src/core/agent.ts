import { CodeIndex, loadIndex, searchIndex } from './codeIndex';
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
import { loadSession, saveSession } from './session';
import { describeToolCall, describeToolReason, describeToolResult, StepReporter } from './steps';
import {
  executeTool,
  newSessionPolicy,
  PATCH_FORMAT,
  SessionPolicy,
  TOOL_NAMES,
  TOOL_REFERENCE,
  ToolContext,
} from './tools';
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
  RunSummary,
  ToolCall,
  ToolName,
} from './types';

/** How much grounding to gather before the model's first turn. */
const PRELOAD_FILES = 3;
const PRELOAD_CHARS = 12_000;
/** Tool calls honoured from a single reply. */
const MAX_CALLS_PER_REPLY = 3;

export interface AgentOptions {
  workspaceRoot: string;
  config: DaisyConfig;
  approvals?: Approvals;
  mode?: Mode;
  /**
   * Whether the conversation is remembered between sessions. True for the
   * long-lived front ends (the interactive CLI, the VS Code panel); false for
   * one-shot commands, which should neither inherit nor overwrite a session.
   */
  persistSession?: boolean;
}

export class Agent {
  ollama: OllamaClient;
  readonly workspaceRoot: string;
  config: DaisyConfig;
  mode: Mode;
  /** "Always allow" answers for this session. In memory only. */
  readonly policy: SessionPolicy = newSessionPolicy();
  private approvals: Approvals;
  private history: ChatMessage[] = [];
  private project?: ProjectInfo;
  private index?: CodeIndex | null;
  private restored = false;
  private readonly persistSession: boolean;

  constructor(opts: AgentOptions) {
    this.workspaceRoot = opts.workspaceRoot;
    this.config = normaliseConfig(opts.config);
    this.mode = opts.mode ?? 'plan';
    this.approvals = opts.approvals ?? denyAll;
    this.persistSession = opts.persistSession !== false;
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
    this.restored = true;
    if (this.persistSession) void saveSession(this.workspaceRoot, []);
  }

  get messages(): ChatMessage[] {
    return [...this.history];
  }

  /**
   * Restores the previous conversation for this workspace, once per agent.
   * A new session that never asks anything leaves the stored one untouched.
   */
  async restoreSession(): Promise<number> {
    if (this.restored || !this.persistSession) return this.history.length;
    this.restored = true;
    const stored = await loadSession(this.workspaceRoot);
    if (stored.length && this.history.length === 0) this.history = stored;
    return this.history.length;
  }

  /** Refreshes the cached project summary. */
  async project_(): Promise<ProjectInfo> {
    if (!this.project) this.project = await detectProject(this.workspaceRoot);
    return this.project;
  }

  invalidateProject(): void {
    this.project = undefined;
    this.index = undefined;
  }

  /** Loads the code index from disk once, if one has been built. */
  async codeIndex(): Promise<CodeIndex | null> {
    if (this.index === undefined) {
      this.index = this.config.useCodeIndex ? await loadIndex(this.workspaceRoot) : null;
    }
    return this.index;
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
   * Ranks the files worth reading for this request.
   *
   * The cached index answers best when it exists — BM25 over real terms plus
   * declared symbols, and cosine similarity when the index carries vectors.
   * Without an index this falls back to the filename-and-content scan, which
   * needs no build step but re-reads the workspace every time.
   */
  private async rank(query: string, ollama: OllamaClient): Promise<{ files: string[]; source: string }> {
    const index = await this.codeIndex();
    if (!index || index.files.length === 0) {
      return { files: await findRelevantFiles(this.workspaceRoot, query), source: 'live scan' };
    }

    let vector: number[] | undefined;
    if (index.embeddingModel && index.files.some((f) => f.vector?.length)) {
      const embedded = await ollama.embed(index.embeddingModel, [query]).catch(() => null);
      if (embedded?.success && embedded.data![0]?.length) vector = embedded.data![0];
    }
    const hits = searchIndex(index, query, { vector });
    return {
      files: hits.map((hit) => hit.path),
      source: vector ? `index, ${index.files.length} files, semantic` : `index, ${index.files.length} files`,
    };
  }

  /**
   * Reads the few files most related to the request before the first model
   * turn. Small local models rarely open a file on their own, so grounding
   * them up front matters more than waiting for a tool call that never comes.
   */
  private async preload(ctx: ToolContext, hints: string[]): Promise<{ text: string | null; loaded: string[] }> {
    const targets = hints.slice(0, PRELOAD_FILES);
    if (targets.length === 0) return { text: null, loaded: [] };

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

    if (excerpts.length === 0) return { text: null, loaded: [] };

    return {
      loaded,
      text: [
        'PRELOADED FILE CONTENTS — DAISY already read these for you. They are the real,',
        'current contents. Base your answer on them and do not call read_file for these paths.',
        '',
        excerpts.join('\n\n'),
      ].join('\n'),
    };
  }

  async run(userMessage: string, opts: RunOptions = {}, events: AgentEvents = {}): Promise<AgentRunResult> {
    const startedAt = Date.now();
    const steps = new StepReporter(events);
    const mode = opts.mode ?? this.mode;
    const config = { ...this.config };
    const ollama = new OllamaClient(config.ollamaHost);

    await this.restoreSession();

    let model = opts.model || (mode === 'plan' ? config.reasoningModel : config.codingModel);
    if (!model) {
      const picking = steps.begin('scan', 'Choose a model', 'no model configured for this mode');
      const models = await ollama.listModels();
      if (!models.success) {
        picking.fail(models.error);
        throw new Error(models.error);
      }
      const suggested = suggestModels(models.data!);
      model = mode === 'plan' ? suggested.reasoning : suggested.coding;
      picking.done(model);
    }

    const scanning = steps.begin('scan', 'Inspect the project', this.project ? 'using the cached summary' : 'reading configuration and file list');
    const project = await this.project_();
    scanning.done(`${project.name} · ${project.kind} · ${project.totalFiles} file(s) · ${project.git}`);

    const ctx: ToolContext = {
      workspaceRoot: this.workspaceRoot,
      mode,
      config,
      approvals: this.approvals,
      changedFiles: new Set<string>(),
      commandCache: new Map<string, string>(),
      signal: opts.signal,
      index: await this.codeIndex(),
      policy: this.policy,
      commands: [],
    };

    // A greeting should not send DAISY reading files across the workspace.
    let hints: string[] = [];
    if (needsProjectContext(userMessage)) {
      const ranking = steps.begin('context', 'Find the files this touches');
      const ranked = await this.rank(userMessage, ollama);
      hints = ranked.files;
      ranking.done(hints.length ? `${hints.slice(0, 5).join(', ')} (${ranked.source})` : `nothing matched (${ranked.source})`);
    }

    // Explicit @-mentions outrank anything the ranker guessed.
    const attachments = (opts.attachments ?? []).filter((file) => typeof file === 'string' && file.trim());
    if (attachments.length) hints = [...new Set([...attachments, ...hints])];

    let preloaded: string | null = null;
    if (hints.length) {
      const reading = steps.begin('context', `Read ${Math.min(hints.length, PRELOAD_FILES)} relevant file(s)`);
      const result = await this.preload(ctx, hints);
      preloaded = result.text;
      if (result.loaded.length) {
        reading.done(result.loaded.join(', '));
        events.onNotice?.(`Read ${result.loaded.length} relevant file(s): ${result.loaded.join(', ')}`);
      } else {
        reading.skip('none could be read');
      }
    }

    const messages: ChatMessage[] = [
      { role: 'system', content: systemPrompt(mode, project, hints) },
      ...trimHistory(this.history),
      ...(preloaded ? [{ role: 'user' as const, content: preloaded }] : []),
      { role: 'user', content: userMessage },
    ];

    const maxActions = Math.max(1, config.maxToolActions || 8);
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

      const fitted = fitToContext(messages, config.contextTokens);
      if (fitted.dropped > 0) {
        steps.note('context', 'Trim the conversation', `dropped ${fitted.dropped} earlier step(s) to fit the context window`);
        events.onNotice?.(`Context full — dropped ${fitted.dropped} earlier step(s).`);
      }

      const thinking = steps.begin(
        'think',
        turn === 0 ? `Ask ${model}` : `Ask ${model} again`,
        `${maxActions - actions} tool action(s) left`,
      );
      const reply = await ollama.chat({
        model,
        messages: fitted.messages,
        signal: opts.signal,
        contextTokens: config.contextTokens,
        keepAlive: config.keepAlive,
        onToken: (token) => {
          streamed += token;
          flush(false);
        },
      });

      if (!reply.success) {
        thinking.fail(reply.error);
        finalText = reply.error!;
        events.onNotice?.(reply.error!);
        break;
      }

      const text = reply.data!;
      const calls = extractToolCalls(text);
      // An answer with no tool call finishes streaming here. Flushing the held
      // back tail before the step closes keeps the prose in one piece instead
      // of straddling the step's own output.
      if (calls.length === 0 && !text.includes(TOOL_FENCE)) flush(true);
      thinking.done(`${text.length} characters`);

      if (opts.signal?.aborted) {
        events.onNotice?.('Cancelled.');
        break;
      }
      if (process.env.DAISY_DEBUG) events.onNotice?.(`RAW REPLY:\n${truncate(text, 2000, 'reply')}`);

      if (calls.length === 0 && text.includes(TOOL_FENCE)) {
        actions++;
        const error = 'Malformed or unknown DAISY tool call. Use one documented tool with valid JSON arguments.';
        steps.note('tool', 'Understand the tool call', error);
        events.onNotice?.(error);
        if (actions >= maxActions) {
          finalText = error;
          break;
        }
        messages.push({ role: 'assistant', content: text });
        messages.push({ role: 'user', content: `${error}\nSend a corrected tool call, or answer in prose.` });
        continue;
      }

      if (calls.length === 0) {
        finalText = stripToolFence(text).trim();
        remember = true;
        break;
      }

      if (actions >= maxActions) {
        events.onNotice?.(`Reached the limit of ${maxActions} tool actions.`);
        steps.note('tool', 'Stop', `the limit of ${maxActions} tool actions was reached`);
        finalText = stripToolFence(text).trim() || 'Stopped after reaching the tool action limit.';
        events.onToken?.(finalText);
        remember = true;
        break;
      }

      // A reply may carry more than one call. They run in order, and the budget
      // is shared, so a model cannot buy extra actions by batching them.
      const results: string[] = [];
      let stuck = '';
      for (const call of calls.slice(0, MAX_CALLS_PER_REPLY)) {
        if (actions >= maxActions || opts.signal?.aborted) break;
        actions++;

        const step = steps.begin('tool', describeToolCall(call), describeToolReason(call), maxActions - actions);
        events.onToolStart?.(call);
        const result = await executeTool(call, ctx);
        events.onToolEnd?.(call, result);
        if (result.success) step.done(describeToolResult(call, result));
        else step.fail(describeToolResult(call, result));

        results.push(
          `TOOL RESULT (${call.tool}) — ${result.success ? 'success' : 'error'}:\n` +
            truncate(result.success ? String(result.data ?? '') : String(result.error), LIMITS.excerptChars, 'result'),
        );

        // A model that repeats the same failing call will otherwise burn the
        // whole budget without making progress.
        if (!result.success) {
          consecutiveErrors = result.error === lastError ? consecutiveErrors + 1 : 1;
          lastError = result.error ?? '';
          if (consecutiveErrors >= 3) {
            stuck = `Stopped: ${call.tool} failed the same way ${consecutiveErrors} times.\n${lastError}`;
            break;
          }
        } else {
          consecutiveErrors = 0;
          lastError = '';
        }
      }

      if (stuck) {
        events.onNotice?.(stuck);
        finalText = stuck;
        remember = true;
        break;
      }

      messages.push({ role: 'assistant', content: text });
      messages.push({
        role: 'user',
        content:
          `${results.join('\n\n')}\n\nContinue. ${maxActions - actions} tool action(s) remain. ` +
          'Answer directly when you have enough information.',
      });
    }

    if (remember && !opts.signal?.aborted) {
      this.history.push({ role: 'user', content: userMessage });
      this.history.push({ role: 'assistant', content: finalText });
      if (this.persistSession) await saveSession(this.workspaceRoot, this.history).catch(() => undefined);
    }
    if (ctx.changedFiles.size) this.invalidateProject();

    const summary: RunSummary = {
      steps: steps.count,
      toolActions: actions,
      changedFiles: [...ctx.changedFiles],
      commands: ctx.commands ?? [],
      ms: Date.now() - startedAt,
      model,
    };
    steps.note('summary', 'Done', describeSummary(summary));
    events.onSummary?.(summary);

    return {
      text: finalText,
      changedFiles: summary.changedFiles,
      toolActions: actions,
      model,
      summary,
    };
  }
}

export function describeSummary(summary: RunSummary): string {
  const parts = [`${summary.toolActions} tool action(s)`];
  if (summary.changedFiles.length) parts.push(`${summary.changedFiles.length} file(s) changed`);
  const failed = summary.commands.filter((c) => !c.passed).length;
  if (summary.commands.length) {
    parts.push(`${summary.commands.length} command(s)${failed ? `, ${failed} failed` : ' passed'}`);
  }
  return parts.join(' · ');
}

/* ------------------------------------------------------------- prompting */

function systemPrompt(mode: Mode, project: ProjectInfo, hints: string[]): string {
  const modeRules =
    mode === 'plan'
      ? [
          'MODE: PLAN (read-only).',
          'You may only use: list_files, read_file, search_text, find_symbol, git_status, git_diff.',
          'You must not write files, patch files, delete, rename, commit or run commands.',
          'Investigate first, then answer with an explanation or a numbered implementation plan.',
        ]
      : [
          'MODE: BUILD.',
          "You may use every tool. Every file change, command and commit requires the user's approval.",
          'Read a file before patching it. Prefer apply_patch over write_file for existing files.',
          'Deleting and renaming are allowed but permanent to the working tree — do them only when asked,',
          'and say what you are doing first.',
          'After changing code, propose a validation command such as "npm run build" or "npm test".',
          'Only commit when the user asks for a commit. Never push.',
        ];

  return [
    "You are DAISY AI, a local coding assistant running on the user's machine through Ollama.",
    '',
    modeRules.join('\n'),
    '',
    'TOOLS — to use one, reply with ONLY this fenced block and nothing else:',
    '```daisy-tool',
    '{"tool": "read_file", "args": {"path": "src/index.ts"}}',
    '```',
    `One tool call per reply is normal. You may send up to ${MAX_CALLS_PER_REPLY} blocks in one reply when the`,
    'actions are independent (for example reading three different files). Each block costs one action.',
    'Their results come back to you as TOOL RESULT messages.',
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
const FENCE_ALL = /```daisy-tool\s*([\s\S]*?)(?:```|$)/g;

/**
 * Extracts every tool call from a model reply, in order.
 *
 * Local models routinely emit JSON that `JSON.parse` rejects — raw newlines
 * and unescaped quotes inside a patch string are the common case — so a
 * lenient scanner backs up the strict parse rather than dropping the call.
 */
export function extractToolCalls(text: string): ToolCall[] {
  const calls: ToolCall[] = [];
  FENCE_ALL.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FENCE_ALL.exec(text)) !== null) {
    const call = parseCall(match[1]?.trim());
    if (call) calls.push(call);
    if (calls.length >= MAX_CALLS_PER_REPLY) break;
    // An unterminated block runs to the end of the reply; nothing follows it.
    if (FENCE_ALL.lastIndex >= text.length) break;
  }
  if (calls.length > 0) return calls;

  const bare = parseCall(bareJsonCandidate(text)?.trim());
  return bare ? [bare] : [];
}

/** First tool call in a reply, or null. */
export function extractToolCall(text: string): ToolCall | null {
  return extractToolCalls(text)[0] ?? null;
}

function parseCall(raw?: string): ToolCall | null {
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

const LOOSE_KEYS = ['path', 'target', 'patch', 'content', 'command', 'query', 'name', 'message', 'glob', 'reason'];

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
  // Matches FENCE_ALL: an unterminated block runs to the end of the reply.
  return text.replace(/```daisy-tool[\s\S]*?(?:```|$)/g, '').trim();
}
