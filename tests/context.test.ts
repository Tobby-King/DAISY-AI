import { describe, expect, it } from 'vitest';
import { needsProjectContext } from '../src/core/context';

describe('needsProjectContext', () => {
  it('skips grounding for bare greetings', () => {
    // "HELLO" used to preload a random notebook from an unrelated project.
    for (const greeting of ['HELLO', 'hi', 'Hey!', 'yo', 'good morning', 'hiya', 'sup']) {
      expect(needsProjectContext(greeting), greeting).toBe(false);
    }
  });

  it('skips grounding for pleasantries and meta questions', () => {
    for (const message of ['thanks', 'thank you', 'ok', 'cool', 'never mind', 'bye', 'who are you', 'what can you do']) {
      expect(needsProjectContext(message), message).toBe(false);
    }
  });

  it('grounds anything naming a path or a file', () => {
    for (const message of ['explain src/core/agent.ts', 'what is in package.json', 'look at media/icon.png']) {
      expect(needsProjectContext(message), message).toBe(true);
    }
  });

  it('grounds a greeting that also carries a real request', () => {
    expect(needsProjectContext('hi, fix src/app.ts')).toBe(true);
    expect(needsProjectContext('hello — where is the error handling?')).toBe(true);
  });

  it('grounds ordinary questions about the project', () => {
    for (const message of [
      'what does this project do',
      'add input validation to the auth service',
      'why does the build fail',
      'summarise the architecture for a new contributor',
    ]) {
      expect(needsProjectContext(message), message).toBe(true);
    }
  });

  it('treats an empty message as needing nothing', () => {
    expect(needsProjectContext('')).toBe(false);
    expect(needsProjectContext('   ')).toBe(false);
  });

  it('does not skip a long message that merely starts with a greeting', () => {
    expect(
      needsProjectContext('hey can you walk me through how the approval flow decides what to show the user'),
    ).toBe(true);
  });
});
