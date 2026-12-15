/**
 * @fileoverview Tests for normalizePaperId — the shared arXiv ID parser (issue #41).
 * @module services/arxiv/paper-id.test
 */

import { createMockContext, type MockContextLogger } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { normalizePaperId, paperIdForms, paperIdFromInput } from '@/services/arxiv/paper-id.js';
import { type RecordedMetrics, recordMetrics } from '../../helpers/recorded-metrics.js';

describe('normalizePaperId', () => {
  it('returns canonical IDs unchanged', () => {
    for (const id of [
      '0704.0001',
      '0704.0001v1',
      '1706.03762',
      '1706.03762v7',
      '2401.12345',
      '2412.99999',
      'hep-th/9901001',
      'hep-th/9901001v1',
      'math/0309136',
      'math/0309136v1',
      'cs/0001001',
      'cond-mat/0501001',
      'q-bio/0401001',
    ]) {
      expect(normalizePaperId(id), id).toBe(id);
    }
  });

  it('takes the sequence width the era fixes: 4 digits for 0704–1412, 5 from 1501', () => {
    expect(normalizePaperId('1412.9999')).toBe('1412.9999');
    expect(normalizePaperId('1501.00001')).toBe('1501.00001');
    for (const raw of [
      '1412.09999',
      '1501.0001',
      '1706.0376',
      '0703.0001',
      '0703.12345',
      '1201.00001',
    ]) {
      expect(normalizePaperId(raw), raw).toBeUndefined();
    }
  });

  it('rejects a YYMM whose month cannot exist, new-style and old-style alike (#98)', () => {
    for (const id of ['2401.00001', '2412.00001', '0912.0001', 'hep-th/9912001', 'math/0701001']) {
      expect(normalizePaperId(id), id).toBe(id);
    }
    for (const raw of [
      '9999.99999',
      '2400.00001',
      '2413.00001',
      '1700.12345',
      '0800.0001',
      'arXiv:2400.00001v2',
      'https://arxiv.org/abs/2413.00001',
      'hep-th/9900001',
      'hep-th/9913001',
      'math.GT/0300136',
      'cond-mat/0599001v2',
    ]) {
      expect(normalizePaperId(raw), raw).toBeUndefined();
    }
  });

  it('counts versions from v1 with no leading zero, in every spelling (#135)', () => {
    for (const id of ['1706.03762v1', '1706.03762v10', '1706.03762v100', 'hep-th/9901001v3']) {
      expect(normalizePaperId(id), id).toBe(id);
    }
    for (const raw of [
      '1706.03762v0',
      '1706.03762v00',
      '1706.03762v01',
      '1706.03762v007',
      '1706.03762V0',
      'hep-th/9901001v0',
      'math.GT/0309136v01',
      'arXiv:1706.03762v0',
      'https://arxiv.org/abs/1706.03762v0',
      'https://arxiv.org/pdf/1706.03762v01.pdf',
      'https://ar5iv.labs.arxiv.org/html/1706.03762v0',
      '10.48550/arXiv.1706.03762v0',
    ]) {
      expect(normalizePaperId(raw), raw).toBeUndefined();
    }
  });

  it('rejects a sequence number of zeros alone, in every spelling (#135)', () => {
    for (const id of [
      '2401.00001',
      '2401.10000',
      '0704.0001',
      '0704.1000',
      'hep-th/9901100',
      'cs/0001001v1',
    ]) {
      expect(normalizePaperId(id), id).toBe(id);
    }
    for (const raw of [
      '2401.00000',
      '2401.00000v1',
      '0704.0000',
      'hep-th/9901000',
      'hep-th/9901000v2',
      'math.GT/0309000',
      'arXiv: 2401.00000',
      'https://arxiv.org/abs/hep-th/9901000',
      'ar5iv.org/abs/2401.00000',
      '10.48550/arXiv.2401.00000',
      'https://doi.org/10.48550/arXiv.hep-th/9901000',
    ]) {
      expect(normalizePaperId(raw), raw).toBeUndefined();
    }
  });

  it('trims surrounding whitespace', () => {
    expect(normalizePaperId(' \t1706.03762v7\n')).toBe('1706.03762v7');
  });

  it('strips an arXiv: prefix in any case, with or without a space after the colon', () => {
    expect(normalizePaperId('arXiv:1706.03762')).toBe('1706.03762');
    expect(normalizePaperId('ARXIV:1706.03762')).toBe('1706.03762');
    expect(normalizePaperId('arXiv: 1706.03762')).toBe('1706.03762');
    expect(normalizePaperId('arxiv:hep-th/9901001')).toBe('hep-th/9901001');
    expect(normalizePaperId('arXiv:2401.12345v2')).toBe('2401.12345v2');
  });

  it('strips an arXiv prefix set off by whitespace instead of a colon (#141)', () => {
    for (const [raw, id] of [
      ['arXiv 1706.03762', '1706.03762'],
      ['arxiv 1706.03762v7', '1706.03762v7'],
      ['ARXIV \t1706.03762', '1706.03762'],
      ['arXiv hep-th/9901001', 'hep-th/9901001'],
      ['arXiv math.GT/0309136v1', 'math/0309136v1'],
    ] as const) {
      expect(normalizePaperId(raw), raw).toBe(id);
    }
    for (const raw of [
      'arXiv1706.03762',
      'biorxiv 1706.03762',
      'arXiv arXiv 1706.03762',
      'arXiv https://arxiv.org/abs/1706.03762',
      'arXiv 10.48550/arXiv.1706.03762',
      'arXiv 1706 03762',
      'arXiv ',
    ]) {
      expect(normalizePaperId(raw), raw).toBeUndefined();
    }
  });

  // The documented examples, https://info.arxiv.org/help/arxiv_identifier_for_services.html
  // and arxiv_identifier.html, then the abs page, the PDF margin stamp, and the HTML page.
  it.each([
    ['arXiv:hep-th/9901001v2 10 May 1999', 'hep-th/9901001v2'],
    ['arXiv:gr-qc/0606006v1 6 Jun 2006', 'gr-qc/0606006v1'],
    ['arXiv:math/9901001v1 [math.GT] 1 Jan 1999', 'math/9901001v1'],
    ['arXiv:cs/0001002v1 [cs.AR] 2 Jan 2000', 'cs/0001002v1'],
    ['arXiv:nlin/0201003v1 [nlin.AO] 3 Jan 2002', 'nlin/0201003v1'],
    ['arXiv:q-bio/0401004v1 [q-bio.BM] 4 Jan 2004', 'q-bio/0401004v1'],
    ['arXiv:cond-mat/9901001v1 [cond-mat.supr-con] 1 Jan 1999', 'cond-mat/9901001v1'],
    ['arXiv:physics/9901001v1 [physics.optics] 1 Jan 1999', 'physics/9901001v1'],
    ['arXiv:0706.0001v1 [cond-mat.soft] 1 Jun 2007', '0706.0001v1'],
    ['arXiv:0706.0002v3 [astro-ph] 15 Mar 2008', '0706.0002v3'],
    ['arXiv:1501.00001v1 [hep-th] 1 Jan 2015', '1501.00001v1'],
    ['arXiv:0706.0001v1 [q-bio.CB] 1 Jun 2007', '0706.0001v1'],
    ['arXiv:1706.03762 [cs.CL]', '1706.03762'],
    ['arXiv:1706.03762v7  [cs.CL]  2 Aug 2023', '1706.03762v7'],
    ['arXiv:1706.03762v7 [cs.CL] 02 Aug 2023', '1706.03762v7'],
  ])('reads arXiv’s citation "%s" as %s (#141)', (raw, id) => {
    expect(normalizePaperId(raw)).toBe(id);
  });

  it('reads a class or date after a bare ID and after either prefix, in any case (#141)', () => {
    for (const [raw, id] of [
      ['1706.03762v7 [cs.CL] 2 Aug 2023', '1706.03762v7'],
      ['1706.03762 [cs.CL]', '1706.03762'],
      ['arXiv 1706.03762 [cs.CL]', '1706.03762'],
      ['arxiv:1706.03762V7 [CS.cl] 31 DEC 2023', '1706.03762v7'],
      // An archive since merged into another still heads its own papers' citations.
      ['arXiv:alg-geom/9701001v1 [alg-geom] 3 Jan 1997', 'alg-geom/9701001v1'],
    ] as const) {
      expect(normalizePaperId(raw), raw).toBe(id);
    }
  });

  it('rejects any other text after an ID, and a class or date after a URL or DOI (#141)', () => {
    for (const raw of [
      'arXiv:1706.03762 attention',
      'arXiv:1706.03762 [cs.CL] attention',
      'arXiv:1706.03762 [cs.ZZ]',
      'arXiv:1706.03762 [cs.*]',
      'arXiv:1706.03762 [12]',
      'arXiv:1706.03762 []',
      'arXiv:1706.03762 [pdf]',
      'arXiv:1706.03762 cs.CL',
      'arXiv:1706.03762 (cs.CL)',
      'arXiv:1706.03762[cs.CL]',
      'arXiv:1706.03762 [cs.CL] [cs.LG]',
      'arXiv:1706.03762 2 Aug 2023 [cs.CL]',
      'arXiv:1706.03762 2023',
      'arXiv:1706.03762 Aug 2023',
      'arXiv:1706.03762 0 Aug 2023',
      'arXiv:1706.03762 32 Aug 2023',
      'arXiv:1706.03762 2 Foo 2023',
      'arXiv:1706.03762 2 August 2023',
      'arXiv:1706.03762 2 Aug 23',
      'arXiv:1706.03762, 2 Aug 2023',
      'arXiv:1706.03762 2401.12345',
      'arXiv:[cs.CL]',
      'https://arxiv.org/abs/1706.03762 [cs.CL]',
      'https://arxiv.org/pdf/1706.03762v7 2 Aug 2023',
      'https://ar5iv.labs.arxiv.org/html/1706.03762 [cs.CL]',
      '10.48550/arXiv.1706.03762 [cs.CL]',
      'https://doi.org/10.48550/arXiv.1706.03762 2 Aug 2023',
    ]) {
      expect(normalizePaperId(raw), raw).toBeUndefined();
    }
  });

  it('lowercases the archive and the version marker', () => {
    expect(normalizePaperId('HEP-TH/9901001')).toBe('hep-th/9901001');
    expect(normalizePaperId('HEP-TH/9901001V2')).toBe('hep-th/9901001v2');
    expect(normalizePaperId('1706.03762V7')).toBe('1706.03762v7');
  });

  it('drops an old-style subject class', () => {
    expect(normalizePaperId('math.GT/0309136')).toBe('math/0309136');
    expect(normalizePaperId('cs.AI/0001001v1')).toBe('cs/0001001v1');
    expect(normalizePaperId('arXiv:nlin.CD/0001001')).toBe('nlin/0001001');
  });

  it('extracts the ID from arxiv.org abs, pdf, and html URLs', () => {
    expect(normalizePaperId('https://arxiv.org/abs/1706.03762')).toBe('1706.03762');
    expect(normalizePaperId('https://arxiv.org/pdf/1706.03762v7.pdf')).toBe('1706.03762v7');
    expect(normalizePaperId('https://arxiv.org/pdf/1706.03762v7')).toBe('1706.03762v7');
    expect(normalizePaperId('https://arxiv.org/html/2401.12345v2')).toBe('2401.12345v2');
    expect(normalizePaperId('http://arxiv.org/abs/hep-th/9901001v3')).toBe('hep-th/9901001v3');
    expect(normalizePaperId('https://www.arxiv.org/abs/1706.03762')).toBe('1706.03762');
    expect(normalizePaperId('https://export.arxiv.org/abs/math.GT/0309136')).toBe('math/0309136');
    expect(normalizePaperId('HTTPS://ARXIV.ORG/PDF/1706.03762.PDF')).toBe('1706.03762');
  });

  it('reads an arxiv.org URL past a trailing slash, query, or fragment, scheme optional', () => {
    expect(normalizePaperId('https://arxiv.org/abs/2401.12345?context=cs.LG')).toBe('2401.12345');
    expect(normalizePaperId('https://arxiv.org/html/2401.12345v2#S3')).toBe('2401.12345v2');
    expect(normalizePaperId('https://arxiv.org/html/2401.12345v2/')).toBe('2401.12345v2');
    expect(normalizePaperId('https://arxiv.org/pdf/2401.12345v2.pdf#page=3')).toBe('2401.12345v2');
    expect(normalizePaperId('arxiv.org/abs/hep-th/9901001')).toBe('hep-th/9901001');
  });

  it('accepts only the archives that issued old-style IDs', () => {
    // arXiv answers HTTP 400 for a whole id_list holding an unknown archive.
    for (const raw of ['hepth/9901001', 'astroph/0603449', 'xx-yy/9901001', 'stat/0701001']) {
      expect(normalizePaperId(raw), raw).toBeUndefined();
    }
    for (const id of ['acc-phys/9411001', 'solv-int/9901001', 'q-alg/9701001', 'nlin/0001001']) {
      expect(normalizePaperId(id), id).toBe(id);
    }
  });

  it('rejects anything that is not an arXiv ID', () => {
    for (const raw of [
      'biorxiv:10.64898/2026.07.22.740050',
      '1706.03762v7 | cs.CL',
      'https://example.org/abs/1706.03762',
      'https://arxiv.org/list/1706.03762',
      'https://arxiv.org/abs/1706.03762.pdf',
      'https://arxiv.org/abs/1706.03762//',
      'arXiv:https://arxiv.org/abs/1706.03762',
      '1706.0376',
      '1706.037621',
      '170.03762',
      '1706.03762v',
      '1706.03762.pdf',
      'hep-th/990100',
      'hep-th-ex/9901001',
      'math.GTX/0309136',
      '../../../etc/passwd',
      '10.1234/abcd',
      'arXiv:',
      '',
    ]) {
      expect(normalizePaperId(raw), JSON.stringify(raw)).toBeUndefined();
    }
  });

  // A 100-ID id_list request carries every version suffix whole (#120).
  it('takes a version of up to three digits and rejects a longer one', () => {
    for (const id of ['1706.03762v999', 'hep-th/9901001v999', '1706.03762v10']) {
      expect(normalizePaperId(id), id).toBe(id);
    }
    for (const raw of [
      '1706.03762v1000',
      'hep-th/9901001v1000',
      `1706.03762v${'7'.repeat(1_000)}`,
      `https://arxiv.org/abs/1706.03762v${'7'.repeat(1_000)}`,
    ]) {
      expect(normalizePaperId(raw), raw.slice(0, 40)).toBeUndefined();
    }
  });
});

