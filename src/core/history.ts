import * as fs from 'fs/promises';
import * as path from 'path';
import { resolveWorkspacePath, validateWorkspaceRealPath } from './permissions';
import { readJson, statePath, writeJson } from './state';
import { EditAction, fail, ok, ToolResult } from './types';

/** Journal entries larger than this store no content and cannot be undone. */
const MAX_RECORDED_CHARS = 512 * 1024;
const MAX_RECORDS = 50;

export interface ChangeRecord {
  at: number;
  action: EditAction;
  /** Workspace-relative path that was written, deleted or renamed from. */
  path: string;
  /** Destination, for a rename. */
  target?: string;
  /** Content before the change; null when the file did not exist. */
  before: string | null;
  /** Content after the change; null when the file was deleted. */
  after: string | null;
  reason: string;
  /** False when the content was too large to record, so undo is unavailable. */
  reversible: boolean;
}

interface Journal {
  version: 1;
  records: ChangeRecord[];
}

function journalFile(root: string): string {
  return statePath('undo', root);
}

export async function readJournal(root: string): Promise<ChangeRecord[]> {
  const journal = await readJson<Journal>(journalFile(root));
  return journal?.records ?? [];
}

/**
 * Appends a change so it can be undone later. Recording is best effort: a
 * failure here must never fail the edit the user already approved.
 */
export async function recordChange(
  root: string,
  change: Omit<ChangeRecord, 'at' | 'reversible'>,
): Promise<void> {
  const size = (change.before?.length ?? 0) + (change.after?.length ?? 0);
  const reversible = size <= MAX_RECORDED_CHARS;
  const record: ChangeRecord = {
    ...change,
    before: reversible ? change.before : null,
    after: reversible ? change.after : null,
    at: Date.now(),
    reversible,
  };
  const records = await readJournal(root);
  records.push(record);
  await writeJson(journalFile(root), {
    version: 1,
    records: records.slice(-MAX_RECORDS),
  } satisfies Journal);
}

export function describeChange(record: ChangeRecord): string {
  switch (record.action) {
    case 'create':
      return `created ${record.path}`;
    case 'update':
      return `updated ${record.path}`;
    case 'delete':
      return `deleted ${record.path}`;
    case 'rename':
      return `renamed ${record.path} → ${record.target}`;
  }
}

/**
 * Reverses the most recent recorded changes, newest first.
 *
 * A change is only reversed when the file on disk still holds exactly what
 * DAISY wrote. Anything edited since is left alone and reported, so an undo
 * can never silently discard the user's own work.
 */
export async function undoLast(root: string, count = 1): Promise<ToolResult<string[]>> {
  const records = await readJournal(root);
  if (records.length === 0) return fail('DAISY has not changed anything in this workspace yet.');

  const done: string[] = [];
  const skipped: string[] = [];
  let remaining = Math.max(1, count);

  while (remaining > 0 && records.length > 0) {
    const record = records[records.length - 1];
    if (!record.reversible) {
      skipped.push(`${describeChange(record)} — too large to have been recorded`);
      records.pop();
      remaining--;
      continue;
    }
    const result = await revert(root, record);
    records.pop();
    remaining--;
    if (result.success) done.push(result.data!);
    else skipped.push(`${describeChange(record)} — ${result.error}`);
  }

  await writeJson(journalFile(root), { version: 1, records } satisfies Journal);

  if (done.length === 0) {
    return fail(`Nothing was undone.\n${skipped.map((s) => `- ${s}`).join('\n')}`);
  }
  return ok(skipped.length ? [...done, ...skipped.map((s) => `skipped: ${s}`)] : done);
}

async function absolute(root: string, relative: string): Promise<ToolResult<string>> {
  const resolved = resolveWorkspacePath(root, relative);
  if (!resolved.success) return resolved;
  return validateWorkspaceRealPath(root, resolved.data!, { forWrite: true });
}

async function currentContent(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

async function revert(root: string, record: ChangeRecord): Promise<ToolResult<string>> {
  try {
    if (record.action === 'rename') {
      if (!record.target) return fail('the journal entry is incomplete');
      const from = await absolute(root, record.target);
      const to = await absolute(root, record.path);
      if (!from.success) return fail(from.error!);
      if (!to.success) return fail(to.error!);
      if ((await currentContent(from.data!)) === null) return fail('the renamed file no longer exists');
      if ((await currentContent(to.data!)) !== null) return fail('the original path is occupied again');
      await fs.rename(from.data!, to.data!);
      return ok(`restored ${record.path} (was renamed to ${record.target})`);
    }

    const target = await absolute(root, record.path);
    if (!target.success) return fail(target.error!);
    const file = target.data!;
    const current = await currentContent(file);

    if (current !== record.after) return fail('the file has changed since DAISY wrote it');

    if (record.action === 'create') {
      await fs.unlink(file);
      return ok(`removed ${record.path} (DAISY had created it)`);
    }
    // update and delete both restore the recorded previous content.
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, record.before ?? '', 'utf8');
    return ok(`restored ${record.path}`);
  } catch (err) {
    return fail((err as Error).message);
  }
}
