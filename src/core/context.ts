import * as fs from 'fs/promises';
import * as path from 'path';
import fg from 'fast-glob';
import { IGNORE_GLOBS, isBinaryPath, isSecretPath } from './permissions';
import { gitStatus, describeStatus } from './git';

/** Hard limits keep the prompt small — the repository is never sent whole. */
export const LIMITS = {
  fileChars: 8000,
  excerptChars: 4000,
  commandOutputChars: 4000,
  searchResults: 40,
  listedFiles: 200,
  seededFiles: 120,
  historyMessages: 12,
  contextChars: 60_000,
};

const CONFIG_FILES = [
  'package.json',
  'tsconfig.json',
  'pyproject.toml',
  'requirements.txt',
  'Cargo.toml',
  'go.mod',
  'pom.xml',
  'build.gradle',
  'Gemfile',
  'composer.json',
  'Makefile',
  'README.md',
];

export interface ProjectInfo {
  root: string;
  name: string;
  kind: string;
  configFiles: string[];
  topLevel: string[];
  scripts: string[];
  git: string;
  /** Real file list, so small models never have to guess at paths. */
  files: string[];
  totalFiles: number;
}

export function truncate(text: string, max: number, label = 'output'): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n… [${label} truncated, ${text.length - max} more characters]`;
}

/** Reads project configuration and shape without walking the whole tree. */
export async function detectProject(root: string): Promise<ProjectInfo> {
  const info: ProjectInfo = {
    root,
    name: path.basename(root),
    kind: 'unknown',
    configFiles: [],
    topLevel: [],
    scripts: [],
    git: 'unknown',
    files: [],
    totalFiles: 0,
  };

  for (const file of CONFIG_FILES) {
    try {
      await fs.access(path.join(root, file));
      info.configFiles.push(file);
    } catch {
      /* not present */
    }
  }

  if (info.configFiles.includes('package.json')) {
    info.kind = info.configFiles.includes('tsconfig.json') ? 'TypeScript / Node.js' : 'JavaScript / Node.js';
    try {
      const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
      if (pkg.name) info.name = String(pkg.name);
      info.scripts = Object.keys(pkg.scripts ?? {});
    } catch {
      /* unreadable package.json is not fatal */
    }
  } else if (info.configFiles.includes('pyproject.toml') || info.configFiles.includes('requirements.txt')) {
    info.kind = 'Python';
  } else if (info.configFiles.includes('Cargo.toml')) {
    info.kind = 'Rust';
  } else if (info.configFiles.includes('go.mod')) {
    info.kind = 'Go';
  }

  try {
    const entries = await fs.readdir(root, { withFileTypes: true });
    info.topLevel = entries
      .filter((e) => !e.name.startsWith('.') && !['node_modules', 'dist', 'build', 'coverage'].includes(e.name))
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
      .slice(0, 40);
  } catch {
    /* unreadable root */
  }

  try {
    const all = await fg('**/*', {
      cwd: root,
      ignore: IGNORE_GLOBS,
      dot: false,
      onlyFiles: true,
      followSymbolicLinks: false,
      suppressErrors: true,
    });
    const visible = all.filter((f) => !hasControlCharacters(f) && !isSecretPath(f) && !isBinaryPath(f));
    info.totalFiles = visible.length;
    info.files = visible.sort().slice(0, LIMITS.seededFiles);
  } catch {
    /* unreadable tree */
  }

  const status = await gitStatus(root);
  info.git = status.success && status.data ? describeStatus(status.data) : 'unavailable';

  return info;
}

export function renderProjectInfo(info: ProjectInfo): string {
  const lines = [
    `Project: ${info.name}`,
    `Type: ${info.kind}`,
    `Root: ${info.root}`,
  ];
  if (info.scripts.length) lines.push(`npm scripts: ${info.scripts.join(', ')}`);
  lines.push(`Git: ${info.git}`);

  // Seeding the real file list stops small models inventing plausible paths.
  if (info.files.length) {
    const extra = info.totalFiles - info.files.length;
    lines.push(
      `\nFiles in this project (${info.totalFiles} total${extra > 0 ? `, first ${info.files.length} shown` : ''}):`,
      info.files.map((f) => `  ${f}`).join('\n'),
    );
  } else {
    lines.push(`Top level: ${info.topLevel.join(', ') || '(empty)'}`);
  }
  return lines.join('\n');
}

/**
 * Greetings and meta questions that are answerable without opening anything.
 * Matching one of these is necessary but not sufficient — see needsProjectContext.
 */
const SMALL_TALK =
  /^(hi|hello|hey|hiya|yo|sup|greetings|good (morning|afternoon|evening)|how are you|how'?s it going|who are you|what are you|what can you do|what do you do|help|thanks|thank you|cheers|ok|okay|k|cool|nice|great|got it|never ?mind|nvm|bye|goodbye|test|testing|ping)\b/i;

/**
 * Whether a request is worth scanning the project for.
 *
 * Grounding a request in real files is usually the difference between a useful
 * answer and an invented one, so the default is yes. But "HELLO" used to send
 * DAISY hunting through every file in the workspace and preloading whatever
 * scored highest — on a folder holding several projects that meant a random
 * notebook, spending context on nothing.
 */
export function needsProjectContext(message: string): boolean {
  const text = message.trim().replace(/[\s!?.,]+$/, '');
  if (!text) return false;

  // A path, extension, code fence or code keyword always deserves grounding,
  // even alongside a greeting ("hi, fix src/app.ts").
  if (/[/\\`]|\.[a-z]{1,5}\b|\b(function|class|import|export|const|def|error|bug|fix|test)\b/i.test(text)) {
    return true;
  }

  return !(SMALL_TALK.test(text) && text.split(/\s+/).length <= 6);
}

