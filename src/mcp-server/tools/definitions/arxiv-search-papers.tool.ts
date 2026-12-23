/**
 * @fileoverview arxiv_search_papers tool — search arXiv papers by query with category and sort filters.
 * @module mcp-server/tools/definitions/arxiv-search-papers
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createCounter, markdown } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import { getArxivService } from '@/services/arxiv/arxiv-service.js';
import { wordlessOperands } from '@/services/arxiv/mirror/query.js';
import { MIRROR_SEARCH_MATCH_CAP } from '@/services/arxiv/mirror/store.js';
import { readUrlEncoding } from '@/services/arxiv/mirror/url-encoding.js';
import {
  ARXIV_API_RESULT_LIMIT,
  formatPaper,
  MetadataSourceSchema,
  MIRROR_HARVEST_TIME,
  PaperMetadataSchema,
  SORT_BY_MAP,
} from '@/services/arxiv/types.js';

/**
 * Deepest pagination offset the schema accepts. arXiv's API serves only its
 * first {@link ARXIV_API_RESULT_LIMIT} results, so on the live path the service
 * cuts a page at that limit and refuses a start at it; the local mirror has no
 * such limit and serves every start up to this one. Shared by the `start`
 * schema and the mirror's truncation guidance. See issues #2, #27, and #56.
 */
const MAX_START = 10_000;

/**
 * Papers served per call. arXiv answers a page this size in one paced request
 * (about 1 MB per response surface); its documented per-request maximum is
 * 2,000. A larger `max_results` serves this many and the truncation disclosure
 * says how to reach the rest. See issues #51, #120.
 */
const PAGE_CAP = 500;

/** Calls whose `max_results` asked for more than {@link PAGE_CAP} and was served at it (#120). */
const maxResultsClamped = createCounter(
  'arxiv.search.max_results_clamped',
  'arxiv_search_papers calls whose max_results was served at the per-call page cap',
  '{calls}',
);

/** The `max_results` description, for the clamp (`ARXIV_CLAMP_LIMITS` on) or the strict limit. */
function maxResultsDescription(clamp: boolean): string {
  const limit = clamp
    ? `At most ${PAGE_CAP} are returned per call: a larger value returns the first ${PAGE_CAP}, and when`
    : `At most ${PAGE_CAP} per call. When`;
  return `Maximum results to return. Default 10. ${limit} more matches exist the response says how to reach them — the start of the next page, or date windows once paging cannot reach them all. arXiv serves only the first ${ARXIV_API_RESULT_LIMIT} results of a query, so a page reaching past result ${ARXIV_API_RESULT_LIMIT} can come back cut short at it, and the response says so. Each result includes title, authors, abstract, and metadata — keep low to limit response size.`;
}

/**
 * `max_results`: an integer from 1 up. With `ARXIV_CLAMP_LIMITS` on (the
 * default) it advertises no maximum and the handler serves a larger value at
 * {@link PAGE_CAP}; off, it advertises and enforces `maximum: PAGE_CAP`.
 * `.int()` would advertise and enforce `Number.MAX_SAFE_INTEGER`, so the
 * integer test is a `.check()` that `.meta()` advertises as `type: 'integer'`.
 * The advertised `maximum` and description are getters, read each time
 * tools/list is emitted, by which time `setup()` has parsed the config (#120).
 */
const MaxResultsSchema = z
  .number()
  .min(1)
  .check((payload) => {
    if (!Number.isInteger(payload.value)) {
      payload.issues.push({
        code: 'invalid_type',
        expected: 'int',
        format: 'safeint',
        input: payload.value,
      });
    } else if (!getServerConfig().clampLimits && payload.value > PAGE_CAP) {
      payload.issues.push({
        code: 'too_big',
        origin: 'number',
        maximum: PAGE_CAP,
        inclusive: true,
        input: payload.value,
      });
    }
  })
  .meta({
    type: 'integer',
    get maximum() {
      return getServerConfig().clampLimits ? undefined : PAGE_CAP;
    },
  })
  .default(10)
  .meta({
    get description() {
      return maxResultsDescription(getServerConfig().clampLimits);
    },
  });