describe('normalizePaperId — arXiv DOIs and ar5iv URLs (#122)', () => {
  it('reads an arXiv DOI, bare, prefixed doi:, or as a doi.org link, in any case', () => {
    for (const [raw, id] of [
      ['10.48550/arXiv.1706.03762', '1706.03762'],
      ['10.48550/ARXIV.1706.03762', '1706.03762'],
      ['10.48550/arxiv.1706.03762', '1706.03762'],
      ['doi:10.48550/arXiv.1706.03762', '1706.03762'],
      ['DOI: 10.48550/arxiv.1706.03762', '1706.03762'],
      ['https://doi.org/10.48550/arXiv.1706.03762', '1706.03762'],
      ['http://dx.doi.org/10.48550/arXiv.1706.03762', '1706.03762'],
      ['doi.org/10.48550/arXiv.1706.03762', '1706.03762'],
      [' https://doi.org/10.48550/arXiv.2401.12345\n', '2401.12345'],
      ['https://doi.org/10.48550/arXiv.hep-th/9901001', 'hep-th/9901001'],
      ['HTTPS://DX.DOI.ORG/10.48550/ARXIV.HEP-TH/9901001', 'hep-th/9901001'],
    ]) {
      expect(normalizePaperId(raw as string), raw).toBe(id);
    }
  });

  // DataCite registers unversioned IDs only: doi.org answers 404 for a version.
  it('rejects a versioned DOI, a DOI holding no arXiv ID, and any other DOI', () => {
    for (const raw of [
      '10.48550/arXiv.1706.03762v7',
      '10.48550/arXiv.1706.03762V7',
      'https://doi.org/10.48550/arXiv.hep-th/9901001v1',
      '10.48550/arXiv.2400.00001',
      '10.48550/arXiv.1706.0376',
      '10.48550/arXiv.hepth/9901001',
      '10.48550/arXiv.',
      '10.48550/1706.03762',
      '10.5281/zenodo.123',
      'doi:',
      'https://doi.org/10.48550/arXiv.1706.03762?x=1',
      'https://doi.org/10.48550/arXiv.1706.03762#x',
      'https://example.org/10.48550/arXiv.1706.03762',
      'arXiv:10.48550/arXiv.1706.03762',
    ]) {
      expect(normalizePaperId(raw), raw).toBeUndefined();
    }
  });

  it('reads an ar5iv html or abs URL past a trailing slash, query, or fragment, keeping a version', () => {
    for (const [raw, id] of [
      ['https://ar5iv.labs.arxiv.org/html/1706.03762', '1706.03762'],
      ['ar5iv.labs.arxiv.org/html/hep-th/9901001/', 'hep-th/9901001'],
      ['ar5iv.org/abs/1706.03762', '1706.03762'],
      ['https://ar5iv.org/html/1706.03762#S3', '1706.03762'],
      ['http://ar5iv.labs.arxiv.org/abs/1706.03762?context=cs', '1706.03762'],
      ['ar5iv.labs.arxiv.org/html/1706.03762v5', '1706.03762v5'],
      ['HTTPS://AR5IV.LABS.ARXIV.ORG/HTML/1706.03762V5', '1706.03762v5'],
      ['https://ar5iv.labs.arxiv.org/html/math.GT/0309136', 'math/0309136'],
    ]) {
      expect(normalizePaperId(raw as string), raw).toBe(id);
    }
  });

  it('rejects another ar5iv path or host, and an ar5iv URL holding no arXiv ID', () => {
    for (const raw of [
      'https://ar5iv.labs.arxiv.org/pdf/1706.03762',
      'https://ar5iv.labs.arxiv.org/1706.03762',
      'https://www.ar5iv.org/html/1706.03762',
      'https://example.org/html/1706.03762',
      'https://ar5iv.labs.arxiv.org/html/1706.03762//',
      'https://ar5iv.labs.arxiv.org/html/1706.03762.pdf',
      'ar5iv.org/html/2400.00001',
      'arXiv:ar5iv.org/html/1706.03762',
    ]) {
      expect(normalizePaperId(raw), raw).toBeUndefined();
    }
  });
});

