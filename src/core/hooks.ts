import * as fs from 'fs/promises';
import * as path from 'path';
import { ToolCall, ToolName } from './types';

const MAX_BYTES = 64 * 1024;
const EVENTS = ['beforeTool', 'afterTool'] as const;
export type HookEvent = typeof EVENTS[number];

export interface ProjectHook {
  match: ToolName | '*';
  command: string;
}

/** Loads declarative hooks only. Execution remains opt-in and approval-gated. */
export async function loadProjectHooks(root: string): Promise<Record<HookEvent, ProjectHook[]>> {
  const empty: Record<HookEvent, ProjectHook[]> = { beforeTool: [], afterTool: [] };
  const file = path.join(root, '.daisy', 'hooks.json');
  let text: string;
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > MAX_BYTES) return empty;
    text = await fs.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return empty;
    throw err;
  }
  let raw: Record<string, unknown>;
  try { raw = JSON.parse(text) as Record<string, unknown>; } catch { return empty; }
  for (const event of EVENTS) {
    const entries = raw[event];
    if (!Array.isArray(entries)) continue;
    for (const entry of entries.slice(0, 20)) {
      if (!entry || typeof entry !== 'object') continue;
      const hook = entry as Record<string, unknown>;
      if (typeof hook.match !== 'string' || typeof hook.command !== 'string') continue;
      if (hook.command.length === 0 || hook.command.length > 500) continue;
      empty[event].push({ match: hook.match as ToolName | '*', command: hook.command });
    }
  }
  return empty;
}

export function matchingHooks(hooks: ProjectHook[], call: ToolCall): ProjectHook[] {
  return hooks.filter((hook) => hook.match === '*' || hook.match === call.tool);
}
