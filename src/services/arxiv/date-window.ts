/**
 * @fileoverview Submitted-date window helpers shared by the live and mirror
 * search paths. One definition of a window, emitted two ways — the
 * `submittedDate:[…]` clause the live arXiv API takes, and the ISO bounds the
 * mirror's `published` column is compared against — so the two paths cannot
 * drift apart at a boundary. Also the checks on the bounds of a date range
 * written in a query (issue #132).
 * @module services/arxiv/date-window
 */

/**
 * arXiv range semantics, established against the live API rather than assumed.
 *
 * A `submittedDate:[A TO B]` range takes `YYYYMMDDHHMM` stamps and is inclusive
 * of both endpoints, but each stamp names an exact instant (`HH:MM:00`) and is
 * compared against the paper's full-precision submission timestamp — it is not
 * a minute bucket. Probed on `cat:cs.CL`, 2020-01-16, against a paper submitted
 * at exactly `03:39:00Z`: an upper bound of `…0339` includes it, and so does a
 * lower bound of `…0339`. A paper at `01:49:16Z` is excluded by an upper bound
 * of `…0149` and included by `…0150`.
 *
 * The consequence drives the encoding below: a day window ending at `…2359`
 * would silently drop everything submitted in that day's last 59 seconds, so
 * consecutive day windows would leave a gap. Ending instead at midnight of the
 * following day closes it. The residue is a single shared instant — a paper
 * submitted at exactly `00:00:00.000Z` falls in both adjacent windows — which
 * is unavoidable with an operator that is inclusive at both ends, and is the
 * strictly better trade against a recurring 59-second hole.
 */
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Lower sentinel for an open-ended window. arXiv opened in August 1991, but it
 * dates papers added later from other archives by their own submission: 34
 * carry one from before 1991 (live, 2026-12-15).
 */
export const SUBMITTED_DATE_FLOOR = '190001010000';

/**
 * Upper sentinel for an open-ended window. A fixed far-future instant rather
 * than "now", so an echoed query stays stable: replaying it days later still
 * names the same window.
 */
export const SUBMITTED_DATE_CEILING = '300001010000';

/**
 * True when `date` is a real UTC calendar date in `YYYY-MM-DD` form. `Date`
 * parsing rolls a nonexistent day forward (`2020-02-31` becomes March 2), so
 * the round-trip comparison is what rejects it. There is no year 0000, and
 * arXiv answers HTTP 500 to one, though `Date` accepts it.
 */
