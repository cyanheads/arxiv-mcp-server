/**
 * @fileoverview Tests for the submitted-date window helpers (issue #27) — the
 * seam where a live `submittedDate:[…]` clause and the mirror's ISO `published`
 * bounds have to describe the identical instant.
 * @module services/arxiv/date-window.test
 */

import { describe, expect, it } from 'vitest';
import {
  intersectBounds,
  isCalendarDate,
  isReadableStamp,
  SUBMITTED_DATE_CEILING,
  SUBMITTED_DATE_FLOOR,
  stampToIso,
  startsAfterEnd,
  submittedDateBounds,
  submittedDateClause,
} from '@/services/arxiv/date-window.js';

describe('isCalendarDate', () => {
  it('accepts real UTC calendar dates', () => {
    expect(isCalendarDate('2024-01-01')).toBe(true);
    expect(isCalendarDate('2024-02-29')).toBe(true); // leap year
  });

  it('rejects a day that does not exist in that month', () => {
    // Date parsing rolls these forward instead of failing, so a plain regex
    // check would let them through and arXiv would match nothing.
    expect(isCalendarDate('2020-02-31')).toBe(false);
    expect(isCalendarDate('2021-02-29')).toBe(false);
    expect(isCalendarDate('2024-04-31')).toBe(false);
  });

  it('rejects anything that is not YYYY-MM-DD', () => {
    for (const value of ['2024-1-1', '20240101', '01/01/2024', '', 'yesterday', '2024-13-01']) {
      expect(isCalendarDate(value)).toBe(false);
    }
  });

  it('rejects the year 0000, which arXiv answers with HTTP 500 (#132)', () => {
    expect(isCalendarDate('0000-01-01')).toBe(false);
    expect(isCalendarDate('0001-01-01')).toBe(true);
    expect(isCalendarDate('9999-12-31')).toBe(true);
  });
});

// Issue #132. arXiv answers HTTP 500 to a range holding an unreadable stamp and
// HTTP 200 to a readable one; each length and part was measured live on 2026-12-15.
describe('isReadableStamp', () => {
  it.each([
    ['a month', ['202313', '202300', '2023130100', '202313010000', '20231301000000']],
    ['a day', ['20230230', '20230100', '2023022900', '20230230000', '202302300000']],
    ['a day in a 14-digit stamp', ['20230230000000']],
    ['February 29 outside a leap year', ['20230229', '190002290000']],
    ['an hour', ['202301012400', '202301012500', '202301019900', '20230101240000']],
    ['a minute', ['202301010060', '202301010061', '20230101006000']],
    ['a year', ['0000', '000001010000']],
    ['a length that splits a month, day, or hour', ['20231', '2023011', '202301010']],
  ])('refuses %s that does not exist', (_part, stamps) => {
    for (const stamp of stamps) expect(isReadableStamp(stamp), stamp).toBe(false);
  });

  it.each([
    ['every length arXiv reads', ['2023', '202312', '20230131', '2023013123', '20230131235']],
    ['a minute and seconds', ['202301312359', '20230131235959']],
    ['February 29 in a leap year', ['20240229', '200002290000']],
    ['an hour arXiv ignores', ['2023010124', '2023010125']],
    ['seconds arXiv ignores', ['20230101000061']],
    ['the window sentinels', [SUBMITTED_DATE_FLOOR, '199101010000', SUBMITTED_DATE_CEILING]],
    ['a length not measured, sent as written', ['1', '202', '2023023000000', '2023023000000000']],
  ])('reads %s', (_part, stamps) => {
    for (const stamp of stamps) expect(isReadableStamp(stamp), stamp).toBe(true);
  });

  it('refuses a bound that is not all digits, an open end included', () => {
    for (const bound of ['*', '2023-01-31', '2023-01-31T00:00:00Z', 'NOW', '202301010000*']) {
      expect(isReadableStamp(bound), bound).toBe(false);
    }
  });
});

describe('startsAfterEnd', () => {
  it.each([
    ['202312310000', '202301010000'],
    ['202301010001', '202301010000'],
    ['20230102', '20230101'],
    ['2024', '2023'],
    ['2024', '202312'],
    ['202302', '202301312359'],
    ['20230201000000', '202301'],
    ['2023010323', '2023010300'],
    ['2023010300', '20230102'],
  ])('is true for [%s TO %s]', (from, to) => {
    expect(startsAfterEnd(from, to)).toBe(true);
  });

  it.each([
    ['202301010000', '202301010000'],
    ['2023', '2023'],
    // One stamp's period holds the other.
    ['2023', '202301'],
    ['202306', '2023'],
    ['202301312359', '20230131'],
    ['202306150000', '2023'],
    // arXiv ignores the seconds, so both bounds are 03:39 and match a paper
    // submitted in that minute.
    ['20200116033930', '20200116033910'],
    // It does not read the digits after the day here as a 12-digit hour.
    ['2023010323', '202301030100'],
    ['202301030100', '2023010300'],
    // A length not measured, or a bound that is no stamp, is never judged.
    ['2024010100000', '2023010100000'],
    ['2024-01-01', '2023-01-01'],
    ['202401010000', '*'],
  ])('is false for [%s TO %s]', (from, to) => {
    expect(startsAfterEnd(from, to)).toBe(false);
  });
});

