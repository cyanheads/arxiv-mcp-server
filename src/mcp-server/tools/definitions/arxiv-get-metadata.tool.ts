/**
 * @fileoverview arxiv_get_metadata tool — get full metadata for one or more papers by arXiv ID.
 * @module mcp-server/tools/definitions/arxiv-get-metadata
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createCounter,
  escapeMarkdownInline,
  markdown,
  markdownLink,
  partialResult,
  partialResultSchema,
} from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import { getArxivService } from '@/services/arxiv/arxiv-service.js';
import {
  doiAndAr5ivClause,
  PAPER_SEARCH_HINT,
  paperIdForms,
  paperIdFromInput,
} from '@/services/arxiv/paper-id.js';
import {
  formatPaper,
  MIRROR_HARVEST_TIME,
  OpenAlexFailureReasonSchema,
  type PaperLookupMiss,
  PaperMetadataSchema,
  PaperNotFoundReasonSchema,
  type PublishedVersion,
  PublishedVersionSchema,
  VersionHistorySchema,
} from '@/services/arxiv/types.js';
import { stripVersion } from '@/services/arxiv/version-history.js';
import { withPublishedVersions } from '@/services/openalex/published-versions.js';

/**
 * Distinct well-formed IDs looked up per call, all in one `id_list` request (a
 * live 100-ID lookup answers in one request); the rest come back in
 * `remaining_ids`. See issues #51, #120, #137.
 */
const LOOKUP_CAP = 100;

/** Entries `paper_ids` takes while `ARXIV_CLAMP_LIMITS` is on (#137). */
const LIST_CAP = 1000;

/**
 * Most entries `paper_ids` takes: {@link LIST_CAP}, or {@link LOOKUP_CAP} with
 * `ARXIV_CLAMP_LIMITS` off, where a list longer than one call serves is
 * rejected rather than split.
 */
function maxPaperIds(): number {
  return getServerConfig().clampLimits ? LIST_CAP : LOOKUP_CAP;
}

/**
 * Distinct papers looked up per call with `include_versions`. Each history is
 * one request in the queue that spaces arXiv requests 3 s apart for every
 * caller, so five add at least 15 s to a call, whatever `ARXIV_CLAMP_LIMITS`
 * says (#139).
 */
const HISTORY_PAPER_CAP = 5;

/** What an `include_versions` call looks up, as the field descriptions word it. */
const VERSIONS_LOOKUP = `every requested version of the first ${HISTORY_PAPER_CAP} distinct papers`;

/**
 * The IDs naming one of the first {@link HISTORY_PAPER_CAP} distinct papers in
 * `ids`, so the versions of one paper go out together and share one history.
 */
function ofFirstPapers(ids: string[]): string[] {
  const papers = new Set([...new Set(ids.map(stripVersion))].slice(0, HISTORY_PAPER_CAP));
  return ids.filter((id) => papers.has(stripVersion(id)));
}

/** Calls that left well-formed IDs in `remaining_ids` (#137). */
const idsLeft = createCounter(
  'arxiv.get_metadata.ids_left',
  'arxiv_get_metadata calls that left well-formed IDs for the next call',
  '{calls}',
);

/** What `paper_ids` says about its limit, for the split (`ARXIV_CLAMP_LIMITS` on) or the strict limit. */
function limitDescription(clamp: boolean): string {
  return clamp
    ? `arXiv paper IDs, up to ${LIST_CAP}. A call looks up the first ${LOOKUP_CAP} distinct well-formed IDs in one request, or with include_versions ${VERSIONS_LOOKUP} (up to ${LOOKUP_CAP} IDs), and returns the rest in remaining_ids for the next call.`
    : `arXiv paper IDs, up to ${LOOKUP_CAP}. Every distinct well-formed ID is looked up in one request, unless include_versions is set: the call then looks up ${VERSIONS_LOOKUP} and returns the rest in remaining_ids for the next call.`;
}

/** What makes a lone string a possible joined list: a comma or any Unicode mandatory line break. */
const LIST_SEPARATOR = /[,\n\v\f\r\x85\p{Zl}\p{Zp}]/u;

