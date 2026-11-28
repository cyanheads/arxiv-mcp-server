/**
 * @fileoverview The spelling the mirror gives author names, as arXiv's author
 * search reads them (issues #100, #106, #107). arXiv folds an author name to
 * ASCII — `ł`, `ø`, `ß`, and the other letters below, and every accent —, then
 * applies German normalization (`ae` → `a`, `oe` → `o`, and `ue` → `u` unless
 * the `u` follows a vowel, `y`, or `q`) and Scandinavian folding (`aa`, `ae`,
 * `ao` → `a`; `oe`, `oo` → `o`), so `Müller`, `Mueller`, and `Muller` are one
 * name live, as are `Kjærgaard` and `Kjargard`, and `Gao` and `Ga`. It keeps a
 * hyphenated name one word (`au:jarillo` and `au:jarillo-herrero` share no
 * paper), while the FTS5 tokenizer splits at `-` in every column.
 *
 * One ordered list of steps feeds both sides: {@link foldAuthorsSql} folds the
 * `authors` column in the schema's content view and sync triggers, and
 * {@link foldAuthorText} folds an `au:` value, or the authors arm of an `all:`
 * or unprefixed term, in the query. arXiv's title and abstract search folds
 * nothing, so no other column is folded.
 * @module services/arxiv/mirror/author-fold
 */

/**
 * Each letter the fold spells in ASCII that the tokenizer (`unicode61
 * remove_diacritics 2`) leaves as written, lower and upper case: it folds only
 * a letter that decomposes into a base letter and a mark. Every one is a
 * single UTF-16 code unit. `ı` has no upper case of its own (it is `I`). Each
 * lower-case letter but `ħ`, `ŋ`, and `œ` was measured against arXiv's author
 * search; no author name holding one of those three was found, so they take
 * their ASCII-folding spelling. Runs first, so `æ` and `œ` reach the pair steps
 * as `ae` and `oe`.
 */
const LETTER_FOLDS: readonly (readonly [letter: string, ascii: string])[] = [
  ['ł', 'l'],
  ['Ł', 'L'],
  ['ı', 'i'],
  ['ø', 'o'],
  ['Ø', 'O'],
  ['đ', 'd'],
  ['Đ', 'D'],
  ['ð', 'd'],
  ['Ð', 'D'],
  ['þ', 'th'],
  ['Þ', 'Th'],
  ['ħ', 'h'],
  ['Ħ', 'H'],
  ['ŋ', 'n'],
  ['Ŋ', 'N'],
  ['ə', 'a'],
  ['Ə', 'A'],
  ['æ', 'ae'],
  ['Æ', 'Ae'],
  ['œ', 'oe'],
  ['Œ', 'Oe'],
  ['ß', 'ss'],
  ['ẞ', 'Ss'],
];

/**
 * Every precomposed letter of Latin-1 Supplement and Latin Extended-A
 * (U+00C0–U+017F) whose canonical decomposition is `a`, `e`, `o`, or `u` and a
 * mark, both cases, to that base letter: 72 letters. The tokenizer would strip
 * these accents itself, but only after the pair steps have run, so without
 * this step `Joël` would index as `joel` while `au:Joel` folds to `jol`, and
 * `Argüelles` would keep the `üe` arXiv folds. Canonical decompositions never
 * change, so the list is fixed.
 */
const ACCENTED_VOWEL_FOLDS: readonly (readonly [letter: string, base: string])[] = Array.from(
  { length: 0x17f - 0xc0 + 1 },
  (_, i) => String.fromCharCode(0xc0 + i),
).flatMap((letter) => {
  const [base = '', ...marks] = letter.normalize('NFD');
  return marks.length > 0 && 'aeouAEOU'.includes(base) ? [[letter, base] as const] : [];
});

/** The first stage: each single letter to its ASCII spelling. No spelling holds a letter of the stage. */
const SPELLING_STEPS = [...LETTER_FOLDS, ...ACCENTED_VOWEL_FOLDS];

