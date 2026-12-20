/**
 * @fileoverview Tests for the arXiv → FTS5 query translator including
 * field prefixes, boolean operators, phrase quoting, category-subtree
 * expansion via the bundled taxonomy, `submittedDate:` window extraction
 * (issue #27), parenthesis-boundary adjacency (issue #13), `cat:`
 * extraction cleanup inside parens (issue #14), the live-path `cat:` rewrite
 * (issue #36), and the `co:` / `jr:` column routing schema v3 makes possible
 * (issue #37), and arXiv's own grammar — adjacency as `OR`, one right-grouped
 * precedence, case-sensitive operators, and the queries that go live (issue
 * #82) — all verified against a real in-memory FTS5 index, the last also by a
 * randomized differential against an independent evaluator of that grammar.
 * @module services/arxiv/mirror/query.test
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  categorySearchTerm,
  categorySubtree,
  SEARCHABLE_CATEGORY_CODES,
} from '@/services/arxiv/categories.js';
import {
  dateRangeOperands,
  expandCategoryOperands,
  foldCategoryOperands,
  leadingWildcard,
  type MirrorQuery,
  translateQuery,
  wordlessOperands,
} from '@/services/arxiv/mirror/query.js';
import { MirrorStore } from '@/services/arxiv/mirror/store.js';
import type { ArxivRawRecord } from '@/services/arxiv/mirror/types.js';
import { SHIELD, shielded } from '../../../helpers/author-shield.js';

/** What the author fold writes for `-` (U+E000, invisible), so a hyphenated name is one word (#106). */
const PUA_HYPHEN = String.fromCharCode(0xe000);

/**
 * The expansion `all:` emits — one disjunct per indexed FTS column, `authors`
 * holding the value as the author fold spells it (`author`, when that differs),
 * shielded from the stemmer (#112). Spelled out literally once, in the
 * `expands all:` case below; every other assertion uses this so it keeps
 * testing operator/paren structure rather than the column list.
 */
const allCols = (v: string, author = v): string =>
  `(title:"${v}" OR authors:"${shielded(author)}" OR abstract:"${v}" OR comment:"${v}" OR journal_ref:"${v}")`;

/** An `au:` operand whose value the author fold spells `folded`, shielded from the stemmer (#112). */
const au = (folded: string): string => `authors:"${shielded(folded)}"`;

/**
 * An unprefixed term the author fold changes beyond its case: the four other
 * columns match `v` as written and the authors arm `folded`, shielded. The
 * shield changes every value holding one of `s d g y l i r n m e c t u`, so
 * only a term with none of them (`"a"`, `"b"`) still emits as written (#112).
 */
const split = (v: string, folded = v.toLowerCase()): string =>
  `({title abstract comment journal_ref}:"${v}" OR ${au(folded)})`;

/** Words AND-ed inside one FTS column filter, a single word bare. */
const ftsAnd = (words: readonly string[]): string =>
  words.length === 1 ? `"${words[0]}"` : `(${words.map((w) => `"${w}"`).join(' AND ')})`;

/**
 * What an unquoted `all:` or unprefixed value split into parts emits: each
 * column ANDs the parts within itself and the columns are OR-ed, `authors`
 * holding the parts of the folded value (issue #113), each shielded from the
 * stemmer (#112).
 */
const perColumn = (parts: readonly string[], author: readonly string[]): string => {
  const terms = ftsAnd(parts);
  return `(title:${terms} OR authors:${ftsAnd(author.map(shielded))} OR abstract:${terms} OR comment:${terms} OR journal_ref:${terms})`;
};

/** The mirror's translation of `query`, failing the test when the query goes live instead. */
function mirrored(query: string): MirrorQuery {
  const translated = translateQuery(query);
  if (translated.route === 'live') {
    throw new Error(`${query} routes live (${translated.reason}), expected the mirror`);
  }
  return translated;
}

describe('translateQuery', () => {
  it('passes a bare word through as a quoted FTS term, its authors arm shielded (#112)', () => {
    const { matchExpr, categoryGroups } = mirrored('hello');
    expect(matchExpr).toBe(split('hello'));
    // A word holding no shielded letter still emits as written.
    expect(mirrored('bob').matchExpr).toBe('"bob"');
    expect(categoryGroups).toEqual([]);
  });

  it('maps field prefixes to FTS columns', () => {
    expect(mirrored('ti:transformer').matchExpr).toBe('title:"transformer"');
    expect(mirrored('au:knuth').matchExpr).toBe(au('knuth'));
    expect(mirrored('abs:dynamics').matchExpr).toBe('abstract:"dynamics"');
    // co: and jr: are documented prefixes that used to fall through to bare-token
    // handling and match nothing (#37).
    expect(mirrored('co:ICML').matchExpr).toBe('comment:"ICML"');
    expect(mirrored('jr:Nature').matchExpr).toBe('journal_ref:"Nature"');
  });

  it('keeps a quoted co:/jr: value one phrase instead of splintering it', () => {
    // The old bare-token path produced `"co:""12" "pages"""` — three tokens,
    // none of them the phrase the caller asked for.
    expect(mirrored('co:"12 pages"').matchExpr).toBe('comment:"12 pages"');
    expect(mirrored('jr:"Nature Physics 17"').matchExpr).toBe('journal_ref:"Nature Physics 17"');
  });

  it('leaves an unrecognized prefix as a bare term rather than inventing a column', () => {
    // Unknown prefixes still reach FTS as literal text, so adding co:/jr: to the
    // field map cannot have changed the meaning of any other `word:value` input.
    expect(mirrored('ref:10.1000').matchExpr).toBe(split('ref:10.1000'));
    // A `/` splits it as it splits any unprefixed term (#113).
    expect(mirrored('ref:10.1000/xyz').matchExpr).toBe(
      perColumn(['ref:10.1000', 'xyz'], ['ref:10.1000', 'xyz']),
    );
    // A prefix named like an Object.prototype member is no field either.
    expect(mirrored('constructor:x').matchExpr).toBe(split('constructor:x'));
    expect(mirrored('ti:a AND Constructor:x').matchExpr).toBe(
      `title:"a" AND ${split('Constructor:x')}`,
    );
  });

  it('expands all: across every indexed FTS column', () => {
    // co:/jr: are documented prefixes, so `all:` has to reach comment and
    // journal_ref too or the mirror answers a narrower question than the live
    // API does for the same input (#37).
    const { matchExpr } = mirrored('all:dark');
    expect(matchExpr).toBe(
      `(title:"dark" OR authors:"d${SHIELD}ar${SHIELD}k" OR abstract:"dark" OR comment:"dark" OR journal_ref:"dark")`,
    );
  });

  it('translates boolean operators including ANDNOT → NOT', () => {
    expect(mirrored('a AND b').matchExpr).toBe('"a" AND "b"');
    expect(mirrored('a OR b').matchExpr).toBe('"a" OR "b"');
    expect(mirrored('a ANDNOT b').matchExpr).toBe('"a" NOT "b"');
  });

  it('preserves quoted phrases as single FTS tokens', () => {
    const { matchExpr } = mirrored('ti:"deep learning"');
    expect(matchExpr).toBe('title:"deep learning"');
  });

  it('extracts cat: operands as structured filters and removes them from the FTS expression', () => {
    const { matchExpr, categoryGroups } = mirrored('transformer AND cat:cs.LG');
    expect(matchExpr).toBe(split('transformer'));
    expect(categoryGroups).toEqual([['cs.LG']]);
  });

  it('expands archive-level cat:cs to the bare code plus every cs.* code', () => {
    const { matchExpr, categoryGroups } = mirrored('attention AND cat:cs');
    expect(matchExpr).toBe(split('attention'));
    expect(categoryGroups).toHaveLength(1);
    const [codes = []] = categoryGroups;
    expect(codes.length).toBeGreaterThan(10);
    expect(codes).toContain('cs.LG');
    expect(codes).toContain('cs.AI');
    // The bare archive code carries legacy flat papers filed before the archive
    // was subdivided; dropping it makes the mirror narrower than live (#32).
    expect(codes).toContain('cs');
    // cs.NA and cs.SY are aliases: their canonical codes stand in for them (#99).
    expect(codes.filter((c) => c !== 'cs' && !c.startsWith('cs.'))).toEqual(['math.NA', 'eess.SY']);
  });

  it('drops dangling boolean operators when cat: is the sole non-operator term', () => {
    const { matchExpr, categoryGroups } = mirrored('cat:cs.LG');
    expect(matchExpr).toBeUndefined();
    expect(categoryGroups).toEqual([['cs.LG']]);
  });

  it('routes an empty query live rather than matching every paper (#82)', () => {
    expect(translateQuery('')).toEqual({ route: 'live', reason: 'empty_query' });
  });

  it('escapes embedded quotes by doubling them', () => {
    const { matchExpr } = mirrored('ti:foo"bar');
    expect(matchExpr).toBe('title:"foo""bar"');
  });

  it('honors parentheses for grouping', () => {
    const { matchExpr } = mirrored('(a OR b) AND c');
    expect(matchExpr).toBe(`("a" OR "b") AND ${split('c')}`);
  });
});

describe('translateQuery — adjacency joins with OR, never an implicit FTS5 join (issues #13, #82)', () => {
  // arXiv joins operands with no operator between them with OR (it echoes
  // `ti:quantum ti:graph` as `ti:quantum OR ti:graph`). The emitted expression
  // spells every join out, so FTS5's implicit AND — valid only between bare
  // phrases (#13) — never reaches it.
  it('joins a bare term and an all: expansion with OR', () => {
    expect(mirrored('language all:automated').matchExpr).toBe(
      `${split('language')} OR ${allCols('automated')}`,
    );
  });

  it('joins an all: expansion and a trailing bare term with OR', () => {
    expect(mirrored('all:dark matter').matchExpr).toBe(`${allCols('dark')} OR ${split('matter')}`);
  });

  it('groups a run of adjacent operands to the right', () => {
    expect(mirrored('all:language "language" all:automated').matchExpr).toBe(
      `${allCols('language')} OR (${split('language')} OR ${allCols('automated')})`,
    );
  });

  it('joins two user-parenthesized groups with OR', () => {
    expect(mirrored('(fig) (bar)').matchExpr).toBe(`(${split('fig')}) OR (${split('bar')})`);
  });

  it('joins a bare term and a user-parenthesized all: group with OR', () => {
    expect(mirrored('bar (all:fig)').matchExpr).toBe(`${split('bar')} OR (${allCols('fig')})`);
  });

  it('joins bare phrases with OR', () => {
    expect(mirrored('fig bar').matchExpr).toBe(`${split('fig')} OR ${split('bar')}`);
  });

  it('joins column qualifiers and phrases with OR', () => {
    expect(mirrored('ti:fig bar').matchExpr).toBe(`title:"fig" OR ${split('bar')}`);
    expect(mirrored('fig ti:bar').matchExpr).toBe(`${split('fig')} OR title:"bar"`);
  });

  it('preserves explicit operators without doubling them up', () => {
    expect(mirrored('a AND (b OR c)').matchExpr).toBe(`"a" AND ("b" OR ${split('c')})`);
    expect(mirrored('(a OR b) AND c').matchExpr).toBe(`("a" OR "b") AND ${split('c')}`);
    expect(mirrored('a ANDNOT (b OR c)').matchExpr).toBe(`"a" NOT ("b" OR ${split('c')})`);
  });

  it('joins consecutive all: expansions with OR', () => {
    expect(mirrored('all:fig all:bar').matchExpr).toBe(`${allCols('fig')} OR ${allCols('bar')}`);
  });

  it('joins across literal-paren ↔ all: boundaries in both directions with OR', () => {
    expect(mirrored('(a) all:b').matchExpr).toBe(`("a") OR ${allCols('b')}`);
    expect(mirrored('all:b (a)').matchExpr).toBe(`${allCols('b')} OR ("a")`);
  });

  it('does NOT insert AND when an explicit operator already bridges a paren boundary', () => {
    expect(mirrored('attention OR all:transformer').matchExpr).toBe(
      `${split('attention')} OR ${allCols('transformer')}`,
    );
    expect(mirrored('a ANDNOT all:b').matchExpr).toBe(`"a" NOT ${allCols('b')}`);
  });
});

describe('translateQuery — cat: extraction cleanup (issue #14)', () => {
  // -------------------------------------------------------------------------
  // The six failing shapes from the issue's table.
  // -------------------------------------------------------------------------

  it('routes (cat OR term) live: the OR cannot become a filter beside the match (#65)', () => {
    expect(translateQuery('(cat:cs.LG OR term)')).toEqual({
      route: 'live',
      reason: 'filter_not_conjunct',
    });
  });

  it('routes (term OR cat) live: the OR cannot become a filter beside the match (#65)', () => {
    expect(translateQuery('(term OR cat:cs.LG)')).toEqual({
      route: 'live',
      reason: 'filter_not_conjunct',
    });
  });

  it('drops dangling AND when cat: opens a parenthesized group', () => {
    const { matchExpr, categoryGroups } = mirrored('(cat:cs.LG AND term)');
    expect(matchExpr).toBe(`(${split('term')})`);
    expect(categoryGroups).toEqual([['cs.LG']]);
  });

  it('collapses an empty group to no matchExpr when cat: was the sole operand', () => {
    const { matchExpr, categoryGroups } = mirrored('(cat:cs.LG)');
    expect(matchExpr).toBeUndefined();
    expect(categoryGroups).toEqual([['cs.LG']]);
  });

  it('collapses to no matchExpr when every operand in a group is cat:', () => {
    const { matchExpr, categoryGroups } = mirrored('(cat:cs.LG OR cat:cs.AI)');
    expect(matchExpr).toBeUndefined();
    expect(categoryGroups.map((group) => group.sort())).toEqual([['cs.AI', 'cs.LG']]);
  });

  it('routes (cat OR cat OR term) live: the term is OR-ed with the categories (#65)', () => {
    expect(translateQuery('(cat:cs.LG OR cat:cs.AI OR term)')).toEqual({
      route: 'live',
      reason: 'filter_not_conjunct',
    });
  });

  // -------------------------------------------------------------------------
  // Broader cleanup scenarios — cleanup must handle every operator/paren
  // boundary, not just the shapes in the issue table.
  // -------------------------------------------------------------------------

  it('joins surviving operands when cat: sits between two terms at top level', () => {
    expect(mirrored('a AND cat:cs.LG AND b').matchExpr).toBe('"a" AND "b"');
  });

  it('drops a leading operator when cat: was the first token at top level', () => {
    const { matchExpr, categoryGroups } = mirrored('cat:cs.LG AND a');
    expect(matchExpr).toBe('"a"');
    expect(categoryGroups).toEqual([['cs.LG']]);
  });

  it('drops a trailing operator when cat: was the last token at top level', () => {
    const { matchExpr, categoryGroups } = mirrored('a AND cat:cs.LG');
    expect(matchExpr).toBe('"a"');
    expect(categoryGroups).toEqual([['cs.LG']]);
  });

  it('removes an emptied group from the middle of a larger expression', () => {
    expect(mirrored('term AND (cat:cs.LG)').matchExpr).toBe(split('term'));
    expect(mirrored('(cat:cs.LG) AND term').matchExpr).toBe(split('term'));
  });

  it('handles nested groups where the inner group empties out', () => {
    expect(mirrored('(a AND (cat:cs.LG))').matchExpr).toBe('("a")');
  });

  it('routes a AND cat OR b live: the cat: sits under the OR (#65)', () => {
    // arXiv reads it as (a AND cat:cs.LG) OR b; no category filter expresses that.
    expect(translateQuery('a AND cat:cs.LG OR b')).toEqual({
      route: 'live',
      reason: 'filter_not_conjunct',
    });
  });

  it('routes (a OR cat OR b) live: the cat: is one disjunct among terms (#65)', () => {
    expect(translateQuery('(a OR cat:cs.LG OR b)')).toEqual({
      route: 'live',
      reason: 'filter_not_conjunct',
    });
  });

  it('keeps two AND-ed cat: operands as two groups, intersected, when matchExpr collapses (#65)', () => {
    const { matchExpr, categoryGroups } = mirrored('(cat:cs.LG AND cat:cs.AI)');
    expect(matchExpr).toBeUndefined();
    expect(categoryGroups).toEqual([['cs.LG'], ['cs.AI']]);
  });

  it('routes (term OR cat:cs) live: an archive subtree OR-ed with a term (#65)', () => {
    expect(translateQuery('(term OR cat:cs)')).toEqual({
      route: 'live',
      reason: 'filter_not_conjunct',
    });
  });

  it('does not regress non-cat parenthesized queries', () => {
    expect(mirrored('(a OR b)').matchExpr).toBe('("a" OR "b")');
    expect(mirrored('(a AND b) OR c').matchExpr).toBe(`("a" AND "b") OR ${split('c')}`);
  });

  it('does not insert AND across a cleanup-emptied paren boundary', () => {
    // After cleanup the trailing `()` is gone — issue #13's adjacency
    // pass must not re-inject an AND between `"term"` and nothing.
    expect(mirrored('term AND (cat:cs.LG)').matchExpr).toBe(split('term'));
  });

  it('routes cat: OR-ed with an all: expansion inside parens live (#65)', () => {
    expect(translateQuery('(all:dark OR cat:cs.LG)')).toEqual({
      route: 'live',
      reason: 'filter_not_conjunct',
    });
  });

  it('handles cat: as the sole operand alongside an all: expansion', () => {
    const { matchExpr, categoryGroups } = mirrored('all:dark AND cat:cs.LG');
    expect(matchExpr).toBe(allCols('dark'));
    expect(categoryGroups).toEqual([['cs.LG']]);
  });

  it('routes cat: OR-ed with a phrase inside parens live (#65)', () => {
    expect(translateQuery('(cat:cs.LG OR "deep learning")')).toEqual({
      route: 'live',
      reason: 'filter_not_conjunct',
    });
  });

  it('handles a single cat: at top level with no other tokens', () => {
    const { matchExpr, categoryGroups } = mirrored('cat:cs.LG');
    expect(matchExpr).toBeUndefined();
    expect(categoryGroups).toEqual([['cs.LG']]);
  });

  it('handles multiple consecutive cat: at top level with no other tokens', () => {
    const { matchExpr, categoryGroups } = mirrored('cat:cs.LG OR cat:cs.AI OR cat:cs.CL');
    expect(matchExpr).toBeUndefined();
    expect(categoryGroups.map((group) => group.sort())).toEqual([['cs.AI', 'cs.CL', 'cs.LG']]);
  });
});