/**
 * The `category` description. With `ARXIV_NORMALIZE_CATEGORY_CASE` on (the
 * default) a code is read in any case; off, only its taxonomy spelling is (#118).
 */
function categoryDescription(foldCase: boolean): string {
  const anyCase = foldCase ? ', its code read in any case ("cs.cl" as cs.CL)' : '';
  return `Restrict results to an arXiv category${anyCase}. A leaf code ("cs.CL", "math.AG") matches exactly. An alias code matches the papers of the canonical code arXiv lists in its place: "cs.NA" matches math.NA, "cs.SY" eess.SY, "math.IT" cs.IT, "math.MP" math-ph, "stat.TH" math.ST, "q-fin.EC" econ.GN. A bare archive code ("astro-ph", "cond-mat", "cs", "math") matches the whole archive — its subject classes plus the legacy flat papers filed before the archive was subdivided — and the canonical codes of the aliases in it, so "cs" also matches math.NA and eess.SY. Note "physics" is the general-physics archive (physics.*), not the wider physics group: astro-ph, cond-mat, hep-*, quant-ph and the rest are separate archive codes. Use arxiv_list_categories to discover subject classes.`;
}

/** The mirror's count cap as the `totalFound` description spells it (issue #78). */
const CAP_TEXT = MIRROR_SEARCH_MATCH_CAP.toLocaleString('en-US');

/** Optional `YYYY-MM-DD`. Empty string passes so form-based clients that submit
 * the whole schema shape aren't punished; the handler treats it as unset. */
const OPTIONAL_DATE = /^(\d{4}-\d{2}-\d{2})?$/;

/** The lowercased spellings `sort_by` reads as each criterion: its own name and arXiv's. */
const SORT_BY_SPELLINGS = new Map(
  Object.entries(SORT_BY_MAP).flatMap(([sortBy, apiName]) => [
    [sortBy, sortBy],
    [apiName.toLowerCase(), sortBy],
  ]),
);

/**
 * `sort_by` preprocess: a value is read without regard to case or surrounding
 * whitespace, and arXiv's own `submittedDate` / `lastUpdatedDate` as the
 * criterion they name. Pass anything else through to the advertised enum:
 * only the exact empty string can select the default (#126).
 */
function canonicalSortBy(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  return SORT_BY_SPELLINGS.get(value.trim().toLowerCase()) ?? value;
}

/**
 * The `query` description. Its `cat:` entry says a code is read in any case
 * only while `ARXIV_NORMALIZE_CATEGORY_CASE` is on (the default).
 */
function queryDescription(foldCase: boolean): string {
  const anyCase = foldCase ? ', its code read in any case' : '';
  return `Search query. Field prefixes: ti: (title), au: (author — search the surname and narrow a common one with a category or topic: au:hinton AND cat:cs.LG; a quoted name such as au:"geoffrey hinton" matches when one author's name holds every quoted word, in any order, and an initial does not match a spelled-out first name), abs: (abstract), cat: (category${anyCase} — a leaf code matches exactly, an alias code such as cat:cs.NA matches its canonical code, math.NA, and a bare archive code such as cat:astro-ph matches its whole subtree), co: (comment), jr: (journal ref), rn: (report number), all: (all fields), doi: (journal DOI). Prefixes are case-sensitive (Ti:sapphire is plain text). Complete submittedDate:[YYYYMMDDHHMM TO YYYYMMDDHHMM] ranges accept any capitalization of submittedDate and TO; each bound must be a real UTC date and time, the earlier one first. An unquoted * or ? is a wildcard (ti:superconduct*) and needs a letter or digit before it, except that a lone * after ti:, au:, abs:, co: or jr: matches every paper with that field (jr:*). Boolean operators, uppercase only: AND, OR, ANDNOT. Space-separated terms are joined with OR, so "quantum computing" matches papers with either word; AND requires every term ("quantum AND computing"). The operators share one precedence and group to the right ("a AND b OR c" reads as "a AND (b OR c)"), so use parentheses for any other grouping. Quote a multi-word topic to match it as a phrase (typographic double quotes such as “…” read as straight quotes), and put alternatives in parentheses before a filter so the filter applies to all of them: '"graph neural networks" AND cat:cs.LG', '(ti:transformer OR ti:attention) AND cat:cs.CL'. Omit common words such as of, the, and, for, in when possible. Even inside quotes arXiv can skip them or match another word in their place (ti:"graph and networks" can match "Graph Mixer Networks"), and a phrase of only stop words (ti:"of the") matches nothing in ti:, co: or jr: and empties any AND it joins, while in abs:, all: and bare text it matches literally. In ti:, abs:, co:, jr:, all:, and unprefixed terms, accented and unaccented spellings can match as written; combine both with OR when searching accented terms, e.g. (ti:schrödinger OR ti:schrodinger) (au: already matches both). Examples: "au:bengio AND ti:attention", "all:transformer AND cat:cs.CL".`;
}

