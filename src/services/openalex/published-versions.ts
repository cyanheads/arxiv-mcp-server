/**
 * @fileoverview The journal or conference versions of arXiv papers, from
 * OpenAlex: one request beside an arXiv lookup, which can neither fail that
 * lookup nor hold its answer back for long. See issue #165.
 * @module services/openalex/published-versions
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { ALL_ENTITIES, EntityDecoder } from '@nodable/entities';
import { getServerConfig } from '@/config/server-config.js';
import { type CallDeadline, startDeadline } from '@/services/arxiv/call-deadline.js';
import {
  type OpenAlexFailureReason,
  OpenAlexFailureReasonSchema,
  type PaperLookupResult,
  type PublishedVersion,
} from '@/services/arxiv/types.js';
import { historyTargets, stripVersion } from '@/services/arxiv/version-history.js';
import {
  arxivIdsOf,
  fetchWorks,
  linkedPaperId,
  type OpenAlexLocation,
  type OpenAlexWork,
  oneLine,
} from './openalex-client.js';

/**
 * Longest a finished arXiv answer waits for OpenAlex, and longest OpenAlex may
 * make its own retry wait. A 100-paper request answers in 0.5 to 0.7 s and the
 * slowest list request measured took 2.5 s, so this covers one, its retry, and
 * the second between them, while a caller whose papers are ready gets them well
 * before a hung request's own timeout.
 */
const MAX_WAIT_MS = 5000;

/** The published versions of a lookup's papers, neither key set when none has an entry, or why OpenAlex could not give them. */
export type PublishedVersions =
  | { published_versions?: PublishedVersion[]; published_versions_failed?: never }
  | {
      published_versions?: never;
      published_versions_failed: { detail: string; reason: OpenAlexFailureReason };
    };

/**
 * Run `lookUp`, the arXiv lookup of `ids`, with one OpenAlex request for the
 * published versions of the same papers beside it. Its answer comes back as it
 * is, at most {@link MAX_WAIT_MS} later and never past the call's
 * `ARXIV_READ_TIMEOUT_MS`. When it fails, the call fails with its error and the
 * OpenAlex request is cancelled.
 *
 * @param withHistories Whether `lookUp` reads version histories, which settle
 *   whether arXiv has a paper whose requested version it did not return.
 */
export async function withPublishedVersions(
  ids: string[],
  withHistories: boolean,
  lookUp: () => Promise<PaperLookupResult>,
  ctx: Context,
): Promise<{ published: PublishedVersions; result: PaperLookupResult }> {
  const call = startDeadline('Looking up published versions', {}, getServerConfig().readTimeoutMs);
  const stop = new AbortController();
  // Settled into a value: an arXiv failure must not leave a rejection behind it.
  const openAlex = fetchWorksOf([...new Set(ids.map(stripVersion))], ctx, {
    signal: AbortSignal.any([call.signal, stop.signal]),
    remainingMs: () => Math.min(MAX_WAIT_MS, call.remainingMs()),
    exceeded: () =>
      serviceUnavailable('OpenAlex had not answered when everything else in this call was done', {
        reason: 'openalex_unavailable' satisfies OpenAlexFailureReason,
      }),
  }).then(
    (works) => ({ works }),
    (error: unknown) => ({ error }),
  );

  let result: PaperLookupResult;
  try {
    result = await lookUp();
  } catch (err) {
    stop.abort();
    throw err;
  }
  const cap = setTimeout(() => stop.abort(), MAX_WAIT_MS);
  const answer = await openAlex;
  clearTimeout(cap);
  if ('error' in answer) {
    return { result, published: { published_versions_failed: describeFailure(answer.error, ctx) } };
  }
  const entries = publishedVersionsOf(ids, withHistories, result, answer.works);
  return { result, published: entries.length > 0 ? { published_versions: entries } : {} };
}

/**
 * The works OpenAlex holds under the arXiv DOIs of `papers`, at most one per
 * paper. The `arxiv:` filter can return a second one, at times another paper's.
 */
async function fetchWorksOf(
  papers: readonly string[],
  ctx: Context,
  deadline: CallDeadline,
): Promise<OpenAlexWork[]> {
  const { results } = await fetchWorks(
    {
      filter: `doi:${papers.map((id) => `10.48550/arxiv.${id}`).join('|')}`,
      select: 'title,ids,publication_year,is_retracted,primary_location,locations',
      per_page: 100,
    },
    ctx,
    deadline,
  );
  return results;
}

/**
 * Why OpenAlex gave no works. An error under none of its reasons is the caller's
 * cancellation or a defect here, and fails the call.
 */
function describeFailure(
  error: unknown,
  ctx: Context,
): { detail: string; reason: OpenAlexFailureReason } {
  if (!(error instanceof McpError)) throw error;
  const { data: reason } = OpenAlexFailureReasonSchema.safeParse(error.data?.reason);
  if (!reason) throw error;
  ctx.log.warning('Published versions unavailable', { reason, error: error.message });
  return { reason, detail: error.message };
}

