import { readJson, removeFile, statePath, writeJson } from './state';
import { ChatMessage } from './types';

const MAX_MESSAGES = 40;
const MAX_CHARS = 200_000;

interface StoredSession {
  version: 1;
  updatedAt: number;
  messages: ChatMessage[];
}

function sessionFile(root: string): string {
  return statePath('sessions', root);
}

/** Restores the conversation from the previous session in this workspace. */
export async function loadSession(root: string): Promise<ChatMessage[]> {
  const stored = await readJson<StoredSession>(sessionFile(root));
  if (!stored || !Array.isArray(stored.messages)) return [];
  return stored.messages.filter(
    (m): m is ChatMessage =>
      !!m && typeof m.content === 'string' && (m.role === 'user' || m.role === 'assistant'),
  );
}

export async function saveSession(root: string, messages: ChatMessage[]): Promise<void> {
  const recent = messages.slice(-MAX_MESSAGES);
  const kept: ChatMessage[] = [];
  let total = 0;
  for (let i = recent.length - 1; i >= 0; i--) {
    total += recent[i].content.length;
    if (total > MAX_CHARS && kept.length > 0) break;
    kept.unshift(recent[i]);
  }
  await writeJson(sessionFile(root), {
    version: 1,
    updatedAt: Date.now(),
    messages: kept,
  } satisfies StoredSession);
}

export async function clearSession(root: string): Promise<void> {
  await removeFile(sessionFile(root));
}

export async function sessionAge(root: string): Promise<number | null> {
  const stored = await readJson<StoredSession>(sessionFile(root));
  return stored?.updatedAt ?? null;
}