describe('translateQuery — operators around cat: and submittedDate: operands (issue #65)', () => {
  const live = (reason: string) => ({ route: 'live', reason });
  const window2020 = 'submittedDate:[202001010000 TO 202101010000]';
  const window2022 = 'submittedDate:[202201010000 TO 202301010000]';

  it('gives each lifted cat: conjunct its own group, so the codes intersect', () => {
    expect(mirrored('cat:cs.LG AND cat:math.AG').categoryGroups).toEqual([['cs.LG'], ['math.AG']]);
    // Adjacency is OR (#82): one group, so the codes unite.
    expect(mirrored('cat:cs.LG cat:math.AG').categoryGroups).toEqual([['cs.LG', 'math.AG']]);
  });

  it('lifts an OR-ed set of cat: operands beside a term as one category group', () => {
    const { matchExpr, categoryGroups } = mirrored('(cat:cs.LG OR cat:cs.AI) AND transformer');
    expect(matchExpr).toBe(split('transformer'));
    expect(categoryGroups).toEqual([['cs.LG', 'cs.AI']]);
  });

  it('reads the echoed form of a query cat: beside the category parameter as two groups', () => {
    const { matchExpr, categoryGroups } = mirrored(
      '(cat:cs.LG OR cat:cs.AI) AND (cat:math.* OR cat:math)',
    );
    expect(matchExpr).toBeUndefined();
    expect(categoryGroups).toHaveLength(2);
    expect(categoryGroups[0]).toEqual(['cs.LG', 'cs.AI']);
    expect([...(categoryGroups[1] ?? [])].sort()).toEqual([...categorySubtree('math')].sort());
  });

  it('unions nested OR-ed cat: groups into one category group', () => {
    expect(mirrored('cat:cs.LG OR (cat:cs.AI OR (cat:math.AG))').categoryGroups).toEqual([
      ['cs.LG', 'cs.AI', 'math.AG'],
    ]);
  });

  it('keeps a cat: on the left of an ANDNOT a conjunct, and the ANDNOT in the match', () => {
    const { matchExpr, categoryGroups } = mirrored('au:hinton AND cat:cs.LG ANDNOT ti:survey');
    expect(matchExpr).toBe(`${au('hinton')} NOT title:"survey"`);
    expect(categoryGroups).toEqual([['cs.LG']]);
  });

  it('lifts a conjunct from inside a group that is itself a conjunct', () => {
    const { matchExpr, categoryGroups } = mirrored('(cat:cs.LG AND (a ANDNOT b)) AND c');
    expect(matchExpr).toBe(`(("a" NOT "b")) AND ${split('c')}`);
    expect(categoryGroups).toEqual([['cs.LG']]);
  });

  it('lifts a submittedDate: conjunct into the published bounds', () => {
    expect(mirrored(`transformer AND ${window2020}`)).toEqual({
      route: 'mirror',
      matchExpr: split('transformer'),
      categoryGroups: [],
      published: { from: '2020-01-01T00:00:00.000Z', to: '2021-01-01T00:00:00.000Z' },
      titleLengthBound: 22,
    });
  });

  it.each([
    'transformer ANDNOT cat:cs.AI',
    'transformer OR cat:cs.AI',
    'cat:cs.LG ANDNOT cat:cs.AI',
    'ti:a ANDNOT ti:b AND cat:cs.LG',
    'a AND cat:cs.LG OR b',
    '(cat:cs.LG AND cat:cs.AI) OR cat:math.AG',
    '(cat:cs.LG OR cat:cs.AI) OR transformer',
    'transformer ANDNOT (cat:cs.LG OR cat:cs.AI)',
    '(transformer ANDNOT cat:cs.AI) AND cat:cs.LG',
    `transformer ANDNOT ${window2020}`,
    `transformer OR ${window2020}`,
    `${window2020} OR ${window2022}`,
    `cat:cs.LG OR ${window2020}`,
  ])('routes %s live: a filter that is not a conjunct of the whole query', (query) => {
    expect(translateQuery(query)).toEqual(live('filter_not_conjunct'));
  });

  it.each([
    'cat:cs.AI ANDNOT transformer',
    'cat:cs.AI AND cat:cs.LG ANDNOT transformer',
    '(cat:cs.LG OR cat:cs.AI) ANDNOT transformer',
    `${window2020} ANDNOT transformer`,
    // A conjunct group whose residual is negated alone.
    '(cat:cs.LG ANDNOT a) AND b',
  ])('routes %s live: once the filters are lifted, no positive term is left', (query) => {
    expect(translateQuery(query)).toEqual(live('no_positive_term'));
  });

  it.each(['(a', 'a)', '(cat:cs.LG AND a', 'cat:cs.LG) AND (a'])(
    'routes %s live: its grouping has no single reading',
    (query) => {
      expect(translateQuery(query)).toEqual(live('unbalanced_parens'));
    },
  );

  it('groups everything right of an operator, which FTS5 would split by its own precedence', () => {
    // FTS5 binds NOT tighter than AND, so `"a" NOT "b" AND "c"` means (a ∧ ¬b) ∧ c.
    const [c, d] = [split('c'), split('d')];
    expect(mirrored('a ANDNOT b AND c').matchExpr).toBe(`"a" NOT ("b" AND ${c})`);
    expect(mirrored('a ANDNOT b c').matchExpr).toBe(`"a" NOT ("b" OR ${c})`);
    expect(mirrored('a ANDNOT b AND (c OR d)').matchExpr).toBe(`"a" NOT ("b" AND (${c} OR ${d}))`);
    expect(mirrored('a OR b ANDNOT c AND d').matchExpr).toBe(`"a" OR ("b" NOT (${c} AND ${d}))`);
  });

  it('groups an ANDNOT chain to the right (#82)', () => {
    // arXiv echoes `a ANDNOT b ANDNOT c` as `a ANDNOT (b ANDNOT c)`.
    expect(mirrored('a ANDNOT b ANDNOT c').matchExpr).toBe(`"a" NOT ("b" NOT ${split('c')})`);
    expect(mirrored('a AND b ANDNOT c').matchExpr).toBe(`"a" AND ("b" NOT ${split('c')})`);
  });

  it('routes a cat: joined to a term by adjacency live: adjacency is OR (#82)', () => {
    expect(translateQuery('a cat:cs.LG AND b')).toEqual(live('filter_not_conjunct'));
    expect(translateQuery('a cat:cs.LG b')).toEqual(live('filter_not_conjunct'));
  });

  it('reads stray operators and empty groups as it always has', () => {
    expect(mirrored('AND a OR').matchExpr).toBe('"a"');
    expect(mirrored('a AND OR b').matchExpr).toBe('"a" AND "b"');
    expect(mirrored('a OR AND b').matchExpr).toBe('"a" OR "b"');
    expect(mirrored('a AND () OR b').matchExpr).toBe('"a" AND "b"');
    expect(mirrored('(OR a ANDNOT)').matchExpr).toBe('("a")');
    // Nothing is left to match, which the mirror would answer with every paper (#82).
    expect(translateQuery('()')).toEqual(live('empty_query'));
  });
});

