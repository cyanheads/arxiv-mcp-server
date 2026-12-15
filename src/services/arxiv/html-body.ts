/**
 * @fileoverview The cleaned body of an HTML render: cutting a LaTeXML page to its
 * article, telling a render from a failed or placeholder page, stripping
 * LaTeXML noise, resolving relative URLs, and building the heading outline.
 * Pure string functions, each linear in page length on any input (#52).
 * @module services/arxiv/html-body
 */

import type { OutlineEntry } from './types.js';

/**
 * Strip HTML boilerplate (head, site shell, nav chrome, site footer) so
 * truncation targets paper content. Tries to find the LaTeXML article element;
 * falls back to stripping just <head>.
 *
 * The article runs to the last `</article>`, tag kept: everything after it is
 * the site footer on both HTML rungs (build-log links, logos, error-reporting
 * instructions, scripts), while appendices and the bibliography sit inside it.
 * See issue #43.
 */
export function stripHtmlHead(html: string): string {
  // Best: find <article> which wraps the actual paper in arXiv/ar5iv HTML. An
  // opener counts once a `>` follows it: one literal search plus one `>`
  // lookup, linear in page length. See issue #52.
  const articleStart = html.search(/<article\b/i);
  if (articleStart !== -1 && html.indexOf('>', articleStart) !== -1) {
    const articleClose = html.lastIndexOf('</article>');
    return articleClose > articleStart
      ? html.slice(articleStart, articleClose + '</article>'.length)
      : html.slice(articleStart);
  }

  // Fallback: find LaTeXML page main content
  const ltxMain = html.match(/<div\s+class="ltx_page_main"/i);
  if (ltxMain) return html.slice(html.indexOf(ltxMain[0]));

  // Last resort: strip <head> and <body> tag
  const headEnd = html.indexOf('</head>');
  if (headEnd === -1) return html;
  let bodyStart = headEnd + '</head>'.length;
  const bodyTagMatch = html.slice(bodyStart, bodyStart + 200).match(/^\s*<body[^>]*>/i);
  if (bodyTagMatch) bodyStart += bodyTagMatch[0].length;
  return html.slice(bodyStart);
}

/** The notice LaTeXML leaves in a page whose conversion aborted. */
const CONVERSION_FAILURE_NOTICE = 'Conversion to HTML had a Fatal error';
/** An `ltx_ERROR` span and its text — the span ar5iv writes the notice into. */
const ERROR_SPAN = /<span class="ltx_ERROR\b[^"<>]*">([^<]*)<\/span>/g;

/**
 * Whether an HTML page is a converter's failure notice rather than a render:
 * the article carries LaTeXML's fatal-error notice and no other text. ar5iv
 * answers an aborted conversion with HTTP 200 and an empty `<article>` followed
 * by the notice; a partial render that keeps the notice beside paper text, or a
 * paper whose prose quotes it, still counts as a render. See issue #54.
 *
 * Only a page holding the notice is scanned further. The `ltx_ERROR` span that
 * carries the notice is dropped, then every tag, and whatever text is left is
 * paper content. Each span scan and each tag scan stops at the next `<`, so the
 * check stays linear in page length.
 */
export function isConversionFailurePage(html: string): boolean {
  if (!html.includes(CONVERSION_FAILURE_NOTICE)) return false;
  const text = stripHtmlHead(html)
    .replace(ERROR_SPAN, (span, spanText: string) =>
      spanText.includes(CONVERSION_FAILURE_NOTICE) ? '' : span,
    )
    .replace(/<[^<>]*>/g, '');
  return !/\S/.test(text);
}

/** Heading classes that mark document structure; theorem, proof, abstract, and contents titles do not. */
const OUTLINE_HEADING_CLASS =
  /\bltx_title_(?:part|chapter|section|subsection|subsubsection|paragraph|appendix|bibliography)\b/;
/** An `<hN>` opener whose class marks document structure: a heading `buildOutline` lists. */
const STRUCTURAL_HEADING = new RegExp(`<h[1-6]\\s[^<>]*${OUTLINE_HEADING_CLASS.source}`);
/**
 * LaTeXML's rendering of a `pdfpages` `\includepdf`: "See pages R of", or a
 * bare "See", then a link to the included file. The file's pages never reach
 * the HTML. Group 1 is the link's attributes.
 */