/**
 * `paper_ids` preprocess: a lone string becomes the one ID of the list.
 *
 * The framework wraps a lone string for a plain array field but refuses one
 * holding a line break anywhere, which rejected an ID with a trailing newline;
 * and it never wraps at a field routed through `z.preprocess()`. So this does
 * the wrap itself: a string whose trimmed form carries no separator and is not
 * JSON becomes `[trimmed]` — a blank one included, so it fails as the empty ID
 * it is, with the message a blank array element gets. Every other string is
 * reported as the not-an-array it is, so the framework still decodes a
 * stringified array and refuses the rest with its send-an-array hint. The
 * advertised schema is the inner array's.
 */
function wrapLonePaperId(value: unknown, ctx: z.core.$RefinementCtx): unknown {
  if (typeof value !== 'string') return value;
  const id = value.trim();
  if (!LIST_SEPARATOR.test(id) && !id.startsWith('[') && !id.startsWith('{')) {
    return [id];
  }
  ctx.addIssue({ code: 'invalid_type', expected: 'array', input: value });
  return value;
}

const OutputSchema = partialResultSchema({
  succeededKey: 'papers',
  succeededSchema: PaperMetadataSchema,
  succeededDescription:
    'Papers found, in request order, one per distinct ID. Fewer than requested when an ID repeats an earlier one, is malformed, absent from arXiv, absent from the local mirror while live lookup is turned off, a version arXiv will not serve, one whose live lookup failed behind the local mirror, or left in remaining_ids.',
  failedKey: 'not_found',
  idKey: 'id',
  idDescription:
    'Requested ID that returned no data — in canonical form when it was looked up, as sent when it is not an arXiv ID.',
  reason: PaperNotFoundReasonSchema,
  failureDescription: 'A requested ID that could not be returned, with the reason it was missed.',
}).extend({
  remaining_ids: z
    .array(z.string())
    .optional()
    .describe(
      `Distinct well-formed IDs this call did not look up, in canonical form and request order; pass them as paper_ids in the next call. A call looks up the first ${LOOKUP_CAP} distinct well-formed IDs, or with include_versions ${VERSIONS_LOOKUP} (up to ${LOOKUP_CAP} IDs). Absent when none are left.`,
    ),
  version_history: z
    .array(VersionHistorySchema)
    .optional()
    .describe(
      'Dated versions of each distinct paper looked up, in request order, with withdrawn marked on versions arXiv has withdrawn or removed, plus license and report_no when arXiv lists them. Set only with include_versions. A paper whose requested version is in not_found is listed too when arXiv has a record of it; a paper arXiv does not have gets no entry.',
    ),
  published_versions: z
    .array(PublishedVersionSchema)
    .optional()
    .describe(
      "Journal or conference version of each distinct paper looked up, from OpenAlex (openalex.org), in request order. Set only with include_published_version. no_published_version means OpenAlex knows of none, not that the paper is unpublished. arXiv's own doi and journal_ref stay in papers, and can name a different version. A paper arXiv does not have gets no entry. A paper in not_found gets one when OpenAlex has a record of it, or when arXiv is known to have it: its reason is version_not_served or version_not_in_mirror, or version_history lists its versions. Absent when OpenAlex could not answer (see published_versions_failed) or no paper has an entry.",
    ),
  published_versions_failed: z
    .object({
      reason: OpenAlexFailureReasonSchema,
      detail: z
        .string()
        .describe(
          'What went wrong, and when OpenAlex can answer again if it said so. The same call made then may return published_versions.',
        ),
    })
    .optional()
    .describe(
      'Why published_versions is absent: OpenAlex could not answer. It says nothing about whether the papers were published, and papers, not_found, and version_history are as complete as without it. Set only with include_published_version.',
    ),
  mirror_ids: z
    .array(z.string())
    .optional()
    .describe(
      "The id of each entry in papers that came from this server's local copy of arXiv's metadata (the mirror), listed once. Every other paper came from arXiv, and version_history always does. Absent when the mirror served no paper.",
    ),
  mirror_harvested_at: z
    .string()
    .optional()
    .describe(`${MIRROR_HARVEST_TIME} Applies to the papers in mirror_ids; absent without them.`),
});

