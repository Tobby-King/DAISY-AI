import * as fs from 'fs/promises';
import * as path from 'path';

const MAX_INSTRUCTIONS = 32_000;
const MAX_COMMAND = 64_000;
const COMMAND_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

export interface ProjectCommand {
  name: string;
  description: string;
  prompt: string;
}

export interface ProjectGuidance {
  instructions: string;
  /** Which file the instructions came from, so the UI can say. */
  instructionsSource?: string;
  commands: ProjectCommand[];
}

/**
 * Where project commands live. DAISY reads the other tools' directories too, so
 * a repo already carrying workflows for OpenCode or Claude Code works here
 * unchanged. Earlier entries win a name clash.
 */
export const COMMAND_DIRECTORIES = [
  ['.daisy', 'commands'],
  ['.opencode', 'command'],
  ['.claude', 'commands'],
] as const;

async function boundedText(file: string, limit: number): Promise<string | null> {
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > limit) return null;
    return await fs.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

function commandDescription(text: string, name: string): string {
  const frontmatter = /^---\s*\n([\s\S]*?)\n---\s*\n?/.exec(text);
  const described = frontmatter?.[1].match(/^description:\s*(.+)$/im)?.[1]?.trim();
  if (described) return described.slice(0, 160);
  const first = text.split('\n').map((line) => line.trim()).find((line) => line && !line.startsWith('#'));
  return (first || `Run the ${name} project workflow`).slice(0, 160);
}

function commandPrompt(text: string): string {
  return text.replace(/^---\s*\n[\s\S]*?\n---\s*\n?/, '').trim();
}

/**
 * Instruction files, in the order they are preferred.
 *
 * AGENTS.md is the convention shared by OpenCode, Codex, Cursor and others, so
 * a project already set up for one of those needs no DAISY-specific file. A
 * DAISY.md still wins when both exist, since it was written for this tool.
 */
export const INSTRUCTION_FILES = ['DAISY.md', 'AGENTS.md', 'CLAUDE.md'] as const;

export interface LoadedInstructions {
  text: string;
  /** Which file it came from, for the status line. */
  source?: string;
}

/** Reads the first instruction file that exists. */
export async function loadInstructions(root: string): Promise<LoadedInstructions> {
  for (const name of INSTRUCTION_FILES) {
    const text = (await boundedText(path.join(root, name), MAX_INSTRUCTIONS))?.trim();
    if (text) return { text, source: name };
  }
  return { text: '' };
}

/** Loads trusted, text-only project guidance. It never executes project files. */
export async function loadProjectGuidance(root: string): Promise<ProjectGuidance> {
  const loaded = await loadInstructions(root);
  const instructions = loaded.text;
  const commands: ProjectCommand[] = [];
  const claimed = new Set<string>();

  for (const segments of COMMAND_DIRECTORIES) {
    const directory = path.join(root, ...segments);
    let entries: string[] = [];
    try {
      entries = await fs.readdir(directory);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      continue;
    }

    for (const entry of entries.sort()) {
      if (path.extname(entry).toLowerCase() !== '.md') continue;
      const name = path.basename(entry, '.md');
      if (!COMMAND_NAME.test(name)) continue;
      if (claimed.has(name.toLowerCase())) continue;   // an earlier directory won
      const text = await boundedText(path.join(directory, entry), MAX_COMMAND);
      if (!text) continue;
      const prompt = commandPrompt(text);
      if (!prompt) continue;
      claimed.add(name.toLowerCase());
      commands.push({ name, description: commandDescription(text, name), prompt });
    }
  }

  commands.sort((a, b) => a.name.localeCompare(b.name));
  return { instructions, instructionsSource: loaded.source, commands };
}

/** Expands `/name arguments` using `.daisy/commands/name.md`. */
export function expandProjectCommand(input: string, commands: ProjectCommand[]): string | null {
  const match = /^\/([a-z0-9][a-z0-9_-]{0,63})(?:\s+([\s\S]*))?$/i.exec(input.trim());
  if (!match) return null;
  const command = commands.find((item) => item.name.toLowerCase() === match[1].toLowerCase());
  if (!command) return null;
  const args = (match[2] || '').trim();
  return command.prompt
    .replace(/\$ARGUMENTS\b/g, args)
    .replace(/\$([1-9])\b/g, (_all, index: string) => args.split(/\s+/)[Number(index) - 1] || '');
}