const INCLUDEPDF_PLACEHOLDER = /See (?:pages [^<>]{0,200} of )?<a\s([^<>]*)>[^<>]*<\/a>/g;
/** The class LaTeXML gives the placeholder's link (`ltx:ref`). */
const LTX_REF_CLASS = /\bclass="ltx_ref"/;

/**
 * Whether an HTML page is a render that holds none of the paper: its article
 * has no structural heading (none of the headings `buildOutline` lists) and
 * either carries an `\includepdf` placeholder or has no text at all. LaTeXML
 * renders each included PDF as one placeholder sentence, so a paper whose
 * source wraps PDFs comes back from both HTML rungs as HTTP 200 with those
 * sentences, at most beside front matter, while its PDF holds the pages. Both
 * rungs also answer 200 with an empty article, ar5iv's "No content available"
 * page among them. A page with a structural heading is a render whatever
 * placeholders it holds, like a thesis whose cover is an included page. See
 * issue #57.
 *
 * Each scan stops at the next `<` or `>`, or after a bounded run, so the check
 * stays linear in page length.
 */
export function isPlaceholderRender(html: string): boolean {
  const article = stripHtmlHead(html);
  if (STRUCTURAL_HEADING.test(article)) return false;
  for (const [, attributes = ''] of article.matchAll(INCLUDEPDF_PLACEHOLDER)) {
    if (LTX_REF_CLASS.test(attributes)) return true;
  }
  return !/\S/.test(article.replace(/<[^<>]*>/g, ''));
}

/**
 * Class tokens that mark document structure (sections, headings, bibliography,
 * abstract, etc.). The `ltx_*` classes generally carry no information a reader
 * benefits from, but these specific tokens identify section boundaries: the
 * outline (`buildOutline`) reads them from the cleaned body, and a caller can
 * navigate the paper by them without re-fetching from upstream.
 */
const LATEXML_STRUCTURAL_CLASS =
  /\bltx_(?:section|subsection|subsubsection|paragraph|subparagraph|appendix|bibliography|abstract|acknowledgements?|title|part|chapter)\b/;

/**
 * Collapse `<math>…</math>` elements to their LaTeX source, preserving the
 * inline-vs-block distinction. A typical inline `70%` expands to ~250 chars of
 * presentation MathML; the same content is present in the
 * `<annotation encoding="application/x-tex">` child as ~4 chars. On math-heavy
 * papers the MathML markup consumes the majority of the response budget while
 * carrying no incremental signal for a reader who can parse LaTeX. See issue #4.
 *
 * Preference order for the LaTeX source:
 *   1. `<annotation encoding="application/x-tex">…</annotation>` child
 *   2. `alttext="…"` attribute on the `<math>` element
 * If neither is present, the math element is dropped entirely.
 *
 * References in the LaTeX source are decoded so the downstream consumer sees the
 * raw TeX literally: `&lt;`, `&gt;`, and `&amp;` in an annotation, the only ones
 * LaTeXML writes there, and every reference `decodeCharacterReferences` knows in
 * an alttext, whose value can also hold `&quot;` and numeric references (#119).
 *
 * A single forward pass: an element runs from `<math` to the first `>` and on to
 * the first `</math>` after it, and the scan resumes past that closer. An opener
 * with no `>` or no closer after it means none of the later ones has either, so
 * the pass stops there and leaves the rest as written. Linear in page length.
 * See issue #52.
 */
export function collapseMathML(html: string): string {
  const parts: string[] = [];
  let copied = 0;
  let from = 0;
  for (;;) {
    const open = html.indexOf('<math', from);
    if (open === -1) break;
    const attrsStart = open + '<math'.length;
    if (/\w/.test(html.charAt(attrsStart))) {
      from = attrsStart; // `<mathvariant`, not a <math> element
      continue;
    }
    const tagEnd = html.indexOf('>', attrsStart);
    if (tagEnd === -1) break;
    const close = html.indexOf('</math>', tagEnd + 1);
    if (close === -1) break;
    parts.push(
      html.slice(copied, open),
      mathToTex(html.slice(attrsStart, tagEnd), html.slice(tagEnd + 1, close)),
    );
    copied = from = close + '</math>'.length;
  }
  parts.push(html.slice(copied));
  return parts.join('');
}

