/**
 * @fileoverview The spelling the mirror gives author names, as arXiv's author
 * search reads them (issues #100, #106, #107, #112). arXiv folds an author name
 * to ASCII — `ł`, `ø`, `ß`, and the other letters below, and every accent —,
 * then applies German normalization (`ae` → `a`, `oe` → `o`, and `ue` → `u`
 * unless the `u` follows a vowel, `y`, or `q`) and Scandinavian folding (`aa`,
 * `ae`, `ao` → `a`; `oe`, `oo` → `o`), so `Müller`, `Mueller`, and `Muller` are
 * one name live, as are `Kjærgaard` and `Kjargard`, and `Gao` and `Ga`. It
 * keeps a hyphenated name one word (`au:jarillo` and `au:jarillo-herrero` share
 * no paper), while the FTS5 tokenizer splits at `-` in every column. It does
 * not stem, while the tokenizer stems every column (`porter`), so the fold
 * ends by shielding each author word from the stemmer: `au:Williams` never
 * matches `William`.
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
 * (U+00C0–U+017F) whose canonical decomposition is an ASCII letter and a mark,
 * both cases, to that base letter: 161 letters. The tokenizer would strip these
 * accents itself, but only after the fold has run, so without this step `Joël`
 * would index as `joel` while `au:Joel` folds to `jol`, `Argüelles` would keep
 * the `üe` arXiv folds, and `Novotný` would end in a `y` the shield never saw,
 * which the stemmer then rewrites (`novotni`) while `au:Novotny` keeps it.
 * Canonical decompositions never change, so the list is fixed.
 */
const ACCENTED_LETTER_FOLDS: readonly (readonly [letter: string, base: string])[] = Array.from(
  { length: 0x17f - 0xc0 + 1 },
  (_, i) => String.fromCharCode(0xc0 + i),
).flatMap((letter) => {
  const [base = '', ...marks] = letter.normalize('NFD');
  return marks.length > 0 && /^[A-Za-z]$/.test(base) ? [[letter, base] as const] : [];
});

/**
 * Every other letter of the Basic Multilingual Plane that the tokenizer itself
 * folds to a letter a later step of the fold reads — `a`, `o`, or one of
 * {@link SHIELDED_LETTERS} (the pairs read only these and `q`, which no letter
 * folds to) — keyed by that letter: 269 letters of Latin Extended-B and Latin
 * Extended Additional (Romanian `ș` and `ț`, Vietnamese `ả`, `ễ`, and `ỳ`,
 * Pinyin `ǔ`), plus `ſ`, which folds by case, and the Ångström sign. Measured
 * by tokenizing each code point with the index's tokenizer, which folds no
 * letter outside the BMP to ASCII; NFD is not the test, since it gives `ſ` and
 * `ẛ` no ASCII base while the tokenizer folds both to `s`. The tokenizer folds
 * only after the fold has run, so without this step the shield would follow
 * such a letter's ASCII spelling but not the letter (`Nguyễn` would index as
 * `nguyen` with no shield after its `e` while `au:Nguyen` shields it, and
 * `Pătraș` would end in an `s` the stemmer strips), and the pairs would miss it
 * (`Thảo` would index as `thao` while `au:Thao` folds to `tha`, as arXiv
 * does). Each letter is one UTF-16 code unit, spelled in lower case as the
 * tokenizer spells it.
 */
const TOKENIZER_FOLDS: readonly (readonly [letter: string, base: string])[] = Object.entries({
  a: 'ǍǎǞǟǺǻȀȁȂȃȦȧḀḁẠạẢảẤấẦầẨẩẪẫẬậẮắẰằẲẳẴẵẶặÅ',
  o: 'ƠơǑǒǪǫǬǭȌȍȎȏȪȫȬȭȮȯȰȱṌṍṎṏṐṑṒṓỌọỎỏỐốỒồỔổỖỗỘộỚớỜờỞởỠỡỢợ',
  s: 'ſȘșṠṡṢṣṤṥṦṧṨṩẛ',
  d: 'ḊḋḌḍḎḏḐḑḒḓ',
  g: 'ǦǧǴǵḠḡ',
  y: 'ȲȳẎẏẙỲỳỴỵỶỷỸỹ',
  l: 'ḶḷḸḹḺḻḼḽ',
  i: 'ǏǐȈȉȊȋḬḭḮḯỈỉỊị',
  r: 'ȐȑȒȓṘṙṚṛṜṝṞṟ',
  n: 'ǸǹṄṅṆṇṈṉṊṋ',
  m: 'ḾḿṀṁṂṃ',
  e: 'ȄȅȆȇȨȩḔḕḖḗḘḙḚḛḜḝẸẹẺẻẼẽẾếỀềỂểỄễỆệ',
  c: 'Ḉḉ',
  t: 'ȚțṪṫṬṭṮṯṰṱẗ',
  u: 'ƯưǓǔǕǖǗǘǙǚǛǜȔȕȖȗṲṳṴṵṶṷṸṹṺṻỤụỦủỨứỪừỬửỮữỰự',
}).flatMap(([base, letters]) => [...letters].map((letter) => [letter, base] as const));

/**
 * The first stage: each single letter to its ASCII spelling, so the pair steps
 * and the shield see every letter as arXiv's author search spells it. No
 * spelling holds a letter of the stage, and every letter of it is U+00C0 or
 * above, which both folds rely on to pass ASCII by.
 */
