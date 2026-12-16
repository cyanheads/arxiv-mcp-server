/**
 * @fileoverview Tests for reading a URL-encoded arXiv query as its plain form
 * (issue #144): every encoded form arXiv's API manual writes, the text each
 * rule leaves alone, and a cost linear in the query's length.
 * @module services/arxiv/mirror/url-encoding.test
 */

import { describe, expect, it } from 'vitest';
import { readUrlEncoding } from '@/services/arxiv/mirror/url-encoding.js';

describe('readUrlEncoding (issue #144)', () => {
  it.each([
    // The examples of https://info.arxiv.org/help/api/user-manual.html.
    ['all:electron+AND+all:proton', 'all:electron AND all:proton'],
    ['au:del_maestro+AND+ti:checkerboard', 'au:del_maestro AND ti:checkerboard'],
    ['au:del_maestro+ANDNOT+ti:checkerboard', 'au:del_maestro ANDNOT ti:checkerboard'],
    [
      'au:del_maestro+ANDNOT+%28ti:checkerboard+OR+ti:Pyrochlore%29',
      'au:del_maestro ANDNOT (ti:checkerboard OR ti:Pyrochlore)',
    ],
    [
      'au:del_maestro+AND+ti:%22quantum+criticality%22',
      'au:del_maestro AND ti:"quantum criticality"',
    ],
    [
      'au:del_maestro+AND+submittedDate:[202301010600+TO+202401010600]',
      'au:del_maestro AND submittedDate:[202301010600 TO 202401010600]',
    ],
  ])('reads the manual’s %s', (query, plain) => {
    expect(readUrlEncoding(query)).toBe(plain);
  });

  it.each([
    // Operators, at every boundary a term can end or start on.
    ['a+AND+NOT+b', 'a AND NOT b'],
    ['a+AND+NOTHING', 'a AND NOTHING'],
    ['a+OR+b+ANDNOT+c+AND+d', 'a OR b ANDNOT c AND d'],
    ['ti:"quantum computing"+AND+cat:quant-ph', 'ti:"quantum computing" AND cat:quant-ph'],
    ['(ti:a+OR+ti:b)+AND+(cat:cs.CL)', '(ti:a OR ti:b) AND (cat:cs.CL)'],
    ['cat:cs.CL+AND+"graph networks"', 'cat:cs.CL AND "graph networks"'],
    ['ti:C+++AND+cat:cs.PL', 'ti:C++ AND cat:cs.PL'],
    ['ti:graph+neural+AND+cat:cs.LG', 'ti:graph+neural AND cat:cs.LG'],
    ['a AND b+OR+c', 'a AND b OR c'],
    // One that joins nothing is text beside one that does.
    ['cat:cs.CL+AND+ti:a+AND+', 'cat:cs.CL AND ti:a+AND+'],
    ['cat:cs.LO+AND+ti:AND+OR+gates', 'cat:cs.LO AND ti:AND+OR+gates'],
    ['ti:a+AND+NOT ti:b', 'ti:a AND NOT ti:b'],
    ['ti:a+AND+ORACLE', 'ti:a AND ORACLE'],
    ['cat:cs.CL  +AND+ ti:a', 'cat:cs.CL   AND  ti:a'],
    // Groups, nested and mixed with plain parentheses.
    ['%28%28ti:a+OR+ti:b%29+AND+c%29', '((ti:a OR ti:b) AND c)'],
    ['(x OR %28ti:a+OR+ti:b%29) AND c', '(x OR (ti:a OR ti:b)) AND c'],
    ['ti:%28attention+OR+transformer%29', 'ti:(attention OR transformer)'],
    ['x ANDNOT %28a OR b%29', 'x ANDNOT (a OR b)'],
    ['%28cat:cs.CL+AND+doi:10.1/x%2896%29%29', '(cat:cs.CL AND doi:10.1/x%2896%29)'],
    // Phrases: a name's `+` matches no author as written.
    ['au:%22del+maestro%22', 'au:"del maestro"'],
    ['%22a+AND+b%22+AND+c', '"a AND b" AND c'],
    ['%28ti:%22a+b%22%29', '(ti:"a b")'],
    ['ti:%22graph+%28neural%29+nets%22', 'ti:"graph (neural) nets"'],
    ['ti:%22a b" AND c+OR+d', 'ti:"a b" AND c OR d'],
    ['%22%22+AND+a', '"" AND a'],
    // Date ranges in every form the lexer reads.
    ['submittedDate:[2023+TO+2024]', 'submittedDate:[2023 TO 2024]'],
    ['submittedDate:[2023+TO+*]', 'submittedDate:[2023 TO *]'],
    [
      'SUBMITTEDDATE:[+202301010000+to 202312310000+]',
      'SUBMITTEDDATE:[ 202301010000 to 202312310000 ]',
    ],
    [
      '%28lastUpdatedDate:[2023+TO+2024]+OR+a%29+AND+b',
      '(lastUpdatedDate:[2023 TO 2024] OR a) AND b',
    ],
  ])('reads %s as %s', (query, plain) => {
    expect(readUrlEncoding(query)).toBe(plain);
  });

  it.each([
    // Plain queries.
    'all:electron AND all:proton',
    'au:del_maestro ANDNOT (ti:checkerboard OR ti:Pyrochlore)',
    'submittedDate:[202301010600 TO 202401010600]',
    '  ti:graph  ',
    '',
    // A `+` that is no space: in a word, beside a word in another case, or on one side.
    'ti:C++ AND cat:cs.PL',
    'C++',
    'ti:graph+neural+networks',
    'ti:Al2O3+SiO2',
    'a+and+b',
    'a+And+b',
    'a+ANDNOTE+b',
    'a+AND b',
    'a AND+b',
    'a+AND',
    // An operator with nothing to join: arXiv reads each `+` as a separator and drops the word (issue #144).
    'ti:checkerboard+AND+',
    'a+AND+NOT+',
    'a+AND++',
    '(ti:a+OR+) AND b',
    'ti:a +OR+ ) b',
    // Nor with only another operator after it.
    'ti:checkerboard+AND+OR',
    'ti:checkerboard+AND+OR+',
    'ti:checkerboard+OR+AND cat:hep-lat',
    '(ti:a+AND+NOT) AND b',
    'ti:AND+OR+gates',
    'ti:NOT+AND+NOR',
    'OR+AND+gates',
    'ti:+AND+b',
    // Nor with nothing before it: the first matches 103,727 papers as written, and arXiv refuses an operator that opens a query.
    'logic (+OR+gates)',
    '+AND+gates',
    '  +AND+ti:a',
    'logic AND +OR+gates',
    // `TO` outside a complete range.
    'ti:path+TO+exascale',
    'ti:submittedDate:[2023+TO+2024]',
    'submittedDate:[2023+TO+2024',
    'submittedDate:[2023+AND+2024]',
    'Submitteddate:[2023+TO+2024]',
    'LASTUPDATEDDATE:[202301010000+TO+202401010000]',
    // Text the caller quoted, closed or not.
    'ti:"quantum+criticality"',
    '"a+AND+b"',
    'ti:sensor+"search+AND+rescue"',
    'foo:"submittedDate:[2023+TO+2024]"',
    '"%28a%29 %22b%22"',
    '"a+AND+b',
    // Escapes inside a word, or with nothing to close.
    'doi:10.1016/S0370-2693%2898%2900377-3',
    'doi:10.1016/0550-3213%2896%29',
    'ti:f%28x%29',
    'a%29',
    '(a%29) AND cat:cs.LG',
    'ti:12%22',
    'ti:%22quantum criticality',
    // Escapes arXiv's manual does not write.
    'ti:C%2B%2B',
    'ti:50%',
    '%',
    '%2',
  ])('leaves %j as written', (query) => {
    expect(readUrlEncoding(query)).toBe(query);
  });

  // A filter wraps the query in parentheses, and the tool says the echo can be replayed.
  it.each([
    'ti:f%28x%29',
    'ti:a b%29',
    'doi:10.1016/S0370-2693%2898%2900377-3',
    'ti:a+AND+',
    '+AND+gates',
    '%28ti:a+OR+ti:b%29',
    'ti:%22a+b%22',
  ])('reads the echo of %s beside a filter as it stands', (query) => {
    const echo = `(${readUrlEncoding(query)}) AND cat:cs.LG`;
    expect(readUrlEncoding(echo)).toBe(echo);
  });

  it('reads its own result as it stands', () => {
    const plain = readUrlEncoding('au:%22del+maestro%22+ANDNOT+%28ti:a+OR+ti:%22b+c%22%29');
    expect(plain).toBe('au:"del maestro" ANDNOT (ti:a OR ti:"b c")');
    expect(readUrlEncoding(plain)).toBe(plain);
  });
});

