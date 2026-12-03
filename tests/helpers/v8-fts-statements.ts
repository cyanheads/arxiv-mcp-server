/**
 * @fileoverview The mirror's FTS5 index, its content view, and its three sync
 * triggers as schema v8 defines them (release 1.8.3), verbatim: no stemmer
 * (`unicode61 remove_diacritics 2 tokenchars '_'`), and `authors` folded as
 * arXiv's author search reads it — issue #100's letters to ASCII, the 72
 * accented `a`, `e`, `o`, and `u` of U+00C0–U+017F to their base letter,
 * `lower()`, the 17 German and Scandinavian pair steps, and `-` → U+E000.
 * v9 stems with `porter` and shields author tokens from it (issue #112). A
 * fixture for a file a v8 writer left runs these on the file it builds.
 * @module tests/helpers/v8-fts-statements
 */

/** #100's letters, each to its ASCII spelling, in the order v8's SQL nests them. */
const V8_LETTER_FOLDS: readonly (readonly [letter: string, ascii: string])[] = [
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

/** The 72 letters of U+00C0–U+017F whose decomposition is `a`, `e`, `o`, or `u` and a mark, in code point order. */
const V8_ACCENTED_VOWELS: readonly (readonly [letter: string, base: string])[] = Array.from(
  { length: 0x17f - 0xc0 + 1 },
  (_, i) => String.fromCharCode(0xc0 + i),
).flatMap((letter) => {
  const [base = '', ...marks] = letter.normalize('NFD');
  return marks.length > 0 && 'aeouAEOU'.includes(base) ? [[letter, base] as const] : [];
});

/**
 * v8's pair steps as SQL operands, in order: the kept `ue` after `a e i o u y
 * q` held as `char(1)`, every other `ue` folded, the kept ones restored,
 * German and Scandinavian folding, then `-` → `char(57344)` (U+E000).
 */
const V8_PAIR_STEPS: readonly (readonly [from: string, to: string])[] = [
  ...[...'aeiouyq'].map((before) => [`'${before}ue'`, `'${before}' || char(1)`] as const),
  ["'ue'", "'u'"],
  ['char(1)', "'ue'"],
  ["'ae'", "'a'"],
  ["'oe'", "'o'"],
  ["'aa'", "'a'"],
  ["'ae'", "'a'"],
  ["'ao'", "'a'"],
  ["'oe'", "'o'"],
  ["'oo'", "'o'"],
  ["'-'", 'char(57344)'],
];

/** `expr` folded as v8's view and triggers fold it: nested `replace()` calls around one `lower()`. */
const foldV8 = (expr: string): string =>
  V8_PAIR_STEPS.reduce(
    (acc, [from, to]) => `replace(${acc}, ${from}, ${to})`,
    `lower(${[...V8_LETTER_FOLDS, ...V8_ACCENTED_VOWELS].reduce(
      (acc, [letter, ascii]) => `replace(${acc}, '${letter}', '${ascii}')`,
      expr,
    )})`,
  );

/**
 * Replace whatever FTS index a file holds with the v8 index, view, and
 * triggers, filled from the rows `papers` holds, read through the view as
 * v8's rebuild read them. One statement per entry, each run on its own.
 */
export const V8_FTS_STATEMENTS: readonly string[] = [
  'DROP TRIGGER IF EXISTS papers_ai',
  'DROP TRIGGER IF EXISTS papers_ad',
  'DROP TRIGGER IF EXISTS papers_au',
  'DROP TABLE IF EXISTS papers_fts',
  'DROP VIEW IF EXISTS papers_fts_source',
  `CREATE VIEW papers_fts_source AS
  SELECT rowid AS rid, title, ${foldV8('authors')} AS authors, abstract, comment, journal_ref
  FROM papers`,
  `CREATE VIRTUAL TABLE papers_fts USING fts5(
  title,
  authors,
  abstract,
  comment,
  journal_ref,
  content='papers_fts_source',
  content_rowid='rid',
  tokenize="unicode61 remove_diacritics 2 tokenchars '_'"
)`,
  `CREATE TRIGGER papers_ai AFTER INSERT ON papers BEGIN
  INSERT INTO papers_fts(rowid, title, authors, abstract, comment, journal_ref)
  VALUES (new.rowid, new.title, ${foldV8('new.authors')}, new.abstract, new.comment, new.journal_ref);
END`,
  `CREATE TRIGGER papers_ad AFTER DELETE ON papers BEGIN
  INSERT INTO papers_fts(papers_fts, rowid, title, authors, abstract, comment, journal_ref)
  VALUES ('delete', old.rowid, old.title, ${foldV8('old.authors')}, old.abstract, old.comment, old.journal_ref);
END`,
  `CREATE TRIGGER papers_au AFTER UPDATE ON papers BEGIN
  INSERT INTO papers_fts(papers_fts, rowid, title, authors, abstract, comment, journal_ref)
  VALUES ('delete', old.rowid, old.title, ${foldV8('old.authors')}, old.abstract, old.comment, old.journal_ref);
  INSERT INTO papers_fts(rowid, title, authors, abstract, comment, journal_ref)
  VALUES (new.rowid, new.title, ${foldV8('new.authors')}, new.abstract, new.comment, new.journal_ref);
END`,
  `INSERT INTO papers_fts(rowid, title, authors, abstract, comment, journal_ref)
  SELECT rid, title, authors, abstract, comment, journal_ref FROM papers_fts_source`,
];
