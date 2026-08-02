import * as fs from 'fs/promises';
import * as path from 'path';
import { spawn } from 'child_process';
import fg from 'fast-glob';
import { z } from 'zod';
import { LIMITS, truncate } from './context';
import { gitDiff, gitStatus, describeStatus, renderDiff } from './git';
import { canUseTool, checkCommand, IGNORE_GLOBS, isSafeCommand, resolveWorkspacePath, validateWorkspaceRealPath } from './permissions';
import {
  Approvals,
  DaisyConfig,
  EditRequest,
  fail,
  Mode,
  ok,
  ToolCall,
  ToolName,
  ToolResult,
} from './types';

export interface ToolContext {
  workspaceRoot: string;
  mode: Mode;
  config: DaisyConfig;
  approvals: Approvals;
  /** Absolute paths written during this run. */
  changedFiles: Set<string>;
  signal?: AbortSignal;
}

export const TOOL_NAMES: ToolName[] = [
  'list_files',
  'read_file',
  'search_text',
  'write_file',
  'apply_patch',
  'run_command',
  'git_status',
  'git_diff',
];

/** Compact tool reference injected into the system prompt. */
export const TOOL_REFERENCE = `list_files    {"glob"?: string}                       list workspace files (default "**/*")
read_file     {"path": string}                         read a text file
search_text   {"query": string, "glob"?: string}       search file contents, case-insensitive. A plain word
              works best; a regular expression is accepted. An empty result means "not found by this
              query" — it does NOT prove the feature is absent, so try a simpler word before concluding.
write_file    {"path": string, "content": string, "reason": string}   create or replace a file (build mode, needs approval)
apply_patch   {"path": string, "patch": string, "reason": string}     targeted edit (build mode, needs approval)
run_command   {"command": string, "reason": string}    run one shell command (build mode, needs approval)
git_status    {}                                       branch and uncommitted changes
git_diff      {"path"?: string}                        current Git diff`;

export const PATCH_FORMAT = `apply_patch uses search/replace blocks. The SEARCH text must match the file byte for byte:
<<<<<<< SEARCH
exact existing lines
=======
replacement lines
>>>>>>> REPLACE
Use several blocks in one patch when needed. Prefer apply_patch over write_file for existing files.`;

const schemas = {
  list_files: z.object({ glob: z.string().optional() }),
  read_file: z.object({ path: z.string() }),
  search_text: z.object({ query: z.string(), glob: z.string().optional() }),
  write_file: z.object({ path: z.string(), content: z.string(), reason: z.string().optional() }),
  apply_patch: z.object({ path: z.string(), patch: z.string(), reason: z.string().optional() }),
  run_command: z.object({ command: z.string(), reason: z.string().optional() }),
  git_status: z.object({}).passthrough(),
  git_diff: z.object({ path: z.string().optional() }),
} as const;

/** Concrete argument shapes, quoted back when a model gets them wrong. */
const ARG_EXAMPLES: Record<ToolName, string> = {
  list_files: '{"tool":"list_files","args":{"glob":"src/**/*.ts"}}',
  read_file: '{"tool":"read_file","args":{"path":"src/index.ts"}}',
  search_text: '{"tool":"search_text","args":{"query":"login","glob":"src/**/*.ts"}}',
  write_file: '{"tool":"write_file","args":{"path":"src/new.ts","content":"...","reason":"why"}}',
  apply_patch:
    '{"tool":"apply_patch","args":{"path":"src/index.ts","patch":"<<<<<<< SEARCH\\nold line\\n=======\\nnew line\\n>>>>>>> REPLACE","reason":"why"}}',
  run_command: '{"tool":"run_command","args":{"command":"npm test","reason":"why"}}',
  git_status: '{"tool":"git_status","args":{}}',
  git_diff: '{"tool":"git_diff","args":{}}',
};

/** Accepts the argument names small models reach for instead of the real ones. */
const ARG_ALIASES: Record<string, string> = {
  file: 'path',
  filename: 'path',
  file_path: 'path',
  filepath: 'path',
  filePath: 'path',
  file_name: 'path',
  target: 'path',
  code: 'content',
  text: 'content',
  body: 'content',
  contents: 'content',
  diff: 'patch',
  cmd: 'command',
  shell: 'command',
  pattern: 'glob',
  search: 'query',
  q: 'query',
  why: 'reason',
};

