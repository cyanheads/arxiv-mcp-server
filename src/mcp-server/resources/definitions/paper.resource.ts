/**
 * @fileoverview arxiv://paper/{paperId} resource — paper metadata by arXiv ID.
 * @module mcp-server/resources/definitions/paper
 */

import { resource, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { getArxivService } from '@/services/arxiv/arxiv-service.js';
import {
  noSuchPaperMessage,
  PAPER_SEARCH_HINT,
  paperIdForms,
  paperIdFromInput,
} from '@/services/arxiv/paper-id.js';
import type { MetadataProvenance } from '@/services/arxiv/types.js';

/**
 * Percent-decode a URI-template variable. Template matching yields the raw text
 * of the URI segment, so a client that encodes the ID — mandatory for legacy IDs
 * such as `hep-th/9901001`, whose slash cannot appear literally inside a single
 * `{paperId}` segment — would otherwise have its ID rejected for the escapes in it.
 * A malformed escape sequence is left untouched so it fails the empty-ID or
 * ID-format check rather than throwing an unclassified `URIError`.
 */
function decodeUriSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export const paperResource = resource('arxiv://paper/{paperId}', {
  name: 'arXiv Paper Metadata',
  description:
    "Paper metadata by arXiv ID, as JSON: the fields arxiv_get_metadata returns for a paper, plus metadata_source, which is arxiv_api (arXiv's live API) or mirror (this server's local copy of arXiv's metadata). With mirror, mirror_harvested_at says when that copy last finished harvesting arXiv; a paper changed on arXiv since then, or while that harvest ran, may be older here.",
  mimeType: 'application/json',
  params: z.object({
    paperId: z
      .string()
      .trim()
      .min(1, 'Paper ID cannot be empty. Provide an arXiv ID (e.g., "2401.12345").')
      // A getter, so the DOI and ar5iv forms are advertised only while accepted (#122).
      .meta({
        get description() {
          return `arXiv paper ID, percent-encoded as one URI segment ("hep-th%2F9901001"): ${paperIdForms()}.`;
        },
      }),
  }),

  errors: [
    {
      reason: 'empty_id',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The paper ID is blank once percent-escapes are decoded, e.g. arxiv://paper/%20%20%20.',
      recovery: 'Supply a non-blank arXiv ID such as "2401.12345" and read the URI again.',
    },
    {
      reason: 'invalid_id',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The decoded paper ID is not an arXiv identifier in an accepted form.',
      recovery: `Read the URI with an ID like "2401.12345", "2401.12345v2" (versions count from v1), or "hep-th/9901001" (a pre-2007 archive spelled as arXiv issued it; percent-encode the slash). ${PAPER_SEARCH_HINT}`,
    },
    {
      reason: 'no_match',
      code: JsonRpcErrorCode.NotFound,
      when: 'arXiv has no paper with this ID, or no such version when the ID pins one.',
      recovery:
        'Find the paper with arxiv_search_papers, or recheck the ID against its source; if the ID pins a version, retry without the suffix.',
    },
    {
      reason: 'version_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The URI pinned a version the local mirror does not hold, and live arXiv fallback is disabled.',
      recovery:
        'Read the version named in the error detail, or drop the version suffix to get the latest.',
    },
    {
      reason: 'not_in_mirror',
      code: JsonRpcErrorCode.NotFound,
      when: 'The local mirror does not hold the paper, and live arXiv lookup is turned off. arXiv may still have it.',
      recovery: 'Read the paper with arxiv_read_paper, which looks it up on arXiv.',
    },
    {
      reason: 'version_not_served',
      code: JsonRpcErrorCode.NotFound,
      when: "The URI pinned a superseded version of a pre-2007 paper that arXiv's API answers HTTP 500 for. The version exists, but its metadata cannot be returned.",
      recovery:
        'Read the latest version named in the error detail, or drop the version suffix to get the latest.',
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
      when: 'arXiv rejected the request (HTTP 4xx other than 403 and 429).',
      recovery: 'Verify the paper ID format (e.g., "2401.12345") and retry.',
      thrownBy: 'service',
    },
    {
      reason: 'access_denied',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: "arXiv refused this server's lookup (HTTP 403 Forbidden), whatever the ID.",
      recovery:
        "arXiv is refusing this server's requests, so changing the ID will not help; read the URI again later.",
      thrownBy: 'service',
    },
  ],

  async handler(params, ctx) {
    const service = getArxivService();
    // The params schema trims the matched segment, but the match is raw URI
    // text — `%20` is three ordinary characters to it. Decode first, then
    // re-apply the blank check so an encoded blank is rejected here instead of
    // consuming an arXiv request slot.
    const decoded = decodeUriSegment(params.paperId).trim();
    if (!decoded) {
      throw ctx.fail('empty_id', `Paper ID '${params.paperId}' is blank once decoded.`, {
        paperId: params.paperId,
      });
    }
    const paperId = paperIdFromInput(decoded, ctx);
    if (!paperId) {
      throw ctx.fail('invalid_id', `'${decoded}' is not an arXiv ID. Use ${paperIdForms()}.`, {
        paperId: decoded,
      });
    }

    const result = await service.getPapers([paperId], ctx);
    const [paper] = result.papers;
    if (!paper) {
      // A version the mirror lacks (#35) or one arXiv will not serve (#53) is a
      // real version, and a paper the mirror lacks may be a real paper (#143), so
      // `no_match` would tell the reader to doubt an ID that can be valid. Fail
      // with the reason the service assigned, whose detail says what can be read.
      const [miss] = result.not_found ?? [];
      const message = [`Paper '${paperId}' could not be served.`, miss?.detail]
        .filter(Boolean)
        .join(' ');
      if (miss?.reason === 'version_not_in_mirror') {
        throw ctx.fail('version_unavailable', message, { paperId, not_found: miss });
      }
      if (miss?.reason === 'version_not_served' || miss?.reason === 'not_in_mirror') {
        throw ctx.fail(miss.reason, message, { paperId, not_found: miss });
      }
      throw ctx.fail('no_match', noSuchPaperMessage(paperId), { paperId });
    }
    const provenance: MetadataProvenance = result.from_mirror
      ? { metadata_source: 'mirror', mirror_harvested_at: result.from_mirror.harvested_at }
      : { metadata_source: 'arxiv_api' };
    return { ...paper, ...provenance };
  },
});
