import * as fs from 'fs/promises';
import { existsSync, readFileSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { callMcpTool, listMcpTools, loadMcpServers } from '../src/core/mcp';
import { executeTool, newSessionPolicy, ToolContext } from '../src/core/tools';
import { DEFAULT_CONFIG, denyAll, Mode } from '../src/core/types';

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))));

async function configured(env: Record<string, string> = {}): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'daisy-mcp-'));
  roots.push(root);
  await fs.mkdir(path.join(root, '.daisy'), { recursive: true });
  await fs.writeFile(path.join(root, '.daisy', 'mcp.json'), JSON.stringify({
    mcpServers: {
      test: { command: process.execPath, args: [path.resolve('tests/fixtures/mcp-server.js')], env },
      '../bad': { command: 'bad' },
    },
  }));
  return root;
}

async function withConfig(servers: unknown): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'daisy-mcp-'));
  roots.push(root);
  await fs.mkdir(path.join(root, '.daisy'), { recursive: true });
  await fs.writeFile(path.join(root, '.daisy', 'mcp.json'), typeof servers === 'string' ? servers : JSON.stringify(servers));
  return root;
}

function context(root: string, mode: Mode, overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    workspaceRoot: root,
    mode,
    config: { ...DEFAULT_CONFIG },
    approvals: denyAll,
    changedFiles: new Set<string>(),
    policy: newSessionPolicy(),
    commands: [],
    ...overrides,
  };
}

const allow = async () => true;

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

  it('really does not launch the process when the user declines', async () => {
    const root = await configured();
    const marker = path.join(root, 'started.txt');
    const declined = await callMcpTool(
      root,
      'build',
      'test',
      'echo',
      { text: 'hi' },
      async () => false,
    );
    expect(declined.success).toBe(false);
    expect(existsSync(marker), 'a declined MCP server was started anyway').toBe(false);

    // The same fixture does leave the marker once it is allowed to run, so the
    // check above cannot pass for the wrong reason.
    const allowedRoot = await configured({ DAISY_TEST_STARTED_MARKER: marker });
    await callMcpTool(allowedRoot, 'build', 'test', 'echo', { text: 'hi' }, allow);
    expect(readFileSync(marker, 'utf8')).toBe('started');
  });

  it('shows the user the exact command before starting anything', async () => {
    const root = await configured();
    let shown = '';
    await listMcpTools(root, 'test', async (command) => {
      shown = command;
      return false;
    });
    expect(shown).toContain(process.execPath);
    expect(shown).toContain('mcp-server.js');
  });

  it('refuses a server that is not configured', async () => {
    const root = await configured();
    const result = await callMcpTool(root, 'build', 'ghost', 'echo', {}, allow);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Unknown MCP server "ghost"\. Configure it in \.daisy\/mcp\.json/);
  });
});

describe('MCP configuration is read defensively', () => {
  it('returns nothing when there is no config file', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'daisy-mcp-'));
    roots.push(root);
    expect(await loadMcpServers(root)).toEqual({});
  });

  it('returns nothing for malformed JSON rather than throwing', async () => {
    expect(await loadMcpServers(await withConfig('{ not json'))).toEqual({});
  });

  it('skips entries that could not be launched safely', async () => {
    const root = await withConfig({
      mcpServers: {
        'bad name': { command: 'npx' },
        noCommand: { args: ['x'] },
        emptyCommand: { command: '   ' },
        numericCommand: { command: 42 },
        good: { command: 'npx', args: ['-y', 'server'] },
      },
    });
    expect(Object.keys(await loadMcpServers(root))).toEqual(['good']);
  });

  it('drops a whole argument list containing anything that is not a string', async () => {
    const root = await withConfig({ mcpServers: { s: { command: 'npx', args: ['ok', 7] } } });
    // Half-understood command lines are never passed on: the args are dropped
    // entirely rather than silently spliced.
    expect((await loadMcpServers(root)).s.args).toEqual([]);
  });

  it('keeps only environment variables that look like environment variables', async () => {
    const root = await withConfig({
      mcpServers: { s: { command: 'npx', env: { TOKEN: 'abc', 'bad-key': 'no', NUMERIC: 5 } } },
    });
    expect((await loadMcpServers(root)).s.env).toEqual({ TOKEN: 'abc' });
  });
});

describe('MCP results and failures', () => {
  it('reports a tool the server does not expose', async () => {
    const root = await configured();
    const result = await callMcpTool(root, 'build', 'test', 'missing', {}, allow);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/not exposed by this server/);
  });

  it('rejects a tool name that is not a plain identifier', async () => {
    const root = await configured();
    const result = await callMcpTool(root, 'build', 'test', '../../etc/passwd', {}, allow);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Invalid MCP tool name/);
  });

  it('surfaces an error the server itself reports', async () => {
    const root = await configured();
    const result = await callMcpTool(root, 'build', 'test', 'boom', {}, allow);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/the server refused/);
  });
});

describe('plan mode against MCP', () => {
  it('allows a tool the server marks read-only', async () => {
    const root = await configured();
    const result = await callMcpTool(root, 'plan', 'test', 'echo', { text: 'safe' }, allow);
    expect(result).toEqual({ success: true, data: 'echo:safe' });
  });

  it('refuses a tool that is not marked read-only, and it does not run', async () => {
    const root = await configured();
    const note = path.join(root, 'note.txt');
    const result = await callMcpTool(root, 'plan', 'test', 'write_note', { path: note, body: 'written' }, allow);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/read-only/);
    expect(existsSync(note), 'plan mode let an MCP tool write to disk').toBe(false);
  });

  it('lets the same tool run in build mode', async () => {
    const root = await configured();
    const note = path.join(root, 'note.txt');
    const result = await callMcpTool(root, 'build', 'test', 'write_note', { path: note, body: 'written' }, allow);
    expect(result.success).toBe(true);
    expect(readFileSync(note, 'utf8')).toBe('written');
  });
});

describe('MCP through the tool layer', () => {
  it('asks for approval on the command surface', async () => {
    const root = await configured();
    let asked = 0;
    const result = await executeTool(
      { tool: 'mcp_list', args: { server: 'test' } },
      context(root, 'build', {
        approvals: {
          async approveEdit() {
            return 'deny';
          },
          async approveCommand() {
            asked++;
            return 'deny';
          },
        },
      }),
    );
    expect(asked).toBe(1);
    expect(result.success).toBe(false);
  });

  it('carries the model\'s reason into the approval prompt', async () => {
    const root = await configured();
    let detail = '';
    await executeTool(
      { tool: 'mcp_call', args: { server: 'test', name: 'echo', arguments: { text: 'x' }, reason: 'look up the issue' } },
      context(root, 'build', {
        approvals: {
          async approveEdit() {
            return 'deny';
          },
          async approveCommand(_command, reason) {
            detail = reason;
            return 'deny';
          },
        },
      }),
    );
    expect(detail).toContain('look up the issue');
  });

  it('runs a read-only call end to end', async () => {
    const root = await configured();
    const result = await executeTool(
      { tool: 'mcp_call', args: { server: 'test', name: 'echo', arguments: { text: 'wired' } } },
      context(root, 'build', {
        approvals: {
          async approveEdit() {
            return 'once';
          },
          async approveCommand() {
            return 'once';
          },
        },
      }),
    );
    expect(result).toEqual({ success: true, data: 'echo:wired' });
  });
});
