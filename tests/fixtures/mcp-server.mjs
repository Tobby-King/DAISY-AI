/**
 * A real MCP server over stdio, used by the MCP tests.
 *
 * It exposes one read-only tool, one that mutates, and one that fails, so
 * DAISY's plan-mode gate, approval gate and error propagation are exercised
 * against the actual protocol rather than a stub.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import * as fs from 'fs';

const server = new McpServer({ name: 'daisy-test-server', version: '1.0.0' });

server.registerTool(
  'echo',
  {
    description: 'Return the text it was given.',
    inputSchema: { text: z.string() },
    annotations: { readOnlyHint: true },
  },
  async ({ text }) => ({ content: [{ type: 'text', text: `echo: ${text}` }] }),
);

server.registerTool(
  'write_note',
  {
    description: 'Write a note to disk. Not read-only.',
    inputSchema: { path: z.string(), body: z.string() },
  },
  async ({ path: target, body }) => {
    fs.writeFileSync(target, body);
    return { content: [{ type: 'text', text: `wrote ${target}` }] };
  },
);

server.registerTool(
  'boom',
  { description: 'Always fails.', inputSchema: {}, annotations: { readOnlyHint: true } },
  async () => ({ content: [{ type: 'text', text: 'the server refused' }], isError: true }),
);

// A server that is started at all leaves a trace, so a test can prove that a
// declined approval never launched one.
if (process.env.DAISY_TEST_STARTED_MARKER) {
  fs.writeFileSync(process.env.DAISY_TEST_STARTED_MARKER, 'started');
}

await server.connect(new StdioServerTransport());