/**
 * A `<math>` element's `alttext` value, inside the quote that opened it: a
 * double-quoted value can hold `'` (`f'(x)`), a single-quoted one `"`. The scan
 * stops at the closing quote, so it stays linear.
 */
const ALTTEXT = /\balttext=(?:"([^"]*)"|'([^']*)')/;

/** The TeX one `<math>` element collapses to, from its attributes and inner markup. */
function mathToTex(attrs: string, inner: string): string {
  const block = /\bdisplay=["']block["']/i.test(attrs);
  const annotation = texAnnotation(inner);
  let tex: string | undefined;
  if (annotation !== undefined) {
    tex = annotation.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  } else {
    const alttext = ALTTEXT.exec(attrs);
    const value = alttext?.[1] ?? alttext?.[2];
    tex = value === undefined ? undefined : decodeCharacterReferences(value);
  }
  if (!tex) return '';
  return block ? `$$${tex}$$` : `$${tex}$`;
}

const TEX_ENCODING = /encoding=["']application\/x-tex["']/;

/**
 * Content of the first `<annotation …encoding="application/x-tex"…>` in `inner`,
 * up to its `</annotation>`. Forward pass on the same terms as `collapseMathML`:
 * an opener whose tag lacks the x-tex encoding is skipped past its `>` (any
 * opener inside that tag sees a suffix of it, so it lacks the encoding too).
 */
function texAnnotation(inner: string): string | undefined {
  let from = 0;
  for (;;) {
    const open = inner.indexOf('<annotation', from);
    if (open === -1) return;
    const tagEnd = inner.indexOf('>', open + '<annotation'.length);
    if (tagEnd === -1) return;
    if (TEX_ENCODING.test(inner.slice(open + '<annotation'.length, tagEnd))) {
      const close = inner.indexOf('</annotation>', tagEnd + 1);
      return close === -1 ? undefined : inner.slice(tagEnd + 1, close);
    }
    from = tagEnd + 1;
  }
}

/** An opening or closing tag, whatever its name; the scan stops at the next `<` or `>`. */
const ANY_TAG = /<\/?[a-zA-Z][^<>]*>/g;
/** An `id` attribute and the whitespace run before it, matched only where the run starts; group 1 its value. */
const ID_ATTRIBUTE = /(?<!\s)\s+id="([^"]*)"/gi;
/** A LaTeXML `class` attribute and the whitespace run before it, matched as {@link ID_ATTRIBUTE} is; group 1 its value. */
const LATEXML_CLASS_ATTRIBUTE = /(?<!\s)\s+class="(ltx_[^"]*)"/gi;
/** A tag's `id` value. */
const ID_VALUE = /\sid="([^"]*)"/i;
/** A link into the page that holds it, group 1 the fragment. */
const FRAGMENT_LINK = /\shref="#([^"]+)"/;

const UTF8 = new TextDecoder();

/** Decode each run of `%XX` escapes as UTF-8; a `%` that starts none stays as written. */
function percentDecode(text: string): string {
  return text.replace(/(?:%[\da-f]{2})+/gi, (run) =>
    UTF8.decode(Buffer.from(run.replaceAll('%', ''), 'hex')),
  );
}

/**
 * An empty element carrying `id`, left where an element that a fragment link
 * points to is dropped. A `<span>`, since the spot can sit inside a link, where
 * an `<a>` cannot.
 */
const anchor = (id: string) => `<span id="${id}"></span>`;

/** The `anchor` a tag leaves when it is dropped: one for its `id`, nothing when it has none. */
function anchorOf(attrs: string): string {
  const id = ID_VALUE.exec(attrs)?.[1];
  return id === undefined ? '' : anchor(id);
}

/**
 * Drop every `id` but the ones the article's own fragment links point to.
 * LaTeXML writes an `id` on nearly every element and links to few of them
 * (sections, equations, floats, theorems, notes, bibliography items), so a reader
 * can follow each `href="#S1.E3"` for under 2% more body. See issue #133.
 *
 * A fragment names an element the way a browser resolves it: the first one whose
 * `id` is the fragment as written, or percent-decoded when no `id` is. Both are
 * compared with their character references decoded.
 *
 * `collapseMathML` drops all the markup inside a `<math>`, so a linked `id` on
 * or inside one moves to an `anchor` before it. Every `id` left in the markup is
 * then a link's target, and a later pass that drops an element leaves an
 * `anchor` for each one it takes.
 *
 * Runs on the page as served, where every `<` outside a tag is escaped, so an
 * `id="…"` quoted in prose or TeX is never read as an element's. Two passes over
 * the tags, linear in page length.
 */
