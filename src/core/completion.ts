/**
 * Shaping for inline (ghost-text) suggestions. Kept in core so it can be
 * tested without a running VS Code.
 */

/** Lines of a suggestion that are ever worth showing. */
export const MAX_SUGGESTION_LINES = 8;

/**
 * Trims what models add around a completion: fences, restated code, and text
 * that already follows the cursor.
 */
export function cleanSuggestion(raw: string, suffix: string): string {
  let text = raw.replace(/^\s*```[a-zA-Z0-9]*\n?/, '').replace(/```[\s\S]*$/, '');
  if (!text.trim()) return '';

  text = text.split('\n').slice(0, MAX_SUGGESTION_LINES).join('\n');

  // A model often re-emits the line that already sits after the cursor.
  const nextLine = suffix.split('\n', 1)[0]?.trim();
  if (nextLine && nextLine.length > 3) {
    const index = text.indexOf(nextLine);
    if (index > 0) text = text.slice(0, index);
  }
  return text.replace(/\s+$/, '');
}

/** Comment marker for a language, used when a model cannot fill in the middle. */
export function commentFor(languageId: string): string {
  if (/^(python|ruby|shellscript|yaml|toml|makefile|r|perl)$/.test(languageId)) return '#';
  if (/^(sql|lua|haskell)$/.test(languageId)) return '--';
  return '//';
}
