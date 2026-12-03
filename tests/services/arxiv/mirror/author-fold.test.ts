/**
 * @fileoverview Tests for the author-name fold (issues #100, #106, #107, #112):
 * every letter of #100's table, every accented letter of U+00C0–U+017F and
 * every other letter the index's tokenizer folds to one the fold's steps read,
 * the spellings arXiv's author search reads as one name, the order of the pair
 * steps, the hyphen, and the stem shield and its removal, each written out here independently
 * of the module, against `foldAuthorText` and against the SQL `foldAuthorsSql`
 * builds, evaluated by the SQLite driver the runtime uses (`bun:sqlite` on Bun,
 * `better-sqlite3` on Node); the fold against the tokenizer itself, code point
 * by code point; the two folds against each other on random text; the SQL
 * fold's guard on its first stage, on NULL, a NUL, a blob, and a UTF-16 file,
 * and by its cost per row; each table letter, each spelled letter, and the
 * names arXiv reads as one or apart end to end through `translateQuery` and a
 * mirror store; and the fold's cost on caller-sized text. Runs on both test
 * lanes.
 * @module services/arxiv/mirror/author-fold.test
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  foldAuthorsSql,
  foldAuthorText,
  withoutStemShield,
} from '@/services/arxiv/mirror/author-fold.js';
import { translateQuery } from '@/services/arxiv/mirror/query.js';
import { MirrorStore } from '@/services/arxiv/mirror/store.js';
import { SHIELD, shielded } from '../../../helpers/author-shield.js';

/**
 * Each letter of #100's table, the ASCII spelling arXiv's author search gives
 * it, and what the fold makes of the letter alone: that spelling in lower
 * case, with `ae` and `oe` folded to `a` and `o` as arXiv's German
 * normalization folds them (#107).
 */
const FOLDS: readonly (readonly [letter: string, ascii: string, folded: string])[] = [
  ['ł', 'l', 'l'],
  ['Ł', 'L', 'l'],
  ['ı', 'i', 'i'],
  ['ø', 'o', 'o'],
  ['Ø', 'O', 'o'],
  ['đ', 'd', 'd'],
  ['Đ', 'D', 'd'],
  ['ð', 'd', 'd'],
  ['Ð', 'D', 'd'],
  ['þ', 'th', 'th'],
  ['Þ', 'Th', 'th'],
  ['ħ', 'h', 'h'],
  ['Ħ', 'H', 'h'],
  ['ŋ', 'n', 'n'],
  ['Ŋ', 'N', 'n'],
  ['ə', 'a', 'a'],
  ['Ə', 'A', 'a'],
  ['æ', 'ae', 'a'],
  ['Æ', 'Ae', 'a'],
  ['œ', 'oe', 'o'],
  ['Œ', 'Oe', 'o'],
  ['ß', 'ss', 'ss'],
  ['ẞ', 'Ss', 'ss'],
];

/**
 * Every precomposed letter of U+00C0–U+017F whose canonical decomposition is an
 * ASCII letter and a mark, keyed by that base letter in lower case: the fold
 * spells each one as its base before the digraph steps and the shield see it
 * (#107, #112).
 */
const ACCENTED: Readonly<Record<string, string>> = {
  a: 'ÀÁÂÃÄÅàáâãäåĀāĂăĄą',
  c: 'ÇçĆćĈĉĊċČč',
  d: 'Ďď',
  e: 'ÈÉÊËèéêëĒēĔĕĖėĘęĚě',
  g: 'ĜĝĞğĠġĢģ',
  h: 'Ĥĥ',
  i: 'ÌÍÎÏìíîïĨĩĪīĬĭĮįİ',
  j: 'Ĵĵ',
  k: 'Ķķ',
  l: 'ĹĺĻļĽľ',
  n: 'ÑñŃńŅņŇň',
  o: 'ÒÓÔÕÖòóôõöŌōŎŏŐő',
  r: 'ŔŕŖŗŘř',
  s: 'ŚśŜŝŞşŠš',
  t: 'ŢţŤť',
  u: 'ÙÚÛÜùúûüŨũŪūŬŭŮůŰűŲų',
  w: 'Ŵŵ',
  y: 'ÝýÿŶŷŸ',
  z: 'ŹźŻżŽž',
};

