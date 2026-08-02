import * as fs from 'fs/promises';
import * as path from 'path';
import { fail, ok, Mode, ToolResult } from './types';

// The SDK publishes modern conditional exports while DAISY deliberately
// targets CommonJS for VS Code. Runtime require keeps that boundary explicit.
const { Client } = require('@modelcontextprotocol/sdk/client') as { Client: new (...args: any[]) => McpClient };
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js') as {
  StdioClientTransport: new (...args: any[]) => { close(): Promise<void> };
};

interface McpClient {
  connect(transport: unknown, options?: unknown): Promise<void>;
  close(): Promise<void>;
  listTools(params?: unknown, options?: unknown): Promise<{ tools: McpTool[] }>;
  callTool(params: unknown, schema?: unknown, options?: unknown): Promise<unknown>;
}

interface McpTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean };
}

const MAX_CONFIG_BYTES = 128 * 1024;
const MAX_RESULT_CHARS = 50_000;
const NAME = /^[a-z0-9][a-z0-9_.-]{0,63}$/i;

interface McpServerConfig {
  command: string;
  args: string[];
  env: Record<string, string>;
}

interface McpFile {
  mcpServers?: Record<string, unknown>;
}

export async function loadMcpServers(root: string): Promise<Record<string, McpServerConfig>> {
  const file = path.join(root, '.daisy', 'mcp.json');
  let raw: string;
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) return {};
    raw = await fs.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
  let parsed: McpFile;
  try { parsed = JSON.parse(raw) as McpFile; } catch { return {}; }
  const out: Record<string, McpServerConfig> = {};
  for (const [name, value] of Object.entries(parsed.mcpServers ?? {})) {
    if (!NAME.test(name) || !value || typeof value !== 'object') continue;
    const item = value as Record<string, unknown>;
    if (typeof item.command !== 'string' || !item.command.trim() || item.command.length > 500) continue;
    const args = Array.isArray(item.args) && item.args.every((arg) => typeof arg === 'string' && arg.length <= 2_000)
      ? item.args as string[] : [];
    const env: Record<string, string> = {};
    if (item.env && typeof item.env === 'object' && !Array.isArray(item.env)) {
      for (const [key, value] of Object.entries(item.env as Record<string, unknown>)) {
        if (/^[A-Z_][A-Z0-9_]{0,99}$/i.test(key) && typeof value === 'string' && value.length <= 10_000) env[key] = value;
      }
    }
    out[name] = { command: item.command.trim(), args, env };
  }
  return out;
}

function safeEnvironment(extra: Record<string, string>): Record<string, string> {
  return {
    PATH: process.env.PATH || '',
    SystemRoot: process.env.SystemRoot || '',
    WINDIR: process.env.WINDIR || '',
    TMPDIR: process.env.TMPDIR || '',
    TEMP: process.env.TEMP || '',
    TMP: process.env.TMP || '',
    LANG: process.env.LANG || '',
    ...extra,
  };
}

function displayCommand(config: McpServerConfig): string {
  return [config.command, ...config.args].map((part) => /\s/.test(part) ? JSON.stringify(part) : part).join(' ');
}

async function withServer<T>(
  root: string,
  server: string,
  approve: (command: string, reason: string) => Promise<boolean>,
  action: string,
  signal: AbortSignal | undefined,
  run: (client: McpClient) => Promise<T>,
): Promise<ToolResult<T>> {
  const config = (await loadMcpServers(root))[server];
  if (!config) return fail(`Unknown MCP server "${server}". Configure it in .daisy/mcp.json.`);
  const command = displayCommand(config);
  if (!(await approve(command, `${action}\nStart project-configured MCP server "${server}". Review this command carefully.`))) {
    return fail(`Starting MCP server "${server}" was declined by the user.`);
  }
  const client = new Client({ name: 'daisy-ai', version: '0.2.0' });
  const transport = new StdioClientTransport({
    command: config.command,
    args: config.args,
    env: safeEnvironment(config.env),
    cwd: root,
    stderr: 'pipe',
    maxBufferSize: 2 * 1024 * 1024,
  });
  try {
    await client.connect(transport, { signal, timeout: 30_000, maxTotalTimeout: 30_000 });
    return ok(await run(client));
  } catch (err) {
    return fail(`MCP server "${server}" failed: ${(err as Error).message}`);
  } finally {
    await client.close().catch(() => undefined);
  }
}

export async function listMcpTools(
  root: string,
  server: string,
  approve: (command: string, reason: string) => Promise<boolean>,
  signal?: AbortSignal,
): Promise<ToolResult<string>> {
  return withServer(root, server, approve, `List tools exposed by MCP server "${server}".`, signal, async (client) => {
    const listed = await client.listTools(undefined, { signal, timeout: 30_000, maxTotalTimeout: 30_000 });
    if (!listed.tools.length) return `MCP server "${server}" exposes no tools.`;
    return listed.tools.map((tool) => [
      `${tool.name}${tool.annotations?.readOnlyHint ? ' [read-only]' : ''}`,
      tool.description || '(no description)',
      `input: ${JSON.stringify(tool.inputSchema)}`,
    ].join('\n')).join('\n\n').slice(0, MAX_RESULT_CHARS);
  });
}

export async function callMcpTool(
  root: string,
  mode: Mode,
  server: string,
  tool: string,
  args: Record<string, unknown>,
  approve: (command: string, reason: string) => Promise<boolean>,
  signal?: AbortSignal,
): Promise<ToolResult<string>> {
  if (!NAME.test(tool)) return fail('Invalid MCP tool name.');
  const preview = JSON.stringify(args).slice(0, 2_000);
  return withServer(root, server, approve, `Call MCP tool "${server}.${tool}" with arguments: ${preview}`, signal, async (client) => {
    const listed = await client.listTools(undefined, { signal, timeout: 30_000, maxTotalTimeout: 30_000 });
    const definition = listed.tools.find((item) => item.name === tool);
    if (!definition) throw new Error(`tool "${tool}" is not exposed by this server`);
    if (mode === 'plan' && definition.annotations?.readOnlyHint !== true) {
      throw new Error(`plan mode only permits MCP tools explicitly marked read-only`);
    }
    const result = await client.callTool({ name: tool, arguments: args }, undefined, {
      signal, timeout: 60_000, maxTotalTimeout: 60_000,
    }) as {
      content: Array<{ type: string; text?: string; resource?: unknown; name?: string; uri?: string }>;
      structuredContent?: Record<string, unknown>;
      isError?: boolean;
    };
    const text = result.content.map((part) => {
      if (part.type === 'text') return part.text || '';
      if (part.type === 'resource') return JSON.stringify(part.resource);
      if (part.type === 'resource_link') return `${part.name}: ${part.uri}`;
      return `[${part.type} content omitted from text prompt]`;
    }).join('\n');
    const structured = result.structuredContent ? `\n${JSON.stringify(result.structuredContent)}` : '';
    const rendered = (text + structured).slice(0, MAX_RESULT_CHARS);
    if (result.isError) throw new Error(rendered || 'MCP tool returned an error');
    return rendered || '(MCP tool returned no text)';
  });
}
