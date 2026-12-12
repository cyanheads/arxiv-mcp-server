/**
 * @fileoverview Overlapping literal matches in a cleaned arXiv body.
 * @module services/arxiv/find-passages
 */

import type { PassagePage } from './types.js';

/**
 * Each case key stays one token even when casing expands it (ß → SS).
 * Lowering first unifies ẞ and ß, raising unifies ς and σ. Dotless ı is
 * distinct from i in Unicode's default, locale-independent case folding.
 */
function caseKey(point: string): string {
  return point === 'ı' ? point : point.toLowerCase().toUpperCase();
}

/** Count every hit from start, retaining the first page. The trimmed term must be nonempty. */
export function findPassages(body: string, term: string, start: number): PassagePage {
  const matches: PassagePage['matches'] = [];
  if (term.length > body.length - start) {
    return { matches, matches_truncated: false, total_matches: 0 };
  }

  // Knuth–Morris–Pratt keeps overlaps linear even for long repeated terms.
  const pattern = Array.from(term, caseKey);
  const prefix: number[] = [];
  function advance(length: number, key: string): number {
    while (length > 0 && pattern[length] !== key) length = prefix[length - 1] ?? 0;
    return pattern[length] === key ? length + 1 : 0;
  }
  for (const [i, key] of pattern.entries()) {
    if (i > 0) prefix[i] = advance(prefix[i - 1] ?? 0, key);
  }

  let total = 0;
  let length = 0;
  let end = start;
  for (const point of body.slice(start)) {
    end += point.length;
    length = advance(length, caseKey(point));
    if (length !== pattern.length) continue;
    total++;
    if (matches.length < 20) {
      // Simple case equivalents occupy the same number of UTF-16 units.
      const offset = end - term.length;
      let left = Math.max(0, offset - 100);
      let right = Math.min(body.length, end + 100);
      // If a context boundary falls inside a surrogate pair, leave the pair out.
      if (body.charCodeAt(left) >= 0xdc00 && body.charCodeAt(left) <= 0xdfff) left++;
      if (body.charCodeAt(right) >= 0xdc00 && body.charCodeAt(right) <= 0xdfff) right--;
      matches.push({ start: offset, context: body.slice(left, right) });
    }
    length = prefix[length - 1] ?? 0;
  }
  return { matches, matches_truncated: total > matches.length, total_matches: total };
}