/**
 * Every other letter the index's tokenizer folds to `a`, `o`, or a letter the
 * shield follows, keyed by that letter, as measured by tokenizing each code
 * point of the BMP (#112): the fold spells each one too, or the pairs and the
 * shield would miss it, since the tokenizer folds only after the fold runs.
 * `Å` is the Ångström sign, which NFC would rewrite as `Å`.
 */
const TOKENIZER_FOLDED: Readonly<Record<string, string>> = {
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
};

const lettersOf = (table: Readonly<Record<string, string>>) =>
  Object.entries(table).flatMap(([base, letters]) =>
    [...letters].map((letter) => [letter, base] as const),
  );
const ACCENTED_LETTERS = lettersOf(ACCENTED);
const TOKENIZER_FOLDED_LETTERS = lettersOf(TOKENIZER_FOLDED);
/** Every letter the fold spells as one ASCII letter, beyond #100's table. */
const SPELLED_LETTERS = [...ACCENTED_LETTERS, ...TOKENIZER_FOLDED_LETTERS];

/**
 * Spellings arXiv's author search reads as one name, each group measured live
 * (#107), and the one string the fold gives them all: ASCII folding, then
 * German normalization (`ue` → `u` unless after a vowel, `y`, or `q`; `ae` →
 * `a`; `oe` → `o`), then Scandinavian folding (`aa`, `ae`, `ao` → `a`; `oe`,
 * `oo` → `o`).
 */
const SAME_NAME: readonly (readonly [folded: string, spellings: readonly string[]])[] = [
  ['muller', ['Müller', 'Mueller', 'Muller', 'MUELLER', 'MÜLLER']],
  ['norskov', ['Nørskov', 'Noerskov', 'Norskov']],
  ['kjargard', ['Kjærgaard', 'Kjaergaard', 'Kjargaard', 'Kjargard']],
  ['michal', ['Michaël', 'Michael', 'Michal']],
  ['joa', ['João', 'Joao', 'Joa']],
  ['ga', ['Gao', 'Ga']],
  ['xu', ['Xue', 'Xu']],
  ['more', ['Moore', 'More']],
  ['hansch', ['Hänsch', 'Haensch', 'Hansch']],
  ['argulles', ['Argüelles', 'Arguelles']],
  ['samul', ['Samuel', 'Samul']],
  ['rafal', ['Rafael', 'Rafal']],
  ['jol', ['Joël', 'Joel', 'Jol']],
  ['konig', ['König', 'Koenig', 'Konig']],
  ['aberg', ['Åberg', 'Aaberg', 'Aberg']],
  ['aguro', ['Agüero', 'Aguero']],
];

/** Names arXiv's author search keeps apart, each pair measured live (#107), and their two folds. */
const APART: readonly (readonly [string, string, string, string])[] = [
  ['Yue', 'Yu', 'yue', 'yu'],
  ['Bauer', 'Baur', 'bauer', 'baur'],
  ['Brauer', 'Braur', 'brauer', 'braur'],
  ['Jacques', 'Jacqus', 'jacques', 'jacqus'],
  ['Vasquez', 'Vasquz', 'vasquez', 'vasquz'],
  ['Lee', 'Le', 'lee', 'le'],
];

/**
 * Strings whose fold depends on the order of the pair steps, each worked
 * through that order by hand: German `ae` and `oe` run before the Scandinavian
 * `aa`, `ae`, `ao`, `oe`, and `oo`, which repeat `ae` and `oe` to fold the pair
 * the German pass leaves behind (#107).
 */
const PAIR_ORDER: readonly (readonly [value: string, folded: string])[] = [
  // German `oe` leaves `gao`, then Scandinavian `ao` folds it; `ao` first would leave `gae`.
  ['Gaoe', 'ga'],
  ['aoe', 'a'],
  // German `ae` leaves `kae`, and the Scandinavian `ae` folds that.
  ['Kaee', 'ka'],
  // German `oe` leaves `koe`, and the Scandinavian `oe` folds that.
  ['Koee', 'ko'],
];

