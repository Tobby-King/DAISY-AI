import { z } from 'zod';
import { Agent } from './agent';
import { CodeIndex, loadIndex } from './codeIndex';
import { isDocumentPath } from './documents';
import { executeTool, newSessionPolicy, ToolContext } from './tools';
import { DaisyConfig, denyAll, Mode, ToolName } from './types';

/**
 * Exposes DAISY's tools over MCP, so another agent — OpenCode, Claude Code, or
 * anything else speaking the protocol — can use them.
 *
 * Only read-only tools are served. A client on the other end of a pipe cannot
 * be shown a diff or asked to approve a command, and an approval nobody sees is
 * not an approval, so nothing here can modify the workspace. The one exception
 * is write_document, which is opt-in via allowDocuments and still confined to
 * the workspace by the same path rules as every other tool.
 */

// The SDK publishes modern conditional exports while DAISY targets CommonJS for
// VS Code. Runtime require keeps that boundary explicit, as in the client.
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js') as {
  McpServer: new (info: { name: string; version: string }) => McpServerInstance;
};
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js') as {
  StdioServerTransport: new () => unknown;
};

interface McpServerInstance {
  registerTool(
    name: string,
    config: { title?: string; description: string; inputSchema: Record<string, unknown> },
    handler: (args: Record<string, any>) => Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }>,
  ): void;
  connect(transport: unknown): Promise<void>;
  close(): Promise<void>;
}

export interface McpServerOptions {
  workspaceRoot: string;
  config: DaisyConfig;
  /** Lets clients render PDFs and Word files into the workspace. Off by default. */
  allowDocuments?: boolean;
}

/** The tools DAISY serves, with the schema each one takes. */
const SERVED: Array<{
  tool: ToolName;
  description: string;
  schema: Record<string, z.ZodTypeAny>;
}> = [
  {
    tool: 'list_files',
    description: 'List files in the workspace, optionally filtered by a glob.',
    schema: { glob: z.string().optional().describe('e.g. src/**/*.ts') },
  },
  {
    tool: 'read_file',
    description: 'Read a workspace file. PDFs and .docx documents are returned as extracted text.',
    schema: { path: z.string().describe('workspace-relative path') },
  },
  {
    tool: 'search_text',
    description: 'Search file contents, case-insensitive. A plain word works better than a regex.',
    schema: { query: z.string(), glob: z.string().optional() },
  },
  {
    tool: 'find_symbol',
    description: 'Find where a function, class or type is declared.',
    schema: { name: z.string() },
  },
  {
    tool: 'git_status',
    description: 'Branch and uncommitted changes.',
    schema: {},
  },
  {
    tool: 'git_diff',
    description: 'The current Git diff, optionally for one path.',
    schema: { path: z.string().optional() },
  },
];

const DOCUMENT_TOOL = {
  tool: 'write_document' as ToolName,
  description:
    'Render light markdown (# headings, - bullets, ``` code) to a real PDF or Word document inside the workspace.',
  schema: {
    path: z.string().describe('workspace-relative path ending in .pdf or .docx'),
    content: z.string(),
    title: z.string().optional(),
    format: z.enum(['pdf', 'docx', 'md', 'txt']).optional(),
  },
};

/**
 * Builds the server without connecting it, so tests can drive it over an
 * in-memory pair instead of spawning a process.
 */
export function createMcpServer(opts: McpServerOptions): McpServerInstance {
  const server = new McpServer({ name: 'daisy', version: '0.1.0' });

  // Loaded once and shared: find_symbol is useless without it, and rebuilding
  // per call would make every request pay for the whole workspace.
  let index: CodeIndex | null | undefined;

  const context = async (mode: Mode): Promise<ToolContext> => {
    if (index === undefined) index = await loadIndex(opts.workspaceRoot).catch(() => null);
    return {
      workspaceRoot: opts.workspaceRoot,
      mode,
      config: opts.config,
      // Read-only tools never ask. write_document is only registered when the
      // operator passed --allow-documents, which is the approval — nothing on
      // the far end of a pipe can answer a dialog.
      approvals:
        mode === 'build'
          ? { approveEdit: async () => 'once' as const, approveCommand: async () => 'deny' as const }
          : denyAll,
      changedFiles: new Set<string>(),
      policy: newSessionPolicy(),
      index,
    };
  };

  const register = (entry: { tool: ToolName; description: string; schema: Record<string, z.ZodTypeAny> }, mode: Mode) => {
    server.registerTool(
      entry.tool,
      { title: entry.tool, description: entry.description, inputSchema: entry.schema },
      async (args) => {
        const result = await executeTool({ tool: entry.tool, args: args ?? {} }, await context(mode));
        return {
          content: [{ type: 'text', text: result.success ? String(result.data ?? '') : String(result.error) }],
          isError: !result.success,
        };
      },
    );
  };

  for (const entry of SERVED) register(entry, 'plan');
  if (opts.allowDocuments) register(DOCUMENT_TOOL, 'build');

  return server;
}

/** Runs the server on stdio. Used by `daisy mcp`. */
export async function runMcpServer(opts: McpServerOptions): Promise<void> {
  const server = createMcpServer(opts);
  await server.connect(new StdioServerTransport());
}

/** Exported for the status line: what a client would see. */
export function servedToolNames(allowDocuments = false): string[] {
  const names = SERVED.map((entry) => entry.tool);
  return allowDocuments ? [...names, DOCUMENT_TOOL.tool] : names;
}

/** True when the path is one this server can return as text. */
export const servesDocument = isDocumentPath;
