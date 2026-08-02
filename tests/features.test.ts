import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { extractToolCall, extractToolCalls, stripTranscriptEcho } from '../src/core/agent';
import { buildIndex, extractSymbols, findSymbol, searchIndex, tokenize } from '../src/core/codeIndex';
import { cleanSuggestion } from '../src/core/completion';
import { readJournal, recordChange, undoLast } from '../src/core/history';
import { executeTool, newSessionPolicy, ToolContext, windowsExecutable } from '../src/core/tools';
import { Approvals, DEFAULT_CONFIG, denyAll, EditRequest } from '../src/core/types';

let workspace: string;
let stateDir: string;

beforeAll(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'daisy-state-'));
  // Keeps sessions, undo journals and index caches out of the real home folder.
  process.env.DAISY_STATE_DIR = stateDir;
});

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'daisy-feat-'));
  fs.mkdirSync(path.join(workspace, 'src'));
  fs.writeFileSync(
    path.join(workspace, 'src', 'auth.ts'),
    'export function validateLogin(user: string) {\n  return user.length > 0;\n}\n',
  );
  fs.writeFileSync(path.join(workspace, 'src', 'math.ts'), 'export const addNumbers = (a: number, b: number) => a + b;\n');
  fs.writeFileSync(path.join(workspace, 'README.md'), '# testbed\nnothing to see\n');
});

afterAll(() => {
  fs.rmSync(stateDir, { recursive: true, force: true });
});

function context(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    workspaceRoot: workspace,
    mode: 'build',
    config: { ...DEFAULT_CONFIG },
    approvals: denyAll,
    changedFiles: new Set<string>(),
    policy: newSessionPolicy(),
    commands: [],
    ...overrides,
  };
}

const fence = (json: unknown) => '```daisy-tool\n' + JSON.stringify(json) + '\n```';

describe('several tool calls in one reply', () => {
  it('runs each block in order', () => {
    const reply = [
      'Reading both files.',
      fence({ tool: 'read_file', args: { path: 'src/auth.ts' } }),
      fence({ tool: 'read_file', args: { path: 'src/math.ts' } }),
    ].join('\n');
    const calls = extractToolCalls(reply);
    expect(calls).toHaveLength(2);
    expect(calls[0].args.path).toBe('src/auth.ts');
    expect(calls[1].args.path).toBe('src/math.ts');
  });

  it('caps a reply at three blocks so the budget cannot be gamed', () => {
    const reply = Array.from({ length: 6 }, (_, i) =>
      fence({ tool: 'read_file', args: { path: `src/file${i}.ts` } }),
    ).join('\n');
    expect(extractToolCalls(reply)).toHaveLength(3);
  });

  it('still returns a single call for a single block', () => {
    const call = extractToolCall(fence({ tool: 'git_status', args: {} }));
    expect(call?.tool).toBe('git_status');
  });

  it('finds nothing in prose', () => {
    expect(extractToolCalls('I would use read_file here, but I already have the contents.')).toEqual([]);
  });
});

describe('a model that parrots the transcript', () => {
  it('drops a tool result the model invented for itself', () => {
    // Observed against qwen2.5-coder:7b after ~19 turns: the reply ran past its
    // own answer and predicted the next TOOL RESULT message.
    const reply = [
      'I will now update the task list with these steps.',
      '',
      'TOOL RESULT (todo_write) — success:',
      'Task list updated successfully.',
    ].join('\n');
    expect(stripTranscriptEcho(reply)).toBe('I will now update the task list with these steps.');
  });

  it('leaves a genuine answer alone', () => {
    const answer = 'The loop bound is wrong: `i <= items.length` reads one past the end.';
    expect(stripTranscriptEcho(answer)).toBe(answer);
  });

  it('leaves prose that merely mentions tool results alone', () => {
    const answer = 'Each tool result comes back to the model before it answers.';
    expect(stripTranscriptEcho(answer)).toBe(answer);
  });
});

