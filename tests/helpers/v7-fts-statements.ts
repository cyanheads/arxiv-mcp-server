/**
 * @fileoverview The mirror's FTS5 index, its content view, and its three sync
 * triggers as schema v7 defines them (release 1.8.2), verbatim: `authors`
 * folded for the letters issue #100 spells in ASCII, and `-` kept inside a
 * token. v8 splits every column at `-` and folds more of `authors` (issues
 * #106, #107). A fixture for a file a v7 writer left runs these on the file it
 * builds.
 * @module tests/helpers/v7-fts-statements
 */

/** The letters v7 folds in `authors`, each to its ASCII spelling, in the order its SQL nests them. */
const V7_AUTHOR_FOLDS: readonly (readonly [letter: string, ascii: string])[] = [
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

/** `expr` folded as v7's view and triggers fold it: one nested `replace()` per letter. */
const foldV7 = (expr: string): string =>
  V7_AUTHOR_FOLDS.reduce(
    (acc, [letter, ascii]) => `replace(${acc}, '${letter}', '${ascii}')`,
    expr,
  );

/**
 * Replace whatever FTS index a file holds with the v7 index, view, and
 * triggers, filled from the rows `papers` holds, read through the view as
 * v7's rebuild read them. One statement per entry, each run on its own.
 */
export const V7_FTS_STATEMENTS: readonly string[] = [
  'DROP TRIGGER IF EXISTS papers_ai',
  'DROP TRIGGER IF EXISTS papers_ad',
  'DROP TRIGGER IF EXISTS papers_au',
  'DROP TABLE IF EXISTS papers_fts',
  'DROP VIEW IF EXISTS papers_fts_source',
  `CREATE VIEW papers_fts_source AS
  SELECT rowid AS rid, title, ${foldV7('authors')} AS authors, abstract, comment, journal_ref
  FROM papers`,
  `CREATE VIRTUAL TABLE papers_fts USING fts5(
  title,
  authors,
  abstract,
  comment,
  journal_ref,
  content='papers_fts_source',
  content_rowid='rid',
  tokenize="unicode61 remove_diacritics 2 tokenchars '-_'"
)`,
  `CREATE TRIGGER papers_ai AFTER INSERT ON papers BEGIN
  INSERT INTO papers_fts(rowid, title, authors, abstract, comment, journal_ref)
  VALUES (new.rowid, new.title, ${foldV7('new.authors')}, new.abstract, new.comment, new.journal_ref);
END`,
  `CREATE TRIGGER papers_ad AFTER DELETE ON papers BEGIN
  INSERT INTO papers_fts(papers_fts, rowid, title, authors, abstract, comment, journal_ref)
  VALUES ('delete', old.rowid, old.title, ${foldV7('old.authors')}, old.abstract, old.comment, old.journal_ref);
END`,
  `CREATE TRIGGER papers_au AFTER UPDATE ON papers BEGIN
  INSERT INTO papers_fts(papers_fts, rowid, title, authors, abstract, comment, journal_ref)
  VALUES ('delete', old.rowid, old.title, ${foldV7('old.authors')}, old.abstract, old.comment, old.journal_ref);
  INSERT INTO papers_fts(rowid, title, authors, abstract, comment, journal_ref)
  VALUES (new.rowid, new.title, ${foldV7('new.authors')}, new.abstract, new.comment, new.journal_ref);
END`,
  `INSERT INTO papers_fts(rowid, title, authors, abstract, comment, journal_ref)
  SELECT rid, title, authors, abstract, comment, journal_ref FROM papers_fts_source`,
];
