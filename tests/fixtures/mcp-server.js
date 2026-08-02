'use strict';
/**
 * A minimal MCP server over stdio, spoken by hand so the fixture stays fast
 * and dependency-free.
 *
 * It exposes a read-only tool, a mutating one and a failing one, which is what
 * DAISY's plan-mode gate and error handling need to be tested against.
 * Starting at all leaves a marker file when one is requested, so a test can
 * prove a declined approval never launched the process.
 */
const readline = require('readline');
const fs = require('fs');

if (process.env.DAISY_TEST_STARTED_MARKER) {
  fs.writeFileSync(process.env.DAISY_TEST_STARTED_MARKER, 'started');
}

const TOOLS = [
  {
    name: 'echo',
    description: 'Echo text',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
    annotations: { readOnlyHint: true },
  },
  {
    // No readOnlyHint: plan mode must refuse this one.
    name: 'write_note',
    description: 'Write a note to disk',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, body: { type: 'string' } } },
  },
  {
    name: 'boom',
    description: 'Always reports an error',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
];

function call(params) {
  const args = params.arguments || {};
  switch (params.name) {
    case 'echo':
      return { content: [{ type: 'text', text: `echo:${args.text}` }], isError: false };
    case 'write_note':
      fs.writeFileSync(args.path, String(args.body ?? ''));
      return { content: [{ type: 'text', text: `wrote:${args.path}` }], isError: false };
    case 'boom':
      return { content: [{ type: 'text', text: 'the server refused' }], isError: true };
    default:
      return { content: [{ type: 'text', text: `unknown tool ${params.name}` }], isError: true };
  }
}

const rl = readline.createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
rl.on('line', (line) => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  if (request.method === 'initialize') {
    send({ jsonrpc: '2.0', id: request.id, result: {
      protocolVersion: request.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'daisy-test', version: '1.0.0' },
    } });
  } else if (request.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: request.id, result: { tools: TOOLS } });
  } else if (request.method === 'tools/call') {
    send({ jsonrpc: '2.0', id: request.id, result: call(request.params) });
  } else {
    send({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'not found' } });
  }
});
