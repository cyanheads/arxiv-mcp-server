/**
 * @fileoverview Tests for the author-name fold (issues #100, #106, #107): every
 * letter of #100's table, every accented `a`, `e`, `o`, and `u` of U+00C0–U+017F,
 * the spellings arXiv's author search reads as one name, the order of the pair
 * steps, and the hyphen, each written out here independently of the module,
 * against `foldAuthorText` and against the SQL `foldAuthorsSql` builds,
 * evaluated by the SQLite driver the runtime uses (`bun:sqlite` on Bun,
 * `better-sqlite3` on Node); the two folds against each other on random text;
 * each table letter end to end through `translateQuery` and a mirror store; and
 * the fold's cost on caller-sized text. Runs on both test lanes.
 * @module services/arxiv/mirror/author-fold.test
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { foldAuthorsSql, foldAuthorText } from '@/services/arxiv/mirror/author-fold.js';
import { translateQuery } from '@/services/arxiv/mirror/query.js';
import { MirrorStore } from '@/services/arxiv/mirror/store.js';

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
 * Every precomposed letter of U+00C0–U+017F whose canonical decomposition is
 * `a`, `e`, `o`, or `u` and a mark, keyed by that base letter in lower case:
 * the fold spells each one as its base before the digraph steps see it (#107).
 */
const ACCENTED: Readonly<Record<'a' | 'e' | 'o' | 'u', string>> = {
  a: 'ÀÁÂÃÄÅĀĂĄàáâãäåāăą',
  e: 'ÈÉÊËĒĔĖĘĚèéêëēĕėęě',
  o: 'ÒÓÔÕÖŌŎŐòóôõöōŏő',
  u: 'ÙÚÛÜŨŪŬŮŰŲùúûüũūŭůűų',
};
const ACCENTED_LETTERS = Object.entries(ACCENTED).flatMap(([base, letters]) =>
  [...letters].map((letter) => [letter, base] as const),
);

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
 * pair, decomposable letters whose base is not `a`, `e`, `o`, or `u` (the
 * tokenizer strips those marks), upper-case letters outside ASCII (SQLite's
 * `lower()` is ASCII-only), letters near the table that are not in it
 * (ligatures, `ſ`, `ŀ`, the dotted `İ`), a lone combining mark, digits,
 * punctuation other than `-`, the en dash, CJK, and characters outside the BMP.
 */
const UNTOUCHED = 'smith ç ñ ý ÿ ğ š ž Ç Ñ Š Ž İ ĳ Ĳ ſ ŀ Ŀ ǆ ﬁ ́ 0 9 “x” – 日本語 😀 𝔄 tsai lu';

/** An in-memory database of the driver the runtime uses, answering one `SELECT … AS v`. */
async function openScalar(): Promise<{
  close(): void;
  value(sql: string, ...params: string[]): string;
}> {
  if (process.versions.bun) {
    const { Database } = await import('bun:sqlite');
    const db = new Database(':memory:');
    return {
      value: (sql, ...params) => (db.query(sql).get(...params) as { v: string }).v,
      close: () => db.close(),
    };
  }
  const { default: Database } = await import('better-sqlite3');
  const db = new Database(':memory:');
  return {
    value: (sql, ...params) => (db.prepare(sql).get(...params) as { v: string }).v,
    close: () => db.close(),
  };
}

