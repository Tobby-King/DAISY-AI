import * as fs from 'fs/promises';
import * as path from 'path';
import { spawn } from 'child_process';
import fg from 'fast-glob';
import { z } from 'zod';
import { CodeIndex, findSymbol } from './codeIndex';
import { LIMITS, truncate } from './context';
import { gitCommit, gitDiff, gitStatus, describeStatus, renderDiff } from './git';
import { recordChange } from './history';
import { canUseTool, checkCommand, IGNORE_GLOBS, isBinaryPath, isIgnoredPath, isSafeCommand, isSecretPath, resolveWorkspacePath, validateWorkspaceRealPath } from './permissions';
import {
  Approvals,
  ApprovalDecision,
  DaisyConfig,
  EditRequest,
  fail,
  isApproved,
  Mode,
  ok,
  ToolCall,
  ToolName,
  ToolResult,
} from './types';

/**
 * Approvals the user answered "always" to. Session-scoped and in memory only:
 * it is never written to disk and never survives a restart, so the strict
 * ask-every-time default returns on the next run.
 */
export interface SessionPolicy {
  alwaysEdits: boolean;
  alwaysCommands: boolean;
}

export function newSessionPolicy(): SessionPolicy {
  return { alwaysEdits: false, alwaysCommands: false };
}

export interface ToolContext {
  workspaceRoot: string;
  mode: Mode;
  config: DaisyConfig;
  approvals: Approvals;
  /** Absolute paths written during this run. */
  changedFiles: Set<string>;
  /**
   * Output of commands already run in this request, cleared whenever a file
   * changes. Models re-run the same verification command several times in a
   * row; replaying the result costs nothing and saves a 60–90s turn each time.
   */
  commandCache?: Map<string, string>;
  signal?: AbortSignal;
  /** Cached code index for this workspace, when one has been built. */
  index?: CodeIndex | null;
  /** Session-scoped "always allow" answers. */
  policy?: SessionPolicy;
  /** Commands run during this request, for the run summary. */
  commands?: Array<{ command: string; passed: boolean }>;
}

export const TOOL_NAMES: ToolName[] = [
  'list_files',
  'read_file',
  'search_text',
  'find_symbol',
  'write_file',
  'apply_patch',
  'delete_file',
  'rename_file',
  'run_command',
  'git_status',
  'git_diff',
  'git_commit',
];

/** Compact tool reference injected into the system prompt. */
export const TOOL_REFERENCE = `list_files    {"glob"?: string}                       list workspace files (default "**/*")
read_file     {"path": string}                         read a text file
search_text   {"query": string, "glob"?: string}       search file contents, case-insensitive. A plain word
              works best; a regular expression is accepted. An empty result means "not found by this
              query" — it does NOT prove the feature is absent, so try a simpler word before concluding.
find_symbol   {"name": string}                         where a function, class or type is declared
write_file    {"path": string, "content": string, "reason": string}   create or replace a file (build mode, needs approval)
apply_patch   {"path": string, "patch": string, "reason": string}     targeted edit (build mode, needs approval)
delete_file   {"path": string, "reason": string}       delete a file (build mode, needs approval)
rename_file   {"path": string, "target": string, "reason": string}    move or rename a file (build mode, needs approval)
run_command   {"command": string, "reason": string}    run one direct process (build mode, always needs approval)
git_status    {}                                       branch and uncommitted changes
git_diff      {"path"?: string}                        current Git diff
git_commit    {"message": string, "reason": string}    commit the current changes (build mode, needs approval; never pushes)`;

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
  find_symbol: z.object({ name: z.string() }),
  write_file: z.object({ path: z.string(), content: z.string(), reason: z.string().optional() }),
  apply_patch: z.object({ path: z.string(), patch: z.string(), reason: z.string().optional() }),
  delete_file: z.object({ path: z.string(), reason: z.string().optional() }),
  rename_file: z.object({ path: z.string(), target: z.string(), reason: z.string().optional() }),
  run_command: z.object({ command: z.string(), reason: z.string().optional() }),
  git_status: z.object({}).passthrough(),
  git_diff: z.object({ path: z.string().optional() }),
  git_commit: z.object({ message: z.string(), reason: z.string().optional() }),
} as const;

