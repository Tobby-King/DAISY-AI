import * as fs from 'fs/promises';
import * as path from 'path';
import { createHash } from 'crypto';
import fg from 'fast-glob';
import { OllamaClient } from './ollama';
import { IGNORE_GLOBS, isBinaryPath, isIgnoredPath, isSecretPath } from './permissions';
import { readJson, removeFile, statePath, writeJson } from './state';
import { fail, ok, ToolResult } from './types';

const INDEX_VERSION = 1;
const MAX_FILES = 5000;
const MAX_FILE_BYTES = 512 * 1024;
/** Terms kept per file. Enough to rank on, small enough to store. */
const TERMS_PER_FILE = 80;
/** Slice of each file that is embedded, when embeddings are enabled. */
const EMBED_CHARS = 1600;
const EMBED_BATCH = 8;

export interface IndexedFile {
  path: string;
  size: number;
  mtimeMs: number;
  hash: string;
  /** Declared names: functions, classes, types, exported constants. */
  symbols: string[];
  /** Term -> count, truncated to the most frequent terms. */
  terms: Record<string, number>;
  /** Total term count before truncation, used by BM25 length normalisation. */
  length: number;
  vector?: number[];
}

export interface CodeIndex {
  version: number;
  root: string;
  builtAt: number;
  embeddingModel?: string;
  files: IndexedFile[];
}

export interface IndexProgress {
  phase: 'scan' | 'read' | 'embed';
  done: number;
  total: number;
}

export interface BuildOptions {
  embeddingModel?: string;
  host?: string;
  signal?: AbortSignal;
  onProgress?(progress: IndexProgress): void;
}

export interface IndexHit {
  path: string;
  score: number;
  symbols: string[];
}

/* ------------------------------------------------------------- tokenising */

const STOP_TERMS = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'into', 'not', 'are', 'was',
  'const', 'let', 'var', 'function', 'return', 'import', 'export', 'default', 'new',
  'true', 'false', 'null', 'undefined', 'string', 'number', 'boolean', 'void', 'type',
  'class', 'interface', 'public', 'private', 'static', 'async', 'await', 'if', 'else',
  'com', 'org', 'www', 'http', 'https',
]);

/** Splits identifiers into their parts: `readFileSync` -> read, file, sync. */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  const words = text.match(/[A-Za-z_][A-Za-z0-9_]{1,60}/g);
  if (!words) return out;
  for (const word of words) {
    for (const part of word.split(/[_\d]+|(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/)) {
      const term = part.toLowerCase();
      if (term.length > 2 && term.length < 32 && !STOP_TERMS.has(term)) out.push(term);
    }
  }
  return out;
}

const SYMBOL_PATTERNS: RegExp[] = [
  /\b(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g,
  /\b(?:export\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/g,
  /\b(?:export\s+)?(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/g,
  /\b(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*[:=]/g,
  /\bdef\s+([A-Za-z_][\w]*)/g,
  /\b(?:pub\s+)?fn\s+([A-Za-z_][\w]*)/g,
  /\bfunc\s+(?:\([^)]*\)\s*)?([A-Za-z_][\w]*)/g,
  /\b(?:struct|trait|impl|module)\s+([A-Za-z_][\w]*)/g,
  /^\s*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/gm,
];

export function extractSymbols(content: string): string[] {
  const found = new Set<string>();
  for (const pattern of SYMBOL_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(content)) !== null) {
      if (match[1] && match[1].length > 1) found.add(match[1]);
      if (found.size > 400) return [...found];
    }
  }
  return [...found];
}

function summarise(content: string): { terms: Record<string, number>; length: number } {
  const tokens = tokenize(content);
  const counts = new Map<string, number>();
  for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, TERMS_PER_FILE);
  return { terms: Object.fromEntries(top), length: tokens.length };
}

/* ---------------------------------------------------------------- storage */

function indexFile(root: string): string {
  return statePath('index', root);
}

export async function loadIndex(root: string): Promise<CodeIndex | null> {
  const index = await readJson<CodeIndex>(indexFile(root));
  if (!index || index.version !== INDEX_VERSION || !Array.isArray(index.files)) return null;
  return index;
}