export function normaliseArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    const canonical = ARG_ALIASES[key] ?? key;
    // A real key already present always wins over an aliased one.
    if (out[canonical] === undefined || key === canonical) out[canonical] = value;
  }
  return out;
}

export async function executeTool(call: ToolCall, ctx: ToolContext): Promise<ToolResult<string>> {
  const name = call.tool;
  if (!TOOL_NAMES.includes(name)) return fail(`Unknown tool "${name}".`);

  const allowed = canUseTool(ctx.mode, name);
  if (!allowed.success) return fail(allowed.error!);

  const parsed = schemas[name].safeParse(normaliseArgs(call.args ?? {}));
  if (!parsed.success) {
    const missing = parsed.error.issues.map((i) => i.path.join('.') || 'args').join(', ');
    const received = Object.keys(call.args ?? {});
    // Restate the exact shape — a terse rejection makes small models repeat the mistake.
    return fail(
      `Invalid arguments for ${name}: ${missing} missing or wrong type. ` +
        `You sent: {${received.join(', ')}}. Required shape:\n${ARG_EXAMPLES[name]}\n` +
        'Send the corrected tool call with every required key.',
    );
  }
  const args = parsed.data as any;

  try {
    switch (name) {
      case 'list_files':
        return await listFiles(ctx, args.glob);
      case 'read_file':
        return await readFile(ctx, args.path);
      case 'search_text':
        return await searchText(ctx, args.query, args.glob);
      case 'write_file':
        return await writeFile(ctx, args.path, args.content, args.reason);
      case 'apply_patch':
        return await applyPatch(ctx, args.path, args.patch, args.reason);
      case 'run_command':
        return await runCommand(ctx, args.command, args.reason);
      case 'git_status':
        return await statusTool(ctx);
      case 'git_diff':
        return await diffTool(ctx, args.path);
    }
  } catch (err) {
    return fail(`${name} failed: ${(err as Error).message}`);
  }
}

/* ---------------------------------------------------------------- reads */

async function listFiles(ctx: ToolContext, glob?: string): Promise<ToolResult<string>> {
  const pattern = glob && glob.trim() ? glob.trim() : '**/*';
  if (pattern.includes('..')) return fail('Glob patterns may not traverse outside the workspace.');

  const files = await fg(pattern, {
    cwd: ctx.workspaceRoot,
    ignore: IGNORE_GLOBS,
    onlyFiles: true,
    dot: false,
    followSymbolicLinks: false,
    suppressErrors: true,
  });
  if (files.length === 0) return ok(`No files matched "${pattern}".`);

  const shown = files.slice(0, LIMITS.listedFiles).sort();
  const extra = files.length - shown.length;
  return ok(shown.join('\n') + (extra > 0 ? `\n… ${extra} more file(s) not shown` : ''));
}

async function readFile(ctx: ToolContext, target: string): Promise<ToolResult<string>> {
  const resolved = resolveWorkspacePath(ctx.workspaceRoot, target);
  if (!resolved.success) return fail(resolved.error!);
  const real = await validateWorkspaceRealPath(ctx.workspaceRoot, resolved.data!);
  if (!real.success) return fail(real.error!);

  let content: string;
  try {
    content = await fs.readFile(real.data!, 'utf8');
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === 'ENOENT') return fail(`File not found: ${target}`);
    if (e.code === 'EISDIR') return fail(`"${target}" is a directory. Use list_files instead.`);
    if (e.code === 'EACCES') return fail(`Access denied by the operating system: ${target}`);
    return fail(`Could not read ${target}: ${e.message}`);
  }
  if (content.includes('\0')) return fail(`"${target}" appears to be a binary file.`);

  return ok(`--- ${target} ---\n${truncate(content, LIMITS.fileChars, 'file')}`);
}