const MAX_EDIT_FILE_BYTES = 2 * 1024 * 1024;

/** Concrete argument shapes, quoted back when a model gets them wrong. */
const ARG_EXAMPLES: Record<ToolName, string> = {
  list_files: '{"tool":"list_files","args":{"glob":"src/**/*.ts"}}',
  read_file: '{"tool":"read_file","args":{"path":"src/index.ts"}}',
  search_text: '{"tool":"search_text","args":{"query":"login","glob":"src/**/*.ts"}}',
  find_symbol: '{"tool":"find_symbol","args":{"name":"applyPatch"}}',
  write_file: '{"tool":"write_file","args":{"path":"src/new.ts","content":"...","reason":"why"}}',
  apply_patch:
    '{"tool":"apply_patch","args":{"path":"src/index.ts","patch":"<<<<<<< SEARCH\\nold line\\n=======\\nnew line\\n>>>>>>> REPLACE","reason":"why"}}',
  delete_file: '{"tool":"delete_file","args":{"path":"src/old.ts","reason":"why"}}',
  rename_file: '{"tool":"rename_file","args":{"path":"src/old.ts","target":"src/new.ts","reason":"why"}}',
  run_command: '{"tool":"run_command","args":{"command":"npm test","reason":"why"}}',
  git_status: '{"tool":"git_status","args":{}}',
  git_diff: '{"tool":"git_diff","args":{}}',
  git_commit: '{"tool":"git_commit","args":{"message":"Add input validation","reason":"why"}}',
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

/**
 * Per-tool aliases, applied before the shared ones. Some names mean different
 * things depending on the tool — `target` is the destination of a rename but
 * the subject of every other file tool — so the tool has the final say.
 */
const TOOL_ARG_ALIASES: Partial<Record<ToolName, Record<string, string>>> = {
  find_symbol: { query: 'name', symbol: 'name', identifier: 'name', function: 'name', search: 'name' },
  rename_file: {
    target: 'target',
    to: 'target',
    dest: 'target',
    destination: 'target',
    new_path: 'target',
    newPath: 'target',
    new_name: 'target',
    from: 'path',
    source: 'path',
    old_path: 'path',
    oldPath: 'path',
  },
  git_commit: { message: 'message', msg: 'message', summary: 'message', text: 'message', title: 'message' },
};

export function normaliseArgs(args: Record<string, unknown>, tool?: ToolName): Record<string, unknown> {
  const specific = (tool && TOOL_ARG_ALIASES[tool]) || {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    const canonical = specific[key] ?? ARG_ALIASES[key] ?? key;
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

  const parsed = schemas[name].safeParse(normaliseArgs(call.args ?? {}, name));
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
      case 'find_symbol':
        return await findSymbolTool(ctx, args.name);
      case 'write_file':
        return await writeFile(ctx, args.path, args.content, args.reason);
      case 'apply_patch':
        return await applyPatch(ctx, args.path, args.patch, args.reason);
      case 'delete_file':
        return await deleteFile(ctx, args.path, args.reason);
      case 'rename_file':
        return await renameFile(ctx, args.path, args.target, args.reason);
      case 'run_command':
        return await runCommand(ctx, args.command, args.reason);
      case 'git_status':
        return await statusTool(ctx);
      case 'git_diff':
        return await diffTool(ctx, args.path);
      case 'git_commit':
        return await commitTool(ctx, args.message, args.reason);
    }
  } catch (err) {
    return fail(`${name} failed: ${(err as Error).message}`);
  }
}

/* ---------------------------------------------------------------- reads */

