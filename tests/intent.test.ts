import { describe, expect, it } from 'vitest';
import { chooseMode, describeChoice } from '../src/core/intent';

const mode = (message: string) => chooseMode(message).mode;

describe('chooseMode', () => {
  it('routes questions to plan mode', () => {
    for (const message of [
      'what does the average function do?',
      'why is the build failing',
      'explain the approval flow',
      'where is the tool protocol defined',
      'is this covered by tests?',
      'compare the two parsers',
    ]) {
      expect(mode(message), message).toBe('plan');
    }
  });

  it('routes imperatives to build mode', () => {
    for (const message of [
      'fix the off-by-one in src/math.js',
      'add input validation to the auth service',
      'refactor this for clarity',
      'rename applyPatch to applyEdit',
      'delete the unused helper',
      'write a test for the parser',
    ]) {
      expect(mode(message), message).toBe('build');
    }
  });

  it('finds a change verb after a polite opener', () => {
    expect(mode('please add a test for this')).toBe('build');
    expect(mode('could you refactor the parser')).toBe('build');
  });

  it('treats "how do I…" as a request for advice, not for the work', () => {
    // The word "add" appears, but the user is asking to be taught.
    expect(mode('how do I add caching to this?')).toBe('plan');
    expect(mode('what is the best way to fix this')).toBe('plan');
    expect(chooseMode('how should we migrate the database').mode).toBe('plan');
  });

  it('defaults to read-only when the request gives no signal', () => {
    const choice = chooseMode('the parser');
    expect(choice.mode).toBe('plan');
    expect(choice.confident).toBe(false);
  });

  it('never guesses build for an empty request', () => {
    expect(chooseMode('').mode).toBe('plan');
    expect(chooseMode('   ').confident).toBe(false);
  });

  it('explains itself so the UI can show why', () => {
    const choice = chooseMode('fix the parser');
    expect(choice.reason).toMatch(/fix/);
    expect(describeChoice(choice)).toBe('auto · build');
    expect(describeChoice(chooseMode('the parser'))).toMatch(/defaulted to read-only/);
  });

  it('a trailing question mark wins over an ambiguous body', () => {
    expect(mode('the tests fail on main?')).toBe('plan');
  });
});
