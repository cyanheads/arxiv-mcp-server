/**
 * @fileoverview Reads a search query written URL-encoded, as arXiv's API manual
 * writes its query examples, or with typographic punctuation, decomposed
 * accents, or Latin f-ligatures as the plain query it stands for. Runs before
 * any other reader of the query, on both paths. See issues #144, #149, #155.
 * @module services/arxiv/mirror/url-encoding
 */

import { dateRangeOperands } from './query.js';

/**
 * An operator with a `+` for the space on each side and something after it to
 * join, which a closing parenthesis or another operator is not. Uppercase only,
 * as arXiv reads operators.
 */
const OPERATOR =
  /\+(?:AND\+NOT|ANDNOT|AND(?!\+NOT\+)|OR)\+(?![\s+]*(?:(?:ANDNOT|AND|OR)(?=[\s)]|%29)|(?:(?:ANDNOT|AND|OR|NOT)[\s+]*)?(?:$|\)|%29)))/y;

/** A word that is an operator itself, so one after it joins nothing. */
const OPERATOR_WORD = /^(?:AND|OR|NOT|ANDNOT)$/;

/** A date range operand, whatever its bounds. */
const DATE_RANGE = /(?:submittedDate|lastUpdatedDate):\[[^[\]()"]*\]/iy;

/** What `pattern`, which is sticky, matches at `index`. */
function matchAt(pattern: RegExp, text: string, index: number): string | undefined {
  pattern.lastIndex = index;
  return pattern.exec(text)?.[0];
}

/** A date range with its `+` signs read as spaces, when that makes it one the lexer reads. */
function readDateRange(range: string): string {
  const spaced = range.replaceAll('+', ' ');
  return dateRangeOperands(spaced).length === 1 ? spaced : range;
}

/** The text between two `%22`, where every `+` is a space: arXiv finds no author in `au:"del+maestro"`. */
const readPhrase = (text: string): string =>
  text.replaceAll('+', ' ').replaceAll('%28', '(').replaceAll('%29', ')');

/**
 * Latin f-ligatures expanded to ASCII letters before scanning (#155).
 * Scoped to U+FB00–U+FB04; U+FB05 (`ﬅ`) and U+FB06 (`ﬆ`) stay untouched.
 */
const F_LIGATURES: ReadonlyMap<string, string> = new Map([
  ['\uFB00', 'ff'],
  ['\uFB01', 'fi'],
  ['\uFB02', 'fl'],
  ['\uFB03', 'ffi'],
  ['\uFB04', 'ffl'],
]);

const F_LIGATURE_PATTERN = /[\uFB00-\uFB04]/g;

/**
 * Curly apostrophes (`’` U+2019, `‘` U+2018) and modifier letter apostrophe
 * (`ʼ` U+02BC) between two Unicode letters, rewritten to ASCII `'` (#155).
 * Fixed-width lookaround keeps matching linear on any input.
 */
const INTER_LETTER_APOSTROPHE = /(?<=\p{L})[\u2018\u2019\u02BC](?=\p{L})/gu;

/** Whether `text` holds any code unit outside ASCII. */
function hasNonAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x7f) return true;
  }
  return false;
}

/**
 * Linear, idempotent pre-scan normalization (#155):
 * 1. NFC composition (not NFKC, preserving superscripts, subscripts, and math symbols)
 *    so decomposed accents compose before the inter-letter apostrophe check and before
 *    mirror tokenization/author folding.
 * 2. Expand Latin f-ligatures U+FB00–U+FB04 to ASCII letters.
 * 3. Replace inter-letter `‘`, `’`, and `ʼ` with ASCII `'`.
 */
function normalizeQueryTypography(query: string): string {
  if (!hasNonAscii(query)) return query;
  return query
    .normalize('NFC')
    .replace(F_LIGATURE_PATTERN, (ch) => F_LIGATURES.get(ch) ?? ch)
    .replace(INTER_LETTER_APOSTROPHE, "'");
}