describe('paperIdFromInput — the ARXIV_ACCEPT_DOI_AND_AR5IV_IDS switch (#122)', () => {
  /** The counter every DOI or ar5iv input adds 1 to. */
  const COUNTER = 'arxiv.paper_id.doi_or_ar5iv';
  let metrics: RecordedMetrics;

  beforeEach(() => {
    metrics = recordMetrics();
  });

  afterEach(() => {
    metrics.restore();
    vi.unstubAllEnvs();
    resetServerConfig();
  });

  /** Read `raw` through the helper; return the ID and the info lines it logged. */
  function read(raw: string) {
    const ctx = createMockContext();
    const id = paperIdFromInput(raw, ctx);
    return { id, logged: (ctx.log as MockContextLogger).calls };
  }

  it('reads each DOI or ar5iv input with one info line and one count of its form', () => {
    expect(read('https://doi.org/10.48550/arXiv.1706.03762')).toEqual({
      id: '1706.03762',
      logged: [
        {
          level: 'info',
          msg: 'Paper ID read from an arXiv DOI or ar5iv URL',
          data: {
            form: 'doi',
            input: 'https://doi.org/10.48550/arXiv.1706.03762',
            paperId: '1706.03762',
          },
        },
      ],
    });
    expect(read('ar5iv.org/abs/hep-th/9901001v2')).toEqual({
      id: 'hep-th/9901001v2',
      logged: [
        {
          level: 'info',
          msg: 'Paper ID read from an arXiv DOI or ar5iv URL',
          data: {
            form: 'ar5iv',
            input: 'ar5iv.org/abs/hep-th/9901001v2',
            paperId: 'hep-th/9901001v2',
          },
        },
      ],
    });
    expect(read('10.48550/arXiv.1706.03762').id).toBe('1706.03762');
    expect(metrics.adds(COUNTER)).toEqual([
      { value: 1, attributes: { form: 'doi' } },
      { value: 1, attributes: { form: 'ar5iv' } },
      { value: 1, attributes: { form: 'doi' } },
    ]);
  });

  it('neither logs nor counts a bare ID, an arXiv: prefix, an arxiv.org URL, or a non-ID', () => {
    expect(read('https://doi.org/10.48550/arXiv.1706.03762').logged).toHaveLength(1);
    expect(metrics.adds(COUNTER)).toHaveLength(1);
    for (const [raw, id] of [
      ['1706.03762v7', '1706.03762v7'],
      ['arXiv:1706.03762', '1706.03762'],
      ['https://arxiv.org/abs/1706.03762', '1706.03762'],
      ['10.48550/arXiv.1706.03762v7', undefined],
      ['not an id', undefined],
    ] as const) {
      expect(read(raw), raw).toEqual({ id, logged: [] });
    }
    expect(metrics.adds(COUNTER)).toHaveLength(1);
  });

  it('names the DOI and ar5iv forms in the form list while on', () => {
    const forms = paperIdForms();
    expect(forms).toContain('"10.48550/arXiv.2401.12345"');
    expect(forms).toContain('ar5iv.labs.arxiv.org');
    expect(forms).toContain('"hep-th/9901001"');
  });

  it('reads neither form, logs and counts nothing, and lists neither form when off', () => {
    expect(read('10.48550/arXiv.1706.03762').id).toBe('1706.03762');
    expect(metrics.adds(COUNTER)).toHaveLength(1);
    vi.stubEnv('ARXIV_ACCEPT_DOI_AND_AR5IV_IDS', 'false');
    resetServerConfig();
    expect(read('1706.03762')).toEqual({ id: '1706.03762', logged: [] });
    for (const raw of [
      '10.48550/arXiv.1706.03762',
      'https://doi.org/10.48550/arXiv.hep-th/9901001',
      'https://ar5iv.labs.arxiv.org/html/1706.03762',
      'ar5iv.org/abs/1706.03762',
    ]) {
      expect(read(raw), raw).toEqual({ id: undefined, logged: [] });
    }
    expect(metrics.adds(COUNTER)).toHaveLength(1);
    const forms = paperIdForms();
    expect(forms).toContain('"hep-th/9901001"');
    expect(forms).not.toContain('10.48550');
    expect(forms).not.toContain('ar5iv');
    expect(forms).not.toContain('DOI');
  });
});

