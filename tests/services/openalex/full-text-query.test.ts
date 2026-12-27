/**
 * @fileoverview The full-text query rules (#163), tabled at their own seam: what each input is sent
 * as, what is refused before any request, and which terms lose a symbol that carries meaning.
 * @module services/openalex/full-text-query.test
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { describe, expect, it } from 'vitest';
import { readFullTextQuery } from '@/services/openalex/full-text-query.js';

const sent = (raw: string): string => readFullTextQuery(raw).query;

/** The message `raw` is refused with; anything but an `invalid_query` refusal fails the test. */
function refusal(raw: string): string {
  try {
    const { query } = readFullTextQuery(raw);
    throw new Error(`Not refused; would send ${query}`);
  } catch (err) {
    if (!(err instanceof McpError)) throw err;
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data).toEqual({ reason: 'invalid_query' });
    return err.message;
  }
}

describe('readFullTextQuery — sent as written', () => {
  it.each([
    ['one word', 'healpy'],
    ['side-by-side words', 'neural radiance'],
    ['a phrase', '"ModelNet40-C"'],
    ['a phrase in a longer query', 'the "neural radiance" field'],
    ['uppercase operators and groups', '(healpy OR astropy) AND numpy NOT scipy'],
    ['lowercase operator words', 'healpy and astropy'],
    ['an apostrophe inside a word', "Alzheimer's"],
    ['an underscore', 'probe_torch'],
    ['CJK text', '\u6df1\u5ea6\u5b66\u4e60'],
    ['an accent', 'Schr\u00f6dinger'],
    ['punctuation at the end of a word', 'healpy, astropy; numpy.'],
    ['a colon before a space', 'healpy: a package for all: a study'],
    ['a `!` anywhere but the start', 'healpy !astropy'],
    ['a wildcard', 'healp*'],
    ['a wildcard in a joined name', 'covid-19*'],
    ['a one-character wildcard', 'wom?n'],
    ['a fuzzy term', 'healpy~1'],
    ['a proximity search', '"neural fields"~5'],
    ['a wildcard OpenAlex will refuse with its own message', 'he*'],
    ['a stray closing parenthesis', 'healpy)'],
    ['an unclosed group', '(healpy OR astropy'],
    ['an operator with nothing after it', 'healpy AND'],
    ['an operator written against a group', 'healpy NOT(astropy)'],
    ['a prefix in another case, which is text to arXiv too', 'Ti:sapphire'.replaceAll(':', ': ')],
    ['a field prefix inside quotes', '"cat:cs.LG"'],
    ['a quoted operator', '"AND"'],
  ])('%s', (_case, query) => {
    expect(sent(query)).toBe(query);
  });
});

describe('readFullTextQuery — a bare name joined by punctuation is quoted', () => {
  it.each([
    ['ModelNet40-C', '"ModelNet40-C"'],
    ['facebook/bart-large', '"facebook/bart-large"'],
    ['healpy,type:book', '"healpy,type:book"'],
    ['AT&T', '"AT&T"'],
    ['3.14', '"3.14"'],
    ['v1.2.3', '"v1.2.3"'],
    ['arXiv:1706.03762', '"arXiv:1706.03762"'],
    ['Ti:sapphire', '"Ti:sapphire"'],
    ['10.48550/arXiv.1706.03762', '"10.48550/arXiv.1706.03762"'],
    ['10.1016/S0370-2693(98)00377-3', '"10.1016/S0370-2693(98)00377-3"'],
    ['https://github.com/healpy/healpy', '"https://github.com/healpy/healpy"'],
    ["Sunyaev-Zel'dovich effect", '"Sunyaev-Zel\'dovich" effect'],
    ['\u03b1-synuclein', '"\u03b1-synuclein"'],
    // A vowel sign ends the word before the hyphen and the word after it.
    [
      '\u0939\u093f\u0928\u094d\u0926\u0940-\u092d\u093e\u0937\u093e',
      '"\u0939\u093f\u0928\u094d\u0926\u0940-\u092d\u093e\u0937\u093e"',
    ],
    ['(ModelNet40-C, ShapeNet)', '("ModelNet40-C" ShapeNet)'],
    ['ModelNet40-C OR ModelNet40', '"ModelNet40-C" OR ModelNet40'],
    // Parentheses that belong to a name, against ones that group.
    ['f(R) gravity', '"f(R)" gravity'],
    ['(SU(3) OR SU(2)) AND QCD', '("SU(3)" OR "SU(2)") AND QCD'],
    ['\u{1D453}(\u{1D445})', '"\u{1D453}(\u{1D445})"'],
    // Phrases that touch are set apart: `""` between them matches every paper.
    ['facebook/bart"large model"', '"facebook/bart" "large model"'],
    ['"large model"facebook/bart', '"large model" "facebook/bart"'],
    ['"a b""c d"', '"a b" "c d"'],
  ])('%s', (raw, query) => {
    expect(sent(raw)).toBe(query);
  });
});

