/**
 * @fileoverview arXiv query syntax → FTS5 translator with category-subtree
 * expansion. Parses field prefixes (`ti:`, `au:`, `abs:`, `cat:`, `co:`, `jr:`,
 * `all:`), boolean operators, quoted phrases, and parens with arXiv's own
 * grammar: only uppercase `AND`, `OR`, and `ANDNOT` are operators (`AND NOT`
 * reads as `ANDNOT`), operands with no operator between them are joined with
 * `OR`, and every operator shares one precedence and groups to the right
 * (`a op b op c` = `a op (b op c)`), and an unquoted value outside `au:` is the
 * AND of its parts at `-`, `/`, and the other in-word separators arXiv splits
 * at (`ti:x-ray` = `ti:x AND ti:ray`, issues #106, #113), within one field for
 * `all:` and an unprefixed term. Lifts `cat:` operands into category groups
 * that apply against the indexed category columns instead of FTS, and
 * `submittedDate:[… TO …]` into ISO bounds on the indexed `published` column —
 * but only an operand that is a conjunct of the whole query, the one place a
 * filter beside the FTS match means what arXiv means. Any query the mirror
 * cannot read as arXiv does is routed to the live API. See issues #65, #82.
 *
 * Also exports {@link expandCategoryOperands}, the live path's counterpart to
 * the `cat:` subtree expansion and date range reading this translator applies, and
 * {@link foldCategoryOperands}, which respells a `cat:` code written in another
 * case before either reads it (issue #118); and three readers of the caller's
 * query that hold on both paths: {@link dateRangeOperands} (issue #132),
 * {@link leadingWildcard} (issue #140), and {@link wordlessOperands} (issue #136).
 * @module services/arxiv/mirror/query
 */

import { categorySearchTerm, categorySubtree, foldCategoryCase } from '../categories.js';
import { intersectBounds, stampToIso } from '../date-window.js';
import { foldAuthorText, withoutStemShield } from './author-fold.js';

/** Inclusive ISO 8601 bounds on `papers.published`. */
interface Bounds {
  from?: string;
  to?: string;
}

/** A query the mirror answers with the set arXiv returns for it. */
export interface MirrorQuery {
  /**
   * The query's category filters, subtree-expanded: codes OR-ed within a group,
   * groups AND-ed. One group per lifted `cat:` operand, and one per set of
   * `cat:` operands joined only by `OR`. Empty when the query has no `cat:`.
   */
  categoryGroups: string[][];
  /** FTS5 MATCH expression, or undefined when the query has no full-text component. */
  matchExpr?: string;
  /**
   * Bounds from the query's `submittedDate:[… TO …]` operands, narrowed to
   * their intersection. Both members are absent when the query carried no window.
   */
  published: Bounds;
  route: 'mirror';
  /**
   * The longest title, in characters, that relevance tests for an exact match
   * (issue #123): twice the longest value that can mark a match's title.
   * Absent when no such value is in `matchExpr`. See {@link titleLengthBound}.
   */
  titleLengthBound?: number;
}

/**
 * Why a query goes to the live API:
 *
 * - `empty_category` — a lifted `cat:` operand, or `cat:`-only `OR` set, whose
 *   subtree names no code in the taxonomy (`cat:zzz.*`): its category group
 *   would be empty, and an empty group filters nothing, so the mirror would
 *   widen the search to every category. A lifted date window always keeps both
 *   bounds, so it never needs this.
 * - `empty_field_value` — a field prefix with nothing, or only whitespace, after
 *   it (`ti:`, `ti: x`, `ti:""`): arXiv binds the next word or refuses the
 *   query, and the mirror would drop the column or the filter. Also an
 *   unquoted value outside `au:` whose every part between separators is empty
 *   or holds no word character (`ti:-`, `ti:--`, `ti:/`): arXiv matches nothing
 *   for it, and FTS5 would be handed a phrase with no token.
 * - `empty_phrase` — a quoted phrase with no words in it (`""`, `"  "`), or an
 *   unprefixed term of that separator-only kind (`-`, `/`).
 * - `empty_query` — no term, no category, and no date window is left to match,
 *   which on the mirror would return every paper it holds.
 * - `field_not_in_mirror` — an `rn:` (report number), `id:`, `doi:`, or
 *   `lastUpdatedDate:` operand, or a `submittedDate:` that is not a whole
 *   `[YYYYMMDDHHMM TO YYYYMMDDHHMM]` range: arXiv reads each from a field the
 *   mirror does not index or as a filter this translation does not lift.
 * - `filter_not_conjunct` — a `cat:` or `submittedDate:` operand sits under an
 *   `OR` or on the right of an `ANDNOT`, where no filter beside the FTS match
 *   expresses it.
 * - `multiword_author` — an `au:` value of more than one word as the mirror's
 *   FTS tokenizer splits it once the author fold has run (`au:"hinton g"`,
 *   `au:J.A.Hinton`, `au:o'brien`, `au:jarillo–herrero` with an en dash), or
 *   one holding an underscore (`au:del_maestro`), wherever it sits. arXiv
 *   matches such a value inside one author's name, its words in any order with
 *   others between them, and reads `_` as a space; the mirror's `authors`
 *   column is the whole author list as one string, so it matches an ordered
 *   phrase that can span two authors, and keeps `_` inside a token. A
 *   hyphenated surname is one word on both paths and stays: the fold writes its
 *   `-` as a private-use character the tokenizer keeps. See issues #96, #106.
 * - `no_positive_term` — with its filters lifted, the query or a parenthesized
 *   group in it keeps terms only on the right of an `ANDNOT`, which FTS5 cannot
 *   match on their own (`(cat:cs.LG ANDNOT survey) AND transformer` included).
 * - `stopword_term` — an operand that is one word arXiv's index drops
 *   ({@link STOPWORDS}), or an unquoted value outside `au:` whose every part is
 *   one (`ti:of-the`, `ti:of/the`): arXiv matches almost no paper for it and
 *   the mirror almost every paper, so beside `OR` (adjacency included) it would
 *   widen the answer to every paper the rest of the query allows. In quoted
 *   phrases arXiv can ignore an edge word or match any word in its position
 *   (`ti:"graph and networks"` matches “Graph Mixer Networks”). See
 *   {@link phraseNeedsLive} for the field-specific exceptions (#114, #125).
 * - `unbalanced_parens` — the grouping has no single reading.
 * - `unknown_quoted_prefix` — arXiv reads `AU:"Hinton G"` as two separate
 *   operands, `all:AU: OR all:"Hinton G"` (#129).
 * - `wildcard_term` — an unquoted value holding `*` or `?` outside `cat:`
 *   (`ti:superconduct*`), wherever it sits: arXiv reads each as a wildcard
 *   (live `ti:superconduct*` matches 34,012 papers, `ti:superconduct` 21,082),
 *   and the mirror's tokenizer drops it and matches the literal word. Quoted,
 *   arXiv drops it too (`ti:"superconduct*"` matches the 21,082), so a phrase
 *   stays.
 */
