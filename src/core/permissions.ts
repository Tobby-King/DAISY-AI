import * as path from 'path';
import * as fs from 'fs/promises';
import { fail, ok, Mode, ToolName, ToolResult } from './types';
import { isDocumentPath } from './documents';

/** Directories and patterns never scanned, read or written. */
export const IGNORED_DIRS = [
  'node_modules',
  '.git',
  'dist',
  'build',
  'coverage',
  '.next',
  '.cache',
  'out',
  '.turbo',
  'vendor',
];

export const IGNORE_GLOBS = [
  ...IGNORED_DIRS.map((d) => `**/${d}/**`),
  '**/*.lock',
  '**/*.lockb',
  '**/package-lock.json',
  '**/pnpm-lock.yaml',
  '**/yarn.lock',
];

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.icns', '.bmp', '.tiff',
  '.pdf', '.zip', '.gz', '.tar', '.tgz', '.bz2', '.7z', '.rar',
  '.mp3', '.mp4', '.mov', '.avi', '.wav', '.flac', '.ogg',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.wasm', '.node',
  '.class', '.jar', '.pyc', '.db', '.sqlite', '.sqlite3',
]);

/** Files that may hold credentials. Never read, never written. */
const SECRET_PATTERNS = [
  /(^|\/)\.env($|\.)/i,
  /(^|\/)\.npmrc$/i,
  /(^|\/)\.netrc$/i,
  /(^|\/)\.git-credentials$/i,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)$/i,
  /(^|\/)credentials(\.json|\.yml|\.yaml)?$/i,
  /(^|\/)secrets?(\.json|\.yml|\.yaml|\.ts|\.js)?$/i,
  /\.(pem|key|pfx|p12|keystore|jks)$/i,
  /(^|\/)\.aws\//i,
  /(^|\/)\.ssh\//i,
];

export function isSecretPath(relPath: string): boolean {
  const normalised = relPath.split(path.sep).join('/');
  return SECRET_PATTERNS.some((re) => re.test(normalised));
}

export function isBinaryPath(relPath: string): boolean {
  return BINARY_EXTENSIONS.has(path.extname(relPath).toLowerCase());
}

/**
 * Images a vision model can actually decode. These stay in BINARY_EXTENSIONS
 * so nothing tries to read them as text; this is the narrow opt-in used by the
 * image path, which sends bytes to the model instead of into the prompt.
 */
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']);

/**
 * Documents whose text can be extracted. Like images they stay in
 * BINARY_EXTENSIONS — nothing should ever read a PDF as raw text — but they
 * get the same narrow opt-in so read_file can hand them to an extractor.
 */
const DOCUMENT_EXTENSIONS = new Set(['.pdf', '.docx']);

export function isReadableDocumentPath(relPath: string): boolean {
  return DOCUMENT_EXTENSIONS.has(path.extname(relPath).toLowerCase());
}

/** A document is still a workspace file: only the "is it text" test is waived. */
export function resolveDocumentPath(workspaceRoot: string, candidate: string): ToolResult<string> {
  const resolved = resolveWorkspacePath(workspaceRoot, candidate, { allowBinary: true });
  if (!resolved.success) return resolved;
  if (!isReadableDocumentPath(candidate)) {
    return fail(`"${candidate}" is not a document DAISY can read (pdf, docx).`);
  }
  return resolved;
}

export function isImagePath(relPath: string): boolean {
  return IMAGE_EXTENSIONS.has(path.extname(relPath).toLowerCase());
}

/**
 * An image is still a workspace file: it must pass every boundary, secret and
 * ignore rule. Only the "is it text" test is waived.
 */
export function resolveImagePath(workspaceRoot: string, candidate: string): ToolResult<string> {
  const resolved = resolveWorkspacePath(workspaceRoot, candidate, { allowBinary: true });
  if (!resolved.success) return resolved;
  if (!isImagePath(candidate)) {
    return fail(`"${candidate}" is not an image DAISY can read (png, jpg, gif, webp, bmp).`);
  }
  return resolved;
}

export function isIgnoredPath(relPath: string): boolean {
  const parts = relPath.split(path.sep).join('/').split('/');
  if (parts.some((p) => IGNORED_DIRS.includes(p))) return true;
  return /\.lock$/.test(relPath) || /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/.test(relPath);
}

