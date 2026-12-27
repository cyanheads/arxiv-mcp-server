/**
 * @fileoverview OpenAlex and arXiv as the full-text search and the citation lists meet them: works
 * and list pages in OpenAlex's shape, and arXiv's answer to a lookup by ID (#163, #164).
 * @module tests/helpers/found-papers-upstream
 */

import type { OpenAlexWork } from '@/services/openalex/openalex-client.js';

const ARXIV_SOURCE = { id: 'https://openalex.org/S4306400194' };

/**
 * A work as OpenAlex sends one, for the arXiv paper `id`: its own ID in `ids`,
 * and in `locations` every arXiv paper it holds, `also` included.
 */
export function openAlexWork(
  id: string,
  { also = [], ...rest }: OpenAlexWork & { also?: string[] } = {},
): OpenAlexWork {
  return {
    id: `https://openalex.org/W${id.replace(/\D/g, '')}`,
    ids: { arxiv: `https://arxiv.org/abs/${id}` },
    title: `OpenAlex title of ${id}`,
    locations: [id, ...also].map((paper) => ({
      doi: `https://doi.org/10.48550/arxiv.${paper}`,
      source: ARXIV_SOURCE,
    })),
    ...rest,
  };
}

/** The page of `works` a `/works` URL asks for, out of a list that long. */
export function openAlexPage(url: URL, works: readonly OpenAlexWork[], meta = {}): Response {
  const page = Number(url.searchParams.get('page') ?? 1);
  const perPage = Number(url.searchParams.get('per_page') ?? 25);
  return Response.json({
    meta: { count: works.length, page, per_page: perPage, ...meta },
    results: works.slice((page - 1) * perPage, page * perPage),
  });
}

/**
 * arXiv's answer to an `id_list` request: version 2 of every paper but the
 * `absent` ones, in an order of its own.
 */
export function arxivIdList(url: URL, absent: readonly string[] = []): Response {
  const ids = (url.searchParams.get('id_list') ?? '').split(',');
  const entries = ids
    .filter((id) => !absent.includes(id))
    .toReversed()
    .map(
      (id) =>
        `<entry><id>http://arxiv.org/abs/${id}v2</id><title>arXiv title of ${id}</title><summary>s</summary><author><name>A</name></author><published>2024-01-01T00:00:00Z</published><updated>2024-01-01T00:00:00Z</updated></entry>`,
    );
  return new Response(`<feed><title>arXiv Query</title>${entries.join('')}</feed>`, {
    headers: { 'content-type': 'application/atom+xml' },
  });
}