/** The private-use character the fold writes for `-`, so a hyphenated name stays one FTS token (#106). */
const PUA_HYPHEN = String.fromCharCode(0xe000);

/**
 * Characters the fold leaves as written: lower-case ASCII holding no folded
 * pair and no letter the shield follows, letters the tokenizer folds to a
 * letter no step reads (`ḥ`, `ḳ`, `ẉ`: it strips those marks itself), upper-case
 * letters outside ASCII it does not spell (SQLite's `lower()` is ASCII-only),
 * letters near the table that are not in it (ligatures, `ŀ`, `ĸ`, `ŧ`), a lone
 * combining mark, digits, punctuation other than `-`, the en dash, CJK, and
 * characters outside the BMP.
 */
const UNTOUCHED = 'bob ḥ ḳ ẉ Ḥ Ŧ ĳ Ĳ ĸ ŀ Ŀ ŧ ǆ ﬁ ́ 0 9 “x” – 日本語 😀 𝔄 kwak hpa';

/** The ids `query` returns from `store` through the translator, sorted; fails the test when it goes live. */
function matchedIds(store: MirrorStore, query: string): string[] {
  const translated = translateQuery(query);
  if (translated.route === 'live') throw new Error(`${query} routes live (${translated.reason})`);
  return store
    .search({
      ...(translated.matchExpr !== undefined && { matchExpr: translated.matchExpr }),
      categoryGroups: translated.categoryGroups,
      limit: 50,
      offset: 0,
      sortBy: 'relevance',
      sortOrder: 'descending',
    })
    .papers.map((p) => p.id)
    .sort();
}

/**
 * Each BMP code point the mirror index's tokenizer folds to one of `letters`,
 * and the letter it folds to: one row per code point, through the driver the
 * runtime uses, read back from `fts5vocab`. The tokenizer, not NFD, decides
 * what the fold must spell (#112).
 */
async function tokenizerFolds(letters: string): Promise<(readonly [string, string])[]> {
  const ddl = [
    `CREATE VIRTUAL TABLE t USING fts5(x, tokenize="porter unicode61 remove_diacritics 2 tokenchars '_'")`,
    'CREATE VIRTUAL TABLE v USING fts5vocab(t, instance)',
  ];
  const select = `SELECT doc, term FROM v WHERE term IN (${[...letters].map((c) => `'${c}'`).join(', ')}) ORDER BY doc`;
  const codePoints = Array.from({ length: 0xffff - 0x7f }, (_, i) => 0x80 + i).filter(
    (cp) => cp < 0xd800 || cp > 0xdfff,
  );
  let rows: { doc: number; term: string }[];
  if (process.versions.bun) {
    const { Database } = await import('bun:sqlite');
    const db = new Database(':memory:');
    for (const statement of ddl) db.run(statement);
    const insert = db.prepare('INSERT INTO t(rowid, x) VALUES (?, ?)');
    db.transaction(() => {
      for (const cp of codePoints) insert.run(cp, String.fromCharCode(cp));
    })();
    rows = db.query(select).all() as typeof rows;
    db.close();
  } else {
    const { default: Database } = await import('better-sqlite3');
    const db = new Database(':memory:');
    for (const statement of ddl) db.exec(statement);
    const insert = db.prepare('INSERT INTO t(rowid, x) VALUES (?, ?)');
    db.transaction(() => {
      for (const cp of codePoints) insert.run(cp, String.fromCharCode(cp));
    })();
    rows = db.prepare(select).all() as typeof rows;
    db.close();
  }
  return rows.map(({ doc, term }) => [String.fromCharCode(Number(doc)), term] as const);
}

/**
 * An in-memory database of the driver the runtime uses, answering one `SELECT …
 * AS v`, in `encoding` (SQLite's default, UTF-8, when omitted).
 */