/** One `published_versions` entry as list lines. Titles and venues are upstream text, in code spans as paper titles are. */
function formatPublishedVersion(entry: PublishedVersion): string[] {
  const id = `- ${escapeMarkdownInline(entry.id)}`;
  if ('reason' in entry) return [`${id} (${entry.reason})`];
  const { doi, retracted, shared_with, title, url, venue, year } = entry;
  return [
    id,
    ...(title ? [`  - Title: ${markdown().inlineCode(title).build()}`] : []),
    ...(venue ? [`  - Venue: ${markdown().inlineCode(venue).build()}`] : []),
    ...(year === undefined ? [] : [`  - Year: ${year}`]),
    ...(doi ? [`  - DOI: ${escapeMarkdownInline(doi)}`] : []),
    ...(url ? [`  - Link: ${markdownLink(url, url)}`] : []),
    ...(retracted ? ['  - Retracted, according to OpenAlex'] : []),
    ...(shared_with
      ? [`  - Same OpenAlex record as: ${escapeMarkdownInline(shared_with.join(', '))}`]
      : []),
  ];
}

export const arxivGetMetadata = tool('arxiv_get_metadata', {
  description:
    'Get full metadata for one or more arXiv papers by ID. Use when you have known IDs from citations, prior search results, or memory. Set include_versions to date every version of a paper and read its license and report number, and include_published_version to find the journal or conference version of a preprint.',
  annotations: { readOnlyHint: true },

  errors: [
    {
      reason: 'invalid_id',
      code: JsonRpcErrorCode.ValidationError,
      when: 'None of the requested IDs is an arXiv identifier in an accepted form.',
      recovery: `Send IDs like "2401.12345", "2401.12345v2" (versions count from v1), or "hep-th/9901001" (a pre-2007 archive spelled as arXiv issued it); a citation like "arXiv:2401.12345v2 [cs.CL] 1 Jan 2024" or an arxiv.org abs, pdf, or html URL also works. ${PAPER_SEARCH_HINT}`,
    },
    {
      reason: 'no_match',
      code: JsonRpcErrorCode.NotFound,
      when: 'None of the requested IDs returned data from arXiv.',
      recovery:
        'Find the paper with arxiv_search_papers, or recheck the ID against its source; if the ID pins a version, retry without the suffix.',
      severity: 'notice',
    },
    {
      reason: 'version_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Every requested ID pinned a version the local mirror does not hold, and live arXiv fallback is disabled.',
      recovery:
        'Request the version named in the error detail, or drop the version suffix to get the latest.',
    },
    {
      reason: 'not_in_mirror',
      code: JsonRpcErrorCode.NotFound,
      when: 'The local mirror could serve none of the requested IDs, at least one because it does not hold the paper, and live arXiv lookup is turned off. arXiv may still have the paper.',
      recovery: 'Read the paper with arxiv_read_paper, which looks it up on arXiv.',
      severity: 'notice',
    },
    {
      reason: 'version_not_served',
      code: JsonRpcErrorCode.NotFound,
      when: "Every requested ID pinned a superseded version of a pre-2007 paper that arXiv's API answers HTTP 500 for. The version exists, but its metadata cannot be returned.",
      recovery:
        'Request the latest version each not_found detail names, or drop the version suffix; a version whose detail says to request it alone may be served that way. For the date each version was submitted, call with include_versions: true.',
      severity: 'notice',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'arXiv has throttled requests (HTTP 429 or "Rate exceeded." body).',
      retryable: true,
      recovery:
        'Wait error.data.retryAfter seconds before retrying, and lower concurrent arXiv calls.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_request',
      code: JsonRpcErrorCode.InvalidRequest,
      when: 'arXiv rejected the request (HTTP 4xx other than 403 and 429).',
      recovery: 'Verify the ID format (e.g., "2401.12345" or "2401.12345v2") and retry.',
      thrownBy: 'service',
    },
    {
      reason: 'access_denied',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: "arXiv refused this server's lookup (HTTP 403 Forbidden), whatever the IDs.",
      recovery:
        "arXiv is refusing this server's requests, so changing the IDs will not help; retry later.",
      thrownBy: 'service',
    },
  ],

  input: z.object({
    paper_ids: z
      .preprocess(
        wrapLonePaperId,
        z
          .array(
            z
              .string()
              .trim()
              .min(1, 'Paper ID cannot be empty. Provide an arXiv ID (e.g., "2401.12345").'),
          )
          .min(1)
          .check((payload) => {
            const maximum = maxPaperIds();
            if (payload.value.length <= maximum) return;
            payload.issues.push({
              code: 'too_big',
              origin: 'array',
              maximum,
              inclusive: true,
              input: payload.value,
            });
          })
          // A getter, read each time tools/list is emitted, by which time setup() has parsed the config.
          .meta({
            get maxItems() {
              return maxPaperIds();
            },
          }),
      )
      // A getter, so the DOI and ar5iv forms are advertised only while accepted (#122).
      .meta({
        get description() {
          return `${limitDescription(getServerConfig().clampLimits)} An ID repeated in any accepted spelling is looked up once, while different versions of one paper stay separate lookups. Accepted forms: "2401.12345", "2401.12345v2" (a pinned version; versions count from v1), or a pre-2007 ID like "hep-th/9901001" (archive spelled as arXiv issued it), bare or as arXiv cites it ("arXiv:2401.12345v2 [cs.CL] 1 Jan 2024", class and date optional), or an arxiv.org abs, pdf, or html URL, with or without https:// or a ?query or #fragment${doiAndAr5ivClause()}. An ID in any other form is reported in not_found with reason invalid_id and is not looked up.`;
        },
      }),
    include_versions: z
      .boolean()
      .default(false)
      .describe(
        `Also return version_history: every version arXiv lists for each paper (with the date and time submitted and whether it was withdrawn), plus the paper's license URI and institutional report number (report_no) when arXiv lists them. Use it to find the latest version submitted by a date, check whether a version was withdrawn, read a paper's license or report number, or date a version whose metadata arXiv will not serve. Each paper costs one more arXiv request, and arXiv allows one every 3 seconds, so a call covers at most ${HISTORY_PAPER_CAP} distinct papers, can take most of a minute when other calls are waiting, and returns the remaining IDs in remaining_ids. A history it could not read is marked history_unavailable.`,
      ),
    include_published_version: z
      .boolean()
      .default(false)
      .describe(
        'Also return published_versions: the journal, conference, or book version of each paper that OpenAlex (openalex.org) links to it, with its title, venue, year, DOI, link, and whether it was retracted. arXiv lists a DOI or journal reference only when an author adds one, so use this to cite a preprint or to check whether it was published. OpenAlex misses some links: no_published_version means it knows of no published version, not that the paper is unpublished. It costs one OpenAlex request for the whole call. When OpenAlex cannot answer, the papers come back without it and published_versions_failed says why.',
      ),
  }),

  // Each key can only name the IDs; paper_id is arxiv_read_paper's spelling.
  inputAliases: { paper_id: 'paper_ids', arxiv_id: 'paper_ids', id: 'paper_ids', ids: 'paper_ids' },

  output: OutputSchema,

  async handler(input, ctx) {
    const service = getArxivService();
    const requested = input.paper_ids.map((raw) => ({ raw, id: paperIdFromInput(raw, ctx) }));
    // One lookup per canonical ID, version suffix included, at its first
    // occurrence: a repeat spends no slot of the cap (#92).
    const wellFormed = [...new Set(requested.flatMap((entry) => (entry.id ? [entry.id] : [])))];
    if (wellFormed.length === 0) {
      throw ctx.fail(
        'invalid_id',
        `None of the requested IDs is an arXiv ID: ${input.paper_ids.map((id) => `'${id}'`).join(', ')}. Use ${paperIdForms()}.`,
        { ids: input.paper_ids },
      );
    }

    const { include_published_version, include_versions } = input;
    const lookup = (include_versions ? ofFirstPapers(wellFormed) : wellFormed).slice(0, LOOKUP_CAP);
    const lookedUp = new Set(lookup);
    const remaining = wellFormed.filter((id) => !lookedUp.has(id));
    if (remaining.length > 0) {
      ctx.log.info('Well-formed IDs left for the next call', {
        lookedUp: lookup.length,
        remaining: remaining.length,
        include_versions,
      });
      idsLeft.add(1, { include_versions });
    }
    const lookUp = () =>
      include_versions
        ? service.getPapersWithVersions(lookup, ctx)
        : service.getPapers(lookup, ctx);
    const { result, published } = include_published_version
      ? await withPublishedVersions(lookup, include_versions, lookUp, ctx)
      : { result: await lookUp(), published: undefined };
    const lookupMisses = result.not_found ?? [];
    const histories = result.version_history ?? [];

    // Report not_found in request order: a malformed ID at every place it sat,
    // each lookup miss once, at its ID's first occurrence.
    const pending = new Map(lookupMisses.map((miss) => [miss.id, miss]));
    // The accepted forms are spelled out once: repeated on every entry they
    // would run a list of 1,000 malformed IDs past half a megabyte.
    const firstMalformed = requested.find((entry) => !entry.id);
    const notFound = requested.flatMap<PaperLookupMiss>((entry) => {
      if (!entry.id) {
        const detail =
          entry === firstMalformed
            ? `Not an arXiv ID. Use ${paperIdForms()}. ${PAPER_SEARCH_HINT}`
            : 'Not an arXiv ID. The first invalid_id entry lists the accepted forms.';
        return [{ id: entry.raw, reason: 'invalid_id', detail }];
      }
      const miss = pending.get(entry.id);
      if (!miss) return [];
      pending.delete(entry.id);
      return [miss];
    });

    // With IDs still to look up, an all-miss page is a result that names them,
    // not a failure that would drop them. So is one whose papers' versions were
    // dated: for a version arXiv will not serve, those dates are the answer. A
    // published version found for such a paper is one too.
    const dated = histories.some((history) => 'versions' in history);
    const foundPublished = published?.published_versions?.some((entry) => !('reason' in entry));
    if (result.papers.length === 0 && remaining.length === 0 && !dated && !foundPublished) {
      // A version the mirror lacks (#35) or one arXiv will not serve (#53) is a
      // real version, and a paper the mirror lacks may be a real paper (#143), so
      // `no_match` would tell the caller to doubt an ID that can be valid. Fail
      // with the reason that names the real constraint.
      const everyMiss = (...reasons: PaperLookupMiss['reason'][]) =>
        lookupMisses.length > 0 && lookupMisses.every((m) => reasons.includes(m.reason));
      const versionReason = everyMiss('version_not_in_mirror')
        ? 'version_unavailable'
        : everyMiss('version_not_served')
          ? 'version_not_served'
          : undefined;
      const absentReason = everyMiss('version_not_in_mirror', 'not_in_mirror')
        ? 'not_in_mirror'
        : 'no_match';
      // Every path's message carries each miss's detail and the malformed
      // inputs, so a caller reading only the text still learns which version
      // can be served — a `no_match` included, where such a miss sits beside
      // IDs absent from arXiv. IDs missed for one cause share its detail.
      const missesByDetail = Map.groupBy(lookupMisses, (miss) => miss.detail);
      const malformed = requested.filter((entry) => !entry.id).map((entry) => `'${entry.raw}'`);
      const message = [
        !versionReason && 'No papers found for the given IDs.',
        ...[...missesByDetail].map(
          ([detail, misses]) =>
            detail &&
            `${misses.map((miss) => `'${miss.id}'`).join(', ')} could not be served. ${detail}`,
        ),
        malformed.length > 0 && `Not arXiv IDs, so never looked up: ${malformed.join(', ')}.`,
        histories.length > 0 &&
          `No version history could be read for ${histories.map((history) => `'${history.id}'`).join(', ')}; the same call made again may read it.`,
      ]
        .filter(Boolean)
        .join(' ');
      throw ctx.fail(versionReason ?? absentReason, message, {
        ids: lookup,
        not_found: notFound,
        ...(histories.length > 0 && { version_history: histories }),
      });
    }

    ctx.log.info('Metadata lookup completed', {
      requested: input.paper_ids.length,
      lookedUp: lookup.length,
      found: result.papers.length,
      remaining: remaining.length,
    });

    return {
      ...partialResult({
        succeededKey: 'papers' as const,
        succeeded: result.papers,
        failedKey: 'not_found' as const,
        failed: notFound,
      }),
      ...(remaining.length > 0 ? { remaining_ids: remaining } : {}),
      ...(histories.length > 0 ? { version_history: histories } : {}),
      ...published,
      ...(result.from_mirror && {
        mirror_ids: result.from_mirror.ids,
        mirror_harvested_at: result.from_mirror.harvested_at,
      }),
    };
  },

  format: (result) => {
    const remaining = result.remaining_ids?.length ?? 0;
    // Every ID looked up came back as one paper or one miss; a malformed one never was.
    const lookedUp =
      result.totalSucceeded +
      (result.not_found ?? []).filter((miss) => miss.reason !== 'invalid_id').length;
    const parts: string[] = [
      [
        `Found ${result.totalSucceeded} of ${result.totalSucceeded + (result.not_found?.length ?? 0)} papers.`,
        remaining > 0 &&
          `Looked up ${lookedUp} distinct well-formed ${lookedUp === 1 ? 'ID' : 'IDs'}; ${remaining} more ${remaining === 1 ? 'ID is' : 'IDs are'} listed under Remaining IDs below.`,
      ]
        .filter(Boolean)
        .join(' '),
    ];
    if (result.mirror_ids && result.mirror_harvested_at) {
      parts.push(
        `From the local mirror, whose last harvest completed ${escapeMarkdownInline(result.mirror_harvested_at)}: ${escapeMarkdownInline(result.mirror_ids.join(', '))}. Any other paper came from arXiv.`,
      );
    }
    if (result.papers.length > 0) {
      parts.push(result.papers.map(formatPaper).join('\n\n---\n\n'));
    }
    if (result.not_found && result.not_found.length > 0) {
      // An invalid_id entry carries the caller's string as sent, and a detail can
      // carry upstream text: both are escaped to read back as written (#87).
      const lines = result.not_found.map((entry) =>
        entry.detail
          ? `- ${escapeMarkdownInline(entry.id)} (${entry.reason}): ${escapeMarkdownInline(entry.detail)}`
          : `- ${escapeMarkdownInline(entry.id)} (${entry.reason})`,
      );
      // An extra blank line sets the list off from the paper blocks above it.
      parts.push(`${result.papers.length > 0 ? '\n' : ''}Not found:\n${lines.join('\n')}`);
    }
    if (result.version_history) {
      const lines = result.version_history.flatMap((history) =>
        'versions' in history
          ? [
              `- ${escapeMarkdownInline(history.id)}`,
              ...(history.license
                ? [`  - License: ${markdownLink(history.license, history.license)}`]
                : []),
              ...(history.report_no
                ? [`  - Report number: ${escapeMarkdownInline(history.report_no)}`]
                : []),
              ...history.versions.map(
                (version) =>
                  `  - ${escapeMarkdownInline(version.id)}: ${escapeMarkdownInline(version.submitted)}${version.withdrawn ? ' (withdrawn)' : ''}`,
              ),
            ]
          : [`- ${escapeMarkdownInline(history.id)} (${history.reason})`],
      );
      parts.push(`Version history (when each version was submitted):\n${lines.join('\n')}`);
    }
    if (result.published_versions) {
      parts.push(
        `Published versions (from OpenAlex):\n${result.published_versions.flatMap(formatPublishedVersion).join('\n')}`,
      );
    }
    if (result.published_versions_failed) {
      const { reason, detail } = result.published_versions_failed;
      parts.push(`Published versions not available (${reason}): ${escapeMarkdownInline(detail)}`);
    }
    if (result.remaining_ids && result.remaining_ids.length > 0) {
      parts.push(
        `Remaining IDs (not looked up; pass as paper_ids in the next call): ${JSON.stringify(result.remaining_ids)}`,
      );
    }
    return [{ type: 'text' as const, text: parts.join('\n\n') }];
  },
});
