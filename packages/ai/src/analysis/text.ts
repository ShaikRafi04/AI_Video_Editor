const TERMINAL_PUNCTUATION = new Set(['.', '?', '!', '\u0964', '\u0965']);
const TRAILING_CLOSERS = new Set(['"', "'", '\u201D', '\u2019', ')', ']', '}', '\u00BB']);

/**
 * Normalize a transcript word token for whole-word lexicon and stutter matching.
 *
 * Applies Unicode NFC, trims whitespace, lowercases without locale sensitivity
 * and strips leading/trailing Unicode punctuation (`\p{P}`). Devanagari matras
 * and anusvara (`\p{M}`) plus internal hyphens and apostrophes are preserved.
 */
export function normalizeToken(raw: string): string {
  return raw
    .normalize('NFC')
    .trim()
    .toLowerCase()
    .replace(/^\p{P}+|\p{P}+$/gu, '')
    .trim();
}

/**
 * Test whether raw word text ends a sentence.
 *
 * Whitespace and trailing closing quotes/brackets (`" ' ” ’ ) ] } »`) are
 * ignored before checking the final character for `.`, `?`, `!`, `।` (U+0964)
 * or `॥` (U+0965). Ellipsis (`…`) does not force a split.
 */
export function hasSentenceTerminalPunctuation(raw: string): boolean {
  let end = raw.length;
  while (end > 0) {
    const char = raw[end - 1];
    if (char === undefined) return false;
    if (char.trim() === '' || TRAILING_CLOSERS.has(char)) {
      end -= 1;
      continue;
    }
    return TERMINAL_PUNCTUATION.has(char);
  }
  return false;
}
