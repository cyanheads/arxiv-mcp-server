/**
 * @fileoverview Literal passage offsets, context boundaries and scan cost.
 * @module services/arxiv/find-passages.test
 */

import { describe, expect, it } from 'vitest';
import { findPassages, foldFindTerm } from '@/services/arxiv/find-passages.js';

describe('findPassages', () => {
  it.each<[string, string, number, number[]]>([
    ['İ🚀aaaa', 'aa', 0, [3, 4, 5]],
    ['İ🚀aaaa', 'aa', 2, [3, 4, 5]],
    ['.aXb.A.b', 'a.b', 0, [5]],
    ['.aXb.A.b', 'a.b', 6, []],
    ['a+[]()$?', '+[]()$?', 1, [1]],
    ['ΟΣ ος οσ', 'οσ', 0, [0, 3, 6]],
    ['aẞaßass', 'aß', 0, [0, 2]],
    ['İaıaIa', 'ia', 0, [0, 4]],
    ['ıaIa', 'ıa', 0, [0]],
    ['𐐀𐐨𐐀', '𐐨𐐨', 0, [0, 2]],
    ['𐐀𐐨𐐀', '𐐨𐐨', 1, [2]],
    ['abababaca', 'ababaca', 0, [2]],
    ['body', 'bo', 4, []],
    ['body', 'bo', 10, []],
    ['', 'bo', 0, []],
    // Characterization: markup id attributes and math primes stay literal.
    ['<table id="S1.E3">x</table>', 'id="S1.E3"', 0, [7]],
    ["f′(x) and f'(x)", "f'(x)", 0, [10]],
    ['a″b and a"b', 'a"b', 0, [8]],
  ])('searches %j for %j from %i', (body, term, start, offsets) => {
    expect(findPassages(body, term, start)).toEqual({
      matches: offsets.map((offset) => ({ start: offset, context: body })),
      matches_truncated: false,
      total_matches: offsets.length,
    });
  });

  it('walks overlapping pages and stops at exactly 20 remaining', () => {
    const body = 'a'.repeat(61);
    for (const start of [0, 20, 40]) {
      const page = findPassages(body, 'aa', start);
      expect(page.total_matches).toBe(60 - start);
      expect(page.matches_truncated).toBe(start < 40);
      expect(page.matches.map((hit) => hit.start)).toEqual(
        Array.from({ length: 20 }, (_, i) => start + i),
      );
    }
  });

  it.each([99, 100, 101])('bounds each side of a long match at %i units of padding', (size) => {
    const padding = '-'.repeat(size);
    const term = 'Foo'.repeat(200);
    const body = `🚀${padding}${term}${padding}🚀`;
    const side = '-'.repeat(Math.min(size, 100));
    expect(findPassages(body, term, size + 2).matches).toEqual([
      { start: size + 2, context: `${side}${term}${side}` },
    ]);
  });

  // -------------------------------------------------------------------------
  // Issue #156: whitespace, quotes, dashes, accents, and offset mapping
  // -------------------------------------------------------------------------

  describe('folding whitespace, quotes, dashes, and accents (#156)', () => {
    it.each<[string, string, string, number[]]>([
      [
        'line wraps and multi-space runs in body',
        'The models\nproposed   recently\r\n\tfor neural machine\u00A0translation',
        'The models proposed recently for neural machine translation',
        [0],
      ],
      [
        'NBSP and thin space (4.8 fb)',
        'collected 4.8\u00A0fb and 4.8\u2009fb and 4.8\u00A0fb total',
        '4.8 fb',
        [10, 21, 32],
      ],
      ['longer folded-down term than body (no raw length shortcut)', 'a b', 'a   \t\n  b', [0]],
      [
        'single quotes U+2018 U+2019 U+02BC with ASCII apostrophe',
        "RNN's RNN\u2018s RNN\u2019s RNN\u02BCs RNN\u2032s",
        "RNN's",
        [0, 6, 12, 18],
      ],
      [
        'curly single quote in find matches ASCII and other single quotes',
        "RNN's RNN\u2018s RNN\u2019s RNN\u02BCs",
        'RNN\u2019s',
        [0, 6, 12, 18],
      ],
      [
        'all 10 typographic double quotes fold to ASCII double quote (excluding U+2033)',
        '"a" \u201Ca\u201D \u201Ea\u201F \u00ABa\u00BB \uFF02a\uFF02 \u301Da\u301E \u301Fa" \u2033a\u2033',
        '"a"',
        [0, 4, 8, 12, 16, 20, 24],
      ],
      [
        'all 13 Unicode dashes fold to ASCII hyphen',
        [
          'x-y',
          'x\u2010y',
          'x\u2011y',
          'x\u2012y',
          'x\u2013y',
          'x\u2014y',
          'x\u2015y',
          'x\u2043y',
          'x\u2212y',
          'x\u2E3Ay',
          'x\u301Cy',
          'x\uFE58y',
          'x\uFE63y',
          'x\uFF0Dy',
        ].join(' '),
        'x-y',
        Array.from({ length: 14 }, (_, i) => i * 4),
      ],
      [
        'Unicode en-dash in find matches ASCII hyphen and em-dash',
        'encoder-decoder and encoder\u2013decoder and encoder\u2014decoder',
        'encoder\u2013decoder',
        [0, 20, 40],
      ],
      [
        'precomposed and decomposed accents match ASCII base letters and each other',
        'Universite Universit\u00E9 Universite\u0301 UNIVERSIT\u00C9',
        'Universite',
        [0, 11, 22, 34],
      ],
      [
        'accented find matches ASCII and decomposed body (NFD term longer than NFC body)',
        'Universite Universit\u00E9',
        'Universite\u0301',
        [0, 11],
      ],
      [
        'combined whitespace + curly quotes + Unicode dash + precomposed and decomposed accents in one phrase',
        'The \u201CRNN\u2019s\u201D\nencoder\u2013decoder at\u00A0Universit\u00E9\u2009de\u00A0Montre\u0301al',
        'The "RNN\'s" encoder-decoder at Universite de Montreal',
        [0],
      ],
      [
        'empty folded term (combining marks only) returns zero matches cleanly',
        'abc e\u0301',
        '\u0301\u0302',
        [],
      ],
      [
        'combining-mark-wrapped outer spaces trim cleanly without phantom matches on multi-space runs',
        '   ab   ',
        '\u0301 ab \u0302',
        [3],
      ],
    ])('%s', (_label, body, term, offsets) => {
      const page = findPassages(body, term, 0);
      expect(page.total_matches).toBe(offsets.length);
      expect(page.matches_truncated).toBe(false);
      expect(page.matches.map((hit) => hit.start)).toEqual(offsets);
    });

    it('drops leading and trailing space tokens exposed by edge combining marks in foldFindTerm', () => {
      expect(foldFindTerm('\u0301 \u0302')).toEqual([]);
      expect(foldFindTerm('\u0301 \u0302 \u0303')).toEqual([]);
      expect(foldFindTerm('\u0301 a \u0302')).toEqual(['A']);
      expect(foldFindTerm('\u0301 a')).toEqual(['A']);
      expect(foldFindTerm('a \u0302')).toEqual(['A']);
      expect(foldFindTerm('\u0301 ab \u0302')).toEqual(['A', 'B']);
      expect(foldFindTerm('a\u0301 b\u0302')).toEqual(['A', ' ', 'B']);
      // Continuing from last.start + 1 after matching "\u0301 ab \u0302" in "   ab   " finds no duplicates.
      expect(findPassages('   ab   ', '\u0301 ab \u0302', 4).total_matches).toBe(0);
    });

    it('covers the full original matched span plus 100 UTF-16 units on each side without splitting surrogate pairs', () => {
      const leftPad = 'x'.repeat(100);
      const rightPad = 'y'.repeat(100);
      const matched = `a${' \n\t\u00A0'.repeat(50)}b\u0301\u0302`;
      const body = `🚀${leftPad}${matched}${rightPad}🚀`;
      const expectedStart = 2 + 100;
      const page = findPassages(body, 'a b', 0);
      expect(page.total_matches).toBe(1);
      expect(page.matches).toEqual([
        {
          start: expectedStart,
          context: `${leftPad}${matched}${rightPad}`,
        },
      ]);
      // Reading at start returns the exact matched span.
      expect(body.slice(expectedStart, expectedStart + matched.length)).toBe(matched);
    });

    it('excludes split surrogate pairs at context edges even when matched span expands under folding', () => {
      const leftPad = 'x'.repeat(99);
      const rightPad = 'y'.repeat(99);
      const matched = 'e\u0301\n\u00A0f\u0302';
      const body = `🚀${leftPad}${matched}${rightPad}🚀`;
      const page = findPassages(body, 'e f', 0);
      expect(page.matches).toEqual([
        {
          start: 2 + 99,
          context: `${leftPad}${matched}${rightPad}`,
        },
      ]);
    });

    it('never splits a base char from its combining marks and preserves overlaps when paging with last.start + 1', () => {
      // 25 decomposed accented e's -> 24 overlapping matches of "ee".
      const unit = 'e\u0301\u0302'; // 3 UTF-16 units per folded char
      const body = unit.repeat(25);
      const page1 = findPassages(body, 'ee', 0);
      expect(page1.total_matches).toBe(24);
      expect(page1.matches_truncated).toBe(true);
      expect(page1.matches).toHaveLength(20);
      expect(page1.matches.map((m) => m.start)).toEqual(
        Array.from({ length: 20 }, (_, i) => i * 3),
      );
      // Every context includes the full trailing combining marks of the matched span.
      expect(page1.matches[0]?.context).toBe(body);

      const nextStart = (page1.matches.at(-1)?.start ?? -1) + 1; // lands on '\u0301' of index 19
      expect(body[nextStart]).toBe('\u0301');
      const page2 = findPassages(body, 'ee', nextStart);
      expect(page2.total_matches).toBe(4);
      expect(page2.matches_truncated).toBe(false);
      expect(page2.matches.map((m) => m.start)).toEqual([60, 63, 66, 69]);
    });

    it('preserves remaining overlaps across pages when matches start at astral graphemes or span whitespace runs', () => {
      // 23 astral units -> 22 overlapping matches of "🚀a🚀a"
      const astralBody = '🚀a'.repeat(23); // 3 UTF-16 units per "🚀a"
      const p1 = findPassages(astralBody, '🚀a🚀a', 0);
      expect(p1.total_matches).toBe(22);
      expect(p1.matches_truncated).toBe(true);
      expect(p1.matches.map((m) => m.start)).toEqual(Array.from({ length: 20 }, (_, i) => i * 3));
      const p2 = findPassages(astralBody, '🚀a🚀a', (p1.matches.at(-1)?.start ?? -1) + 1);
      expect(p2.total_matches).toBe(2);
      expect(p2.matches_truncated).toBe(false);
      expect(p2.matches.map((m) => m.start)).toEqual([60, 63]);

      // 23 "a   " runs + trailing "a" -> 23 overlapping matches of "a a"
      const wsBody = `${'a \n '.repeat(23)}a`; // 4 UTF-16 units per "a \n "
      const w1 = findPassages(wsBody, 'a a', 0);
      expect(w1.total_matches).toBe(23);
      expect(w1.matches_truncated).toBe(true);
      expect(w1.matches.map((m) => m.start)).toEqual(Array.from({ length: 20 }, (_, i) => i * 4));
      const w2 = findPassages(wsBody, 'a a', (w1.matches.at(-1)?.start ?? -1) + 1);
      expect(w2.total_matches).toBe(3);
      expect(w2.matches_truncated).toBe(false);
      expect(w2.matches.map((m) => m.start)).toEqual([80, 84, 88]);
    });
  });

  describe('negated relations (#160)', () => {
    /** The characters whose canonical decomposition ends in the slash, with the character each negates. */
    const NEGATED = Array.from({ length: 0x30000 }, (_, cp) => cp)
      .filter((cp) => cp !== 0x338 && (cp < 0xd800 || cp > 0xdfff))
      .map((cp) => String.fromCodePoint(cp))
      .filter((ch) => ch.normalize('NFD').endsWith('\u0338'))
      .map((ch): [string, string] => [ch, ch.normalize('NFD').slice(0, -1)]);

    // Bodies are from arXiv papers math/0206033v2 (HTML), 2612.25558v1, 2612.41348v1,
    // and 2612.41177v1 (PDF text), where TeX sets the slash before the relation.
    it.each<[body: string, term: string, offsets: number[]]>([
      ['Therefore, p\u22600.', 'p=0', []],
      ['Therefore, p\u22600.', 'p\u22600', [11]],
      ['Therefore, p=\u03380.', 'p\u22600', [11]],
      ['Therefore, p=\u03380.', 'p=0', []],
      ['if x \u2260 xi and x \u2260 xf', 'x = x', []],
      ['if x \u2260 xi and x \u2260 xf', 'x \u2260 x', [3, 14]],
      ['under NP\u0338 = coNP', 'NP = coNP', []],
      ['under NP\u0338 = coNP', 'NP \u2260 coNP', [6]],
      ['under NP\u0338 = coNP', 'NP\u0338 = coNP', [6]],
      ['NP \u2260 coNP', 'NP\u0338 = coNP', [0]],
      ['that NP\u0338 \u2286 coNP/poly', 'NP \u2288 coNP', [5]],
      ['that NP\u0338 \u2286 coNP/poly', 'NP \u2286 coNP', []],
      ['B = (\u03c3\u0338=a1', '\u03c3\u2260a1', [5]],
      ['ar\u0338 = 0', 'ar \u2260 0', [0]],
      ['and p\u0338 \u2208 sn', 'p \u2209 sn', [4]],
      ['for i\u0338=j we', 'i\u2260j', [4]],
      ['for i\u0338=j we', 'i=j', []],
      ['let \u2205\u0338 = S', '\u2205 \u2260 S', [4]],
      ['P\u0338\n= NP', 'P \u2260 NP', [0]],
    ])('searches %j for %j', (body, term, offsets) => {
      const page = findPassages(body, term, 0);
      expect(page.matches.map((hit) => hit.start)).toEqual(offsets);
      expect(page.total_matches).toBe(offsets.length);
    });

    it('covers all 45 negated characters', () => {
      expect(NEGATED).toHaveLength(45);
      expect(NEGATED.map(([ch]) => ch)).toEqual(
        expect.arrayContaining(['\u2260', '\u2209', '\u2224']),
      );
    });

    it.each(NEGATED)(
      'tells %s from %s, composed, decomposed, and in TeX order',
      (negated, base) => {
        const count = (body: string, term: string) => findPassages(body, term, 0).total_matches;
        const forms = [negated, `${base}\u0338`];
        for (const body of forms) {
          for (const term of forms) expect(count(`a ${body} b`, `a ${term} b`)).toBe(1);
          expect(count(`a ${body} b`, `a ${base} b`)).toBe(0);
          expect(count(`a ${body} b`, `a ${base}`)).toBe(0);
          expect(count(`a ${body} b`, `${base} b`)).toBe(0);
          expect(count(`a ${base} b`, `a ${body} b`)).toBe(0);
        }
        expect(count(`a\u0338 ${base} b`, `a ${negated} b`)).toBe(1);
        expect(count(`a\u0338 ${base} b`, `a ${base} b`)).toBe(0);
      },
    );

    it.each<[body: string, term: string, count: number]>([
      // A norm bar takes the slash as its own when Unicode composes the pair.
      ['\u2225x\u2225\u0338 = 0', '\u2225x\u2225 \u2260 0', 1],
      ['\u2225x\u2226 = 0', '\u2225x\u2225 \u2260 0', 1],
      ['\u2225x\u2226 = 0', '\u2225x\u2225\u0338 = 0', 1],
      ['\u2225x\u2226 = 0', '\u2225x\u2225 = 0', 0],
      // The bar after `does not divide` opens an absolute value; it is not a second relation.
      ['p \u2224 \u2223G\u2223', 'p \u2224', 1],
      ['p \u2224 \u2223G\u2223', '\u2223G\u2223', 1],
      ['p \u2223\u0338 \u2223G\u2223', 'p \u2224 \u2223G\u2223', 1],
      ['p\u0338 \u2223 n', 'p \u2224 n', 1],
    ])('reads a slash on a bar in %j for %j', (body, term, count) => {
      expect(findPassages(body, term, 0).total_matches).toBe(count);
    });

    it.each<[body: string, term: string, count: number]>([
      ['mplies that p /\u2208 s1', 'p \u2209 s1', 1],
      ['mplies that p /\u2208 s1', 'p /\u2208 s1', 1],
      ['mplies that p /\u2208 s1', '/\u2208', 1],
      ['mplies that p /\u2208 s1', '\u2208 s1', 0],
      ['mplies that p \u2209 s1', 'p /\u2208 s1', 1],
      ['L/ \u2208 K', 'L \u2209 K', 0],
      ['coNP/poly', 'coNP/poly', 1],
    ])('reads the slash TeX sets before \u2208 in %j for %j', (body, term, count) => {
      expect(findPassages(body, term, 0).total_matches).toBe(count);
    });

    it.each<[body: string, term: string, count: number]>([
      // PDF text sets the slash of `\\not{p}` on whatever comes before it: arXiv 2510.23065v2, eq. 6.
      [
        '(k\u03bc\u03b3\u03bd \u2212\u0338 kg\u03bc\u03bd )v',
        '\u03b3\u03bd \u2212 kg\u03bc\u03bd',
        1,
      ],
      ['(k\u03bc\u03b3\u03bd \u2212\u0338 kg\u03bc\u03bd )v', '\u2212\u0338 kg', 1],
      ['the energy\u0338 ET is large', 'the energy', 1],
      ['the energy\u0338 ET is large', 'energy ET', 1],
      ['the energy\u0338 ET is large', '\u0338 ET is', 1],
      ['(p\u0338 \u2212 m)', '(p \u2212 m)', 1],
      ['(p \u2212 m)', '(p\u0338 \u2212 m)', 1],
      ['<i>D\u0338</i>', 'D</i>', 1],
      ['conclude that NP\u0338 = coNP', 'that NP\u0338', 1],
      ['h\u0335 and o\u0337', 'h and o', 1],
      ['Universite\u0301', 'Universite', 1],
    ])('folds a slash that negates no relation in %j for %j', (body, term, count) => {
      expect(findPassages(body, term, 0).total_matches).toBe(count);
    });

    // Operands of a negated relation: arXiv 2612.38128v1 (PDF text) tests `Ob(q) ≠ ⊥`.
    it.each<[body: string, term: string, count: number]>([
      ['Ob(q)\u0338 = \u22a5', '\u2260 \u22a5', 1],
      ['Ob(q)\u0338 = \u22a5', '= \u22a5', 0],
      ['x \u2260 \u22a5', 'x =', 0],
      ['x \u2260 \u22a5', 'x \u2260', 1],
      ['x \u2260 \u22a5', 'x =\u0338 \u22a5', 1],
      ['x =\u0338 \u22a5', 'x \u2260 \u22a5', 1],
      ['T \u22ac \u22a5', 'T \u22ac', 1],
      ['T \u22ac \u22a5', 'T \u22a2', 0],
      ['T \u22a2\u0338 \u22a5', 'T \u22ac \u22a5', 1],
      ['T \u22ac \u22a5', '\u22a5', 1],
      ['T \u22ac \u2203x \u03c6', 'T \u22a2', 0],
      ['T \u22ac \u2203x \u03c6', 'T \u22ac \u2203x', 1],
      ['T\u0338 \u22a2 \u2203x \u03c6', 'T \u22ac \u2203x', 1],
      ['a \u2260 |b|', 'a \u2260 |b|', 1],
      ['a =\u0338 |b|', 'a \u2260 |b|', 1],
      ['a =\u0338 |b|', '|b|', 1],
      // A bar or ⊥ can end the left operand, and then the slash is the next relation's.
      ['|x|\u0338 = 0', '|x| \u2260 0', 1],
      ['|x|\u0338 = 0', '|x| = 0', 0],
      ['W \u22a5\u0338 = 0', 'W \u22a5 \u2260 0', 1],
      ['W \u22a5\u0338 = 0', 'W \u22a5 = 0', 0],
      // Between two that can both be operands it stays on the first.
      ['p \u2224 |G|', 'p \u2224 |G|', 1],
      ['p \u2223\u0338 |G|', 'p \u2224 |G|', 1],
      ['x \u22a5\u0338 |y|', '|y|', 1],
      ['p |\u0338 |G|', '|G|', 1],
      // Two in a row: the second slash is the next relation's, however the first is composed.
      ['P\u0338 \u22e3 \u2291 Q', 'P \u22e3 \u22e2 Q', 1],
      ['P\u0338 \u22e3 \u2291 Q', '\u22e3 \u2291 Q', 0],
      ['P\u0338 \u2292\u0338 \u2291 Q', 'P \u22e3 \u22e2 Q', 1],
      ['P \u22e3 \u22e2 Q', 'P\u0338 \u22e3 \u2291 Q', 1],
      // A slashed letter is no reason to move the slash of the relation after it.
      ['q\u0338 \u2260 \u22a5', 'q \u2260 \u22a5', 1],
      ['q\u0338 \u2260 |k|', '\u2260 |k|', 1],
    ])('keeps a negated relation whatever follows it in %j for %j', (body, term, count) => {
      expect(findPassages(body, term, 0).total_matches).toBe(count);
    });

    // A bracket or an index can be a relation too, and the slash pdfTeX sets after it is the next
    // relation's: `$<u,v>\neq 0$`, `$r_<\neq r_>$`, `$S_{\geq}\neq\emptyset$`, `$x^{\sim}\neq y$`.
    it.each<[body: string, term: string, count: number]>([
      ['suppose < u, v >\u0338= 0 holds', 'v >\u2260 0', 1],
      ['suppose < u, v >\u0338= 0 holds', '= 0', 0],
      ['suppose < u, v >\u0338\u2208 S holds', '\u2209 S', 1],
      ['suppose \u226a f, g \u226b\u0338= 0 holds', '\u2260 0', 1],
      ['the case r<\u0338 = r> holds', 'r< \u2260 r>', 1],
      ['the case S\u2265\u0338 = \u2205 holds', 'S\u2265 \u2260 \u2205', 1],
      ['the case S\u2265\u0338 = \u2205 holds', '= \u2205', 0],
      ['the case x\u223c\u0338 = y holds', 'x\u223c \u2260 y', 1],
      ['<em>NP</em>\u0338 = coNP', '\u2260 coNP', 1],
      // So it is when the term has the pair composed, as text copied from a match can.
      ['suppose < u, v >\u0338= 0 holds', 'v \u226f= 0', 1],
      ['the case r<\u0338 = r> holds', 'r\u226e = r>', 1],
      ['the case S\u2265\u0338 = \u2205 holds', 'S\u2271 = \u2205', 1],
      ['the case x\u223c\u0338 = y holds', 'x\u2241 = y', 1],
      // `\u223c` and `<` can open an operand, and then the slash stays, unless a bracket just closed one.
      ['T \u22ac \u223c\u03c6', 'T \u22ac \u223c\u03c6', 1],
      ['T \u22ac \u223c\u03c6', 'T \u22a2', 0],
      ['T \u22a2\u0338 \u223c\u03c6', 'T \u22ac \u223c\u03c6', 1],
      ['0 \u2260 < x, y >', '0 \u2260', 1],
      ['|x|\u0338 < 1', '|x| < 1', 0],
      ['< u, v >\u0338 \u223c w', '\u223c w', 0],
    ])('moves a slash set after a relation to the next one in %j for %j', (body, term, count) => {
      expect(findPassages(body, term, 0).total_matches).toBe(count);
    });

    // PDF text of arXiv 2612.18887v1 sets ⊭ as a slash, a bar, and `=`.
    it.each<[body: string, term: string, count: number]>([
      ['iff [M\u0338 |= \u03c6', 'M |= \u03c6', 0],
      ['iff [M\u0338 |= \u03c6', 'M\u0338 |= \u03c6', 1],
      ['iff [M |= \u03c6', 'M |= \u03c6', 1],
      ['p\u0338 | n', 'p | n', 0],
      ['p\u0338 | n', 'p\u0338 | n', 1],
      ['p\u0338 |n', 'p |n', 0],
      ['iff [M\u0338 |= \u03c6', '\u0338|= \u03c6', 1],
      ['the energy\u0338 ET | is', 'energy ET | is', 1],
    ])('keeps the slash TeX sets before a plain bar in %j for %j', (body, term, count) => {
      expect(findPassages(body, term, 0).total_matches).toBe(count);
    });

    // A bar beside a slashed letter closes an operand. The spacing is that of PDF text pdfTeX's
    // `$|\not p|$`, `$\langle k|\not p|q]$`, `$|\not\nabla\phi|^2$`, and `$|\not\!\!E_T|$` give.
    it.each<[body: string, term: string, count: number]>([
      ['if |\u0338 p| < m', 'if | p| < m', 1],
      ['if |\u0338 p| < m', '|\u0338 p|', 1],
      ['element \u27e8k|\u0338 p|q] vanishes', '\u27e8k|', 1],
      ['element \u27e8k|\u0338 p|q] vanishes', 'p|q]', 1],
      ['so |\u0338 \u2207\u03d5|2 decays', '| \u2207\u03d5|2', 1],
      ['so |\u0338 ET | is large', '| ET |', 1],
      ['\u27e8k|p\u0338|q]', '\u27e8k|p|q]', 1],
      ['\u27e8k|p|q]', '\u27e8k|p\u0338|q]', 1],
      ['\u27e8k|\u0338p|q]', '\u27e8k|p\u0338|q]', 1],
      ['|p\u0338| < m', '|p| <', 1],
      ['p |\u0338 n', 'p | n', 1],
    ])('folds the slash of a letter between bars in %j for %j', (body, term, count) => {
      expect(findPassages(body, term, 0).total_matches).toBe(count);
    });

    it.each([
      '\u226a',
      '\u226b',
      '\u221d',
      '\u22a5',
      '|',
      '\u2aaf',
      '\u2ab0',
      '\u228f',
      '\u2290',
      '\u2a7d',
      '\u2a7e',
      '\u27c2',
      '\u2aeb',
    ])('keeps the slash on %s, which has no negated character of its own', (relation) => {
      const body = `a\u0338 ${relation} b`;
      expect(findPassages(body, `a ${relation} b`, 0).total_matches).toBe(0);
      expect(findPassages(body, body, 0).total_matches).toBe(1);
    });

    it.each(['\u2260', '=\u0338', '\u0338=', '/\u2208', 'D\u0338'])(
      'folds a lone %j to one character',
      (term) => {
        expect(foldFindTerm(term)).toHaveLength(1);
      },
    );

    it('starts a match on the slash, so the text read from there is still negated', () => {
      const body = 'under NP\u0338 = coNP; x /\u2208 S';
      const [relation] = findPassages(body, '\u2260 coNP', 0).matches;
      expect(relation).toEqual({ start: 8, context: body });
      expect(body.slice(relation?.start, 11)).toBe('\u0338 =');
      const [member] = findPassages(body, '\u2209 S', 0).matches;
      expect(body.slice(member?.start)).toBe('/\u2208 S');
      // Read on from either, and the next search neither repeats the match nor finds its opposite.
      expect(findPassages(body, '\u2260 coNP', 9).total_matches).toBe(0);
      expect(findPassages(body, '= coNP', 8).total_matches).toBe(0);
    });
  });
});