/**
 * Resolves a user or model supplied path against the workspace root and
 * rejects anything that escapes it, is a secret, or is not text.
 * Returns the absolute path on success.
 */
export function resolveWorkspacePath(
  workspaceRoot: string,
  candidate: string,
  opts: { allowBinary?: boolean } = {},
): ToolResult<string> {
  if (!candidate || typeof candidate !== 'string') {
    return fail('No path was provided.');
  }
  if (candidate.includes('\0')) {
    return fail('Path contains an invalid character.');
  }

  const root = path.resolve(workspaceRoot);
  const absolute = path.resolve(root, candidate);
  const relative = path.relative(root, absolute);

  if (relative === '' ) {
    return fail('Path refers to the workspace root, not a file.');
  }
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    return fail(`Access denied: "${candidate}" is outside the workspace.`);
  }
  if (isSecretPath(relative)) {
    return fail(`Access denied: "${relative}" may contain credentials.`);
  }
  if (isIgnoredPath(relative)) {
    return fail(`Access denied: "${relative}" is in an ignored directory.`);
  }
  if (!opts.allowBinary && isBinaryPath(relative)) {
    return fail(`Access denied: "${relative}" is a binary file.`);
  }
  return ok(absolute);
}

/**
 * Verifies the real filesystem target, not only its lexical path. For a new
 * file, the nearest existing parent is checked. This prevents workspace
 * symlinks from escaping the workspace boundary.
 */
export async function validateWorkspaceRealPath(
  workspaceRoot: string,
  absolute: string,
  opts: { forWrite?: boolean; allowImage?: boolean; allowDocument?: boolean } = {},
): Promise<ToolResult<string>> {
  const realRoot = await fs.realpath(workspaceRoot);
  const inside = (candidate: string) => {
    const relative = path.relative(realRoot, candidate);
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
  };
  const policy = (candidate: string): ToolResult<string> => {
    if (!inside(candidate)) return fail('Access denied: the resolved path is outside the workspace.');
    const relative = path.relative(realRoot, candidate);
    if (isSecretPath(relative)) return fail(`Access denied: resolved path "${relative}" may contain credentials.`);
    if (isIgnoredPath(relative)) return fail(`Access denied: resolved path "${relative}" is ignored.`);
    // The resolved target must itself be an image, so a symlink named
    // shot.png that points at malware.exe is still refused.
    if (isBinaryPath(relative) && !(opts.allowImage && isImagePath(relative)) && !(opts.allowDocument && isDocumentPath(relative))) {
      return fail(`Access denied: resolved path "${relative}" is binary.`);
    }
    return ok(candidate);
  };

  try {
    const stat = await fs.lstat(absolute);
    if (opts.forWrite && stat.isSymbolicLink()) return fail('Access denied: writing through symbolic links is not allowed.');
    const real = await fs.realpath(absolute);
    return policy(real);
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code !== 'ENOENT') return fail(`Could not validate path: ${e.message}`);
  }

  let parent = path.dirname(absolute);
  while (parent !== path.dirname(parent)) {
    try {
      const realParent = await fs.realpath(parent);
      const effective = path.join(realParent, path.relative(parent, absolute));
      return policy(effective);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        return fail(`Could not validate parent path: ${(err as Error).message}`);
      }
      parent = path.dirname(parent);
    }
  }
  return fail('Access denied: no valid workspace parent was found.');
}

