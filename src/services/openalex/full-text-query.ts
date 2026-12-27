/**
 * @fileoverview Reads a caller's full-text query as OpenAlex's `search.exact` can run it. OpenAlex
 * answers input it misreads with plausible counts and no error, so what it would misread is
 * rewritten or refused here, before any request. See issue #163.
 * @module services/openalex/full-text-query
 */

import { type McpError, validationError } from '@cyanheads/mcp-ts-core/errors';
import { readUrlEncoding, TYPOGRAPHIC_QUOTE } from '@/services/arxiv/mirror/url-encoding.js';

/** A query OpenAlex reads as its caller wrote it. */
export interface FullTextQuery {
  /**
   * Words outside quotes that look like an operator and are none to OpenAlex,
   * each once: `-astropy`, `!astropy`, a lower-case `or` or `not`. A paper has to
   * hold them, so what the caller meant to leave out is all that matches.
   */
  plainWords: string[];
  query: string;
  /**
   * Terms OpenAlex searches without the symbols that set them apart (`C++` as
   * `C`), as written and as searched, each once.
   */
  symbolTerms: { searched: string; term: string }[];
  /**
   * The query, when it is one word ending in `?`. To OpenAlex that is one more
   * character, so the word itself does not match; at the end of a word in a
   * longer query it is a question mark, which it drops.
   */
  wildcardWord?: string;
}

const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

/** The last character of a bare name; a `)` left in a word closes a `(` of the same word. */
const NAME_END = /[\p{L}\p{N}\p{M})]/u;