async function searchText(ctx: ToolContext, query: string, glob?: string): Promise<ToolResult<string>> {
  if (!query.trim()) return fail('Search query is empty.');
  const pattern = glob && glob.trim() ? glob.trim() : '**/*';
  if (pattern.includes('..')) return fail('Glob patterns may not traverse outside the workspace.');

  const files = await fg(pattern, {
    cwd: ctx.workspaceRoot,
    ignore: IGNORE_GLOBS,
    onlyFiles: true,
    dot: false,
    followSymbolicLinks: false,
    suppressErrors: true,
  });

  // Models reach for regex even when told the search is plain text, so accept
  // both: a safe regex when the query clearly is one, else substring.
  const needle = query.toLowerCase();
  const asRegex = compileSearchRegex(query);
  const matches = (line: string) => (asRegex ? asRegex.test(line) : line.toLowerCase().includes(needle));

  const hits: string[] = [];
  for (const rel of files) {
    if (hits.length >= LIMITS.searchResults) break;
    const resolved = resolveWorkspacePath(ctx.workspaceRoot, rel);
    if (!resolved.success) continue;
    const real = await validateWorkspaceRealPath(ctx.workspaceRoot, resolved.data!);
    if (!real.success) continue;
    let content: string;
    try {
      const stat = await fs.stat(real.data!);
      if (stat.size > 512 * 1024) continue;
      content = await fs.readFile(real.data!, 'utf8');
    } catch {
      continue;
    }
    if (content.includes('\0')) continue;
    const lines = content.split('\n');
    for (let i = 0; i < lines.length && hits.length < LIMITS.searchResults; i++) {
      if (matches(lines[i])) {
        hits.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
      }
    }
  }

  if (hits.length === 0) {
    // An empty result previously read as "the code isn't there", and models
    // concluded exactly that. Say what was actually searched.
    return ok(
      `No matches for "${query}" in ${files.length} file(s) matching "${pattern}".\n` +
        `Searched as ${asRegex ? 'a regular expression' : 'plain text'}. ` +
        'This does NOT mean the feature is absent — try a single distinctive word ' +
        '(for example "sudo" rather than a phrase or pattern), or use list_files and read the likely file.',
    );
  }
  return ok(`${hits.length} match(es) for "${query}":\n${hits.join('\n')}`);
}

/**
 * Compiles a query as a regex only when it plainly is one, and only when it is
 * cheap to evaluate. Returns null to fall back to substring matching.
 */
export function compileSearchRegex(query: string): RegExp | null {
  if (!/[|\\[\]()*+?{}^$]/.test(query)) return null;
  // Nested quantifiers are the classic catastrophic-backtracking shape. The
  // closing parens matter: "(a+)+" hides one quantifier behind a group.
  if (/[*+}]\)*\s*[*+]/.test(query) || query.length > 200) return null;
  try {
    return new RegExp(query, 'i');
  } catch {
    return null;
  }
}

async function statusTool(ctx: ToolContext): Promise<ToolResult<string>> {
  const status = await gitStatus(ctx.workspaceRoot);
  if (!status.success) return fail(status.error!);
  const s = status.data!;
  if (!s.isRepo) return ok('This workspace is not a Git repository.');
  const lines = [describeStatus(s)];
  if (s.changed.length) lines.push('Modified:\n' + s.changed.map((f) => `  ${f}`).join('\n'));
  if (s.untracked.length) lines.push('Untracked:\n' + s.untracked.slice(0, 40).map((f) => `  ${f}`).join('\n'));
  return ok(lines.join('\n'));
}

async function diffTool(ctx: ToolContext, target?: string): Promise<ToolResult<string>> {
  if (target) {
    const resolved = resolveWorkspacePath(ctx.workspaceRoot, target);
    if (!resolved.success) return fail(resolved.error!);
  }
  const diff = await gitDiff(ctx.workspaceRoot, target);
  if (!diff.success) return fail(diff.error!);
  return ok(truncate(diff.data!, LIMITS.commandOutputChars, 'diff'));
}

/* --------------------------------------------------------------- writes */

async function readIfExists(absolute: string): Promise<string | null> {
  try {
    return await fs.readFile(absolute, 'utf8');
  } catch {
    return null;
  }
}