/**
 * Per-call thread CPU of `fn`, in ms: the fastest of three samples, each
 * repeating `fn` until it has used ~20 ms of CPU.
 */
function cpuMs(fn: () => unknown): number {
  let best = Number.POSITIVE_INFINITY;
  for (let sample = 0; sample < 3; sample++) {
    const start = process.threadCpuUsage();
    let calls = 0;
    let usedMs = 0;
    do {
      fn();
      calls++;
      const used = process.threadCpuUsage(start);
      usedMs = (used.user + used.system) / 1000;
    } while (usedMs < 20);
    best = Math.min(best, usedMs / calls);
  }
  return best;
}

/**
 * Assert `normalizePaperId` stays linear on `make(size)` as `size` doubles from
 * 5k to 320k characters. Each size must meet an absolute CPU bound before the
 * next runs, so a superlinear cost fails at the first doubling it outgrows; the
 * full 64× span must cost under 256× (a quadratic costs ~4,096×).
 */
function expectLinear(make: (size: number) => string): void {
  const times: number[] = [];
  for (let size = 5_000; size <= 320_000; size *= 2) {
    const input = make(size);
    const ms = cpuMs(() => normalizePaperId(input));
    expect(ms, `${size} characters took ${ms.toFixed(3)} ms`).toBeLessThan(2 + size / 2_000);
    times.push(ms);
  }
  expect((times.at(-1) ?? 0) / (times[0] ?? 1)).toBeLessThan(256);
}