function keepLinkedIds(html: string): string {
  const tags = [...html.matchAll(ANY_TAG)];
  const ids = new Set<string>();
  const fragments = new Set<string>();
  for (const [tag] of tags) {
    const id = ID_VALUE.exec(tag)?.[1];
    if (id !== undefined) ids.add(decodeCharacterReferences(id));
    const fragment = FRAGMENT_LINK.exec(tag)?.[1];
    if (fragment !== undefined) fragments.add(decodeCharacterReferences(fragment));
  }
  const targets = new Set(
    Array.from(fragments, (fragment) => (ids.has(fragment) ? fragment : percentDecode(fragment))),
  );

  const out: string[] = [];
  let copied = 0;
  /** Index in `out` of the anchors before the outermost open `<math>`. */
  let mathAnchors: number | undefined;
  for (const { 0: tag, index } of tags) {
    out.push(html.slice(copied, index));
    copied = index + tag.length;
    if (tag.startsWith('</math')) mathAnchors = undefined;
    else if (mathAnchors === undefined && /^<math\b/.test(tag)) mathAnchors = out.push('') - 1;
    out.push(
      tag.replace(ID_ATTRIBUTE, (attribute, id: string) => {
        // Deleting the target as it is met leaves a later element with the same id none.
        if (!targets.delete(decodeCharacterReferences(id))) return '';
        if (mathAnchors === undefined) return attribute;
        out[mathAnchors] += anchor(id);
        return '';
      }),
    );
  }
  out.push(html.slice(copied));
  return out.join('');
}

/** A `<span>` or `</span>` tag, group 1 the closing slash, group 2 the attributes. */
const SPAN_TAG = /<(\/?)span(\s[^<>]*)?>/g;
/** A tag's class value. */
const CLASS_VALUE = /\sclass="([^"]*)"/;
/** The table element each part of a span-built tabular stands for; `ltx_th` first, since a header cell carries `ltx_td` too. */
const SPAN_TABULAR_PARTS = [
  ['table', /\bltx_tabular\b/],
  ['tr', /\bltx_tr\b/],
  ['th', /\bltx_th\b/],
  ['td', /\bltx_td\b/],
] as const;

/**
 * Rename the parts of a span-built LaTeXML tabular (`ltx_tabular`, `ltx_tr`,
 * `ltx_th`, and `ltx_td` spans, which LaTeXML writes for a tabular set inline)
 * to `<table>`, `<tr>`, `<th>`, and `<td>`, attributes kept, each closer renamed
 * with its opener. Runs before the class pass drops the classes that mark them,
 * so unwrapping bare spans afterwards leaves the rows and cells standing. See
 * issue #94.
 *
 * One forward pass with a stack of open spans; each tag scan stops at the next
 * `<` or `>`, so the pass is linear in page length.
 */
function renameSpanTabulars(html: string): string {
  const open: string[] = [];
  return html.replace(SPAN_TAG, (tag, closing: string, attrs = '') => {
    if (closing) {
      const name = open.pop();
      return name === undefined || name === 'span' ? tag : `</${name}>`;
    }
    const classes = CLASS_VALUE.exec(attrs)?.[1] ?? '';
    const part = SPAN_TABULAR_PARTS.find(([, token]) => token.test(classes))?.[0];
    open.push(part ?? 'span');
    return part ? `<${part}${attrs}>` : tag;
  });
}

/**
 * An HTML tag: group 1 the closing slash, 2 the name, 3 the attributes. The
 * attribute scan stops at the next `<` or `>`, so tag scans never overlap.
 */
const TAG = /<(\/?)([a-zA-Z][\w-]*)(\s[^<>]*)?>/g;
/** A `style` attribute and the whitespace run before it, matched only where the run starts. */
const STYLE_ATTRIBUTE = /(?<!\s)\s+style="[^"]*"/g;
/** A `title` attribute and the whitespace run before it, matched only where the run starts. */
const TITLE_ATTRIBUTE = /(?<!\s)\s+title="[^"]*"/g;
/** A style that hides its element: LaTeX `\phantom`, which LaTeXML renders to align table digits. */
const HIDDEN_STYLE = /\sstyle="[^"]*visibility:\s*hidden/;