describe('submittedDateClause', () => {
  it('is absent when neither bound is set', () => {
    expect(submittedDateClause(undefined, undefined)).toBeUndefined();
    expect(submittedDateClause('', '')).toBeUndefined();
  });

  it('closes at midnight of the day AFTER the upper bound', () => {
    // A same-day `…2359` bound would drop everything submitted in that day's
    // final 59 seconds: arXiv compares the bound against the full-precision
    // submission timestamp, not a minute bucket.
    expect(submittedDateClause('2020-01-01', '2020-01-31')).toBe(
      'submittedDate:[202001010000 TO 202002010000]',
    );
  });

  it('rolls the upper bound across a month and a year end', () => {
    expect(submittedDateClause('2024-02-28', '2024-02-29')).toContain('TO 202403010000]');
    expect(submittedDateClause('2023-12-31', '2023-12-31')).toContain('TO 202401010000]');
  });

  it('substitutes a sentinel for an omitted bound', () => {
    expect(submittedDateClause('2020-01-01', undefined)).toBe(
      `submittedDate:[202001010000 TO ${SUBMITTED_DATE_CEILING}]`,
    );
    expect(submittedDateClause(undefined, '2020-01-31')).toBe(
      `submittedDate:[${SUBMITTED_DATE_FLOOR} TO 202002010000]`,
    );
  });

  it('opens an omitted lower bound before the 34 papers arXiv dates before 1991 (#132)', () => {
    expect(submittedDateClause(undefined, '1990-12-31')).toBe(
      'submittedDate:[190001010000 TO 199101010000]',
    );
  });

  it('closes at the ceiling for an upper bound past it (#132)', () => {
    const open = 'submittedDate:[202401010000 TO 300001010000]';
    for (const to of ['2999-12-31', '3000-01-01', '9998-12-31', '9999-12-31']) {
      expect(submittedDateClause('2024-01-01', to), to).toBe(open);
    }
    expect(submittedDateClause('2024-01-01', '2999-12-30')).toBe(
      'submittedDate:[202401010000 TO 299912310000]',
    );
  });

  it('never ends before it starts, wholly outside the sentinels included (#132)', () => {
    expect(submittedDateClause(undefined, '1850-01-01')).toBe(
      'submittedDate:[185001020000 TO 185001020000]',
    );
    expect(submittedDateClause('3500-01-01', undefined)).toBe(
      'submittedDate:[350001010000 TO 350001010000]',
    );
    expect(submittedDateClause('3500-01-01', '9999-12-31')).toBe(
      'submittedDate:[350001010000 TO 350001010000]',
    );
  });

  it('leaves adjacent windows meeting at one shared instant, never a gap', () => {
    const first = submittedDateClause('2024-01-01', '2024-01-15');
    const second = submittedDateClause('2024-01-16', '2024-01-31');
    expect(first).toContain('TO 202401160000]');
    expect(second).toContain('[202401160000 ');
  });
});

describe('submittedDateBounds', () => {
  it('cuts at the same instants the live clause names', () => {
    const clause = submittedDateClause('2020-01-01', '2020-01-31');
    const bounds = submittedDateBounds('2020-01-01', '2020-01-31');
    const [lower, upper] = /\[(\d{12}) TO (\d{12})\]/.exec(clause ?? '')?.slice(1) ?? [];

    expect(bounds.from).toBe(stampToIso(lower ?? ''));
    expect(bounds.to).toBe(stampToIso(upper ?? ''));
    expect(bounds.from).toBe('2020-01-01T00:00:00.000Z');
    expect(bounds.to).toBe('2020-02-01T00:00:00.000Z');
  });

  it('omits a bound the caller did not set, rather than inventing one', () => {
    expect(submittedDateBounds('2020-01-01', undefined)).toEqual({
      from: '2020-01-01T00:00:00.000Z',
    });
    expect(submittedDateBounds(undefined, undefined)).toEqual({});
  });

  it('closes at the ceiling for an upper bound past it (#132)', () => {
    expect(submittedDateBounds('2024-01-01', '9999-12-31')).toEqual({
      from: '2024-01-01T00:00:00.000Z',
      to: '3000-01-01T00:00:00.000Z',
    });
  });
});

describe('stampToIso', () => {
  it('names the instant a stamp opens at — the same instant either bound means', () => {
    expect(stampToIso('202001010000')).toBe('2020-01-01T00:00:00.000Z');
    expect(stampToIso('202001312359')).toBe('2020-01-31T23:59:00.000Z');
  });

  it('sorts lexicographically in chronological order', () => {
    const sorted = ['202002010000', '199101010000', '202001010000'].map(stampToIso).sort();
    expect(sorted).toEqual([
      '1991-01-01T00:00:00.000Z',
      '2020-01-01T00:00:00.000Z',
      '2020-02-01T00:00:00.000Z',
    ]);
  });
});

describe('intersectBounds', () => {
  it('keeps the tighter end from each side', () => {
    expect(
      intersectBounds(
        { from: '2020-01-01T00:00:00.000Z', to: '2020-04-01T00:00:00.000Z' },
        { from: '2020-02-01T00:00:00.000Z', to: '2020-06-01T00:00:00.000Z' },
      ),
    ).toEqual({ from: '2020-02-01T00:00:00.000Z', to: '2020-04-01T00:00:00.000Z' });
  });

  it('carries a bound only one side supplied', () => {
    expect(intersectBounds({}, { to: '2020-04-01T00:00:00.000Z' })).toEqual({
      to: '2020-04-01T00:00:00.000Z',
    });
    expect(intersectBounds({ from: '2020-01-01T00:00:00.000Z' }, {})).toEqual({
      from: '2020-01-01T00:00:00.000Z',
    });
  });

  it('reports no window when neither side has one', () => {
    expect(intersectBounds({}, {})).toEqual({});
  });
});