// The bound is thread CPU; the wall-clock timeout only has to outlast a loaded machine.
describe('normalizePaperId cost on caller-sized input', { timeout: 30_000 }, () => {
  it('keeps the old-style ID match linear in input length', () => {
    expectLinear((size) => 'a'.repeat(size));
    expectLinear((size) => `a-${'a'.repeat(size)}`);
  });

  it('keeps the pdf-URL suffix strip linear in input length', () => {
    expectLinear((size) => `https://arxiv.org/pdf/${'.pd'.repeat(Math.ceil(size / 3))}`);
  });

  it('keeps the arxiv.org URL match linear in input length', () => {
    expectLinear((size) => `https://arxiv.org/abs/${'a'.repeat(size)}\nx`);
  });

  it('keeps the trim and arXiv: prefix strip linear in input length', () => {
    expectLinear((size) => `arxiv:${' '.repeat(size)}x`);
  });

  it('keeps the citation match linear in input length (#141)', () => {
    expectLinear((size) => `arxiv${' '.repeat(size)}x y`);
    expectLinear((size) => `arxiv:1706.03762${' '.repeat(size)}x`);
    expectLinear((size) => `arxiv:1706.03762 [cs.CL]${' '.repeat(size)}x`);
    expectLinear((size) => `1706.03762 [${'a'.repeat(size)}`);
    expectLinear((size) => `1706.03762 [${'a.'.repeat(size / 2)}]`);
    expectLinear((size) => `1706.03762 2${' '.repeat(size)}x`);
    expectLinear((size) => '1 '.repeat(size / 2));
    expectLinear((size) => `${'[cs.CL] '.repeat(size / 8)}x`);
    // One long line ending in a break, and breaks throughout.
    expectLinear((size) => `arxiv:${'x'.repeat(size)}\ny`);
    expectLinear((size) => `1706.03762${'  \r\n'.repeat(size / 4)}x`);
  }, 0);

  it('keeps the all-zero sequence check linear in input length (#135)', () => {
    expectLinear((size) => `2401.${'0'.repeat(size)}`);
    expectLinear((size) => `1706.03762v${'1'.repeat(size)}`);
  }, 0);

  // #122: the doi: prefix, the DOI's ID part, and the ar5iv URL path, each as one
  // long line ending in a break and with breaks throughout.
  it('keeps the doi: prefix match linear in input length', () => {
    expectLinear((size) => `doi:${' '.repeat(size)}x\ny`);
    expectLinear((size) => `doi:${'  \r\n'.repeat(size / 4)}x`);
  });

  it('keeps the arXiv DOI match linear in the length of its ID part', () => {
    expectLinear((size) => `10.48550/arxiv.${'a'.repeat(size)}\ny`);
    expectLinear((size) => `https://doi.org/10.48550/arxiv.${'  \r\n'.repeat(size / 4)}x`);
  });

  it('keeps the ar5iv URL match linear in the length of its path', () => {
    expectLinear((size) => `https://ar5iv.labs.arxiv.org/html/${'a'.repeat(size)}\ny`);
    expectLinear((size) => `ar5iv.org/abs/${'a/  \r\n'.repeat(size / 6)}x`);
  });
});