const SPELLING_STEPS = [...LETTER_FOLDS, ...ACCENTED_LETTER_FOLDS, ...TOKENIZER_FOLDS];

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

/**
 * What the fold writes after each letter of {@link SHIELDED_LETTERS}: U+E001, a
 * private-use character the tokenizer keeps inside a token, as it keeps
 * {@link HYPHEN_IN_WORD}.
 */
const STEM_SHIELD = String.fromCharCode(0xe001);

/**
 * The last letter of every suffix a step of Porter's (1980) stemmer removes or
 * rewrites, which FTS5's `porter` implements (issue #112). With
 * {@link STEM_SHIELD} after each, no author word ends in one, so the stemmer
 * leaves every author word as written, as arXiv's author search reads it:
 * `au:Williams` keeps `William` out, and `Lopez-Ramos` keeps its `s`. Every
 * letter the tokenizer folds to one of these is spelled as it first
 * ({@link TOKENIZER_FOLDS}), so the shield follows it too (`au:Patras` matches
 * `Pătraș`).
 */
const SHIELDED_LETTERS = 'sdgylirnmectu';

/** The last stage, after the pairs: each letter of {@link SHIELDED_LETTERS} gains {@link STEM_SHIELD}. */
const SHIELD_STEPS: readonly (readonly [letter: string, shielded: string])[] = [
  ...SHIELDED_LETTERS,
].map((letter) => [letter, `${letter}${STEM_SHIELD}`] as const);

/** The placeholders an SQL string spells as `char(n)`, since none is printable. */
const SPELLED_BY_CODE: ReadonlySet<string> = new Set([KEPT_UE, HYPHEN_IN_WORD, STEM_SHIELD]);

/**
 * `text` as an SQL string expression, each of {@link SPELLED_BY_CODE} spelled
 * `char(n)`, as is each character NFC rewrites (the Ångström sign U+212B), so
 * a copy of the SQL that passes through an editor or tool that normalizes text
 * (`schema.sql`) keeps every character the fold matches.
 */
function sqlText(text: string): string {
  const parts: string[] = [];
  let quoted = '';
  for (const ch of text) {
    if (!SPELLED_BY_CODE.has(ch) && ch.normalize('NFC') === ch) {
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
 * `expr` through the first stage, whose `replace()` calls, one per letter, cost
 * a row about nine tenths of the whole fold, run only on a value that can hold
 * one of its letters. Every letter of the stage is outside ASCII, and in a
 * UTF-8 file a value's bytes outnumber its characters exactly when it holds a
 * character outside ASCII or a NUL (`length()` counts characters up to the
 * first NUL), so a value whose two counts agree passes through unchanged, as
 * the stage would leave it. `CAST(… AS TEXT)` reads a blob as its text, as
 * `replace()` does; NULL takes the stage and stays NULL. In a UTF-16 file every
 * non-empty value has more bytes than characters and takes the stage. Either
 * branch gives `lower()` the same text, so the fold is byte-identical to the
 * stage run on every value.
 */
const spellingSql = (expr: string) =>
  `CASE WHEN length(CAST(${expr} AS BLOB)) = length(CAST(${expr} AS TEXT)) THEN ${expr} ELSE ${SPELLING_STEPS.reduce(sqlReplace, expr)} END`;

/**
 * `expr` folded, as one SQL expression of nested `replace()` calls around one
 * `lower()`, the first stage's behind a `CASE`, so every writer and driver —
 * the sqlite3 CLI and a writer built before the fold included — computes it
 * alike. SQLite's `replace()` matches left to right without overlap and its
 * built-in `lower()` folds ASCII only, as {@link foldAuthorText} does. `expr`
 * is trusted SQL naming a column, read four times (a `?` would be four
 * parameters); no step's text holds a quote.
 */
export function foldAuthorsSql(expr: string): string {
  const paired = PAIR_STEPS.reduce(sqlReplace, `lower(${spellingSql(expr)})`);
  return SHIELD_STEPS.reduce(sqlReplace, paired);
}

/** Each first-stage letter and its spelling lowered, as `lower()` leaves it. */
const LOWERED_SPELLING: ReadonlyMap<string, string> = new Map(
  SPELLING_STEPS.map(([letter, ascii]) => [letter, ascii.toLowerCase()]),
);

/** Each letter of {@link SHIELDED_LETTERS}, wherever it stands. */
const SHIELDED_LETTER = new RegExp(`[${SHIELDED_LETTERS}]`, 'g');

/**
 * `value` folded as {@link foldAuthorsSql} folds a column. The first stage and
 * `lower()` run as one pass, which gives what running them in turn gives:
 * every first-stage letter is one code unit and no spelling holds one, so
 * their order cannot matter, and an ASCII capital is no such letter. The pair
 * steps then run in order through `replaceAll`, left to right without
 * overlap, as `replace()` runs them. The shield runs as one pass too: each of
 * its steps writes after its own letter a character no step matches, so their
 * order cannot matter either. Linear in `value`.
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
  return folded.replace(SHIELDED_LETTER, `$&${STEM_SHIELD}`);
}

/**
 * Text {@link foldAuthorText} folded, without its {@link STEM_SHIELD}, so a
 * folded word compares with plain text: `the` folds to `t`, U+E001, `he`,
 * U+E001, which no plain word list holds. Linear in `folded`.
 */
export function withoutStemShield(folded: string): string {
  return folded.replaceAll(STEM_SHIELD, '');
}
