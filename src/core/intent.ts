import { Mode } from './types';

/**
 * Picking plan vs build automatically.
 *
 * The mode is a permission boundary — plan mode cannot write files or run
 * commands — so choosing it from the request text is only safe because every
 * edit and command still needs the user's approval. This decides where the
 * agent *starts*, not what it is allowed to do without asking.
 *
 * Ambiguity resolves to plan. Being asked to read when you wanted a change
 * costs one follow-up; the opposite starts a small model editing files it was
 * only meant to describe.
 */

/** Verbs that ask for the workspace to change. */
const CHANGE_VERBS = [
  'fix', 'add', 'create', 'write', 'implement', 'refactor', 'rename', 'delete',
  'remove', 'update', 'change', 'modify', 'migrate', 'install', 'generate',
  'build', 'make', 'convert', 'apply', 'patch', 'bump', 'upgrade', 'replace',
  'extract', 'split', 'merge', 'format', 'rewrite', 'clean', 'tidy', 'commit',
  'run', 'execute', 'set', 'wire', 'hook', 'port', 'introduce', 'drop',
];

/** Openers that ask about the workspace rather than for a change to it. */
const QUESTION_OPENERS = [
  'what', 'why', 'how', 'where', 'when', 'who', 'which', 'is', 'are', 'does',
  'do', 'did', 'can', 'could', 'should', 'would', 'will', 'explain', 'describe',
  'summarise', 'summarize', 'review', 'compare', 'show', 'list', 'find',
  'tell', 'walk', 'help',
];

/** Phrases that mean "explain how to", not "do it". */
const ADVISORY = /\b(how (do|would|can|should) (i|we|you)|what('s| is) the best way|any ideas|thoughts on|advice on)\b/i;

export interface ModeChoice {
  mode: Mode;
  /** Shown in the UI so the choice is never a mystery. */
  reason: string;
  /** False when the text gave no real signal and plan was the safe default. */
  confident: boolean;
}

export function chooseMode(message: string): ModeChoice {
  const text = message.trim().toLowerCase();
  if (!text) return { mode: 'plan', reason: 'empty request', confident: false };

  // "How do I add caching?" wants an explanation, even though it says "add".
  if (ADVISORY.test(text)) {
    return { mode: 'plan', reason: 'asking how to do something, not asking for it to be done', confident: true };
  }

  let words = text.split(/[^a-z0-9']+/).filter(Boolean);
  if (words.length === 0) return { mode: 'plan', reason: 'no words to judge', confident: false };

  // "Could you refactor this" is an instruction wearing a question's clothes.
  // Strip the politeness so the real verb is the one that gets judged, but only
  // for "<modal> you", so "can the parser handle utf-8?" stays a question.
  const SOFTENERS = new Set(['please', 'pls', 'kindly', 'just', 'now', 'so']);
  const MODALS = new Set(['can', 'could', 'would', 'will', 'do']);
  for (;;) {
    if (words.length > 1 && SOFTENERS.has(words[0])) {
      words = words.slice(1);
      continue;
    }
    if (words.length > 2 && MODALS.has(words[0]) && words[1] === 'you') {
      words = words.slice(2);
      continue;
    }
    break;
  }
  if (words.length === 0) return { mode: 'plan', reason: 'no words to judge', confident: false };

  const first = words[0];

  // A leading imperative is the clearest signal there is: "fix the parser".
  if (CHANGE_VERBS.includes(first)) {
    return { mode: 'build', reason: `"${first}" asks for a change`, confident: true };
  }
  // An auxiliary plus "you" is a polite imperative, not a question about
  // capability: "could you refactor" asks for the refactor to happen.
  if (/^(please\s+|(?:can|could|would|will)\s+you\s+)/.test(text)) {
    const requested = words.findIndex((word) => CHANGE_VERBS.includes(word));
    if (requested >= 0 && requested < 6) {
      return { mode: 'build', reason: `"${words[requested]}" asks for a change`, confident: true };
    }
  }
  if (QUESTION_OPENERS.includes(first) || text.endsWith('?')) {
    return { mode: 'plan', reason: 'phrased as a question', confident: true };
  }

  // Otherwise look for a change verb anywhere reasonably early, so
  // "please add a test" and "can you refactor this" still land in build.
  const idx = words.findIndex((w) => CHANGE_VERBS.includes(w));
  if (idx >= 0 && idx < 6) {
    return { mode: 'build', reason: `"${words[idx]}" asks for a change`, confident: true };
  }

  return { mode: 'plan', reason: 'no clear request to change anything', confident: false };
}

/** One-line label for the header, e.g. "auto · build". */
export function describeChoice(choice: ModeChoice): string {
  return `auto · ${choice.mode}${choice.confident ? '' : ' (unclear — defaulted to read-only)'}`;
}
