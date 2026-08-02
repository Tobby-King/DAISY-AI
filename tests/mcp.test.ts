import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { callMcpTool, listMcpTools, loadMcpServers } from '../src/core/mcp';

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))));

async function configured(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'daisy-mcp-'));
  roots.push(root);
  await fs.mkdir(path.join(root, '.daisy'), { recursive: true });
  await fs.writeFile(path.join(root, '.daisy', 'mcp.json'), JSON.stringify({
    mcpServers: {
      test: { command: process.execPath, args: [path.resolve('tests/fixtures/mcp-server.js')] },
      '../bad': { command: 'bad' },
    },
  }));
  return root;
}

describe('MCP client', () => {
  it('loads bounded, named project server configurations', async () => {
    const root = await configured();
    const servers = await loadMcpServers(root);
    expect(Object.keys(servers)).toEqual(['test']);
  });

  it('lists and calls standard MCP tools over stdio', async () => {
    const root = await configured();
    const approved: string[] = [];
    const approve = async (command: string) => { approved.push(command); return true; };
    const listed = await listMcpTools(root, 'test', approve);
    expect(listed.success).toBe(true);
    expect(listed.data).toMatch(/echo \[read-only\]/);
    const called = await callMcpTool(root, 'plan', 'test', 'echo', { text: 'hello' }, approve);
    expect(called).toEqual({ success: true, data: 'echo:hello' });
    expect(approved).toHaveLength(2);
  });

  it('never starts a project-configured server without approval', async () => {
    const root = await configured();
    const result = await listMcpTools(root, 'test', async () => false);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/declined/);
  });
});