// The bounds are thread CPU, so no wall-clock timeout applies.
describe('readUrlEncoding — linear on caller-sized input (issue #144)', { timeout: 0 }, () => {
  /** CPU ms one read takes: the least of three samples of 10 ms or more. */
  const cpuMs = (input: string): number => {
    let best = Number.POSITIVE_INFINITY;
    for (let sample = 0; sample < 3; sample++) {
      const start = process.threadCpuUsage();
      let runs = 0;
      let usedMs = 0;
      do {
        readUrlEncoding(input);
        runs++;
        const used = process.threadCpuUsage(start);
        usedMs = (used.user + used.system) / 1000;
      } while (usedMs < 10);
      best = Math.min(best, usedMs / runs);
    }
    return best;
  };

  it.each<[string, (n: number) => string]>([
    ['one long run of plus signs', (n) => '+'.repeat(n)],
    ['operators throughout', (n) => 'a+AND+NOT+'.repeat(n / 10)],
    ['operators cut short', (n) => '+AND'.repeat(n / 4)],
    ['operators alone', (n) => 'OR+'.repeat(n / 3)],
    ['operators with nothing before them', (n) => '(+OR+a) '.repeat(n / 8)],
    ['one operator before a run of plus signs', (n) => `a+AND+${'+'.repeat(n)}b`],
    ['operators in pairs', (n) => 'a+AND+OR '.repeat(n / 9)],
    ['operators before a long gap', (n) => `${'a+AND+'.repeat(n / 12)}${' '.repeat(n / 2)})`],
    ['date range openers with no close', (n) => 'submittedDate:['.repeat(n / 15)],
    ['one date range with no close', (n) => `submittedDate:[${'7+'.repeat(n / 2)}`],
    ['one date range of plus signs', (n) => `submittedDate:[2023${'+'.repeat(n)}TO+2024]`],
    ['complete date ranges', (n) => 'submittedDate:[2023+TO+2024] '.repeat(n / 29)],
    ['brackets that are no range', (n) => 'submittedDate:[a+b] '.repeat(n / 20)],
    ['one escaped quote with no close', (n) => `%22${'a+'.repeat(n / 2)}`],
    ['escaped quotes inside words', (n) => 'a%22'.repeat(n / 4)],
    ['escaped phrases', (n) => '%22a+b%22 '.repeat(n / 10)],
    ['one quote with no close', (n) => `"${'a+'.repeat(n / 2)}`],
    ['escaped openers with no closer', (n) => '%28'.repeat(n / 3)],
    ['escaped openers inside one word', (n) => `a${'%28'.repeat(n / 3)}`],
    ['nested escaped groups', (n) => `${'%28'.repeat(n / 6)}a${'%29'.repeat(n / 6)}`],
    ['a long digit run', (n) => '7'.repeat(n)],
    ['a long line ending in a break', (n) => `${'§1 x'.repeat(n / 4)}\ny`],
    ['breaks throughout', (n) => '  \r\n'.repeat(n / 4)],
  ])('stays linear for %s from 5k to 320k characters', (_shape, build) => {
    for (let size = 5_000; size < 320_000; size *= 2) {
      // Each size meets its bound before the next runs.
      const ms = cpuMs(build(size));
      expect(ms, `${size} characters took ${ms.toFixed(3)} ms`).toBeLessThan(5 + size / 400);
    }
    const growth = Math.min(
      ...Array.from({ length: 3 }, () => cpuMs(build(320_000)) / cpuMs(build(5_000))),
    );
    expect(growth).toBeLessThan(256);
  });
});