/** What the presentation pass does with one `<span>` and its matching closer. */
type SpanDisposition = 'drop' | 'keep' | 'unwrap';

/**
 * Drop the presentation markup the class and id passes leave: every `style`
 * attribute, the `title` LaTeXML puts on each link (a cross-reference breadcrumb
 * or empty), a `visibility:hidden` span with all its content, and the opener
 * and matching closer of each span left with no attribute. All other text stays
 * as written, in order. A hidden span drops only when it closes; an unclosed
 * one loses its style like any other. See issue #94. A dropped span leaves an
 * `anchor` for each `id` it takes, since only a link's target still has one.
 *
 * Acts only on `span` and `a` tags and `style` attributes: collapsed TeX keeps
 * its `<` and `>` raw (`$a<b$`), so a TeX run that reads as some other tag
 * passes through untouched. A first pass pairs span openers with closers on a
 * stack, the way the second pass reads them; each tag scan stops at the next
 * `<` or `>`, so both passes are linear in page length.
 */
function stripPresentationMarkup(html: string): string {
  const tags = [...html.matchAll(TAG)];
  const closes = new Uint8Array(tags.length);
  const openers: number[] = [];
  tags.forEach(([, closing, name], i) => {
    if (name !== 'span') return;
    if (!closing) {
      openers.push(i);
      return;
    }
    const opener = openers.pop();
    if (opener !== undefined) closes[opener] = 1;
  });

  const out: string[] = [];
  const spans: SpanDisposition[] = [];
  let dropDepth = 0;
  let copied = 0;
  tags.forEach((match, i) => {
    const [tag, closing, name, attrs = ''] = match;
    if (dropDepth === 0) out.push(html.slice(copied, match.index));
    copied = match.index + tag.length;
    if (name === 'span') {
      if (closing) {
        const disposition = spans.pop();
        if (disposition === 'drop') dropDepth--;
        else if (disposition !== 'unwrap' && dropDepth === 0) out.push(tag);
        return;
      }
      if (dropDepth > 0 || (closes[i] === 1 && HIDDEN_STYLE.test(attrs))) {
        spans.push('drop');
        dropDepth++;
        out.push(anchorOf(attrs));
        return;
      }
      const kept = attrs.replace(STYLE_ATTRIBUTE, '');
      if (kept.trim() === '') {
        spans.push('unwrap');
        return;
      }
      spans.push('keep');
      out.push(kept === attrs ? tag : `<span${kept}>`);
      return;
    }
    if (dropDepth > 0) {
      out.push(anchorOf(attrs));
      return;
    }
    let kept = attrs.replace(STYLE_ATTRIBUTE, '');
    if (name === 'a') kept = kept.replace(TITLE_ATTRIBUTE, '');
    out.push(kept === attrs ? tag : `<${closing}${name}${kept}>`);
  });
  out.push(html.slice(copied));
  return out.join('');
}

/**
 * Strip LaTeXML-generated class/id noise, collapse MathML to LaTeX, and collapse
 * redundant break runs. LaTeXML emits `class="ltx_..."` and generated `id="..."`
 * on nearly every element, and renders inline math as full MathML trees whose
 * `<annotation encoding="application/x-tex">` child already carries the same
 * content in a fraction of the bytes. Stripping these typically shrinks a
 * math-heavy paper's HTML by an order of magnitude with zero content loss.
 * The id pass runs first, on the page as served (`keepLinkedIds`). Span-built
 * tabulars become table markup before the class pass (`renameSpanTabulars`), and
 * the presentation markup left after it goes last (`stripPresentationMarkup`):
 * styles, link titles, `\phantom` spans, and bare spans.
 *
 * Two exceptions: class attributes containing a structural marker (see
 * LATEXML_STRUCTURAL_CLASS) are preserved verbatim so section boundaries remain
 * identifiable for downstream tooling, and the `id` a fragment link points to
 * stays so the link can be followed (#133).
 *
 * The class and id passes read tags only, so markup a paper quotes in its text
 * keeps its attributes. Each starts a match only at the first character of a
 * whitespace run (`(?<!\s)`), which keeps them linear in page length. The
 * leftmost match already starts there, so the output is the same either way.
 * See issue #52.
 */
