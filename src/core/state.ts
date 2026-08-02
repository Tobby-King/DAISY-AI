import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';

/**
 * DAISY's own state lives outside the workspace, so a project is never
 * polluted with session files and nothing DAISY records can be committed by
 * accident. Everything here is per-workspace and safe to delete.
 */
export function stateDir(): string {
  return process.env.DAISY_STATE_DIR || path.join(os.homedir(), '.daisy');
}

/** Stable per-workspace key. The basename is kept for readability. */
export function workspaceKey(root: string): string {
  const canonical = process.platform === 'win32' ? path.resolve(root).toLowerCase() : path.resolve(root);
  const digest = createHash('sha256').update(canonical).digest('hex').slice(0, 12);
  const name = path.basename(canonical).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 40) || 'workspace';
  return `${name}-${digest}`;
}

export function statePath(kind: 'sessions' | 'undo' | 'index', root: string, extension = '.json'): string {
  return path.join(stateDir(), kind, `${workspaceKey(root)}${extension}`);
}

export async function readJson<T>(file: string): Promise<T | null> {
  try {
    const text = await fs.readFile(file, 'utf8');
    return JSON.parse(text) as T;
  } catch {
    // A missing or corrupt state file is never fatal — DAISY starts fresh.
    return null;
  }
}

/** Writes atomically so a crash mid-write cannot corrupt the state file. */
export async function writeJson(file: string, value: unknown): Promise<boolean> {
  try {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    await fs.writeFile(temporary, JSON.stringify(value), 'utf8');
    await fs.rename(temporary, file);
    return true;
  } catch {
    return false;
  }
}

export async function removeFile(file: string): Promise<void> {
  await fs.unlink(file).catch(() => undefined);
}
