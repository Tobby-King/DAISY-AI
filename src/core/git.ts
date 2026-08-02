import { spawn } from 'child_process';
import * as path from 'path';
import { isBinaryPath, isIgnoredPath, isSecretPath } from './permissions';
import { fail, ok, ToolResult } from './types';

const MAX_GIT_OUTPUT = 2 * 1024 * 1024;
const GIT_TIMEOUT_MS = 15_000;
const MAX_DIFF_FILES = 200;

export interface GitSummary {
  isRepo: boolean;
  branch: string;
  clean: boolean;
  changed: string[];
  untracked: string[];
  hidden: number;
}

function protectedPath(file: string): boolean {
  return /[\x00-\x1f\x7f]/.test(file) || isSecretPath(file) || isIgnoredPath(file) || isBinaryPath(file);
}

async function runGit(root: string, args: string[], maxBytes = MAX_GIT_OUTPUT): Promise<ToolResult<string>> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = {
      PATH: safeExecutablePath(root),
      SystemRoot: process.env.SystemRoot,
      WINDIR: process.env.WINDIR,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'core.fsmonitor',
      GIT_CONFIG_VALUE_0: 'false',
      GIT_CONFIG_KEY_1: 'core.hooksPath',
      GIT_CONFIG_VALUE_1: pathForNullDevice(),
      GIT_OPTIONAL_LOCKS: '0',
      GIT_TERMINAL_PROMPT: '0',
      GIT_PAGER: 'cat',
    };
    const child = spawn('git', args, { cwd: root, shell: false, env });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let stderr = '';
    let settled = false;
    const finish = (result: ToolResult<string>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(fail(`Git command timed out after ${GIT_TIMEOUT_MS / 1000}s.`));
    }, GIT_TIMEOUT_MS);
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        child.kill('SIGKILL');
        finish(fail(`Git output exceeded the ${maxBytes}-byte safety limit.`));
      } else chunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 4000) stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => finish(fail(`Could not run Git: ${err.message}`)));
    child.on('close', (code) => {
      if (settled) return;
      if (code !== 0) return finish(fail(stderr.trim() || `Git exited with code ${code}.`));
      finish(ok(Buffer.concat(chunks).toString('utf8')));
    });
  });
}

function safeExecutablePath(root: string): string {
  const resolvedRoot = path.resolve(root);
  return (process.env.PATH || '')
    .split(path.delimiter)
    .filter((entry) => {
      if (!entry || !path.isAbsolute(entry)) return false;
      const relative = path.relative(resolvedRoot, path.resolve(entry));
      return relative.startsWith('..') || path.isAbsolute(relative);
    })
    .join(path.delimiter);
}

function pathForNullDevice(): string {
  return process.platform === 'win32' ? 'NUL' : '/dev/null';
}

export async function isRepo(root: string): Promise<boolean> {
  const result = await runGit(root, ['rev-parse', '--is-inside-work-tree'], 1024);
  return result.success && result.data?.trim() === 'true';
}

export async function gitStatus(root: string): Promise<ToolResult<GitSummary>> {
  if (!(await isRepo(root))) return ok({ isRepo: false, branch: '', clean: true, changed: [], untracked: [], hidden: 0 });
  const [raw, branchResult] = await Promise.all([
    runGit(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']),
    runGit(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], 4096),
  ]);
  if (!raw.success) return fail(`Git status failed: ${raw.error}`);

  const changed: string[] = [];
  const untracked: string[] = [];
  let hidden = 0;
  const entries = raw.data!.split('\0');
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry) continue;
    const code = entry.slice(0, 2);
    const file = entry.slice(3);
    const renamed = /[RC]/.test(code);
    const old = renamed ? entries[++i] ?? '' : '';
    if (protectedPath(file) || (old && protectedPath(old))) {
      hidden++;
      continue;
    }
    if (code === '??') untracked.push(file);
    else changed.push(file);
  }
  return ok({
    isRepo: true,
    branch: branchResult.success ? branchResult.data!.trim() : '',
    clean: entries.filter(Boolean).length === 0,
    changed: [...new Set(changed)],
    untracked: [...new Set(untracked)],
    hidden,
  });
}