describe('delete and rename', () => {
  const approveEverything: Approvals = {
    async approveEdit() {
      return 'once';
    },
    async approveCommand() {
      return 'once';
    },
  };

  it('does not delete without approval', async () => {
    const result = await executeTool({ tool: 'delete_file', args: { path: 'src/math.ts', reason: 'unused' } }, context());
    expect(result.success).toBe(false);
    expect(fs.existsSync(path.join(workspace, 'src', 'math.ts'))).toBe(true);
  });

  it('deletes after approval and records an undo entry', async () => {
    const ctx = context({ approvals: approveEverything });
    const result = await executeTool({ tool: 'delete_file', args: { path: 'src/math.ts', reason: 'unused' } }, ctx);
    expect(result.success).toBe(true);
    expect(fs.existsSync(path.join(workspace, 'src', 'math.ts'))).toBe(false);

    const journal = await readJournal(workspace);
    expect(journal[journal.length - 1]).toMatchObject({ action: 'delete', path: 'src/math.ts' });
  });

  it('refuses to delete a directory', async () => {
    const result = await executeTool({ tool: 'delete_file', args: { path: 'src', reason: 'no' } }, context({ approvals: approveEverything }));
    expect(result.success).toBe(false);
  });

  it('renames inside the workspace and refuses to overwrite', async () => {
    const ctx = context({ approvals: approveEverything });
    const moved = await executeTool(
      { tool: 'rename_file', args: { path: 'src/math.ts', target: 'src/numbers.ts', reason: 'clearer name' } },
      ctx,
    );
    expect(moved.success).toBe(true);
    expect(fs.existsSync(path.join(workspace, 'src', 'numbers.ts'))).toBe(true);

    fs.writeFileSync(path.join(workspace, 'src', 'taken.ts'), 'x\n');
    const clash = await executeTool(
      { tool: 'rename_file', args: { path: 'src/numbers.ts', target: 'src/taken.ts' } },
      ctx,
    );
    expect(clash.success).toBe(false);
    expect(clash.error).toMatch(/already exists/);
  });

  it('never renames out of the workspace', async () => {
    const result = await executeTool(
      { tool: 'rename_file', args: { path: 'src/math.ts', target: '../escaped.ts' } },
      context({ approvals: approveEverything }),
    );
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/outside the workspace/);
  });

  it('accepts the argument names models actually send for a rename', async () => {
    const ctx = context({ approvals: approveEverything });
    const result = await executeTool(
      { tool: 'rename_file', args: { from: 'src/math.ts', to: 'src/renamed.ts', why: 'tidy' } },
      ctx,
    );
    expect(result.success).toBe(true);
    expect(fs.existsSync(path.join(workspace, 'src', 'renamed.ts'))).toBe(true);
  });

  it('plan mode cannot delete, rename or commit', async () => {
    for (const tool of ['delete_file', 'rename_file', 'git_commit'] as const) {
      const result = await executeTool({ tool, args: { path: 'src/math.ts', target: 'x.ts', message: 'm' } }, context({ mode: 'plan' }));
      expect(result.success, tool).toBe(false);
      expect(result.error).toMatch(/Plan mode/);
    }
  });
});

describe('always-allow', () => {
  it('asks once, then stops asking for the rest of the session', async () => {
    let asked = 0;
    const approvals: Approvals = {
      async approveEdit(_req: EditRequest) {
        asked++;
        return 'always';
      },
      async approveCommand() {
        return 'deny';
      },
    };
    const ctx = context({ approvals });

    const first = await executeTool({ tool: 'write_file', args: { path: 'src/one.ts', content: 'a\n' } }, ctx);
    const second = await executeTool({ tool: 'write_file', args: { path: 'src/two.ts', content: 'b\n' } }, ctx);

    expect(first.success).toBe(true);
    expect(second.success).toBe(true);
    expect(asked).toBe(1);
    expect(ctx.policy!.alwaysEdits).toBe(true);
  });

  it('is not inherited by a fresh session policy', () => {
    // alwaysHosts starts empty too: network trust is never inherited either.
    expect(newSessionPolicy()).toEqual({ alwaysEdits: false, alwaysCommands: false, alwaysHosts: new Set() });
  });
});