export type LiveRouteReason =
  | 'empty_category'
  | 'empty_field_value'
  | 'empty_phrase'
  | 'empty_query'
  | 'field_not_in_mirror'
  | 'filter_not_conjunct'
  | 'multiword_author'
  | 'no_positive_term'
  | 'stopword_term'
  | 'unbalanced_parens'
  | 'unknown_quoted_prefix'
  | 'wildcard_term';

/** A query only the live API answers as written. */
export interface LiveQuery {
  reason: LiveRouteReason;
  route: 'live';
}

/** Result of translating an arXiv-syntax query to mirror inputs. */
export type TranslatedQuery = MirrorQuery | LiveQuery;

/** Field prefixes the lexer serves. Any other prefix stays a bare term, bar {@link UNSERVED_FIELDS}. */
type Field = 'ti' | 'au' | 'abs' | 'cat' | 'co' | 'jr' | 'all';

/** A field prefix that reaches the FTS index. */
type TextField = Exclude<Field, 'cat'>;

type Operator = 'and' | 'or' | 'andnot';

/** A complete `field:[from TO to]` operand, its bounds as written. */
export interface DateRange {
  field: 'lastUpdatedDate' | 'submittedDate';
  from: string;
  to: string;
}

/** Source span `[start, end)` every token carries, so a rewrite can splice
 * one operand out of the original string and leave the rest byte-identical. */
interface Span {
  end: number;
  start: number;
}

type Token = Span &
  (
    | { kind: Operator | 'lparen' | 'rparen' }
    | { kind: 'unknown_quoted_prefix' }
    | ({ kind: 'daterange' | 'unserved_range' } & DateRange)
    | { kind: 'field'; field: Field; value: string; phrase: boolean }
    | { kind: 'unserved'; field: string; value: string; phrase: boolean }
    /** `scope` is the prefix arXiv reads an unprefixed term under: live `ti: x` is `ti:x`, and `ti:(x OR y)` is `ti:x OR ti:y`. */
    | { kind: 'term'; scope: string | undefined; value: string; phrase: boolean }
  );

type OperandToken = Exclude<Token, { kind: Operator | 'lparen' | 'rparen' }>;

/**
 * arXiv's submitted-date range operand. Only a fully-formed clause with two
 * `YYYYMMDDHHMM` stamps is lifted out; anything else falls through to ordinary
 * tokenization rather than being silently reinterpreted as a date filter.
 */
const DATE_RANGE_PATTERN = /^submittedDate:\[\s*(\d{12})\s+TO\s+(\d{12})\s*\](?=$|[\s()])/i;

/**
 * The complete date ranges the mirror does not lift: `lastUpdatedDate:`, and
 * `submittedDate:` with any other bound, so that no bound is read as a term
 * (the `*` of `[202301010000 TO *]`). Case-sensitive, since in any other case
 * arXiv reads them as text.
 */
const UNSERVED_RANGE_PATTERN =
  /^(submittedDate|lastUpdatedDate):\[\s*([^\s[\]()"]+)\s+TO\s+([^\s[\]()"]+)\s*\](?=$|[\s()])/;

/** Keyed by caller text, so a `Map`: a `{}` lookup of `constructor` would reach the prototype. */
const FIELD_MAP: ReadonlyMap<string, Field> = new Map(
  (['ti', 'au', 'abs', 'cat', 'co', 'jr', 'all'] as const).map((field) => [field, field]),
);

/**
 * Prefixes arXiv answers that the mirror cannot: `rn:` reads report numbers,
 * which the mirror does not store, and `id:` and `doi:` read identifiers.
 * `lastUpdatedDate:` is not lifted either: despite its name arXiv answers it as
 * `submittedDate:`, which its echo shows, so it never filters by update date. A
 * `submittedDate:` that {@link DATE_RANGE_PATTERN} did not take is no range the
 * mirror can lift. Each one sends the query live rather than reaching FTS as
 * literal text. Prefixes are case-sensitive, except for complete date ranges.
 */
const UNSERVED_FIELDS: ReadonlySet<string> = new Set([
  'rn',
  'id',
  'doi',
  'lastUpdatedDate',
  'submittedDate',
]);

/**
 * Words arXiv's index drops, each measured live on 2026-10-23 as `all:<word>`
 * against `all:we` (2,685,496) and `all:a` (1,027,834, kept: author initials):
 * `of` 213, `and` 634, `to` 775, `the` 9,144, `for` 370, `in` 1,680, `on` 312,
 * `with` 305, `not` 7, `by` 115, `is` 26, `as` 196, `an` 8,381; `or` from
 * `ti:quantum or ti:graph` (220,581) against `ti:quantum OR ti:graph` (219,678).
 * The mirror's FTS index keeps every one (`of` matches over 3 million papers),
 * so an operand that is one of them goes live. Lucene's other English stop
 * words stay terms outside phrases.
 */
const STOPWORDS: ReadonlySet<string> = new Set([
  'an',
  'and',
  'as',
  'by',
  'for',
  'in',
  'is',
  'not',
  'of',
  'on',
  'or',
  'the',
  'to',
  'with',
]);

/** arXiv's quote analyzers use Lucene's full English stop list (#125). */
const PHRASE_STOPWORDS: ReadonlySet<string> = new Set([
  ...STOPWORDS,
  'a',
  'are',
  'at',
  'be',
  'but',
  'if',
  'into',
  'it',
  'no',
  'such',
  'that',
  'their',
  'then',
  'there',
  'these',
  'they',
  'this',
  'was',
  'will',
]);

/**
 * A character the mirror's FTS tokenizer keeps inside a token: its
 * `porter unicode61 … tokenchars '_'` (schema.ts) splits on everything but
 * letters, numbers, private-use characters, and `_`, a hyphen included, then
 * stems each token, which never joins or splits one. A combining mark
 * counts as a separator here, though the tokenizer folds the Latin diacritics
 * into the letter before them: a value written decomposed goes live, never the
 * reverse.
 */
const FTS_TOKEN_CHAR = /^[\p{L}\p{N}\p{Co}_]$/u;

