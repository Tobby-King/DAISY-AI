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
  commands: ProjectCommand[];
}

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

/** Loads trusted, text-only project guidance. It never executes project files. */
export async function loadProjectGuidance(root: string): Promise<ProjectGuidance> {
  const instructions = (await boundedText(path.join(root, 'DAISY.md'), MAX_INSTRUCTIONS))?.trim() || '';
  const directory = path.join(root, '.daisy', 'commands');
  let entries: string[] = [];
  try {
    entries = await fs.readdir(directory);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }

  const commands: ProjectCommand[] = [];
  for (const entry of entries.sort()) {
    if (path.extname(entry).toLowerCase() !== '.md') continue;
    const name = path.basename(entry, '.md');
    if (!COMMAND_NAME.test(name)) continue;
    const text = await boundedText(path.join(directory, entry), MAX_COMMAND);
    if (!text) continue;
    const prompt = commandPrompt(text);
    if (!prompt) continue;
    commands.push({ name, description: commandDescription(text, name), prompt });
  }
  return { instructions, commands };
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