describe('translateQuery — arXiv’s query grammar (issue #82)', () => {
  const live = (reason: string) => ({ route: 'live', reason });

  // Each expected expression spells out the parse arXiv echoes for the query in
  // its feed's <link href> (probed 2026-10-23), e.g. `ti:quantum and ti:graph`
  // → `ti:quantum OR (all:and OR ti:graph)`.
  it.each([
    ['ti:quantum ti:graph', 'title:"quantum" OR title:"graph"'],
    ['quantum computing', `${split('quantum')} OR ${split('computing')}`],
    [
      'ti:quantum AND ti:graph OR ti:neural',
      'title:"quantum" AND (title:"graph" OR title:"neural")',
    ],
    [
      'ti:quantum ANDNOT ti:graph OR ti:neural',
      'title:"quantum" NOT (title:"graph" OR title:"neural")',
    ],
    [
      'ti:quantum ANDNOT ti:graph ANDNOT ti:neural',
      'title:"quantum" NOT (title:"graph" NOT title:"neural")',
    ],
    [
      'ti:quantum OR ti:graph ANDNOT ti:neural',
      'title:"quantum" OR (title:"graph" NOT title:"neural")',
    ],
    [
      'ti:quantum ANDNOT ti:graph OR ti:neural ANDNOT ti:network',
      'title:"quantum" NOT (title:"graph" OR (title:"neural" NOT title:"network"))',
    ],
    ['ti:quantum andnot ti:graph', `title:"quantum" OR (${split('andnot')} OR title:"graph")`],
    ['ti:quantum AND NOT ti:graph', 'title:"quantum" NOT title:"graph"'],
  ])('reads %s as arXiv does', (query, expected) => {
    expect(mirrored(query).matchExpr).toBe(expected);
  });

  it('treats only the uppercase words as operators', () => {
    // A non-uppercase operator word is a term, and `and` / `or` / `not` are words
    // arXiv's index drops, so the query goes live.
    expect(translateQuery('a And b')).toEqual(live('stopword_term'));
    expect(translateQuery('a Or b')).toEqual(live('stopword_term'));
    expect(mirrored('a AndNot b').matchExpr).toBe(`"a" OR (${split('AndNot')} OR "b")`);
    // NOT is an operator word only straight after AND.
    expect(translateQuery('a NOT b')).toEqual(live('stopword_term'));
    expect(translateQuery('a AND not b')).toEqual(live('stopword_term'));
    expect(translateQuery('a and NOT b')).toEqual(live('stopword_term'));
    // A quoted operator word is a phrase, and a one-word phrase of a dropped word goes live.
    expect(translateQuery('a "AND" b')).toEqual(live('stopword_term'));
    expect(mirrored('a "ANDNOT" b').matchExpr).toBe(`"a" OR (${split('ANDNOT')} OR "b")`);
  });

  it('reads AND NOT as ANDNOT across any whitespace and before a group', () => {
    expect(mirrored('a AND\n\tNOT b').matchExpr).toBe('"a" NOT "b"');
    expect(mirrored('a AND NOT(b OR c)').matchExpr).toBe(`"a" NOT ("b" OR ${split('c')})`);
    expect(mirrored('a AND NOT b AND NOT c').matchExpr).toBe(`"a" NOT ("b" NOT ${split('c')})`);
    // A NOT that is part of a longer word is a term.
    expect(mirrored('a AND NOTE').matchExpr).toBe(`"a" AND ${split('NOTE')}`);
  });

  it.each(
    ['ti', 'au', 'abs', 'co', 'jr', 'all', 'cat'].flatMap((prefix) =>
      [
        `${prefix}: x`,
        `${prefix}:\tx`,
        `${prefix}:\nx`,
        `${prefix}:`,
        `x AND ${prefix}:`,
        `x OR ${prefix}:`,
        `x ${prefix}:`,
        `(${prefix}:)`,
        `x AND (${prefix}:)`,
        `${prefix}:(x)`,
        `${prefix}:""`,
        `${prefix}:"  "`,
        `${prefix}:"`,
      ].map((query) => [query]),
    ),
  )('routes %j live: a field prefix with no value', (query) => {
    expect(translateQuery(query)).toEqual(live('empty_field_value'));
  });

  it.each(['TI', 'AU', 'ABS', 'CO', 'JR', 'ALL', 'CAT'])(
    'treats %s: followed by a space as an unprefixed term (#129)',
    (prefix) => {
      expect(mirrored(`${prefix}: x`).matchExpr).toBe(`${split(`${prefix}:`)} OR "x"`);
    },
  );

  it.each(['""', '"  "', '"\t"', 'x AND ""', 'x ""', '("")', '"'])(
    'routes %j live: a quoted phrase with no words',
    (query) => {
      expect(translateQuery(query)).toEqual(live('empty_phrase'));
    },
  );

  it.each(['', '   ', '()', '(())', '( )', 'AND', 'AND OR ANDNOT', '(AND)', 'AND NOT'])(
    'routes %j live: nothing is left to match',
    (query) => {
      expect(translateQuery(query)).toEqual(live('empty_query'));
    },
  );

  it.each([
    'rn:CERN',
    'id:2401.12345',
    'ti:quantum AND rn:CERN',
    'x OR id:2401.12345',
    '(id:2401.12345)',
    'doi:10.1103/PhysRevD.50.4079',
    'rn:"CERN TH"',
    'rn:',
    // A date filter the mirror has no column for, and a submittedDate: that is no
    // whole `[YYYYMMDDHHMM TO YYYYMMDDHHMM]` range.
    'lastUpdatedDate:[202410010000 TO 202410012359]',
    'ti:graphene AND (lastUpdatedDate:[202410010000 TO 202410012359])',
    'submittedDate:[20240101 TO 20240131] AND ti:graphene',
    'ti:graphene AND submittedDate:[2024',
  ])('routes %j live: a field the mirror does not index', (query) => {
    expect(translateQuery(query)).toEqual(live('field_not_in_mirror'));
  });

  it('keeps a whole submittedDate: range on the mirror as a window', () => {
    expect(mirrored('submittedDate:[202401010000 TO 202412312359] AND ti:diffusion')).toEqual({
      route: 'mirror',
      matchExpr: 'title:"diffusion"',
      categoryGroups: [],
      published: { from: '2024-01-01T00:00:00.000Z', to: '2024-12-31T23:59:00.000Z' },
      titleLengthBound: 18,
    });
  });

  it('lifts a complete mixed-case date conjunct but leaves a disjunction live (#129)', () => {
    const range = 'SUBMITTEDDATE:[202307220000 to 202307230000]';
    expect(mirrored(`ti:graph AND ((${range}))`).published).toEqual({
      from: '2023-07-22T00:00:00.000Z',
      to: '2023-07-23T00:00:00.000Z',
    });
    expect(translateQuery(`ti:graph OR ${range}`)).toEqual(live('filter_not_conjunct'));
  });

  it('keeps whole-word boundaries, unquoted parts and author rules (#125)', () => {
    expect(mirrored('ti:"theory onion theorem αand x_the"').matchExpr).toBe(
      'title:"theory onion theorem αand x_the"',
    );
    expect(mirrored('ti:graph-are-a').matchExpr).toBe('title:("graph" AND "are" AND "a")');
    expect(mirrored('ti:"graph neural networks"').matchExpr).toBe('title:"graph neural networks"');
    expect(translateQuery('au:"Ada and Alan"')).toEqual(live('multiword_author'));
  });

  it.each([
    '(mixture of experts) AND ti:routing',
    'ti:quantum or ti:graph',
    'ti:quantum and ti:graph',
    'ti:transformer AND (agents for the web)',
    'all:of',
    'ti:"The"',
    'au:with',
    'x AND NOT not',
    'graph neural networks AND cat:cs.LG ANDNOT survey of methods',
    ...[
      'of',
      'and',
      'or',
      'to',
      'the',
      'for',
      'in',
      'on',
      'with',
      'not',
      'by',
      'is',
      'as',
      'an',
    ].map((word) => `quantum ${word} computing`),
  ])('routes %j live: a word arXiv’s index drops', (query) => {
    // arXiv matches 213 papers for all:of and 634 for all:and, against 2,685,496 for
    // all:we; the mirror's index keeps both words (over 3 million papers each), so
    // beside OR they would widen the answer to nearly every paper.
    expect(translateQuery(query)).toEqual(live('stopword_term'));
  });

  it.each([
    'Ti:sapphire',
    'Co:ZnO',
    'Au:Ag',
    'TI:graphene',
    'Cat:1',
    'CAT:Cs.Cl',
    'ABS:graphene',
    'JR:Phys',
    'ALL:graphene',
    'RN:cern',
    'ID:2401.12345',
    'DOI:10.1000',
    'LASTUPDATEDDATE:graph',
    'submitteddate:graph',
  ])('reads %s as text across columns, without a field or a filter (#129)', (query) => {
    expect(mirrored(query)).toMatchObject({
      categoryGroups: [],
      published: {},
      matchExpr: split(query),
    });
  });

  it('reads a miscased lastUpdatedDate: range as words, including bare TO (#129)', () => {
    expect(translateQuery('LASTUPDATEDDATE:[202410010000 TO 202410012359]')).toEqual(
      live('stopword_term'),
    );
  });

  it.each([
    'AU:"Hinton G"',
    'unknown:"hello cat:cs.cl cat:cs world"',
    'field_2:"x cat:cs.cl cat:cs end"',
    'CAT:"x cat:cs.cl cat:cs ',
  ])('sends %s live without interpreting words inside quotes (#129)', (query) => {
    expect(translateQuery(query)).toEqual(live('unknown_quoted_prefix'));
    expect(foldCategoryOperands(query)).toEqual({ query, folds: [] });
    expect(expandCategoryOperands(query)).toBe(query);
  });

  it('leaves a range with a trailing suffix untouched (#129)', () => {
    const query = 'submittedDate:[202307220000 to 202307230000]junk';
    expect(expandCategoryOperands(query)).toBe(query);
    expect(translateQuery(query)).toEqual(live('field_not_in_mirror'));
  });

  it.each([
    '"mixture of experts" AND ti:routing',
    'ti:"theory of the"',
    'ti:"mixture of experts"',
    'ti:"a the"',
    'ti:"attention is all you need"',
    'ti:"graph and networks"',
    'co:"the pages"',
    'jr:"the Phys"',
    'abs:"theory of the"',
    'abs:"a,b"',
    'all:"theory of the"',
    'cat:cs.LG AND (ti:graph ANDNOT (ti:tree OR "graph-AND-networks"))',
    'ti:"language models are few-shot learners" AND ti:making',
    'ti:"a"',
    'jr:"are"',
  ])('routes %j live for a phrase with stop words (#125)', (query) => {
    expect(translateQuery(query)).toEqual(live('stopword_term'));
  });

  it('detects every English stop word inside a mixed phrase (#125)', () => {
    const words =
      'a an and are as at be but by for if in into is it no not of on or such that the their then there these they this to was will with';
    for (const word of words.split(' ')) {
      expect(translateQuery(`abs:"theory ${word}"`), word).toEqual(live('stopword_term'));
    }
  });

  it('keeps words arXiv indexes on the mirror', () => {
    expect(mirrored('ti:quantum andnot ti:graph').matchExpr).toBe(
      `title:"quantum" OR (${split('andnot')} OR title:"graph")`,
    );
    // arXiv's all:a matches 1,027,834 papers (author initials): a is indexed.
    expect(mirrored('au:a').matchExpr).toBe('authors:"a"');
  });

  // Issue #114 — arXiv drops stop words from a quoted ti:, co:, or jr: phrase, so
  // one made only of them matches nothing and zeroes an AND: live ti:"of the",
  // co:"of the", jr:"of the", and ti:"of the" AND ti:quantum each match 0.
  it.each([
    'ti:"of the"',
    'co:"of the"',
    'jr:"of the"',
    'ti:"Of The"',
    'ti:"of-the"',
    'ti:" in  the "',
    'x AND ti:"in the"',
    'ti:"of the" AND ti:quantum AND ti:Hall',
    'co:"of the" AND co:SPIE',
    'jr:"of the" AND jr:Phys',
    'ti:quantum OR jr:"on the"',
    'cat:cs.LG AND ti:"of the"',
  ])(
    'routes %j live: a quoted title, comment, or journal-ref phrase of words arXiv drops',
    (query) => {
      expect(translateQuery(query)).toEqual(live('stopword_term'));
    },
  );

  it.each([
    // arXiv keeps the phrase in abstracts and across all fields: live abs:"of the"
    // matches 2,235,755 papers, all:"of the" and "of the" 2,235,763.
    ['abs:"of the"', 'abstract:"of the"'],
    ['all:"of the"', allCols('of the')],
    ['"of the"', split('of the')],
    // A phrase with no word in it keeps its reading.
    ['ti:"--"', 'title:"--"'],
  ])('keeps %j on the mirror: arXiv matches the phrase there', (query, matchExpr) => {
    expect(mirrored(query).matchExpr).toBe(matchExpr);
  });

  // An unquoted `*` or `?` is a wildcard to arXiv: live ti:superconduct* matches
  // 34,012 papers and ti:superconduct 21,082, where the mirror's tokenizer drops
  // the `*` and matches the literal word.
  it.each([
    'ti:superconduct*',
    'ti:Sobolev?Poincaré',
    'ti:*',
    'abs:graph?',
    'co:camera*',
    'jr:Phys*',
    'all:superconduct*',
    'superconduct*',
    'what?',
    'au:jarillo*',
    'au:J?',
    'ti:x-ray*',
    'x AND ti:superconduct*',
    'ti:quantum OR (abs:graph AND neur*)',
  ])('routes %j live: an unquoted wildcard', (query) => {
    expect(translateQuery(query)).toEqual(live('wildcard_term'));
  });

  it.each([
    // Quoted, arXiv drops the `*` as the tokenizer does: live ti:"superconduct*"
    // matches the 21,082 papers of ti:superconduct.
    ['ti:"superconduct*"', 'title:"superconduct*"'],
    ['"what?"', split('what?')],
    ['ti:superconduct', 'title:"superconduct"'],
    ['au:jarillo', au('jarillo')],
  ])('keeps %j on the mirror: no unquoted wildcard', (query, matchExpr) => {
    expect(mirrored(query).matchExpr).toBe(matchExpr);
  });

  it('keeps a cat: wildcard a category subtree, never a wildcard term', () => {
    expect(mirrored('cat:cs.* AND ti:graph')).toMatchObject({
      matchExpr: 'title:"graph"',
      categoryGroups: [categorySubtree('cs.*')],
    });
  });

  it('keeps rn: and id: inside a quoted phrase as text', () => {
    expect(mirrored('ti:"rn:CERN"').matchExpr).toBe('title:"rn:CERN"');
  });

  it.each([
    'cat:zzz.*',
    'cat:zzz*',
    'quantum AND cat:zzz*',
    'cat:zzz.* OR cat:yyy*',
    'cat:zzz.* cat:yyy*',
    '(cat:zzz.*) AND quantum',
    'cat:cs.LG AND cat:zzz.*',
    'quantum AND (cat:cs.LG AND (cat:zzz.* OR cat:yyy.*))',
  ])('routes %s live: a lifted category filter names no code', (query) => {
    // An empty group would be dropped downstream, widening the search to papers
    // in every category; the mirror never drops a filter the caller wrote.
    expect(translateQuery(query)).toEqual(live('empty_category'));
  });

  it('keeps an OR-ed set of cat: operands whose union names a code', () => {
    // A wildcard naming no code adds nothing to a union that still has one.
    expect(mirrored('quantum AND (cat:zzz.* OR cat:cs.LG)')).toEqual({
      route: 'mirror',
      matchExpr: split('quantum'),
      categoryGroups: [['cs.LG']],
      published: {},
      titleLengthBound: 14,
    });
  });

  it.each([
    ['cat:cs.LG AND (a OR b)', '("a" OR "b")', [['cs.LG']], 2],
    ['transformer AND cat:cs.AI', split('transformer'), [['cs.AI']], 22],
    // The echoed form of a query beside the category parameter.
    [
      '(quantum computing) AND cat:cs.LG',
      `(${split('quantum')} OR ${split('computing')})`,
      [['cs.LG']],
      18,
    ],
    [
      'au:hinton AND cat:cs.LG ANDNOT ti:survey',
      `${au('hinton')} NOT title:"survey"`,
      [['cs.LG']],
      undefined,
    ],
    // A cat:-only OR set on the right of an AND is one group, adjacency included.
    ['transformer AND cat:cs.LG OR cat:cs.AI', split('transformer'), [['cs.LG', 'cs.AI']], 22],
    ['transformer AND cat:cs.LG cat:cs.AI', split('transformer'), [['cs.LG', 'cs.AI']], 22],
    // A negation whose left operand is lifted folds into the conjunct before it.
    ['a AND cat:cs.LG AND cat:cs.AI ANDNOT c', `"a" NOT ${split('c')}`, [['cs.LG'], ['cs.AI']], 2],
    ['a AND cat:cs.LG ANDNOT b OR c', `"a" NOT ("b" OR ${split('c')})`, [['cs.LG']], 2],
  ])(
    'lifts the cat: in %s and keeps it on the mirror',
    (query, matchExpr, categoryGroups, titleLengthBound) => {
      expect(mirrored(query)).toEqual({
        route: 'mirror',
        matchExpr,
        categoryGroups,
        published: {},
        titleLengthBound,
      });
    },
  );

  it('folds a negation beside a lifted window into the conjunct before it', () => {
    expect(
      mirrored('transformer AND submittedDate:[202001010000 TO 202101010000] ANDNOT survey'),
    ).toEqual({
      route: 'mirror',
      matchExpr: `${split('transformer')} NOT ${split('survey')}`,
      categoryGroups: [],
      published: { from: '2020-01-01T00:00:00.000Z', to: '2021-01-01T00:00:00.000Z' },
      titleLengthBound: 22,
    });
  });

  it.each([
    'quantum cat:cs.LG',
    'cat:cs.LG quantum',
    'quantum OR graph AND cat:cs.LG',
    'quantum ANDNOT cat:cs.LG AND graph',
    'submittedDate:[202001010000 TO 202101010000] quantum',
  ])('routes %s live: arXiv reads the filter as a disjunct', (query) => {
    expect(translateQuery(query)).toEqual(live('filter_not_conjunct'));
  });

  it.each([
    'cat:cs.LG ANDNOT a OR b',
    'cat:cs.LG AND cat:cs.AI ANDNOT a',
    // A parenthesized group whose residual is negated alone still goes live.
    'x AND (cat:cs.LG ANDNOT y)',
  ])('routes %s live: no positive term is left', (query) => {
    expect(translateQuery(query)).toEqual(live('no_positive_term'));
  });

  // Issue #96 — arXiv matches an `au:` value of several words inside one
  // author's name, in any order, and reads `_` as a space; the mirror's
  // `authors` column is the whole author list as one string, so it would match
  // an ordered phrase that can span two authors.
  it.each([
    // Each one measured live and on the mirror: `au:"hinton g"` is 1 paper live
    // and 16 on the mirror, `au:"hinton geoffrey"` 59 and 0, `au:del_maestro` 90 and 0.
    'au:"hinton g"',
    'au:"geoffrey hinton" AND cat:cs.LG',
    'au:"hinton geoffrey"',
    'au:del_maestro',
    'au:hinton_g',
    'au:J.A.Hinton',
    // The mirror's tokenizer splits on every character but a letter, a digit,
    // `-`, and `_`: a quote, a comma, an en dash, a tab, a symbol.
    "au:o'brien",
    'au:o’brien',
    'au:hinton,g',
    'au:jarillo–herrero',
    'au:"hinton\tg"',
    'au:a+b',
    'au:"  hinton  g  "',
    // Wherever the operand sits.
    'transformer AND au:"hinton g"',
    'transformer OR au:"hinton g"',
    'transformer au:"hinton g"',
    'transformer ANDNOT au:"hinton g"',
    'au:"hinton g" ANDNOT ti:survey',
    'au:"hinton g" AND NOT ti:survey',
    '(au:"hinton g")',
    'cat:cs.LG AND au:del_maestro',
    'ti:transformer AND (cat:cs.LG AND (au:"hinton g" OR au:bengio))',
  ])('routes %j live: an author value of more than one word', (query) => {
    expect(translateQuery(query)).toEqual(live('multiword_author'));
  });

  it.each([
    ['au:hinton', au('hinton')],
    ['au:"hinton"', au('hinton')],
    ['au:" hinton "', au('hinton')],
    // One token on both paths: 152 papers live and on the mirror (the fold keeps the hyphen in the word, #106).
    ['au:jarillo-herrero', au(`jarillo${PUA_HYPHEN}herrero`)],
    ['au:hinton AND cat:cs.LG', au('hinton')],
    ['au:müller', au('muller')],
    ['au:张三', 'authors:"张三"'],
    // A separator at either end leaves one word.
    ['au:hinton.', au('hinton.')],
    ['au:"(hinton)"', au('(hinton)')],
    // Only `au:` is read per author; other fields keep the mirror's phrase match.
    ['ti:"hinton g"', 'title:"hinton g"'],
    ['"hinton geoffrey"', split('hinton geoffrey')],
    ['all:del_maestro', allCols('del_maestro', 'del_mastro')],
  ])('keeps %j on the mirror: an author value of one word', (query, matchExpr) => {
    expect(mirrored(query).matchExpr).toBe(matchExpr);
  });
});

// Issue #100 — arXiv's author search spells ł, ø, ß, and the other letters FTS5's
// unicode61 leaves unfolded in ASCII; its title and abstract search folds nothing.
describe('translateQuery — author values folded to ASCII (issue #100)', () => {
  /** An unprefixed term whose authors arm folds: the other four columns keep it as written. */
  const splitArms = (value: string, folded: string): string =>
    `({title abstract comment journal_ref}:"${value}" OR ${au(folded)})`;

  it.each([
    // The author fold lowers ASCII (#107); the tokenizer lowers every letter, so the match is the same.
    ['au:Tworzydlo', au('tworzydlo')],
    ['au:Atilgan AND cat:astro-ph.GA', au('atilgan')],
    // A decomposable letter the fold spells as its base before the pair steps (#107, #112).
    ['au:müller', au('muller')],
    ['au:Sánchez', au('sanchez')],
    ['all:Lojasiewicz', allCols('Lojasiewicz', 'lojasiewicz')],
    ['all:Poincaré', allCols('Poincaré', 'poincare')],
    ['Tworzydlo', splitArms('Tworzydlo', 'tworzydlo')],
    ['"Sánchez Fernán"', splitArms('Sánchez Fernán', 'sanchez fernan')],
    ['a ANDNOT Tworzydlo', `"a" NOT ${splitArms('Tworzydlo', 'tworzydlo')}`],
    [
      '(Tworzydlo OR Beenakker) AND ti:transport',
      `(${splitArms('Tworzydlo', 'tworzydlo')} OR ${splitArms('Beenakker', 'beenakker')}) AND title:"transport"`,
    ],
    // Title, abstract, comment, and journal ref keep every letter as written, as arXiv does.
    ['ti:Łojasiewicz', 'title:"Łojasiewicz"'],
    ['abs:Łojasiewicz', 'abstract:"Łojasiewicz"'],
    ['co:Kjærgaard', 'comment:"Kjærgaard"'],
    ['jr:Øresund', 'journal_ref:"Øresund"'],
  ])('emits %j with no letter of #100’s table to fold', (query, matchExpr) => {
    expect(mirrored(query).matchExpr).toBe(matchExpr);
  });

  // The fold's letter table is pinned in author-fold.test.ts; these cases wire it to each prefix.
  it.each([
    ['au:Tworzydło', au('tworzydlo')],
    ['au:Atılgan', au('atilgan')],
    ['au:Mikołaj AND au:Krupski', `${au('mikolaj')} AND ${au('krupski')}`],
    ['au:"Tworzydło"', au('tworzydlo')],
    ['au:Łącki-Kowalski', au(`lacki${PUA_HYPHEN}kowalski`)],
    ['AU:ØSTERGÅRD', split('AU:ØSTERGÅRD', 'au:ostergard')],
    ['au:Þorsteinsson', au('thorsteinsson')],
    ['au:Meißner AND cat:nucl-th', au('meissner')],
    ['au:Tworzydło AND cat:cond-mat', au('tworzydlo')],
    [
      'all:Tworzydło',
      `(title:"Tworzydło" OR ${au('tworzydlo')} OR abstract:"Tworzydło" OR comment:"Tworzydło" OR journal_ref:"Tworzydło")`,
    ],
    [
      'all:Kjærgaard',
      `(title:"Kjærgaard" OR ${au('kjargard')} OR abstract:"Kjærgaard" OR comment:"Kjærgaard" OR journal_ref:"Kjærgaard")`,
    ],
    ['Tworzydło', splitArms('Tworzydło', 'tworzydlo')],
    ['Məmmədov', splitArms('Məmmədov', 'mammadov')],
    ['"Jakub Łącki"', splitArms('Jakub Łącki', 'jakub lacki')],
    ['Tworzydło"J', splitArms('Tworzydło""J', 'tworzydlo""j')],
    // The split arms are one operand: every operator around them keeps its grouping.
    ['a ANDNOT Tworzydło', `"a" NOT ${splitArms('Tworzydło', 'tworzydlo')}`],
    ['Tworzydło ANDNOT a', `${splitArms('Tworzydło', 'tworzydlo')} NOT "a"`],
    [
      'Beenakker Tworzydło',
      `${splitArms('Beenakker', 'beenakker')} OR ${splitArms('Tworzydło', 'tworzydlo')}`,
    ],
    [
      'ti:transport AND (Tworzydło OR all:Nørskov)',
      `title:"transport" AND (${splitArms('Tworzydło', 'tworzydlo')} OR (title:"Nørskov" OR ${au('norskov')} OR abstract:"Nørskov" OR comment:"Nørskov" OR journal_ref:"Nørskov"))`,
    ],
    ['ti:Tworzydło OR au:Tworzydło', `title:"Tworzydło" OR ${au('tworzydlo')}`],
  ])('emits %j with its author values folded', (query, matchExpr) => {
    expect(mirrored(query).matchExpr).toBe(matchExpr);
  });

  // Folding maps a letter to letters, so a value is as many words folded as raw.
  it.each(['au:"Mikołaj Krupski"', 'au:"Łącki J"', 'au:Łącki_J', 'au:Tworzydło,J'])(
    'still routes %j live as more than one author word',
    (query) => {
      expect(translateQuery(query)).toEqual({ route: 'live', reason: 'multiword_author' });
    },
  );
});

