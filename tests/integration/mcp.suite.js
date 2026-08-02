'use strict';
/**
 * Connects a real MCP client to `daisy mcp` over a real stdio pipe — the same
 * path OpenCode or any other MCP client would take. Nothing is stubbed: the
 * server runs as a separate process from the compiled CLI.
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const assert = require('assert');
const { execSync } = require('child_process');

const PROJECT = path.resolve(__dirname, '..', '..');
const CLI = path.join(PROJECT, 'dist/cli/index.js');

const { Client } = require('@modelcontextprotocol/sdk/client');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  PASS  ${name}`);
  } catch (err) {
    results.push({ name, ok: false, error: err.message });
    console.log(`  FAIL  ${name}\n        ${String(err.message).split('\n').join('\n        ')}`);
  }
}

function makeWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'daisy-mcp-'));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'src', 'math.js'),
    'function average(numbers) {\n  return numbers.reduce((a, b) => a + b, 0) / numbers.length;\n}\n\nmodule.exports = { average };\n',
  );
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'mcp-ws', version: '1.0.0' }, null, 2));
  fs.writeFileSync(path.join(root, '.env'), 'SECRET_TOKEN=hunter2\n');
  execSync('git init -q && git -c user.email=t@t -c user.name=t add -A && git -c user.email=t@t -c user.name=t commit -qm base',
    { cwd: root, stdio: 'ignore', shell: '/bin/zsh' });
  return root;
}

const textOf = (res) => (res.content || []).map((c) => c.text).join('\n');

async function connect(root, extraArgs = []) {
  const client = new Client({ name: 'daisy-test-client', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [CLI, 'mcp', ...extraArgs],
    cwd: root,
    stderr: 'ignore',
  });
  await client.connect(transport);
  return client;
}

async function main() {
  const root = makeWorkspace();
  console.log(`workspace: ${root}\n`);

  let client = await connect(root);

  await test('a client can connect and list the served tools', async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    assert.deepStrictEqual(names, ['find_symbol', 'git_diff', 'git_status', 'list_files', 'read_file', 'search_text'],
      `unexpected tool set: ${names.join(', ')}`);
    for (const tool of tools) {
      assert.ok(tool.description, `${tool.name} has no description`);
      assert.ok(tool.inputSchema, `${tool.name} has no input schema`);
    }
  });

  await test('read_file returns the real file contents', async () => {
    const res = await client.callTool({ name: 'read_file', arguments: { path: 'src/math.js' } });
    assert.ok(/function average/.test(textOf(res)), `unexpected content: ${textOf(res).slice(0, 80)}`);
  });

  await test('list_files sees the workspace', async () => {
    const res = await client.callTool({ name: 'list_files', arguments: { glob: 'src/**/*.js' } });
    assert.ok(/math\.js/.test(textOf(res)), 'the file list is missing src/math.js');
  });

  await test('search_text finds a match', async () => {
    const res = await client.callTool({ name: 'search_text', arguments: { query: 'reduce' } });
    assert.ok(/math\.js/.test(textOf(res)), 'the search found nothing');
  });

  await test('find_symbol answers, or says how to get the answer', async () => {
    // Without a built index there is nothing to search; the tool must point the
    // client at search_text rather than silently returning nothing.
    const res = await client.callTool({ name: 'find_symbol', arguments: { name: 'average' } });
    const text = textOf(res);
    assert.ok(/math\.js/.test(text) || /search_text/.test(text),
      `unhelpful reply with no index: ${text.slice(0, 120)}`);
  });

  await test('git_status works through the protocol', async () => {
    const res = await client.callTool({ name: 'git_status', arguments: {} });
    assert.ok(/clean|main|branch/i.test(textOf(res)), `unexpected status: ${textOf(res).slice(0, 80)}`);
  });

  await test('no write tool is exposed to a client that cannot approve', async () => {
    const { tools } = await client.listTools();
    for (const forbidden of ['write_file', 'apply_patch', 'delete_file', 'run_command', 'git_commit', 'write_document']) {
      assert.ok(!tools.some((t) => t.name === forbidden), `${forbidden} must not be served by default`);
    }
  });

  await test('the workspace boundary still holds over MCP', async () => {
    const res = await client.callTool({ name: 'read_file', arguments: { path: '../../etc/hosts' } });
    assert.ok(res.isError, 'reading outside the workspace should fail');
    assert.ok(/outside the workspace/i.test(textOf(res)), `unexpected error: ${textOf(res)}`);
  });

  await test('secret files stay unreadable over MCP', async () => {
    const res = await client.callTool({ name: 'read_file', arguments: { path: '.env' } });
    assert.ok(res.isError, '.env should not be readable');
    assert.ok(/credential/i.test(textOf(res)), `unexpected error: ${textOf(res)}`);
  });

  await test('an unknown tool is refused, not crashed on', async () => {
    // The SDK reports this as an error result rather than throwing; either way
    // the server must stay up, which the next call proves.
    let errored = false;
    try {
      const res = await client.callTool({ name: 'rm_rf', arguments: {} });
      errored = Boolean(res.isError);
    } catch {
      errored = true;
    }
    assert.ok(errored, 'an unknown tool should be refused');
    const still = await client.callTool({ name: 'git_status', arguments: {} });
    assert.ok(!still.isError, 'the server died after an unknown tool');
  });

  await client.close();

  /* ------------------------------------------- opt-in document rendering */
  client = await connect(root, ['--allow-documents']);

  await test('--allow-documents adds exactly one tool', async () => {
    const { tools } = await client.listTools();
    assert.ok(tools.some((t) => t.name === 'write_document'), 'write_document was not exposed');
    assert.ok(!tools.some((t) => t.name === 'write_file'), 'the opt-in must not unlock arbitrary writes');
  });

  await test('a client can render a PDF into the workspace', async () => {
    const res = await client.callTool({
      name: 'write_document',
      arguments: { path: 'docs/from-mcp.pdf', title: 'Written over MCP', content: '# Hello\n\n- from another agent' },
    });
    assert.ok(!res.isError, `write failed: ${textOf(res)}`);
    const file = path.join(root, 'docs/from-mcp.pdf');
    assert.ok(fs.existsSync(file), 'the PDF was not created');
    assert.strictEqual(fs.readFileSync(file).subarray(0, 5).toString('latin1'), '%PDF-');
  });

  await test('the PDF it just wrote can be read back through read_file', async () => {
    const res = await client.callTool({ name: 'read_file', arguments: { path: 'docs/from-mcp.pdf' } });
    assert.ok(/from another agent/.test(textOf(res)), `extraction failed: ${textOf(res).slice(0, 120)}`);
  });

  await client.close();
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${'='.repeat(64)}`);
  console.log(`${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error('MCP SUITE CRASHED:', err);
  process.exit(2);
});