export async function gitDiff(root: string, file?: string): Promise<ToolResult<string>> {
  if (!(await isRepo(root))) return fail('This workspace is not a Git repository.');
  let files: string[];
  if (file) {
    if (protectedPath(file)) return fail(`Git diff refused protected path "${file}".`);
    files = [file];
  } else {
    const status = await gitStatus(root);
    if (!status.success) return fail(status.error!);
    files = status.data!.changed;
    if (files.length === 0) {
      return ok(status.data!.hidden ? `No displayable changes (${status.data!.hidden} protected path(s) hidden).` : 'No changes.');
    }
  }
  const omitted = Math.max(0, files.length - MAX_DIFF_FILES);
  files = files.slice(0, MAX_DIFF_FILES);
  const base = ['diff', '--no-ext-diff', '--no-textconv'];
  const [tracked, staged] = await Promise.all([
    runGit(root, [...base, '--', ...files]),
    runGit(root, [...base, '--cached', '--', ...files]),
  ]);
  if (!tracked.success) return fail(`Git diff failed: ${tracked.error}`);
  if (!staged.success) return fail(`Git staged diff failed: ${staged.error}`);
  const parts: string[] = [];
  if (staged.data!.trim()) parts.push('# Staged\n' + staged.data!.trim());
  if (tracked.data!.trim()) parts.push('# Unstaged\n' + tracked.data!.trim());
  if (omitted) parts.push(`# ${omitted} additional changed file(s) omitted by the safety limit.`);
  return ok(parts.length ? parts.join('\n\n') : 'No changes.');
}

/**
 * Commits the given paths with the given message.
 *
 * Protected paths are never staged, the message is passed as a single argv
 * element so it cannot inject arguments, and nothing is ever pushed. The
 * commit is made with `--no-verify` left off, so the project's own hooks are
 * skipped only because hooksPath is already redirected for every Git call.
 */
export async function gitCommit(root: string, message: string, files: string[]): Promise<ToolResult<string>> {
  if (!(await isRepo(root))) return fail('This workspace is not a Git repository.');
  const subject = message.trim();
  if (!subject) return fail('A commit message is required.');

  const staged = files.filter((file) => !protectedPath(file) && !file.startsWith('-'));
  if (staged.length === 0) return fail('There is nothing DAISY is allowed to commit.');

  const added = await runGit(root, ['add', '--', ...staged]);
  if (!added.success) return fail(`Git add failed: ${added.error}`);

  const committed = await runGit(root, ['commit', '-m', subject, '--', ...staged]);
  if (!committed.success) return fail(`Git commit failed: ${committed.error}`);

  const head = await runGit(root, ['rev-parse', '--short', 'HEAD'], 1024);
  const hash = head.success ? head.data!.trim() : '';
  return ok(
    `Committed ${staged.length} file(s)${hash ? ` as ${hash}` : ''}: ${subject}\n` +
      'Nothing was pushed — the commit is local.',
  );
}

/**
 * Warning shown before build mode touches files, so an uncommitted working
 * tree is never silently mixed with DAISY's changes. Returns null when there
 * is nothing to warn about. DAISY never commits on the user's behalf.
 */
export async function checkpointWarning(root: string): Promise<string | null> {
  const status = await gitStatus(root);
  if (!status.success || !status.data?.isRepo || status.data.clean) return null;
  const count = status.data.changed.length + status.data.untracked.length;
  return (
    `${count} uncommitted change${count === 1 ? '' : 's'} in this repository. ` +
    'Consider committing a checkpoint before letting DAISY edit files.'
  );
}

/** One-line status used in CLI and extension headers. */
export function describeStatus(s: GitSummary): string {
  if (!s.isRepo) return 'not a Git repository';
  if (s.clean) return `clean (${s.branch || 'no branch'})`;
  const n = s.changed.length + s.untracked.length + s.hidden;
  return `${n} uncommitted change${n === 1 ? '' : 's'} on ${s.branch || 'no branch'}`;
}

/**
 * Minimal line diff used to preview a proposed edit before approval.
 * Not a replacement for `git diff` — just enough to review a change.
 */
export function renderDiff(before: string, after: string, contextLines = 2): string {
  const a = before.split('\n');
  const b = after.split('\n');

  // Longest common subsequence table (files previewed here are small).
  const n = a.length;
  const m = b.length;
  if (n * m > 4_000_000) {
    return `- ${n} line(s) replaced\n+ ${m} line(s) written`;
  }
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const rows: Array<{ tag: ' ' | '-' | '+'; text: string }> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      rows.push({ tag: ' ', text: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      rows.push({ tag: '-', text: a[i++] });
    } else {
      rows.push({ tag: '+', text: b[j++] });
    }
  }
  while (i < n) rows.push({ tag: '-', text: a[i++] });
  while (j < m) rows.push({ tag: '+', text: b[j++] });

  // Keep only changed lines plus a little context.
  const keep = new Array<boolean>(rows.length).fill(false);
  rows.forEach((row, idx) => {
    if (row.tag === ' ') return;
    for (let k = Math.max(0, idx - contextLines); k <= Math.min(rows.length - 1, idx + contextLines); k++) {
      keep[k] = true;
    }
  });

  const out: string[] = [];
  let skipping = false;
  rows.forEach((row, idx) => {
    if (keep[idx]) {
      skipping = false;
      out.push(`${row.tag} ${row.text}`);
    } else if (!skipping) {
      skipping = true;
      out.push('  ...');
    }
  });
  return out.length ? out.join('\n') : '(no textual change)';
}