// The bound is thread CPU; the wall-clock timeout only has to outlast a loaded machine.
describe('translateQuery — linear on caller-sized author folds (issue #100)', {
  timeout: 60_000,
}, () => {
  /**
   * Per-call thread CPU of translating `input`, in ms: the least of five
   * samples, each repeating the call until it has used ~20 ms of CPU.
   */
  const cpuMs = (input: string): number => {
    let best = Number.POSITIVE_INFINITY;
    for (let sample = 0; sample < 5; sample++) {
      const start = process.threadCpuUsage();
      let calls = 0;
      let usedMs = 0;
      do {
        translateQuery(input);
        calls++;
        const used = process.threadCpuUsage(start);
        usedMs = (used.user + used.system) / 1000;
      } while (usedMs < 20);
      best = Math.min(best, usedMs / calls);
    }
    return best;
  };

  /**
   * Each shape, its input at `n` characters, and the characters per ms of CPU
   * its bound allows past a 5 ms floor: 1,000 (320k inside 325 ms) unless set.
   * Adjacent terms emit one operand each, nearly every one split into a column
   * filter and a shielded authors arm (#112), a split value per column (#113).
   * At 320k the linear translator spends 289 ms alone and 428 ms beside twelve
   * busy processes on adjacent `ł` terms, which take 400 (805 ms); the
   * line-break shapes and adjacent hyphenated or slashed terms spend up to
   * 299 ms beside that load and take 500 (645 ms). A translator that re-joins
   * its output per operand misses each of those bounds by 10k characters.
   */
  it.each<[string, (n: number) => string, number?]>([
    ['one long au: word of fold letters', (n: number) => `au:${'ł'.repeat(n)}`],
    ['one long au: word of two-letter folds', (n: number) => `au:${'ß'.repeat(n)}`],
    ['an unprefixed phrase of fold letters', (n: number) => `"${'Tworzydło '.repeat(n / 10)}"`],
    ['an all: phrase of fold letters', (n: number) => `all:"${'Nørskov '.repeat(n / 8)}"`],
    ['adjacent unprefixed terms that each split', (n: number) => 'ł '.repeat(n / 2), 400],
    ['a long au: digit run', (n: number) => `au:${'7'.repeat(n)}`],
    ['a long line ending in a break', (n: number) => `${'§1 ł'.repeat(n / 4)}\ny`, 500],
    ['breaks throughout', (n: number) => 'ł \r\n'.repeat(n / 4), 500],
    // Issue #107 — the digraph steps, on one value and on many.
    ['one long au: word of folded pairs', (n: number) => `au:${'Mueller'.repeat(n / 7)}`],
    ['adjacent unprefixed terms the fold changes', (n: number) => 'Michael '.repeat(n / 8)],
    // Issue #106 — the hyphen split.
    ['one long ti: value of hyphen parts', (n: number) => `ti:${'x-'.repeat(n / 2)}`],
    ['one long ti: value of dropped parts', (n: number) => `ti:${'of-.-'.repeat(n / 5)}x`],
    ['a ti: value of hyphens only', (n: number) => `ti:${'-'.repeat(n)}`],
    ['adjacent unprefixed hyphenated terms', (n: number) => 'x-ray '.repeat(n / 6), 500],
    ['one long all: value of hyphen parts', (n: number) => `all:${'Ø-'.repeat(n / 2)}`],
    // Issue #113 — the separator split, its digit rule, and the per-column emission.
    ['one long ti: value of slash parts', (n: number) => `ti:${'x/'.repeat(n / 2)}`],
    ['one long ti: value of digit commas', (n: number) => `ti:${'1,'.repeat(n / 2)}1`],
    ['a ti: value of separators only', (n: number) => `ti:${'/,;'.repeat(n / 3)}`],
    ['one long all: value of slash parts', (n: number) => `all:${'Ø/'.repeat(n / 2)}`],
    ['adjacent unprefixed slashed terms', (n: number) => 'x/ray '.repeat(n / 6), 500],
    // Issue #114 — the word scan of a quoted phrase, and the wildcard check.
    ['a quoted ti: phrase of dropped words', (n: number) => `ti:"${'of the '.repeat(n / 7)}"`],
    [
      'a quoted ti: phrase ending in a kept word',
      (n: number) => `ti:"${'of the '.repeat(n / 7)}x"`,
    ],
    ['one long ti: value ending in a wildcard', (n: number) => `ti:${'x'.repeat(n)}*`],
  ])('stays linear for %s from 5k to 320k characters', (_shape, build, charsPerMs = 1_000) => {
    const times: number[] = [];
    for (let size = 5_000; size <= 320_000; size *= 2) {
      const input = build(size);
      const ms = cpuMs(input);
      // Each size meets its bound before the next runs.
      expect(ms, `${size} characters took ${ms.toFixed(3)} ms`).toBeLessThan(5 + size / charsPerMs);
      times.push(ms);
    }
    expect((times.at(-1) ?? 0) / (times[0] ?? 1), JSON.stringify(times)).toBeLessThan(256);
  });
});

// Issue #106 — arXiv splits a word at a hyphen in titles, abstracts, comments, and
// journal refs, and reads an unquoted hyphenated value as the AND of its parts
// (`ti:x-ray` = `ti:x AND ti:ray`; quoted, it is a phrase). Its author search
// keeps a hyphenated name one word.
describe('translateQuery — hyphenated values (issue #106)', () => {
  /**
   * An `all:` or unprefixed value split at its hyphens: every column ANDs the
   * parts within itself and the columns are OR-ed (issue #113); `authors` keeps
   * one word, shielded (#112).
   */
  const splitParts = (parts: readonly string[], author: string): string =>
    perColumn(parts, [author]);

  it.each([
    ['ti:Sobolev-Poincaré', 'title:("Sobolev" AND "Poincaré")'],
    [
      'ti:polytopic AND ti:Sobolev-Poincaré',
      'title:"polytopic" AND title:("Sobolev" AND "Poincaré")',
    ],
    ['ti:x-ray', 'title:("x" AND "ray")'],
    ['TI:x-ray', splitParts(['TI:x', 'ray'], `ti:x${PUA_HYPHEN}ray`)],
    // TeX's en dash, as the arXiv API serves it.
    ['ti:Reed--Muller', 'title:("Reed" AND "Muller")'],
    ['ti:non-Hermitian-like', 'title:("non" AND "Hermitian" AND "like")'],
    ['abs:x-ray', 'abstract:("x" AND "ray")'],
    ['co:camera-ready', 'comment:("camera" AND "ready")'],
    ['jr:1-10', 'journal_ref:("1" AND "10")'],
    // A dropped word in any case, an empty part, or a part with no word character goes; one part left is a plain term.
    ['ti:state-of-the-art', 'title:("state" AND "art")'],
    ['ti:State-Of-The-Art', 'title:("State" AND "Art")'],
    ['ti:x-of', 'title:"x"'],
    ['ti:x-', 'title:"x"'],
    ['ti:-x', 'title:"x"'],
    ['ti:x-.', 'title:"x"'],
    ['ti:x--.-ray', 'title:("x" AND "ray")'],
    // A trailing `,` is a separator too (issue #113), so its empty part goes.
    ['ti:Sobolev-Poincaré,', 'title:("Sobolev" AND "Poincaré")'],
    ['ti:x-"ray', 'title:("x" AND """ray")'],
    // `_` is a word character, as the tokenizer keeps it inside a token.
    ['ti:x-__', 'title:("x" AND "__")'],
    // `all:` and an unprefixed term AND the parts within each column; the authors arm stays one word.
    ['all:x-ray', splitParts(['x', 'ray'], `x${PUA_HYPHEN}ray`)],
    ['x-ray', splitParts(['x', 'ray'], `x${PUA_HYPHEN}ray`)],
    ['Sobolev-Poincaré', splitParts(['Sobolev', 'Poincaré'], `sobolev${PUA_HYPHEN}poincare`)],
    [
      'state-of-the-art',
      splitParts(['state', 'art'], `state${PUA_HYPHEN}of${PUA_HYPHEN}the${PUA_HYPHEN}art`),
    ],
    ['x-of', splitParts(['x'], `x${PUA_HYPHEN}of`)],
    // An author value keeps its hyphens inside one word.
    ['au:jarillo-herrero', au(`jarillo${PUA_HYPHEN}herrero`)],
    ['au:Halpern-Leistner', au(`halpern${PUA_HYPHEN}leistner`)],
    // …and skips the part rules: a name of stopword parts is still one word.
    ['au:of-the', au(`of${PUA_HYPHEN}the`)],
    // Every operator around a split value keeps its grouping.
    ['ti:x-ray AND ti:Sobolev', 'title:("x" AND "ray") AND title:"Sobolev"'],
    ['ti:x-ray OR abs:y', 'title:("x" AND "ray") OR abstract:"y"'],
    ['a ANDNOT ti:x-ray', '"a" NOT title:("x" AND "ray")'],
    ['ti:x-ray ANDNOT a', 'title:("x" AND "ray") NOT "a"'],
    ['(ti:x-ray)', '(title:("x" AND "ray"))'],
    ['a x-ray', `"a" OR ${splitParts(['x', 'ray'], `x${PUA_HYPHEN}ray`)}`],
  ])('emits %j with its hyphen parts AND-ed', (query, matchExpr) => {
    expect(mirrored(query).matchExpr).toBe(matchExpr);
  });

  it('lifts a filter beside a split value as it does beside any term', () => {
    expect(mirrored('ti:x-ray AND cat:cs.LG')).toMatchObject({
      matchExpr: 'title:("x" AND "ray")',
      categoryGroups: [['cs.LG']],
    });
  });

  it.each([
    // A quoted value stays one phrase, which the tokenizer splits at the hyphen.
    ['ti:"Sobolev-Poincaré"', 'title:"Sobolev-Poincaré"'],
    ['jr:"1-10"', 'journal_ref:"1-10"'],
    ['abs:"x-ray"', 'abstract:"x-ray"'],
    // An underscore stays inside a token: arXiv's `ti:k_t` matches `$K_t$`, not `k t`.
    ['ti:k_t', 'title:"k_t"'],
    ['ti:transformer', 'title:"transformer"'],
    ['abs:dynamics', 'abstract:"dynamics"'],
    ['co:ICML', 'comment:"ICML"'],
    ['jr:Nature', 'journal_ref:"Nature"'],
    ['ti:"deep learning"', 'title:"deep learning"'],
    ['transformer', split('transformer')],
    ['"deep learning"', split('deep learning')],
    ['all:dark', allCols('dark')],
  ])('emits %j with no hyphen to split', (query, matchExpr) => {
    expect(mirrored(query).matchExpr).toBe(matchExpr);
  });

  it('keeps a quoted unprefixed phrase one phrase in the four columns and one word in authors', () => {
    expect(mirrored('"x-ray"').matchExpr).toBe(
      `({title abstract comment journal_ref}:"x-ray" OR ${au(`x${PUA_HYPHEN}ray`)})`,
    );
  });

  it.each([
    ['ti:-', 'empty_field_value'],
    ['ti:--', 'empty_field_value'],
    ['ti:-.-', 'empty_field_value'],
    ['abs:-', 'empty_field_value'],
    ['all:-', 'empty_field_value'],
    ['x AND ti:-', 'empty_field_value'],
    ['-', 'empty_phrase'],
    ['--', 'empty_phrase'],
    ['x OR -', 'empty_phrase'],
    ['ti:of-the', 'stopword_term'],
    ['ti:Of-The', 'stopword_term'],
    ['ti:the-of-and', 'stopword_term'],
    ['jr:of-.', 'stopword_term'],
    ['of-the', 'stopword_term'],
    ['x AND all:of-the', 'stopword_term'],
    // An en dash is a separator, so this author value is two words (#96).
    ['au:jarillo–herrero', 'multiword_author'],
  ])('routes %j live: no part of its value is left to match (%s)', (query, reason) => {
    expect(translateQuery(query)).toEqual({ route: 'live', reason });
  });
});