describe('undo', () => {
  const approvals: Approvals = {
    async approveEdit() {
      return 'once';
    },
    async approveCommand() {
      return 'once';
    },
  };

  it('restores a patched file', async () => {
    const file = path.join(workspace, 'src', 'math.ts');
    const before = fs.readFileSync(file, 'utf8');
    const ctx = context({ approvals });

    const patched = await executeTool(
      {
        tool: 'apply_patch',
        args: {
          path: 'src/math.ts',
          patch: '<<<<<<< SEARCH\nexport const addNumbers\n=======\nexport const sumNumbers\n>>>>>>> REPLACE',
        },
      },
      ctx,
    );
    expect(patched.success).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toContain('sumNumbers');

    const undone = await undoLast(workspace, 1);
    expect(undone.success).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  it('removes a file DAISY created', async () => {
    const ctx = context({ approvals });
    await executeTool({ tool: 'write_file', args: { path: 'src/new.ts', content: 'export const x = 1;\n' } }, ctx);
    expect(fs.existsSync(path.join(workspace, 'src', 'new.ts'))).toBe(true);

    const undone = await undoLast(workspace, 1);
    expect(undone.success).toBe(true);
    expect(fs.existsSync(path.join(workspace, 'src', 'new.ts'))).toBe(false);
  });

  it('brings back a deleted file', async () => {
    const ctx = context({ approvals });
    const before = fs.readFileSync(path.join(workspace, 'src', 'math.ts'), 'utf8');
    await executeTool({ tool: 'delete_file', args: { path: 'src/math.ts' } }, ctx);

    const undone = await undoLast(workspace, 1);
    expect(undone.success).toBe(true);
    expect(fs.readFileSync(path.join(workspace, 'src', 'math.ts'), 'utf8')).toBe(before);
  });

  it('reverses a rename', async () => {
    const ctx = context({ approvals });
    await executeTool({ tool: 'rename_file', args: { path: 'src/math.ts', target: 'src/moved.ts' } }, ctx);

    const undone = await undoLast(workspace, 1);
    expect(undone.success).toBe(true);
    expect(fs.existsSync(path.join(workspace, 'src', 'math.ts'))).toBe(true);
    expect(fs.existsSync(path.join(workspace, 'src', 'moved.ts'))).toBe(false);
  });

  it('refuses to discard work done after DAISY wrote the file', async () => {
    const ctx = context({ approvals });
    await executeTool({ tool: 'write_file', args: { path: 'src/mine.ts', content: 'daisy\n' } }, ctx);
    fs.writeFileSync(path.join(workspace, 'src', 'mine.ts'), 'my own edit\n');

    const undone = await undoLast(workspace, 1);
    expect(undone.success).toBe(false);
    expect(undone.error).toMatch(/changed since/);
    expect(fs.readFileSync(path.join(workspace, 'src', 'mine.ts'), 'utf8')).toBe('my own edit\n');
  });

  it('says so plainly when there is nothing to undo', async () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'daisy-empty-'));
    const result = await undoLast(empty, 1);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/has not changed anything/);
    fs.rmSync(empty, { recursive: true, force: true });
  });

  it('never records content it could not restore', async () => {
    await recordChange(workspace, {
      action: 'update',
      path: 'src/huge.ts',
      before: 'x'.repeat(600 * 1024),
      after: 'y',
      reason: 'oversized',
    });
    const journal = await readJournal(workspace);
    expect(journal[journal.length - 1].reversible).toBe(false);
    expect(journal[journal.length - 1].before).toBeNull();
  });
});

describe('committing', () => {
  const approvals: Approvals = {
    async approveEdit() {
      return 'once';
    },
    async approveCommand() {
      return 'once';
    },
  };

  function makeRepo(): void {
    const git = (args: string) =>
      execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args.split(' ')], { cwd: workspace });
    git('init -q');
    git('add -A');
    git('commit -qm base');
  }

  it('commits only after approval, and never pushes', async () => {
    makeRepo();
    fs.writeFileSync(path.join(workspace, 'src', 'math.ts'), 'export const addNumbers = () => 0;\n');

    const declined = await executeTool({ tool: 'git_commit', args: { message: 'nope' } }, context());
    expect(declined.success).toBe(false);

    const committed = await executeTool(
      { tool: 'git_commit', args: { message: 'Simplify addNumbers', reason: 'user asked' } },
      context({ approvals }),
    );
    expect(committed.success).toBe(true);
    expect(committed.data).toMatch(/Nothing was pushed/);

    const log = execFileSync('git', ['log', '--oneline'], { cwd: workspace, encoding: 'utf8' });
    expect(log).toContain('Simplify addNumbers');
  });

  it('says so when there is nothing to commit', async () => {
    makeRepo();
    const result = await executeTool({ tool: 'git_commit', args: { message: 'empty' } }, context({ approvals }));
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/nothing to commit/i);
  });

  it('refuses outside a repository', async () => {
    const result = await executeTool({ tool: 'git_commit', args: { message: 'x' } }, context({ approvals }));
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/not a Git repository/);
  });

  it('never commits a credential file that appeared in the tree', async () => {
    makeRepo();
    fs.writeFileSync(path.join(workspace, '.env'), 'SECRET=shh\n');
    fs.writeFileSync(path.join(workspace, 'src', 'math.ts'), 'export const addNumbers = () => 1;\n');

    const committed = await executeTool({ tool: 'git_commit', args: { message: 'work' } }, context({ approvals }));
    expect(committed.success).toBe(true);
    const files = execFileSync('git', ['show', '--name-only', '--format=', 'HEAD'], {
      cwd: workspace,
      encoding: 'utf8',
    });
    expect(files).not.toContain('.env');
    expect(files).toContain('src/math.ts');
  });
});