/**
 * One entry per distinct paper of a lookup of `ids`, in request order, for the
 * papers {@link historyTargets} names. A paper arXiv has no record of gets none.
 * One the lookup could not settle, such as an ID whose live lookup failed, gets
 * one only when OpenAlex has the paper: its absence there says nothing about a
 * paper that may not exist.
 */
export function publishedVersionsOf(
  ids: readonly string[],
  withHistories: boolean,
  result: PaperLookupResult,
  works: readonly OpenAlexWork[],
): PublishedVersion[] {
  const histories = new Map(result.version_history?.map((history) => [history.id, history]));
  const workOf = pairWorks(works);
  // Every work answers for a requested paper, so one that names none of them
  // leaves open which paper it is, and none can be called absent.
  const paired = new Set(ids.map((id) => workOf.get(stripVersion(id))));
  const isAbsenceSettled = works.every((work) => paired.has(work));
  return historyTargets(ids, result).flatMap<PublishedVersion>(({ id, known }) => {
    const history = histories.get(id);
    // A lookup that reads histories leaves out only the papers arXiv has no record of.
    if (withHistories && !history) return [];
    const work = workOf.get(id);
    if (work) return [describeWork(id, work)];
    if (!known && !(history && 'versions' in history)) return [];
    return [{ id, reason: isAbsenceSettled ? 'not_in_openalex' : 'record_unreadable' }];
  });
}

/**
 * The work of each paper `works` name: the one that holds its arXiv DOI, else one
 * that links to it on arXiv in another way, since OpenAlex sends only the first
 * 100 locations of a work.
 */
function pairWorks(works: readonly OpenAlexWork[]): Map<string, OpenAlexWork> {
  const workOf = new Map<string, OpenAlexWork>();
  const claim = (papers: string[], work: OpenAlexWork) => {
    for (const paper of papers) if (!workOf.has(paper)) workOf.set(paper, work);
  };
  for (const work of works) {
    claim(
      (work.locations ?? []).flatMap(({ doi }) => linkedPaperId(doi) ?? []),
      work,
    );
  }
  for (const work of works) claim(arxivIdsOf(work), work);
  return workOf;
}

/** The types of source that publish what a DOI at them names. */
const PUBLISHING_SOURCES: ReadonlySet<string> = new Set(['journal', 'conference', 'book series']);

/**
 * Whether a work was published at a location. A copy in a repository is no
 * publication, even one OpenAlex marks published. Elsewhere the mark describes
 * the copy OpenAlex knows, not the work: it is off for a journal article known by
 * its accepted manuscript and for nearly every LIPIcs paper, so a DOI at a
 * journal, conference, or book series counts without it.
 */
function isPublication({ doi, is_published, source }: OpenAlexLocation): boolean {
  if (source === undefined || source?.type === 'repository') return false;
  return is_published === true || (Boolean(doi) && PUBLISHING_SOURCES.has(source?.type ?? ''));
}

/**
 * Where a work was published: OpenAlex's own pick when that is marked published,
 * else the first other place, one with a DOI ahead of one without.
 */
function publicationOf(work: OpenAlexWork): OpenAlexLocation | undefined {
  const { locations, primary_location: primary } = work;
  if (primary?.is_published && isPublication(primary)) return primary;
  const publications = locations?.filter(isPublication) ?? [];
  return publications.find(({ doi }) => doi) ?? publications[0];
}

/** The entry of `paper`, whose record in OpenAlex is `work`. */
function describeWork(paper: string, work: OpenAlexWork): PublishedVersion {
  const at = publicationOf(work);
  if (!at) {
    // `undefined` is a value that could not be read, `null` one OpenAlex says it lacks.
    const isRead =
      work.primary_location !== undefined &&
      work.locations?.every(
        ({ is_published, source }) => is_published !== undefined && source !== undefined,
      );
    return { id: paper, reason: isRead ? 'no_published_version' : 'record_unreadable' };
  }
  const title = oneLine(work.title);
  const venue =
    oneLine(at.raw_source_name && venueDecoder.decode(at.raw_source_name)) ??
    oneLine(at.source?.display_name);
  const doi = at.doi?.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '');
  const url = at.doi || at.landing_page_url;
  const sharedWith = arxivIdsOf(work).filter((id) => id !== paper);
  return {
    id: paper,
    ...(title && { title }),
    ...(venue && { venue }),
    // Without the mark, the work's year is often the preprint's: 41 of 88 LIPIcs papers.
    ...(at.is_published &&
      typeof work.publication_year === 'number' && { year: work.publication_year }),
    ...(doi && { doi }),
    ...(url && { url }),
    ...(work.is_retracted && { retracted: true as const }),
    ...(sharedWith.length > 0 && { shared_with: sharedWith }),
  };
}

/** Venue names reach OpenAlex as HTML text (`Astronomy &amp; Astrophysics`). */
const venueDecoder = new EntityDecoder({ namedEntities: ALL_ENTITIES, numericAllowed: true });
