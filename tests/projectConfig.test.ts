import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { expandProjectCommand, loadProjectGuidance } from '../src/core/projectConfig';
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