/** Shared approval + write path for write_file and apply_patch. */
async function commitEdit(
  ctx: ToolContext,
  absolute: string,
  relative: string,
  before: string | null,
  after: string,
  reason: string,
): Promise<ToolResult<string>> {
  if (ctx.signal?.aborted) return fail('Change cancelled.');
  if (before === after) return ok(`No change needed: ${relative} already has this content.`);

  const request: EditRequest = {
    path: relative,
    action: before === null ? 'create' : 'update',
    reason: reason || 'requested change',
    before: before ?? '',
    after,
  };

  if (ctx.config.requireEditApproval) {
    let approved = false;
    try {
      approved = await ctx.approvals.approveEdit(request);
    } catch {
      approved = false;
    }
    if (!approved) return fail(`Change to ${relative} was declined by the user.`);
  }

  if (ctx.signal?.aborted) return fail('Change cancelled.');
  const validated = await validateWorkspaceRealPath(ctx.workspaceRoot, absolute, { forWrite: true });
  if (!validated.success) return fail(validated.error!);

  // Approval applies to the exact version shown to the user.
  const current = await readIfExists(absolute);
  if (current !== before) return fail(`Change to ${relative} was not applied because the file changed during approval.`);

  await fs.mkdir(path.dirname(absolute), { recursive: true });
  const temporary = path.join(path.dirname(absolute), `.${path.basename(absolute)}.daisy-${process.pid}-${Date.now()}.tmp`);
  try {
    await fs.writeFile(temporary, after, { encoding: 'utf8', flag: 'wx' });
    if (before !== null) {
      const existing = await fs.stat(absolute);
      await fs.chmod(temporary, existing.mode);
    }
    await fs.rename(temporary, absolute);
  } finally {
    await fs.unlink(temporary).catch(() => undefined);
  }
  ctx.changedFiles.add(absolute);
  return ok(`${request.action === 'create' ? 'Created' : 'Updated'} ${relative} (${after.split('\n').length} lines).`);
}

async function writeFile(
  ctx: ToolContext,
  target: string,
  content: string,
  reason?: string,
): Promise<ToolResult<string>> {
  const resolved = resolveWorkspacePath(ctx.workspaceRoot, target);
  if (!resolved.success) return fail(resolved.error!);
  const absolute = resolved.data!;
  const real = await validateWorkspaceRealPath(ctx.workspaceRoot, absolute, { forWrite: true });
  if (!real.success) return fail(real.error!);
  const before = await readIfExists(absolute);
  return commitEdit(ctx, absolute, target, before, content, reason ?? 'write file');
}

interface PatchBlock {
  search: string;
  replace: string;
}

/** Parses `<<<<<<< SEARCH / ======= / >>>>>>> REPLACE` blocks. */
export function parsePatch(patch: string): ToolResult<PatchBlock[]> {
  const blocks: PatchBlock[] = [];
  const re = /<{5,9} SEARCH\s*\n([\s\S]*?)\n?={5,9}\s*\n([\s\S]*?)\n?>{5,9} REPLACE/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(patch)) !== null) {
    blocks.push({ search: match[1], replace: match[2] });
  }
  if (blocks.length === 0) {
    return fail('The patch is malformed: no "<<<<<<< SEARCH / ======= / >>>>>>> REPLACE" block was found.');
  }
  return ok(blocks);
}

export function applyPatchBlocks(source: string, blocks: PatchBlock[]): ToolResult<string> {
  let result = source;
  for (const [index, block] of blocks.entries()) {
    if (block.search === '') return fail(`Patch block ${index + 1} has an empty SEARCH section.`);
    const first = result.indexOf(block.search);
    if (first === -1) {
      return fail(
        `Patch block ${index + 1} could not be applied: the SEARCH text was not found. ` +
          'Read the file again and copy the exact lines.',
      );
    }
    if (result.indexOf(block.search, first + 1) !== -1) {
      return fail(
        `Patch block ${index + 1} is ambiguous: the SEARCH text appears more than once. Include more surrounding lines.`,
      );
    }
    result = result.slice(0, first) + block.replace + result.slice(first + block.search.length);
  }
  return ok(result);
}

async function applyPatch(
  ctx: ToolContext,
  target: string,
  patch: string,
  reason?: string,
): Promise<ToolResult<string>> {
  const resolved = resolveWorkspacePath(ctx.workspaceRoot, target);
  if (!resolved.success) return fail(resolved.error!);
  const absolute = resolved.data!;
  const real = await validateWorkspaceRealPath(ctx.workspaceRoot, absolute, { forWrite: true });
  if (!real.success) return fail(real.error!);

  const before = await readIfExists(absolute);
  if (before === null) return fail(`Cannot patch ${target}: the file does not exist. Use write_file to create it.`);

  const blocks = parsePatch(patch);
  if (!blocks.success) return fail(blocks.error!);

  const applied = applyPatchBlocks(before, blocks.data!);
  if (!applied.success) return fail(applied.error!);

  return commitEdit(ctx, absolute, target, before, applied.data!, reason ?? 'apply patch');
}