async function listFiles(ctx: ToolContext, glob?: string): Promise<ToolResult<string>> {
  const pattern = glob && glob.trim() ? glob.trim() : '**/*';
  const valid = validateGlob(pattern);
  if (!valid.success) return fail(valid.error!);

  const files = await fg(pattern, {
    cwd: ctx.workspaceRoot,
    ignore: IGNORE_GLOBS,
    onlyFiles: true,
    dot: false,
    followSymbolicLinks: false,
    suppressErrors: true,
  });
  const visible = files.filter((file) => !isSecretPath(file) && !isIgnoredPath(file) && !isBinaryPath(file));
  if (visible.length === 0) return ok(`No files matched "${pattern}".`);

  const shown = visible.filter(hasSafeDisplayPath).slice(0, LIMITS.listedFiles).sort();
  const extra = visible.length - shown.length;
  return ok(shown.join('\n') + (extra > 0 ? `\n… ${extra} more file(s) not shown` : ''));
}

async function readFile(ctx: ToolContext, target: string): Promise<ToolResult<string>> {
  const resolved = resolveWorkspacePath(ctx.workspaceRoot, target);
  if (!resolved.success) return fail(resolved.error!);
  const real = await validateWorkspaceRealPath(ctx.workspaceRoot, resolved.data!);
  if (!real.success) return fail(real.error!);

  let content: string;
  try {
    content = await readTextPrefix(real.data!, LIMITS.fileChars + 1);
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
  const valid = validateGlob(pattern);
  if (!valid.success) return fail(valid.error!);

  const matched = await fg(pattern, {
    cwd: ctx.workspaceRoot,
    ignore: IGNORE_GLOBS,
    onlyFiles: true,
    dot: false,
    followSymbolicLinks: false,
    suppressErrors: true,
  });
  const files = matched.filter((file) => hasSafeDisplayPath(file) && !isSecretPath(file) && !isIgnoredPath(file) && !isBinaryPath(file));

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
  // Only a linear-time subset is accepted. Repetition and grouping can create
  // catastrophic backtracking in JavaScript's regular-expression engine.
  const withoutSafeClassRepeats = query.replace(/\\[sSdDwW][+*?]?/g, '');
  const repeats = query.match(/[+*?]/g)?.length ?? 0;
  if (/[()*+?{}]/.test(withoutSafeClassRepeats) || repeats > 1 || query.length > 200) return null;
  try {
    return new RegExp(query, 'i');
  } catch {
    return null;
  }
}

/**
 * Answers "where is X defined" from the cached index. Without an index this
 * says so plainly rather than pretending the symbol does not exist, and
 * points at the search that would find it.
 */
async function findSymbolTool(ctx: ToolContext, name: string): Promise<ToolResult<string>> {
  const needle = (name ?? '').trim();
  if (!needle) return fail('No symbol name was provided.');
  if (!ctx.index) {
    return ok(
      `No code index has been built for this workspace, so find_symbol cannot answer. ` +
        `Use search_text with {"query":"${needle.slice(0, 60)}"} instead.`,
    );
  }
  const hits = findSymbol(ctx.index, needle);
  if (hits.length === 0) {
    return ok(
      `"${needle}" is not declared in any indexed file. The index covers ${ctx.index.files.length} file(s) ` +
        'and may be out of date — search_text will check the current contents.',
    );
  }
  return ok(
    `${hits.length} declaration(s) matching "${needle}":\n` +
      hits.map((hit) => `${hit.path}: ${hit.symbol}`).join('\n'),
  );
}

async function statusTool(ctx: ToolContext): Promise<ToolResult<string>> {
  const status = await gitStatus(ctx.workspaceRoot);
  if (!status.success) return fail(status.error!);
  const s = status.data!;
  if (!s.isRepo) return ok('This workspace is not a Git repository.');
  const lines = [describeStatus(s)];
  if (s.changed.length) lines.push('Modified:\n' + s.changed.filter(hasSafeDisplayPath).map((f) => `  ${f}`).join('\n'));
  if (s.untracked.length) lines.push('Untracked:\n' + s.untracked.filter(hasSafeDisplayPath).slice(0, 40).map((f) => `  ${f}`).join('\n'));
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
    return await readTextLimited(absolute, MAX_EDIT_FILE_BYTES);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

async function readTextLimited(absolute: string, maxBytes: number): Promise<string> {
  const stat = await fs.stat(absolute);
  if (stat.size > maxBytes) throw new Error(`File exceeds the ${maxBytes}-byte safety limit.`);
  return fs.readFile(absolute, 'utf8');
}

async function readTextPrefix(absolute: string, maxBytes: number): Promise<string> {
  const handle = await fs.open(absolute, 'r');
  try {
    const buffer = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}

function validateGlob(pattern: string): ToolResult<true> {
  if (pattern.includes('\0')) return fail('Glob contains an invalid character.');
  if (pattern.includes('..')) return fail('Glob patterns may not traverse outside the workspace.');
  if (path.isAbsolute(pattern) || path.win32.isAbsolute(pattern) || pattern.startsWith('\\\\')) {
    return fail('Absolute glob patterns are not allowed.');
  }
  if (pattern.length > 500) return fail('Glob pattern is too long.');
  return ok(true);
}

function hasSafeDisplayPath(file: string): boolean {
  return !/[\x00-\x1f\x7f]/.test(file);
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
  if (Buffer.byteLength(after, 'utf8') > MAX_EDIT_FILE_BYTES) {
    return fail(`Change to ${relative} exceeds the ${MAX_EDIT_FILE_BYTES}-byte safety limit.`);
  }
  if (before === after) return ok(`No change needed: ${relative} already has this content.`);

  const request: EditRequest = {
    path: relative,
    action: before === null ? 'create' : 'update',
    reason: reason || 'requested change',
    before: before ?? '',
    after,
  };

  if (!(await requestEditApproval(ctx, request))) {
    return fail(`Change to ${relative} was declined by the user.`);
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
    const latest = await readIfExists(absolute);
    if (latest !== before) return fail(`Change to ${relative} was not applied because the file changed while writing.`);
    await fs.rename(temporary, absolute);
  } finally {
    await fs.unlink(temporary).catch(() => undefined);
  }
  ctx.changedFiles.add(absolute);
  // The tree changed, so every earlier command result is now stale. Tests and
  // builds must really re-run after an edit — that is the whole point of them.
  ctx.commandCache?.clear();
  await journal(ctx, {
    action: request.action,
    path: relative,
    before,
    after,
    reason: request.reason,
  });
  return ok(`${request.action === 'create' ? 'Created' : 'Updated'} ${relative} (${after.split('\n').length} lines).`);
}

/**
 * Asks the host to approve an edit, honouring a session-scoped "always".
 * A thrown or malformed answer is treated as a refusal.
 */
async function requestEditApproval(ctx: ToolContext, request: EditRequest): Promise<boolean> {
  if (ctx.policy?.alwaysEdits) return true;
  let decision: ApprovalDecision = false;
  try {
    decision = await ctx.approvals.approveEdit(request);
  } catch {
    decision = false;
  }
  if (decision === 'always' && ctx.policy) ctx.policy.alwaysEdits = true;
  return isApproved(decision);
}

async function requestCommandApproval(ctx: ToolContext, command: string, detail: string): Promise<boolean> {
  if (ctx.policy?.alwaysCommands) return true;
  let decision: ApprovalDecision = false;
  try {
    decision = await ctx.approvals.approveCommand(command, detail);
  } catch {
    decision = false;
  }
  if (decision === 'always' && ctx.policy) ctx.policy.alwaysCommands = true;
  return isApproved(decision);
}

/** Records a change so `daisy undo` can reverse it. Never fails the edit. */
async function journal(
  ctx: ToolContext,
  change: { action: EditRequest['action']; path: string; target?: string; before: string | null; after: string | null; reason: string },
): Promise<void> {
  try {
    await recordChange(ctx.workspaceRoot, change);
  } catch {
    /* undo is a convenience; losing a journal entry must not fail the edit */
  }
}

async function writeFile(
  ctx: ToolContext,
  target: string,
  content: string,
  reason?: string,
): Promise<ToolResult<string>> {
  const resolved = resolveWorkspacePath(ctx.workspaceRoot, target);
  if (!resolved.success) return fail(resolved.error!);
  let absolute = resolved.data!;
  const real = await validateWorkspaceRealPath(ctx.workspaceRoot, absolute, { forWrite: true });
  if (!real.success) return fail(real.error!);
  absolute = real.data!;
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
  let cursor = 0;
  while ((match = re.exec(patch)) !== null) {
    if (patch.slice(cursor, match.index).trim()) return fail('The patch is malformed: unexpected text outside a patch block.');
    blocks.push({ search: match[1], replace: match[2] });
    cursor = re.lastIndex;
  }
  if (blocks.length === 0) {
    return fail('The patch is malformed: no "<<<<<<< SEARCH / ======= / >>>>>>> REPLACE" block was found.');
  }
  if (patch.slice(cursor).trim()) return fail('The patch is malformed: incomplete or unexpected trailing text.');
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

/**
 * Deletes a file after approval. The previous contents go to the undo
 * journal, so a mistaken deletion is recoverable with `daisy undo`.
 */
async function deleteFile(ctx: ToolContext, target: string, reason?: string): Promise<ToolResult<string>> {
  const resolved = resolveWorkspacePath(ctx.workspaceRoot, target);
  if (!resolved.success) return fail(resolved.error!);
  const real = await validateWorkspaceRealPath(ctx.workspaceRoot, resolved.data!, { forWrite: true });
  if (!real.success) return fail(real.error!);
  const absolute = real.data!;

  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(absolute);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return fail(`Cannot delete ${target}: the file does not exist.`);
    return fail(`Could not delete ${target}: ${(err as Error).message}`);
  }
  if (stat.isDirectory()) return fail(`Cannot delete ${target}: it is a directory. DAISY only deletes single files.`);
  if (stat.size > MAX_EDIT_FILE_BYTES) {
    return fail(`Cannot delete ${target}: it exceeds the ${MAX_EDIT_FILE_BYTES}-byte safety limit, so it could not be undone.`);
  }

  const before = await readIfExists(absolute);
  if (ctx.signal?.aborted) return fail('Deletion cancelled.');

  const request: EditRequest = {
    path: target,
    action: 'delete',
    reason: reason || 'requested deletion',
    before: before ?? '',
    after: '',
  };
  if (!(await requestEditApproval(ctx, request))) return fail(`Deleting ${target} was declined by the user.`);
  if (ctx.signal?.aborted) return fail('Deletion cancelled.');

  // Approval applied to the file as it was shown; refuse if it moved on.
  const current = await readIfExists(absolute);
  if (current !== before) return fail(`${target} was not deleted because it changed during approval.`);

  try {
    await fs.unlink(absolute);
  } catch (err) {
    return fail(`Could not delete ${target}: ${(err as Error).message}`);
  }
  ctx.changedFiles.add(absolute);
  ctx.commandCache?.clear();
  await journal(ctx, { action: 'delete', path: target, before, after: null, reason: request.reason });
  return ok(`Deleted ${target}. Use "daisy undo" to restore it.`);
}

/** Moves or renames a file after approval. Both ends must be in the workspace. */
async function renameFile(
  ctx: ToolContext,
  source: string,
  destination: string,
  reason?: string,
): Promise<ToolResult<string>> {
  const from = resolveWorkspacePath(ctx.workspaceRoot, source);
  if (!from.success) return fail(from.error!);
  const to = resolveWorkspacePath(ctx.workspaceRoot, destination);
  if (!to.success) return fail(to.error!);

  const realFrom = await validateWorkspaceRealPath(ctx.workspaceRoot, from.data!, { forWrite: true });
  if (!realFrom.success) return fail(realFrom.error!);
  const realTo = await validateWorkspaceRealPath(ctx.workspaceRoot, to.data!, { forWrite: true });
  if (!realTo.success) return fail(realTo.error!);
  if (realFrom.data === realTo.data) return fail('The source and destination are the same file.');

  const before = await readIfExists(realFrom.data!);
  if (before === null) return fail(`Cannot rename ${source}: the file does not exist.`);
  if ((await readIfExists(realTo.data!)) !== null) {
    return fail(`Cannot rename ${source}: ${destination} already exists.`);
  }
  if (ctx.signal?.aborted) return fail('Rename cancelled.');

  const request: EditRequest = {
    path: source,
    target: destination,
    action: 'rename',
    reason: reason || 'requested rename',
    before,
    after: before,
  };
  if (!(await requestEditApproval(ctx, request))) return fail(`Renaming ${source} was declined by the user.`);
  if (ctx.signal?.aborted) return fail('Rename cancelled.');

  try {
    await fs.mkdir(path.dirname(realTo.data!), { recursive: true });
    await fs.rename(realFrom.data!, realTo.data!);
  } catch (err) {
    return fail(`Could not rename ${source}: ${(err as Error).message}`);
  }
  ctx.changedFiles.add(realTo.data!);
  ctx.commandCache?.clear();
  await journal(ctx, { action: 'rename', path: source, target: destination, before, after: before, reason: request.reason });
  return ok(`Renamed ${source} → ${destination}. Imports referring to the old path still need updating.`);
}

/**
 * Commits the current changes. Approval goes through the command surface,
 * because a commit is closer to running `git commit` than to editing a file.
 * DAISY still never pushes.
 */
async function commitTool(ctx: ToolContext, message: string, reason?: string): Promise<ToolResult<string>> {
  const subject = (message ?? '').trim();
  if (!subject) return fail('A commit message is required.');
  if (subject.length > 500) return fail('The commit message is too long.');

  const status = await gitStatus(ctx.workspaceRoot);
  if (!status.success) return fail(status.error!);
  if (!status.data!.isRepo) return fail('This workspace is not a Git repository.');
  const pending = [...status.data!.changed, ...status.data!.untracked];
  if (pending.length === 0) return fail('There is nothing to commit.');
  if (ctx.signal?.aborted) return fail('Commit cancelled.');

  const detail = [
    reason || 'commit the current changes',
    `Files (${pending.length}):`,
    ...pending.slice(0, 20).map((f) => `  ${f}`),
    pending.length > 20 ? `  … ${pending.length - 20} more` : '',
    status.data!.hidden ? `${status.data!.hidden} protected path(s) are excluded.` : '',
  ]
    .filter(Boolean)
    .join('\n');

  if (!(await requestCommandApproval(ctx, `git commit -m "${subject}"`, detail))) {
    return fail('The commit was declined by the user.');
  }
  if (ctx.signal?.aborted) return fail('Commit cancelled.');

  const committed = await gitCommit(ctx.workspaceRoot, subject, pending);
  if (!committed.success) return fail(committed.error!);
  ctx.commands?.push({ command: `git commit -m "${subject}"`, passed: true });
  return ok(committed.data!);
}

async function applyPatch(
  ctx: ToolContext,
  target: string,
  patch: string,
  reason?: string,
): Promise<ToolResult<string>> {
  const resolved = resolveWorkspacePath(ctx.workspaceRoot, target);
  if (!resolved.success) return fail(resolved.error!);
  let absolute = resolved.data!;
  const real = await validateWorkspaceRealPath(ctx.workspaceRoot, absolute, { forWrite: true });
  if (!real.success) return fail(real.error!);
  absolute = real.data!;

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

  const argv = splitCommand(safe);
  if (!argv.success) return fail(argv.error!);

  // Nothing has changed on disk since this succeeded, so it would produce the
  // same output. Replay it instead of spending another turn, and do not ask
  // for approval again — no process is started.
  const cached = ctx.commandCache?.get(safe);
  if (cached !== undefined) {
    return ok(
      `${cached}\n\n[Replayed: "${safe}" already ran in this request and no file has changed since. ` +
        'It was not run again. Edit a file first if you need a fresh result, or move on.]',
    );
  }

  const detail = await commandApprovalDetail(ctx.workspaceRoot, argv.data!, reason);
  if (!(await requestCommandApproval(ctx, safe, detail))) {
    return fail(`Command "${safe}" was declined by the user.`);
  }
  if (ctx.signal?.aborted) return fail('Command cancelled.');

  return new Promise<ToolResult<string>>((resolve) => {
    const grouped = process.platform !== 'win32';
    const child = spawn(windowsExecutable(argv.data![0]), argv.data!.slice(1), {
      cwd: ctx.workspaceRoot,
      shell: false,
      detached: grouped,
      env: commandEnvironment(ctx.workspaceRoot),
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
      ctx.commands?.push({ command: safe, passed: code === 0 });
      if (code === 0) {
        const success = `$ ${safe}\nExit code 0\n${body}`;
        // Only successful runs are replayable; a failure may be flaky or
        // depend on state the model is about to change.
        (ctx.commandCache ??= new Map()).set(safe, success);
        return finish(ok(success));
      }
      finish(fail(`$ ${safe}\nExit code ${code}\n${body}`));
    });
  });
}

/**
 * Node spawns without a shell, and on Windows `npm`, `npx`, `yarn` and `pnpm`
 * are batch scripts rather than executables — spawning the bare name fails
 * with ENOENT. Nothing else about the reviewed command changes.
 */
export function windowsExecutable(executable: string): string {
  if (process.platform !== 'win32') return executable;
  if (path.extname(executable)) return executable;
  const scripts = new Set(['npm', 'npx', 'yarn', 'pnpm', 'tsc', 'vitest', 'jest', 'eslint', 'prettier', 'code']);
  return scripts.has(path.basename(executable).toLowerCase()) ? `${executable}.cmd` : executable;
}

function commandEnvironment(root: string): NodeJS.ProcessEnv {
  const resolvedRoot = path.resolve(root);
  const safePath = (process.env.PATH || '')
    .split(path.delimiter)
    .filter((entry) => {
      if (!entry || !path.isAbsolute(entry)) return false;
      const relative = path.relative(resolvedRoot, path.resolve(entry));
      return relative.startsWith('..') || path.isAbsolute(relative);
    })
    .join(path.delimiter);
  return {
    PATH: safePath,
    SystemRoot: process.env.SystemRoot,
    WINDIR: process.env.WINDIR,
    PATHEXT: process.env.PATHEXT,
    ComSpec: process.env.ComSpec,
    TMPDIR: process.env.TMPDIR,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    LANG: process.env.LANG,
    LC_ALL: process.env.LC_ALL,
    CI: '1',
    NO_COLOR: '1',
    npm_config_update_notifier: 'false',
  };
}

async function commandApprovalDetail(root: string, argv: string[], reason?: string): Promise<string> {
  const lines = [reason || (isSafeCommand(argv.join(' ')) ? 'validation step' : 'requested command')];
  const executable = path.basename(argv[0]).toLowerCase().replace(/\.cmd$/, '');
  if (executable === 'npm' || executable === 'pnpm' || executable === 'yarn') {
    const script = executable === 'npm' && argv[1] === 'run' ? argv[2] : argv[1];
    if (script && !script.startsWith('-')) {
      try {
        const pkg = JSON.parse(await readTextLimited(path.join(root, 'package.json'), 1024 * 1024));
        const expansion = pkg?.scripts?.[script];
        if (typeof expansion === 'string') lines.push(`Package script expands to: ${expansion}`);
      } catch {
        lines.push('Package script could not be inspected.');
      }
    }
  }
  return lines.join('\n');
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
  const header = [
    `File: ${req.path}${req.action === 'rename' ? ` → ${req.target}` : ''}`,
    `Action: ${req.action}`,
    `Reason: ${req.reason}`,
  ].join('\n');

  if (req.action === 'rename') {
    return `${header}\n\n  ${req.path}\n→ ${req.target}\n(${req.before.split('\n').length} line(s) moved unchanged)`;
  }
  if (req.action === 'delete') {
    return `${header}\n\n${renderDiff(req.before, '')}`;
  }
  return `${header}\n\n${renderDiff(req.before, req.after)}`;
}