export async function clearIndex(root: string): Promise<void> {
  await removeFile(indexFile(root));
}

export async function indexAge(root: string): Promise<{ builtAt: number; files: number; semantic: boolean } | null> {
  const index = await loadIndex(root);
  if (!index) return null;
  return {
    builtAt: index.builtAt,
    files: index.files.length,
    semantic: Boolean(index.embeddingModel && index.files.some((f) => f.vector?.length)),
  };
}

/* ----------------------------------------------------------------- build */

/**
 * Builds or refreshes the index.
 *
 * Files whose size and modification time are unchanged keep their previous
 * entry, so a refresh after editing a handful of files costs a handful of
 * reads rather than a full walk of the repository.
 */
export async function buildIndex(root: string, opts: BuildOptions = {}): Promise<ToolResult<CodeIndex>> {
  const previous = await loadIndex(root);
  const byPath = new Map((previous?.files ?? []).map((f) => [f.path, f]));

  let paths: string[];
  try {
    paths = await fg('**/*', {
      cwd: root,
      ignore: IGNORE_GLOBS,
      dot: false,
      onlyFiles: true,
      followSymbolicLinks: false,
      suppressErrors: true,
    });
  } catch (err) {
    return fail(`Could not scan the workspace: ${(err as Error).message}`);
  }

  const candidates = paths
    .filter((p) => !isSecretPath(p) && !isIgnoredPath(p) && !isBinaryPath(p))
    .sort()
    .slice(0, MAX_FILES);
  opts.onProgress?.({ phase: 'scan', done: candidates.length, total: candidates.length });

  const files: IndexedFile[] = [];
  let read = 0;
  for (const relative of candidates) {
    if (opts.signal?.aborted) return fail('Indexing cancelled.');
    const absolute = path.join(root, relative);
    let stat: Awaited<ReturnType<typeof fs.stat>>;
    try {
      stat = await fs.stat(absolute);
    } catch {
      continue;
    }
    if (stat.size > MAX_FILE_BYTES) continue;

    const cached = byPath.get(relative);
    if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
      files.push(cached);
      continue;
    }

    let content: string;
    try {
      content = await fs.readFile(absolute, 'utf8');
    } catch {
      continue;
    }
    if (content.includes('\0')) continue;

    const { terms, length } = summarise(content);
    files.push({
      path: relative,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      hash: createHash('sha1').update(content).digest('hex').slice(0, 16),
      symbols: extractSymbols(content),
      terms,
      length,
      // A changed file's old vector describes text that no longer exists.
      vector: undefined,
    });
    read++;
    if (read % 25 === 0) opts.onProgress?.({ phase: 'read', done: read, total: candidates.length });
  }
  opts.onProgress?.({ phase: 'read', done: files.length, total: candidates.length });

  const index: CodeIndex = {
    version: INDEX_VERSION,
    root,
    builtAt: Date.now(),
    embeddingModel: opts.embeddingModel || undefined,
    files,
  };

  if (opts.embeddingModel) {
    const embedded = await addEmbeddings(root, index, opts);
    if (!embedded.success && opts.signal?.aborted) return fail('Indexing cancelled.');
  }

  await writeJson(indexFile(root), index);
  return ok(index);
}

/** Embeds the files that have no current vector, in small batches. */
async function addEmbeddings(root: string, index: CodeIndex, opts: BuildOptions): Promise<ToolResult<true>> {
  const client = new OllamaClient(opts.host);
  const pending = index.files.filter((f) => !f.vector?.length);
  let done = 0;

  for (let i = 0; i < pending.length; i += EMBED_BATCH) {
    if (opts.signal?.aborted) return fail('Indexing cancelled.');
    const batch = pending.slice(i, i + EMBED_BATCH);
    const inputs: string[] = [];
    for (const file of batch) {
      let head = '';
      try {
        head = (await fs.readFile(path.join(root, file.path), 'utf8')).slice(0, EMBED_CHARS);
      } catch {
        head = '';
      }
      inputs.push(`${file.path}\n${file.symbols.slice(0, 40).join(' ')}\n${head}`);
    }
    const vectors = await client.embed(opts.embeddingModel!, inputs, opts.signal);
    if (!vectors.success) return fail(vectors.error!);
    vectors.data!.forEach((vector, n) => {
      if (vector.length) batch[n].vector = vector;
    });
    done += batch.length;
    opts.onProgress?.({ phase: 'embed', done, total: pending.length });
  }
  return ok(true);
}