describe('the author fold, letter by letter (#100, #107)', () => {
  let sql: Awaited<ReturnType<typeof openScalar>>;

  beforeAll(async () => {
    sql = await openScalar();
  });

  afterAll(() => {
    sql.close();
  });

  const sqlFold = (value: string) => sql.value(`SELECT ${foldAuthorsSql('?')} AS v`, value);
  /** Both folds of `value`: the string fold, then the SQL fold. */
  const folds = (value: string) => [foldAuthorText(value), sqlFold(value)];

  it.each(FOLDS)(
    'spells %s as %s, folded to %s, in the string fold and the SQL fold',
    (letter, _ascii, folded) => {
      expect(folds(letter)).toEqual([folded, folded]);
      // Between `bi` and `x` no folded pair forms, so the letter's spelling shows through.
      expect(folds(`Bi${letter}x ${letter}`)).toEqual(Array(2).fill(`bi${folded}x ${folded}`));
    },
  );

  it('folds every letter of a name that holds them all, the two folds alike', () => {
    const name = FOLDS.map(([letter], i) => `${letter}${i}`).join('');
    const expected = FOLDS.map(([, , folded], i) => `${folded}${i}`).join('');
    expect(folds(name)).toEqual([expected, expected]);
  });

  it.each(ACCENTED_LETTERS)('spells the accented %s as %s in both folds', (letter, base) => {
    expect(folds(letter)).toEqual([base, base]);
    expect(folds(`B${letter}x`)).toEqual([`b${base}x`, `b${base}x`]);
  });

  it('folds all 72 accented vowels of U+00C0–U+017F and no other letter of the range', () => {
    expect(ACCENTED_LETTERS).toHaveLength(72);
    const range = Array.from({ length: 0x17f - 0xc0 + 1 }, (_, i) =>
      String.fromCodePoint(0xc0 + i),
    );
    const table = new Set(FOLDS.map(([letter]) => letter));
    const accented = new Set(ACCENTED_LETTERS.map(([letter]) => letter));
    // Every other letter of the range the fold leaves as written, upper case included.
    const others = range.filter(
      (ch) => !table.has(ch) && !accented.has(ch) && ch !== '×' && ch !== '÷',
    );
    expect(others.length).toBeGreaterThan(80);
    for (const ch of others)
      expect(folds(ch), `U+${ch.codePointAt(0)?.toString(16)}`).toEqual([ch, ch]);
  });

  it('leaves every other character as written', () => {
    expect(folds(UNTOUCHED)).toEqual([UNTOUCHED, UNTOUCHED]);
    expect(folds(`${UNTOUCHED} Tworzydło`)).toEqual(Array(2).fill(`${UNTOUCHED} tworzydlo`));
    expect(folds('')).toEqual(['', '']);
  });

  it('lowers ASCII letters only', () => {
    expect(folds('ABCDEFGHIJKLMNPRSTVWXZ')).toEqual(Array(2).fill('abcdefghijklmnprstvwxz'));
  });

  it.each(SAME_NAME)('folds every spelling of %s to it, in both folds', (folded, spellings) => {
    for (const spelling of spellings) expect(folds(spelling), spelling).toEqual([folded, folded]);
  });

  it.each(APART)('keeps %s and %s apart', (a, b, foldedA, foldedB) => {
    expect(folds(a)).toEqual([foldedA, foldedA]);
    expect(folds(b)).toEqual([foldedB, foldedB]);
  });

  it.each(PAIR_ORDER)(
    'folds %s to %s, each pair step in its turn, in both folds',
    (value, folded) => {
      expect(folds(value)).toEqual([folded, folded]);
    },
  );

  it('keeps `ue` after a vowel, `y`, or `q`, and folds it after anything else', () => {
    expect(folds('aue eue iue oue uue yue que')).toEqual(
      Array(2).fill('aue eue iue oue uue yue que'),
    );
    expect(folds('bue mue zue 1ue -ue')).toEqual(Array(2).fill(`bu mu zu 1u ${PUA_HYPHEN}u`));
  });

  it('writes every hyphen as one private-use character, so a hyphenated name stays one word (#106)', () => {
    expect(folds('Jarillo-Herrero')).toEqual(Array(2).fill(`jarillo${PUA_HYPHEN}herrero`));
    expect(folds('Garcia--Viltres -')).toEqual(
      Array(2).fill(`garcia${PUA_HYPHEN}${PUA_HYPHEN}viltres ${PUA_HYPHEN}`),
    );
    // An en dash and a minus sign are separators to the tokenizer already.
    expect(folds('Jarillo–Herrero −')).toEqual(Array(2).fill('jarillo–herrero −'));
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

  /** The ids `query` returns through the translator, sorted; fails the test when it goes live. */
  const idsFor = (query: string): string[] => {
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
  };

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
