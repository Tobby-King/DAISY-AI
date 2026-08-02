import { describe, expect, it } from 'vitest';
import { extractToolCall, looseArgs, stripToolFence } from '../src/core/agent';
import { fitToContext } from '../src/core/context';

const fence = (body: string) => '```daisy-tool\n' + body + '\n```';

describe('tool call extraction', () => {
  it('parses a well-formed call', () => {
    const call = extractToolCall(fence('{"tool":"read_file","args":{"path":"src/index.ts"}}'));
    expect(call).toEqual({ tool: 'read_file', args: { path: 'src/index.ts' } });
  });

  it('accepts a flattened call with no args object', () => {
    // qwen2.5-coder emits this shape in practice.
    const call = extractToolCall(
      fence('{"tool":"apply_patch","path":"greet.js","patch":"a\\nb","reason":"fix"}'),
    );
    expect(call?.tool).toBe('apply_patch');
    expect(call?.args.path).toBe('greet.js');
    expect(call?.args.reason).toBe('fix');
  });

  it('recovers a call whose strings contain raw newlines', () => {
    const broken = fence(
      '{"tool": "apply_patch", "args": {"path": "a.ts", "patch": "<<<<<<< SEARCH\nold\n=======\nnew\n>>>>>>> REPLACE"}}',
    );
    expect(() => JSON.parse(broken.split('\n').slice(1, -1).join('\n'))).toThrow();
    const call = extractToolCall(broken);
    expect(call?.tool).toBe('apply_patch');
    expect(call?.args.path).toBe('a.ts');
    expect(String(call?.args.patch)).toContain('SEARCH');
  });

  it('recovers a call with unescaped quotes inside a value', () => {
    const call = extractToolCall(
      fence('{"tool":"apply_patch","path":"g.js","patch":"return "Hello " + nam;","reason":"fix"}'),
    );
    expect(call?.args.path).toBe('g.js');
    expect(String(call?.args.patch)).toContain('Hello');
  });

  it('tolerates a missing closing fence', () => {
    const call = extractToolCall('```daisy-tool\n{"tool":"git_status","args":{}}');
    expect(call?.tool).toBe('git_status');
  });

  it('returns null for prose and for unknown tools', () => {
    expect(extractToolCall('Here is my explanation of the code.')).toBeNull();
    expect(extractToolCall(fence('{"tool":"delete_everything","args":{}}'))).toBeNull();
  });

  it('never reports a tool call for a prose answer mentioning tools', () => {
    expect(extractToolCall('You could use read_file or apply_patch here.')).toBeNull();
  });

  it('strips the fence from displayed text', () => {
    const text = 'Before.\n' + fence('{"tool":"git_status","args":{}}') + '\nAfter.';
    expect(stripToolFence(text)).toBe('Before.\n\nAfter.');
  });

  it('strips an unterminated fence so raw JSON never reaches the user', () => {
    const text = 'Here you go.\n```daisy-tool\n{"tool":"read_file","args":{"path":"a.ts"}}';
    expect(stripToolFence(text)).toBe('Here you go.');
  });

  it('extracts only known keys', () => {
    expect(looseArgs('"path": "a.ts", "nonsense": "b"')).toEqual({ path: 'a.ts' });
  });
});

describe('context fitting', () => {
  const msg = (role: string, size: number) => ({ role, content: 'x'.repeat(size) });

  it('leaves a small conversation untouched', () => {
    const messages = [msg('system', 500), msg('user', 200), msg('assistant', 200)];
    const fitted = fitToContext(messages, 16384);
    expect(fitted.dropped).toBe(0);
    expect(fitted.messages).toHaveLength(3);
  });

  it('always keeps the system prompt, which carries the security rules', () => {
    // Ollama truncates from the front, which would remove exactly this.
    const messages = [msg('system', 3000), ...Array.from({ length: 20 }, () => msg('user', 4000))];
    const fitted = fitToContext(messages, 4096);
    expect(fitted.messages[0].content).toHaveLength(3000);
    expect(fitted.dropped).toBeGreaterThan(0);
  });

  it('keeps the most recent exchange and reports what it dropped', () => {
    const messages = [
      msg('system', 1000),
      { role: 'user', content: 'OLDEST' + 'x'.repeat(20000) },
      { role: 'user', content: 'NEWEST' },
    ];
    const fitted = fitToContext(messages, 4096);
    const rendered = fitted.messages.map((m) => m.content).join('\n');
    expect(rendered).toContain('NEWEST');
    expect(rendered).not.toContain('OLDEST');
    expect(rendered).toMatch(/earlier step\(s\) dropped/);
  });

  it('stays within the requested budget', () => {
    const messages = [msg('system', 2000), ...Array.from({ length: 30 }, () => msg('user', 5000))];
    const fitted = fitToContext(messages, 8192);
    const chars = fitted.messages.reduce((n, m) => n + m.content.length, 0);
    expect(chars).toBeLessThan(8192 * 3.2);
  });

  it('bounds an oversized initial user prompt without dropping the system rules', () => {
    const messages = [
      { role: 'system', content: 'RULES-BEGIN\n' + 's'.repeat(30_000) + '\nRULES-END' },
      { role: 'user', content: 'REQUEST-BEGIN\n' + 'u'.repeat(100_000) + '\nREQUEST-END' },
    ];
    const fitted = fitToContext(messages, 4096);
    const chars = fitted.messages.reduce((n, m) => n + m.content.length, 0);
    expect(chars).toBeLessThanOrEqual((4096 - 1024) * 3.2);
    expect(fitted.messages[0].content).toContain('RULES-BEGIN');
    expect(fitted.messages[0].content).toContain('RULES-END');
    expect(fitted.messages.at(-1)?.content).toContain('REQUEST-BEGIN');
    expect(fitted.messages.at(-1)?.content).toContain('REQUEST-END');
  });
});