// Issues #113, #150 — arXiv splits an unquoted value at each of these 36
// characters as it does at `-`: live ti:Sobolev<c>Poincaré matches
// ti:Sobolev AND ti:Poincaré for every one, and co:pages/figures and
// jr:Phys/Rev match the set of their parts' AND. `,` and `;` between two
// digits stay inside one word; `.`, `'`, `’`, and `·` never split.
describe('translateQuery — values split at in-word separators (issues #113, #150)', () => {
  const UNICODE_DASHES = [
    '\u2010', // ‐ HYPHEN
    '\u2011', // ‑ NON-BREAKING HYPHEN
    '\u2012', // ‒ FIGURE DASH
    '\u2014', // — EM DASH
    '\u2015', // ― HORIZONTAL BAR
    '\u2043', // ⁃ HYPHEN BULLET
    '\u2212', // − MINUS SIGN
    '\u2E3A', // ⸺ TWO-EM DASH
    '\u301C', // 〜 WAVE DASH
    '\uFE58', // ﹘ SMALL EM DASH
    '\uFE63', // ﹣ SMALL HYPHEN-MINUS
    '\uFF0D', // － FULLWIDTH HYPHEN-MINUS
  ];
  const SEPARATORS = [...'-/,;#$%&+!<=>@[\\]^`{|}~–', ...UNICODE_DASHES];
  const COLUMNS = [
    ['ti', 'title'],
    ['abs', 'abstract'],
    ['co', 'comment'],
    ['jr', 'journal_ref'],
  ] as const;

  it.each(SEPARATORS)(
    'splits a ti:, abs:, co:, or jr: value at %j into the AND of its parts',
    (sep) => {
      for (const [prefix, column] of COLUMNS) {
        expect(mirrored(`${prefix}:Sobolev${sep}Poincaré`).matchExpr).toBe(
          `${column}:("Sobolev" AND "Poincaré")`,
        );
      }
    },
  );

  it.each([
    // Live ti:1,2,3-triazole matches 1 paper, ti:1 AND ti:2 AND ti:3 AND ti:triazole none.
    ['ti:1,2,3-triazole', 'title:("1,2,3" AND "triazole")'],
    // Live (ti:1 AND ti:2) ANDNOT ti:1;2 keeps 10,882 papers: `;` holds a number together too.
    ['ti:1;2', 'title:"1;2"'],
    ['ti:1,2', 'title:"1,2"'],
    ['ti:x,1,2', 'title:("x" AND "1,2")'],
    ['ti:a,b', 'title:("a" AND "b")'],
    ['ti:a;b', 'title:("a" AND "b")'],
    ['ti:1,b', 'title:("1" AND "b")'],
    ['ti:a,2', 'title:("a" AND "2")'],
    ['ti:1,,2', 'title:("1" AND "2")'],
    ['ti:1/2', 'title:("1" AND "2")'],
    ['ti:1-2', 'title:("1" AND "2")'],
  ])('splits %j at a separator unless a number holds it', (query, matchExpr) => {
    expect(mirrored(query).matchExpr).toBe(matchExpr);
  });

  it.each([
    // Live ti:Sobolev<c>Poincaré matches 0 for each: arXiv keeps the value one word.
    ['ti:Sobolev.Poincaré', 'title:"Sobolev.Poincaré"'],
    ["ti:O'Brien", `title:"O'Brien"`],
    ['ti:x’y', 'title:"x’y"'],
    ['ti:x·y', 'title:"x·y"'],
    // Unmeasured characters keep the phrase.
    ['ti:x:y', 'title:"x:y"'],
    // A quoted value stays one phrase.
    ['ti:"Sobolev/Poincaré"', 'title:"Sobolev/Poincaré"'],
    ['ti:"Sobolev—Poincaré"', 'title:"Sobolev—Poincaré"'],
    ['abs:"x,b"', 'abstract:"x,b"'],
    ['"x/y"', split('x/y')],
    ['all:"x/y"', allCols('x/y')],
  ])('keeps %j one phrase', (query, matchExpr) => {
    expect(mirrored(query).matchExpr).toBe(matchExpr);
  });

  it.each([
    // Live ti:state/of/the/art matches the 1,175 papers of ti:state AND ti:art.
    ['ti:state/of/the/art', 'title:("state" AND "art")'],
    ['abs:x/.', 'abstract:"x"'],
    ['co:x//y', 'comment:("x" AND "y")'],
    ['jr:Phys.~Rev.', 'journal_ref:("Phys." AND "Rev.")'],
  ])('leaves the dropped and empty parts of %j out', (query, matchExpr) => {
    expect(mirrored(query).matchExpr).toBe(matchExpr);
  });

  it.each([
    // All five columns AND the parts within themselves; live all:Sobolev/Poincaré
    // (598) equals the per-field OR, not all:Sobolev AND all:Poincaré (641).
    ['all:x/y', perColumn(['x', 'y'], ['x', 'y'])],
    ['x/y', perColumn(['x', 'y'], ['x', 'y'])],
    ['all:Sobolev/Poincaré', perColumn(['Sobolev', 'Poincaré'], ['sobolev', 'poincare'])],
    ['Sobolev/Poincaré', perColumn(['Sobolev', 'Poincaré'], ['sobolev', 'poincare'])],
    // Unicode dashes split all five columns like `/` (issue #150).
    ['all:Sobolev—Poincaré', perColumn(['Sobolev', 'Poincaré'], ['sobolev', 'poincare'])],
    ['Sobolev—Poincaré', perColumn(['Sobolev', 'Poincaré'], ['sobolev', 'poincare'])],
    ['all:Sobolev−Poincaré', perColumn(['Sobolev', 'Poincaré'], ['sobolev', 'poincare'])],
    ['Sobolev\u2011Poincaré', perColumn(['Sobolev', 'Poincaré'], ['sobolev', 'poincare'])],
    ['all:Sobolev\u2E3APoincaré', perColumn(['Sobolev', 'Poincaré'], ['sobolev', 'poincare'])],
    ['all:Sobolev\u301CPoincaré', perColumn(['Sobolev', 'Poincaré'], ['sobolev', 'poincare'])],
    ['all:Sobolev\uFE58Poincaré', perColumn(['Sobolev', 'Poincaré'], ['sobolev', 'poincare'])],
    ['all:Sobolev\uFF0DPoincaré', perColumn(['Sobolev', 'Poincaré'], ['sobolev', 'poincare'])],
    ['all:state/of/the/art', perColumn(['state', 'art'], ['state', 'art'])],
    // The authors arm drops a word arXiv's index drops whatever its stem shield (#112).
    ['all:the/quantum', perColumn(['quantum'], ['quantum'])],
    ['the/quantum', perColumn(['quantum'], ['quantum'])],
    ['quantum,and,gravity', perColumn(['quantum', 'gravity'], ['quantum', 'gravity'])],
    ['all:X-ray/in/Gamma', perColumn(['X', 'ray', 'Gamma'], [`x${PUA_HYPHEN}ray`, 'gamma'])],
    ['all:a,b', perColumn(['a', 'b'], ['a', 'b'])],
    // The fold keeps a hyphen inside an author's word, so only the other separators split that arm.
    ['all:x-ray', perColumn(['x', 'ray'], [`x${PUA_HYPHEN}ray`])],
    ['all:x-ray/gamma', perColumn(['x', 'ray', 'gamma'], [`x${PUA_HYPHEN}ray`, 'gamma'])],
    // An authors arm the fold leaves only dropped words keeps its phrase.
    ['all:Ön/Äs', perColumn(['Ön', 'Äs'], ['on/as'])],
    ['Ön/Äs', perColumn(['Ön', 'Äs'], ['on/as'])],
    ['Tö/Ín', perColumn(['Tö', 'Ín'], ['to/in'])],
    ['a x/y', `"a" OR ${perColumn(['x', 'y'], ['x', 'y'])}`],
    ['ti:q AND all:x/y', `title:"q" AND ${perColumn(['x', 'y'], ['x', 'y'])}`],
    // A value that does not split emits what it always has.
    ['all:1,2', allCols('1,2')],
    ['1,2', '"1,2"'],
  ])('emits %j with each column holding every part', (query, matchExpr) => {
    expect(mirrored(query).matchExpr).toBe(matchExpr);
  });

  it.each([
    ['ti:/', 'empty_field_value'],
    ['ti:,;', 'empty_field_value'],
    ['all:/', 'empty_field_value'],
    ['x AND co:+', 'empty_field_value'],
    ['/', 'empty_phrase'],
    ['x OR &', 'empty_phrase'],
    ['ti:of/the', 'stopword_term'],
    ['of+the', 'stopword_term'],
    ['all:the,of', 'stopword_term'],
    // Unicode dashes route live when no searchable part remains (issue #150).
    ['ti:—', 'empty_field_value'],
    ['—', 'empty_phrase'],
    ['ti:of—the', 'stopword_term'],
    ['all:of−the', 'stopword_term'],
    // An author value of two words still goes live; a hyphenated one stays (issue #106).
    ['au:jarillo/herrero', 'multiword_author'],
    ['au:jarillo,herrero', 'multiword_author'],
    ['au:jarillo—herrero', 'multiword_author'],
  ])('routes %j live: no part of its value is left to match (%s)', (query, reason) => {
    expect(translateQuery(query)).toEqual({ route: 'live', reason });
  });

  it.each(UNICODE_DASHES)(
    'routes au:jarillo<dash>herrero live as multiword_author for %j (issue #150)',
    (dash) => {
      expect(translateQuery(`au:jarillo${dash}herrero`)).toEqual({
        route: 'live',
        reason: 'multiword_author',
      });
    },
  );

  it('keeps a hyphenated author value one word on the mirror', () => {
    expect(mirrored('au:jarillo-herrero').matchExpr).toBe(au(`jarillo${PUA_HYPHEN}herrero`));
  });
});

describe('translateQuery on a seeded mirror matches a split value within one column (issue #113)', () => {
  let dir: string;
  let store: MirrorStore;
  /** Each paper's label → its title, authors, and abstract. */
  const PAPERS = new Map([
    ['title both', ['Sobolev Poincaré inequalities', 'Ada Lovelace', 'Bounds on operators.']],
    ['title and', ['Sobolev and Poincaré constants', 'Ada Lovelace', 'Bounds on operators.']],
    ['abstract both', ['Elliptic bounds', 'Ada Lovelace', 'A Sobolev Poincaré estimate.']],
    ['authors both', ['Elliptic bounds', 'Sobolev Poincaré', 'Bounds on operators.']],
    ['title one, abstract other', ['Sobolev spaces', 'Ada Lovelace', 'Poincaré constants.']],
    ['title one', ['Sobolev spaces', 'Ada Lovelace', 'Bounds on operators.']],
  ]);
  const ids = [...PAPERS.keys()].map((_, i) => `2501.0000${i + 1}`);
  const labelOf = new Map(ids.map((id, i) => [id, [...PAPERS.keys()][i]]));

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'arxiv-query-split-'));
    store = await MirrorStore.open(join(dir, 'mirror.db'));
    store.applyBatch(
      [...PAPERS.values()].map(
        ([title, authors, abstract], i): ArxivRawRecord => ({
          paper_id: ids[i] as string,
          identifier: `oai:arXiv.org:${ids[i]}`,
          datestamp: '2025-01-02',
          title: title as string,
          authors: authors as string,
          abstract: abstract as string,
          categories: 'math.AP',
          versions: [{ version: 'v1', date: '2025-01-02T00:00:00Z' }],
        }),
      ),
      [],
    );
  });

  afterAll(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const labelsFor = (query: string): string[] =>
    mirrorIds(store, mirrored(query))
      .map((id) => labelOf.get(id) ?? id)
      .sort();

  it.each([
    ['ti:Sobolev/Poincaré', ['title and', 'title both']],
    ['abs:Sobolev/Poincaré', ['abstract both']],
    ['all:Sobolev/Poincaré', ['abstract both', 'authors both', 'title and', 'title both']],
    ['Sobolev/Poincaré', ['abstract both', 'authors both', 'title and', 'title both']],
    ['ti:Sobolev—Poincaré', ['title and', 'title both']],
    ['all:Sobolev—Poincaré', ['abstract both', 'authors both', 'title and', 'title both']],
    ['Sobolev—Poincaré', ['abstract both', 'authors both', 'title and', 'title both']],
    // The authors arm keeps a hyphenated value one word, which no author list here holds.
    ['all:Sobolev-Poincaré', ['abstract both', 'title and', 'title both']],
    ['Sobolev-Poincaré', ['abstract both', 'title and', 'title both']],
  ])('answers %s from papers holding every part in one field', (query, expected) => {
    expect(labelsFor(query)).toEqual(expected);
    expect(labelsFor(query)).not.toContain('title one, abstract other');
  });
});

// Issue #107 — arXiv's author search folds accents, then German `ae`/`oe`/`ue`
// (`ue` kept after a vowel, `y`, or `q`), then Scandinavian `aa`/`ao`/`oo`; its
// title and abstract search folds none of them.
describe('translateQuery — author spellings arXiv folds (issue #107)', () => {
  /** An unprefixed term whose authors arm folds: the other four columns keep it as written. */
  const splitArms = (value: string, folded: string): string =>
    `({title abstract comment journal_ref}:"${value}" OR ${au(folded)})`;

  it.each([
    ['au:Mueller', au('muller')],
    ['au:Müller', au('muller')],
    ['au:Muller', au('muller')],
    ['au:MUELLER AND cat:hep-lat', au('muller')],
    ['au:Kjargaard', au('kjargard')],
    ['au:Kjærgaard', au('kjargard')],
    ['au:Noerskov', au('norskov')],
    ['au:João', 'authors:"joa"'],
    ['au:Joa', 'authors:"joa"'],
    ['au:Michaël', au('michal')],
    ['au:Moore', au('more')],
    ['au:Hänsch', au('hansch')],
    ['au:Argüelles', au('argulles')],
    // Kept apart, as arXiv keeps them.
    ['au:Yue', au('yue')],
    ['au:Bauer', au('bauer')],
    ['au:Jacques', au('jacques')],
    ['au:Lee', au('lee')],
    ['all:Mueller', allCols('Mueller', 'muller')],
    ['all:Gao', allCols('Gao', 'ga')],
    ['Mueller', splitArms('Mueller', 'muller')],
    ['Michael', splitArms('Michael', 'michal')],
    ['good', splitArms('good', 'god')],
    ['"Jens Nørskov"', splitArms('Jens Nørskov', 'jens norskov')],
    // A term the fold only lowers still splits: the shield changes its authors arm (#112).
    ['transformer', splitArms('transformer', 'transformer')],
    ['Transformer', splitArms('Transformer', 'transformer')],
    ['QUANTUM', splitArms('QUANTUM', 'quantum')],
    ['"Deep Learning"', splitArms('Deep Learning', 'deep learning')],
    ['İnan', splitArms('İnan', 'inan')],
  ])('emits %j with its author value folded as arXiv folds it', (query, matchExpr) => {
    expect(mirrored(query).matchExpr).toBe(matchExpr);
  });

  it.each([
    // Titles, abstracts, comments, and journal refs keep every spelling as written.
    ['ti:Mueller', 'title:"Mueller"'],
    ['abs:Mueller', 'abstract:"Mueller"'],
    ['ti:Moore', 'title:"Moore"'],
    ['co:Kjærgaard', 'comment:"Kjærgaard"'],
    ['jr:Nørskov', 'journal_ref:"Nørskov"'],
    // An unprefixed term the fold only lowers, holding no shielded letter, splits into no arms.
    ['Bob', '"Bob"'],
    ['"Bob Kaz"', '"Bob Kaz"'],
  ])('emits %j as it always has', (query, matchExpr) => {
    expect(mirrored(query).matchExpr).toBe(matchExpr);
  });

  // The fold maps letters to letters, so a value keeps its word count and stays a word or not.
  it.each([
    ['au:"Müller J"', 'multiword_author'],
    ['au:Mueller_J', 'multiword_author'],
    ['au:of', 'stopword_term'],
    ['au:OF', 'stopword_term'],
  ])('routes %j live as before (%s)', (query, reason) => {
    expect(translateQuery(query)).toEqual({ route: 'live', reason });
  });
});

// Issue #123 — relevance tests a match's title for an exact match only when it
// is at most twice as long as the longest value that can mark it.
describe('translateQuery — the exact-title length bound (issue #123)', () => {
  it.each([
    ['ti:"attention can help us now"', 50],
    ['"attention can help us now"', 50],
    ['all:"attention can help us now"', 50],
    ['ti:zeta', 8],
    ['ti:zeta OR abs:"much longer abstract phrase"', 8],
    ['ti:graph AND ti:"neural networks"', 30],
    ['graph AND au:hinton', 10],
    // An unquoted hyphenated value counts whole, as a title spells it.
    ['ti:x-ray', 10],
    // The right of an ANDNOT marks nothing in a match.
    ['ti:graph ANDNOT ti:"much longer negated phrase"', 10],
    ['(graph ANDNOT "much longer negated phrase") AND ti:x', 10],
    ['a AND cat:cs.LG ANDNOT "much longer negated phrase"', 2],
    // Lifted filters take no part.
    ['ti:graph AND cat:cs.LG AND submittedDate:[202001010000 TO 202101010000]', 10],
    // Characters as SQLite's length() counts them: 𝔽 is one, two UTF-16 units.
    ['ti:"𝔽 fields"', 16],
    // The quoting trims the whitespace around a phrase.
    ['ti:"  spaced  "', 12],
  ])('bounds %j at %i', (query, bound) => {
    expect(mirrored(query).titleLengthBound).toBe(bound);
  });

  it.each([
    'au:hinton',
    'abs:"attention can help us now"',
    'co:icml OR jr:nature',
    'au:hinton ANDNOT ti:survey',
    'cat:cs.LG',
    'submittedDate:[202001010000 TO 202101010000]',
  ])('sets no bound for %j, where no positive value reaches the title', (query) => {
    expect(mirrored(query)).not.toHaveProperty('titleLengthBound');
  });
});

describe('translateQuery — linear on caller-sized input (issue #65)', () => {
  /** Thread CPU microseconds spent translating `input` once. */
  const cpuOf = (input: string): number => {
    const before = process.threadCpuUsage();
    translateQuery(input);
    const spent = process.threadCpuUsage(before);
    return spent.user + spent.system;
  };

  it.each([
    ['an opener with no closer', (n: number) => '('.repeat(n)],
    ['nested openers around a term', (n: number) => `${'('.repeat(n / 2)}a${')'.repeat(n / 2)}`],
    [
      'nested openers around a cat:',
      (n: number) => `${'('.repeat(n / 8)}cat:cs.LG${')'.repeat(n / 8)}`,
    ],
    ['a long line ending in a break', (n: number) => `${'§1 x'.repeat(n / 4)}\ny`],
    ['breaks throughout', (n: number) => '  \r\n'.repeat(n / 4)],
    ['overlapping field prefixes', (n: number) => 'cat:ti:'.repeat(n / 7)],
    ['conjunct cat: operands', (n: number) => `${'cat:cs.LG AND '.repeat(n / 14)}x`],
    [
      'OR-ed cat: operands in nested groups',
      (n: number) => `${'(cat:cs.LG OR '.repeat(n / 15)}cat:cs.AI${')'.repeat(n / 15)}`,
    ],
    ['operators with no operands', (n: number) => 'AND OR ANDNOT '.repeat(n / 14)],
    ['an unclosed quote', (n: number) => `"${'a '.repeat(n / 2)}`],
    // Issue #82 — the right-grouped tree, the AND NOT lookahead, and the residual pass.
    ['a long run of AND NOT', (n: number) => `${'x AND NOT '.repeat(n / 10)}y`],
    ['AND before a gap of whitespace', (n: number) => `x AND${' '.repeat(n)}y`],
    ['a long operator chain', (n: number) => `${'x ANDNOT y OR z AND '.repeat(n / 20)}w`],
    ['adjacent operands', (n: number) => 'x '.repeat(n / 2)],
    ['lowercase operator words', (n: number) => 'a andnot b AndNot c '.repeat(n / 20)],
    ['a dropped word at the end', (n: number) => `${'x AND '.repeat(n / 6)}of`],
    [
      'a negation folded through a long conjunct chain',
      (n: number) => `${'x AND '.repeat(n / 6)}cat:cs.LG ANDNOT y`,
    ],
    ['groups emptied by a lift', (n: number) => `${'(cat:cs.LG AND x) AND '.repeat(n / 22)}y`],
    [
      'nested groups of AND NOT',
      (n: number) => `${'(a AND NOT '.repeat(n / 11)}b${')'.repeat(n / 11)}`,
    ],
    // Issue #96 — the au: word scan.
    ['one long author word', (n: number) => `au:"${'x'.repeat(n)}"`],
    ['an author word ending in a second', (n: number) => `au:"${'7'.repeat(n)} y"`],
    ['a hyphen run in an author value', (n: number) => `au:${'a-'.repeat(n / 2)}`],
    ['separators throughout an author value', (n: number) => `au:"${'. '.repeat(n / 2)}"`],
    ['many one-word author operands', (n: number) => `${'au:hinton AND '.repeat(n / 14)}x`],
    // Issue #132 — the date range patterns, each bound and gap unclosed in turn.
    ['a date range of one digit run', (n: number) => `submittedDate:[${'1'.repeat(n)}`],
    ['a date range opening on a gap', (n: number) => `lastUpdatedDate:[${' '.repeat(n)}1`],
    ['a date range with a gap for TO', (n: number) => `lastUpdatedDate:[1${' '.repeat(n)}TO`],
    ['a date range with no close', (n: number) => `submittedDate:[1 TO 2${' '.repeat(n)}`],
    ['repeated date range openers', (n: number) => 'submittedDate:[1 TO '.repeat(n / 20)],
    ['complete date ranges', (n: number) => 'lastUpdatedDate:[2024 TO 2025] '.repeat(n / 31)],
  ])('stays linear for %s from 5k to 320k characters', (_shape, build) => {
    // Warm the JIT so the first size is not charged for compilation.
    for (let i = 0; i < 3; i++) translateQuery(build(5_000));
    const sizes = [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 320_000];
    const spent: number[] = [];
    for (const size of sizes) {
      const input = build(size);
      const cpu = Math.min(cpuOf(input), cpuOf(input));
      // 320k characters of any shape inside half a second of CPU.
      expect(cpu, `${size} characters`).toBeLessThan(500_000);
      spent.push(Math.max(cpu, 1));
    }
    const ratio = (spent.at(-1) ?? 1) / (spent[0] ?? 1);
    expect(ratio, JSON.stringify(spent)).toBeLessThan(256);
  });
});