async function openScalar(encoding?: 'UTF-16le'): Promise<{
  close(): void;
  run(sql: string): void;
  value<T = string>(sql: string, ...params: unknown[]): T;
}> {
  const pragma = encoding && `PRAGMA encoding = '${encoding}'`;
  if (process.versions.bun) {
    const { Database } = await import('bun:sqlite');
    const db = new Database(':memory:');
    if (pragma) db.run(pragma);
    return {
      run: (sql) => db.run(sql),
      value: <T>(sql: string, ...params: unknown[]) =>
        (db.query(sql).get(...(params as never[])) as { v: T }).v,
      close: () => db.close(),
    };
  }
  const { default: Database } = await import('better-sqlite3');
  const db = new Database(':memory:');
  if (pragma) db.exec(pragma);
  // Prepared once per SQL text, as bun:sqlite's `query()` caches: the fold is ~480 nested calls to parse.
  const prepared = new Map<string, ReturnType<typeof db.prepare>>();
  return {
    run: (sql) => db.exec(sql),
    value: <T>(sql: string, ...params: unknown[]) => {
      const statement = prepared.get(sql) ?? db.prepare(sql);
      prepared.set(sql, statement);
      return (statement.get(...params) as { v: T }).v;
    },
    close: () => db.close(),
  };
}

/**
 * The SQL fold of the one value a statement binds: `foldAuthorsSql` reads its
 * column four times, so it folds a column, here the bound value's.
 */
const FOLD_BOUND = `SELECT ${foldAuthorsSql('a')} AS v FROM (SELECT ? AS a)`;