/* -------------------------------------------------------------- command */

async function runCommand(ctx: ToolContext, command: string, reason?: string): Promise<ToolResult<string>> {
  const checked = checkCommand(command);
  if (!checked.success) return fail(checked.error!);
  const safe = checked.data!;
  if (ctx.signal?.aborted) return fail('Command cancelled.');

  if (ctx.config.requireCommandApproval) {
    let approved = false;
    try {
      approved = await ctx.approvals.approveCommand(safe, reason ?? (isSafeCommand(safe) ? 'validation step' : 'requested command'));
    } catch {
      approved = false;
    }
    if (!approved) return fail(`Command "${safe}" was declined by the user.`);
  } else if (!isSafeCommand(safe)) {
    return fail(`Command "${safe}" requires approval because it is not a recognised validation command.`);
  }

  if (ctx.signal?.aborted) return fail('Command cancelled.');
  if (ctx.approvals.execute) return ctx.approvals.execute(safe);

  const argv = splitCommand(safe);
  if (!argv.success) return fail(argv.error!);

  return new Promise<ToolResult<string>>((resolve) => {
    const grouped = process.platform !== 'win32';
    const child = spawn(argv.data![0], argv.data!.slice(1), {
      cwd: ctx.workspaceRoot,
      shell: false,
      detached: grouped,
      env: { ...process.env, CI: '1', NO_COLOR: '1' },
    });

    let output = '';
    let discarded = 0;
    const append = (value: unknown) => {
      const text = String(value);
      output += text;
      if (output.length > LIMITS.commandOutputChars * 2) {
        const remove = output.length - LIMITS.commandOutputChars * 2;
        output = output.slice(remove);
        discarded += remove;
      }
    };
    let settled = false;
    const finish = (result: ToolResult<string>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const terminate = () => {
      if (grouped && child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      } else child.kill('SIGKILL');
    };
    const timer = setTimeout(() => {
      terminate();
      finish(fail(`Command "${safe}" timed out after 120s.\n${truncate(output, LIMITS.commandOutputChars, 'output')}`));
    }, 120_000);

    const onAbort = () => {
      terminate();
      finish(fail('Command cancelled.'));
    };
    if (ctx.signal?.aborted) return onAbort();
    ctx.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    child.on('error', (err) => finish(fail(`Could not run "${safe}": ${err.message}`)));
    child.on('close', (code) => {
      ctx.signal?.removeEventListener('abort', onAbort);
      const prefix = discarded ? `… [${discarded} earlier output characters discarded]\n` : '';
      const body = prefix + truncate(output.trim() || '(no output)', LIMITS.commandOutputChars, 'output');
      if (code === 0) return finish(ok(`$ ${safe}\nExit code 0\n${body}`));
      finish(fail(`$ ${safe}\nExit code ${code}\n${body}`));
    });
  });
}

/** Splits a reviewed command without invoking a shell. */
export function splitCommand(command: string): ToolResult<string[]> {
  const args: string[] = [];
  let value = '';
  let started = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"' && i + 1 < command.length && /["\\]/.test(command[i + 1])) value += command[++i];
      else value += ch;
    } else if (ch === '"' || ch === "'") { quote = ch; started = true; }
    else if (/\s/.test(ch)) {
      if (started) { args.push(value); value = ''; started = false; }
    } else if (ch === '\\' && i + 1 < command.length && /[\s"'\\]/.test(command[i + 1])) {
      value += command[++i];
      started = true;
    } else { value += ch; started = true; }
  }
  if (quote) return fail('Command contains an unterminated quote.');
  if (started) args.push(value);
  return args.length ? ok(args) : fail('No executable was provided.');
}

/** Human-readable preview of a proposed edit, shared by CLI and extension. */
export function previewEdit(req: EditRequest): string {
  return [
    `File: ${req.path}`,
    `Action: ${req.action}`,
    `Reason: ${req.reason}`,
    '',
    renderDiff(req.before, req.after),
  ].join('\n');
}