/* ---------------------------------------------------------------- search */

const BM25_K1 = 1.2;
const BM25_B = 0.75;

/**
 * Ranks indexed files against a natural-language query.
 *
 * Lexical BM25 does the work; an exact symbol match and a path match are
 * boosted on top, because "where is applyPatch" should find the file that
 * declares it rather than the ten that call it. When the index carries
 * embeddings, cosine similarity is blended in.
 */
export function searchIndex(
  index: CodeIndex,
  query: string,
  opts: { limit?: number; vector?: number[] } = {},
): IndexHit[] {
  const limit = opts.limit ?? 8;
  const terms = [...new Set(tokenize(query))];
  const rawWords = (query.match(/[A-Za-z_$][\w$]*/g) ?? []).filter((w) => w.length > 2);
  const total = index.files.length;
  if (total === 0) return [];

  const averageLength =
    index.files.reduce((sum, f) => sum + Math.max(1, f.length), 0) / total;
  const df = new Map<string, number>();
  for (const file of index.files) {
    for (const term of Object.keys(file.terms)) df.set(term, (df.get(term) ?? 0) + 1);
  }

  const symbolTargets = new Set(rawWords.map((w) => w.toLowerCase()));
  const hits: IndexHit[] = [];

  for (const file of index.files) {
    let score = 0;
    for (const term of terms) {
      const frequency = file.terms[term];
      if (!frequency) continue;
      const n = df.get(term) ?? 0;
      const idf = Math.log(1 + (total - n + 0.5) / (n + 0.5));
      const norm = frequency * (BM25_K1 + 1);
      const denominator = frequency + BM25_K1 * (1 - BM25_B + (BM25_B * Math.max(1, file.length)) / averageLength);
      score += idf * (norm / denominator);
    }

    const lowerPath = file.path.toLowerCase();
    const base = path.basename(lowerPath);
    for (const term of terms) {
      if (base.includes(term)) score += 2.5;
      else if (lowerPath.includes(term)) score += 1;
    }
    for (const symbol of file.symbols) {
      if (symbolTargets.has(symbol.toLowerCase())) {
        score += 6;
        break;
      }
    }
    if (/\.(test|spec)\./.test(lowerPath)) score -= 1.5;

    if (opts.vector?.length && file.vector?.length) {
      score += 8 * Math.max(0, cosine(opts.vector, file.vector));
    }

    if (score > 0) hits.push({ path: file.path, score, symbols: file.symbols.slice(0, 12) });
  }

  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}

/** Exact and prefix matches for a declared name. */
export function findSymbol(index: CodeIndex, name: string, limit = 20): Array<{ path: string; symbol: string }> {
  const needle = name.trim().toLowerCase();
  if (!needle) return [];
  const exact: Array<{ path: string; symbol: string }> = [];
  const partial: Array<{ path: string; symbol: string }> = [];
  for (const file of index.files) {
    for (const symbol of file.symbols) {
      const lower = symbol.toLowerCase();
      if (lower === needle) exact.push({ path: file.path, symbol });
      else if (lower.includes(needle)) partial.push({ path: file.path, symbol });
      if (exact.length >= limit) return exact;
    }
  }
  return [...exact, ...partial].slice(0, limit);
}

export function cosine(a: number[], b: number[]): number {
  const length = Math.min(a.length, b.length);
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (!normA || !normB) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/** Embedding models DAISY recognises when auto-detecting one. */
export function suggestEmbeddingModel(names: string[]): string {
  const patterns = [/nomic-embed/i, /mxbai-embed/i, /all-minilm/i, /bge-/i, /embed/i];
  for (const pattern of patterns) {
    const hit = names.find((n) => pattern.test(n));
    if (hit) return hit;
  }
  return '';
}