describe('the author fold, letter by letter (#100, #107)', () => {
  let sql: Awaited<ReturnType<typeof openScalar>>;

  beforeAll(async () => {
    sql = await openScalar();
  });

  afterAll(() => {
    sql.close();
  });

  const sqlFold = (value: string) => sql.value(FOLD_BOUND, value);
  /** Both folds of `value`: the string fold, then the SQL fold. */
  const folds = (value: string) => [foldAuthorText(value), sqlFold(value)];

  /** `expected` twice: what the string fold and the SQL fold must each give. */
  const both = (expected: string) => [expected, expected];

  it.each(FOLDS)(
    'spells %s as %s, folded to %s, in the string fold and the SQL fold',
    (letter, _ascii, folded) => {
      expect(folds(letter)).toEqual(both(shielded(folded)));
      // Between `bi` and `x` no folded pair forms, so the letter's spelling shows through.
      expect(folds(`Bi${letter}x ${letter}`)).toEqual(both(shielded(`bi${folded}x ${folded}`)));
    },
  );

  it('folds every letter of a name that holds them all, the two folds alike', () => {
    const name = FOLDS.map(([letter], i) => `${letter}${i}`).join('');
    const expected = FOLDS.map(([, , folded], i) => `${folded}${i}`).join('');
    expect(folds(name)).toEqual(both(shielded(expected)));
  });

  it.each(SPELLED_LETTERS)('spells the accented %s as %s in both folds', (letter, base) => {
    expect(folds(letter)).toEqual(both(shielded(base)));
    expect(folds(`B${letter}x`)).toEqual(both(shielded(`b${base}x`)));
  });

  it('folds all 161 accented letters of U+00C0–U+017F and no other letter of the range but `ſ`', () => {
    expect(ACCENTED_LETTERS).toHaveLength(161);
    expect(TOKENIZER_FOLDED_LETTERS).toHaveLength(269);
    const range = Array.from({ length: 0x17f - 0xc0 + 1 }, (_, i) =>
      String.fromCodePoint(0xc0 + i),
    );
    const spelled = new Set([...FOLDS, ...SPELLED_LETTERS].map(([letter]) => letter));
    // Every other letter of the range the fold leaves as written, upper case included.
    const others = range.filter((ch) => !spelled.has(ch) && ch !== '×' && ch !== '÷');
    expect(others).toEqual([...'ĲĳĸĿŀŉŦŧ']);
    for (const ch of others)
      expect(folds(ch), `U+${ch.codePointAt(0)?.toString(16)}`).toEqual([ch, ch]);
  });

  it('spells every letter the index tokenizer folds to a letter the pairs or the shield read (#112)', async () => {
    const folded = await tokenizerFolds('aoqsdgylirnmectu');
    // Pinned whole, so a SQLite whose Unicode tables fold another letter fails here first.
    expect(folded).toHaveLength(416);
    const missed = folded.filter(([letter, base]) =>
      folds(letter).some((fold) => fold !== shielded(base)),
    );
    expect(missed).toEqual([]);
  });

  it('leaves every other character as written', () => {
    expect(folds(UNTOUCHED)).toEqual([UNTOUCHED, UNTOUCHED]);
    expect(folds(`${UNTOUCHED} Tworzydło`)).toEqual(both(`${UNTOUCHED} ${shielded('tworzydlo')}`));
    expect(folds('')).toEqual(['', '']);
  });

  it('lowers ASCII letters only', () => {
    expect(folds('ABCDEFGHIJKLMNPRSTVWXZ')).toEqual(both(shielded('abcdefghijklmnprstvwxz')));
  });

  it('writes U+E001 after every letter a Porter rule can strip, and only there (#112)', () => {
    // Written out by hand: s d g y l i r n m e c t u each gain the shield.
    expect(folds('Williams')).toEqual(
      both(`wi${SHIELD}l${SHIELD}l${SHIELD}i${SHIELD}am${SHIELD}s${SHIELD}`),
    );
    expect(folds('sdgylirnmectu')).toEqual(both([...'sdgylirnmectu'].join(SHIELD) + SHIELD));
    expect(folds('abfhjkopqvwxz')).toEqual(both('abfhjkopqvwxz'));
    // The shield is a character the fold writes, not one it reads: a written U+E001 stays one.
    expect(folds(`a${SHIELD}b`)).toEqual(both(`a${SHIELD}b`));
  });

  it('reads a folded value back as plain text without its shield (#112)', () => {
    expect(withoutStemShield(foldAuthorText('The Mueller'))).toBe('the muller');
    expect(withoutStemShield(foldAuthorText('of'))).toBe('of');
    expect(withoutStemShield(`a${SHIELD}b${SHIELD}`)).toBe('ab');
  });

  it.each(SAME_NAME)('folds every spelling of %s to it, in both folds', (folded, spellings) => {
    for (const spelling of spellings)
      expect(folds(spelling), spelling).toEqual(both(shielded(folded)));
  });

  it.each(APART)('keeps %s and %s apart', (a, b, foldedA, foldedB) => {
    expect(folds(a)).toEqual(both(shielded(foldedA)));
    expect(folds(b)).toEqual(both(shielded(foldedB)));
  });

  it.each(PAIR_ORDER)(
    'folds %s to %s, each pair step in its turn, in both folds',
    (value, folded) => {
      expect(folds(value)).toEqual(both(shielded(folded)));
    },
  );

  it('keeps `ue` after a vowel, `y`, or `q`, and folds it after anything else', () => {
    expect(folds('aue eue iue oue uue yue que')).toEqual(
      both(shielded('aue eue iue oue uue yue que')),
    );
    expect(folds('bue mue zue 1ue -ue')).toEqual(both(shielded(`bu mu zu 1u ${PUA_HYPHEN}u`)));
  });

  it('writes every hyphen as one private-use character, so a hyphenated name stays one word (#106)', () => {
    expect(folds('Jarillo-Herrero')).toEqual(both(shielded(`jarillo${PUA_HYPHEN}herrero`)));
    expect(folds('Garcia--Viltres -')).toEqual(
      both(shielded(`garcia${PUA_HYPHEN}${PUA_HYPHEN}viltres ${PUA_HYPHEN}`)),
    );
    // An en dash and a minus sign are separators to the tokenizer already.
    expect(folds('Jarillo–Herrero −')).toEqual(both(shielded('jarillo–herrero −')));
  });

  it('agrees with the SQL fold on random text over every folded letter and pair', () => {
    // A seeded generator, so every run draws the same strings.
    let state = 107;
    const rand = () => {
      state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
      return state / 4_294_967_296;
    };
    const alphabet = [
      ...`aeiouyqAEIOUYQbmx -\u0001${PUA_HYPHEN}`,
      // Issue #112 — the shielded letters, the shield itself, and letters only the tokenizer folds.
      ...`sdgylrnctSDT${SHIELD}`,
      'ș',
      'Ș',
      'ſ',
      'ễ',
      'ả',
      'Ả',
      'ọ',
      'ǔ',
      'ỳ',
      'Å',
      'æ',
      'Æ',
      'œ',
      'ø',
      'ß',
      'ẞ',
      'þ',
      'ü',
      'Ü',
      'ä',
      'ö',
      'é',
      'ë',
      'ã',
      'å',
      'Å',
      'ï',
      'ÿ',
      'İ',
      'ı',
      '😀',
    ];
    for (let trial = 0; trial < 3_000; trial++) {
      const value = Array.from(
        { length: Math.floor(rand() * 14) },
        () => alphabet[Math.floor(rand() * alphabet.length)],
      ).join('');
      expect(foldAuthorText(value), JSON.stringify(value)).toBe(sqlFold(value));
    }
  });
});