describe('translateQuery → FTS5 parser parity (issue #13)', () => {
  let dir: string;
  let store: MirrorStore;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'arxiv-query-parity-'));
    store = await MirrorStore.open(join(dir, 'mirror.db'));
  });

  afterAll(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const cases: string[] = [
    // All five failing shapes from issue #13.
    'language all:automated',
    'all:language "language" all:automated',
    'all:dark matter',
    '(foo) (bar)',
    'bar (all:foo)',
    // Adjacency combinations beyond the issue's table — exercise every
    // paren-form ↔ paren-form / paren ↔ phrase boundary direction.
    'all:foo all:bar',
    '(a) all:b',
    'all:b (a)',
    '(a) "phrase"',
    '"phrase" (a)',
    'a ANDNOT all:b',
    'all:b ANDNOT a',
    'attention OR all:transformer',
    'all:transformer OR attention',
    // Plus a sampling of existing shapes that must continue to parse.
    'hello',
    'foo bar',
    'foo OR bar',
    'a AND b',
    'a ANDNOT b',
    'ti:transformer',
    '(a OR b) AND c',
    'all:dark',
    'ti:foo bar',
    // cat: extraction leaves an FTS expression behind:
    'attention AND cat:cs.LG',
    // The issue #14 shapes the mirror still answers — cat: extraction inside
    // parens. Those that OR a cat: with a term route live (#65, above).
    '(cat:cs.LG AND term)',
    '(cat:cs.LG)',
    '(cat:cs.LG OR cat:cs.AI)',
    // Broader #14 cleanup combinations beyond the issue's table.
    'cat:cs.LG AND a',
    'a AND cat:cs.LG',
    'cat:cs.LG',
    'cat:cs.LG OR cat:cs.AI OR cat:cs.CL',
    'a AND cat:cs.LG AND b',
    'term AND (cat:cs.LG)',
    '(cat:cs.LG) AND term',
    '(a AND (cat:cs.LG))',
    '(cat:cs.LG AND cat:cs.AI)',
    'all:dark AND cat:cs.LG',
    // Issue #37 — co:/jr: route to FTS columns that only exist from schema v3.
    'co:ICML',
    'jr:Nature',
    'co:"12 pages"',
    'co:accepted AND jr:Nature',
    '(co:ICML OR jr:Nature) AND cat:cs.LG',
    'all:dark',
    // Issue #65 — the grouping an ANDNOT's right operand needs, and the joins a
    // lifted conjunct leaves behind.
    'a ANDNOT b AND c',
    'a ANDNOT b c',
    'a ANDNOT b AND (c OR d)',
    'a OR b ANDNOT c AND d',
    'a ANDNOT all:b AND all:c',
    'au:hinton AND cat:cs.LG ANDNOT ti:survey',
    '(cat:cs.LG AND (a ANDNOT b)) AND c',
    // Issue #82 — arXiv's grammar: adjacency as OR, one precedence grouped right,
    // operator words only in uppercase, a negation folded into its conjunct.
    'a b c',
    'a AND b OR c ANDNOT d',
    'a ANDNOT b ANDNOT c ANDNOT d',
    'a OR b AND c andnot d',
    'a AND NOT b',
    'a AND cat:cs.LG AND cat:cs.AI ANDNOT c',
    'all:a (b) all:c',
  ];

  it.each(cases)('emitted FTS5 expression parses for %s', (q) => {
    const { matchExpr } = mirrored(q);
    if (matchExpr === undefined) return;
    expect(() =>
      store.search({
        matchExpr,
        categoryGroups: [],
        limit: 1,
        offset: 0,
        sortBy: 'relevance',
        sortOrder: 'descending',
      }),
    ).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// An independent reading of arXiv's classic-API grammar (issue #82), written
// without the translator's lexer or parser: a recursive-descent parse of a
// well-formed query, evaluated over plain word lists. Adjacency is OR, AND / OR
// / ANDNOT share one precedence grouped right, `AND NOT` is ANDNOT, and only
// uppercase words are operators.
// ---------------------------------------------------------------------------

type RefExpr =
  | { op: 'AND' | 'OR' | 'ANDNOT'; left: RefExpr; right: RefExpr }
  | { field: 'ti' | 'au' | 'abs' | 'co' | 'jr' | 'all'; words: string[] }
  | { field: 'cat'; code: string }
  | { field: 'date'; fromMs: number; toMs: number };

interface RefPaper {
  cats: string[];
  fields: Record<'ti' | 'au' | 'abs' | 'co' | 'jr', string[]>;
  id: string;
  publishedMs: number;
}

const REF_TOKEN = /\(|\)|submittedDate:\[\d{12} TO \d{12}\]|(?:[a-z]+:)?"[^"]*"|[^\s()]+/g;
const REF_OPERATORS = new Set(['AND', 'OR', 'ANDNOT']);
const REF_FIELDS = new Set(['ti', 'au', 'abs', 'co', 'jr', 'all', 'cat']);

const stampMs = (stamp: string): number =>
  Date.UTC(
    Number(stamp.slice(0, 4)),
    Number(stamp.slice(4, 6)) - 1,
    Number(stamp.slice(6, 8)),
    Number(stamp.slice(8, 10)),
    Number(stamp.slice(10, 12)),
  );

/** arXiv's parse of a well-formed query, or undefined for one it has no grouping for. */
function refParse(query: string): RefExpr | undefined {
  const tokens: string[] = [];
  for (const t of query.match(REF_TOKEN) ?? []) {
    if (t === 'NOT' && tokens.at(-1) === 'AND') tokens[tokens.length - 1] = 'ANDNOT';
    else tokens.push(t);
  }
  let i = 0;
  const leaf = (t: string): RefExpr => {
    const date = /^submittedDate:\[(\d{12}) TO (\d{12})\]$/.exec(t);
    if (date)
      return { field: 'date', fromMs: stampMs(date[1] ?? ''), toMs: stampMs(date[2] ?? '') };
    const prefixed = /^([a-z]+):(.*)$/s.exec(t);
    const field = prefixed && REF_FIELDS.has(prefixed[1] ?? '') ? (prefixed[1] as string) : 'all';
    const value = (prefixed && field === prefixed[1] ? (prefixed[2] ?? '') : t).replace(
      /^"|"$/g,
      '',
    );
    if (field === 'cat') return { field: 'cat', code: value };
    return {
      field: field as 'ti' | 'au' | 'abs' | 'co' | 'jr' | 'all',
      words: value.toLowerCase().split(/\s+/).filter(Boolean),
    };
  };
  const primary = (): RefExpr | undefined => {
    const t = tokens[i++];
    if (t === undefined || t === ')' || REF_OPERATORS.has(t)) return;
    if (t !== '(') return leaf(t);
    const inner = expr();
    return tokens[i++] === ')' ? inner : undefined;
  };
  const expr = (): RefExpr | undefined => {
    const left = primary();
    if (!left || tokens[i] === undefined || tokens[i] === ')') return left;
    let op: 'AND' | 'OR' | 'ANDNOT' = 'OR';
    if (REF_OPERATORS.has(tokens[i] as string)) op = tokens[i++] as typeof op;
    const right = expr();
    return right && { op, left, right };
  };
  const parsed = expr();
  return i === tokens.length ? parsed : undefined;
}

/** The ids of the papers arXiv's parse selects. */
function refEval(expr: RefExpr, papers: readonly RefPaper[]): Set<string> {
  if ('op' in expr) {
    const left = refEval(expr.left, papers);
    const right = refEval(expr.right, papers);
    if (expr.op === 'OR') return new Set([...left, ...right]);
    return new Set([...left].filter((id) => right.has(id) === (expr.op === 'AND')));
  }
  const holds = (paper: RefPaper): boolean => {
    switch (expr.field) {
      case 'date':
        return paper.publishedMs >= expr.fromMs && paper.publishedMs <= expr.toMs;
      case 'cat': {
        const code = expr.code;
        return paper.cats.some((c) =>
          code.endsWith('.*')
            ? c.startsWith(code.slice(0, -1))
            : c === code || (!code.includes('.') && c.startsWith(`${code}.`)),
        );
      }
      default: {
        const columns =
          expr.field === 'all' ? Object.values(paper.fields) : [paper.fields[expr.field]];
        const words = expr.words;
        return columns.some((column) =>
          column.some((_, start) => words.every((w, k) => column[start + k] === w)),
        );
      }
    }
  };
  return new Set(papers.filter(holds).map((p) => p.id));
}

/** A small seeded PRNG, so every run draws the same queries. */
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/**
 * Words arXiv indexes. Its dropped words (`or`, `and`, `not`, …) route live on
 * their own and are pinned by the stopword cases above, so the differential
 * keeps measuring the grammar; `andnot` still covers case-sensitive operators.
 */
const FUZZ_WORDS = ['quantum', 'graph', 'neural', 'andnot'];
/** How a word may be spelled in a query: never as an uppercase operator word. */
const FUZZ_SPELLINGS: Record<string, string[]> = {
  quantum: ['quantum', 'Quantum', 'QUANTUM'],
  graph: ['graph'],
  neural: ['neural', 'Neural'],
  andnot: ['andnot', 'AndNot', 'andNOT'],
};
const FUZZ_PAPER_CATS = ['cs.LG', 'cs.AI', 'math.AG', 'math.CO', 'quant-ph', 'math', 'cs'];
/** `zzz.*` names no code, so it reaches the mirror only beside a code that does. */
const FUZZ_QUERY_CATS = ['cs.LG', 'cs.AI', 'math.AG', 'quant-ph', 'cs', 'math', 'math.*', 'zzz.*'];
const FUZZ_PREFIXES = ['', '', '', 'ti:', 'au:', 'abs:', 'co:', 'jr:', 'all:'];
const FUZZ_JOINS = ['AND', 'OR', 'ANDNOT', 'AND NOT', '', ''];
const FUZZ_SPACES = [' ', ' ', ' ', '  ', '\t', '\n'];

/** A random well-formed query over the fuzz vocabulary, every operator, case, paren, and prefix shape included. */
function fuzzQuery(rand: () => number): string {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T;
  const word = () => pick(FUZZ_SPELLINGS[pick(FUZZ_WORDS)] ?? []);
  const year = () => 2019 + Math.floor(rand() * 5);
  const operand = (depth: number): string => {
    const roll = rand();
    if (depth < 2 && roll < 0.2) return `(${pick(['', ' '])}${expr(depth + 1)}${pick(['', ' '])})`;
    if (roll < 0.32) return `cat:${pick(FUZZ_QUERY_CATS)}`;
    if (roll < 0.38) {
      const from = year();
      return `submittedDate:[${from}01010000 TO ${from + Math.floor(rand() * 3)}06300000]`;
    }
    const prefix = pick(FUZZ_PREFIXES);
    if (rand() < 0.25) return `${prefix}"${word()}${rand() < 0.5 ? ` ${word()}` : ''}"`;
    return `${prefix}${word()}`;
  };
  const expr = (depth: number): string => {
    let out = operand(depth);
    const extra = Math.floor(rand() * 4);
    for (let k = 0; k < extra; k++) {
      const joinWord = pick(FUZZ_JOINS);
      out += joinWord ? `${pick(FUZZ_SPACES)}${joinWord}${pick(FUZZ_SPACES)}` : pick(FUZZ_SPACES);
      out += operand(depth);
    }
    return out;
  };
  return expr(0);
}

/** `count` random papers over the fuzz vocabulary. */
function fuzzPapers(
  rand: () => number,
  count: number,
): { records: ArxivRawRecord[]; papers: RefPaper[] } {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T;
  const text = (max: number) =>
    Array.from({ length: 1 + Math.floor(rand() * max) }, () => pick(FUZZ_WORDS));
  const records: ArxivRawRecord[] = [];
  const papers: RefPaper[] = [];
  for (let i = 0; i < count; i++) {
    const id = `2409.${String(i + 1).padStart(5, '0')}`;
    const fields = {
      ti: text(4),
      au: text(2),
      abs: text(5),
      co: rand() < 0.5 ? text(2) : [],
      jr: rand() < 0.3 ? text(2) : [],
    };
    const cats = [
      ...new Set([pick(FUZZ_PAPER_CATS), ...(rand() < 0.4 ? [pick(FUZZ_PAPER_CATS)] : [])]),
    ];
    const date = new Date(
      Date.UTC(2019 + Math.floor(rand() * 5), Math.floor(rand() * 12), 1 + Math.floor(rand() * 28)),
    );
    records.push({
      paper_id: id,
      identifier: `oai:arXiv.org:${id}`,
      datestamp: date.toISOString().slice(0, 10),
      title: fields.ti.join(' '),
      authors: fields.au.join(' '),
      abstract: fields.abs.join(' '),
      ...(fields.co.length > 0 && { comments: fields.co.join(' ') }),
      ...(fields.jr.length > 0 && { journal_ref: fields.jr.join(' ') }),
      categories: cats.join(' '),
      versions: [{ version: 'v1', date: date.toISOString() }],
    });
    papers.push({ id, fields, cats, publishedMs: date.getTime() });
  }
  return { records, papers };
}

/** The ids the store returns for a translation the mirror answers. */
function mirrorIds(store: MirrorStore, query: MirrorQuery): string[] {
  const { papers } = store.search({
    ...(query.matchExpr !== undefined && { matchExpr: query.matchExpr }),
    categoryGroups: query.categoryGroups.filter((group) => group.length > 0),
    ...(query.published.from !== undefined && { publishedFrom: query.published.from }),
    ...(query.published.to !== undefined && { publishedTo: query.published.to }),
    limit: 1_000,
    offset: 0,
    sortBy: 'relevance',
    sortOrder: 'descending',
  });
  return papers.map((p) => p.id).sort();
}

describe('translateQuery on a seeded mirror returns the set of arXiv’s parse (issue #82)', () => {
  let dir: string;
  let store: MirrorStore;
  const TITLES = [
    'quantum',
    'graph',
    'neural',
    'quantum neural',
    'graph neural',
    'quantum graph',
    'quantum graph neural',
    'unrelated',
  ];

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'arxiv-query-grammar-'));
    store = await MirrorStore.open(join(dir, 'mirror.db'));
    const record = (id: string, title: string, abstract: string): ArxivRawRecord => ({
      paper_id: id,
      identifier: `oai:arXiv.org:${id}`,
      datestamp: '2024-01-22',
      title,
      authors: 'Ada Lovelace',
      abstract,
      categories: 'cs.LG',
      versions: [{ version: 'v1', date: '2024-01-22T00:00:00Z' }],
    });
    store.applyBatch(
      [
        ...TITLES.map((title, i) => record(`2410.0000${i + 1}`, title, 'abstract text')),
        // Unmatched filler, so each title word is rare enough for BM25 to weigh.
        ...Array.from({ length: 12 }, (_, i) =>
          record(`2410.100${String(i).padStart(2, '0')}`, 'filler paper', 'abstract text'),
        ),
      ],
      [],
    );
  });

  afterAll(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  /** Each titled paper's id; a filler paper reads back as its own id, never a title. */
  const titleOf = new Map(TITLES.map((title, i) => [`2410.0000${i + 1}`, title]));
  const titlesFor = (query: string): string[] =>
    mirrorIds(store, mirrored(query)).map((id) => titleOf.get(id) ?? id);

  it.each([
    [
      'ti:quantum ti:graph',
      [
        'quantum',
        'graph',
        'quantum neural',
        'graph neural',
        'quantum graph',
        'quantum graph neural',
      ],
    ],
    [
      'ti:quantum AND ti:graph OR ti:neural',
      ['quantum neural', 'quantum graph', 'quantum graph neural'],
    ],
    ['ti:quantum ANDNOT ti:graph OR ti:neural', ['quantum']],
    [
      'ti:quantum ANDNOT ti:graph ANDNOT ti:neural',
      ['quantum', 'quantum neural', 'quantum graph neural'],
    ],
    // Already agreed before arXiv's grammar was adopted, and still does.
    [
      'ti:quantum OR ti:graph ANDNOT ti:neural',
      ['quantum', 'graph', 'quantum neural', 'quantum graph', 'quantum graph neural'],
    ],
  ])('answers %s with the papers arXiv’s echoed parse selects', (query, expected) => {
    expect(titlesFor(query)).toEqual(expected);
  });

  it('ranks papers holding every adjacent term first by relevance', () => {
    const { papers, total } = store.search({
      matchExpr: mirrored('quantum graph').matchExpr as string,
      limit: 10,
      offset: 0,
      sortBy: 'relevance',
      sortOrder: 'descending',
    });
    expect(total).toBe(6);
    expect(
      papers
        .slice(0, 2)
        .map((p) => p.title)
        .sort(),
    ).toEqual(['quantum graph', 'quantum graph neural']);
  });
});

