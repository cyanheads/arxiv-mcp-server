/**
 * @fileoverview A paper's dated versions, license URI, and report number, read
 * from the `arXivRaw` record arXiv publishes over OAI-PMH. The search API dates
 * a paper's first version and the one asked for, omits license and report
 * numbers, and answers HTTP 500 for some superseded versions, while this record
 * lists every version with its submission date, withdrawal status, license, and
 * report number. `ArxivService` sends the requests; this module says which
 * papers get one and reads the answers. See issues #139, #148, #158.
 * @module services/arxiv/version-history
 */

import { McpError } from '@cyanheads/mcp-ts-core/errors';
import { apiInstant } from './date-window.js';
import { parseRecordHistory } from './mirror/harvester.js';
import type { PaperLookupResult, VersionHistory } from './types.js';

/** The ID of the paper a canonical ID names, its version dropped: `hep-th/9711200v2` → `hep-th/9711200`. */
export function stripVersion(id: string): string {
  return id.replace(/v\d+$/, '');
}

/** A paper whose versions a lookup asks for. */
export interface HistoryTarget {
  /** The paper's ID, without a version. */
  id: string;
  /** Whether the lookup established that arXiv has the paper. */
  known: boolean;
}

/**
 * The papers a lookup of `ids` reads a history for, one per distinct paper in
 * request order. Every paper the lookup did not rule out is one: a pinned
 * version that missed still names a paper that may exist, and its dated
 * versions are what a caller asking for it needs. Only an unversioned ID arXiv
 * returned nothing for rules its paper out; one the mirror lacks does not.
 */
export function historyTargets(
  ids: readonly string[],
  { not_found }: PaperLookupResult,
): HistoryTarget[] {
  const missed = new Map(not_found?.map((miss) => [miss.id, miss.reason] as const));
  const known = new Set<string>();
  const ruledOut = new Set<string>();
  for (const id of ids) {
    const reason = missed.get(id);
    const paper = stripVersion(id);
    if (
      reason === undefined ||
      reason === 'version_not_served' ||
      reason === 'version_not_in_mirror'
    ) {
      known.add(paper);
    } else if (reason === 'not_in_arxiv' && paper === id) {
      ruledOut.add(paper);
    }
  }
  return [...new Set(ids.map(stripVersion))]
    .filter((paper) => known.has(paper) || !ruledOut.has(paper))
    .map((paper) => ({ id: paper, known: known.has(paper) }));
}

/** The OAI-PMH request for one paper's `arXivRaw` record. */
export function versionRecordUrl(oaiBaseUrl: string, paperId: string): string {
  const query = new URLSearchParams({
    verb: 'GetRecord',
    identifier: `oai:arXiv.org:${paperId}`,
    metadataPrefix: 'arXivRaw',
  });
  return `${oaiBaseUrl}?${query}`;
}

/**
 * A paper's versions, license URI, and report number as its `arXivRaw` record
 * lists them. A record that lists no versions is an unavailable history: every
 * paper has a version, so an empty list would state something arXiv did not.
 */
export function readVersionRecord(paperId: string, xml: string): VersionHistory {
  const { versions: rawVersions, license, report_no } = parseRecordHistory(xml, paperId);
  const versions = rawVersions.map(({ version, submittedAt, withdrawn }) => ({
    id: `${paperId}${version}`,
    submitted: apiInstant(new Date(submittedAt).toISOString()),
    ...(withdrawn && { withdrawn }),
  }));
  if (versions.length === 0) return historyUnavailable(paperId);
  return {
    id: paperId,
    ...(license && { license }),
    ...(report_no && { report_no }),
    versions,
  };
}

/** The entry of a paper whose versions were not read. */
export function historyUnavailable(paperId: string): VersionHistory {
  return { id: paperId, reason: 'history_unavailable' };
}

/** Whether `err` is arXiv answering that it has no record under the requested ID. */
export function isNoSuchRecord(err: unknown): boolean {
  return err instanceof McpError && err.data?.code === 'idDoesNotExist';
}