/**
 * Values for the SQL fold's guard on its first stage (#112), each with its fold
 * written out by hand: the guard passes a value by only when its bytes number
 * its characters, so a NUL ahead of a folded letter (`length()` stops at the
 * NUL) and a blob (`replace()` reads it as its text) both take the stage, and
 * NULL stays NULL.
 */
const GUARDED_VALUES: readonly (readonly [label: string, value: unknown, folded: string | null])[] =
  [
    [
      'an ASCII list',
      'Smith, Jarillo-Herrero, Mueller',
      shielded(`smith, jarillo${PUA_HYPHEN}herrero, muller`),
    ],
    [
      'a list of letters outside ASCII',
      'Müller, Łukasz, Nguyễn',
      shielded('muller, lukasz, nguyen'),
    ],
    ['ASCII and one letter outside it', 'Smith, Muller, Søren', shielded('smith, muller, soren')],
    ['an empty value', '', ''],
    ['NULL', null, null],
    ['a NUL ahead of a folded letter', 'A\u0000ł', shielded('a\u0000l')],
    ['a blob of a folded letter’s UTF-8 bytes', Buffer.from('Bł'), shielded('bl')],
  ];

// The bound is thread CPU; the wall-clock timeout only has to outlast a loaded machine.
describe('the SQL fold’s guard on its first stage (#112)', { timeout: 60_000 }, () => {
  let utf8: Awaited<ReturnType<typeof openScalar>>;
  let utf16: Awaited<ReturnType<typeof openScalar>>;

  beforeAll(async () => {
    utf8 = await openScalar();
    utf16 = await openScalar('UTF-16le');
  });

  afterAll(() => {
    utf8.close();
    utf16.close();
  });

  it.each(GUARDED_VALUES)('folds %s as the stage run on it does', (_label, value, folded) => {
    expect(utf8.value(FOLD_BOUND, value)).toBe(folded);
  });

  // A UTF-16 file gives every non-empty value more bytes than characters, and reads a blob in UTF-16.
  it.each(GUARDED_VALUES.filter(([, value]) => !Buffer.isBuffer(value)))(
    'folds %s alike in a UTF-16 file',
    (_label, value, folded) => {
      expect(utf16.value(FOLD_BOUND, value)).toBe(folded);
    },
  );

  it('folds an ASCII list for under half the CPU of the same list with one ü', () => {
    for (const [table, name] of [
      ['plain', 'Muller'],
      ['accented', 'Müller'],
    ] as const)
      utf8.run(`CREATE TABLE ${table} AS
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000)
        SELECT 'Jane Smith, Robert Williams, Pablo Jarillo-Herrero, Ahmed Rahman, Ivan ${name}' AS a FROM n`);
    // A column, as the content view and the triggers fold: SQLite folds a bound value once per statement.
    const perScan = (table: string) =>
      cpuMs(() =>
        utf8.value<number>(`SELECT sum(length(${foldAuthorsSql('a')})) AS v FROM ${table}`),
      );
    const plain = perScan('plain');
    const accented = perScan('accented');
    expect(plain / accented, `${plain} ms against ${accented} ms`).toBeLessThan(0.5);
  });
});

/**
 * One paper per table letter, its authors, title, and abstract each holding the
 * letter in a word of their own (`Ka<letter>m<tag>`, `Ti<letter>t<tag>`,
 * `Ab<letter>s<tag>`), the tag a letter `a`–`w` that keeps the ASCII spellings
 * of `đ` and `ð` apart.
 */
