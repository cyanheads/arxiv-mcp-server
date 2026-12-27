/**
 * @fileoverview arXiv paper ID normalization — the one parser every ID input
 * (`arxiv_get_metadata`, `arxiv_read_paper`, `arxiv_save_paper`,
 * `arxiv_get_citations`, `arxiv://paper/{paperId}`) runs before any upstream
 * request, and the switch-aware entry point their handlers call.
 * @module services/arxiv/paper-id
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { createCounter } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import { foldCategoryCase } from './categories.js';

/** `arXiv` citation prefix, any case, set off by a colon, whitespace, or both. */
const CITATION_PREFIX = /^arxiv(?::\s*|\s+)/i;

/**
 * An ID as arXiv's citation format ends it, `1501.00001v1 [hep-th] 1 Jan 2015`:
 * group 1 the ID, then the primary class, group 2, and the version's submission
 * date, each optional (an abstract page leaves off the date, and a citation such
 * as `hep-th/9901001v2 10 May 1999` the class). The PDF margin stamp doubles the
 * spaces, and arXiv's HTML pages pad the day. See issue #141.
 */
const CITED_ID =
  /^(\S+)(?:\s+\[([a-z.-]+)\])?(?:\s+(?:0?[1-9]|[12]\d|3[01])\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\s+(?:19|20)\d\d)?$/i;

/**
 * An arXiv DOI (`10.48550/arXiv.<id>`, the DOI in any case), bare, prefixed
 * `doi:` (any case, optional whitespace), or as a `doi.org` / `dx.doi.org` link
 * with the scheme optional; group 1 is the ID part. No query or fragment.
 */
const ARXIV_DOI = /^(?:doi:\s*|(?:https?:\/\/)?(?:dx\.)?doi\.org\/)?10\.48550\/arxiv\.(.+)$/i;

/**
 * An ar5iv `html` or `abs` page URL on `ar5iv.labs.arxiv.org` or `ar5iv.org`
 * (which redirects there), scheme optional; group 1 is the ID part. A trailing
 * slash, `?query`, or `#fragment` names the same paper, as for arxiv.org URLs.
 */
