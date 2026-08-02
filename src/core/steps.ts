import { AgentEvents, StepEvent, StepKind, ToolCall, ToolResult } from './types';

/**
 * Numbers and times each step of a run, emitting it twice: once when it
 * starts and once when it finishes. Hosts render the pair as a single live
 * line, which is what makes a run readable while it is still going.
 */
export class StepReporter {
  private next = 1;
  private readonly emitted: StepEvent[] = [];

  constructor(private readonly events: AgentEvents, private readonly now: () => number = Date.now) {}

  get count(): number {
    return this.next - 1;
  }

  get history(): StepEvent[] {
    return this.emitted;
  }

  /**
   * Starts a step. The returned callbacks close it; calling neither leaves it
   * running, which hosts show as still in progress.
   */
  begin(kind: StepKind, title: string, detail?: string, remaining?: number) {
    const id = this.next++;
    const started = this.now();
    const emit = (step: StepEvent) => {
      this.emitted.push(step);
      this.events.onStep?.(step);
    };
    emit({ id, kind, title, detail, status: 'running', remaining });

    const close = (status: 'done' | 'failed' | 'skipped', result?: string) => {
      emit({ id, kind, title, detail, result, status, ms: this.now() - started, remaining });
    };
    return {
      id,
      done: (result?: string) => close('done', result),
      fail: (result?: string) => close('failed', result),
      skip: (result?: string) => close('skipped', result),
    };
  }

  /** A step that is over the moment it is reported. */
  note(kind: StepKind, title: string, result?: string): void {
    const step = this.begin(kind, title);
    step.done(result);
  }
}

export type StepHandle = ReturnType<StepReporter['begin']>;

/** Human label for a tool call: "Read src/core/agent.ts". */
export function describeToolCall(call: ToolCall): string {
  const a = call.args ?? {};
  const str = (key: string) => (typeof a[key] === 'string' ? (a[key] as string) : '');
  switch (call.tool) {
    case 'list_files':
      return `List files ${str('glob') || '**/*'}`;
    case 'read_file':
      return `Read ${str('path') || 'a file'}`;
    case 'search_text':
      return `Search for "${str('query')}"${str('glob') ? ` in ${str('glob')}` : ''}`;
    case 'find_symbol':
      return `Find symbol "${str('name') || str('query')}"`;
    case 'write_file':
      return `Write ${str('path')}`;
    case 'apply_patch':
      return `Edit ${str('path')}`;
    case 'delete_file':
      return `Delete ${str('path')}`;
    case 'rename_file':
      return `Rename ${str('path')} → ${str('target')}`;
    case 'run_command':
      return `Run ${str('command')}`;
    case 'git_status':
      return 'Check Git status';
    case 'git_diff':
      return `Show Git diff${str('path') ? ` for ${str('path')}` : ''}`;
    case 'git_commit':
      return `Commit "${str('message')}"`;
    default:
      // A tool added since this switch was written still reads as a sentence
      // rather than as an identifier: "todo_write" -> "Todo write".
      return humanise(String(call.tool), str('path') || str('url') || str('name') || str('query'));
  }
}

function humanise(tool: string, subject: string): string {
  const words = tool.replace(/_/g, ' ').trim();
  const label = words.charAt(0).toUpperCase() + words.slice(1);
  return subject ? `${label} ${subject}` : label;
}

/** Why the model says it is doing this, when it bothered to say. */
export function describeToolReason(call: ToolCall): string | undefined {
  const reason = call.args?.reason;
  return typeof reason === 'string' && reason.trim() ? reason.trim() : undefined;
}

/** One-line outcome of a tool call, for the finished step line. */
export function describeToolResult(call: ToolCall, result: ToolResult<unknown>): string {
  if (!result.success) return firstLine(result.error ?? 'failed');
  const text = String(result.data ?? '');
  switch (call.tool) {
    case 'list_files':
      return `${countLines(text)} path(s)`;
    case 'read_file':
      return `${countLines(text) - 1} line(s), ${text.length} chars`;
    case 'search_text':
    case 'find_symbol':
      return firstLine(text);
    case 'run_command': {
      const exit = /Exit code (\d+)/.exec(text);
      return exit ? `exit code ${exit[1]}` : 'finished';
    }
    default:
      return firstLine(text);
  }
}

function firstLine(text: string): string {
  const line = text.split('\n', 1)[0]?.trim() ?? '';
  return line.length > 120 ? `${line.slice(0, 117)}…` : line;
}

function countLines(text: string): number {
  return text ? text.split('\n').length : 0;
}

export function formatDuration(ms?: number): string {
  if (ms === undefined) return '';
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes}m ${seconds}s`;
}