describe('each table letter through the translator and a mirror store (#100)', () => {
  let dir: string;
  let store: MirrorStore;
  const tagOf = (i: number) => String.fromCharCode(97 + i);
  const idOf = (i: number) => `2605.${String(22_700 + i)}`;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'arxiv-author-fold-'));
    store = await MirrorStore.open(join(dir, 'mirror.db'));
    store.applyBatch(
      FOLDS.map(([letter], i) => ({
        paper_id: idOf(i),
        identifier: `oai:arXiv.org:${idOf(i)}`,
        datestamp: '2026-05-01',
        title: `Ti${letter}t${tagOf(i)} transport`,
        authors: `A. Ka${letter}m${tagOf(i)}, B. Other`,
        abstract: `Ab${letter}s${tagOf(i)} measured.`,
        categories: 'cond-mat.mes-hall',
        versions: [{ version: 'v1', date: '2026-05-01T00:00:00Z' }],
      })),
      [],
    );
  });

  afterAll(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const idsFor = (query: string): string[] => matchedIds(store, query);

  it.each(FOLDS.map(([letter, ascii], i) => [letter, ascii, i] as const))(
    '%s matches %s under au:, all:, and an unprefixed term, and as written under ti: and abs:',
    (letter, ascii, i) => {
      const tag = tagOf(i);
      const paper = [idOf(i)];
      for (const spelling of [letter, ascii]) {
        expect(idsFor(`au:Ka${spelling}m${tag}`), `au:Ka${spelling}m${tag}`).toEqual(paper);
        expect(idsFor(`all:Ka${spelling}m${tag}`), `all:Ka${spelling}m${tag}`).toEqual(paper);
        expect(idsFor(`Ka${spelling}m${tag}`), `Ka${spelling}m${tag}`).toEqual(paper);
      }
      expect(idsFor(`ti:Ti${letter}t${tag}`)).toEqual(paper);
      expect(idsFor(`abs:Ab${letter}s${tag}`)).toEqual(paper);
      // Titles and abstracts keep the letter, as arXiv's title and abstract search does.
      expect(idsFor(`ti:Ti${ascii}t${tag}`), `ti:Ti${ascii}t${tag}`).toEqual([]);
      expect(idsFor(`abs:Ab${ascii}s${tag}`), `abs:Ab${ascii}s${tag}`).toEqual([]);
    },
  );
});

/**
 * One paper per spelled letter, its author word `Qu<tag><letter>` ending in the
 * letter, where the stemmer would reach it without the shield; the tag is three
 * of `bfhjkpvwxz`, letters neither the pairs nor the shield read, so every word
 * is unique. Then one paper per name of SAME_NAME, by its first spelling, and
 * one per name of APART (#107, #112).
 */
describe('spelled letters and arXiv’s name spellings through the translator and a mirror store (#107, #112)', () => {
  let dir: string;
  let store: MirrorStore;
  const tagOf = (i: number) =>
    [...String(i).padStart(3, '0')].map((digit) => 'bfhjkpvwxz'[Number(digit)]).join('');
  const names = [
    ...SPELLED_LETTERS.map(([letter], i) => `Qu${tagOf(i)}${letter}`),
    ...SAME_NAME.map(([, [first = '']]) => first),
    ...APART.flatMap(([a, b]) => [a, b]),
  ];
  const idOf = (name: string) => `2606.${String(30_000 + names.indexOf(name))}`;
  const idsFor = (query: string): string[] => matchedIds(store, query);

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'arxiv-author-spellings-'));
    store = await MirrorStore.open(join(dir, 'mirror.db'));
    store.applyBatch(
      names.map((name) => ({
        paper_id: idOf(name),
        identifier: `oai:arXiv.org:${idOf(name)}`,
        datestamp: '2026-06-01',
        title: 'Plaquette sums',
        authors: `B. ${name}`,
        abstract: 'Bounds.',
        categories: 'hep-lat',
        versions: [{ version: 'v1', date: '2026-06-01T00:00:00Z' }],
      })),
      [],
    );
  });

  afterAll(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('finds each spelled letter ending a name by the letter and by its ASCII spelling', () => {
    expect(SPELLED_LETTERS).toHaveLength(430);
    const missed = SPELLED_LETTERS.flatMap(([letter, base], i) => {
      const paper = [idOf(`Qu${tagOf(i)}${letter}`)];
      return [`au:Qu${tagOf(i)}${letter}`, `au:Qu${tagOf(i)}${base}`].filter(
        (query) => JSON.stringify(idsFor(query)) !== JSON.stringify(paper),
      );
    });
    expect(missed).toEqual([]);
  });

  it.each(SAME_NAME)(
    'finds the %s paper under every spelling arXiv reads as it',
    (_, spellings) => {
      const paper = [idOf(spellings[0] ?? '')];
      for (const spelling of spellings) expect(idsFor(`au:${spelling}`), spelling).toEqual(paper);
    },
  );

  it.each(APART)('keeps %s and %s apart in the index', (a, b) => {
    expect(idsFor(`au:${a}`)).toEqual([idOf(a)]);
    expect(idsFor(`au:${b}`)).toEqual([idOf(b)]);
  });
});