// Issue #112 — arXiv stems title, abstract, and all-fields words with Porter
// (1980): live, `ti:twisting ANDNOT ti:twisted` and `ti:general ANDNOT
// ti:generation` return 0, `ti:exactly ANDNOT ti:exact` 1,573. Its comment,
// journal-ref, and author search matches a word as written. The mirror stems
// every column with FTS5's `porter`, and the author fold shields `authors` from
// it, so the stemmed and unstemmed fields answer as arXiv's do, bar `co:` and
// `jr:`, which stem on the mirror only.
describe('translateQuery on a seeded mirror — words stemmed as arXiv stems them (issue #112)', () => {
  let dir: string;
  let store: MirrorStore;
  /** Each paper's title, authors, abstract, and comment, keyed by the last digits of its id. */
  const PAPERS: Readonly<Record<string, readonly [string, string, string, string]>> = {
    '01': ['Twisted bilayer graphene', 'J. Williams', 'Exactly solvable lattices.', 'Accepts'],
    '02': ['Twists of elliptic curves', 'K. William', 'An exact sequence.', 'Accepted'],
    '03': ['Twisting moduli spaces', 'P. Novotný', 'General relativity.', ''],
    '04': ['Generation of entanglement', 'P. Lopez-Ramos', 'Neural networks for codes.', ''],
    '05': ['Exact results', "D. O'Reilly", 'A neural network.', ''],
    '06': ['Exactly solvable models', 'M. Lopez-Ramo', 'Generic bounds.', ''],
    '07': ['Neural network pruning', 'A. Novotni', 'Twist defects.', ''],
    // `Reilli` is what Porter makes of `Reilly`.
    '08': ['Unrelated filler', 'B. Other, E. Reilli', 'Filler text.', ''],
    // Letters outside U+00C0–U+017F the tokenizer folds to a letter the shield follows.
    '09': ['Lattice gauge fields', 'C. Pătraș', 'Plaquette sums.', ''],
    '10': ['Quark masses', 'D. Patra', 'Lattice sums.', ''],
    '11': ['Spin chains', 'T. Nguyễn', 'Bethe roots.', ''],
    '12': ['Spin ladders', 'V. Kỳ', 'Bethe roots.', ''],
    // `ả` folds to the `a` of a Scandinavian pair, so `Thảo` is `Tha` to arXiv.
    '13': ['Spin glasses', 'H. Thảo', 'Replica bounds.', ''],
  };
  const idOf = (key: string) => `2412.000${key}`;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'arxiv-query-stemming-'));
    store = await MirrorStore.open(join(dir, 'mirror.db'));
    store.applyBatch(
      Object.entries(PAPERS).map(([key, [title, authors, abstract, comment]]) => ({
        paper_id: idOf(key),
        identifier: `oai:arXiv.org:${idOf(key)}`,
        datestamp: '2024-12-01',
        title,
        authors,
        abstract,
        ...(comment && { comments: comment }),
        categories: 'cs.LG',
        versions: [{ version: 'v1', date: '2024-12-01T00:00:00Z' }],
      })),
      [],
    );
  });

  afterAll(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  /** The keys of the papers the mirror returns for `query`, sorted. */
  const keysFor = (query: string): string[] =>
    mirrorIds(store, mirrored(query)).map((id) => id.slice(-2));

  it.each([
    // Porter conflates every inflection of a word, in the title and wherever all: reaches.
    ['ti:twisting', ['01', '02', '03']],
    ['ti:twisted', ['01', '02', '03']],
    ['ti:twists ANDNOT ti:twisting', []],
    ['ti:general', ['04']],
    ['ti:generation', ['04']],
    // Porter keeps `exactly` (`exactli`) apart from `exact`, as arXiv does.
    ['ti:exactly', ['06']],
    ['ti:exact', ['05']],
    ['abs:exactly ANDNOT abs:exact', ['01']],
    ['abs:twisting', ['07']],
    ['abs:"neural networks"', ['04', '05']],
    ['ti:"neural networks"', ['07']],
    ['all:twisting', ['01', '02', '03', '07']],
    ['twisting', ['01', '02', '03', '07']],
    ['all:generic', ['03', '04', '06']],
    // Comments stem on the mirror only: arXiv's comment search matches the word as written.
    ['co:accepted', ['01', '02']],
  ])('answers %s with every paper holding an inflection of its word', (query, keys) => {
    expect(keysFor(query)).toEqual(keys);
  });

  it.each([
    // Author names match as written: `Williams` and `William` stay two names.
    ['au:Williams', ['01']],
    ['au:William', ['02']],
    ['au:Novotny', ['03']],
    ['au:Novotný', ['03']],
    ['au:Novotni', ['07']],
    ['au:Lopez-Ramos', ['04']],
    ['au:Lopez-Ramo', ['06']],
    ['au:Reilly', ['05']],
    ['au:Reilli', ['08']],
    // The authors arm of all: and of an unprefixed term matches names as written too.
    ['all:Williams', ['01']],
    ['Williams', ['01']],
    ['Novotny', ['03']],
  ])('answers %s with the papers whose author is spelled so', (query, keys) => {
    expect(keysFor(query)).toEqual(keys);
  });

  it.each([
    // Romanian `ă` and `ș`: the ASCII spelling matches, and `ș` keeps its `s` from the stemmer.
    ['au:Patras', ['09']],
    ['au:Pătraș', ['09']],
    ['au:Patra', ['10']],
    // Vietnamese `ễ` inside a word, `ỳ` ending one.
    ['au:Nguyen', ['11']],
    ['au:Nguyễn', ['11']],
    ['all:Nguyen', ['11']],
    ['Nguyen', ['11']],
    ['au:Ky', ['12']],
    ['au:Kỳ', ['12']],
    ['au:Thao', ['13']],
    ['au:Thảo', ['13']],
    ['au:Tha', ['13']],
  ])('answers %s with the papers whose author arXiv spells so in ASCII', (query, keys) => {
    expect(keysFor(query)).toEqual(keys);
  });
});

describe('translateQuery against an independent evaluator of arXiv’s grammar (issue #82)', () => {
  let dir: string;
  let store: MirrorStore;
  let papers: RefPaper[];

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'arxiv-query-differential-'));
    store = await MirrorStore.open(join(dir, 'mirror.db'));
    const seeded = fuzzPapers(mulberry32(1), 60);
    papers = seeded.papers;
    store.applyBatch(seeded.records, []);
  });

  afterAll(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('answers every random query it keeps on the mirror with the set arXiv’s parse selects', () => {
    const rand = mulberry32(82);
    const trials = 3_000;
    const mismatches: { expected: string[]; got: string[]; query: string }[] = [];
    const routes = new Map<string, number>();
    /** Mirror answers compared against the reference, and those that select some papers but not all. */
    let compared = 0;
    let partial = 0;
    for (let trial = 0; trial < trials; trial++) {
      const query = fuzzQuery(rand);
      const translated = translateQuery(query);
      const route = translated.route === 'live' ? translated.reason : 'mirror';
      routes.set(route, (routes.get(route) ?? 0) + 1);
      const parsed = refParse(query);
      if (!parsed || translated.route === 'live') continue;
      const expected = [...refEval(parsed, papers)].sort();
      const got = mirrorIds(store, translated);
      compared++;
      if (expected.length > 0 && expected.length < papers.length) partial++;
      if (got.join() !== expected.join()) mismatches.push({ query, expected, got });
    }
    expect(mismatches.slice(0, 5)).toEqual([]);
    // Only filters arXiv reads as disjuncts or negated, negations left alone,
    // category filters naming no code, and two-word au: phrases go live: arXiv
    // matches those inside one author's name (#96), which the reference's
    // contiguous-phrase reading does not model.
    expect([...routes.keys()].sort()).toEqual([
      'empty_category',
      'filter_not_conjunct',
      'mirror',
      'multiword_author',
      'no_positive_term',
    ]);
    // The differential is not vacuous: a large share of random queries stays on the
    // mirror, the reference parses every one of them, and most of the answers
    // compared select some papers but not all.
    expect(routes.get('mirror')).toBeGreaterThan(trials * 0.45);
    expect(compared).toBe(routes.get('mirror'));
    expect(partial, JSON.stringify({ compared, partial })).toBeGreaterThan(compared * 0.5);
  });

  it('emits an expression FTS5 parses for any character soup it keeps on the mirror', () => {
    const rand = mulberry32(13);
    const alphabet = [
      'a',
      'b',
      'ti:',
      'cat:cs',
      'rn',
      ':',
      '(',
      ')',
      '"',
      ' ',
      ' ',
      '\n',
      'AND',
      'OR',
      'ANDNOT',
      'NOT',
      'and',
      'or',
      '*',
      '.',
      '-',
      'submittedDate:[202001010000 TO 202101010000]',
    ];
    const trials = 4_000;
    let kept = 0;
    for (let trial = 0; trial < trials; trial++) {
      const query = Array.from(
        { length: Math.floor(rand() * 16) },
        () => alphabet[Math.floor(rand() * alphabet.length)],
      ).join('');
      const translated = translateQuery(query);
      if (translated.route === 'live') continue;
      kept++;
      expect(() => mirrorIds(store, translated), query).not.toThrow();
    }
    // Not vacuous: a share of the soup reaches FTS5.
    expect(kept).toBeGreaterThan(trials * 0.1);
  });
});

describe('cat: operand expansion', () => {
  it('expands a cat: operand through the shared taxonomy subtree', () => {
    expect(mirrored('cat:cs.LG').categoryGroups).toEqual([categorySubtree('cs.LG')]);
    expect(mirrored('cat:astro-ph').categoryGroups).toEqual([categorySubtree('astro-ph')]);
  });

  it('understands the subtree wildcards this server emits on the live path', () => {
    // `categorySearchTerm` can produce `cat:math.*` / `cat:astro-ph*`. Replaying an
    // echoed query through the mirror only works if the translator reads them too.
    expect(mirrored('cat:astro-ph*').categoryGroups.flat()).toContain('astro-ph.CO');
    expect(mirrored('cat:astro-ph*').categoryGroups.flat()).toContain('astro-ph');
    expect(mirrored('cat:math.*').categoryGroups.flat()).toContain('math.AG');
    expect(mirrored('cat:math.*').categoryGroups.flat()).not.toContain('math');
  });
});

describe('expandCategoryOperands — cat: in query text on the live path (issue #36)', () => {
  it('expands a bare archive code to the subtree operand the category parameter emits', () => {
    // arXiv matches `cat:cs` literally and never assigns the bare group name, so
    // the unexpanded operand reaches nothing at all upstream.
    expect(expandCategoryOperands('cat:cs')).toBe(categorySearchTerm('cs'));
    // cs holds two aliases, whose canonical codes ride along (#99).
    expect(expandCategoryOperands('cat:cs')).toBe('(cat:cs* OR cat:math.NA OR cat:eess.SY)');
    expect(expandCategoryOperands('cat:astro-ph')).toBe('cat:astro-ph*');
  });

  it('spells out an archive whose wildcard would leak a neighbouring archive', () => {
    // `cat:math*` would also match math-ph, a physics archive, by prefix; it
    // comes back only as the canonical code of math.MP (#99).
    expect(expandCategoryOperands('cat:math')).toBe(
      '(cat:math.* OR cat:math OR cat:cs.IT OR cat:math-ph)',
    );
  });

  it('leaves a leaf code and a standalone archive exactly as written', () => {
    expect(expandCategoryOperands('cat:cs.LG')).toBe('cat:cs.LG');
    expect(expandCategoryOperands('cat:hep-th')).toBe('cat:hep-th');
  });

  it('leaves an already-wildcarded operand alone unless it spans an alias', () => {
    expect(expandCategoryOperands('cat:astro-ph*')).toBe('cat:astro-ph*');
    expect(expandCategoryOperands('cat:astro-ph.*')).toBe('cat:astro-ph.*');
    expect(expandCategoryOperands('cat:math.*')).toBe('(cat:math.* OR cat:cs.IT OR cat:math-ph)');
  });

  it('rewrites only the cat: operand, leaving the rest of the query byte-identical', () => {
    expect(expandCategoryOperands('ti:"deep learning" AND cat:cs ANDNOT au:hinton')).toBe(
      'ti:"deep learning" AND (cat:cs* OR cat:math.NA OR cat:eess.SY) ANDNOT au:hinton',
    );
    expect(expandCategoryOperands('(cat:cs OR cat:math.AG)  AND   spacing')).toBe(
      '((cat:cs* OR cat:math.NA OR cat:eess.SY) OR cat:math.AG)  AND   spacing',
    );
  });

  it('returns a query with no cat: operand unchanged', () => {
    for (const q of [
      'all:transformer',
      'co:ICML AND jr:Nature',
      'submittedDate:[202001010000 TO 202002010000]',
      '',
    ]) {
      expect(expandCategoryOperands(q)).toBe(q);
    }
  });

  it('rewrites the same operands whatever the operator words around them', () => {
    // The live path forwards operator words as written; only the cat: operand changes.
    expect(expandCategoryOperands('ti:a and cat:cs AND NOT cat:math or cat:hep-th')).toBe(
      'ti:a and (cat:cs* OR cat:math.NA OR cat:eess.SY) AND NOT (cat:math.* OR cat:math OR cat:cs.IT OR cat:math-ph) or cat:hep-th',
    );
    // A prefix with nothing after it rewrites to itself, leaving the next word alone.
    expect(expandCategoryOperands('cat: cs')).toBe('cat: cs');
    expect(expandCategoryOperands('cat:')).toBe('cat:');
  });

  it('does not rewrite cat: inside a quoted phrase', () => {
    expect(expandCategoryOperands('ti:"cat:cs is not an operand"')).toBe(
      'ti:"cat:cs is not an operand"',
    );
  });

  it('keeps a quoted cat: value holding whitespace as written', () => {
    // Unquoted, `cat:cs CL` reads upstream as `cat:cs OR all:CL` (8,463 papers);
    // arXiv answers the quoted form 0, as the mirror does for its literal code.
    expect(expandCategoryOperands('cat:"cs CL"')).toBe('cat:"cs CL"');
    expect(expandCategoryOperands('ti:x AND cat:"astro-ph CO" OR cat:cs')).toBe(
      'ti:x AND cat:"astro-ph CO" OR (cat:cs* OR cat:math.NA OR cat:eess.SY)',
    );
    expect(expandCategoryOperands('cat:"cs\tCL')).toBe('cat:"cs\tCL');
    expect(mirrored('cat:"cs CL"').categoryGroups).toEqual([['cs CL']]);
    // A quoted code with only surrounding whitespace is still the code.
    expect(expandCategoryOperands('cat:" cs "')).toBe('(cat:cs* OR cat:math.NA OR cat:eess.SY)');
    expect(expandCategoryOperands('cat:"cs.NA"')).toBe('cat:math.NA');
  });

  it('agrees with the mirror on which codes a cat: operand covers, for every searchable code', () => {
    // The whole point of the rewrite: one operand, one set, whichever backend
    // answers. Asserted across the entire searchable vocabulary rather than a
    // sample, since the divergence it replaces was code-shape-specific.
    for (const code of SEARCHABLE_CATEGORY_CODES) {
      const viaMirror = mirrored(`cat:${code}`).categoryGroups.flat();
      const viaLive = mirrored(expandCategoryOperands(`cat:${code}`)).categoryGroups.flat();
      expect([...viaLive].sort()).toEqual([...viaMirror].sort());
      expect(viaMirror).toEqual(categorySubtree(code));
    }
  });
});