const AR5IV_URL =
  /^(?:https?:\/\/)?(?:ar5iv\.labs\.arxiv\.org|ar5iv\.org)\/(?:html|abs)\/([^?#]+?)\/?(?:[?#].*)?$/i;

/** A version suffix on a canonical ID. */
const VERSION_SUFFIX = /v\d+$/;

/**
 * An arxiv.org `abs`, `pdf`, or `html` page URL, scheme optional; group 1 is the
 * page, group 2 the ID part. A trailing slash, `?query`, or `#fragment` names the
 * same paper (`/abs/2401.12345?context=cs.LG`, `/html/2401.12345v2#S3`).
 */
const ARXIV_URL =
  /^(?:https?:\/\/)?(?:www\.|export\.)?arxiv\.org\/(abs|pdf|html)\/([^?#]+?)\/?(?:[?#].*)?$/i;

/**
 * New-style ID `YYMM.N…`, optional version, `MM` a month `01`–`12`; group 1 is
 * `YYMM`, group 2 the sequence number, whose width is fixed by the era (see
 * {@link normalizePaperId}). arXiv counts papers and versions from 1 and pads
 * only the sequence number, so a sequence of zeros alone and a version of `0` or
 * with a leading zero name nothing; it answers each with an empty feed (#135).
 * A version runs to three digits, which keeps a 100-ID `id_list` request a
 * bounded length (#120).
 */
const NEW_STYLE_ID = /^(\d\d(?:0[1-9]|1[0-2]))\.(?!0+(?:v|$))(\d{4,5})(?:v[1-9]\d{0,2})?$/;

/**
 * Old-style ID `archive[.SC]/YYMMNNN[vN]`, lowercased, its month, sequence
 * number, and version read as for new-style IDs. The two-letter subject class is
 * redundant — sequence numbers are unique per archive — and arXiv answers only
 * the class-less form, so it is dropped.
 */
const OLD_STYLE_ID =
  /^([a-z]+(?:-[a-z]+)?)(?:\.[a-z]{2})?\/(\d\d(?:0[1-9]|1[0-2])(?!000)\d{3}(?:v[1-9]\d{0,2})?)$/;

/**
 * The archives that issued old-style IDs — every arXiv archive opened before
 * new-style IDs began in April 2007. arXiv answers HTTP 400 for a whole
 * `id_list` holding any other archive (`hepth/9901001`), so one is not an ID.
 */
const LEGACY_ARCHIVES = new Set([
  'acc-phys',
  'adap-org',
  'alg-geom',
  'ao-sci',
  'astro-ph',
  'atom-ph',
  'bayes-an',
  'chao-dyn',
  'chem-ph',
  'cmp-lg',
  'comp-gas',
  'cond-mat',
  'cs',
  'dg-ga',
  'funct-an',
  'gr-qc',
  'hep-ex',
  'hep-lat',
  'hep-ph',
  'hep-th',
  'math',
  'math-ph',
  'mtrl-th',
  'nlin',
  'nucl-ex',
  'nucl-th',
  'patt-sol',
  'physics',
  'plasm-ph',
  'q-alg',
  'q-bio',
  'quant-ph',
  'solv-int',
  'supr-con',
]);

/**
 * The `no_match` message for a canonical ID arXiv returned nothing for. The ID
 * passed {@link normalizePaperId}, so its format is not in doubt; arXiv answers
 * an absent paper and a pinned version it lacks with the same empty feed, so a
 * pinned miss names both.
 */
export function noSuchPaperMessage(paperId: string): string {
  return `arXiv has no paper${VERSION_SUFFIX.test(paperId) ? ' or version' : ''} with ID '${paperId}'.`;
}

/** arXiv's own ID spellings, as error messages and ID input descriptions list them. */
const ARXIV_ID_FORMS =
  '"2401.12345", "2401.12345v2" (a pinned version; versions count from v1), or a pre-2007 ID like "hep-th/9901001" (archive spelled as arXiv issued it), bare or as arXiv cites it ("arXiv:2401.12345v2 [cs.CL] 1 Jan 2024", class and date optional), or an arxiv.org abs, pdf, or html URL, with or without https:// or a ?query or #fragment';

/** The arXiv DOI and ar5iv URL spellings, listed after arXiv's own (#122). */
const DOI_AND_AR5IV_FORMS =
  'also an ar5iv.labs.arxiv.org or ar5iv.org html or abs URL, or an unversioned arXiv DOI such as "10.48550/arXiv.2401.12345", bare, prefixed "doi:", or as a doi.org link';

/**
 * Accepted spellings, for an `invalid_id` message and an ID input's description:
 * arXiv DOIs and ar5iv URLs only while `ARXIV_ACCEPT_DOI_AND_AR5IV_IDS` is on,
 * so a server that refuses a DOI never tells a caller to send one. A description
 * reads it through a `.meta()` getter, so tools/list sees the config `setup()`
 * parsed.
 */
export function paperIdForms(): string {
  return `${ARXIV_ID_FORMS}${doiAndAr5ivClause()}`;
}

/**
 * The arXiv DOI and ar5iv URL clause that ends a list of accepted forms, empty
 * while `ARXIV_ACCEPT_DOI_AND_AR5IV_IDS` is off.
 */
export function doiAndAr5ivClause(): string {
  return getServerConfig().acceptDoiAndAr5ivIds ? `; ${DOI_AND_AR5IV_FORMS}` : '';
}

/**
 * The closing sentence of every `invalid_id` recovery and not-an-ID detail: a
 * title, author name, or search query sent as an ID is answered by search.
 */
export const PAPER_SEARCH_HINT =
  'To find a paper by title, author, or topic, search with arxiv_search_papers.';

/** How an input spelled its ID: arXiv's own forms, an arXiv DOI, or an ar5iv URL. */
type PaperIdForm = 'arxiv' | 'doi' | 'ar5iv';

/** Inputs read from an arXiv DOI or an ar5iv URL, by form (#122). */
const doiOrAr5ivReads = createCounter(
  'arxiv.paper_id.doi_or_ar5iv',
  'Paper ID inputs read from an arXiv DOI or an ar5iv URL',
  '{inputs}',
);

/**
 * Canonical arXiv ID for `raw`, or `undefined` when it is not an arXiv ID.
 *
 * Every spelling with one certain reading maps to the form arXiv itself
 * answers to: a leading `arXiv:` or `arXiv ` is stripped, an arxiv.org or ar5iv
 * page URL and an arXiv DOI yield their ID, the archive and `v` are lowercased
 * (`HEP-TH/9901001V2` → `hep-th/9901001v2`), and an old-style subject class is
 * dropped (`math.GT/0309136` → `math/0309136`). So are the class and date arXiv's
 * own citations write after an ID (`arXiv:1706.03762 [cs.CL]`), with or without
 * the prefix, which is optional everywhere; a URL or DOI takes neither. A version
 * suffix is kept as given; an arXiv DOI carries none, since DataCite registers
 * unversioned IDs only, so a versioned one is not an ID.
 *
 * A new-style sequence number is 4 digits from 0704 through 1412 and 5 digits
 * from 1501 on; the other width, or any new-style ID before 0704, names no
 * paper (`1706.0376`, `0703.12345`), so it is rejected rather than sent upstream.
 * So is, in either style, a `YYMM` whose month is not `01`–`12` (`2400.00001`,
 * `hep-th/9913001`), a sequence number of zeros alone (`2401.00000`), and a
 * version that is zero or zero-padded (`1706.03762v0`, `1706.03762v01`).
 */
export function normalizePaperId(raw: string): string | undefined {
  return parsePaperId(raw)?.id;
}

/**
 * The canonical arXiv ID a tool or resource input names, or `undefined` when it
 * names none. An arXiv DOI or ar5iv URL names one only while
 * `ARXIV_ACCEPT_DOI_AND_AR5IV_IDS` is on (the default); each such input read
 * writes one info line and adds 1 to `arxiv.paper_id.doi_or_ar5iv` with its
 * `form`. Off, both read as no ID, as before #122.
 */
export function paperIdFromInput(raw: string, ctx: Pick<Context, 'log'>): string | undefined {
  const parsed = parsePaperId(raw);
  if (!parsed || parsed.form === 'arxiv') return parsed?.id;
  if (!getServerConfig().acceptDoiAndAr5ivIds) return;
  ctx.log.info('Paper ID read from an arXiv DOI or ar5iv URL', {
    form: parsed.form,
    input: raw,
    paperId: parsed.id,
  });
  doiOrAr5ivReads.add(1, { form: parsed.form });
  return parsed.id;
}

/** The canonical ID `raw` names and the form it was spelled in, or `undefined`. */
function parsePaperId(raw: string): { id: string; form: PaperIdForm } | undefined {
  const trimmed = raw.trim();
  const doi = ARXIV_DOI.exec(trimmed);
  if (doi) {
    const id = canonicalPaperId(doi[1] ?? '');
    return id && !VERSION_SUFFIX.test(id) ? { id, form: 'doi' } : undefined;
  }
  const ar5iv = AR5IV_URL.exec(trimmed);
  if (ar5iv) {
    const id = canonicalPaperId(ar5iv[1] ?? '');
    return id ? { id, form: 'ar5iv' } : undefined;
  }
  const url = ARXIV_URL.exec(trimmed);
  const id = canonicalPaperId(
    url
      ? url[1]?.toLowerCase() === 'pdf'
        ? (url[2] ?? '').replace(/\.pdf$/i, '')
        : (url[2] ?? '')
      : citedId(trimmed),
  );
  return id ? { id, form: 'arxiv' } : undefined;
}

/**
 * The ID part of an ID written alone or as arXiv cites it: the `arXiv` prefix,
 * the class, and the date are dropped. Empty when anything else follows the ID,
 * a bracketed word that is no arXiv class included (`[12]`, `[pdf]`).
 */
function citedId(text: string): string {
  const [, id = '', subject] = CITED_ID.exec(text.replace(CITATION_PREFIX, '')) ?? [];
  const isClass =
    subject === undefined ||
    foldCategoryCase(subject) !== undefined ||
    LEGACY_ARCHIVES.has(subject.toLowerCase());
  return isClass ? id : '';
}

/** `candidate` in arXiv's own spelling when it passes the ID grammar, else `undefined`. */
function canonicalPaperId(candidate: string): string | undefined {
  const lower = candidate.toLowerCase();
  const newStyle = NEW_STYLE_ID.exec(lower);
  if (newStyle) {
    const yymm = newStyle[1] ?? '';
    const width = yymm < '0704' ? undefined : yymm <= '1412' ? 4 : 5;
    return newStyle[2]?.length === width ? lower : undefined;
  }
  const old = OLD_STYLE_ID.exec(lower);
  return old?.[1] && LEGACY_ARCHIVES.has(old[1]) ? `${old[1]}/${old[2]}` : undefined;
}
