/**
 * @fileoverview Overlapping passage matches in a cleaned arXiv body with
 * linear-time folding of case, whitespace runs, quotes, dashes, and accents. A
 * negated relation (`≠`) stays distinct from the plain one.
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

/** U+0338, the combining slash that negates a relation: `≠` is `=` and this mark. */
const NEGATION = '\u0338';

/** Relations that also end an operand: bars (`|G|`, `∥x∥`), closing brackets (`< u, v >`), `⊥`. */
const OPERAND_ENDS: ReadonlySet<string> = new Set('|\u2223\u2225\u22A5>\u226B\u227B');

/** Relations that also begin one: bars, `⊥`, and `∃`. */
const OPERAND_STARTS: ReadonlySet<string> = new Set('|\u2223\u2225\u22A5\u2203');

/** Relations that begin one only where none has just ended: `∼φ` and `< u, v >`. */
const OPERAND_PREFIXES: ReadonlySet<string> = new Set('\u223C<');

/**
 * Relations no composition reveals: `≪ ≫ ∝ ⊥ | ⪯ ⪰ ⊏ ⊐ ⩽ ⩾ ⟂ ⫫`, which TeX negates
 * and Unicode has no negated character for, and `⫝`, whose `⫝̸` never recomposes.
 */
const UNCOMPOSED_RELATIONS: ReadonlySet<string> = new Set(
  '\u226A\u226B\u221D\u22A5|\u2AAF\u2AB0\u228F\u2290\u2A7D\u2A7E\u27C2\u2AEB\u2ADD',
);

/** Whether `key` is a relation a slash negates (`=` → `≠`, `∈` → `∉`), not a letter or sign it only crosses. */
function isNegatable(key: string): boolean {
  return (
    UNCOMPOSED_RELATIONS.has(key) || `${key}${NEGATION}`.normalize('NFC').length === key.length
  );
}

/**
 * Whether the slash that ends just before `next` negates the character after it
 * rather than `base`, the one it follows. TeX overlays the slash ahead of the
 * relation, so PDF text reads `NP\u0338 = coNP`, and `< u, v >\u0338= 0` or `r<\u0338 = r>` where
 * a bracket or an index is a relation itself. A slash stays on a relation when what
 * follows begins its right operand (`x ≠ ⊥`, `T ⊬ ∼φ`) or has a slash of its own.
 * Whether Unicode composes the pair (`≯`) makes no difference: a term can have it
 * composed where the text does not. A `|` right against a slashed character closes
 * an operand (`⟨k|p\u0338|q]`): TeX puts a space between the slash of `\not|` and the
 * bar. A `<` that opens an HTML tag is no relation.
 */
function negatesNext(text: string, next: number, base: string): boolean {
  let at = next;
  while (at < text.length && /\s/.test(text[at] as string)) at++;
  // `P\u0338 ⋣ ⊑ Q` stacks two slashes: the first is ⋣'s, which hands its own on to ⊑.
  const relation = text[at]?.normalize('NFD')[0];
  if (relation === undefined || !isNegatable(relation)) return false;
  if (text[at] === '<' && /[a-z/!]/i.test(text[at + 1] ?? '')) return false;
  if (relation === '|' && at === next && base !== '') return false;

  const negated = base.endsWith(NEGATION);
  if (!isNegatable(negated ? base.slice(0, -1) : base)) return true;
  if (OPERAND_STARTS.has(relation)) return false;
  if (negated) return true;
  return text[at] === relation && (OPERAND_ENDS.has(base) || !OPERAND_PREFIXES.has(relation));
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
 * - U+0338 is kept on a relation: it ends the key of the one it negates, which is the
 *   next one past any whitespace when {@link negatesNext} says so, else the one it
 *   follows. `/` directly before `∈` is the same slash (TeX's `\notin`). A token
 *   negated from ahead starts at its slash.
 * - On anything else U+0338 folds like the other marks. It is a Feynman slash there,
 *   and PDF text sets the one of `\not{p}` on the word, sign, or `|` before the `p`.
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
  /** Offset of a slash waiting for the character it negates, -1 when none is. */
  let slashStart = -1;

  const push = (key: string, origStart: number, origEnd: number): void => {
    if (hasPending) emit(pendingKey, pendingStart, pendingEnd);
    const negated = slashStart >= 0 && key !== ' ';
    pendingKey = negated ? key + NEGATION : key;
    pendingStart = negated ? slashStart : origStart;
    pendingEnd = origEnd;
    hasPending = true;
    if (negated) slashStart = -1;
  };

  /** Place the slash at `at`, which ends before `next`, on the character it negates. */
  const negate = (at: number, next: number): void => {
    const base = hasPending && pendingKey !== ' ' ? pendingKey : '';
    if (negatesNext(text, next, base)) slashStart = at;
    // One after a `|` is the letter's in `|\not p|`, which PDF text writes `|\u0338 p|`.
    else if (base !== '|' && !base.endsWith(NEGATION) && isNegatable(base)) pendingKey += NEGATION;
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
      } else if (cp === 0x2f && text[nextI] === '\u2208') {
        slashStart = i;
      } else {
        const key = cp >= 0x61 && cp <= 0x7a ? String.fromCharCode(cp - 32) : (text[i] as string);
        push(key, i, nextI);
      }
      i = nextI;
      continue;
    }

    if (isCombiningDiacritic(cp)) {
      if (cp === 0x0338) negate(i, nextI);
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
          if (!isCombiningDiacritic(pcp)) push(caseKey(part), i, nextI);
          else if (pcp === 0x0338) negate(i, nextI);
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