describe('readFullTextQuery — rewritten', () => {
  it.each([
    ['healpy ANDNOT astropy', 'healpy NOT astropy'],
    ['healpy ANDNOT(astropy OR numpy)', 'healpy NOT(astropy OR numpy)'],
    ['healpy|astropy', 'healpy astropy'],
    ['"healpy|astropy"', '"healpy astropy"'],
    ['!healpy', 'healpy'],
    ['| ! healpy', 'healpy'],
    ['!"neural radiance"', '"neural radiance"'],
    ['  healpy\n', 'healpy'],
    // Read as arxiv_search_papers reads them.
    ['healpy+AND+astropy', 'healpy AND astropy'],
    ['%22neural+radiance%22', '"neural radiance"'],
    ['e\u{FB03}cient', 'efficient'],
    ['Parkinson\u2019s', "Parkinson's"],
    ['e\u0301tale', '\u00e9tale'],
  ])('%s', (raw, query) => {
    expect(sent(raw)).toBe(query);
  });

  it.each([
    ['\u201C', '\u201D'],
    ['\u201E', '\u201F'],
    ['\u00AB', '\u00BB'],
    ['\uFF02', '\uFF02'],
    ['\u301D', '\u301E'],
    ['\u301D', '\u301F'],
  ])('reads %sneural radiance%s as a phrase', (open, close) => {
    expect(sent(`${open}neural radiance${close} field`)).toBe('"neural radiance" field');
  });

  it('keeps a phrase whole around the typographic quotes inside it', () => {
    expect(sent('"the \u201Chealpy\u201D package"')).toBe('"the  healpy  package"');
  });
});

describe('readFullTextQuery — refused', () => {
  it.each([
    '"healpy astropy',
    'healpy astropy"',
    '27" display',
    '\u201Cneural radiance',
    '27\u201D display',
    '"a b" c"',
  ])('an unclosed quote: %s', (raw) => {
    expect(refusal(raw)).toContain('unclosed double quote');
  });

  it.each(['""', 'healpy ""', '"..."', '"*"', '\u201C\u201D'])(
    'a phrase with nothing to search for: %s',
    (raw) => {
      expect(refusal(raw)).toContain('quoted phrase with no letter or digit');
    },
  );

  it.each(['', '   ', '...', '---', '*', '\u{1F600}', '!', '|'])(
    'no letter or digit: %j',
    (raw) => {
      expect(refusal(raw)).toContain('no letter or digit to search for');
    },
  );

  it.each(['AND', 'AND OR', '(NOT)', 'ANDNOT'])('only operators: %s', (raw) => {
    expect(refusal(raw)).toContain('only the operators AND, OR, and NOT');
  });

  it.each([
    ['healpy AND cat:astro-ph.CO', 'cat:'],
    ['ti:attention', 'ti:'],
    ['au:"geoffrey hinton"', 'au:'],
    ['(abs:healpy OR co:healpy)', 'abs:'],
    ['co:accepted', 'co:'],
    ['jr:Nature', 'jr:'],
    ['all:healpy', 'all:'],
    ['rn:CERN', 'rn:'],
    ['doi:10.1103/PhysRev.47.777', 'doi:'],
    ['ti:(attention OR transformer)', 'ti:'],
    ['healpy+AND+cat:cs.LG', 'cat:'],
    ['healpy -cat:cs.LG', 'cat:'],
    ['"healpy"cat:cs.LG', 'cat:'],
    ['submittedDate:[202001010000 TO 202101010000]', 'submittedDate:'],
    ['LASTUPDATEDDATE:[202001010000 TO 202101010000]', 'LASTUPDATEDDATE:'],
  ])('an arXiv field prefix: %s', (raw, prefix) => {
    const message = refusal(raw);
    expect(message).toContain(`'${prefix}' is an arXiv field prefix`);
    expect(message).toContain('arxiv_search_papers');
  });
});

describe('readFullTextQuery — terms searched without their symbols', () => {
  it.each([
    ['C++', [{ term: 'C++', searched: 'C' }]],
    ['C#', [{ term: 'C#', searched: 'C' }]],
    [
      '(F# OR C++, OR .NET) AND compiler',
      [
        { term: 'F#', searched: 'F' },
        { term: 'C++', searched: 'C' },
        { term: '.NET', searched: 'NET' },
      ],
    ],
    ['"C++ templates" C++', [{ term: 'C++', searched: 'C' }]],
    ['C++11', [{ term: 'C++11', searched: 'C 11' }]],
    ['PointNet++: sampling', [{ term: 'PointNet++', searched: 'PointNet' }]],
    ['Na+ channel', [{ term: 'Na+', searched: 'Na' }]],
    // Sent as "C/C", without the symbols that end the name.
    ['C/C++ library', [{ term: 'C/C++', searched: 'C C' }]],
    // The symbol joins two names, stands alone, or is no symbol at all.
    ['p+p collisions', []],
    ['a + b # c', []],
    ['ModelNet40-C', []],
    ['foo().bar', []],
    ['healpy... numpy.', []],
  ])('%s', (raw, symbolTerms) => {
    expect(readFullTextQuery(raw).symbolTerms).toEqual(symbolTerms);
  });
});