/** Files most likely related to a request, ranked by filename relevance. */
export async function findRelevantFiles(root: string, query: string, limit = 8): Promise<string[]> {
  const terms = query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 2 && !STOP_WORDS.has(t));
  if (terms.length === 0) return [];

  let files: string[];
  try {
    const all = await fg('**/*', {
      cwd: root,
      ignore: IGNORE_GLOBS,
      dot: false,
      onlyFiles: true,
      followSymbolicLinks: false,
      suppressErrors: true,
    });
    // Never rank, read or suggest credential or binary files.
    files = all.filter((f) => !hasControlCharacters(f) && !isSecretPath(f) && !isBinaryPath(f));
  } catch {
    return [];
  }

  const scored = files.map((file) => {
    const lower = file.toLowerCase();
    let score = 0;
    for (const term of terms) {
      if (path.basename(lower).includes(term)) score += 3;
      else if (lower.includes(term)) score += 1;
    }
    if (/\.(test|spec)\./.test(lower)) score -= 1;
    return { file, score };
  });

  // Filename matching alone is easily fooled — a query about blocked shell
  // commands ranks "commands.ts" above "permissions.ts", which is where the
  // blocking actually lives. Content matches settle it.
  await scoreByContent(root, scored, terms);

  return scored
    .filter((f) => f.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((s) => s.file);
}

/** Budget so this stays cheap on large repositories. */
const CONTENT_SCAN = { maxFiles: 400, maxFileBytes: 256 * 1024, maxTotalBytes: 8 * 1024 * 1024 };

function hasControlCharacters(value: string): boolean {
  return /[\x00-\x1f\x7f]/.test(value);
}

async function scoreByContent(
  root: string,
  scored: Array<{ file: string; score: number }>,
  terms: string[],
): Promise<void> {
  // Prefer files the filename pass already liked, then fill up to the budget.
  const order = [...scored].sort((a, b) => b.score - a.score).slice(0, CONTENT_SCAN.maxFiles);
  let budget = CONTENT_SCAN.maxTotalBytes;

  for (const entry of order) {
    if (budget <= 0) break;
    const absolute = path.join(root, entry.file);
    try {
      const stat = await fs.stat(absolute);
      if (stat.size > CONTENT_SCAN.maxFileBytes) continue;
      budget -= stat.size;
      const content = (await fs.readFile(absolute, 'utf8')).toLowerCase();
      if (content.includes('\0')) continue;

      // Content evidence must be able to outweigh a filename coincidence, so a
      // term found in the body scores above a bare basename hit, and covering
      // several distinct terms counts for more than repeating one.
      let distinct = 0;
      for (const term of terms) {
        const occurrences = content.split(term).length - 1;
        if (occurrences === 0) continue;
        distinct++;
        entry.score += 2 + Math.min(occurrences - 1, 3);
      }
      if (distinct >= 2) entry.score += 2;
    } catch {
      /* unreadable file simply keeps its filename score */
    }
  }
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'add', 'fix', 'how', 'why', 'what',
  'can', 'you', 'please', 'code', 'file', 'files', 'project', 'make', 'need', 'use',
  'from', 'into', 'about', 'explain', 'update', 'change', 'create', 'write', 'run',
]);