export function stripLatexmlNoise(html: string): string {
  return stripPresentationMarkup(
    renameSpanTabulars(collapseMathML(keepLinkedIds(html)))
      .replace(ANY_TAG, (tag) =>
        tag.replace(LATEXML_CLASS_ATTRIBUTE, (match, value) =>
          LATEXML_STRUCTURAL_CLASS.test(value) ? match : '',
        ),
      )
      // Collapse runs of 2+ <br> tags (LaTeXML emits these around display math)
      .replace(/(?:<br\s*\/?>\s*){2,}/gi, '<br>\n'),
  );
}

/** A URL that names its own scheme (`https:`, `mailto:`) — already absolute. */
const URL_SCHEME = /^[a-zA-Z][a-zA-Z\d+.-]*:/;

/**
 * Rewrite each relative `src`, `href`, and `data` value to an absolute URL,
 * resolved against `baseUrl` — the URL that served the page — the way a browser
 * resolves it. LaTeXML figure paths are relative to the page
 * (`1706.03762v7/Figures/x.png` on arxiv.org, `/html/1706.03762/assets/x.png` on
 * ar5iv), so a caller holding only the body cannot fetch them. Fragment links
 * (`#bib.bib13`) stay as written: each points to an `id` in the same body
 * (`keepLinkedIds`). See issue #43.
 *
 * `<[a-zA-Z][^<>]*>` stops each tag scan at the next `<` or `>`, so tag scans
 * never overlap and the pass stays linear in body length.
 */
export function resolveRelativeUrls(html: string, baseUrl: string): string {
  return html.replace(/<[a-zA-Z][^<>]*>/g, (tag) =>
    tag.replace(/(\s(?:src|href|data)=")([^"]*)"/g, (attr, prefix: string, value: string) => {
      if (value === '' || value.startsWith('#') || URL_SCHEME.test(value)) return attr;
      const resolved = URL.parse(value, baseUrl);
      return resolved ? `${prefix}${resolved.href}"` : attr;
    }),
  );
}

/** Most entries an outline carries; past it, the deepest heading levels are dropped whole. */
const OUTLINE_MAX_ENTRIES = 200;
/** Longest outline title, in characters. */
const OUTLINE_TITLE_MAX = 120;
/** Longest heading markup read for a title; a longer span is a heading that never closes. */
const HEADING_SOURCE_MAX = 4000;

/**
 * A cleaned LaTeXML heading opener, `<hN …>`, group 2 its attributes.
 * `stripLatexmlNoise` drops an unlinked `id` and the `style` LaTeXML gives a
 * resized heading (`<h4 class="ltx_title ltx_title_section" style="font-size:90%;">`)
 * but keeps a structural class and any other attribute beside it, so the class
 * need not be the opener's only attribute. The attribute scan stops at the
 * next `<` or `>`. See issues #66 and #94.
 */
const HEADING_OPENER = /<h([1-6])(\s[^<>]*)?>/y;

/** A `Map`, since the name comes from upstream text: `&constructor;` is no reference. */
const NAMED_CHARACTER_REFERENCES = new Map([
  ['amp', '&'],
  ['apos', "'"],
  ['gt', '>'],
  ['lt', '<'],
  ['nbsp', '\u00a0'],
  ['quot', '"'],
]);