/**
 * Only the required query has a minimum. A minimum on the shared string
 * would make validating clients reject an empty query beside a filter (#130).
 */
const QueryText = z
  .string()
  .trim()
  .max(
    1000,
    'Query is too long (max 1000 chars). Use arXiv field prefixes (ti:, au:, abs:, cat:) to narrow the search instead.',
  )
  // Reject C0 control characters except tab (\x09), LF (\x0A), CR (\x0D); arXiv tolerates those in query whitespace.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional — this regex filters them out.
  .regex(/^[^\x00-\x08\x0B\x0C\x0E-\x1F]*$/, 'Query contains control characters.');

const RequiredQuerySchema = QueryText.min(
  1,
  'Query cannot be empty. Provide a search term with optional field prefixes (ti:, au:, abs:, cat:).',
).meta({
  get description() {
    return queryDescription(getServerConfig().normalizeCategoryCase);
  },
});

/** An empty or whitespace-only query reads as no query (#121). */
function blankAsAbsent(value: unknown): unknown {
  return typeof value === 'string' && value.trim() === '' ? undefined : value;
}

/**
 * `query` while `ARXIV_OPTIONAL_QUERY` is on (the default): optional, with a
 * blank value read as none and any other value checked as before (#121).
 */
const OptionalQuerySchema = z.preprocess(blankAsAbsent, QueryText.optional()).meta({
  get description() {
    return `${queryDescription(getServerConfig().normalizeCategoryCase)} Omit query, or leave it empty, to search by category, submitted_from, or submitted_to alone; a call needs a query or at least one of those three.`;
  },
});

/**
 * The search schema switches as this module reads them at import, before `setup()`
 * parses the config. A malformed `ARXIV_*` variable fails that parse here as
 * well; the error is left to `setup()`, which parses again, names the variable
 * in its configuration banner, and stops startup before any schema serves.
 */
function searchInputAtLoad() {
  try {
    return getServerConfig();
  } catch (err) {
    if (err instanceof McpError && err.code === JsonRpcErrorCode.ConfigurationError) {
      return { optionalQuery: true, acceptBlankSort: true };
    }
    throw err;
  }
}

/**
 * Select the query requirement and sort enums together. Only the field schemas
 * convey both to tools/list, and tool() emits them as it defines the tool,
 * so even a lazy field resolves at import.
 */
const { optionalQuery, acceptBlankSort } = searchInputAtLoad();
const QuerySchema = optionalQuery ? OptionalQuerySchema : RequiredQuerySchema;
const blankSortChoice: readonly ''[] = acceptBlankSort ? [''] : [];
const DEFAULT_SORT_BY = 'relevance';
const DEFAULT_SORT_ORDER = 'descending';
const blankSortDefaulted = createCounter(
  'arxiv.search.blank_sort_defaulted',
  'Empty arxiv_search_papers sort fields read as their defaults',
  '{fields}',
);

/** The one-of-four rule's message, on `query` (#121). */
const NO_QUERY_OR_FILTER =
  'Provide query, or at least one of category, submitted_from, submitted_to.';

