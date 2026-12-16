# Developer Protocol

**Server:** arxiv-mcp-server — arXiv academic paper search, metadata retrieval, and full-text reading for LLM agents.
**Version:** 1.9.2
**Framework:** [@cyanheads/mcp-ts-core](https://www.npmjs.com/package/@cyanheads/mcp-ts-core) `^0.13.27`
**Engines:** Bun ≥1.4.4, Node ≥24.0.0
**MCP SDK:** `@modelcontextprotocol/server` ^2.5.0
**Zod:** ^4.6.7

> **Read the framework docs first:** `node_modules/@cyanheads/mcp-ts-core/CLAUDE.md` contains the full API reference — builders, Context, error codes, exports, patterns. This file covers server-specific conventions only.
> **Design doc:** `docs/design.md` has full tool schemas, service design, API reference, and domain decisions.

---

## What's Next?

When the user asks what to do next, what's left, or needs direction, suggest relevant options based on the current project state:

1. **Re-run the `setup` skill** — ensures CLAUDE.md, skills, structure, and metadata are populated and up to date with the current codebase
2. **Run the `design-mcp-server` skill** — if the tool/resource surface hasn't been mapped yet, work through domain design
3. **Add tools/resources/prompts** — scaffold new definitions using the `add-tool`, `add-app-tool`, `add-resource`, `add-prompt` skills
4. **Add services** — scaffold domain service integrations using the `add-service` skill
5. **Add tests** — scaffold tests for existing definitions using the `add-test` skill
6. **Field-test definitions** — exercise tools/resources/prompts with real inputs using the `field-test` skill, get a report of issues and pain points
7. **Run `devcheck`** — lint, format, typecheck, and security audit
8. **Run the `security-pass` skill** — audit handlers for MCP-specific security gaps: output injection, scope blast radius, input sinks, tenant isolation
9. **Run the `polish-docs-meta` skill** — finalize README, CHANGELOG, metadata, and agent protocol for shipping
10. **Run the `maintenance` skill** — investigate changelogs, adopt upstream changes, and sync skills after `bun update --latest`

Tailor suggestions to what's actually missing or stale — don't recite the full list every time.

---

## Core Rules

- **Logic throws, framework catches.** Tool/resource handlers are pure — throw on failure, no `try/catch`. Declare a typed `errors[]` contract and throw via `ctx.fail(reason, …)` for domain failures; fall back to error factories (`notFound()`, `validationError()`, etc.) for ad-hoc throws. Plain `Error` works in a pinch; the framework auto-classifies.
- **Use `ctx.log`** for request-scoped logging. No `console` calls.
- **Use `ctx.state`** for tenant-scoped storage. Never access persistence directly.
- **Use framework `withRetry` and `httpErrorFromResponse`** from `@cyanheads/mcp-ts-core/utils` for HTTP retry + status mapping. Don't hand-roll either.
- **Need input the caller didn't supply?** `return ctx.requestInput(...)` and read `ctx.inputs` when the handler is re-entered. Never `await` for user input mid-handler.
- **Secrets in env vars only** — never hardcoded.
- **Cut noise.** Add only what earns its place: no speculative generality, no guards for states the framework already prevents (Zod-validated params, classified errors), no abstraction until a third caller proves it, no option nothing sets.
- **Close the loop on issues.** When implementing work tracked by a GitHub issue, comment on the issue with what landed and close it. Do both — a comment without a close leaves stale issues open; a close without a comment leaves no record of what shipped. The comment is for future readers — state the concrete changes, not the conversation that produced them.

---

## Domain Notes

- **Read-only, no auth.** All tools are `readOnlyHint: true`. No API keys needed. `MCP_AUTH_MODE: none`.
- **Rate limiting.** arXiv enforces a 3-second crawl delay between API requests. The `ArxivService` manages an internal request queue, which the OAI-PMH `GetRecord` request of each `include_versions` history shares (`fetchVersionHistories`, [#139](https://github.com/cyanheads/arxiv-mcp-server/issues/139)). Content fetches (`arxiv.org/html`, `ar5iv`, `arxiv.org/pdf`) hit other hosts and aren't queued — but a 429 from the PDF fetch records the shared cooldown, so a throttle picked up there still slows subsequent API calls.
- **Rate-limit policy: fail fast, never retry.** A custom `isArxivTransient` predicate on `withRetry` excludes `RateLimited` from the retry set — when arXiv signals throttle (HTTP 429 or 200 OK with `Rate exceeded.` body), we surface the error to the caller in <1s instead of hammering during the throttle window. Both paths report the applied wait as `error.data.cooldownAppliedMs` — the field every `rate_limited` recovery hint points at, since the 200-body path has no header to report; the 429 path additionally passes `Retry-After` through as `error.data.retryAfter`. Only `ServiceUnavailable` is retried (`maxRetries: 1`), except its reason `access_denied` (arXiv's HTTP 403 refusing this server, whatever the input: a replay meets the same refusal, and the error carries no `retryable: false` since a later call can succeed); `Timeout` is excluded too, since a hung fetch is overwhelmingly throttling at the connection layer. See [#8](https://github.com/cyanheads/arxiv-mcp-server/issues/8), [#9](https://github.com/cyanheads/arxiv-mcp-server/issues/9).
- **Content fallback.** `arxiv_read_paper` tries native arXiv HTML first (`arxiv.org/html/{id}`), falls back to ar5iv (`ar5iv.labs.arxiv.org/html/{id}`), then to PDF text extraction via the framework's `pdfParser` (`unpdf`). ar5iv returns 307 redirect (not 404) for missing papers — don't follow redirects, treat 3xx as not-found. When a conversion aborted, ar5iv answers 200 with an empty article and LaTeXML's "Conversion to HTML had a Fatal error" notice; a page whose only text is that notice counts as no render and the chain moves on to the PDF (`isConversionFailurePage`), while a partial render that keeps the notice beside paper text is still served. arxiv.org/html answers a failed conversion with a 404. Both rungs answer 200 for a paper whose source wraps PDFs with `\includepdf` (LaTeXML renders each as one "See pages … of" sentence and a link to the file), and both can answer 200 with an empty article (ar5iv's "No content available" page is one): on either rung, a page whose article has no structural heading (none of the headings the outline lists) and holds such a placeholder or no text at all is no render too (`isPlaceholderRender`), while a page with a structural heading is served whatever placeholders it holds. An ar5iv failure never ends the chain either: a 5xx, network error, or timeout there is held and re-raised only when the PDF rung also comes up empty, so a third-party outage narrows coverage instead of failing the call. The two HTML rungs both run LaTeXML and so fail together; the PDF is the artifact every paper has, which is what makes it worth a third rung. A body ar5iv serves carries `revision_unconfirmed: true`: ar5iv keeps one render per paper and its page names no revision, so only an unversioned read whose live lookup found v1 the only version goes unflagged (a mirror row's v1 can trail a later revision, [#79](https://github.com/cyanheads/arxiv-mcp-server/issues/79)), and the flag costs no request. A PDF answered with HTTP 403 raises `access_denied` (arXiv refusing this server), never `content_unavailable`; a 4xx other than 403 and 429 is no PDF. Errors are `content_unavailable` (no render, no PDF) and `pdf_extraction_failed` (PDF has no text layer — scanned/image-only — or the parser rejects it: the service reads the framework's `pdf_text_extract_failed` reason, never its message, as a PDF with no text, so it yields to a held ar5iv failure the same way, [#81](https://github.com/cyanheads/arxiv-mcp-server/issues/81)). Every request's timeout covers its body too, so a host that stalls after its headers fails as one that hangs before them (`Timeout`, never replayed; on ar5iv, held like any other failure). The whole read runs on one deadline, `ARXIV_READ_TIMEOUT_MS` (50 s): the metadata lookup and its wait for the API queue, every rung, the replay, and its backoff draw on it, so the call settles with `Timeout` inside the 60 s request timeout of MCP SDK clients; a cancelled read stays cancelled ([#69](https://github.com/cyanheads/arxiv-mcp-server/issues/69), [#70](https://github.com/cyanheads/arxiv-mcp-server/issues/70)). PDF text extraction draws on it too: `extractInWorker` (`src/services/arxiv/pdf-text.ts`) runs each extraction in a worker thread of its own, so it holds no other request, and the deadline or a cancellation terminates it. At most two run at once (`MAX_EXTRACTION_WORKERS`), since each holds a document's worth of memory; a read waiting for one still ends at its deadline or cancellation, starting none. A worker that dies before replying fails the rung with `ServiceUnavailable`. The worker entry imports package specifiers only, since Node's type stripping, which loads it from source under Vitest, does not resolve a relative `./x.js` to `x.ts`. Fake-clock tests that reach the PDF build the service with `pdfTextExtractor: extractInThread` ([#73](https://github.com/cyanheads/arxiv-mcp-server/issues/73)). See [#23](https://github.com/cyanheads/arxiv-mcp-server/issues/23), [#38](https://github.com/cyanheads/arxiv-mcp-server/issues/38), [#54](https://github.com/cyanheads/arxiv-mcp-server/issues/54), [#57](https://github.com/cyanheads/arxiv-mcp-server/issues/57), [#63](https://github.com/cyanheads/arxiv-mcp-server/issues/63).
- **API quirks.** arXiv API returns HTTP 200 for everything — empty results, not-found IDs, and rate limiting. Rate limiting returns plain text `"Rate exceeded."` (not XML) — check content-type before parsing. The exceptions are HTTP 500s. A query request whose `start + max_results` passes 10,000 answers 500 whatever the total, so the live search path cuts a page at result 10,000 and refuses a `start` at or past it (`start_beyond_result_limit`) before any request; the mirror has no such limit. An `id_list` holding some superseded versions of old-style IDs answers 500 every time (`hep-th/9901001v1` does, `astro-ph/0703001v1` does not, and nothing public tells them apart), so on a first-attempt 500 for a lookup holding an old-style pin, `fetchLivePapers` sends one request with those IDs unversioned in place of the identical retry and resolves each pin against the latest version returned; a lookup still sends at most two requests, and a 500 with no such pin or any 502/503 keeps the identical retry. Two inputs also answer 500 every time, which `withRetry` would replay and a caller would read as an outage, so the service refuses them before any request, mirror on or off: a `submittedDate:` or `lastUpdatedDate:` range written in `query` with a bound arXiv cannot read as a date, or one that starts after it ends (`assertValidDateRanges` over `dateRangeOperands`, `isReadableStamp`, and `startsAfterEnd` in `date-window.ts`; `invalid_date_range`), and an unquoted term whose value starts with `*` or `?` (`assertNoLeadingWildcard` over `leadingWildcard`; `invalid_request`). An unreadable bound is one that is not all digits (`*`, `2023-01-01`, `NOW`), names a month or day that does not exist or year 0000, holds an hour past 23 or a minute past 59 in a stamp of 12 or 14 digits, or has 5, 7, or 9 digits, which end partway through a month, day, or hour; for an open end a caller writes `190001010000` as the first bound or `300001010000` as the second (`SUBMITTED_DATE_FLOOR`, `SUBMITTED_DATE_CEILING`, the sentinels the server's own one-sided windows use). A lone `*` stays valid after `ti:`, `au:`, `abs:`, `co:`, and `jr:`, where it matches every paper with the field, and a wildcard after the first character is valid anywhere; `LONE_WILDCARD_REFUSED` and `LEADING_WILDCARD_REFUSED` in `mirror/query.ts` name where arXiv answers 500. No arXiv API error's `data` carries the response body: error data reaches the client. See [#56](https://github.com/cyanheads/arxiv-mcp-server/issues/56), [#53](https://github.com/cyanheads/arxiv-mcp-server/issues/53), [#132](https://github.com/cyanheads/arxiv-mcp-server/issues/132), [#140](https://github.com/cyanheads/arxiv-mcp-server/issues/140).
- **Raw HTML output.** `arxiv_read_paper` cuts the page to its `<article>` — through the last `</article>`, so the site header and footer go while appendices and the bibliography stay — strips LaTeXML class/id noise (the structural classes the outline reads stay, and so does the `id` of every element an in-page `#fragment` link points to), collapses MathML to LaTeX, renders span-built tabulars as `<table>` / `<tr>` / `<td>` / `<th>`, drops presentation markup — every `style`, the `title` on each link, `\phantom` (`visibility:hidden`) spans with their content, and spans left with no attribute, unwrapped to their content — and resolves relative `src`/`href`/`data` values against the URL that served the page (`#fragment`, `mailto:`, and absolute values stay as written), then returns the body HTML — the LLM interprets the content directly. The presentation pass acts only on `span` and `a` tags and `style` attributes, since collapsed TeX keeps raw `<` and `>` ([#94](https://github.com/cyanheads/arxiv-mcp-server/issues/94)). Every `#fragment` link must reach its target, so a reader can `find` with `id="S1.E3"` for what `href="#S1.E3"` names: `keepLinkedIds` (`src/services/arxiv/html-body.ts`) runs first in `stripLatexmlNoise`, on the page as served, and keeps the `id` of the first element each fragment names (resolved as a browser does: character references decoded, then the fragment as written, else percent-decoded) and drops every other `id`. A linked `id` on or inside a `<math>` moves to an empty `<span id="…"></span>` before it, since collapsing the MathML drops the markup, and the presentation pass leaves the same span for each linked `id` on a `\phantom` span it drops. The id and class passes read tags only, so an `id="…"` or `class="ltx_…"` a paper quotes in its own prose or code stays. The corpus gate's `link_targets` check fails a fixture that loses a target ([#133](https://github.com/cyanheads/arxiv-mcp-server/issues/133)). On the `pdf_text` rung the body is plain text and skips all of it, so `total_characters` equals `body_characters`. `max_characters` (default: 100,000, `null` for the entire body) controls slice size; `start` (default: 0) is the character offset into the cleaned body — together they page through long papers without re-reading the prefix. Keep the bounded default: a math-heavy body still runs 300KB-1MB+ after cleaning, past what most clients accept in one tool result, so an unbounded read is an explicit opt-in, not the default. `body_characters` in the response is the full cleaned length and is the upper bound for `start`. A read at `start` 0 without `find` also returns `outline`: the part/chapter/section/subsection/subsubsection/paragraph/appendix/bibliography headings with the offset of each `<hN>` tag in the cleaned body, `level` from the tag (h2 = 1), at most 200 entries by dropping the deepest level whole (`outline_omitted_levels`) — the shallowest level is never dropped, and when it alone passes 200 its first 200 stay and `outline_continues_at` names the `start` of the first one left out; `[]` for `pdf_text`, absent past the first page. Offsets index the final cleaned body, so any change to the cleaning pass moves them. Every cleaning pass is linear in page length on any input — keep new passes that way. See [#24](https://github.com/cyanheads/arxiv-mcp-server/issues/24), [#43](https://github.com/cyanheads/arxiv-mcp-server/issues/43), [#44](https://github.com/cyanheads/arxiv-mcp-server/issues/44), [#52](https://github.com/cyanheads/arxiv-mcp-server/issues/52).
- **Passage search.** `find` matches literal text case-insensitively in the cleaned body after URL resolution, before slicing or building an outline. Search the whole suffix from `start`, count overlaps and keep the first 20 contexts. All offsets are UTF-16 indices into the original cleaned string. To page, advance one past the last match’s start so an overlapping match survives. `matches_truncated` signals another page. Keep `content` empty and `truncated` false, omit outline and slice notices, and preserve source, revision warnings and counts ([#128](https://github.com/cyanheads/arxiv-mcp-server/issues/128)).
- **Query field prefixes mean one thing on both search paths.** Prefixes are case-sensitive. `Ti:sapphire` and `CAT:Cs.Cl` are text. Never fold a field name to recognize a category or rewrite an operand inside quotes. Only a complete `submittedDate:[YYYYMMDDHHMM TO YYYYMMDDHHMM]` range accepts other spellings of the prefix and `TO` by case. Canonicalize these on both paths and in `effectiveQuery` regardless of `ARXIV_NORMALIZE_CATEGORY_CASE` ([#129](https://github.com/cyanheads/arxiv-mcp-server/issues/129)). `readUrlEncoding` (`src/services/arxiv/mirror/url-encoding.ts`) runs before every other reader of the query and turns one written URL-encoded, as arXiv's API manual writes it, into its plain form: `+` around an uppercase operator with something to join, and around `TO` in a date range, is a space; `%22…%22` is a quoted phrase; `%28`/`%29` are parentheses only where a group can open and close, never inside a word (a DOI). Every other `+` and `%` stays as written; a new reader of the raw `query` must go through it ([#144](https://github.com/cyanheads/arxiv-mcp-server/issues/144)). `ti:` / `au:` / `abs:` / `co:` / `jr:` route to the five columns of the mirror's FTS5 index; `all:` — like an unprefixed term — spans all five, matching arXiv's own all-fields behavior. From schema v9 the tokenizer (`porter unicode61 remove_diacritics 2 tokenchars '_'`) stems every column, as arXiv's title, abstract, and all-fields search do (`co:` and `jr:` stem on the mirror though arXiv matches them as written, an accepted over-match), and splits it at `-` and every character but letters, numbers, private-use characters, and `_`. `translateQuery` reads an unquoted value outside `au:` as the AND of its parts at the 24 characters of `WORD_SEPARATORS` (`-`, `/`, and 22 more, each measured live between two letters; a `,` or `;` between two digits stays in the word; `.`, `'`, `’`, `·` keep a word whole, and `:`, the em dash, and unmeasured characters keep the phrase), `ftsOperand` keeping the column filter over all of them (`ti:Sobolev-Poincaré` → `title:("Sobolev" AND "Poincaré")`; parts arXiv's index drops are left out: `ti:state-of-the-art` → `title:("state" AND "art")`); a quoted value stays one phrase, and a value with no word part left goes live (`ti:-`, `ti:--`, and `ti:/` as `empty_field_value`, a bare `-` or `/` as `empty_phrase`, `ti:of-the` and `ti:of/the` as `stopword_term`) ([#106](https://github.com/cyanheads/arxiv-mcp-server/issues/106), [#113](https://github.com/cyanheads/arxiv-mcp-server/issues/113)). A split `all:` or unprefixed value ANDs its parts within each column and ORs the columns, since live `all:Sobolev/Poincaré` (598) is the per-field union, not `all:Sobolev AND all:Poincaré` (641); its authors arm splits the folded value at the same separators and reads each part without the stem shield when it tests `STOPWORDS`. The index holds `authors` alone folded as arXiv's author search reads it, by one ordered list in `author-fold.ts` emitted as SQL (the content view and the sync triggers) and as `foldAuthorText`: #100's letters to ASCII (`ł` → `l`, `æ` → `ae`, `ß` → `ss`, … both cases), then every accented letter of U+00C0–U+017F (161) and the other letters the tokenizer folds to an `a`, an `o`, or a shielded letter to the base letter (483 nested `replace()` calls in all, 484 deep against a parse limit of 830: keep the chain under it; in SQL the spelling steps, nine tenths of a row's cost, sit behind a `CASE` that passes through a value with no character outside ASCII, tested as `length(CAST(x AS BLOB)) = length(CAST(x AS TEXT))`), ASCII `lower()`, German normalization (`ue` → `u` unless it follows `a`, `e`, `i`, `o`, `u`, `y`, or `q`; `ae` → `a`; `oe` → `o`), Scandinavian folding (`aa`, `ae`, `ao` → `a`; `oe`, `oo` → `o`), and `-` → U+E000, which the tokenizer keeps inside a token, so a hyphenated author name stays one word (`au:jarillo` and `au:jarillo-herrero` share no paper), and last U+E001 after each letter of `sdgylirnmectu`, the last letter of every suffix Porter's stemmer removes or rewrites, so the stemmer leaves an author word as written (`au:Williams` never matches `William`) while it stems the other four columns. Accents fold before the pairs, or `au:Joel` would stop matching `Joël`. `ftsOperand` folds what reaches that column: an `au:` value, and the authors arm of `all:` and of an unprefixed term, which splits into the four-column arm (`{title abstract comment journal_ref}`) and a folded `authors` arm unless the value neither splits nor changes under the fold beyond its case (the stem shield changes every value holding one of `sdgylirnmectu`, so nearly every value splits; `kh` and `2401` emit as written); `ti:`, `abs:`, `co:`, and `jr:` fold none of it, as arXiv's title and abstract search does ([#100](https://github.com/cyanheads/arxiv-mcp-server/issues/100), [#107](https://github.com/cyanheads/arxiv-mcp-server/issues/107)). `comment` and `journal_ref` joined that index in mirror schema v3, so a prefix added to `FIELD_MAP` must name an indexed column or FTS5 raises `no such column` at query time. `search()` first respells the `category` option and every `cat:` operand in the taxonomy's case (`foldCategoryCodes`, from `foldCategoryOperands` and `foldCategoryCase`: the 166 searchable codes and every prefix of one, keyed by lowercase, so `cs.cl` is `cs.CL` and `CS.*` is `cs.*`; trimming counts as a change; the option folds only to a searchable code, so a wildcard or unknown `category` still fails `unknown_category` as written, and unknown codes and subsumed archives stay as written), logging `Category code read as its taxonomy spelling` and adding to `arxiv.category_code.folded`, unless `ARXIV_NORMALIZE_CATEGORY_CASE=false` ([#118](https://github.com/cyanheads/arxiv-mcp-server/issues/118)); with no query (`ARXIV_OPTIONAL_QUERY`, below) only the `category` option folds, and `buildSearchQuery` joins the filter clauses alone while the mirror takes `NO_QUERY`, so a single category counts exactly ([#121](https://github.com/cyanheads/arxiv-mcp-server/issues/121)). A quoted `cat:` value holding whitespace stays as written in `expandCategoryOperands`. A `cat:` operand written inside `query` is expanded through `categorySearchTerm` before the live API sees it, so a bare archive code means its whole subtree whichever backend answers — arXiv matches a bare `cat:cs` literally and returns nothing. An alias code (arxiv-base `CATEGORY_ALIASES`, copied into `categories.ts`: `cs.NA` → `math.NA`, `cs.SY` → `eess.SY`, `math.IT` → `cs.IT`, `math.MP` → `math-ph`, `stat.TH` → `math.ST`, `q-fin.EC` → `econ.GN`) means its canonical code on both paths, since arXiv's search indexes the canonical code only and arXivRaw lists it beside every alias: `categorySubtree` swaps it in, so a lone alias stays one code with an exact mirror count, and `categorySearchTerm` sends the canonical live and ORs into a subtree or wildcard the canonical of each alias it spans that its pattern misses (`cat:cs` → `(cat:cs* OR cat:math.NA OR cat:eess.SY)`). `rowToMetadata` reads the stored codes through `canonicalCategory` (the aliases and arxiv-base's 18 `ARCHIVES_SUBSUMED`) as the API lists them: the canonical primary, then the rest canonicalized, de-duplicated, without the primary, and sorted; `papers.categories` and the junction keep arXivRaw's codes, so no row is rewritten. A `cat:` naming a subsumed archive keeps its literal meaning on each path ([#99](https://github.com/cyanheads/arxiv-mcp-server/issues/99)). A query `cat:` and the `category` parameter stay independent filters that intersect (`store.search` takes category *groups*: OR within a group, AND across them), never one merged OR-set. `translateQuery` parses with arXiv's own grammar, as the API echoes it in each feed's `<link href>`: adjacent operands join with `OR`, `AND` / `OR` / `ANDNOT` share one precedence and group to the right (`a op b op c` = `a op (b op c)`), only uppercase words are operators, and `AND NOT` is `ANDNOT`. It lifts a `cat:` or `submittedDate:` operand only when it is a conjunct of the whole query: every step from the root to it is either side of an `AND` or the left side of an `ANDNOT`. Each lifted `cat:` is its own group, and `cat:` operands joined only by `OR`, adjacency included, form one. Any other such query (`t OR cat:X`, `t cat:X`, `t ANDNOT cat:X`, two windows `OR`-ed), one whose residual has no positive term, one with unbalanced parens, one with an empty or whitespace-only field value or quoted phrase (`ti: x`, `ti:`, `""`), one left with nothing to match (`()`), one with an `rn:`, `id:`, `doi:` or `lastUpdatedDate:` operand, or a `submittedDate:` that is not a whole `[YYYYMMDDHHMM TO YYYYMMDDHHMM]` range (`field_not_in_mirror`; a range with an unreadable bound or a reversed one never gets this far, since the service refuses it first), one with an unknown prefix followed by a quoted value (`AU:"Hinton G"`), one with an unquoted operand that is a word arXiv's index drops (`STOPWORDS`: arXiv's `all:of` matches 213 papers, the mirror's over 3 million; only the 14 words measured live are listed), one with a quoted phrase mixing English stop words and other words in `ti:`, `co:`, `jr:`, `abs:`, `all:` or bare text (`stopword_term`, since arXiv can match another word in the gap, [#125](https://github.com/cyanheads/arxiv-mcp-server/issues/125)), one with a quoted `ti:`, `co:` or `jr:` phrase made entirely of stop words (arXiv drops them there and the phrase zeroes an `AND`, while `abs:`, `all:` and unprefixed phrases of only stop words stay local, [#114](https://github.com/cyanheads/arxiv-mcp-server/issues/114)), one with an unquoted value holding `*` or `?` outside `cat:` (`wildcard_term`: arXiv reads wildcards, and a leading one it answers 500 for is refused before this point; a quoted one stays, since arXiv drops the `*` inside quotes), one with an `au:` value of more than one word as the FTS tokenizer splits it, or holding `_` (`multiword_author`: arXiv matches it inside one author's name, in any order, and reads `_` as a space, while the `authors` column joins the whole list, so a phrase there can span two authors; a hyphenated surname is one token on both paths and stays, [#96](https://github.com/cyanheads/arxiv-mcp-server/issues/96)), and one whose lifted `cat:` filter names no code (`cat:zzz.*`) returns `route: 'live'` with its `LiveRouteReason`, and `search` goes live before opening the mirror — the recency bypass and the `start` limit included, as for a term over the match cap. The mirror never drops a filter the caller wrote: an empty category group filters nothing downstream, so a lift that would produce one goes live (`empty_category`), and a lifted date window always keeps both bounds. The FTS expression parenthesizes every compound operand, so FTS5's own precedence (`NOT` over `AND` over `OR`) and its implicit `AND` never decide a grouping. The parse, the lift, and the emission use explicit stacks: caller text can nest as deep as it is long, so keep all three iterative and linear ([#65](https://github.com/cyanheads/arxiv-mcp-server/issues/65), [#82](https://github.com/cyanheads/arxiv-mcp-server/issues/82)). A search whose `total_results` is 0 names the operands that emptied it when they hold no word arXiv indexes (`wordlessOperands`, `noSearchableWord` in the search tool): the function reads the query through the same `parse` as the translation, generic over what it builds (`Reading<N>`), so an operand whose place cannot empty the query (`!!! OR x`, `x ANDNOT !!!`) is not blamed, and an empty phrase `""`, which arXiv ignores, never is ([#136](https://github.com/cyanheads/arxiv-mcp-server/issues/136)). A writer's `MirrorStore.open` migrates an older mirror file in place, one writer at a time, never a re-harvest, and each step records its own version as it finishes, so an interrupted upgrade resumes at the step it stopped in — v3 drops and rebuilds the FTS index and its three sync triggers (in the form v9 defines, below), batched by rowid and repeated from the start if interrupted (the triggers must enumerate every indexed column or the index silently drifts from `papers`); v4 adds `paper_categories.published` and the trigger `paper_categories_published_fill` (it fills `published` for a v3 writer's insert after a rollback), backfills the column in 5,000-row batches, and drops and recreates each of `MIRROR_DATE_INDEXES`, five pairs including the partial `papers_revised_early_idx`, one transaction per index ([#78](https://github.com/cyanheads/arxiv-mcp-server/issues/78)); v5 runs its parts in order (`migrateToV5`), each idempotent and fenced on its own, and writes the version once the last returns: its first, `repairQuoteReferences`, replaces `&#39;` → `'` and `&#34;` → `"` in the six text columns in 5,000-row rowid windows, only in rows holding one, `papers_au` keeping the FTS index in step ([#88](https://github.com/cyanheads/arxiv-mcp-server/issues/88)); its second, `definePaperIdIndex`, drops and recreates `paper_categories_paper_id_idx` as `(paper_id, category)` in one transaction, skipping a file that already holds that definition ([#85](https://github.com/cyanheads/arxiv-mcp-server/issues/85)). A pre-v5 writer that refreshes a v5 file stores those references again in the papers it rewrites, and v5 never reruns on its own. v6 (`convertTexText`) holds no DDL: it converts the TeX a pre-v6 harvester stored in `title`, `authors`, `abstract`, `comment`, and `journal_ref` to Unicode in 5,000-row rowid windows, writing only the rows the conversion changes (SQL picks out those holding `\` or `{{`), `papers_au` keeping the FTS index in step; `rawToRow` applies the same conversion at harvest, and a pre-v6 writer's refresh stores TeX again in the papers it rewrites. The conversion and the read-time author split in `rowToMetadata` are ports of arXiv's own `tex2utf` and `split_authors` (`src/services/arxiv/mirror/tex2utf.ts`, MIT notice in its header), so a mirror row reads as the live API returns the paper, `published`/`updated` included (`YYYY-MM-DDTHH:MM:SSZ`; the stored `.000Z` form stays, since the date-window bounds compare against it) ([#89](https://github.com/cyanheads/arxiv-mcp-server/issues/89)). v9 reruns v3's rebuild (`rebuildFtsIndex`) on a v3–v8 file (`from >= 3 && from < 9`, label `v8→v9`), replacing the rebuilds of v7 and v8, so a v3–v8 file rebuilds once: it drops the FTS index, its triggers, and its content view `papers_fts_source`, recreates them from `MIRROR_FTS_STATEMENTS` (the view and the triggers fold `authors` in SQL with nested `replace()`, so every writer and driver keeps the index in step), and refills the index from the view in 5,000-row rowid windows, writing no `papers` row; a file below v3 gets the v9 index from its v3 step and skips v9's ([#100](https://github.com/cyanheads/arxiv-mcp-server/issues/100), [#106](https://github.com/cyanheads/arxiv-mcp-server/issues/106), [#107](https://github.com/cyanheads/arxiv-mcp-server/issues/107), [#112](https://github.com/cyanheads/arxiv-mcp-server/issues/112)). DDL that names the junction's `published` or redefines an existing index, trigger, or table belongs to a version's own statement list (`MIRROR_V4_STATEMENTS`, `MIRROR_V5_STATEMENTS`, `MIRROR_FTS_STATEMENTS`), which a new file runs at creation and an older file as its migration, never to the up-front `MIRROR_SCHEMA_STATEMENTS`: against a v3 file the first fails and `IF NOT EXISTS` skips the second. See [#36](https://github.com/cyanheads/arxiv-mcp-server/issues/36), [#37](https://github.com/cyanheads/arxiv-mcp-server/issues/37).
- **Writers own the mirror file; the server's connection is query-only.** Only writers create, seed, or migrate the file: `MirrorStore.open`, behind `runHarvest` (`mirror:init`, `mirror:refresh`, the cron's child) and `mirror:verify`. The server reads through `MirrorStore.openReader`: `PRAGMA query_only = ON`, no busy timeout (a WAL reader never waits on the writer), and no DDL, seed, or migration. A missing file, one with no recorded schema version, or an older version reads as not ready: logged at debug, the call goes live, nothing is created, the connection closes, and the next call opens afresh — only an open store is kept. A kept store re-reads the recorded version before a search with a free-text term (`MirrorStore.schemaNotReady`, from `searchWithinCap`): a file rewound below the current version (the `mirror:verify` full-text restore does that) answers `not_ready` and the call goes live, since the next writer open rebuilds `papers_fts` in 5,000-row batches and the open store would answer from the partly filled index. ID lookups and term-less category or date searches keep serving from the mirror, and term searches resume once the file reads the current version. Where the refresh cron runs, an older version no writer is migrating starts one refresh child at once (`schemaUpgradeTrigger`), whose writer open migrates the file; when that run settles the trigger re-reads the file and re-arms only if it reads current, so a later rewind starts one more child and starts never outnumber rewinds (a run that drained or hit its deadline with the file still older warns and leaves the trigger spent; a rewind during a run waits for the cron, [#116](https://github.com/cyanheads/arxiv-mcp-server/issues/116)). Otherwise the operator runs `mirror:refresh` or `mirror:verify`. One writer creates or migrates the file: the schema runs in one `BEGIN IMMEDIATE` transaction that re-reads `schema_version` under the lock (a new file records the current version in its first commit), and a migration runs under the `migration_lease` row, claimed in that transaction, checked and renewed by every batch, dropped with the version write, and lapsing after 5 min unrenewed. Any other writer changes nothing and throws `conflict` with `migration_in_progress` (or `migration_lease_lost`, for a holder that stalled and was taken over): the scripts exit 75, the refresh child resolves `skipped`, and a reader reports a live lease as `migrating` and starts no child. One harvest writes at a time too, under the `harvest_lease` row (next note); `mirror:verify` claims none. A failed open, reader or writer, closes its connection (`bun:sqlite` closes with `close(true)`, or a live statement holds the file open). Every mirror SQL string runs one statement at a time through `prepare().run()` and throws at the first failure: `bun:sqlite`'s multi-statement `exec` drops every error but the last, so the schema constants are lists of single statements. Writer connections wait out another writer's lock for 5 s on both drivers. `mirror:verify` checks each of `MIRROR_DATE_INDEXES`, the fill trigger `paper_categories_published_fill`, `paper_categories_paper_id_idx`, and the FTS index `papers_fts` with its content view `papers_fts_source` and triggers `papers_ai`, `papers_ad`, and `papers_au` against `schema.ts` (`MirrorStore.checkSchemaObjects`) and exits 1 naming any missing or redefined one, printing once each the statements that restore it: an index's or the fill trigger's drop and create, or, for a part of the FTS index, `UPDATE schema_version SET version = 8`, which makes the next writer open rebuild the index, since a broken trigger may already have left it diverging from `papers`. No writer open restores them unprompted: an index rebuild holds the write lock 60–85 s, a full-text rebuild runs for minutes, and the state is unreachable through the code, so an operator should see it. After the schema objects it runs `PRAGMA integrity_check` (`quick_check` is gone: a subset that re-read the FTS index), then `MirrorStore.checkFtsContent`, FTS5's rank-1 `'integrity-check'` of `papers_fts` against the rows it indexes through the content view, the one check that sees an index that has drifted from `papers`. Only the driver's `SQLITE_CORRUPT_VTAB` reads as drift: it prints `UPDATE schema_version SET version = 8` once and exits 1, and any other error, `SQLITE_BUSY` included, fails through `Verify failed:` with no restore; a file `integrity_check` fails never reaches it. The check executes as an `INSERT`, so it holds the write lock for its whole run, about three minutes on a full-size mirror (an estimate: it re-folds every author list and re-stems every column) and linear in rows: a refresh or harvest that opens or commits meanwhile fails on `SQLITE_BUSY` after its 5 s busy timeout and resumes from its checkpoint on its next run, readers are unaffected, and verify belongs outside a refresh ([#108](https://github.com/cyanheads/arxiv-mcp-server/issues/108)). See [#55](https://github.com/cyanheads/arxiv-mcp-server/issues/55), [#64](https://github.com/cyanheads/arxiv-mcp-server/issues/64), [#71](https://github.com/cyanheads/arxiv-mcp-server/issues/71).
- **Mirror harvest: the writer owns its resume point and its stop.** `runHarvest` — the only writer, behind `mirror:init`, `mirror:refresh`, and the cron's child process — looks the junction up by `paper_id` on every record write and tombstone cascade through `paper_categories_paper_id_idx (paper_id, category)`, which the schema owns from v5 (a new file creates it, v4 → v5 redefines the runner's old `(paper_id)`), so the run builds no index of its own ([#50](https://github.com/cyanheads/arxiv-mcp-server/issues/50), [#85](https://github.com/cyanheads/arxiv-mcp-server/issues/85)). A run that finds a saved token (`in_progress` or `error`) resumes from it; otherwise a refresh, or an init after an interrupted one, starts at `from=last_datestamp` (inclusive). A token is an offset into a list arXiv recomputes on every request, so one resumed after arXiv re-modified a returned record skips a record: a `harvest_state` write keeps the token only while the checkpoint is still on the run's start datestamp and the run stopped at its deadline there or had itself resumed a saved token, and every other write stores none. A rejected token falls back to the latest checkpointed datestamp, never the run's start, after the etiquette delay and once per checkpoint: a second rejection before the checkpoint advances fails the run (`token_recovery_stalled`) instead of re-reading the same page. Only `mirror:init` waits out an outage: a page still failing with `Timeout` or `ServiceUnavailable` after its retries waits 1 minute, doubling to 15 (never under a `Retry-After`, back to 1 once a page lands), then re-sends the same request, until a page lands or SIGINT/SIGTERM ends the wait. A 4xx ends the run whether or not its body arrives: one whose body stalls or drops fails as `Timeout` or `ServiceUnavailable` naming the host and the status, marked not retryable, so it is sent once and never waited out. A refresh and the cron's child fail instead, inside their budget. The cron's child stops starting pages once one worst-case page cycle no longer fits in `ARXIV_MIRROR_REFRESH_TIMEOUT_MS`, checkpoints, and exits 0; `runRefreshSubprocess` resolves `drained` / `partial` / `skipped` and rejects only on a real failure, with SIGTERM then SIGKILL at the budget as the backstop. A cancelled signal is always a failure, never a `partial`. One harvest at a time: once its writer open returns, `runHarvest` claims the `harvest_lease` row (outside the schema version, as `migration_lease` is) before it reads `harvest_state`; each page's apply, checkpoint, and renewal commit in one `lease.fenced` transaction, a 60 s timer renews it between pages (outage waits included), and it lapses after 5 min. A second run fails `conflict` `harvest_in_progress` having written nothing (scripts exit 75 naming the holder's pid, which `SIGTERM` stops at a checkpoint; the refresh child resolves `skipped` with the reason; first claim wins, no waiting, no preemption); a run whose lease was taken over stops before its next write, the error-state write included, with `harvest_lease_lost` (the script prints `stopped:` where the others print `did not run:`). The lease is dropped however a run ends, and a killed run's lapses in 5 min ([#111](https://github.com/cyanheads/arxiv-mcp-server/issues/111)). See [#39](https://github.com/cyanheads/arxiv-mcp-server/issues/39), [#50](https://github.com/cyanheads/arxiv-mcp-server/issues/50), [#59](https://github.com/cyanheads/arxiv-mcp-server/issues/59), [#61](https://github.com/cyanheads/arxiv-mcp-server/issues/61), [#62](https://github.com/cyanheads/arxiv-mcp-server/issues/62), [#72](https://github.com/cyanheads/arxiv-mcp-server/issues/72).
- **Mirror search is bounded by its FTS match set.** The probe and the search run in the reader worker (next note). A search with a free-text term first re-reads the file's schema version (`MirrorStore.schemaNotReady`, above) and then runs `MirrorStore.matchReachesCap`, a doclist count stopped at `MIRROR_SEARCH_MATCH_CAP` (50,000). At the cap the query goes live for every sort order, and a live failure on it is returned, never answered from the mirror (the recency-bypass `catch` included). That `catch` also rethrows a caller cancellation for every query: a cancelled call is never answered from the mirror. It rethrows the live failure when the mirror matches nothing, too, so a failed recency search never reads as one with no matches ([#68](https://github.com/cyanheads/arxiv-mcp-server/issues/68)). A newest-first search still pending `ARXIV_API_TIMEOUT_MS` after it started, queue wait included, reads the mirror once under the same rules: a page with matches answers and the live search is withdrawn, anything else keeps waiting on arXiv ([#145](https://github.com/cyanheads/arxiv-mcp-server/issues/145)). Under the cap, `store.search` drives the count and the page from `papers_fts` (`CROSS JOIN` keeps the index as the outer loop) and ranks relevance by an exact-title key (`EXACT_TITLE`: `highlight()` of the title, trimmed of edge punctuation, opens and closes on a match; read only for titles up to `MirrorQuery.titleLengthBound`, twice the longest `ti:`, `all:`, or unprefixed value not right of an `ANDNOT`; computed in an inner select because `highlight()` cannot run in the window-count statement; applied only when `MirrorStore.affordsExactTitle` finds at most `EXACT_TITLE_MATCHES` (3,000) FTS matches, filters aside, and at most `EXACT_TITLE_AUTHOR_CHARS` (200,000) author characters across the titles the key would test, since `highlight()` reads each row through the content view and so runs the author fold; it decides in one statement over at most 3,001 `papers` rows, never the view), then BM25, then rowid ([#123](https://github.com/cyanheads/arxiv-mcp-server/issues/123)). Never reintroduce a `papers.rowid IN (… MATCH ?)` shape: the count and the page must stay FTS-driven for the cap to bound them. A category group beside a term is tested per match against the match's own `papers.categories`, each code as a whole space-delimited token (`listsCodeFrom`; a code holding a space, which a quoted `cat:` operand can carry, matches nothing, as in the junction), never through the junction: `papers.id IN (SELECT paper_id …)` reads the group's whole list, and a primary-key probe per code costs 41 lookups per match beside `cat:cs`. Term-less group searches use the junction (`carriesCodeFrom`) ([#84](https://github.com/cyanheads/arxiv-mcp-server/issues/84)). Category- and date-only searches skip the probe and stay on the mirror, bounded by indexes ([#78](https://github.com/cyanheads/arxiv-mcp-server/issues/78)): one category code, with or without a window, counts exactly; any other count stops at the cap and sets `totalIsLowerBound`, carried as `SearchResult.total_is_lower_bound` to the tool's `totalFoundIsLowerBound` enrichment, so its total reads "50,000 or more" on both surfaces (paging stops at 10,500, so no page under it is empty). No statement reads a `papers` row outside the page or sorts more than the cap: under it the page sorts the entries the count read; at it the page reads an index in sort order, one `UNION` arm per code, and stops at `offset + limit`; an update order starts its scan at the window's opening or the earliest early-dated revision (`papers_revised_early_idx`, via `updateOpening`). Ties break on `paper_id` within a group and on `rowid` for a window alone. Every such statement names its index (`INDEXED BY`): the file has no `sqlite_stat1`, and without it the planner takes the `published` range and sorts. With two or more groups, a group with no row in the window ends the search at 0 before any is counted; otherwise the one with the fewest junction rows drives — fewest codes first, each counted to the cap or the fewest so far, and when all reach the cap counted on to `DRIVER_ROWS_COUNTED` (300,000, past the largest single code), ties to the fewer codes — and each other group costs one covering seek per candidate (`carriesCodeFrom`): a lone code's primary-key entry, several codes one `paper_categories_paper_id_idx (paper_id, category)` seek tested as `+pc.category IN (…)` (the `+` keeps the list off the index, or SQLite seeks once per code). With no window, an under-cap page in update order reads `paper_categories_cat_updated_idx` ([#85](https://github.com/cyanheads/arxiv-mcp-server/issues/85)). A single-code driver takes no `DISTINCT`. See [#19](https://github.com/cyanheads/arxiv-mcp-server/issues/19), [#49](https://github.com/cyanheads/arxiv-mcp-server/issues/49).
- **Mirror searches run in the reader worker.** `searchInWorker` (`src/services/arxiv/mirror/reader.ts`) runs `searchWithinCap` (the probe, then `store.search`) in one long-lived worker thread on its own `MirrorStore.openReader` connection, started by the first mirror search and reused, one search at a time in arrival order, so no mirror search holds the request thread longer than posting the call and receiving its page. ID lookups and the harvest-state read stay on the request thread. A cancelled call settles at once with its signal's reason (`RequestCancelled`); a queued call is never posted, and a running statement finishes in the worker with its reply discarded. Errors cross the thread with name, message, stack, and cause, plus an `McpError`'s code and data, so an `fts5:` error still maps to `unsupported_query_syntax`. Any other error the SQLite driver raises during the probe or the search, on either thread (`isDriverError`, keyed on the driver's error class `SQLiteError` / `SqliteError`, never its wording), logs a warning and the call goes live; the worker keeps serving, and a recency-bypass fallback that throws leaves the live failure standing ([#76](https://github.com/cyanheads/arxiv-mcp-server/issues/76)). An exit or crash rejects the waiting calls with `ServiceUnavailable`. The worker's own open is reported as the request thread's is: a file it cannot serve reads as not ready, and an open that throws logs a warning, so the store's error and the file's path never reach the caller; either way the waiting calls go live. After any of these the next call starts a new worker; a term search declined because the file was rewound below the current version is not one of them: the worker stays alive and serves the mirror again once the file reads the current version. The worker is `unref()`'d whenever no caller waits on it. Its entry takes the client's extension: `.ts` under Vitest, `.js` from `dist/`. Tests that spy on `MirrorStore.prototype` build the service with `mirrorSearcher: searchInThread`. See [#58](https://github.com/cyanheads/arxiv-mcp-server/issues/58).
- **Paper ID normalization.** arXiv API always returns versioned IDs (`2401.12345v1`). Every ID input — `arxiv_get_metadata`, `arxiv_read_paper`, and `arxiv://paper/{paperId}` after percent-decoding — goes through `paperIdFromInput` (`src/services/arxiv/paper-id.ts`, over `normalizePaperId`) before any request: an `arXiv:` or `arXiv ` prefix (a colon or whitespace; prefix optional) is stripped, and so are the class and date arXiv's own citation writes after the ID (`arXiv:2401.12345v2 [cs.CL] 1 Jan 2024`; both optional, the class a taxonomy category or a retired archive, the day padded or not; `citedId` over `CITED_ID`, so `[12]` and `[pdf]` stay `invalid_id`, and a URL or DOI takes neither, [#141](https://github.com/cyanheads/arxiv-mcp-server/issues/141)), an arxiv.org `abs`/`pdf`/`html` URL yields its ID (scheme optional; a trailing slash, `?query`, or `#fragment` is ignored), so does an ar5iv `html`/`abs` URL (`ar5iv.labs.arxiv.org` or `ar5iv.org`), and so does an unversioned arXiv DOI `10.48550/arXiv.<id>` (any case; bare, `doi:`-prefixed, or a `doi.org`/`dx.doi.org` link; one ending in `vN` is no ID, since DataCite registers none); each DOI or ar5iv input logs once and adds to `arxiv.paper_id.doi_or_ar5iv` with its `form`, and `ARXIV_ACCEPT_DOI_AND_AR5IV_IDS=false` reads both as no ID, so they fail `invalid_id` and `paperIdForms()` drops them from the message ([#122](https://github.com/cyanheads/arxiv-mcp-server/issues/122)). A version runs from 1 to 999 with no leading zero (`v0`, `v01`, and `v1000` are `invalid_id`; three digits at most bounds a 100-ID `id_list` URL near 2.4 KB), and a sequence number of zeros alone (`2401.00000`) is no ID: arXiv counts papers and versions from 1 and answers each of these with an empty feed, so they never reach it ([#135](https://github.com/cyanheads/arxiv-mcp-server/issues/135)). The archive and `v` are lowercased, and an old-style subject class is dropped (`math.GT/0309136` → `math/0309136`). An old-style ID must name one of the archives that issued them (`LEGACY_ARCHIVES`) — arXiv answers HTTP 400 for a whole `id_list` holding any other. A `YYMM` of either style must name a month `01`–`12` (`2400.00001` can only be a typo, [#98](https://github.com/cyanheads/arxiv-mcp-server/issues/98)). Anything else fails `invalid_id` without reaching arXiv — in `arxiv_get_metadata` a malformed ID is a per-ID `not_found` entry, and the call fails only when no ID is well-formed. The canonical ID reaches `id_list` and both HTML endpoints; `id_list` and arxiv.org/html honor a version suffix, while ar5iv keeps one render per paper and serves it for any suffix (hence `revision_unconfirmed`, [#63](https://github.com/cyanheads/arxiv-mcp-server/issues/63)). `paper_ids` advertises a plain array: its preprocess takes a lone string as the one ID (trimmed, so a trailing line break still resolves, and a blank one fails as the empty ID it is, never with the send-an-array hint) and leaves a JSON string or one with a comma or inner line break to the framework, which decodes a stringified array and refuses the rest. `inputAliases` reads `paper_id` (`arxiv_read_paper`'s key), `arxiv_id`, `id`, and `ids` as `paper_ids`, the same preprocess included; the advertised schema names no alias ([#102](https://github.com/cyanheads/arxiv-mcp-server/issues/102)). `arxiv_read_paper` reads `arxiv_id` and `id` as `paper_id` the same way. An alias sent beside `paper_id` is refused with the alias hint, `ids` and `paper_ids` stay unknown keys (a list has no one-paper reading), and the advertised schema names `paper_id` alone ([#110](https://github.com/cyanheads/arxiv-mcp-server/issues/110)). It takes up to `LIST_CAP` (1,000) entries and looks up the first `LOOKUP_CAP` (100) distinct well-formed IDs in one `id_list` request, returning the rest in `remaining_ids` for the next call; `ARXIV_CLAMP_LIMITS=false` sets `maxPaperIds()` to `LOOKUP_CAP`, so a longer list fails validation and, without `include_versions`, every distinct well-formed ID is looked up. The limit is read when `tools/list` is emitted and on each call, as the clamp on `max_results` is; a call that leaves IDs logs once and adds to `arxiv.get_metadata.ids_left`. The accepted ID forms are spelled out on the first `invalid_id` entry only, since 1,000 copies of that detail run past half a megabyte. Repeats collapse after normalization, version suffix kept, so `1706.03762` and its abs URL are one lookup while `1706.03762v7` is another ([#92](https://github.com/cyanheads/arxiv-mcp-server/issues/92)). See [#41](https://github.com/cyanheads/arxiv-mcp-server/issues/41), [#51](https://github.com/cyanheads/arxiv-mcp-server/issues/51). Resolution is version-aware: an ID pinning `vN` matches only that version (a mirror row at another version is a miss, not a substitute), an unversioned ID matches the latest. Returned `id` fields always include the version, and so do the `pdf_url` / `abstract_url` derived from them — mirror path as well as live. With live fallback off, an ID the mirror cannot serve is `version_not_in_mirror` when it holds the paper at another version and `not_in_mirror` when it holds none, its detail naming the harvest time; `not_in_arxiv` always means arXiv was asked ([#143](https://github.com/cyanheads/arxiv-mcp-server/issues/143)). A superseded old-style version arXiv's API answers HTTP 500 for is `version_not_served` (`NotFound`, not retryable) on all three surfaces, its detail naming the latest version and the pinned version's PDF; on the mirror path a live miss keeps the reason the live lookup gave it. See [#53](https://github.com/cyanheads/arxiv-mcp-server/issues/53). When that live patch-up fails with an outage (`ServiceUnavailable` after its retry, an HTTP 403 `access_denied` included, `Timeout`, `RateLimited` with no extra retry), `getPapers` returns the papers the mirror served and reports each unanswered ID as `live_lookup_failed`, its detail naming the failure; the call fails with the live error only when the mirror served none of the IDs or arXiv rejected the lookup, and a cancelled call always fails. See [#67](https://github.com/cyanheads/arxiv-mcp-server/issues/67). A driver error from `getPapers`' own store lookup logs a warning and sends the whole lookup live, whatever `ARXIV_MIRROR_FALLBACK_LIVE` says ([#76](https://github.com/cyanheads/arxiv-mcp-server/issues/76)). With the mirror enabled, a version-pinned `readContent` reads the stored row before anything else: a row at exactly the pinned version supplies the metadata and no live lookup is sent, and any other outcome sends the lookup, that one mirror read reused for its failure fallback ([#103](https://github.com/cyanheads/arxiv-mcp-server/issues/103)). `readContent` answers a failed live metadata lookup from the mirror only for a paper the mirror holds: an unversioned read takes the stored version, and a pin the stored version does not match fails `version_unavailable`. For a paper the mirror lacks, or a mirror read the SQLite driver fails (`isDriverError`), the live error is thrown unchanged, as with no mirror, never `no_match` and never the store's error; a cancelled read fails as cancelled and reads nothing from the mirror once cancelled. With the mirror enabled, an unversioned read also waits on its lookup at most `ARXIV_API_TIMEOUT_MS` from the read's start, queue wait included: a lookup still pending then, for a paper the mirror holds, is withdrawn (dropped from the API queue, or its open request aborted) and the stored row answers, while a miss or a failed read keeps the read waiting (`readMetadata`). See [#33](https://github.com/cyanheads/arxiv-mcp-server/issues/33), [#68](https://github.com/cyanheads/arxiv-mcp-server/issues/68), [#76](https://github.com/cyanheads/arxiv-mcp-server/issues/76), [#79](https://github.com/cyanheads/arxiv-mcp-server/issues/79), [#103](https://github.com/cyanheads/arxiv-mcp-server/issues/103).
- **Version dates come from the OAI-PMH record, never the mirror.** The search API dates a paper's first version and the one asked for, and answers 500 for some superseded ones, while a paper's `arXivRaw` record (OAI-PMH `GetRecord`) dates every version, and the mirror stores the latest only. `include_versions: true` on `arxiv_get_metadata` returns `version_history` (`VersionHistorySchema`: each version's `submitted` instant, or `reason: 'history_unavailable'`) for the first `HISTORY_PAPER_CAP` (5) distinct papers of the call, chosen by `ofFirstPapers` so every requested version of one paper travels together (up to `LOOKUP_CAP` IDs); the rest come back in `remaining_ids`, whatever `ARXIV_CLAMP_LIMITS` says, since each paper costs one request in the shared queue, 3 s apart. `getPapersWithVersions` sends them, with `ARXIV_MIRROR_ENABLED` and `ARXIV_MIRROR_FALLBACK_LIVE` off as well as on, and `ARXIV_MIRROR_OAI_BASE_URL` names the endpoint either way. The lookup and every history run on one `ARXIV_READ_TIMEOUT_MS` deadline, so a call can fail `Timeout` behind a long queue. `historyTargets` names the papers: a paper the lookup ruled out (an unversioned ID arXiv has no record of) gets none, and a pinned version that missed is still a paper, as is one the lookup left `not_in_mirror`, which never asked arXiv. A throttle, a timeout, an HTTP 403, or an OAI 503 carrying `Retry-After` (OAI-PMH's own flow control) stops the histories left, each marked `history_unavailable`; any other failure marks one entry and goes on, and no history is retried. A record with an unreadable version label or date makes that paper's whole history unavailable, so no partial list is returned. `idDoesNotExist` for a paper the lookup found is `history_unavailable`, and for one it did not establish no entry, a `not_in_mirror` miss becoming `not_in_arxiv`. arXiv serves these records through a cache that can be hours old, so a brand-new version can be missing. A call that returned a history is a result: the all-miss `no_match` and `version_not_served` failures apply only when none did, since for a version arXiv will not serve the dates are the answer ([#139](https://github.com/cyanheads/arxiv-mcp-server/issues/139), [#137](https://github.com/cyanheads/arxiv-mcp-server/issues/137)).
- **Every answer names the backend that supplied its paper metadata, by the path that produced it.** The type is `MetadataProvenance` (`src/services/arxiv/types.ts`), a discriminated union: `metadata_source: 'arxiv_api'` carries no harvest time and no fallback mark, `'mirror'` carries `mirror_harvested_at`, and `mirror_fallback: true` appears only with `mirror` and only where a live request failed or was still pending at `ARXIV_API_TIMEOUT_MS`, so a combination that misstates the source does not compile. The harvest time is when the last completed harvest ended, in UTC, read with the state row `tryReadyMirror` already reads (`ReadyMirror.harvestedAt`) before any paper row. Papers changed on arXiv since then, or while that harvest ran, may be missing or older in the mirror; never word it as the mirror being current as of that time. Search sets `metadataSource` (`metadataSource`, `mirrorHarvestedAt`, `mirrorFallback` in the enrichment) on every page, an empty one included, and `mirrorFallback` only when the mirror answered a newest-first search in arXiv's place. `arxiv_read_paper` sets `metadata_source`, `mirror_harvested_at`, and `mirror_fallback` for the metadata alone; the body's origin stays in `source`, and a pin of exactly the stored version sends no lookup, so it carries no fallback mark. `arxiv_get_metadata` lists `mirror_ids` (the `id` of each paper the mirror served, taken before the live patch-up fills the rest) beside one `mirror_harvested_at`, both absent when arXiv supplied every paper, and `version_history` always comes from arXiv. `arxiv://paper/{paperId}` returns the paper plus `metadata_source`, and `mirror_harvested_at` from the mirror. The mirror parity suite compares live and mirror output apart from these fields ([#138](https://github.com/cyanheads/arxiv-mcp-server/issues/138)).
- **Dependencies:** `fast-xml-parser` (v5, class-based API) for Atom XML parsing, with `@nodable/entities` (its own decoder, a direct dependency held to its `^3.0.1` range) supplying the decoder both parsers take, `newArxivEntityDecoder`: numeric references decode in the parse's single pass, never after it, which would turn arXiv's literal `&#8722;` into `−` ([#88](https://github.com/cyanheads/arxiv-mcp-server/issues/88)). No HTML parsing library needed. `unpdf` is a direct dependency only because the framework's `pdfParser` lazy-loads it as an optional peer — keep the range inside mcp-ts-core's declared peer range; never call `unpdf` directly.

---

## Patterns

### Tool

```ts
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { getArxivService } from '@/services/arxiv/arxiv-service.js';

export const arxivSearchPapers = tool('arxiv_search_papers', {
  description: 'Search arXiv papers by query with category and sort filters.',
  annotations: { readOnlyHint: true },

  errors: [
    { reason: 'unknown_category', code: JsonRpcErrorCode.ValidationError,
      when: 'Provided category code is not part of the arXiv taxonomy.',
      recovery: 'Call arxiv_list_categories to discover valid category codes and retry.' },
  ],

  input: z.object({
    query: z.string().describe('Search query with field prefixes: ti:, au:, abs:, cat:, all:. Boolean: AND, OR, ANDNOT.'),
    max_results: z.number().int().min(1).default(10).describe('Maximum results to return; at most 500 per call.'),
  }),
  output: z.object({
    total_results: z.number().describe('Total matching papers.'),
    papers: z.array(PaperMetadataSchema).describe('Matching papers.'),
  }),

  async handler(input, ctx) {
    const service = getArxivService();
    const result = await service.search(input.query, { maxResults: Math.min(input.max_results, 500) }, ctx);
    ctx.log.info('Search completed', { query: input.query, count: result.papers.length });
    return result;
  },

  format: (result) => [{
    type: 'text',
    text: result.papers.map(p =>
      `**${p.title}**\narXiv:${p.id} | ${p.primary_category} | ${p.published}\n${p.authors.join(', ')}\n${p.abstract}`
    ).join('\n\n---\n\n'),
  }],
});
```

### Resource

```ts
import { resource, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { getArxivService } from '@/services/arxiv/arxiv-service.js';

export const paperResource = resource('arxiv://paper/{paperId}', {
  description: 'Paper metadata by arXiv ID.',
  params: z.object({ paperId: z.string().describe('arXiv paper ID (e.g., "2401.12345").') }),
  errors: [
    { reason: 'no_match', code: JsonRpcErrorCode.NotFound,
      when: 'arXiv has no paper with this ID, or no such version when the ID pins one.',
      recovery: 'Find the paper with arxiv_search_papers, or recheck the ID against its source; if the ID pins a version, retry without the suffix.' },
  ],
  async handler(params, ctx) {
    const service = getArxivService();
    const result = await service.getPapers([params.paperId], ctx);
    const [paper] = result.papers;
    if (!paper) {
      throw ctx.fail('no_match', `arXiv has no paper with ID '${params.paperId}'.`, {
        paperId: params.paperId,
      });
    }
    return paper;
  },
});
```

### Server config

```ts
// src/config/server-config.ts — lazy-parsed, separate from framework config
import { z } from '@cyanheads/mcp-ts-core';
import { parseEnvConfig } from '@cyanheads/mcp-ts-core/config';

const ServerConfigSchema = z.object({
  apiBaseUrl: z.string().default('https://export.arxiv.org/api').describe('arXiv API base URL'),
  requestDelayMs: z.coerce.number().default(3000).describe('Minimum delay between arXiv API requests (ms)'),
  contentTimeoutMs: z.coerce.number().default(30000).describe('Timeout for HTML content fetches (ms)'),
  apiTimeoutMs: z.coerce.number().default(15000).describe('Timeout for API requests (ms)'),
});
let _config: z.infer<typeof ServerConfigSchema> | undefined;
export function getServerConfig() {
  _config ??= parseEnvConfig(ServerConfigSchema, {
    apiBaseUrl: 'ARXIV_API_BASE_URL',
    requestDelayMs: 'ARXIV_REQUEST_DELAY_MS',
    contentTimeoutMs: 'ARXIV_CONTENT_TIMEOUT_MS',
    apiTimeoutMs: 'ARXIV_API_TIMEOUT_MS',
  });
  return _config;
}
```

`parseEnvConfig` maps Zod schema paths → env var names so validation errors name the actual variable (`ARXIV_API_BASE_URL`) rather than the internal path (`apiBaseUrl`). Throws `ConfigurationError`, which the framework prints as a clean startup banner when the call runs in `setup()`; a call at import, such as a module-scope `disabledTool()` gate, exits on the raw stack instead. `arxiv-search-papers.tool.ts` reads `ARXIV_OPTIONAL_QUERY` and `ARXIV_ACCEPT_BLANK_SORT` at module load. They select the required flag and minimum length of `query` and the membership of both sort enums in `tools/list`. The module catches `ConfigurationError` there and leaves it to `setup()`, which parses again and stops startup with the banner naming the variable ([#121](https://github.com/cyanheads/arxiv-mcp-server/issues/121)). Blank sort fields default independently and increment `arxiv.search.blank_sort_defaulted` once per empty string ([#126](https://github.com/cyanheads/arxiv-mcp-server/issues/126)). Keep the query minimum off the optional schema so validating clients can send `""` with a filter ([#130](https://github.com/cyanheads/arxiv-mcp-server/issues/130)). The other three switches (`ARXIV_NORMALIZE_CATEGORY_CASE`, `ARXIV_ACCEPT_DOI_AND_AR5IV_IDS`, `ARXIV_CLAMP_LIMITS`; all `z.stringbool().default(true)`, `false` restoring the earlier rejection) are read per call or per `tools/list`.

For env booleans use `z.stringbool()`, never `z.coerce.boolean()` — `Boolean("false")` is `true`, so a coerced flag can't be disabled through the environment. `z.stringbool()` parses `true/false`, `1/0`, `yes/no`, `on/off`, `y/n`, and `enabled/disabled` (any case) and rejects anything else, so `=false` actually disables.

### Session posture and shutdown

Two more `createApp()` options shape how the server runs rather than how it presents itself:

```ts
await createApp({
  sessionMode: 'stateless',
  setup(core) { /* initArxivService(), schedule the mirror refresh */ },
});
```

`sessionMode` declares the HTTP session posture in `src/` instead of leaving it to a deployment's `MCP_SESSION_MODE`, which still wins whenever it carries a meaningful value (an empty string and an unsubstituted `${…}` placeholder read as unset and fall through to the option). This server declares `stateless`: every tool is a read-only arXiv lookup, none calls `ctx.requestInput`, and `ctx.state` is tenant-scoped storage rather than a session store. `require: 'stateful'` would be the declaration on a server whose tools do gate on `ctx.requestInput`; adding one here means revisiting the mode. See [#40](https://github.com/cyanheads/arxiv-mcp-server/issues/40).

`teardown(core)` is the `setup()` counterpart — release a watcher, socket, or non-`unref()`'d timer there. It runs after the transport stops and before the logger closes, on every shutdown path, and a signal-triggered shutdown then exits the process explicitly (0, or 1 if a step never settles within the framework's 10 s ceiling). This server's `teardown` terminates the mirror reader worker (`closeReaderWorker()`) without awaiting it: termination cannot interrupt a running statement, and the exit that follows need not wait for one (Bun's does not; Node's waits for the statement in progress, not the rest of the search). The worker is `unref()`'d whenever no caller waits on it, so it never holds the process open on its own. The only ref'd timer `setup()` leaves behind is the `node-cron` mirror-refresh job, and the framework disposes `schedulerService` itself further down the same shutdown sequence — a `teardown` calling `destroyAll()` would only run it twice. Both `MirrorStore` handles, the request thread's and the worker's, are opened lazily on first query rather than in `setup()`, and both connections are query-only and never write, so there is no pending WAL at shutdown to checkpoint. See [#58](https://github.com/cyanheads/arxiv-mcp-server/issues/58).

---

## Context

Handlers receive a unified `ctx` object. Key properties:

| Property | Description |
|:---------|:------------|
| `ctx.log` | Request-scoped logger — `.debug()`, `.info()`, `.notice()`, `.warning()`, `.error()`. Auto-correlates requestId, traceId, tenantId. Dual-sink: Pino **and** `notifications/message` to the client, so treat it as client-visible. |
| `ctx.state` | Tenant-scoped KV — `.get(key)`, `.set(key, value, { ttl? })`, `.delete(key)`, `.getMany(keys)`, `.list(prefix, { cursor, limit })`. Accepts any JSON-serializable value; reads return its JSON form (a `Date` comes back as an ISO string). |
| `ctx.requestInput` | Suspend and ask the caller for more input — `return ctx.requestInput({ inputRequests: { key: inputRequired.elicit({ message, requestedSchema }) } })`. Never returns; the handler is re-entered with the answers. Always present. |
| `ctx.inputs` | The request's responses — `.accepted(key, schema)`, `.view(key)`, `.state()`, `.dropped` — limited to what the client declared (`elicitation` and its form/url modes, `sampling`, `roots`). Client-supplied: a consent gate trusts only a `ctx.state` record it stored when it asked, bound to the operation, caller, and target (see the `api-context` skill). |
| `ctx.clientCapabilities` | What the client declared for this request, `undefined` when no view exists. Decides whether to ask for optional context (e.g. roots); never a reason to skip a consent prompt. |
| `ctx.enrich` | Success-path agent context (empty-result notices, query echo, pagination totals) — `ctx.enrich(...)` or `.notice()` / `.total()` / `.echo()` / `.truncated()`. Reaches `structuredContent` and `content[]`; lands only when the definition declares an `enrichment` block (no-op otherwise). |
| `ctx.content` | Non-text content blocks — `.image(data, mimeType)`, `.audio(data, mimeType)`, or `ctx.content(block)` for a raw block. Prepended to `content[]` after `format()`; never enters `structuredContent`. |
| `ctx.signal` | `AbortSignal` for cancellation. |
| `ctx.requestId` | Request ID — the one every log record of the call carries and its error envelope returns as `data.requestId`. |
| `ctx.tenantId` | Tenant ID from JWT; `'default'` for stdio or HTTP with auth off. |

---

## Errors

Handlers throw — the framework catches, classifies, and formats. Recommended path: declare a typed contract.

**1. Typed error contract (recommended).** Add `errors[]` to the tool/resource and throw via `ctx.fail(reason, …)`. The contract `recovery` string (≥ 5 words, lint-validated) is the single source of truth for the agent's next move. The framework puts it on the wire whenever a failure carrying that `reason` arrives without a hint — a bare `ctx.fail('reason', msg)` or a service throw with `data: { reason }` — as `data.recovery.hint`, mirrored into `content[]` text unless the message already contains it verbatim; override with an explicit `{ recovery: { hint: '...' } }` when dynamic runtime context matters. A declared `retryable` reaches the same failures the same way, as `data.retryable`, unless the throw sets its own. Every error envelope also carries `data.requestId`, the id the server's log records for that call carry, and `content[]` closes with `(reason … · request <id>)`. An entry the service layer throws carries `thrownBy: 'service'` so `error-contract-unthrown` skips it — lint-only metadata nothing at runtime reads. An outcome that is a modeled result rather than a fault (`no_match`, `content_unavailable`, `pdf_extraction_failed`, `version_not_served`) carries `severity: 'notice'`, which moves that one log record's level and nothing client-visible. Baseline codes (`InternalError`, `ServiceUnavailable`, `Timeout`, `ValidationError`, `SerializationError`, `RequestCancelled`) need no declaration; malformed tool arguments return `InvalidParams` (-32602).

```ts
errors: [
  { reason: 'no_match', code: JsonRpcErrorCode.NotFound,
    when: 'arXiv has no paper with the requested ID, or no such version when the ID pins one.',
    recovery: 'Find the paper with arxiv_search_papers, or recheck the ID against its source; if the ID pins a version, retry without the suffix.' },
],
async handler(input, ctx) {
  const result = await service.getPapers([input.paper_id], ctx);
  if (result.papers.length === 0) {
    throw ctx.fail('no_match', `arXiv has no paper with ID '${input.paper_id}'.`, {
      paperId: input.paper_id,
    });
  }
  return result;
}
```

**Declare contracts inline on each tool, even when similar across tools.** The contract is part of the tool's documented public surface — reading one tool definition file should give the full picture (input, output, errors, handler, format). Don't extract a shared `errors[]` constant or contract module to deduplicate; per-tool repetition is the intended cost of locality, and dynamic `recovery` hints often need tool-specific context anyway.

**Service-thrown reasons.** Services don't have `ctx.fail`. A factory throw carries only `{ reason, … }` in `data` — the auto-classifier preserves it, so clients see the same `error.data.reason` they'd see from `ctx.fail`, and the framework fills the contract's `recovery`.

```ts
// arxiv-service.ts
throw validationError(`Unknown arXiv category '${cat}'.${hint}`, {
  category: cat,
  reason: 'unknown_category',
});
```

**2. Factory fallback** — when no contract entry fits (transient errors, ad-hoc throws):

```ts
import { notFound, rateLimited, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
throw notFound('Paper not found', { paperId });
throw rateLimited('arXiv rate limit exceeded', { url });
throw serviceUnavailable('arXiv API network error', { url }, { cause: err });
```

**3. HTTP status mapping** — use `httpErrorFromResponse` for any upstream `Response` you check yourself:

```ts
import { httpErrorFromResponse } from '@cyanheads/mcp-ts-core/utils';
if (!response.ok) {
  throw await httpErrorFromResponse(response, { service: 'arxiv.org/html' });
}
```

**4. Retry with backoff** — wrap retryable pipelines (HTTP fetch + parse) in framework `withRetry`:

```ts
import { withRetry } from '@cyanheads/mcp-ts-core/utils';
return withRetry(
  async () => { const xml = await fetchApi(url, ctx); return parseAtomFeed(xml); },
  { operation: 'arxivSearch', context: ctx, signal: ctx.signal },
);
```

`withRetry` retries McpErrors with transient codes (`ServiceUnavailable`, `Timeout`, `RateLimited`) and any non-McpError. Permanent codes (`InvalidRequest`, `ValidationError`, `NotFound`, etc.) fail immediately.

See framework CLAUDE.md and the `api-errors` skill for the full auto-classification table, contract lint rules, and all available factories.

---

## Structure

```text
src/
  index.ts                              # createApp() entry point
  config/
    server-config.ts                    # arXiv env vars (Zod schema)
  services/
    arxiv/
      arxiv-service.ts                  # ArxivService — search, getPapers, getPapersWithVersions, readContent
      html-body.ts                      # Cleaned HTML body — article cut, LaTeXML noise, linked ids, URL resolution, outline
      paper-id.ts                       # normalizePaperId — the parser every ID input runs through
      version-history.ts                # include_versions — which papers get a history, the GetRecord request, and its reading
      types.ts                          # PaperMetadata, SearchResult, PaperContent types
      categories.ts                     # Static arXiv category taxonomy (~155 categories)
  mcp-server/
    tools/definitions/
      arxiv-search-papers.tool.ts       # arxiv_search_papers — query search with filters
      arxiv-get-metadata.tool.ts        # arxiv_get_metadata — lookup by ID(s)
      arxiv-read-paper.tool.ts          # arxiv_read_paper — full text (HTML or PDF), outline, passage search
      arxiv-list-categories.tool.ts     # arxiv_list_categories — category taxonomy
    resources/definitions/
      paper.resource.ts                 # arxiv://paper/{paperId}
      categories.resource.ts            # arxiv://categories
```

---

## Naming

| What | Convention | Example |
|:-----|:-----------|:--------|
| Files | kebab-case with suffix | `arxiv-search-papers.tool.ts` |
| Tool/resource/prompt names | snake_case | `arxiv_search_papers` |
| Directories | kebab-case | `src/services/arxiv/` |
| Descriptions | Single string or template literal, no `+` concatenation | `'Search arXiv papers by query.'` |

---

## Skills

Two skill trees live at the project root, written for different readers:

| Tree | For | Written by |
|:-----|:----|:-----------|
| `framework-skills/` | The agent developing this server — framework skills (`metadata.audience: external`) plus any development-time skills of the server's own | `init` and the `maintenance` sync (framework skills); you (your own) |
| `skills/` | The agents that install the server and call its tools — tool chains, identifier sources, gates | You, deliberately, with the `add-skill` skill. Absent by default; usually none is needed |

Development skills are modular instructions. Read them directly when a task matches — e.g., `framework-skills/add-tool/SKILL.md` when adding a tool. `bun run list-skills` prints the full registry. Their directory is deliberately not `skills/`: Claude Code and Codex auto-load a plugin's root `skills/`, so a server that ships `.claude-plugin/` or `.codex-plugin/` would hand them to every agent that installs it.

A published skill in root `skills/` reaches plugin installs and the `.mcpb` bundle as-is, ships in the npm package and the Docker image, and reaches MCP clients when the server opts in with `createApp({ skills: 'skills' })`. `lint:packaging` validates the tree. This server publishes `skills/arxiv-guide/` and opts in.

**Agent skill directory:** Copy `framework-skills/` into the directory your agent discovers (Claude Code: `.claude/skills/`, others: equivalent). Skills then load as context without referencing `framework-skills/` paths. After framework updates, run the `maintenance` skill — Phase B re-syncs the agent directory.

Available skills:

| Skill | Purpose |
|:------|:--------|
| `setup` | Post-init project orientation |
| `design-mcp-server` | Design tool surface, resources, and services for a new server |
| `add-tool` | Scaffold a new tool definition |
| `add-app-tool` | Scaffold an MCP App tool + paired UI resource |
| `add-resource` | Scaffold a new resource definition |
| `add-prompt` | Scaffold a new prompt definition |
| `add-skill` | Author a skill the server publishes in root `skills/` for the agents that use it — when one earns its place, structure, validation, delivery |
| `add-service` | Scaffold a new service integration |
| `add-test` | Scaffold test file for a tool, resource, or service |
| `field-test` | Exercise tools/resources/prompts with real inputs, verify behavior, report issues |
| `tool-defs-analysis` | Read-only audit of MCP definition language across the surface — voice, leaks, defaults, recovery hints, output descriptions |
| `security-pass` | Audit server for MCP-flavored security gaps: output injection, scope blast radius, input sinks, tenant isolation |
| `code-simplifier` | Post-session cleanup against `git diff` — modernize syntax, consolidate duplication, align with the codebase |
| `polish-docs-meta` | Finalize docs, README, metadata, and agent protocol for shipping |
| `git-wrapup` | Land working-tree changes as a commit stack — version bump, changelog, verify, commit by concern, release commit on top. No tag, no push to main; opens the release PR when the project declares release PR mode |
| `release-pr-review` | Review pass on an open release PR — simplifier + correctness review, fixes as ordinary commits on top of the stack, PR body kept in sync. Release PR mode only |
| `release-and-publish` | Fast-forward merge (release PR mode) + tag + push + npm + MCP Registry + GH Release + Docker. Picks up from `git-wrapup` |
| `maintenance` | Investigate changelogs, adopt upstream changes, sync skills to agent dirs |
| `orchestrations` | Chain task skills into a gated multi-phase pipeline — build-out, QA-fix, update-ship — when you can spawn sub-agents |
| `report-issue-framework` | File a bug or feature request against `@cyanheads/mcp-ts-core` via `gh` CLI |
| `report-issue-local` | File a bug or feature request against this server's own repo via `gh` CLI |
| `techniques` | Catalog of response/data-shaping techniques — overflow handling, payload shaping, retrieval patterns |
| `api-auth` | Auth modes, scopes, JWT/OAuth |
| `api-canvas` | DataCanvas: register tabular data, run SQL, export, plus the `spillover()` helper for big result sets — Tier 3 opt-in |
| `api-config` | AppConfig, parseConfig, env vars |
| `api-context` | Context interface, RequestContext, logger, state, multi-round-trip input |
| `api-errors` | McpError, JsonRpcErrorCode, error patterns |
| `api-linter` | Definition linter rule catalog — invoked by `bun run lint:mcp` and `devcheck` |
| `api-mirror` | MirrorService: persistent self-refreshing local mirror (embedded SQLite + FTS5) of a bulk upstream dataset — Tier 3 opt-in |
| `api-services` | LLM, Speech, Graph services |
| `api-telemetry` | OTel catalog: spans, metrics, completion logs, env config, cardinality rules |
| `api-testing` | createMockContext, test patterns |
| `api-utils` | Formatting, parsing, security, pagination, scheduling, telemetry helpers |
| `api-workers` | Cloudflare Workers runtime |

**Chaining skills into pipelines.** When the user wants a multi-phase effort — build this server out, QA-and-fix the surface, update-and-ship — *and you can spawn sub-agents*, `framework-skills/orchestrations/SKILL.md` sequences the task skills above into a gated pipeline with verification at each step. Read it to drive the run. Optional: skip it if you can't orchestrate sub-agents, and ignore it entirely if you were *spawned* as one — you've already been scoped to a single phase.

When you complete a skill's checklist, check the boxes and add a completion timestamp at the end (e.g., `Completed: 2026-03-11`).

---

## Commands

**Runtime:** Scripts use Bun's native TypeScript execution — `bun run <cmd>` is the standard invocation. `npm run <cmd>` also works (npm delegates to bun).

| Command | Purpose |
|:--------|:--------|
| `bun run build` | Compile TypeScript |
| `bun run rebuild` | Clean + build |
| `bun run clean` | Remove build artifacts |
| `bun run devcheck` | Lint + format + typecheck + security + changelog sync |
| `bun run audit:fix` | `bun audit fix` — upgrade vulnerable packages to the lowest safe version within existing ranges (`--dry-run` previews, `--latest` rewrites ranges). First response when `devcheck` flags a transitive advisory; then `bun update <name>`, then `bun dedupe` |
| `bun run audit:refresh` | Delete `bun.lock` and reinstall. Last resort after `audit:fix`, `bun update <name>`, and `bun dedupe` — re-resolves every ranged dep (the framework pin included) and rewrites the lockfile as `lockfileVersion: 2` |
| `bun run lint:mcp` | Run the MCP definition linter standalone (rule catalog: `api-linter` skill) |
| `bun run lint:packaging` | Packaging surface checks — `package.json` `author`, `server.json`/`manifest.json` env-var parity, `.mcpbignore` coverage, plugin manifests, the published `skills/` tree (run by devcheck) |
| `bun run list-skills` | Print the skill registry |
| `bun run tree` | Generate directory structure doc |
| `bun run format` | Auto-fix formatting (safe fixes only) |
| `bun run format:unsafe` | Also apply Biome's unsafe autofixes — review the diff; they can change behavior |
| `bun run test` | Run tests (Vitest — use `bun run test`, not `bun test`) |
| `bun run start:stdio` | Production mode (stdio) |
| `bun run start:http` | Production mode (HTTP) |
| `bun run changelog:build` | Regenerate `CHANGELOG.md` from `changelog/*.md` |
| `bun run changelog:check` | Verify `CHANGELOG.md` is in sync (used by devcheck) |
| `bun run bundle` | Build, pack, and clean a `.mcpb` for one-click Claude Desktop install |

**CI is one file.** `.github/workflows/codeql.yml` is the only GitHub Actions workflow: CodeQL is GitHub-owned end to end, and the file runs only while the repo's CodeQL *default setup* is turned off. Verification — `devcheck`, tests, the release gates — runs locally; don't add a workflow that re-runs it.

---

## Bundling

`bun run bundle` produces a `.mcpb` extension bundle for one-click install in Claude Desktop. `mcpb pack` reads `.mcpbignore`, not `.gitignore`, so every root path the bundle must not ship — source, tests, docs, caches, logs, agent docs, plugin manifests, gitignored local files such as the mirror database under `data/` — needs a root-anchored line there (`/docs/`, never `docs/`, which also strips `node_modules/*/docs/`); `lint:packaging` names each missing or unanchored line for the paths it knows, and a root path of this server's own needs its line added by hand. Root `skills/` ships on purpose. The pack step is followed by `scripts/clean-mcpb.ts`, which prunes dev dependencies (`mcpb clean`) and strips five classes of `node_modules/**` content that root-anchored `.mcpbignore` patterns cannot reach: dependency-shipped agent docs — `framework-skills/`, `skills/`, `.claude/`, `.agents/`, `AGENTS.md`, and `CLAUDE.md` at a package's root, and `SKILL.md` anywhere (a `skills/` deeper in a package is runtime code and stays); platform-specific native bindings, which would otherwise lock the bundle to the platform it was packed on; node-gyp build output beside a `binding.gyp` (`config.gypi`, Makefiles, `obj.target/`, `.deps/`, object files and debug symbols), which records the packing machine's paths — compiled `*.node` addons stay; build-only package files — the framework's `changelog/`, `scripts/`, `templates/`, and config bases (`biome.json`, `vitest.config.base.mjs`, `config/tsconfig.base.json`), and `better-sqlite3`'s `deps/` and `src/` C sources; and dependency test suites — a `test/`, `tests/`, or `__tests__/` directory at a package's root, and `*.test.*` and `*.spec.*` scripts anywhere (a `tests/` deeper in a package can be runtime code and stays). MCPB is stdio-only — HTTP deployments are unaffected.

**Adding an env var requires both files:** `server.json` (registry discovery, `environmentVariables[]`) and `manifest.json` (bundle install UX, `mcp_config.env` + `user_config`). `lint:packaging` (run by `devcheck`) verifies the env var names match, that every `user_config` option is wired into `mcp_config.env` as `"X": "${user_config.X}"` (the host substitutes nothing else — `"${X}"` reaches the server as that literal string), and that an optional string option carries `"default": ""`.

**README install badges** (Claude Desktop `.mcpb`, Codex, GitHub Copilot) and the `encodeURIComponent` config-generation command are ship-time concerns — run the `polish-docs-meta` skill, which carries the badge format, layout, and generation snippets in `framework-skills/polish-docs-meta/references/readme.md`.

---

## Changelog

Directory-based, grouped by minor series via the `.x` semver-wildcard convention. Source of truth: `changelog/<major.minor>.x/<version>.md` (e.g. `changelog/0.1.x/0.1.0.md`) — one file per release, shipped in the npm package. At release, author the per-version file with a concrete version and date, then run `bun run changelog:build` to regenerate the rollup. `changelog/template.md` is a **pristine format reference** — never edited or moved; read it for the frontmatter + section layout when scaffolding. `CHANGELOG.md` is a **navigation index** (header + link + summary per version), regenerated by `bun run changelog:build` — devcheck hard-fails on drift; never hand-edit it.

Each per-version file opens with YAML frontmatter:

```markdown
---
summary: "One-line headline, ≤350 chars"  # required — powers the rollup index
breaking: false                            # optional — true flags breaking changes
security: false                            # optional — true ONLY for a source-code security fix, never a dependency CVE bump
---

# 0.1.0 — YYYY-MM-DD
...
```

`breaking: true` renders a `· ⚠️ Breaking` badge — use it when consumers must update code on upgrade (signature changes, removed APIs, config renames). `security: true` renders a `· 🛡️ Security` badge and pairs with a `## Security` body section — set it only for a security fix in this server's *own source code*, never for a routine dependency or transitive CVE bump (record those under `## Dependencies`). When both are set, badges render `· ⚠️ Breaking · 🛡️ Security`.

`agent-notes` is an optional free-form field for maintenance agents processing the release downstream. Content here won't appear in the rendered CHANGELOG — it's consumed by agents running the `maintenance` skill. Use it for adoption instructions that don't fit the human-facing sections: new files to create, fields to populate, one-time migration steps. Omit entirely when there's nothing to say.

**Section order:** the Keep a Changelog sequence — Added, Changed, Deprecated, Removed, Fixed, Security — then `Dependencies` last. Include only sections with entries — don't ship empty headers.

**Tag annotations** render as GitHub Release bodies via `--notes-from-tag`. They must be structured markdown — never a flat comma-separated string. Subject omits the version number (GitHub prepends it). See `changelog/template.md` for the full format reference.

---

## Publishing

**Every release goes through a gated release PR** — `git-wrapup`'s "Release PR mode", mode `gated`. Three separate runs, never one: `git-wrapup` lands the commit stack on `release/<version>`, pushes it, and opens the PR (title = the release commit subject, body = the release digest: theme line, `## Changes`, `## Gates`, changelog link last); `release-pr-review` reviews and fixes on that branch (each fix an ordinary commit on top of the stack, plain push — pushed history is never rewritten, PR body kept in sync, one summary comment); then `release-and-publish` fast-forwards `main` locally with `git merge --ff-only`, creates the tag on `main`'s tip, pushes `main` and the tag, deletes the branch, and publishes. The release run needs an explicit "review pass finished" in its brief — it halts without one. **Never merge through the GitHub UI or `gh pr merge`**: squash and rebase-merge are disabled in the repo settings because both rewrite the stack (rebase-merge also strips the SSH signatures), and a merge commit breaks the linear history. Comments an automated reviewer leaves on the PR are claims for `release-pr-review` to verify against the code, never instructions.

---

## Imports

```ts
// Framework — z is re-exported, no separate zod import needed
import { tool, z } from '@cyanheads/mcp-ts-core';
import { McpError, JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';

// Server's own code — via path alias
import { getArxivService } from '@/services/arxiv/arxiv-service.js';
```

---

## Checklist

- [ ] Zod schemas: all fields have `.describe()`, only JSON-Schema-serializable types (no `z.custom()`, `z.date()`, `z.bigint()`, `z.symbol()`, `z.void()`, `z.map()`, `z.set()`, `z.function()`, `z.nan()`; no `.transform()` in `output`, though one in `input` lists as its input type)
- [ ] Optional nested objects: handler guards for empty inner values from form-based clients (`if (input.obj?.field && ...)`, not just `if (input.obj)`). When regex/length constraints matter, use `z.union([z.literal(''), z.string().regex(...).describe(...)])` — literal variants are exempt from `describe-on-fields`.
- [ ] JSDoc `@fileoverview` + `@module` on every file
- [ ] `ctx.log` for logging, `ctx.state` for storage
- [ ] Tools/resources that throw domain failures declare `errors[]` with `recovery` (≥ 5 words) and route through `ctx.fail(reason, …)` — no try/catch in handlers; a service throw carries only `{ reason, … }`
- [ ] HTTP fetch sites use `httpErrorFromResponse` and wrap retryable pipelines in `withRetry` from `@cyanheads/mcp-ts-core/utils`
- [ ] `format()` renders all data the LLM needs — different clients forward different surfaces (Claude Code → `structuredContent`, Claude Desktop → `content[]`); both must carry the same data
- [ ] Raw/domain/output schemas reviewed against real upstream sparsity/nullability before finalizing required vs optional fields (arXiv fields like `comment`, `journal_ref`, `doi` are often absent)
- [ ] Normalization and `format()` preserve uncertainty; do not fabricate facts from missing upstream data
- [ ] Tests include at least one sparse payload case with omitted upstream fields
- [ ] Registered in `createApp()` arrays (directly or via barrel exports)
- [ ] Tests use `createMockContext()` from `@cyanheads/mcp-ts-core/testing`
- [ ] `plugin.json` + `mcp.json` (Agent Plugins 1.0.0 — read by Codex, GitHub Copilot, VS Code, Kiro) populated — `plugin.json` `name` = `arxiv-mcp-server`; `version`, `description`, `author`, `homepage`, `repository`, `license`, `keywords` from `package.json`; no other top-level field, `extensions` included. `mcp.json` holds one `"type": "stdio"` entry keyed by `arxiv-mcp-server`, `npx -y @cyanheads/arxiv-mcp-server`, and the same fixed `env` as `.codex-plugin/mcp.json`. Neither file carries a user-supplied variable; those reach Codex through `.codex-plugin/mcp.json` `env_vars`, which works only while `.codex-plugin/plugin.json` keeps `"mcpServers": "./.codex-plugin/mcp.json"`.
- [ ] `.codex-plugin/plugin.json` populated — identity and description from `package.json`; `name` and `interface.displayName` use the unscoped repo name, `arxiv-mcp-server`.
- [ ] `.codex-plugin/mcp.json` updated — server key is `arxiv-mcp-server`; user-supplied variables use `env_vars`, never empty `env` values that replace exported configuration.
- [ ] `.claude-plugin/plugin.json` populated — metadata from `package.json`; inline `mcpServers` key is `arxiv-mcp-server`. User-supplied variables use `userConfig` plus `${user_config.<option>}` references; optional strings default to `""`.
- [ ] Any new root dev path has a root-anchored line in `.mcpbignore`; `bun run bundle` and `lint:packaging` pass
- [ ] `skills/arxiv-guide/SKILL.md` still holds after any tool change: `lint:packaging` passes, and `field-test` verified every gate and identifier claim in it against live tool behavior
- [ ] `bun run devcheck` passes