/** Decode numeric references and the six named ones above in one left-to-right pass; any other stays as written. */
function decodeCharacterReferences(text: string): string {
  return text.replace(
    /&(?:#(\d{1,7})|#[xX]([\da-fA-F]{1,6})|([a-zA-Z]+));/g,
    (ref, dec?: string, hex?: string, name?: string) => {
      if (name) return NAMED_CHARACTER_REFERENCES.get(name) ?? ref;
      const code = dec ? Number.parseInt(dec, 10) : Number.parseInt(hex ?? '', 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : ref;
    },
  );
}

/**
 * An HTML tag as LaTeXML writes one: a name, then every attribute
 * `name="value"`. Collapsed TeX keeps its `<` and `>` raw (`$0<h<1$`,
 * `$p<q + 1$ when $r>0$`), and none of it reads as a tag: HTML's own
 * attribute-name rules would take `+` and `$r` as names, LaTeXML's form does
 * not. A bare `<name>` inside TeX (`$a<b>c$`) still reads as one. The scan stops
 * at the next `<` or `>`, so it stays linear. See issue #119.
 */
const HTML_TAG = /<\/?[a-zA-Z][\w-]*(?:\s+[a-zA-Z_:][-\w:.]*="[^"<>]*")*\s*\/?>/g;
/** A heading opener tag, `<h1`–`<h6` then whitespace or `>`. */
const HEADING_TAG = /<h[1-6][\s>]/g;

/** A span holding nothing but the `id` a link points to: a kept wrapper or an `anchor`. */
const TARGET_SPAN = /<span\s+id="[^"<>]*"\s*>/g;

/**
 * Heading markup to its title: tags stripped, references decoded, whitespace
 * collapsed. A stripped tag leaves a space, so a span kept only for its `id` is
 * unwrapped first, as it is where nothing links to it.
 */
function headingTitle(markup: string): string {
  const bare = markup.replace(TARGET_SPAN, '<span>');
  const source = bare === markup ? markup : stripPresentationMarkup(bare);
  const text = decodeCharacterReferences(source.replace(HTML_TAG, ' ')).replace(/\s+/g, ' ').trim();
  return text.length > OUTLINE_TITLE_MAX ? `${text.slice(0, OUTLINE_TITLE_MAX - 1)}…` : text;
}

/**
 * Section outline of a cleaned HTML body: each part, chapter, section,
 * subsection, subsubsection, paragraph, appendix, and bibliography heading, in
 * document order, with the offset of its `<hN` tag. `level` follows the tag
 * (h2 = 1), not the class — a paper with no `\section` renders its subsections
 * as `<h2>`. Past `OUTLINE_MAX_ENTRIES`, the deepest level is dropped whole until
 * the rest fit, and the dropped levels are returned. The shallowest level is
 * never dropped: when it alone passes the cap, its first `OUTLINE_MAX_ENTRIES`
 * entries are kept and `continuesAt` is the offset of the first one left out.
 * See issue #44.
 *
 * One forward pass. Each candidate `<h` is matched against a sticky opener
 * that stops at the next `<` or `>`, so no two candidates scan the same
 * characters, and the closer lookup is cached — a heading's closer is the first
 * `</h` after its content, which later headings reuse until they pass it — so
 * the scan stays linear in body length.
 */
export function buildOutline(body: string): {
  continuesAt?: number;
  entries: OutlineEntry[];
  omittedLevels: number[];
} {
  let entries: OutlineEntry[] = [];
  let close = -1;
  let pos = 0;
  for (;;) {
    pos = body.indexOf('<h', pos);
    if (pos === -1) break;
    HEADING_OPENER.lastIndex = pos;
    const opener = HEADING_OPENER.exec(body);
    if (!opener?.[1] || !OUTLINE_HEADING_CLASS.test(opener[2] ?? '')) {
      pos += 2;
      continue;
    }
    const contentStart = pos + opener[0].length;
    if (close < contentStart) {
      close = body.indexOf('</h', contentStart);
      if (close === -1) break; // nothing after this point closes a heading
    }
    // A heading whose span holds another heading tag never closed; that one takes the closer.
    HEADING_TAG.lastIndex = contentStart;
    const nextOpener = HEADING_TAG.exec(body)?.index ?? -1;
    if (
      close - contentStart <= HEADING_SOURCE_MAX &&
      (nextOpener === -1 || nextOpener > close) &&
      body.startsWith(`</h${opener[1]}>`, close)
    ) {
      entries.push({
        level: Number(opener[1]) - 1,
        title: headingTitle(body.slice(contentStart, close)),
        start: pos,
      });
    }
    if (nextOpener === -1) break;
    pos = nextOpener;
  }

  const omittedLevels: number[] = [];
  const shallowest = Math.min(...entries.map((entry) => entry.level));
  while (entries.length > OUTLINE_MAX_ENTRIES) {
    const deepest = entries.reduce((max, entry) => Math.max(max, entry.level), 0);
    const firstLeftOut = entries[OUTLINE_MAX_ENTRIES];
    if (deepest === shallowest && firstLeftOut) {
      return {
        entries: entries.slice(0, OUTLINE_MAX_ENTRIES),
        omittedLevels,
        continuesAt: firstLeftOut.start,
      };
    }
    omittedLevels.push(deepest);
    entries = entries.filter((entry) => entry.level < deepest);
  }
  return { entries, omittedLevels };
}