/** A value's words: its runs of {@link FTS_TOKEN_CHAR}, in order; one scan. */
function ftsWords(value: string): string[] {
  const words: string[] = [];
  let start = -1;
  let i = 0;
  for (const ch of `${value} `) {
    if (FTS_TOKEN_CHAR.test(ch)) {
      if (start < 0) start = i;
    } else if (start >= 0) {
      words.push(value.slice(start, i));
      start = -1;
    }
    i += ch.length;
  }
  return words;
}

/**
 * Whether a folded `au:` value is more than one word to arXiv: two or more
 * tokens as the mirror's FTS tokenizer splits them, or an underscore, which
 * arXiv reads as a space and the tokenizer keeps inside a token. The fold has
 * written each `-` as a private-use character, so a hyphenated name is one
 * word, and its stem shield (U+E001) is one too, so the shield never adds a
 * word. Scans each character once and stops at the second word.
 */
function holdsSeveralWords(value: string): boolean {
  let words = 0;
  let inWord = false;
  for (const ch of value) {
    if (ch === '_') return true;
    if (!FTS_TOKEN_CHAR.test(ch)) {
      inWord = false;
    } else if (!inWord) {
      inWord = true;
      if (++words > 1) return true;
    }
  }
  return false;
}

/**
 * The 36 characters arXiv splits an unquoted word at outside `au:`, each
 * measured live between two letters: `ti:Sobolev<c>Poincaré` matches
 * `ti:Sobolev AND ti:Poincaré` for every one (issues #106, #113, #150) —
 * 23 ASCII separators plus 13 Unicode dashes/minus (`‐` U+2010, `‑` U+2011,
 * `‒` U+2012, `–` U+2013, `—` U+2014, `―` U+2015, `⁃` U+2043, `−` U+2212,
 * `⸺` U+2E3A, `〜` U+301C, `﹘` U+FE58, `﹣` U+FE63, `－` U+FF0D). `.`, `'`,
 * `’`, and `·` keep a word whole live and are absent; so is every character
 * not measured (`:`), which keeps the phrase reading.
 */
const WORD_SEPARATORS: ReadonlySet<string> = new Set(
  '-/,;#$%&+!<=>@[\\]^`{|}~\u2010\u2011\u2012\u2013\u2014\u2015\u2043\u2212\u2E3A\u301C\uFE58\uFE63\uFF0D',
);

/**
 * Separators that stay inside a number, between two digits: live
 * `ti:1,2,3-triazole` matches one paper and `ti:1 AND ti:2 AND ti:3 AND
 * ti:triazole` none, and `(ti:1 AND ti:2) ANDNOT ti:1;2` keeps 10,882.
 */
const NUMBER_SEPARATORS: ReadonlySet<string> = new Set(',;');

const DIGIT = /^\p{Nd}$/u;

/** A value's parts at each {@link WORD_SEPARATORS} character, empty ones included; one scan. */
function separatedParts(value: string): string[] {
  const chars = [...value];
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i] as string;
    if (!WORD_SEPARATORS.has(ch)) continue;
    if (
      NUMBER_SEPARATORS.has(ch) &&
      DIGIT.test(chars[i - 1] ?? '') &&
      DIGIT.test(chars[i + 1] ?? '')
    ) {
      continue;
    }
    parts.push(chars.slice(start, i).join(''));
    start = i + 1;
  }
  parts.push(chars.slice(start).join(''));
  return parts;
}

/**
 * What a column matches for a value outside `au:`: the value as one phrase
 * when it is quoted or holds no {@link WORD_SEPARATORS} character arXiv splits
 * at, which the tokenizer splits into an ordered phrase; otherwise its parts,
 * AND-ed as arXiv parses an unquoted value it splits (issues #106, #113), less
 * the parts that hold no word character and those arXiv's index drops
 * ({@link STOPWORDS}). FTS5 matches nothing for a phrase with no token, so such
 * a part would empty the AND. Or why nothing is left: `no_word` when no part
 * holds a word character, `stopword` when every one that does is dropped.
 * `asWritten` gives the spelling a part is looked up in {@link STOPWORDS} by:
 * the authors arm's folded value drops its stem shield there (#112), and
 * keeps it in the terms it returns.
 */
function textTerms(
  value: string,
  phrase: boolean,
  asWritten: (part: string) => string = (part) => part,
): readonly string[] | 'no_word' | 'stopword' {
  if (phrase) return [value];
  const parts = separatedParts(value);
  if (parts.length === 1) return [value];
  const words = parts.filter((part) => [...part].some((ch) => FTS_TOKEN_CHAR.test(ch)));
  if (words.length === 0) return 'no_word';
  const terms = words.filter((part) => !STOPWORDS.has(asWritten(part).toLowerCase()));
  return terms.length > 0 ? terms : 'stopword';
}

/**
 * A title, comment or journal reference loses every stop word. Abstracts
 * and all-fields searches also match the literal phrase, so a phrase made
 * entirely of stop words stays local there. Mixed phrases need both readings.
 */
function phraseNeedsLive(phrase: string, field: TextField | undefined): boolean {
  if (field === 'au') return false;
  const words = ftsWords(phrase);
  const dropped = words.filter((word) => PHRASE_STOPWORDS.has(word.toLowerCase())).length;
  return dropped > 0 && (dropsPhraseStopwords(field) || dropped < words.length);
}

/** Fields whose quoted phrases lose every stop word, so a phrase of nothing else matches no paper. */
const dropsPhraseStopwords = (field: string | undefined): boolean =>
  field === 'ti' || field === 'co' || field === 'jr';

/**
 * Whether a text operand holds no word arXiv's search looks up: none at all
 * (`!!!`, `ti:...`), or only words its index drops. A stop word can still be an
 * author's name (`au:An`), and a phrase of them matches as written outside
 * {@link dropsPhraseStopwords} (`abs:"of the"`, 2,235,755 live). Not counted
 * either: a wildcard (`jr:*`), and an empty phrase, which arXiv leaves out
 * (live `"" AND cat:cs.CL` is all of cs.CL).
 */
function holdsNoSearchableWord(field: string | undefined, value: string, phrase: boolean): boolean {
  if (value.trim() === '' || (!phrase && holdsWildcard(value))) return false;
  const words = ftsWords(value);
  if (words.length === 0) return true;
  if (field === 'au') return false;
  if (phrase) {
    return (
      dropsPhraseStopwords(field) && words.every((word) => PHRASE_STOPWORDS.has(word.toLowerCase()))
    );
  }
  // A part holding two words is one arXiv keeps whole (`and.or`), not a stop word.
  return separatedParts(value)
    .map(ftsWords)
    .every(([word, next]) => !word || (!next && STOPWORDS.has(word.toLowerCase())));
}