/** What OpenAlex splits a bare name at. It keeps `don't` and `probe_torch` whole. */
const NAME_JOINER = /[^\p{L}\p{N}\p{M}_'\u2019]/u;

const OPERATOR = /^(?:AND|OR|NOT|ANDNOT)$/;

/** Longest spelling {@link OPERATOR} matches. */
const OPERATOR_LENGTH = 6;

/** A wildcard or a fuzzy distance, which quoting would turn off. */
const WILDCARD = /[*?~]/;

/** An arXiv field prefix opening a word: case-sensitive, as `arxiv_search_papers` reads it. */
const FIELD_PREFIX = /^[^\p{L}\p{N}]*((?:ti|au|abs|co|jr|cat|all|rn|doi):)/u;

/** arXiv's date ranges, whose name `arxiv_search_papers` reads in any case. */
const DATE_PREFIX = /^[^\p{L}\p{N}]*((?:submittedDate|lastUpdatedDate):)/iu;

/** A term, from where a space, a quote, or an opening parenthesis starts one. */
const TERM = /(?<![^\s"(])[^\s"()]+/g;

/**
 * A `+` or `#` that ends a name (`C++`, `F#`, `Na+`) or doubles inside one
 * (`C++11`), or the dot of `.NET`. One `+` between two names joins them (`p+p`).
 */
const TELLING_SYMBOL = /[\p{L}\p{N}](?:[+#]{2}|[+#](?![\p{L}\p{N}]))|^\.\p{L}/u;

/** A word marked for leaving out, as web searches take it, or `or` or `not` in any case. */
const PLAIN_WORD = /(?<![^\s(])(?:[-!]\p{L}[^\s()]*|(?:or|not)(?![^\s)]))/giu;

/** A mark for leaving out, right before the phrase that follows it. */
const MARK_BEFORE_PHRASE = /(?<![^\s(])[-!]$/;

function refuse(message: string): McpError {
  return validationError(message, { reason: 'invalid_query' });
}

function refuseUnclosed(): McpError {
  return refuse(
    'The query has an unclosed double quote, so its phrase would be searched as separate words. Close the phrase, or remove the quote.',
  );
}

function refusePrefix(prefix: string): McpError {
  return refuse(
    `'${prefix}' is an arXiv field prefix, and the full-text search has no fields. Search by field, category, or date with arxiv_search_papers, or put the term in double quotes to find it as text.`,
  );
}

/** Whether a letter, digit, or mark ends `text` at `end`, `start` being where the word began. */
function endsName(text: string, start: number, end: number): boolean {
  // Any one character fits in two code units. A class before `$` misses a two-unit one on Node 26.
  const last = [...text.slice(Math.max(start, end - 2), end)].at(-1);
  return last !== undefined && /[\p{L}\p{N}\p{M}]/u.test(last);
}

/**
 * Split a run of text without spaces into its words and the parentheses that
 * group them. A pair right after a name is part of it (`f(R)`, `SU(3)`), unless
 * the name is an operator.
 */
function splitGroups(run: string): string[] {
  const closes = new Map<number, number>();
  const open: number[] = [];
  for (let i = 0; i < run.length; i++) {
    if (run[i] === '(') open.push(i);
    else if (run[i] === ')') {
      const start = open.pop();
      if (start !== undefined) closes.set(start, i);
    }
  }
  const pieces: string[] = [];
  let start = 0;
  for (let i = 0; i < run.length; i++) {
    const ch = run[i];
    if (ch !== '(' && ch !== ')') continue;
    const close = closes.get(i);
    const isOperator = i - start <= OPERATOR_LENGTH && OPERATOR.test(run.slice(start, i));
    if (close !== undefined && !isOperator && endsName(run, start, i)) {
      i = close;
      continue;
    }
    if (i > start) pieces.push(run.slice(start, i));
    pieces.push(ch);
    start = i + 1;
  }
  if (start < run.length) pieces.push(run.slice(start));
  return pieces;
}

/**
 * A word as OpenAlex should get it: a name joined by punctuation goes out as a
 * phrase, since OpenAlex would look for its parts anywhere in the paper.
 */
function readWord(word: string): string {
  if (word === 'ANDNOT') return 'NOT';
  if (WILDCARD.test(word)) return word;
  const points = [...word];
  const first = points.findIndex((point) => LETTER_OR_DIGIT.test(point));
  if (first < 0) return word;
  const name = points.slice(first, points.findLastIndex((point) => NAME_END.test(point)) + 1);
  return name.some((point) => NAME_JOINER.test(point)) ? `"${name.join('')}"` : word;
}

/** What is sent for a piece of the query, and whether it gives OpenAlex something to look for. */
interface ReadPiece {
  searchable: boolean;
  text: string;
}

function readPhrase(phrase: string): ReadPiece {
  if (!LETTER_OR_DIGIT.test(phrase)) {
    throw refuse(
      'The query has a quoted phrase with no letter or digit in it. Put words between the quotes, or remove them.',
    );
  }
  // OpenAlex reads a typographic quote as a straight one, which would end the phrase.
  const words = [...phrase].map((ch) => (TYPOGRAPHIC_QUOTE.has(ch) ? ' ' : ch)).join('');
  return { text: `"${words}"`, searchable: true };
}

/** Read the text between two phrases; `beforePhrase` is whether one follows it. */
function readUnquoted(text: string, beforePhrase: boolean): ReadPiece[] {
  for (const ch of text) if (TYPOGRAPHIC_QUOTE.has(ch)) throw refuseUnclosed();
  const runs = text.split(/(\s+)/);
  return runs.flatMap((run, r): ReadPiece[] => {
    // A split on a captured separator puts the separators at the odd places.
    if (r % 2 === 1) return [{ text: run, searchable: false }];
    return splitGroups(run).map((word, w, words) => {
      const [opening, prefix] = FIELD_PREFIX.exec(word) ?? DATE_PREFIX.exec(word) ?? [];
      const hasValue =
        word !== opening ||
        words[w + 1] === '(' ||
        (beforePhrase && r === runs.length - 1 && w === words.length - 1);
      if (prefix && hasValue) throw refusePrefix(prefix);
      return {
        text: readWord(word),
        searchable: LETTER_OR_DIGIT.test(word) && !OPERATOR.test(word),
      };
    });
  });
}

/** `term` without the punctuation after it: `C++` from `C++,`. */
function trimTerm(term: string): string {
  const points = [...term];
  return points
    .slice(0, points.findLastIndex((ch) => /[\p{L}\p{N}\p{M}+#]/u.test(ch)) + 1)
    .join('');
}

/** The words of a query, split at its quotes, that look like operators ({@link FullTextQuery.plainWords}). */
function findPlainWords(parts: readonly string[]): string[] {
  const words = parts.flatMap((part, i) => {
    if (i % 2 === 1) return [];
    const [mark] = i < parts.length - 1 ? (MARK_BEFORE_PHRASE.exec(part) ?? []) : [];
    const plain = part.match(PLAIN_WORD)?.filter((word) => !OPERATOR.test(word)) ?? [];
    return mark ? [...plain, `${mark}"${parts[i + 1]}"`] : plain;
  });
  return [...new Set(words)];
}

/** Whether `query` is one word ending in a `?`, a quote or other punctuation after it aside. */
function endsInWildcard(query: string): boolean {
  if (/\s/.test(query)) return false;
  const points = [...query];
  return points[points.findLastIndex((point) => LETTER_OR_DIGIT.test(point)) + 1] === '?';
}

/**
 * The terms of a query whose symbols OpenAlex drops though they set the term
 * apart. Takes the caller's text: quoting `C/C++` has already dropped the `++`.
 */
function findSymbolTerms(text: string): FullTextQuery['symbolTerms'] {
  const telling = text.match(TERM)?.filter((term) => TELLING_SYMBOL.test(term)) ?? [];
  return [...new Set(telling.map(trimTerm))].map((term) => ({
    term,
    searched: term.replace(/[^\p{L}\p{N}\p{M}_'\u2019]+/gu, ' ').trim(),
  }));
}

/**
 * The query to send for `raw`, its symbols accounted for.
 *
 * - Typographic quotes, URL-encoding, f-ligatures, and apostrophes read as
 *   `arxiv_search_papers` reads them ({@link readUrlEncoding}).
 * - `|` (OR to OpenAlex, inside quotes too) is a space, a leading `!` (NOT) goes,
 *   and arXiv's `ANDNOT` is `NOT`.
 * - A bare name joined by punctuation (`ModelNet40-C`, `f(R)`, a DOI, a URL) is
 *   quoted; one holding `*`, `?`, or `~` goes as sent.
 *
 * Linear in the query's length.
 *
 * @throws `invalid_query` for an unclosed quote, a phrase or a query with no
 *   letter or digit, a query of operators alone, or an arXiv field prefix
 *   outside quotes.
 */
export function readFullTextQuery(raw: string): FullTextQuery {
  const parts = readUrlEncoding(raw.toWellFormed())
    .replaceAll('|', ' ')
    .trim()
    .replace(/^[!\s]+/, '')
    .split('"');
  if (parts.length % 2 === 0) throw refuseUnclosed();
  const pieces = parts.flatMap((part, i) =>
    i % 2 === 1 ? readPhrase(part) : readUnquoted(part, i < parts.length - 1),
  );
  if (!pieces.some((piece) => piece.searchable)) {
    throw refuse(
      pieces.some((piece) => LETTER_OR_DIGIT.test(piece.text))
        ? 'The query holds only the operators AND, OR, and NOT. Add the words or the quoted phrase to search for.'
        : 'The query has no letter or digit to search for. Add a word or a quoted phrase.',
    );
  }
  // Two phrases that touch would share an empty one, which matches every paper.
  const query = pieces
    .map(({ text }, i) =>
      text.startsWith('"') && pieces[i - 1]?.text.endsWith('"') ? ` ${text}` : text,
    )
    .join('');
  return {
    query,
    plainWords: findPlainWords(parts),
    symbolTerms: findSymbolTerms(parts.join('"')),
    ...(endsInWildcard(query) && { wildcardWord: query }),
  };
}
