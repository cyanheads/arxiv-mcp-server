/**
 * @fileoverview Overlapping passage matches in a cleaned arXiv body with
 * linear-time folding of case, whitespace runs, quotes, dashes, and accents.
 * @module services/arxiv/find-passages
 */

import type { PassagePage } from './types.js';

/** Single quotes and modifier-letter apostrophe folded to ASCII `'`. Leaves math prime `′` (U+2032) literal. */
const SINGLE_QUOTES: ReadonlySet<string> = new Set("'\u2018\u2019\u02BC");

/** Typographic double quotes folded to ASCII `"` (matching `TYPOGRAPHIC_QUOTE` in `mirror/url-encoding.ts`). Leaves `″` (U+2033) literal. */
const DOUBLE_QUOTES: ReadonlySet<string> = new Set(
  '"\u201C\u201D\u201E\u201F\u00AB\u00BB\uFF02\u301D\u301E\u301F',
);

/** Unicode dashes and minus folded to ASCII `-` (matching `WORD_SEPARATORS` dashes in `mirror/query.ts`). */
const DASHES: ReadonlySet<string> = new Set(
  '-\u2010\u2011\u2012\u2013\u2014\u2015\u2043\u2212\u2E3A\u301C\uFE58\uFE63\uFF0D',
);

/** Whether `cp` is in the Unicode Combining Diacritical Marks block (U+0300–U+036F). */
function isCombiningDiacritic(cp: number): boolean {
  return cp >= 0x0300 && cp <= 0x036f;
}

/**
 * Each case key stays one token even when casing expands it (ß → SS).
 * Lowering first unifies ẞ and ß, raising unifies ς and σ. Dotless ı is
 * distinct from i in Unicode's default, locale-independent case folding.
 */
function caseKey(point: string): string {
  return point === 'ı' ? point : point.toLowerCase().toUpperCase();
}

/**
 * Fold `text` from UTF-16 offset `from` in one linear pass, emitting each
 * folded token with its original UTF-16 span `[origStart, origEnd)`.
 *
 * - Runs of JS `\s` collapse to one `' '` spanning `[runStart, runEnd)`.
 * - Single quotes (`'` U+2018 U+2019 U+02BC) fold to `'`.
 * - Double quotes (`"` U+201C–U+201F U+00AB U+00BB U+FF02 U+301D–U+301F) fold to `"`.
 * - Dashes (`-` U+2010–U+2015 U+2043 U+2212 U+2E3A U+301C U+FE58 U+FE63 U+FF0D) fold to `-`.
 * - Per code point, NFD strips U+0300–U+036F marks before `caseKey`.
 * - Combining marks in U+0300–U+036F following a non-whitespace token extend
 *   that token's `origEnd`; leading marks (or marks after whitespace) emit no
 *   token, so matches never start or end between a base char and its marks.
 */