/** Average thread CPU per call over a batch, in microseconds. */
function scanCost(body: string, term: string): number {
  const start = process.threadCpuUsage();
  let calls = 0;
  for (;;) {
    findPassages(body, term, 0);
    calls++;
    const { user, system } = process.threadCpuUsage(start);
    if (user + system >= 2000) return (user + system) / calls;
  }
}

describe('findPassages scan cost', { timeout: 0 }, () => {
  it.each<[string, (size: number) => [string, string]]>([
    ['overlaps', (n) => ['a'.repeat(n), 'A'.repeat(n / 2)]],
    ['long partial matches', (n) => ['a'.repeat(n), `${'a'.repeat(n / 2)}b`]],
    ['a final break', (n) => [`${'§1 x'.repeat(n / 4)}\ny`, 'xy']],
    ['breaks throughout', (n) => ['  \r\n'.repeat(n / 4), 'xy']],
    ['combining-mark runs', (n) => [`a${'\u0301'.repeat(n - 1)}`, 'ab']],
    ['negation-slash runs', (n) => [`a${'\u0338'.repeat(n - 1)}`, 'ab']],
    ['a slash before a long gap', (n) => [`a\u0338${' '.repeat(n - 3)}=`, 'ab']],
    ['slashes that each look ahead', (n) => ['a\u0338  '.repeat(n / 4), 'ab']],
    ['negated relations that each look ahead', (n) => ['\u2260 \n\t'.repeat(n / 4), 'ab']],
    ['slashed bars that each look ahead', (n) => ['|\u0338  '.repeat(n / 4), 'ab']],
    ['a slashed bar before a long gap', (n) => [`|\u0338${' '.repeat(n - 3)}|`, 'ab']],
    [
      'repeated folded near-matches',
      (n) => ['a\u2013b\u00A0'.repeat(n / 4), `${'a-b '.repeat(Math.max(1, n / 16))}z`],
    ],
  ])('stays linear with %s', (_shape, make) => {
    const small = make(5000);
    for (let size = 5000; size <= 320_000; size *= 2) {
      const input = make(size);
      let least = Infinity;
      let growth = Infinity;
      for (let trial = 0; trial < 3; trial++) {
        const baseline = scanCost(...small);
        const cost = scanCost(...input);
        least = Math.min(least, cost);
        growth = Math.min(growth, cost / baseline);
      }
      expect(least, `${size} UTF-16 units`).toBeLessThan(2000 + size);
      if (size === 320_000) expect(growth).toBeLessThan(256);
    }
  });
});