/** Whether an unquoted value holds `*` or `?`, which arXiv reads as a wildcard. */
const holdsWildcard = (value: string): boolean => value.includes('*') || value.includes('?');

/**
 * Where arXiv answers HTTP 500 to an unquoted value that starts with a wildcard
 * (`undefined`: an unprefixed term), each measured live on 2026-12-15. A `cat:`
 * wildcard works anywhere. One later in the value works too, even after a
 * separator: live `ti:super-*conduct` answers 200.
 */
const LEADING_WILDCARD_REFUSED: ReadonlySet<string | undefined> = new Set([
  undefined,
  'all',
  'ti',
  'au',
  'abs',
  'co',
  'jr',
  'doi',
  'rn',
  'id',
]);

/**
 * Where it answers HTTP 500 to a lone `*` as well. After `ti:`, `au:`, `abs:`,
 * `co:`, and `jr:` one matches every paper that has the field (`jr:* AND
 * cat:cs.CL` is 9,813); after `rn:` and `id:` it is unmeasured.
 */
const LONE_WILDCARD_REFUSED: ReadonlySet<string | undefined> = new Set([undefined, 'all', 'doi']);

/**
 * Prefix → `papers_fts` column. Every entry here has to be an indexed column of
 * the FTS5 table (schema v3 indexes all five) — routing a prefix at a column
 * outside the index raises `no such column` at query time, not at build time.
 */
const FTS_COLUMN: Record<Exclude<TextField, 'all'>, string> = {
  ti: 'title',
  au: 'authors',
  abs: 'abstract',
  co: 'comment',
  jr: 'journal_ref',
};

/** Columns `all:` fans out across — the whole FTS index, matching arXiv's own
 * all-fields prefix. */
const ALL_COLUMNS: readonly string[] = Object.values(FTS_COLUMN);

// ---------------------------------------------------------------------------
// Lexer
// ---------------------------------------------------------------------------

/**
 * Operator words are case-sensitive, as on arXiv: `or` and `andnot` are search
 * terms. `AND` followed by the bare word `NOT` is one `ANDNOT` token, the parse
 * arXiv echoes for it.
 */