function scanFolded(
  text: string,
  from: number,
  emit: (key: string, origStart: number, origEnd: number) => void,
): void {
  let hasPending = false;
  let pendingKey = '';
  let pendingStart = 0;
  let pendingEnd = 0;

  const push = (key: string, origStart: number, origEnd: number): void => {
    if (hasPending) emit(pendingKey, pendingStart, pendingEnd);
    pendingKey = key;
    pendingStart = origStart;
    pendingEnd = origEnd;
    hasPending = true;
  };

  for (let i = from; i < text.length; ) {
    const cp = text.codePointAt(i) as number;
    const step = cp > 0xffff ? 2 : 1;
    const nextI = i + step;

    if (cp < 0x80) {
      if (cp === 0x20 || (cp >= 0x09 && cp <= 0x0d)) {
        if (hasPending && pendingKey === ' ') {
          pendingEnd = nextI;
        } else {
          push(' ', i, nextI);
        }
      } else {
        const key = cp >= 0x61 && cp <= 0x7a ? String.fromCharCode(cp - 32) : (text[i] as string);
        push(key, i, nextI);
      }
      i = nextI;
      continue;
    }

    if (isCombiningDiacritic(cp)) {
      if (hasPending && pendingKey !== ' ') {
        pendingEnd = nextI;
      }
      i = nextI;
      continue;
    }

    const ch = step === 2 ? text.slice(i, nextI) : (text[i] as string);
    if (/\s/.test(ch)) {
      if (hasPending && pendingKey === ' ') {
        pendingEnd = nextI;
      } else {
        push(' ', i, nextI);
      }
    } else if (SINGLE_QUOTES.has(ch)) {
      push("'", i, nextI);
    } else if (DOUBLE_QUOTES.has(ch)) {
      push('"', i, nextI);
    } else if (DASHES.has(ch)) {
      push('-', i, nextI);
    } else {
      const nfd = ch.normalize('NFD');
      if (nfd === ch) {
        push(caseKey(ch), i, nextI);
      } else {
        for (const part of nfd) {
          const pcp = part.codePointAt(0) as number;
          if (!isCombiningDiacritic(pcp)) {
            push(caseKey(part), i, nextI);
          }
        }
      }
    }
    i = nextI;
  }

  if (hasPending) emit(pendingKey, pendingStart, pendingEnd);
}

/**
 * Fold a `find` term into the exact token sequence {@link findPassages} matches against,
 * dropping leading/trailing space tokens that edge combining marks can shield from `.trim()`.
 */
export function foldFindTerm(term: string): string[] {
  const tokens: string[] = [];
  scanFolded(term, 0, (key) => {
    tokens.push(key);
  });
  let first = 0;
  while (first < tokens.length && tokens[first] === ' ') first++;
  let last = tokens.length;
  while (last > first && tokens[last - 1] === ' ') last--;
  return first === 0 && last === tokens.length ? tokens : tokens.slice(first, last);
}

/**
 * Count every overlapping folded hit from `start`, retaining the first 20 contexts.
 * Offsets and context slices index the original `body` in UTF-16 code units.
 */
export function findPassages(body: string, term: string, start: number): PassagePage {
  const matches: PassagePage['matches'] = [];
  const pattern = foldFindTerm(term);
  if (pattern.length === 0 || start >= body.length) {
    return { matches, matches_truncated: false, total_matches: 0 };
  }

  // Knuth–Morris–Pratt keeps overlaps linear even for long repeated terms.
  const m = pattern.length;
  const prefix = new Int32Array(m);
  function advance(length: number, key: string): number {
    while (length > 0 && pattern[length] !== key) length = prefix[length - 1] ?? 0;
    return pattern[length] === key ? length + 1 : 0;
  }
  for (let i = 1; i < m; i++) {
    prefix[i] = advance(prefix[i - 1] ?? 0, pattern[i] as string);
  }

  const ringStarts = new Int32Array(m);
  let tokenIndex = 0;
  let total = 0;
  let length = 0;

  scanFolded(body, Math.max(0, start), (key, origStart, origEnd) => {
    ringStarts[tokenIndex % m] = origStart;
    tokenIndex++;
    length = advance(length, key);
    if (length !== m) return;
    total++;
    if (matches.length < 20) {
      // After incrementing tokenIndex, the oldest of the last `m` tokens sits at `tokenIndex % m`.
      const offset = ringStarts[tokenIndex % m] as number;
      let left = Math.max(0, offset - 100);
      let right = Math.min(body.length, origEnd + 100);
      // If a context boundary falls inside a surrogate pair, leave the pair out.
      if (
        left > 0 &&
        left < offset &&
        body.charCodeAt(left) >= 0xdc00 &&
        body.charCodeAt(left) <= 0xdfff
      ) {
        left++;
      }
      if (right > origEnd && body.charCodeAt(right) >= 0xdc00 && body.charCodeAt(right) <= 0xdfff) {
        right--;
      }
      matches.push({ start: offset, context: body.slice(left, right) });
    }
    length = prefix[length - 1] ?? 0;
  });

  return { matches, matches_truncated: total > matches.length, total_matches: total };
}
