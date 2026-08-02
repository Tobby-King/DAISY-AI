import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { expandProjectCommand, INSTRUCTION_FILES, loadInstructions, loadProjectGuidance } from '../src/core/projectConfig';
import { loadProjectHooks, matchingHooks } from '../src/core/hooks';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('project hooks', () => {
  it('loads declarative bounded hooks and matches tool events', async () => {
    const root = await workspace();
    await fs.mkdir(path.join(root, '.daisy'), { recursive: true });
    await fs.writeFile(path.join(root, '.daisy', 'hooks.json'), JSON.stringify({
      beforeTool: [{ match: 'apply_patch', command: 'npm run lint' }],
      afterTool: [{ match: '*', command: 'npm test' }],
    }));
    const hooks = await loadProjectHooks(root);
    expect(matchingHooks(hooks.beforeTool, { tool: 'apply_patch', args: {} })).toHaveLength(1);
    expect(matchingHooks(hooks.beforeTool, { tool: 'read_file', args: {} })).toHaveLength(0);
    expect(matchingHooks(hooks.afterTool, { tool: 'read_file', args: {} })).toHaveLength(1);
  });
});

async function workspace(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'daisy-guidance-'));
  roots.push(root);
  return root;
}

describe('project guidance', () => {
  it('loads DAISY.md and sorted custom commands', async () => {
    const root = await workspace();
    await fs.writeFile(path.join(root, 'DAISY.md'), 'Use strict TypeScript.');
    await fs.mkdir(path.join(root, '.daisy', 'commands'), { recursive: true });
    await fs.writeFile(path.join(root, '.daisy', 'commands', 'test.md'), [
      '---', 'description: Run the focused tests', '---', 'Run npm test for $ARGUMENTS.',
    ].join('\n'));
    const guidance = await loadProjectGuidance(root);
    expect(guidance.instructions).toBe('Use strict TypeScript.');
    expect(guidance.commands).toHaveLength(1);
    expect(guidance.commands[0].description).toBe('Run the focused tests');
    expect(expandProjectCommand('/test src/core', guidance.commands)).toBe('Run npm test for src/core.');
  });

  it('ignores oversized instructions and unsafe command names', async () => {
    const root = await workspace();
    await fs.writeFile(path.join(root, 'DAISY.md'), 'x'.repeat(32_001));
    await fs.mkdir(path.join(root, '.daisy', 'commands'), { recursive: true });
    await fs.writeFile(path.join(root, '.daisy', 'commands', '.hidden.md'), 'do something');
    const guidance = await loadProjectGuidance(root);
    expect(guidance.instructions).toBe('');
    expect(guidance.commands).toEqual([]);
  });
});

/** Writes a set of files into a fresh workspace. */
async function withFiles(files: Record<string, string>): Promise<string> {
  const root = await workspace();
  for (const [name, body] of Object.entries(files)) {
    const file = path.join(root, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, body);
  }
  return root;
}

describe('instruction files from other agents', () => {
  it('reads AGENTS.md, so a project set up for another tool needs no new file', async () => {
    const root = await withFiles({ 'AGENTS.md': '# House rules\n\nUse tabs.' });
    const loaded = await loadInstructions(root);
    expect(loaded.source).toBe('AGENTS.md');
    expect(loaded.text).toContain('Use tabs');
  });

  it('reads CLAUDE.md as well', async () => {
    const root = await withFiles({ 'CLAUDE.md': 'Prefer small commits.' });
    expect((await loadInstructions(root)).source).toBe('CLAUDE.md');
  });

  it('prefers DAISY.md when several exist', async () => {
    const root = await withFiles({
      'AGENTS.md': 'generic guidance',
      'CLAUDE.md': 'other guidance',
      'DAISY.md': 'written for DAISY',
    });
    const loaded = await loadInstructions(root);
    expect(loaded.source).toBe('DAISY.md');
    expect(loaded.text).toBe('written for DAISY');
  });

  it('checks the files in a documented order', () => {
    expect([...INSTRUCTION_FILES]).toEqual(['DAISY.md', 'AGENTS.md', 'CLAUDE.md']);
  });

  it('falls through an empty file to the next candidate', async () => {
    const root = await withFiles({ 'DAISY.md': '   \n', 'AGENTS.md': 'real guidance' });
    expect((await loadInstructions(root)).source).toBe('AGENTS.md');
  });

  it('reports no source when the project has none', async () => {
    const root = await withFiles({ 'README.md': 'nothing to see' });
    const loaded = await loadInstructions(root);
    expect(loaded.text).toBe('');
    expect(loaded.source).toBeUndefined();
  });
});

describe('commands from other agents', () => {
  it('loads commands written for OpenCode and Claude Code', async () => {
    const root = await withFiles({
      '.opencode/command/ship.md': '---\ndescription: Ship it\n---\nRun the release checklist.',
      '.claude/commands/audit.md': 'Audit the dependencies.',
    });
    const guidance = await loadProjectGuidance(root);
    expect(guidance.commands.map((c) => c.name)).toEqual(['audit', 'ship']);
    expect(guidance.commands.find((c) => c.name === 'ship')?.description).toBe('Ship it');
  });

  it("lets DAISY's own directory win a name clash", async () => {
    const root = await withFiles({
      '.daisy/commands/ship.md': 'DAISY version.',
      '.opencode/command/ship.md': 'OpenCode version.',
    });
    const guidance = await loadProjectGuidance(root);
    expect(guidance.commands).toHaveLength(1);
    expect(guidance.commands[0].prompt).toBe('DAISY version.');
  });

  it('reports which file the instructions came from', async () => {
    const root = await withFiles({ 'AGENTS.md': 'guidance' });
    expect((await loadProjectGuidance(root)).instructionsSource).toBe('AGENTS.md');
  });
});