/** Rough chars-per-token for mixed code and prose. Deliberately conservative. */
const CHARS_PER_TOKEN = 3.2;
/** Room left for the model's own reply. */
const REPLY_RESERVE_TOKENS = 1024;

/**
 * Keeps a run's messages inside the context window.
 *
 * Tool results accumulate fast — eight actions can reach ~16k tokens — and
 * Ollama silently discards the overflow starting with the system prompt, which
 * is the one message that must survive. Dropping the oldest tool exchanges
 * ourselves keeps the rules and the recent work, and reports what went.
 */
export function fitToContext<T extends { role: string; content: string }>(
  messages: T[],
  contextTokens: number,
): { messages: T[]; dropped: number } {
  const budget = Math.floor(Math.max(2000, (contextTokens - REPLY_RESERVE_TOKENS) * CHARS_PER_TOKEN));
  const [system, ...rest] = messages;
  if (!system) return { messages: [], dropped: 0 };

  // Preserve both the identity/tool contract at the start and the safety rules
  // at the end if project metadata makes the system message too large.
  const systemLimit = Math.max(1000, Math.min(system.content.length, Math.floor(budget * 0.65)));
  const fittedSystem = { ...system, content: truncateMiddle(system.content, systemLimit, 'system prompt') };
  let remaining = Math.max(0, budget - fittedSystem.content.length);
  const kept: T[] = [];
  let dropped = 0;

  for (let i = rest.length - 1; i >= 0; i--) {
    if (remaining <= 0) { dropped += i + 1; break; }
    const message = rest[i];
    if (message.content.length <= remaining) {
      kept.unshift(message);
      remaining -= message.content.length;
      continue;
    }
    // The newest user request must survive, but it must never be able to evict
    // the system prompt by exceeding the context window.
    const alreadyKept = kept.length > 0;
    if (!alreadyKept) {
      kept.unshift({ ...message, content: truncateMiddle(message.content, remaining, 'message') });
    }
    dropped += alreadyKept ? i + 1 : i;
    break;
  }

  if (dropped > 0) {
    const notice = {
      role: 'user',
      content:
        `[${dropped} earlier step(s) dropped to stay within the context window. ` +
        'Re-read a file with read_file if you need its contents again.]',
    } as T;
    if (notice.content.length <= remaining) kept.unshift(notice);
  }
  return { messages: [fittedSystem as T, ...kept], dropped };
}

function truncateMiddle(text: string, max: number, label: string): string {
  if (text.length <= max) return text;
  if (max <= 80) return text.slice(0, Math.max(0, max));
  const marker = `\n… [${label} truncated] …\n`;
  const available = max - marker.length;
  const head = Math.ceil(available / 2);
  return text.slice(0, head) + marker + text.slice(text.length - (available - head));
}

/**
 * Files the user named with `@path`. Shared by both front ends so a mention
 * behaves identically in the terminal and the VS Code panel.
 *
 * An unmatched mention is passed through rather than dropped: the seeded file
 * list is capped, so a real file may be missing from it, and every tool still
 * enforces the workspace, credential and binary rules before reading anything.
 */
export function resolveMentions(knownFiles: string[], text: string): string[] {
  const mentions = [...text.matchAll(/@([\w./\\-]{2,200})/g)].map((m) => m[1].replace(/[.,;:)]+$/, ''));
  if (mentions.length === 0) return [];
  const resolved = mentions.map(
    (mention) => knownFiles.find((file) => file === mention || file.endsWith(`/${mention}`)) ?? mention,
  );
  return [...new Set(resolved)];
}

/** Trims conversation history so the prompt stays within budget. */
export function trimHistory<T extends { content: string }>(messages: T[], maxMessages = LIMITS.historyMessages): T[] {
  const recent = messages.slice(-maxMessages);
  let total = 0;
  const kept: T[] = [];
  for (let i = recent.length - 1; i >= 0; i--) {
    total += recent[i].content.length;
    if (total > LIMITS.contextChars && kept.length > 0) break;
    kept.unshift(recent[i]);
  }
  return kept;
}
