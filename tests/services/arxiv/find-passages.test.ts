/**
 * @fileoverview Literal passage offsets, context boundaries and scan cost.
 * @module services/arxiv/find-passages.test
 */

import { describe, expect, it } from 'vitest';
import { findPassages } from '@/services/arxiv/find-passages.js';

describe('findPassages', () => {
  it.each<[string, string, number, number[]]>([
    ['İ🚀aaaa', 'aa', 0, [3, 4, 5]],
    ['İ🚀aaaa', 'aa', 2, [3, 4, 5]],
    ['.aXb.A.b', 'a.b', 0, [5]],
    ['.aXb.A.b', 'a.b', 6, []],
    ['a+[]()$?', '+[]()$?', 1, [1]],
    ['ΟΣ ος οσ', 'οσ', 0, [0, 3, 6]],
    ['aẞaßass', 'aß', 0, [0, 2]],
    ['İaıaIa', 'ia', 0, [4]],
    ['𐐀𐐨𐐀', '𐐨𐐨', 0, [0, 2]],
    ['𐐀𐐨𐐀', '𐐨𐐨', 1, [2]],
    ['abababaca', 'ababaca', 0, [2]],
    ['body', 'bo', 4, []],
    ['', 'bo', 0, []],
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