/**
 * Per-call thread CPU of `fn`, in ms: the least of five samples, each repeating
 * `fn` until it has used ~20 ms of CPU.
 */
function cpuMs(fn: () => unknown): number {
  let best = Number.POSITIVE_INFINITY;
  for (let sample = 0; sample < 5; sample++) {
    const start = process.threadCpuUsage();
    let calls = 0;
    let usedMs = 0;
    do {
      fn();
      calls++;
      const used = process.threadCpuUsage(start);
      usedMs = (used.user + used.system) / 1000;
    } while (usedMs < 20);
    best = Math.min(best, usedMs / calls);
  }
  return best;
}

// The bound is thread CPU; the wall-clock timeout only has to outlast a loaded machine.
describe('foldAuthorText cost on caller-sized text (#100, #106, #107)', { timeout: 60_000 }, () => {
  it.each([
    ['every character a two-letter fold', (n: number) => 'ß'.repeat(n)],
    ['every character a one-letter fold', (n: number) => 'ł'.repeat(n)],
    ['fold letters between plain ones', (n: number) => 'aæ'.repeat(n / 2)],
    ['a long digit run with no fold letter', (n: number) => '7'.repeat(n)],
    ['a long line ending in a break', (n: number) => `${'§1 ł'.repeat(n / 4)}\ny`],
    ['breaks throughout', (n: number) => '  \r\n'.repeat(n / 4)],
    // Issue #107 — one shape per step of the fold.
    ['every character an accented vowel', (n: number) => 'é'.repeat(n)],
    ['every character an upper-case ASCII letter', (n: number) => 'MB'.repeat(n / 2)],
    ['every ue held after q', (n: number) => 'que'.repeat(n / 3)],
    ['every ue folded', (n: number) => 'mue'.repeat(n / 3)],
    ['every pair ae and oe', (n: number) => 'aeoe'.repeat(n / 4)],
    ['one long run of a', (n: number) => 'a'.repeat(n)],
    ['every Scandinavian pair', (n: number) => 'aaaooo'.repeat(n / 6)],
    ['pairs that chain across steps', (n: number) => 'Æaueoeü'.repeat(n / 7)],
    // Issue #106.
    ['every character a hyphen', (n: number) => '-'.repeat(n)],
    // Issue #112 — the shield after every character, and letters only the tokenizer folds.
    ['every character a shielded letter', (n: number) => 's'.repeat(n)],
    ['every character a letter only the tokenizer folds', (n: number) => 'ș'.repeat(n)],
  ])('stays linear for %s from 5k to 320k characters', (_shape, build) => {
    const times: number[] = [];
    for (let size = 5_000; size <= 320_000; size *= 2) {
      const input = build(size);
      const ms = cpuMs(() => foldAuthorText(input));
      // 320k characters of any shape inside 66 ms of CPU, each size before the next runs.
      expect(ms, `${size} characters took ${ms.toFixed(3)} ms`).toBeLessThan(2 + size / 5_000);
      times.push(ms);
    }
    expect((times.at(-1) ?? 0) / (times[0] ?? 1), JSON.stringify(times)).toBeLessThan(256);
  });
});