export function isCalendarDate(date: string): boolean {
  if (!DATE_PATTERN.test(date) || date.startsWith('0000')) return false;
  const parsed = new Date(`${date}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(date);
}

/**
 * The stamp lengths arXiv reads as a date, each measured live on 2026-12-15: a
 * year, then a month, a day, an hour and minute, and seconds. It ignores the
 * seconds of a 14-digit stamp, and answers an hour of `25` in a 10-digit one,
 * so neither is checked.
 */
const DATE_STAMP_LENGTHS: ReadonlySet<number> = new Set([4, 6, 8, 10, 11, 12, 14]);

/** Lengths that end partway through a month, day, or hour: arXiv answers HTTP 500 to any such stamp. */
const SPLIT_STAMP_LENGTHS: ReadonlySet<number> = new Set([5, 7, 9]);

/** Digits of a stamp arXiv compares: through the minute. */
const MINUTE_STAMP_LENGTH = 12;

/** A range bound's length as a stamp; 0 for one that is not all digits, such as an open `*`. */
const stampLength = (bound: string): number => (/^\d+$/.test(bound) ? bound.length : 0);

/**
 * Whether arXiv can read a range bound. False for one it answers with HTTP 500:
 * a bound that is not all digits (`*`, `2023-01-31`, `NOW`), a month, day, hour,
 * or minute that does not exist, or a length that splits one. A stamp of a
 * length not measured is not judged: it reads as true and is sent as written.
 */
export function isReadableStamp(stamp: string): boolean {
  const length = stampLength(stamp);
  if (length === 0 || SPLIT_STAMP_LENGTHS.has(length)) return false;
  if (!DATE_STAMP_LENGTHS.has(length)) return true;
  const month = stamp.slice(4, 6) || '01';
  const day = stamp.slice(6, 8) || '01';
  if (!isCalendarDate(`${stamp.slice(0, 4)}-${month}-${day}`)) return false;
  return (
    stamp.length < MINUTE_STAMP_LENGTH ||
    (stamp.slice(8, 10) <= '23' && stamp.slice(10, 12) <= '59')
  );
}

/**
 * Whether a range of two stamps arXiv reads starts after it ends, so that no
 * paper can fall in it. Each stamp covers a period: `[2023 TO 202301]` opens
 * with the year and closes with its January. Only the digits both stamps carry
 * are compared. Past the day, a 10- or 11-digit stamp compares only with one of
 * its own length, since arXiv does not read those digits as a 12-digit stamp's
 * hour.
 */
export function startsAfterEnd(from: string, to: string): boolean {
  const lengths = [stampLength(from), stampLength(to)];
  if (!lengths.every((length) => DATE_STAMP_LENGTHS.has(length))) return false;
  const comparable =
    from.length === to.length
      ? lengths
      : lengths.map((length) => (length === 10 || length === 11 ? 8 : length));
  const digits = Math.min(...comparable, MINUTE_STAMP_LENGTH);
  return from.slice(0, digits) > to.slice(0, digits);
}

/** The instant an inclusive window opens at: midnight UTC on `date`. */
function windowLowerStamp(date: string): string {
  return `${date.replaceAll('-', '')}0000`;
}

/**
 * The instant an inclusive window closes at: midnight UTC on the day AFTER
 * `date`, or the ceiling when that is later, since the day after `9999-12-31`
 * has no four-digit year. See the note above — a same-day `2359` bound loses
 * the day's final 59 seconds.
 */
function windowUpperStamp(date: string): string {
  if (date >= stampToIso(SUBMITTED_DATE_CEILING).slice(0, 10)) return SUBMITTED_DATE_CEILING;
  const next = new Date(`${date}T00:00:00.000Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return `${next.toISOString().slice(0, 10).replaceAll('-', '')}0000`;
}

/**
 * The `submittedDate:[…]` clause for an inclusive `YYYY-MM-DD` window, or
 * `undefined` when neither bound is set. An omitted bound becomes the matching
 * sentinel — arXiv requires both endpoints. A window wholly outside the
 * sentinels would then end before it starts, which a replay of the clause as a
 * query refuses, so it closes on the instant of the bound the caller gave: like
 * the window asked for, that holds no paper.
 */
export function submittedDateClause(from?: string, to?: string): string | undefined {
  if (!from && !to) return;
  const lower = from ? windowLowerStamp(from) : SUBMITTED_DATE_FLOOR;
  const upper = to ? windowUpperStamp(to) : SUBMITTED_DATE_CEILING;
  if (lower <= upper) return `submittedDate:[${lower} TO ${upper}]`;
  const instant = from ? lower : upper;
  return `submittedDate:[${instant} TO ${instant}]`;
}

/**
 * The same window as ISO 8601 bounds on the mirror's `published` column — the
 * twin of {@link submittedDateClause}, built from the same stamps so both paths
 * cut at the identical instant. Compared with `>=` / `<=`, matching arXiv's
 * inclusive endpoints.
 */
export function submittedDateBounds(from?: string, to?: string): { from?: string; to?: string } {
  return {
    ...(from !== undefined && { from: stampToIso(windowLowerStamp(from)) }),
    ...(to !== undefined && { to: stampToIso(windowUpperStamp(to)) }),
  };
}

/**
 * The ISO 8601 instant a `YYYYMMDDHHMM` stamp names. Both ends of an arXiv range
 * are inclusive of exactly this instant, so one conversion serves both bounds.
 * The mirror stores `published` in this normalized form, making lexicographic
 * comparison chronological.
 */
export function stampToIso(stamp: string): string {
  return `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(8, 10)}:${stamp.slice(10, 12)}:00.000Z`;
}

/**
 * An ISO 8601 instant as the arXiv API writes one, `YYYY-MM-DDTHH:MM:SSZ`. The
 * mirror stores `toISOString()` output (`.000Z`), which its date-window bounds
 * compare against; arXiv's dates carry whole seconds, so only the empty
 * fraction goes.
 */
export const apiInstant = (stored: string): string => stored.replace(/\.000Z$/, 'Z');

/**
 * Narrow an inclusive bound pair to the tighter of two. ISO 8601 timestamps in
 * the mirror's normalized form sort lexicographically, so string comparison is
 * chronological. Used when a window arrives from both the `submitted_*` inputs
 * and a `submittedDate:` operand inside the query — the result honors both.
 */
export function intersectBounds(
  a: { from?: string; to?: string },
  b: { from?: string; to?: string },
): { from?: string; to?: string } {
  const from = [a.from, b.from]
    .filter((v) => v !== undefined)
    .sort()
    .at(-1);
  const to = [a.to, b.to]
    .filter((v) => v !== undefined)
    .sort()
    .at(0);
  return { ...(from !== undefined && { from }), ...(to !== undefined && { to }) };
}