/**
 * Object-level check: with no query, a search runs on its filters, so at least
 * one of category, submitted_from, or submitted_to must be set; a blank one
 * counts as unset, as the handler reads it (#121). The issue sits on `query`,
 * so the framework rejects the call with -32602. With `ARXIV_OPTIONAL_QUERY`
 * off, a missing query already fails its own field, and Zod skips this check.
 */
function requireQueryOrFilter(
  input: {
    category?: string | undefined;
    query: string | undefined;
    submitted_from?: string | undefined;
    submitted_to?: string | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  if (input.query !== undefined || input.category?.trim()) return;
  if (input.submitted_from || input.submitted_to) return;
  ctx.addIssue({ code: 'custom', path: ['query'], message: NO_QUERY_OR_FILTER });
}

/**
 * The empty-result notice for a search with no query: it has no terms to
 * broaden, so the guidance names the filters it ran on (#121).
 */
function noMatchesWithoutQuery(filters: {
  category?: string;
  submittedFrom?: string;
  submittedTo?: string;
}): string {
  const steps = [
    ...(filters.submittedFrom || filters.submittedTo
      ? ['widen the submitted_from/submitted_to window']
      : []),
    ...(filters.category ? ['check the category code with arxiv_list_categories'] : []),
  ];
  return `No papers match these filters; ${steps.join(', or ')}.`;
}

/**
 * The empty-result notice for a search emptied by operands with no searchable
 * word: broader terms would not help, so it names them as the caller wrote them,
 * in code spans, since the notice is Markdown in `content[]` (#136).
 */
function noSearchableWord(operands: readonly string[]): string {
  const named = operands.map((operand) => markdown().inlineCode(operand).build()).join(', ');
  const [holds, it] = operands.length === 1 ? ['holds', 'it'] : ['hold', 'them'];
  const orOmit = optionalQuery
    ? ', or omit query to search by category or submitted date alone'
    : ' or use another word';
  return `No papers found. ${named} ${holds} no searchable word: arXiv's index leaves out punctuation and common words such as "of" and "the", so a search that needs ${it} matches next to nothing. Remove ${it}${orOmit}.`;
}

/** Calls served with no query, on their category and submitted-date filters alone (#121). */
const queryOmitted = createCounter(
  'arxiv.search.query_omitted',
  'arxiv_search_papers calls served with no query, on their filters alone',
  '{calls}',
);

export const arxivSearchPapers = tool('arxiv_search_papers', {
  description:
    'Search arXiv papers by query with category and sort filters. Returns paper metadata including title, authors, abstract, categories, and links.',
  annotations: { readOnlyHint: true },

  errors: [
    {
      reason: 'unknown_category',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Provided category code is not part of the arXiv taxonomy.',
      recovery: 'Call arxiv_list_categories to discover valid category codes and retry.',
      thrownBy: 'service',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'arXiv has throttled requests (HTTP 429 or "Rate exceeded." body).',
      retryable: true,
      recovery:
        'Wait error.data.cooldownAppliedMs milliseconds before retrying, and lower concurrent arXiv calls.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_request',
      code: JsonRpcErrorCode.InvalidRequest,
      when: 'A term in query starts with a * or ? wildcard, which arXiv cannot search, or arXiv rejected the request (HTTP 4xx other than 403 and 429), typically malformed query syntax.',
      recovery:
        'Check query syntax — use field prefixes ti:, au:, abs:, cat: and boolean operators AND, OR, ANDNOT, and put at least one letter or digit before a * or ? wildcard.',
      thrownBy: 'service',
    },
    {
      reason: 'access_denied',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: "arXiv refused this server's request (HTTP 403 Forbidden), whatever the query.",
      recovery:
        "arXiv is refusing this server's requests, so changing the query will not help; retry later.",
      thrownBy: 'service',
    },
    {
      reason: 'unsupported_query_syntax',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The mirror search engine rejected the FTS5 expression the query translated to. Every query the translator accepts is meant to parse, so this marks a translator defect.',
      recovery:
        'Rewrite the query with an explicit AND, OR, or ANDNOT between every pair of operands and groups, then retry.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_date_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'submitted_from, submitted_to, or a bound of a submittedDate: or lastUpdatedDate: range in query is not a real UTC date, or the window or range starts after it ends.',
      recovery:
        'Give real UTC dates, the earlier bound first: submitted_from and submitted_to as YYYY-MM-DD, a range in query as [YYYYMMDDHHMM TO YYYYMMDDHHMM] with hour 00-23 and minute 00-59.',
      thrownBy: 'service',
    },
    {
      reason: 'start_beyond_result_limit',
      code: JsonRpcErrorCode.ValidationError,
      when: `start is ${ARXIV_API_RESULT_LIMIT} or more on a search arXiv answers, past the first ${ARXIV_API_RESULT_LIMIT} results it serves for any query.`,
      recovery: `arXiv serves results 1-${ARXIV_API_RESULT_LIMIT} of a query, so use a start below ${ARXIV_API_RESULT_LIMIT}; to reach later matches, split the search into submitted_from/submitted_to date windows and page within each.`,
      thrownBy: 'service',
    },
  ],

  input: z
    .object({
      query: QuerySchema,
      // A getter, so the description reads the config tools/list sees, parsed by setup() (#118).
      category: z
        .string()
        .optional()
        .meta({
          get description() {
            return categoryDescription(getServerConfig().normalizeCategoryCase);
          },
        }),
      max_results: MaxResultsSchema,
      // lint:mcp reads .describe() on the preprocess; tools/list drops a .default() outside it.
      sort_by: z
        .preprocess(
          canonicalSortBy,
          z
            .enum(['relevance', 'submitted', 'updated', ...blankSortChoice])
            .default(DEFAULT_SORT_BY),
        )
        .describe(
          `Sort criterion. Use "submitted" for newest papers, "relevance" for best query matches.${acceptBlankSort ? ` An empty string selects "${DEFAULT_SORT_BY}".` : ''}`,
        ),
      sort_order: z
        .enum(['ascending', 'descending', ...blankSortChoice])
        .default(DEFAULT_SORT_ORDER)
        .describe(
          `Sort direction. "descending" returns newest/most relevant first.${acceptBlankSort ? ` An empty string selects "${DEFAULT_SORT_ORDER}".` : ''}`,
        ),
      start: z
        .number()
        .int()
        .min(0)
        .max(
          MAX_START,
          `Pagination offset too deep (max ${MAX_START}). arXiv returns 500s for very deep offsets.`,
        )
        .default(0)
        .describe(
          `Pagination offset (0-${MAX_START}). Use with max_results to page through results. E.g., start=10 with max_results=10 returns results 11-20. arXiv serves only the first ${ARXIV_API_RESULT_LIMIT} results of a query, so a page reaching past result ${ARXIV_API_RESULT_LIMIT} can come back cut short at it and a start of ${ARXIV_API_RESULT_LIMIT} can be refused. To reach later matches, carve the search into submitted_from/submitted_to windows and page within each.`,
        ),
      submitted_from: z
        .string()
        .regex(OPTIONAL_DATE, 'Use a UTC calendar date in YYYY-MM-DD form, e.g. "2024-01-01".')
        .optional()
        .describe(
          'Earliest submission date to include, inclusive, as a UTC YYYY-MM-DD date. Omit for no lower bound.',
        ),
      submitted_to: z
        .string()
        .regex(OPTIONAL_DATE, 'Use a UTC calendar date in YYYY-MM-DD form, e.g. "2024-01-31".')
        .optional()
        .describe(
          'Latest submission date to include, inclusive, as a UTC YYYY-MM-DD date. Omit for no upper bound. Both bounds are inclusive, so consecutive windows ("2024-01-01".."2024-01-15" then "2024-01-16".."2024-01-31") cover the matches with no gap; a paper submitted at exactly the midnight seam between two windows appears in both, so de-duplicate collected results by paper id. That is the way to reach matches past the start ceiling: split the date range, then page within each window.',
        ),
    })
    .superRefine(requireQueryOrFilter),

  output: z.object({
    papers: z.array(PaperMetadataSchema).describe('Matching papers with full metadata.'),
  }),

  // Result-set context the agent reasons with — the effective query, total match count,
  // pagination offset, and recovery guidance for empty or overshot pages. Populated via
  // ctx.enrich() so it reaches structuredContent and content[] alike; kept out of the
  // domain return.
  enrichment: {
    effectiveQuery: z
      .string()
      .describe(
        'The query as actually searched, carrying every filter applied — the category subtree and submitted-date window folded into arXiv syntax alongside the supplied terms. Replaying it as `query` with no other filters reproduces this exact result set.',
      ),
    totalFound: z
      .number()
      .describe(
        `Total matching papers before pagination. Exact, except for a search the local mirror answers with no free-text term that spans several category codes (a whole archive such as cat:cs, or two categories) or filters by submitted date alone: the mirror stops counting such a search at ${CAP_TEXT}, and a total of ${CAP_TEXT} there carries totalFoundIsLowerBound and means ${CAP_TEXT} or more.`,
      ),
    totalFoundIsLowerBound: z
      .literal(true)
      .optional()
      .describe(
        'Present when totalFound is a floor: at least that many papers match. Absent when totalFound is exact.',
      ),
    pageStart: z.number().describe('Pagination offset of this result page.'),
    metadataSource: MetadataSourceSchema.describe(
      "Where papers and totalFound came from: arxiv_api is arXiv's live API, mirror is this server's local copy of arXiv's metadata.",
    ),
    mirrorHarvestedAt: z
      .string()
      .optional()
      .describe(`${MIRROR_HARVEST_TIME} Present only when metadataSource is mirror.`),
    mirrorFallback: z
      .literal(true)
      .optional()
      .describe(
        'Present, true, when the mirror answered this newest-first search because the live arXiv request failed or had not answered in time, so the newest papers may be missing. Absent otherwise.',
      ),
    truncated: z
      .boolean()
      .optional()
      .describe(
        'True when more matching papers exist beyond this page (totalFound > start + shown).',
      ),
    shown: z.number().optional().describe('Papers returned on this page.'),
    cap: z
      .number()
      .optional()
      .describe(
        `The page size applied: max_results, capped at ${PAGE_CAP} — fewer when the page was cut short at result ${ARXIV_API_RESULT_LIMIT}, the last one arXiv serves.`,
      ),
    notice: z
      .string()
      .optional()
      .describe(
        'Recovery guidance when the page is empty or starts past the last match, or how to reach the rest when truncated is true. Absent otherwise.',
      ),
  },

  enrichmentTrailer: {
    effectiveQuery: { label: 'Query' },
    totalFound: { label: 'Total Found' },
    totalFoundIsLowerBound: { label: 'Total Found Is Lower Bound' },
    pageStart: { label: 'Page Start' },
    metadataSource: { label: 'Metadata Source' },
    mirrorHarvestedAt: { label: 'Mirror Harvested At' },
    mirrorFallback: { label: 'Mirror Fallback' },
  },

  async handler(input, ctx) {
    const service = getArxivService();
    const pageSize = Math.min(input.max_results, PAGE_CAP);
    if (input.max_results > PAGE_CAP) maxResultsClamped.add(1);
    // Empty strings arrive from form-based clients that submit the whole schema
    // shape; treat them as unset rather than as a window nobody asked for. A
    // blank category is unset too, as `requireQueryOrFilter` reads it.
    const filters = {
      ...(input.category?.trim() && { category: input.category }),
      ...(input.submitted_from && { submittedFrom: input.submitted_from }),
      ...(input.submitted_to && { submittedTo: input.submitted_to }),
    };
    if (input.query === undefined) {
      ctx.log.info('Search has no query; filtering by category and submitted date alone', filters);
      queryOmitted.add(1);
    }
    function defaultSort<T extends string>(field: 'sort_by' | 'sort_order', value: T): T {
      ctx.log.info('Empty sort field defaulted', { field, value });
      blankSortDefaulted.add(1, { field });
      return value;
    }
    const result = await service.search(
      input.query,
      {
        ...filters,
        maxResults: pageSize,
        sortBy: input.sort_by || defaultSort('sort_by', DEFAULT_SORT_BY),
        sortOrder: input.sort_order || defaultSort('sort_order', DEFAULT_SORT_ORDER),
        start: input.start,
      },
      ctx,
    );
    ctx.log.info('Search completed', {
      query: input.query,
      effectiveQuery: result.effective_query,
      total: result.total_results,
      returned: result.papers.length,
      maxResults: input.max_results,
      pageSize,
    });

    // The service builds the query that every filter dimension folds into, so
    // the echo is read back from the result rather than reconstructed here —
    // a handler-side reconstruction goes stale the moment a filter is added.
    ctx.enrich({
      effectiveQuery: result.effective_query,
      totalFound: result.total_results,
      ...(result.total_is_lower_bound && { totalFoundIsLowerBound: true }),
      pageStart: result.start,
      metadataSource: result.metadata_source,
      ...(result.metadata_source === 'mirror' && {
        mirrorHarvestedAt: result.mirror_harvested_at,
        ...(result.mirror_fallback && { mirrorFallback: true }),
      }),
    });
    // A floor reads as one in the guidance too. It is at least the mirror's
    // match cap, past the deepest start plus a page, so no page under it is
    // empty and the guidance below names date windows.
    const matches = `${result.total_results}${result.total_is_lower_bound ? ' or more' : ''} total matches`;

    // Disclose when this page was capped — more matches exist past start + shown.
    // Past the reachable bound "page further" stops being an executable
    // instruction, so the guidance names the date-window mechanism instead. On
    // the live path the bound is arXiv's result limit, where the service also
    // cut this page short; the mirror's bound is the deepest start plus a page.
    const limit = result.result_limit;
    if (result.papers.length > 0 && result.total_results > result.start + result.papers.length) {
      const nextStart = result.start + result.papers.length;
      const reachable = limit ?? MAX_START + pageSize;
      const unreachable =
        limit === undefined
          ? `only the first ${reachable} are reachable by paging (start caps at ${MAX_START})`
          : `arXiv serves only the first ${limit} results of a query`;
      ctx.enrich.truncated({
        shown: result.papers.length,
        cap: limit === undefined ? pageSize : Math.min(pageSize, limit - result.start),
        guidance:
          result.total_results > reachable
            ? `${matches}, but ${unreachable}. Split the search into submitted_from/submitted_to date windows and page within each — both bounds are inclusive, so consecutive windows cover every match with no gap; de-duplicate by paper id, since one submitted exactly at a window seam appears in both.`
            : `${matches}. Page further with start=${nextStart}, or refine the query.`,
      });
    }

    // Empty-result and pagination-overshoot notices surface as enrichment, not throws.
    if (result.papers.length === 0) {
      if (result.total_results > 0 && result.start >= result.total_results) {
        const lastValidStart = Math.max(0, result.total_results - 1);
        ctx.enrich.notice(
          `Offset ${result.start} exceeds total results (${result.total_results}). Last valid page starts at ${lastValidStart}.`,
        );
      } else if (input.query === undefined) {
        ctx.enrich.notice(noMatchesWithoutQuery(filters));
      } else {
        const wordless =
          result.total_results === 0 ? wordlessOperands(readUrlEncoding(input.query)) : [];
        ctx.enrich.notice(
          wordless.length > 0
            ? noSearchableWord(wordless)
            : 'No papers found. Try broader search terms, remove field prefixes (ti:, au:), or check category codes with arxiv_list_categories.',
        );
      }
    }

    return { papers: result.papers };
  },

  format: (result) => {
    if (result.papers.length === 0) {
      return [{ type: 'text' as const, text: '' }];
    }
    const papers = result.papers.map(formatPaper).join('\n\n---\n\n');
    return [{ type: 'text' as const, text: papers }];
  },
});