// Issue #118: arXiv's cat: ignores case, so the service respells a cat: code in
// another case before either backend reads the query.
describe('foldCategoryOperands — cat: codes in another case (#118)', () => {
  it('splices each respelled operand as cat:<code>, leaving the rest byte-identical', () => {
    expect(
      foldCategoryOperands(
        'ti:"deep learning" AND CAT:Cs.Cl ANDNOT (cat:"cs.lg" OR cat:CS.*)  spacing cat:math.AG',
      ),
    ).toEqual({
      query: 'ti:"deep learning" AND CAT:Cs.Cl ANDNOT (cat:cs.LG OR cat:cs.*)  spacing cat:math.AG',
      folds: [
        { written: 'cs.lg', searched: 'cs.LG' },
        { written: 'CS.*', searched: 'cs.*' },
      ],
    });
    expect(foldCategoryOperands('cat:" cs.CL "')).toEqual({
      query: 'cat:cs.CL',
      folds: [{ written: ' cs.CL ', searched: 'cs.CL' }],
    });
  });

  it('returns a query with no code to respell unchanged, listing no fold', () => {
    expect(foldCategoryOperands('cat:cs.cl').folds).toHaveLength(1);
    for (const q of [
      'cat:cs.CL',
      'CAT:cs.CL',
      'cat:cs AND cat:astro-ph*',
      'cat:zz.unknown',
      // Subsumed archives keep their literal meaning (#99).
      'cat:CHAO-DYN',
      'cat:"cs CL"',
      'ti:"cat:cs.cl is a term"',
      'cat: cs',
      'cat:',
      'all:transformer',
      '',
    ]) {
      expect(foldCategoryOperands(q), q).toEqual({ query: q, folds: [] });
    }
  });

  it('gives both paths the codes of the taxonomy spelling, for every searchable code in any case', () => {
    // Unfolded, an archive in capitals matches nothing on the mirror.
    expect(mirrored('cat:CS').categoryGroups).toEqual([['CS']]);
    for (const code of SEARCHABLE_CATEGORY_CODES) {
      for (const written of [code.toLowerCase(), code.toUpperCase()]) {
        const { query } = foldCategoryOperands(`cat:${written}`);
        expect(query).toBe(`cat:${code}`);
        expect(mirrored(query).categoryGroups).toEqual([categorySubtree(code)]);
        expect(expandCategoryOperands(query)).toBe(categorySearchTerm(code));
      }
    }
  });

  it('keeps a wildcard in another case on the mirror, as its spelling is', () => {
    expect(translateQuery('cat:CS.*')).toEqual({ route: 'live', reason: 'empty_category' });
    const { query } = foldCategoryOperands('cat:CS.*');
    expect(query).toBe('cat:cs.*');
    expect(mirrored(query).categoryGroups).toEqual([categorySubtree('cs.*')]);
    expect(expandCategoryOperands(query)).toBe('(cat:cs.* OR cat:math.NA OR cat:eess.SY)');
  });
});

// Issue #99: arXiv's search indexes canonical codes only (`cat:cs.NA` totals 0
// live), while the mirror's arXivRaw lists also carry the alias codes.
describe('cat: naming an alias code (issue #99)', () => {
  it('sends the canonical code live in place of an alias', () => {
    expect(expandCategoryOperands('ti:polytopic AND ti:inequalities AND cat:cs.NA')).toBe(
      'ti:polytopic AND ti:inequalities AND cat:math.NA',
    );
    expect(expandCategoryOperands('(cat:cs.SY OR cat:math.MP) AND au:smith')).toBe(
      '(cat:eess.SY OR cat:math-ph) AND au:smith',
    );
  });

  it('adds the canonical codes of the aliases a wildcard spans', () => {
    expect(expandCategoryOperands('ti:polytopic AND cat:cs.*')).toBe(
      'ti:polytopic AND (cat:cs.* OR cat:math.NA OR cat:eess.SY)',
    );
  });

  it('filters the mirror on the canonical code alone, one code per alias', () => {
    expect(mirrored('ti:polytopic AND cat:cs.NA').categoryGroups).toEqual([['math.NA']]);
    expect(mirrored('cat:stat.TH').categoryGroups).toEqual([['math.ST']]);
    // An OR set naming an alias and its canonical is one code.
    expect(mirrored('cat:cs.NA OR cat:math.NA').categoryGroups).toEqual([['math.NA']]);
  });

  it('reads the live form of an archive holding aliases as the archive itself', () => {
    const [group] = mirrored(expandCategoryOperands('cat:cs')).categoryGroups;
    expect(group).toContain('math.NA');
    expect(group).toContain('eess.SY');
    expect(group).not.toContain('cs.NA');
    expect([...(group ?? [])].sort()).toEqual([...categorySubtree('cs')].sort());
  });
});

describe('submittedDate: window extraction (issue #27)', () => {
  it('lifts a submittedDate range out of the FTS expression into published bounds', () => {
    const { matchExpr, published } = mirrored(
      'all:transformer AND submittedDate:[202001010000 TO 202002010000]',
    );
    expect(published.from).toBe('2020-01-01T00:00:00.000Z');
    expect(published.to).toBe('2020-02-01T00:00:00.000Z');
    // The range must not leak into FTS as bare terms.
    expect(matchExpr).not.toContain('submittedDate');
    expect(matchExpr).not.toContain('202001010000');
  });

  it('drops the operator the extracted range leaves behind', () => {
    const { matchExpr } = mirrored('submittedDate:[202001010000 TO 202002010000]');
    expect(matchExpr).toBeUndefined();
  });

  it('narrows to the intersection when a query carries two windows', () => {
    const { published } = mirrored(
      'submittedDate:[202001010000 TO 202004010000] AND submittedDate:[202002010000 TO 202006010000]',
    );
    expect(published.from).toBe('2020-02-01T00:00:00.000Z');
    expect(published.to).toBe('2020-04-01T00:00:00.000Z');
  });

  it('keeps both bounds of two windows that do not overlap, so the mirror matches nothing', () => {
    // A window is never dropped: an empty intersection narrows to no paper
    // instead of widening to every date.
    expect(
      mirrored(
        'submittedDate:[202001010000 TO 202101010000] AND submittedDate:[202201010000 TO 202301010000]',
      ).published,
    ).toEqual({ from: '2022-01-01T00:00:00.000Z', to: '2021-01-01T00:00:00.000Z' });
  });

  it('sends a malformed range live rather than guessing a window', () => {
    expect(translateQuery('submittedDate:[2020 TO yesterday]')).toEqual({
      route: 'live',
      reason: 'field_not_in_mirror',
    });
  });

  it('reports no window when the query has none', () => {
    expect(mirrored('all:transformer').published).toEqual({});
  });
});

// Every search runs the date and wildcard checks, and an empty one the third. The
// bounds are thread CPU, so no wall-clock timeout applies.
describe('the query checks — linear on caller-sized input (issues #132, #136, #140)', {
  timeout: 0,
}, () => {
  /** CPU ms one run of the three checks takes: the least of three samples of 10 ms or more. */
  const cpuMs = (input: string): number => {
    let best = Number.POSITIVE_INFINITY;
    for (let sample = 0; sample < 3; sample++) {
      const start = process.threadCpuUsage();
      let runs = 0;
      let usedMs = 0;
      do {
        dateRangeOperands(input);
        leadingWildcard(input);
        wordlessOperands(input);
        runs++;
        const used = process.threadCpuUsage(start);
        usedMs = (used.user + used.system) / 1000;
      } while (usedMs < 10);
      best = Math.min(best, usedMs / runs);
    }
    return best;
  };

  it.each<[string, (n: number) => string]>([
    ['one long run of punctuation', (n) => '!'.repeat(n)],
    ['adjacent wordless operands', (n) => '! '.repeat(n / 2)],
    ['wordless operands AND-ed', (n) => '! AND '.repeat(n / 6)],
    ['nested wordless groups', (n) => `${'(! AND '.repeat(n / 8)}!${')'.repeat(n / 8)}`],
    ['one long value of dropped parts', (n) => `ti:${'of-'.repeat(n / 3)}`],
    ['a quoted phrase of dropped words', (n) => `ti:"${'of the '.repeat(n / 7)}"`],
    ['an unclosed phrase of punctuation', (n) => `"${'. '.repeat(n / 2)}`],
    ['prefixes with no value', (n) => 'ti: '.repeat(n / 4)],
    ['nested groups under a prefix', (n) => `${'ti:('.repeat(n / 5)}*${')'.repeat(n / 5)}`],
    ['openers with no closer', (n) => 'ti:('.repeat(n / 4)],
    ['a long digit run', (n) => `submittedDate:[${'7'.repeat(n)}`],
    ['date ranges', (n) => 'submittedDate:[2024 TO *] '.repeat(n / 26)],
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

describe('wordlessOperands (issue #136)', () => {
  it.each([
    '!!!',
    '...',
    '"!!!"',
    'ti:...',
    'au:...',
    'all:"- -"',
    'ti:--',
    '…',
    // Only words arXiv's index drops.
    'the',
    'ti:The',
    'of.',
    'ti:of-the',
    'ti:of—the',
    'ti:—',
    '—',
    'ti:"of the"',
    'co:"to be or not to be"',
    'jr:"a the"',
  ])('names %j', (operand) => {
    expect(wordlessOperands(operand)).toEqual([operand]);
  });

  it.each([
    'C++',
    'C#',
    'c',
    'a',
    'au:J',
    'ti:量子',
    'ti:квант',
    'ti:_',
    'ti:state-of-the-art',
    // A stop word is a name in au:, and a wildcard is no word.
    'au:An',
    'au:"of the"',
    'ti:*',
    'the*',
    // Outside ti:, co:, and jr:, arXiv also matches the phrase as written.
    'abs:"to be or not to be"',
    'all:"of the"',
    '"of the"',
    'ti:"theory of the"',
    // One word to arXiv, not two stop words.
    'ti:and.or',
    // arXiv leaves an empty phrase out: live `"" AND cat:cs.CL` is all of cs.CL.
    '""',
    'ti:" "',
    // Not text.
    'cat:...',
    'doi:...',
    'submittedDate:[2023 TO 2024]',
    'submittedDate:[202301010000 TO 202401010000]',
    'AU:"!!!"',
    '',
    '()',
  ])('names nothing for %j', (query) => {
    expect(wordlessOperands(query)).toEqual([]);
  });

  // `...` matches no paper, so the search is empty wherever it needs one.
  it.each([
    ['ti:... AND ti:transformer', ['ti:...']],
    ['ti:transformer AND ti:...', ['ti:...']],
    ['... ANDNOT x', ['...']],
    ['... AND NOT x', ['...']],
    ['... !!!', ['...', '!!!']],
    ['... OR !!!', ['...', '!!!']],
    ['cat:cs.CL AND (x AND ((...)))', ['...']],
    // Right-grouped: `... AND (x OR y)`, and `x OR (... AND y)`, which x can match.
    ['... AND x OR y', ['...']],
    ['x OR ... AND y', []],
    ['... OR x', []],
    ['x !!!', []],
    ['x ANDNOT ...', []],
    ['x AND (y ANDNOT ...)', []],
    ['!!! transformer AND cat:cs.CL', []],
    // Only the ones that empty it: y can match beside the first.
    ['(... OR y) AND !!!', ['!!!']],
    ['(x ANDNOT ...) AND !!!', ['!!!']],
    ['... AND x AND ...', ['...']],
    // A prefix with no value takes the term or group after it.
    ['ti: ... AND x', ['...']],
    ['au:(An) AND x', []],
    ['ti:("of the") AND x', ['"of the"']],
    ['(... AND x', []],
    ['...) AND x', []],
  ])('reads %s as emptied by %j', (query, operands) => {
    expect(wordlessOperands(query)).toEqual(operands);
  });
});

// Issue #140. arXiv answers HTTP 500 to a value that starts with `*` in each
// field refused here, and to one that starts with `?` in ti:, abs:, and bare
// text (live, 2026-12-15); the other combinations follow from those.
describe('leadingWildcard (issue #140)', () => {
  const FIELDS = ['ti', 'au', 'abs', 'co', 'jr', 'all', 'doi', 'rn', 'id'];

  it.each(FIELDS)('refuses a %s: value that starts with a wildcard', (field) => {
    for (const value of ['*x', '?x', '?', '**']) {
      expect(leadingWildcard(`${field}:${value}`)).toEqual({
        field,
        term: `${field}:${value}`,
        value,
      });
    }
  });

  it.each(['*x', '?x', '*', '?', '**bold**', '*-algebra'])('refuses a bare %s', (term) => {
    expect(leadingWildcard(term)).toEqual({ field: undefined, term, value: term });
  });

  it('refuses a lone * where arXiv does, and allows it where it matches every paper with the field', () => {
    expect(FIELDS.filter((field) => leadingWildcard(`${field}:*`))).toEqual(['all', 'doi']);
    // rn:* and id:* were not measured, so they are sent.
  });

  it.each([
    ['x AND ti:*y', 'ti:*y'],
    ['x OR (y ANDNOT (au:?z))', 'au:?z'],
    ['x *y', '*y'],
    ['(*x) AND cat:cs.CL', '*x'],
    ['ti:*-algebra', 'ti:*-algebra'],
    // The wildcard after a closing quote is a term of its own.
    ['ti:"neural network"* AND cat:cs.CL', '*'],
    ['abs:*one AND ti:*two', 'abs:*one'],
    ['a) AND *b', '*b'],
  ])('finds the term in %s', (query, term) => {
    expect(leadingWildcard(query)?.term).toBe(term);
  });

  // arXiv reads a prefix with no value into what follows: live `ti: *` is `ti:*`,
  // and `ti:(graph OR *)` is echoed as `(ti:graph OR ti:*)`.
  it.each(['ti: *', 'ti:(*)', 'ti:(graph OR *)', 'ti: ((graph) OR *)', 'cat: *x', 'cat:(?s.LG)'])(
    'reads the term in %s under its prefix, and allows it',
    (query) => {
      expect(leadingWildcard(query)).toBeUndefined();
    },
  );

  it.each([
    ['ti: *x', 'ti'],
    ['doi: *', 'doi'],
    // The prefix covers one term or group, and no more.
    ['ti: graph OR *', undefined],
    ['ti:(graph) OR *', undefined],
    ['ti:graph OR *', undefined],
    ['ti: AND *', undefined],
    ['all:(graph OR *)', 'all'],
  ])('refuses the term in %s', (query, field) => {
    expect(leadingWildcard(query)).toMatchObject({ field });
  });

  it.each([
    'superconduct*',
    'ti:superconduct*',
    'what?',
    'ti:super-*conduct',
    'ti:-*x',
    '"*x"',
    'ti:"*x"',
    'doi:"*x"',
    'foo:"*x"',
    'cat:cs.*',
    'cat:*',
    'cat:?s.LG',
    // Unmeasured: an unrecognized prefix, which is text, and a date field.
    'Ti:*x',
    'submittedDate:*',
    // An open date bound is no term.
    'submittedDate:[* TO 202301010000]',
    'ti:graph AND lastUpdatedDate:[202301010000 TO *]',
    '2 ANDNOT x',
    '',
  ])('allows %j', (query) => {
    expect(leadingWildcard(query)).toBeUndefined();
  });
});

describe('dateRangeOperands (issue #132)', () => {
  const submitted = (from: string, to: string) => ({ field: 'submittedDate', from, to });
  const updated = (from: string, to: string) => ({ field: 'lastUpdatedDate', from, to });

  it.each([
    ['submittedDate:[202301010000 TO 202312310000]', [submitted('202301010000', '202312310000')]],
    ['SUBMITTEDDATE:[ 202301010000 to 202312310000 ]', [submitted('202301010000', '202312310000')]],
    [
      'lastUpdatedDate:[ 202301010000  TO 202312310000 ]',
      [updated('202301010000', '202312310000')],
    ],
    ['submittedDate:[2023 TO 20240131]', [submitted('2023', '20240131')]],
    // Bounds as written, no date included.
    ['submittedDate:[2021 TO *]', [submitted('2021', '*')]],
    ['lastUpdatedDate:[2021-01-01 TO today]', [updated('2021-01-01', 'today')]],
    // In order, under every operator and inside groups.
    [
      '(a OR submittedDate:[2021 TO 2022]) ANDNOT ((lastUpdatedDate:[2023 TO 2024])) submittedDate:[2025 TO 2026]',
      [submitted('2021', '2022'), updated('2023', '2024'), submitted('2025', '2026')],
    ],
  ])('reads the ranges of %s', (query, ranges) => {
    expect(dateRangeOperands(query)).toEqual(ranges);
  });

  it.each([
    'ti:"submittedDate:[2021 TO 2022]"',
    'foo:"lastUpdatedDate:[2021 TO 2022]"',
    'LASTUPDATEDDATE:[202101010000 TO 202201010000]',
    'SUBMITTEDDATE:[2021 TO 2022]',
    'submittedDate:[2021 to 2022]',
    'submittedDate:[2021 TO]',
    'submittedDate:[2021 TO 2022]x',
    'submittedDate:[2021 TO 2022',
    'submittedDate:2021',
    'xsubmittedDate:[2021 TO 2022]',
    'ti:graph',
    '',
  ])('reads none in %j', (query) => {
    expect(dateRangeOperands(query)).toEqual([]);
  });

  it('leaves every other reading of an unserved range as it was', () => {
    // The stamps and the `TO` between them are no operands of their own, and a
    // cat: after the range still expands.
    const query = 'submittedDate:[20240101 TO 20240131] AND cat:cs.NA';
    expect(translateQuery(query)).toEqual({ route: 'live', reason: 'field_not_in_mirror' });
    expect(expandCategoryOperands(query)).toBe(
      'submittedDate:[20240101 TO 20240131] AND cat:math.NA',
    );
    expect(foldCategoryOperands('lastUpdatedDate:[2024 TO 2025] cat:CS.lg').query).toBe(
      'lastUpdatedDate:[2024 TO 2025] cat:cs.LG',
    );
  });
});