/**
 * Typographic double-quote delimiters read as ASCII `"` at phrase boundaries
 * (#149): `“` (U+201C), `”` (U+201D), `„` (U+201E), `‟` (U+201F), `«` (U+00AB),
 * `»` (U+00BB), `＂` (U+FF02), `〝` (U+301D), `〞` (U+301E), `〟` (U+301F).
 * Double prime (`″` U+2033) and non-inter-letter single quotes are excluded.
 */
export const TYPOGRAPHIC_QUOTE: ReadonlySet<string> = new Set(
  '\u201C\u201D\u201E\u201F\u00AB\u00BB\uFF02\u301D\u301E\u301F',
);

/** Index of the next typographic double quote (and straight `"` when `allowStraight`) from `from`, or `-1`. */
function findTypographicQuote(text: string, from: number, allowStraight: boolean): number {
  for (let j = from; j < text.length; j++) {
    const c = text[j] as string;
    if (TYPOGRAPHIC_QUOTE.has(c) || (allowStraight && c === '"')) return j;
  }
  return -1;
}

/**
 * The plain form of a query written as arXiv's manual URL-encodes it, or with
 * typographic double quotes:
 *
 * - `+AND+`, `+OR+`, `+ANDNOT+`, and `+AND+NOT+` are the operator between spaces,
 *   unless no operand follows it or none comes before it (the query or a group
 *   ends or starts there, or the word beside it is an operator too): arXiv answers
 *   a dangling operator with HTTP 400, and `ti:AND+OR+gates` as written with the
 *   papers on gates. Any other `+` stays, since it can be part of a word
 *   (`ti:C++`, `ti:graph+neural`, which arXiv splits there itself).
 * - `+TO+` is ` TO ` inside a complete date range, and text elsewhere.
 * - `%22…%22` is a quoted phrase, its `+` signs spaces.
 * - `%28` opens a group where a term or a prefix's value starts, and `%29` closes
 *   one a `%28` opened. Inside a word both stay: in
 *   `doi:10.1016/S0370-2693%2898%2900377-3` arXiv would read `(98)` as a group and
 *   join 20,985 papers with `OR`.
 * - A typographic double quote (`“ ” „ ‟ « » ＂ 〝 〞 〟`) where a term or a
 *   prefix's value starts opens a phrase closing at the next typographic quote
 *   or straight `"`, keeping its inner text verbatim; an unclosed opener or a
 *   mid-word quote (`ti:27”`) stays as written. A straight `"` with no later
 *   straight `"` closes at the next typographic quote when it opens a phrase;
 *   balanced straight `"…"` phrases stay verbatim.
 *
 * - Before scanning (#155): compose to NFC (not NFKC), expand Latin f-ligatures
 *   (`ﬀ ﬁ ﬂ ﬃ ﬄ`, U+FB00–U+FB04) to ASCII letters, and replace inter-letter
 *   curly/modifier apostrophes (`‘` U+2018, `’` U+2019, `ʼ` U+02BC between two
 *   `\p{L}` letters) with ASCII `'` (inside quoted phrases too). Non-inter-letter
 *   single quotes/apostrophes (`ti:‘attention’`, `ti:27’`, `ti:a’ b`, `ti:’tis`)
 *   and accents stay as written.
 *
 * A phrase already in balanced straight quotes keeps its URL-encoding and double
 * quotes as written. Linear in the query's length.
 */