function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  /** The scope of each open group, the query's own level first. */
  const scopes: (string | undefined)[] = [undefined];
  /** What a term or group read next falls under: a prefix just read with no value, else its group's scope. */
  const scope = (): string | undefined => {
    const last = tokens.at(-1);
    return (last?.kind === 'field' || last?.kind === 'unserved') &&
      !last.phrase &&
      last.value === ''
      ? last.field
      : scopes.at(-1);
  };
  let i = 0;
  while (i < input.length) {
    const start = i;
    const ch = input[i] ?? '';
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '(') {
      i++;
      scopes.push(scope());
      tokens.push({ kind: 'lparen', start, end: i });
      continue;
    }
    if (ch === ')') {
      i++;
      if (scopes.length > 1) scopes.pop();
      tokens.push({ kind: 'rparen', start, end: i });
      continue;
    }
    const rangeMatch = DATE_RANGE_PATTERN.exec(input.slice(i));
    if (rangeMatch?.[1] && rangeMatch[2]) {
      i += rangeMatch[0].length;
      const [, from, to] = rangeMatch;
      tokens.push({ kind: 'daterange', field: 'submittedDate', from, to, start, end: i });
      continue;
    }
    const unservedRange = UNSERVED_RANGE_PATTERN.exec(input.slice(i));
    if (unservedRange?.[2] && unservedRange[3]) {
      i += unservedRange[0].length;
      const [, name, from, to] = unservedRange;
      const field = name === 'submittedDate' ? name : 'lastUpdatedDate';
      tokens.push({ kind: 'unserved_range', field, from, to, start, end: i });
      continue;
    }
    // Consume unknown prefixes with their quoted value too, so rewrites
    // cannot touch a category or range inside the phrase.
    const fieldMatch = input.slice(i).match(/^([^\s():"]+):/);
    if (fieldMatch) {
      const fieldName = fieldMatch[1] ?? '';
      const field = FIELD_MAP.get(fieldName);
      const unserved = UNSERVED_FIELDS.has(fieldName);
      if (field || unserved || input[i + fieldMatch[0].length] === '"') {
        i += fieldMatch[0].length;
        const { value, phrase, consumed } = consumeValue(input, i);
        i += consumed;
        if (field) tokens.push({ kind: 'field', field, value, phrase, start, end: i });
        else if (unserved) {
          tokens.push({ kind: 'unserved', field: fieldName, value, phrase, start, end: i });
        } else tokens.push({ kind: 'unknown_quoted_prefix', start, end: i });
        continue;
      }
    }
    // Bare word or quoted phrase
    const { value, phrase, consumed } = consumeValue(input, i);
    i += consumed;
    if (!phrase && value === 'AND') {
      const not = followingNot(input, i);
      if (not !== undefined) {
        i = not;
        tokens.push({ kind: 'andnot', start, end: i });
        continue;
      }
    }
    if (!phrase && (value === 'AND' || value === 'OR' || value === 'ANDNOT')) {
      tokens.push({
        kind: value === 'AND' ? 'and' : value === 'OR' ? 'or' : 'andnot',
        start,
        end: i,
      });
      continue;
    }
    tokens.push({ kind: 'term', scope: scope(), value, phrase, start, end: i });
  }
  return tokens;
}

/** The end of a bare `NOT` word that is the next token after `from`, if it is one. */
function followingNot(input: string, from: number): number | undefined {
  let i = from;
  while (i < input.length && /\s/.test(input[i] ?? '')) i++;
  if (input[i] === '"') return;
  const { value, consumed } = consumeValue(input, i);
  return value === 'NOT' ? i + consumed : undefined;
}

function consumeValue(
  input: string,
  start: number,
): { consumed: number; phrase: boolean; value: string } {
  const ch = input[start];
  if (ch === '"') {
    const end = input.indexOf('"', start + 1);
    if (end === -1) {
      // Unterminated quote — treat the rest of the string as a phrase
      return { value: input.slice(start + 1), phrase: true, consumed: input.length - start };
    }
    return { value: input.slice(start + 1, end), phrase: true, consumed: end - start + 1 };
  }
  let i = start;
  while (i < input.length) {
    const c = input[i] ?? '';
    if (/\s/.test(c) || c === '(' || c === ')') break;
    i++;
  }
  return { value: input.slice(start, i), phrase: false, consumed: i - start };
}

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

/**
 * A node of the parsed query: an operand, a parenthesized group, or an operator
 * with its two operands. A `text` operand matches in the column its prefix
 * names (any column when it has none), or across the columns for `all:`: its
 * `terms` in the non-author columns ({@link textTerms}), its folded value in
 * `authors` ({@link ftsOperand}). `filters` and `catOnly` are settled when the
 * node is built.
 */
type Node = {
  /** Only `cat:` operands, alone or in groups of their own, joined by `OR`: one category group. */
  catOnly: boolean;
  /** The node holds a `cat:` or `submittedDate:` operand at any depth. */
  filters: boolean;
} & (
  | { kind: 'cat'; value: string }
  | { kind: 'window'; from: string; to: string }
  | { kind: 'text'; field?: TextField; value: string; terms: readonly string[] }
  | { kind: 'group'; child: Node }
  | { kind: Operator; left: Node; right: Node }
);

type Join = Extract<Node, { kind: Operator }>;

const join = (kind: Operator, left: Node, right: Node): Node => ({
  kind,
  left,
  right,
  filters: left.filters || right.filters,
  catOnly: kind === 'or' && left.catOnly && right.catOnly,
});

const group = (child: Node): Node => ({
  kind: 'group',
  child,
  filters: child.filters,
  catOnly: child.catOnly,
});

/**
 * An operand as the mirror reads it, or why only arXiv can answer the query. A
 * `cat:` or `submittedDate:` operand is a filter; any other is text.
 */
function mirrorOperand(t: OperandToken): LiveRouteReason | Node {
  switch (t.kind) {
    case 'daterange':
      return { kind: 'window', from: t.from, to: t.to, filters: true, catOnly: false };
    case 'unserved':
    case 'unserved_range':
      return 'field_not_in_mirror';
    case 'unknown_quoted_prefix':
      return t.kind;
    case 'term':
    case 'field': {
      const field = t.kind === 'field' ? t.field : undefined;
      const empty = field ? 'empty_field_value' : 'empty_phrase';
      if (t.value.trim().length === 0) return empty;
      if (field === 'cat') return { kind: 'cat', value: t.value, filters: true, catOnly: true };
      if (!t.phrase && holdsWildcard(t.value)) return 'wildcard_term';
      if (STOPWORDS.has(t.value.trim().toLowerCase())) return 'stopword_term';
      if (t.phrase && phraseNeedsLive(t.value, field)) return 'stopword_term';
      if (field === 'au' && holdsSeveralWords(foldAuthorText(t.value))) return 'multiword_author';
      const terms = field === 'au' ? [t.value] : textTerms(t.value, t.phrase);
      if (terms === 'no_word') return empty;
      if (terms === 'stopword') return 'stopword_term';
      return {
        kind: 'text',
        ...(field && { field }),
        value: t.value,
        terms,
        filters: false,
        catOnly: false,
      };
    }
  }
}

/** What {@link parse} makes of a query's operands, groups, and operators. */
interface Reading<N extends object> {
  group: (child: N) => N;
  join: (kind: Operator, left: N, right: N) => N;
  /**
   * An operand's node, a reason to stop and send the query live, or undefined
   * for one that stands for nothing.
   */
  operand: (token: OperandToken) => LiveRouteReason | N | undefined;
}

const MIRROR_READING: Reading<Node> = { group, join, operand: mirrorOperand };

/**
 * Parse with arXiv's grammar into a tree of the nodes `reading` builds. Each
 * paren level is read as a flat chain of operands and operators, then folded
 * from the right as the level closes, so `a op b op c` becomes `a op (b op c)`;
 * adjacent operands are joined with `OR`. Iterative throughout: caller text can
 * nest as deep as it is long.
 *
 * Operators are read tolerantly: one with no left operand, one
 * straight after another (the earlier wins), and a trailing one are dropped,
 * and an empty `()` contributes nothing.
 */
function parse<N extends object>(
  tokens: readonly Token[],
  reading: Reading<N>,
): { root: N | undefined } | LiveQuery {
  /** A paren level being read: its operands, the operators between them, and the operator read since its last operand. */
  interface Frame {
    items: N[];
    ops: Operator[];
    pending: Operator | undefined;
  }
  const stack: Frame[] = [{ items: [], ops: [], pending: undefined }];

  const attach = (frame: Frame, item: N) => {
    if (frame.items.length > 0) frame.ops.push(frame.pending ?? 'or');
    frame.items.push(item);
    frame.pending = undefined;
  };
  const fold = ({ items, ops }: Frame): N | undefined => {
    let node = items.at(-1);
    for (let i = items.length - 2; i >= 0; i--) {
      node = reading.join(ops[i] as Operator, items[i] as N, node as N);
    }
    return node;
  };
  const live = (reason: LiveRouteReason): LiveQuery => ({ route: 'live', reason });

  for (const t of tokens) {
    const frame = stack.at(-1) as Frame;
    switch (t.kind) {
      case 'lparen':
        stack.push({ items: [], ops: [], pending: undefined });
        break;
      case 'rparen': {
        if (stack.length === 1) return live('unbalanced_parens');
        stack.pop();
        const child = fold(frame);
        if (child) attach(stack.at(-1) as Frame, reading.group(child));
        break;
      }
      case 'and':
      case 'or':
      case 'andnot':
        if (frame.items.length > 0 && frame.pending === undefined) frame.pending = t.kind;
        break;
      default: {
        const operand = reading.operand(t);
        if (typeof operand === 'string') return live(operand);
        if (operand) attach(frame, operand);
      }
    }
  }
  if (stack.length > 1) return live('unbalanced_parens');
  return { root: fold(stack[0] as Frame) };
}

/** What a mirror search applies beside the FTS match. */
interface Lifted {
  categoryGroups: string[][];
  published: Bounds;
}

/**
 * Lift each filter that is a conjunct of the whole query: every step from the
 * root to it is either side of an `AND` or the left side of an `ANDNOT`, and
 * parentheses are no step. A `cat:`-only `OR` set reached that way is one
 * category group. A filter anywhere else routes the query live, so a lift is
 * used only when the filter beside the match means what arXiv means.
 *
 * Returns the lifted nodes and every operator and group the walk passed
 * through, each before its operands, for {@link residual}.
 */
function lift(
  root: Node,
): { lifted: Lifted; removed: Set<Node>; visited: Node[] } | LiveRouteReason {
  const lifted: Lifted = { categoryGroups: [], published: {} };
  const removed = new Set<Node>();
  const visited: Node[] = [];
  const stack: { conjunct: boolean; node: Node }[] = [{ node: root, conjunct: true }];
  for (let next = stack.pop(); next; next = stack.pop()) {
    const { node, conjunct } = next;
    if (!node.filters) continue;
    if (!conjunct) return 'filter_not_conjunct';
    if (node.catOnly) {
      const codes = catOnlyCodes(node);
      // An empty group is no filter at all downstream, so lifting it would widen the search.
      if (codes.length === 0) return 'empty_category';
      lifted.categoryGroups.push(codes);
      removed.add(node);
      continue;
    }
    switch (node.kind) {
      case 'window':
        lifted.published = intersectBounds(lifted.published, {
          from: stampToIso(node.from),
          to: stampToIso(node.to),
        });
        removed.add(node);
        break;
      case 'group':
        visited.push(node);
        stack.push({ node: node.child, conjunct });
        break;
      // Not `catOnly`, so a filter below it is a disjunct of something else.
      case 'or':
        return 'filter_not_conjunct';
      case 'and':
      case 'andnot':
        visited.push(node);
        // The left operand pops first, so category groups keep source order.
        stack.push({ node: node.right, conjunct: node.kind === 'and' });
        stack.push({ node: node.left, conjunct });
        break;
    }
  }
  return { lifted, removed, visited };
}

/** The union of the subtrees a `cat:`-only `OR` set names, in source order. */
function catOnlyCodes(node: Node): string[] {
  const codes = new Set<string>();
  const pending: Node[] = [node];
  for (let next = pending.pop(); next; next = pending.pop()) {
    if (next.kind === 'group') pending.push(next.child);
    else if (next.kind === 'or') pending.push(next.right, next.left);
    else if (next.kind === 'cat') for (const code of categorySubtree(next.value)) codes.add(code);
  }
  return [...codes];
}

/**
 * What a node leaves for the FTS expression once its filters are lifted:
 * nothing, a positive expression, or `negated` — the terms on the right of an
 * `ANDNOT` whose left operand was lifted whole, which FTS5 can only express
 * beside a positive term (`x AND (cat:X ANDNOT r)` emits `x NOT r`).
 */
type Residual = { kind: 'empty' } | { kind: 'positive' | 'negated'; node: Node };

/**
 * The FTS tree left once the lifted filters are taken out, settled bottom-up
 * over the nodes {@link lift} passed through (each after its operands), or the
 * reason the query goes live: a parenthesized group, or the whole query, whose
 * residual is negated alone.
 */
function residual(
  root: Node,
  removed: ReadonlySet<Node>,
  visited: readonly Node[],
): Residual | LiveRouteReason {
  const settled = new Map<Node, Residual>();
  const of = (node: Node): Residual =>
    settled.get(node) ?? (removed.has(node) ? { kind: 'empty' } : { kind: 'positive', node });
  for (let i = visited.length - 1; i >= 0; i--) {
    const node = visited[i] as Node;
    if (node.kind === 'group') {
      const inner = of(node.child);
      if (inner.kind === 'negated') return 'no_positive_term';
      settled.set(
        node,
        inner.kind === 'empty'
          ? inner
          : { kind: 'positive', node: inner.node === node.child ? node : group(inner.node) },
      );
    } else if (node.kind === 'and' || node.kind === 'andnot') {
      settled.set(node, combine(node, of(node.left), of(node.right)));
    }
  }
  const top = of(root);
  return top.kind === 'negated' ? 'no_positive_term' : top;
}

/** An `AND` or `ANDNOT` node's residual, from its operands' residuals. */
function combine(node: Join, left: Residual, right: Residual): Residual {
  // The right of an ANDNOT holds no filter, so it is always positive.
  const r =
    node.kind === 'andnot' && right.kind === 'positive'
      ? { ...right, kind: 'negated' as const }
      : right;
  if (left.kind === 'empty') return r;
  if (r.kind === 'empty') return left;
  if (left.kind === 'positive' && r.kind === 'positive') {
    return {
      kind: 'positive',
      node:
        left.node === node.left && r.node === node.right ? node : join('and', left.node, r.node),
    };
  }
  if (left.kind === 'positive' || r.kind === 'positive') {
    const [kept, negated] = left.kind === 'positive' ? [left, r] : [r, left];
    const unchanged =
      node.kind === 'andnot' && kept.node === node.left && negated.node === node.right;
    return { kind: 'positive', node: unchanged ? node : join('andnot', kept.node, negated.node) };
  }
  return { kind: 'negated', node: join('or', left.node, r.node) };
}

// ---------------------------------------------------------------------------
// FTS5 emission
// ---------------------------------------------------------------------------

const FTS_OPERATOR: Record<Operator, string> = { and: ' AND ', or: ' OR ', andnot: ' NOT ' };

/**
 * Emit the FTS5 expression for a filter-free tree, top-down with an explicit
 * work stack. Every operand of an operator that is itself an operator is
 * parenthesized, so FTS5's own precedence (`NOT` over `AND` over `OR`) and its
 * implicit `AND` never decide a grouping: `a ANDNOT b AND c` emits
 * `"a" NOT ("b" AND "c")`, and adjacent `a b` emits `"a" OR "b"`.
 */
function emitMatch(root: Node): string {
  const out: string[] = [];
  const work: (string | Node)[] = [root];
  const pushOperand = (node: Node) => {
    if (node.kind === 'and' || node.kind === 'or' || node.kind === 'andnot') {
      work.push(')', node, '(');
    } else {
      work.push(node);
    }
  };
  for (let next = work.pop(); next !== undefined; next = work.pop()) {
    if (typeof next === 'string') {
      out.push(next);
      continue;
    }
    switch (next.kind) {
      case 'text':
        out.push(ftsOperand(next.field, next.value, next.terms));
        break;
      case 'group':
        work.push(')', next.child, '(');
        break;
      case 'and':
      case 'or':
      case 'andnot':
        pushOperand(next.right);
        work.push(FTS_OPERATOR[next.kind]);
        pushOperand(next.left);
        break;
    }
  }
  return out.join('');
}

/**
 * Twice the length of the longest value in a filter-free tree that can mark a
 * match's title — a `ti:`, `all:`, or unprefixed value outside the right of
 * every `ANDNOT` — counted in characters as SQLite's `length()` counts them,
 * or undefined when no value reaches the title. The store tests a title for an
 * exact match only up to this length, so `highlight()` runs on the few titles
 * that could pass (issue #123). Iterative, like {@link emitMatch}.
 */
function titleLengthBound(root: Node): number | undefined {
  let longest = 0;
  const work: { negated: boolean; node: Node }[] = [{ node: root, negated: false }];
  for (let next = work.pop(); next; next = work.pop()) {
    const { node, negated } = next;
    switch (node.kind) {
      case 'text':
        if (!negated && (node.field === undefined || node.field === 'ti' || node.field === 'all')) {
          longest = Math.max(longest, [...node.value.trim()].length);
        }
        break;
      case 'group':
        work.push({ node: node.child, negated });
        break;
      case 'and':
      case 'or':
      case 'andnot':
        work.push(
          { node: node.left, negated },
          { node: node.right, negated: negated || node.kind === 'andnot' },
        );
        break;
    }
  }
  return longest > 0 ? 2 * longest : undefined;
}

/** Every FTS column but `authors`, as one FTS5 column filter. */
const UNFOLDED_COLUMNS = `{${ALL_COLUMNS.filter((col) => col !== FTS_COLUMN.au).join(' ')}}`;

/**
 * The FTS5 operand for one text value. Every column but `authors` matches its
 * `terms` as written: the value as one phrase, or the AND of an unquoted
 * value's parts in parentheses, so the column filter covers every part
 * (`ti:x-ray` → `title:("x" AND "ray")`, issues #106, #113). Wherever the value
 * reaches `authors` — an `au:` value, and the authors arm of `all:` and of an
 * unprefixed term — it is folded as arXiv's author search reads it and as the
 * index folds that column, its hyphens kept inside one word (issues #100,
 * #106, #107), and shielded from the stemmer, which stems the other columns'
 * terms (#112). An `all:` or unprefixed value split into parts ANDs them
 * within each column and ORs the columns, the authors arm splitting its folded
 * value at the same separators and dropping the parts arXiv's index drops, read
 * without the shield (an authors arm left only dropped words keeps its
 * phrase): live `all:Sobolev/Poincaré` matches the per-field OR (598), not
 * `all:Sobolev AND all:Poincaré` (641) (issue #113). An unprefixed term that
 * does not split takes a column filter and the authors arm only when its fold
 * changes more than its case. The shield changes every value holding one of
 * `s d g y l i r n m e c t u`, so nearly every one does; one with none of them
 * and nothing to fold (`kh`, `2401`) emits as written.
 */
function ftsOperand(field: TextField | undefined, raw: string, terms: readonly string[]): string {
  const value = quoteFtsValue(raw);
  const matched = ftsAnd(terms);
  if (field !== undefined && field !== 'au' && field !== 'all') {
    return `${FTS_COLUMN[field]}:${matched}`;
  }
  const folded = foldAuthorText(raw);
  const author = quoteFtsValue(folded);
  if (field === 'au') return `${FTS_COLUMN.au}:${author}`;
  const perColumn = (other: string, authors: string) =>
    `(${ALL_COLUMNS.map((col) => `${col}:${col === FTS_COLUMN.au ? authors : other}`).join(' OR ')})`;
  if (matched !== value) {
    const authorTerms = textTerms(folded, false, withoutStemShield);
    return perColumn(matched, typeof authorTerms === 'string' ? author : ftsAnd(authorTerms));
  }
  if (field === 'all') return perColumn(value, author);
  return author.toLowerCase() === value.toLowerCase()
    ? value
    : `(${UNFOLDED_COLUMNS}:${value} OR ${FTS_COLUMN.au}:${author})`;
}

/** Terms as one FTS5 operand: a lone term quoted, several AND-ed in parentheses. */
function ftsAnd(terms: readonly string[]): string {
  const quoted = terms.map(quoteFtsValue);
  return quoted.length === 1 ? quoted.join('') : `(${quoted.join(' AND ')})`;
}

// ---------------------------------------------------------------------------
// Translator
// ---------------------------------------------------------------------------

/**
 * Translate an arXiv-syntax query into an FTS5 MATCH expression plus the
 * structured filters that cannot ride in FTS — category groups and a
 * submitted-date window — or route it live. The query is read with arXiv's
 * grammar (see the module header). A `cat:` or `submittedDate:` operand is
 * lifted only when it is a conjunct of the whole query: every step from the top
 * to it is either side of an `AND` or the left side of an `ANDNOT`. There a
 * filter beside the match means exactly what arXiv means; anywhere else
 * (`t OR cat:X`, `t cat:X`, `t ANDNOT cat:X`) it cannot, and the query goes
 * live, as does one the mirror cannot read at all ({@link LiveRouteReason}).
 * See issues #65, #82.
 */
export function translateQuery(query: string): TranslatedQuery {
  const parsed = parse(tokenize(query), MIRROR_READING);
  if ('route' in parsed) return parsed;
  if (!parsed.root) return { route: 'live', reason: 'empty_query' };
  const lifting = lift(parsed.root);
  if (typeof lifting === 'string') return { route: 'live', reason: lifting };
  const left = residual(parsed.root, lifting.removed, lifting.visited);
  if (typeof left === 'string') return { route: 'live', reason: left };
  const { lifted } = lifting;
  if (
    left.kind === 'empty' &&
    lifted.categoryGroups.length === 0 &&
    lifted.published.from === undefined &&
    lifted.published.to === undefined
  ) {
    return { route: 'live', reason: 'empty_query' };
  }
  const bound = left.kind === 'positive' ? titleLengthBound(left.node) : undefined;
  return {
    route: 'mirror',
    ...(left.kind === 'positive' && { matchExpr: emitMatch(left.node) }),
    ...lifted,
    ...(bound !== undefined && { titleLengthBound: bound }),
  };
}

/**
 * Expand each `cat:` with {@link categorySearchTerm} and spell every complete
 * date range as the mirror reads it, leaving all other text byte-identical.
 * Both rewrites apply even when category case folding is disabled (#129).
 *
 * arXiv matches a bare `cat:` code literally: `cat:astro-ph` reaches only the
 * legacy flat papers filed under that exact string, and `cat:cs` reaches
 * nothing at all, because arXiv never assigns the bare group name. The mirror
 * has always read the same operand as its whole subtree. Expanding here gives
 * the live path the subtree the `category` parameter already gets, so one
 * `cat:` operand means one thing regardless of which backend answers — which is
 * also what the tool's `query` description has always claimed. See issue #36.
 *
 * An alias code rewrites to its canonical code (`cat:cs.NA` → `cat:math.NA`),
 * which is the only code arXiv's search matches, and a subtree or wildcard that
 * spans an alias gains its canonical code (issue #99). Any other leaf code, a
 * standalone archive, and a wildcard spanning no alias rewrite to themselves.
 * `translateQuery` needs no counterpart because it expands `cat:` through the
 * same taxonomy on the way into its category filter.
 *
 * A quoted value holding whitespace (`cat:"cs CL"`) is no code and stays as
 * written: unquoted, arXiv would read it as `cat:cs OR all:CL`, while it
 * answers the quoted form, as the mirror does, with nothing.
 */
export function expandCategoryOperands(query: string): string {
  let out = '';
  let cursor = 0;
  for (const t of tokenize(query)) {
    if (t.kind === 'daterange') {
      out += `${query.slice(cursor, t.start)}submittedDate:[${t.from} TO ${t.to}]`;
    } else if (t.kind === 'field' && t.field === 'cat') {
      if (t.phrase && /\s/.test(t.value.trim())) continue;
      out += query.slice(cursor, t.start) + categorySearchTerm(t.value);
    } else continue;
    cursor = t.end;
  }
  return cursor === 0 ? query : out + query.slice(cursor);
}

/**
 * Every complete date range in the query, in order, wherever it sits. One
 * inside a quoted phrase is text.
 */
export function dateRangeOperands(query: string): DateRange[] {
  return tokenize(query).flatMap((t) =>
    t.kind === 'daterange' || t.kind === 'unserved_range'
      ? [{ field: t.field, from: t.from, to: t.to }]
      : [],
  );
}

/** Operands in query order, nested as the operators that join them are, so a join costs nothing. */
type Operands = Span | readonly [Operands, Operands];

/**
 * The operands with no searchable word that leave a node with nothing to match
 * whatever its others hold, if it has any: either side of an `AND`, both sides
 * of an `OR` (adjacency included), and the left of an `ANDNOT`. A prefix with
 * no value stands for nothing; the term after it carries it as its scope.
 */
const WORDLESS_READING: Reading<{ emptiedBy: Operands | undefined }> = {
  group: (child) => child,
  join(kind, { emptiedBy: left }, { emptiedBy: right }) {
    if (kind === 'andnot') return { emptiedBy: left };
    if (left && right) return { emptiedBy: [left, right] };
    return { emptiedBy: kind === 'and' ? (left ?? right) : undefined };
  },
  operand(t) {
    if (t.kind !== 'term' && t.kind !== 'field') return { emptiedBy: undefined };
    if (t.kind === 'field' && !t.phrase && t.value === '') return;
    const field = t.kind === 'field' ? t.field : t.scope;
    const isText = field === undefined || (field !== 'cat' && FIELD_MAP.has(field));
    const wordless = isText && holdsNoSearchableWord(field, t.value, t.phrase);
    return { emptiedBy: wordless ? t : undefined };
  },
};

/**
 * The operands, as the caller wrote them, that empty a search by themselves
 * because they hold no searchable word ({@link holdsNoSearchableWord}). One
 * whose place in the query cannot empty it (`!!! OR x`, `x ANDNOT !!!`) is left
 * out, and so is every one in a query with unbalanced parentheses, which has no
 * single reading.
 */
export function wordlessOperands(query: string): string[] {
  const parsed = parse(tokenize(query), WORDLESS_READING);
  const written = new Set<string>();
  const pending: Operands[] = [];
  if ('root' in parsed && parsed.root?.emptiedBy) pending.push(parsed.root.emptiedBy);
  for (let next = pending.pop(); next; next = pending.pop()) {
    if ('start' in next) written.add(query.slice(next.start, next.end));
    else pending.push(next[1], next[0]);
  }
  return [...written];
}

/** A term arXiv refuses because it starts with a wildcard. */
export interface LeadingWildcard {
  /** The prefix arXiv reads the term under, if any. */
  field: string | undefined;
  /** The term as the caller wrote it, prefix included. */
  term: string;
  /** The term with no prefix. */
  value: string;
}

/**
 * The first term in the query that arXiv answers with HTTP 500 for starting
 * with `*` or `?`, wherever it sits. A wildcard inside quotes is text.
 */
export function leadingWildcard(query: string): LeadingWildcard | undefined {
  for (const t of tokenize(query)) {
    if (t.kind !== 'term' && t.kind !== 'field' && t.kind !== 'unserved') continue;
    if (t.phrase || !/^[*?]/.test(t.value)) continue;
    const field = t.kind === 'term' ? t.scope : t.field;
    if ((t.value === '*' ? LONE_WILDCARD_REFUSED : LEADING_WILDCARD_REFUSED).has(field)) {
      return { field, term: query.slice(t.start, t.end), value: t.value };
    }
  }
  return;
}

/** One `cat:` code {@link foldCategoryOperands} respelled: as written, and as searched. */
export interface CategoryFold {
  searched: string;
  written: string;
}

/**
 * Rewrite every `cat:` operand whose code {@link foldCategoryCase} respells as
 * `cat:<taxonomy spelling>`, leaving the rest of the query byte-identical, and
 * list each code it respelled in query order. A taxonomy code holds no
 * whitespace or quote, so an operand written quoted loses nothing; a code no
 * searchable code matches in any case, and a `cat:` inside a quoted phrase (a
 * term, not an operand), stay as written. Runs before {@link translateQuery} and
 * {@link expandCategoryOperands}, so both backends read the canonical code. See
 * issue #118.
 */
export function foldCategoryOperands(query: string): {
  folds: CategoryFold[];
  query: string;
} {
  const folds: CategoryFold[] = [];
  let out = '';
  let cursor = 0;
  for (const t of tokenize(query)) {
    if (t.kind !== 'field' || t.field !== 'cat') continue;
    const searched = foldCategoryCase(t.value);
    if (searched === undefined || searched === t.value) continue;
    folds.push({ written: t.value, searched });
    out += `${query.slice(cursor, t.start)}cat:${searched}`;
    cursor = t.end;
  }
  return { folds, query: cursor === 0 ? query : out + query.slice(cursor) };
}

/**
 * Encode a value as an FTS5 quoted token. Quoting handles whitespace,
 * punctuation, and FTS5 reserved characters in one stroke; double-quotes
 * inside the value are escaped per FTS5 syntax (`""`). The parser routes an
 * empty or whitespace-only value live, so every value here has a word in it.
 */
function quoteFtsValue(value: string): string {
  return `"${value.trim().replace(/"/g, '""')}"`;
}