/** Direct dangerous command forms rejected in addition to approval. */
const BLOCKED_COMMAND_PATTERNS: Array<{ re: RegExp; why: string }> = [
  { re: /\bsudo\b/, why: 'elevated privileges are not allowed' },
  { re: /\brm\b[^\n]*(?:-[a-zA-Z]*[rf]|--recursive|--force)\b/, why: 'recursive or forced deletion is not allowed' },
  { re: /\bgit\b[^\n]*\bpush\b/, why: 'DAISY never pushes to a remote' },
  { re: /\bdiskutil\b/, why: 'disk operations are not allowed' },
  { re: /\bmkfs(\.[a-z0-9]+)?\b/, why: 'formatting a filesystem is not allowed' },
  { re: /\b(shutdown|reboot|halt|poweroff)\b/, why: 'power commands are not allowed' },
  { re: /\bdd\s+if=/, why: 'raw disk writes are not allowed' },
  { re: /:\(\)\s*\{.*\}\s*;?\s*:/, why: 'fork bombs are not allowed' },
  { re: /\bchmod\s+(-[a-zA-Z]+\s+)*777\b/, why: 'world-writable permissions are not allowed' },
  { re: /\bcurl\b[^|]*\|\s*(ba)?sh\b/, why: 'piping a download into a shell is not allowed' },
  { re: /\bwget\b[^|]*\|\s*(ba)?sh\b/, why: 'piping a download into a shell is not allowed' },
  { re: /\bgit\b[^\n]*(reset\s+--hard|clean\s+(?:-[a-zA-Z]*f|--force))/, why: 'destructive Git operations are not allowed' },
  { re: /\bnpm\b[^\n]*\b(publish|unpublish)\b/, why: 'publishing packages is not allowed' },
  { re: />\s*\/dev\/(disk|sd|nvme)/, why: 'writing to a device is not allowed' },
];

/** Commands considered safe validation steps. Still shown before running. */
export const SAFE_COMMANDS = [
  'npm test',
  'npm run test',
  'npm run build',
  'npm run lint',
  'npm run typecheck',
  'pnpm test',
  'pnpm build',
  'git status',
  'git diff',
];

export function isSafeCommand(command: string): boolean {
  const trimmed = command.trim();
  return SAFE_COMMANDS.some((safe) => trimmed === safe || trimmed.startsWith(safe + ' '));
}

/** Exact command or argument-boundary prefix matching; `*` is allowed only at the end. */
export function matchesCommandRule(command: string, rule: string): boolean {
  const value = command.trim();
  const configured = rule.trim();
  if (!configured) return false;
  const prefix = configured.endsWith('*') ? configured.slice(0, -1).trimEnd() : configured;
  if (!prefix) return false;
  return value === prefix || value.startsWith(prefix + ' ');
}

export function commandPolicy(command: string, allow: string[], deny: string[]): 'deny' | 'allow' | 'ask' {
  if (deny.some((rule) => matchesCommandRule(command, rule))) return 'deny';
  if (allow.some((rule) => matchesCommandRule(command, rule))) return 'allow';
  return 'ask';
}

/**
 * Validates a direct-process command. Returns the trimmed command when it is allowed
 * to be *proposed*; the user must still approve it before it runs.
 */
export function checkCommand(command: string): ToolResult<string> {
  const trimmed = (command || '').trim();
  if (!trimmed) return fail('No command was provided.');
  if (trimmed.length > 500) return fail('Command is too long.');
  if (/\n/.test(trimmed)) return fail('Multi-line commands are not allowed.');
  // Commands are executed directly, never by a shell. Reject shell syntax so
  // the reviewed command cannot hide extra commands or expansions.
  if (/[;&|`<>\n\r]/.test(trimmed) || /\$\(/.test(trimmed)) {
    return fail('Shell operators, redirections, and command substitutions are not allowed.');
  }

  for (const { re, why } of BLOCKED_COMMAND_PATTERNS) {
    if (re.test(trimmed)) {
      return fail(`Blocked command "${trimmed}": ${why}.`);
    }
  }
  return ok(trimmed);
}

const MUTATING_TOOLS: ToolName[] = [
  'write_file',
  'apply_patch',
  'delete_file',
  'rename_file',
  'run_command',
  'start_command',
  'stop_command',
  'git_commit',
  // Writes a file to disk. fetch_url is absent deliberately: reading a public
  // page changes nothing in the workspace, so plan mode may still research.
  'download_file',
  'write_document',
];

export function isMutatingTool(tool: ToolName): boolean {
  return MUTATING_TOOLS.includes(tool);
}

/** Plan mode is strictly read-only. */
export function canUseTool(mode: Mode, tool: ToolName): ToolResult<true> {
  if (mode === 'plan' && isMutatingTool(tool)) {
    return fail(`Plan mode cannot use "${tool}". Switch to build mode to change the project.`);
  }
  return ok(true);
}