/** Holds the place of a `ue` the German step keeps, while every other `ue` folds. */
const KEPT_UE = '\u0001';

/**
 * What `-` becomes in an author name: U+E000, a private-use character the
 * tokenizer keeps inside a token, so `Jarillo-Herrero` stays one word in the
 * index and in the query (issue #106).
 */
const HYPHEN_IN_WORD = String.fromCharCode(0xe000);

/**
 * The stage after ASCII is lowered (the pairs are matched in lower case), in
 * order: German normalization, its `ue` kept after `a e i o u y q` through
 * {@link KEPT_UE}, then Scandinavian folding, whose second `ae` and `oe` catch
 * the pair the first left behind (`aee` → `ae` → `a`), then the hyphen.
 */
const PAIR_STEPS: readonly (readonly [pair: string, spelling: string])[] = [
  ...[...'aeiouyq'].map((before) => [`${before}ue`, `${before}${KEPT_UE}`] as const),
  ['ue', 'u'],
  [KEPT_UE, 'ue'],
  ['ae', 'a'],
  ['oe', 'o'],
  ['aa', 'a'],
  ['ae', 'a'],
  ['ao', 'a'],
  ['oe', 'o'],
  ['oo', 'o'],
  ['-', HYPHEN_IN_WORD],
];

/** `text` as an SQL string expression, {@link KEPT_UE} and {@link HYPHEN_IN_WORD} spelled `char(n)`. */
function sqlText(text: string): string {
  const parts: string[] = [];
  let quoted = '';
  for (const ch of text) {
    if (ch !== KEPT_UE && ch !== HYPHEN_IN_WORD) {
      quoted += ch;
      continue;
    }
    if (quoted) parts.push(`'${quoted}'`);
    parts.push(`char(${ch.charCodeAt(0)})`);
    quoted = '';
  }
  if (quoted) parts.push(`'${quoted}'`);
  return parts.join(' || ');
}

const sqlReplace = (expr: string, [from, to]: readonly [string, string]) =>
  `replace(${expr}, ${sqlText(from)}, ${sqlText(to)})`;

/**
 * `expr` folded, as one SQL expression of nested `replace()` calls around one
 * `lower()`, so every writer and driver — the sqlite3 CLI and a writer built
 * before the fold included — computes it alike. SQLite's `replace()` matches
 * left to right without overlap and its built-in `lower()` folds ASCII only,
 * as {@link foldAuthorText} does. `expr` is trusted SQL (a column reference);
 * no step's text holds a quote.
 */
export function foldAuthorsSql(expr: string): string {
  return PAIR_STEPS.reduce(sqlReplace, `lower(${SPELLING_STEPS.reduce(sqlReplace, expr)})`);
}

/** Each first-stage letter and its spelling lowered, as `lower()` leaves it. */
const LOWERED_SPELLING: ReadonlyMap<string, string> = new Map(
  SPELLING_STEPS.map(([letter, ascii]) => [letter, ascii.toLowerCase()]),
);

/**
 * `value` folded as {@link foldAuthorsSql} folds a column. The first stage and
 * `lower()` run as one pass, which gives what running them in turn gives:
 * every first-stage letter is one code unit and no spelling holds one, so
 * their order cannot matter, and an ASCII capital is no such letter. The pair
 * steps then run in order through `replaceAll`, left to right without
 * overlap, as `replace()` runs them. Linear in `value`.
 */
export function foldAuthorText(value: string): string {
  let out = '';
  let from = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    const spelled =
      code >= 0x41 && code <= 0x5a
        ? String.fromCharCode(code + 0x20)
        : code >= 0xc0
          ? LOWERED_SPELLING.get(value.charAt(i))
          : undefined;
    if (spelled === undefined) continue;
    out += value.slice(from, i) + spelled;
    from = i + 1;
  }
  let folded = from === 0 ? value : out + value.slice(from);
  for (const [pair, spelling] of PAIR_STEPS) folded = folded.replaceAll(pair, spelling);
  return folded;
}