export function readUrlEncoding(rawQuery: string): string {
  const query = normalizeQueryTypography(rawQuery);
  /** Whether a term, or the value of a prefix, starts at `i`, or `i` is inside a word. */
  let at = 'term' as 'term' | 'value' | 'word';
  /** Whether the current word has passed its first `:`, the only one that can end a prefix. */
  let prefixed = false;
  /** Where the value of the current word starts. */
  let valueStart = 0;
  /** `%28`s kept in the current word, each of which keeps one `%29`. */
  let keptParens = 0;
  /** Whether an operand ended before the term that starts at `i`, spaces aside. */
  let operandBefore = false;
  /** Groups a `%28` opened. A plain `(` is not one, so the echo of a query in parentheses reads as itself. */
  let openGroups = 0;
  let plain = '';
  let i = 0;

  /** Whether what ends at `i` can be the left side of an operator. */
  const endsOperand = (): boolean =>
    at === 'word'
      ? !OPERATOR_WORD.test(query.slice(valueStart, i))
      : at === 'term' && operandBefore;
  /**
   * Write `text` for the next `length` characters, after which a new term
   * starts; `operand` is whether an operator there has a left side to join.
   */
  const endTerm = (text: string, length: number, operand: boolean): void => {
    operandBefore = operand;
    plain += text;
    i += length;
    at = 'term';
    prefixed = false;
    keptParens = 0;
  };
  /** Keep the next `length` characters as part of the current word. */
  const keep = (length: number): void => {
    if (at !== 'word') valueStart = i;
    plain += query.slice(i, i + length);
    i += length;
    at = 'word';
  };

  while (i < query.length) {
    const ch = query[i] as string;
    const operator = ch === '+' ? matchAt(OPERATOR, query, i) : undefined;
    if (operator && endsOperand()) {
      endTerm(operator.replaceAll('+', ' '), operator.length, false);
      continue;
    }
    if (at === 'term') {
      const range = matchAt(DATE_RANGE, query, i);
      if (range) {
        endTerm(readDateRange(range), range.length, true);
        continue;
      }
    }
    if (ch === '"') {
      const close = query.indexOf('"', i + 1);
      if (close >= 0) {
        const phrase = query.slice(i, close + 1);
        endTerm(phrase, phrase.length, true);
        continue;
      }
      // No later straight `"` exists, so this fallback runs at most once per call.
      if (at !== 'word') {
        const typoClose = findTypographicQuote(query, i + 1, false);
        if (typoClose >= 0) {
          endTerm(`"${query.slice(i + 1, typoClose)}"`, typoClose + 1 - i, true);
          continue;
        }
      }
      const phrase = query.slice(i);
      endTerm(phrase, phrase.length, true);
      continue;
    }
    if (TYPOGRAPHIC_QUOTE.has(ch) && at !== 'word') {
      // A failed search is the last: no later typographic or straight quote exists.
      const close = findTypographicQuote(query, i + 1, true);
      if (close >= 0) {
        endTerm(`"${query.slice(i + 1, close)}"`, close + 1 - i, true);
        continue;
      }
    }
    const escaped = ch === '%' ? query.slice(i, i + 3) : '';
    if (escaped === '%22' && at !== 'word') {
      // A failed search is the last: no later `%22` can exist.
      const length = query.slice(i + 3).search(/%22|"/);
      if (length >= 0) {
        const close = i + 3 + length;
        const phrase = readPhrase(query.slice(i + 3, close));
        endTerm(`"${phrase}"`, close + (query[close] === '"' ? 1 : 3) - i, true);
        continue;
      }
    }
    if (escaped === '%28') {
      if (at !== 'word') {
        openGroups++;
        endTerm('(', 3, false);
      } else {
        keptParens++;
        keep(3);
      }
      continue;
    }
    if (escaped === '%29' && keptParens === 0 && openGroups > 0) {
      openGroups--;
      endTerm(')', 3, true);
      continue;
    }
    if (escaped === '%29' && keptParens > 0) {
      keptParens--;
      keep(3);
      continue;
    }
    if (/[\s()]/.test(ch)) {
      endTerm(ch, 1, ch === ')' || (ch !== '(' && endsOperand()));
    } else if (ch === ':' && at === 'word' && !prefixed) {
      keep(1);
      prefixed = true;
      at = 'value';
    } else {
      keep(1);
    }
  }
  return plain;
}