describe('code index', () => {
  it('splits identifiers into searchable terms', () => {
    expect(tokenize('validateLoginToken')).toEqual(['validate', 'login', 'token']);
    expect(tokenize('read_file_sync')).toEqual(['read', 'file', 'sync']);
  });

  it('extracts declarations across languages', () => {
    const symbols = extractSymbols(
      'export function alpha() {}\nclass Beta {}\ninterface Gamma {}\ndef delta():\nfn epsilon() {}\n',
    );
    expect(symbols).toEqual(expect.arrayContaining(['alpha', 'Beta', 'Gamma', 'delta', 'epsilon']));
  });

  it('ranks the file that actually declares the symbol', async () => {
    const built = await buildIndex(workspace);
    expect(built.success).toBe(true);

    const hits = searchIndex(built.data!, 'where is validateLogin defined');
    expect(hits[0].path).toBe('src/auth.ts');

    const declarations = findSymbol(built.data!, 'validateLogin');
    expect(declarations).toEqual([{ path: 'src/auth.ts', symbol: 'validateLogin' }]);
  });

  it('never indexes credentials or ignored directories', async () => {
    fs.writeFileSync(path.join(workspace, '.env'), 'SECRET=shh\n');
    fs.mkdirSync(path.join(workspace, 'node_modules', 'left-pad'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'node_modules', 'left-pad', 'index.js'), 'module.exports = 1;\n');

    const built = await buildIndex(workspace);
    const paths = built.data!.files.map((f) => f.path);
    expect(paths).not.toContain('.env');
    expect(paths.some((p) => p.includes('node_modules'))).toBe(false);
  });

  it('reuses entries for files that have not changed', async () => {
    const first = await buildIndex(workspace);
    const original = first.data!.files.find((f) => f.path === 'src/auth.ts')!;
    fs.writeFileSync(path.join(workspace, 'src', 'math.ts'), 'export const changed = 2;\n');

    const second = await buildIndex(workspace);
    const reused = second.data!.files.find((f) => f.path === 'src/auth.ts')!;
    const rebuilt = second.data!.files.find((f) => f.path === 'src/math.ts')!;
    expect(reused.hash).toBe(original.hash);
    expect(rebuilt.symbols).toContain('changed');
  });

  it('answers find_symbol from the index and admits when there is none', async () => {
    const withoutIndex = await executeTool({ tool: 'find_symbol', args: { name: 'validateLogin' } }, context());
    expect(withoutIndex.success).toBe(true);
    expect(String(withoutIndex.data)).toMatch(/No code index/);

    const built = await buildIndex(workspace);
    const found = await executeTool(
      { tool: 'find_symbol', args: { name: 'validateLogin' } },
      context({ index: built.data! }),
    );
    expect(String(found.data)).toContain('src/auth.ts');
  });
});

describe('inline suggestions', () => {
  it('strips fences and stops at text that already follows the cursor', () => {
    expect(cleanSuggestion('```ts\nconst a = 1;\n```', '')).toBe('const a = 1;');
    expect(
      cleanSuggestion('return total;\n}\nmodule.exports = { average };', 'module.exports = { average };'),
    ).toBe('return total;\n}');
  });

  it('does not cut on a lone brace, which real completions contain', () => {
    expect(cleanSuggestion('if (x) {\n  return 1;\n}', '}')).toBe('if (x) {\n  return 1;\n}');
  });

  it('drops an empty suggestion', () => {
    expect(cleanSuggestion('   \n  ', '')).toBe('');
  });

  it('never offers more than eight lines', () => {
    const long = Array.from({ length: 20 }, (_, i) => `line${i}`).join('\n');
    expect(cleanSuggestion(long, '').split('\n')).toHaveLength(8);
  });
});

describe('running commands on Windows', () => {
  it('leaves the executable alone on this platform', () => {
    // The .cmd suffix only applies on win32; everywhere else the name stands.
    expect(windowsExecutable('npm')).toBe(process.platform === 'win32' ? 'npm.cmd' : 'npm');
    expect(windowsExecutable('node')).toBe('node');
  });
});