describe('readFullTextQuery — a one-word query that ends in a wildcard ?', () => {
  it.each([
    ['healpy?', 'healpy?'],
    ['"healpy?"', '"healpy?"'],
    ['(healpy?)', '(healpy?)'],
    ['https://github.com/healpy?', 'https://github.com/healpy?'],
    // In a longer query OpenAlex reads it as a question mark and drops it.
    ['is attention all you need?', undefined],
    ['(healpy? OR astropy?) healpy?', undefined],
    ['"is attention all you need?"', undefined],
    ['healpy ?', undefined],
    // Inside a word it is a wildcard somebody typed.
    ['wom?n', undefined],
    ['healpy', undefined],
  ])('%s', (raw, wildcardWord) => {
    expect(readFullTextQuery(raw).wildcardWord).toBe(wildcardWord);
  });
});

describe('readFullTextQuery — words that look like operators', () => {
  it.each([
    ['healpy -astropy', ['-astropy']],
    ['healpy !astropy', ['!astropy']],
    ['healpy -"neural radiance"', ['-"neural radiance"']],
    ['jax or pytorch', ['or']],
    ['jax Or pytorch or numpy', ['Or', 'or']],
    ['healpy not astropy', ['not']],
    ['(healpy or astropy) numpy', ['or']],
    // Side-by-side words are joined by AND, so a lower-case one changes nothing.
    ['healpy and astropy', []],
    ['healpy OR astropy NOT numpy', []],
    ['"to be or not to be"', []],
    ['"healpy -astropy"', []],
    ['dark matter - a review', []],
    ['brighter than -17 mag', []],
    ['ModelNet40-C', []],
    ['!healpy', []],
  ])('%s', (raw, plainWords) => {
    expect(readFullTextQuery(raw).plainWords).toEqual(plainWords);
  });
});

/** Least thread CPU per call over a batch, in microseconds. */
function readCost(query: string): number {
  const start = process.threadCpuUsage();
  let calls = 0;
  for (;;) {
    try {
      readFullTextQuery(query);
    } catch (err) {
      if (!(err instanceof McpError)) throw err;
    }
    calls++;
    const { user, system } = process.threadCpuUsage(start);
    if (user + system >= 2000) return (user + system) / calls;
  }
}

describe('readFullTextQuery cost', { timeout: 0 }, () => {
  it.each<[string, (size: number) => string]>([
    ['words', (n) => 'healpy '.repeat(n / 7)],
    ['one long joined name', (n) => 'a-'.repeat(n / 2)],
    ['one long digit run', (n) => '1'.repeat(n)],
    ['punctuation after a letter', (n) => `a${'.'.repeat(n)}b`],
    ['punctuation before a letter', (n) => `${'.'.repeat(n)}a`],
    ['opening parentheses', (n) => '('.repeat(n)],
    ['closing parentheses', (n) => `a${')'.repeat(n)}`],
    ['nested parentheses in a name', (n) => `a${'('.repeat(n / 2)}${')'.repeat(n / 2)}`],
    ['pairs in one name', (n) => 'a(b)'.repeat(n / 4)],
    ['empty pairs', (n) => 'a()'.repeat(n / 3)],
    ['quotes', (n) => '"a"'.repeat(n / 3)],
    ['typographic quotes in a phrase', (n) => `"a${'\u201C'.repeat(n)}"`],
    ['leading bangs', (n) => '! '.repeat(n / 2)],
    ['prefixes with no value', (n) => 'cat: '.repeat(n / 5)],
    ['symbols', (n) => `a${'+'.repeat(n)} `],
    ['terms with symbols', (n) => 'a++ '.repeat(n / 4)],
    ['words marked with a minus', (n) => '-a '.repeat(n / 3)],
    ['one long run of minus signs', (n) => `a ${'-'.repeat(n)}a`],
    ['question marks before a letter', (n) => `a${'?'.repeat(n)}b`],
    ['a final break', (n) => `${'a-b '.repeat(n / 4)}\ny`],
    ['breaks throughout', (n) => 'a \r\n'.repeat(n / 4)],
  ])('stays linear with %s', (_shape, make) => {
    const small = make(5000);
    for (let size = 5000; size <= 320_000; size *= 2) {
      const input = make(size);
      let least = Infinity;
      let growth = Infinity;
      for (let trial = 0; trial < 3; trial++) {
        const baseline = readCost(small);
        const cost = readCost(input);
        least = Math.min(least, cost);
        growth = Math.min(growth, cost / baseline);
      }
      expect(least, `${size} UTF-16 units`).toBeLessThan(10_000 + size * 4);
      if (size === 320_000) expect(growth).toBeLessThan(256);
    }
  });
});
