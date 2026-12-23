<div align="center">
  <h1>@cyanheads/arxiv-mcp-server</h1>
  <p><b>Search arXiv, fetch paper metadata, and read full-text content via MCP. STDIO or Streamable HTTP.</b>
  <div>4 Tools • 2 Resources</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-1.9.4-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/arxiv-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.5.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/arxiv-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/arxiv-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.4.4%2B-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/arxiv-mcp-server/releases/latest/download/arxiv-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22arxiv-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Farxiv-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://arxiv.caseyjhand.com/mcp](https://arxiv.caseyjhand.com/mcp)

</div>

---

## Overview

arXiv papers, metadata, and full text from the arXiv API and its OAI-PMH metadata feed. Search papers by query, category, and submission date; fetch structured metadata by ID; and read full paper text with automatic fallback across HTML and PDF renders. Runs as a stdio process, a local Streamable HTTP server, or the public hosted endpoint above.

### Tools

| Tool | Description |
|:---|:---|
| `arxiv_search_papers` | Search arXiv papers by query with field prefixes, category, and date filters |
| `arxiv_get_metadata` | Fetch metadata for one or more papers by arXiv ID |
| `arxiv_read_paper` | Read full paper text or find passages via HTML, ar5iv, or PDF-extracted fallback |
| `arxiv_list_categories` | List the arXiv category taxonomy, optionally filtered by group |

### Resources

| Resource | Description |
|:---|:---|
| `arxiv://paper/{paperId}` | Paper metadata by arXiv ID |
| `arxiv://categories` | Full arXiv category taxonomy |

## Capability reference

### `arxiv_search_papers` <sub>tool</sub>

- Queries accept up to 1,000 characters. Field prefixes are case-sensitive (`ti:`, `au:`, `abs:`, `cat:`, `co:`, `jr:`, `rn:`, `all:`, `doi:` for a journal DOI). `Ti:sapphire` searches all fields. Complete `submittedDate:[YYYYMMDDHHMM TO YYYYMMDDHHMM]` ranges accept any case for the prefix and `TO`. A `submittedDate:` or `lastUpdatedDate:` range in `query` fails `invalid_date_range` when a bound is not a real UTC date and time (`*`, `2023-01-01`, and `NOW` included) or the range starts after it ends; for an open end write `190001010000` as the first bound or `300001010000` as the second. arXiv answers `lastUpdatedDate:` as `submittedDate:`, so it filters by submission date. To find recent revisions, sort by `updated`
- An unquoted value that starts with `*` or `?` fails `invalid_request`, since arXiv answers HTTP 500. Put a letter or digit first (`ti:transform*`); a lone `*` after `ti:`, `au:`, `abs:`, `co:`, or `jr:` matches every paper with that field
- A query copied URL-encoded, as arXiv's API manual writes its examples, is read as its plain form: `cat:cs.CL+AND+ti:%22question+answering%22` is `cat:cs.CL AND ti:"question answering"`. A `+` inside a word (`ti:C++`) and a DOI's `%28` stay as written. Before scanning, decomposed accents compose to NFC, Latin f-ligatures (`ﬀ ﬁ ﬂ ﬃ ﬄ`) expand to ASCII letters, and inter-letter curly/modifier apostrophes (`‘`, `’`, `ʼ` between letters) normalize to `'`; non-inter-letter single quotes and accents stay as written. In `ti:`, `abs:`, `co:`, `jr:`, `all:`, and unprefixed terms, accented and unaccented spellings can match as written — combine both with `OR`, e.g. `(ti:schrödinger OR ti:schrodinger)` (`au:` already matches both)
- `category` takes a code (`cs.CL`, read in any case by default) or a whole archive (`astro-ph`, `cs`, `math`)
- Omit `query` or leave it blank to search with `category`, `submitted_from`, or `submitted_to` alone. Supply a query or at least one of those filters
- Space-separated terms are joined with `OR` (write `AND` to require every term). `AND`, `OR` and `ANDNOT` are uppercase only and share one precedence grouped to the right (`a AND b OR c` is `a AND (b OR c)`). Quote a multi-word topic (`"graph neural networks" AND cat:cs.LG`; typographic double quotes `“ ” „ ‟ « » ＂ 〝 〞 〟` read as straight quotes outside straight-quoted phrases and mid-word positions) and put alternatives in parentheses before a filter. Quoted phrases can still skip common words. For example, `ti:"graph and networks"` matches “Graph Mixer Networks”
- Sorts by `sort_by` (`relevance` / `submitted` / `updated`, in any case; arXiv's own `submittedDate` / `lastUpdatedDate` read as `submitted` / `updated`) and `sort_order`, with `submitted_from` / `submitted_to` as inclusive UTC `YYYY-MM-DD` bounds; up to 500 results per call (a larger `max_results` returns 500). An empty string selects the default for that field (`relevance` or `descending`)
- The live API serves only the first 10,000 results of a query. A `start` of 10,000 fails `start_beyond_result_limit`. Use date windows to go further
- Output echoes the effective query, total match count, page offset, and `metadataSource` (`arxiv_api` or `mirror`, with `mirrorHarvestedAt` for the mirror; `mirrorFallback: true` marks a newest-first search the mirror answered because the live request failed or was still pending after `ARXIV_API_TIMEOUT_MS`); empty pages carry recovery guidance instead of an error, and, when a term with no searchable word (punctuation, or only common words) empties the search, name it. A total that is a floor (the local mirror counting to 50,000) carries `totalFoundIsLowerBound: true`

---

### `arxiv_get_metadata` <sub>tool</sub>

- Takes up to 1,000 IDs, looks up the first 100 distinct well-formed ones in one request, and returns the rest in `remaining_ids` for the next call (with `ARXIV_CLAMP_LIMITS=false`, up to 100 and all looked up). An ID repeated in any accepted spelling is looked up once, while different versions of one paper stay separate
- `include_versions: true` adds `version_history`: the submission date and withdrawal status (`withdrawn: true` when arXiv marks a version withdrawn or administrator-removed, omitted for active versions, rendered as ` (withdrawn)` in text) of every version, plus `license` (license URI) and `report_no` (institutional report number) when arXiv lists them, for the first 5 distinct papers of the call. Each paper costs one OAI-PMH request in arXiv's 3-second queue, so a call can take most of a minute when other calls are waiting, and the rest come back in `remaining_ids`. Version histories (dates, withdrawal status, license, and report numbers) always come from arXiv, with the local mirror on or off, and arXiv can serve them from a cache hours old, so a brand-new version can be missing; a history that cannot be read is marked `history_unavailable` beside the papers
- Accepts versioned (`2401.12345v2`; versions count from v1), unversioned, and pre-2007 (`hep-th/9901001`) IDs, bare or as arXiv cites them (`arXiv:2401.12345v2 [cs.CL] 1 Jan 2024`, class and date optional), an arxiv.org `abs` / `pdf` / `html` URL, an ar5iv `html` / `abs` URL, or an unversioned arXiv DOI (`10.48550/arXiv.2401.12345`, bare, `doi:`-prefixed, or a doi.org link)
- Returns found papers plus a typed `not_found[]` (`not_in_arxiv` / `not_in_mirror` / `version_not_in_mirror` / `version_not_served` / `live_lookup_failed` / `invalid_id`) for the rest; `version_not_served` is a superseded pre-2007 version arXiv's API answers HTTP 500 for, and its `detail` names the latest version. With the local mirror, `live_lookup_failed` marks an ID the mirror lacked whose live lookup failed, and, with `ARXIV_MIRROR_FALLBACK_LIVE=false`, `not_in_mirror` marks a paper the mirror lacks that arXiv may still have; the papers the mirror served still come back
- With the local mirror, `mirror_ids` lists the papers it served beside one `mirror_harvested_at`, the end of its last completed harvest; a paper changed on arXiv since then may be missing or older there. Both are absent when arXiv supplied every paper
- Fails `invalid_id` when no ID is well-formed, `no_match` when every ID misses, `not_in_mirror` or `version_unavailable` when only the live API, which this server does not ask, could have the paper or the version, and `version_not_served` when every ID is a version arXiv will not serve; the last four give way to a result when dated versions came back, or IDs are left in `remaining_ids`

---

### `arxiv_read_paper` <sub>tool</sub>

- Tries arXiv HTML, then ar5iv, then PDF text extraction; the `source` field reports which answered. Pass `confirmed_version: true` to skip ar5iv whenever it cannot confirm the requested revision and read the versioned PDF text instead. PDF text is plain, so math, tables, and headings flatten
- ar5iv keeps one render per paper, so an ar5iv body may be another revision than `paper_id` and carries `revision_unconfirmed: true`, unless the read named no version and arXiv's API reported v1 as the paper's only version; `pdf_url` names the `paper_id` revision, though arXiv may not serve it (for example, a withdrawn version)
- An HTML body keeps the `id` of every element an in-page `#fragment` link points to, so `find` with `id="S1.E3"` locates what `href="#S1.E3"` names
- Returns the paper's `comment` from metadata when present (both normal reads and `find` mode, at no extra request); `metadata_source` (`arxiv_api` or `mirror`), with `mirror_harvested_at` and `mirror_fallback` for the mirror, says where the paper's metadata (`paper_id`, `title`, `comment`, `pdf_url`, `abstract_url`) came from; the body's origin stays in `source`
- `max_characters` defaults to 100,000 (pass `null` for the whole paper); page with `start`. The first page carries an `outline` of section headings with offsets
- To locate a passage, set `find` to at least two searchable characters after folding. It searches the full cleaned HTML or PDF text from `start`, ignoring case, whitespace runs, curly/typographic single and double quotes (leaving math primes `′`/`″` literal), Unicode dashes, combining accents, and `max_characters`. Each of the first 20 `matches` gives a UTF-16 offset and verbatim context (up to 100 UTF-16 units on each side). `total_matches` counts all hits from `start`, including overlaps; when `total_matches` is 0, a `notice` enrichment notes that HTML markup or a line-end hyphen can still split a phrase across tags or lines. When `matches_truncated` is true, repeat with `start` one past the last match’s offset. Omit `find` to read from that offset
- `paper_id` accepts the same ID spellings as `arxiv_get_metadata`; `arxiv_id` and `id` are read as `paper_id`
- Fails `invalid_id`, `invalid_find` (`find` has fewer than two searchable characters after folding), `no_match` (arXiv has no such paper, or no such version of it), `content_unavailable` (no render and no PDF for this version — another version may have readable full text; call `arxiv_get_metadata` with `include_versions`), `pdf_extraction_failed` (the PDF has no text layer or does not parse), `version_unavailable` (arXiv is unreachable and the local mirror holds another version of the pinned ID), or `version_not_served` (a superseded pre-2007 version arXiv will not serve; names the latest version and this version's PDF)

---

### `arxiv_list_categories` <sub>tool</sub>

- ~155 categories across 8 top-level groups (`cs`, `econ`, `eess`, `math`, `physics`, `q-bio`, `q-fin`, `stat`)
- Optional `group` filter to narrow results
- Static data — always succeeds

---

### `arxiv://paper/{paperId}` <sub>resource</sub>

- `paperId` accepts the same ID spellings as `arxiv_get_metadata`; percent-encode a legacy ID's slash (`arxiv://paper/hep-th%2F9901001`)
- Returns the paper's fields plus `metadata_source`, and `mirror_harvested_at` when the mirror supplied it
- Fails `empty_id`, `invalid_id`, `no_match`, `not_in_mirror`, `version_unavailable`, or `version_not_served`

---

### `arxiv://categories` <sub>resource</sub>

- Returns `{ categories: [...] }`, a flat array with `code` / `name` / `group` per entry
- No parameters; cacheable for 24h

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

arXiv-specific:

- Read-only, no authentication required
- Request queue enforcing arXiv's 3-second crawl delay; rate-limit responses fail fast with a cooldown
- Paper text falls back from arXiv HTML to ar5iv to PDF extraction
- Full arXiv category taxonomy embedded as static data
- Optional local OAI-PMH metadata mirror (SQLite + FTS5) that reduces live API calls for search and metadata. See [Optional: local mirror](#optional-local-mirror)

Agent-friendly output:

- `arxiv_read_paper` names its `source`; `arxiv_search_papers` echoes the effective query; search, reads, metadata lookups, and the paper resource each name the backend that supplied the paper metadata
- `arxiv_get_metadata` returns found papers with a typed `not_found[]` reason per miss
- Typed `source` and `not_found[].reason` enums let callers branch on data

## Getting started

### Public Hosted Instance

A public instance is available at `https://arxiv.caseyjhand.com/mcp` — no installation required. Point any MCP client at it via Streamable HTTP:

```json
{
  "mcpServers": {
    "arxiv-mcp-server": {
      "type": "streamable-http",
      "url": "https://arxiv.caseyjhand.com/mcp"
    }
  }
}
```

### Self-Hosted / Local

Add the following to your MCP client configuration file.

```json
{
  "mcpServers": {
    "arxiv-mcp-server": {
      "type": "stdio",
      "command": "bunx",
      "args": ["@cyanheads/arxiv-mcp-server@latest"]
    }
  }
}
```

Or with npx (no Bun required):

```json
{
  "mcpServers": {
    "arxiv-mcp-server": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@cyanheads/arxiv-mcp-server@latest"]
    }
  }
}
```

Or with Docker:

```json
{
  "mcpServers": {
    "arxiv-mcp-server": {
      "type": "stdio",
      "command": "docker",
      "args": ["run", "-i", "--rm", "-e", "MCP_TRANSPORT_TYPE=stdio", "ghcr.io/cyanheads/arxiv-mcp-server:latest"]
    }
  }
}
```

For Streamable HTTP, set the transport and start the server:

```sh
MCP_TRANSPORT_TYPE=http MCP_HTTP_PORT=3010 bun run start:http
# Server listens at http://localhost:3010/mcp
```

### Prerequisites

- [Bun v1.4.4](https://bun.sh/) or higher (or Node.js v24+).

### Installation

1. **Clone the repository:**

```sh
git clone https://github.com/cyanheads/arxiv-mcp-server.git
```

2. **Navigate into the directory:**

```sh
cd arxiv-mcp-server
```

3. **Install dependencies:**

```sh
bun install
```

## Configuration

All configuration is optional — the server works out of the box with sensible defaults.

| Variable | Description | Default |
|:---------|:------------|:--------|
| `ARXIV_API_BASE_URL` | arXiv API base URL. | `https://export.arxiv.org/api` |
| `ARXIV_REQUEST_DELAY_MS` | Minimum delay between arXiv API requests (ms). | `3000` |
| `ARXIV_CONTENT_TIMEOUT_MS` | Timeout for paper body fetches — HTML renders and PDF downloads (ms). | `30000` |
| `ARXIV_API_TIMEOUT_MS` | Timeout for API search/metadata requests (ms). With the mirror enabled, also the longest a newest-first search, or the metadata lookup of an unversioned `arxiv_read_paper`, waits on arXiv, queue included, before a mirror that can answer does. | `15000` |
| `ARXIV_READ_TIMEOUT_MS` | Time budget for one `arxiv_read_paper` call — its metadata lookup, every content request and retry, and PDF text extraction (ms) — and for one `arxiv_get_metadata` call with `include_versions`, its lookup and every history request. Keep it under your MCP client's request timeout (60 s by default). | `50000` |
| `ARXIV_NORMALIZE_CATEGORY_CASE` | Fold category codes written in another case to their taxonomy spelling. Set false to treat them as written. | `true` |
| `ARXIV_ACCEPT_DOI_AND_AR5IV_IDS` | Accept arXiv DOIs and ar5iv URLs as paper IDs. Set false to reject them as invalid IDs. | `true` |
| `ARXIV_CLAMP_LIMITS` | Serve a max_results above the page cap (500) at the cap, and take up to 1,000 `paper_ids` entries, looking up the first 100 distinct well-formed IDs and returning the rest in `remaining_ids`. Set false to reject a max_results above 500 and a `paper_ids` list over 100. | `true` |
| `ARXIV_OPTIONAL_QUERY` | Let arxiv_search_papers run on its filters alone, with an omitted or blank query. Set false to require a nonblank query. | `true` |
| `ARXIV_ACCEPT_BLANK_SORT` | Use the default for `sort_by` or `sort_order` when its value is `""`. Set false to reject empty strings. | `true` |
| `ARXIV_MIRROR_ENABLED` | Enable the local OAI-PMH metadata mirror. | `false` |
| `ARXIV_MIRROR_PATH` | SQLite path for the mirror. | `./data/arxiv-mirror.db` |
| `ARXIV_MIRROR_REFRESH_CRON` | UTC cron expression for in-process daily refresh (HTTP mode only). | unset |
| `ARXIV_MIRROR_FALLBACK_LIVE` | Look up the IDs the mirror lacks on the live API. `false` reports them as `not_in_mirror` or `version_not_in_mirror`. | `true` |
| `ARXIV_MIRROR_RECENT_DAYS_LIVE` | Positive values send `sort_by=submitted`, descending queries to the live API; `0` disables. | `2` |
| `ARXIV_MIRROR_OAI_BASE_URL` | arXiv OAI-PMH endpoint base URL, for the harvest and, with the mirror on or off, for `include_versions` histories. | `https://oaipmh.arxiv.org/oai` |
| `ARXIV_MIRROR_OAI_REQUEST_DELAY_MS` | Minimum delay between OAI-PMH requests (ms). | `3000` |
| `ARXIV_MIRROR_REFRESH_TIMEOUT_MS` | Time budget for one scheduled refresh (ms). | `7200000` |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_PORT` | Port for HTTP server. | `3010` |
| `MCP_SESSION_MODE` | `auto`, `stateful`, or `stateless`. | `stateless` |
| `MCP_AUTH_MODE` | Auth mode: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_LOG_LEVEL` | Log level (RFC 5424). | `info` |
| `OTEL_ENABLED` | Enable [OpenTelemetry instrumentation](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry) (spans, metrics, completion logs). | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |

See [`.env.example`](./.env.example) for the full list of optional overrides.

### Usage reports

Usage reports (telemetry) are **off by default**. Nothing is sent unless you set `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` is respected: any value other than `0`, `false`, `no`, or `off` keeps reports off.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

- **Build and run:**

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:http
  # or
  bun run start:stdio
  ```

- **Run checks and tests:**

  ```sh
  bun run devcheck   # Lint, format, typecheck, security audit
  bun run test       # Vitest test suite
  ```

### Optional: local mirror

For self-hosted deployments behind one egress IP, an optional SQLite + FTS5 mirror of arXiv's OAI-PMH metadata serves `arxiv_search_papers` and `arxiv_get_metadata` locally, so concurrent users stop queueing behind arXiv's 3-second crawl delay; `arxiv_read_paper` still fetches paper text live. Harvest it once with `bun run mirror:init` (~4.4h), then set `ARXIV_MIRROR_ENABLED=true`. Running it from an npm install, scheduling refreshes, schema upgrades, and where mirror search differs from the live API are covered in [docs/mirror.md](./docs/mirror.md).

### Docker

```sh
docker build -t arxiv-mcp-server .
docker run --rm -p 3010:3010 arxiv-mcp-server
```

The Dockerfile defaults to HTTP transport, stateless session mode, and logs to `/var/log/arxiv-mcp-server`. OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

## Project structure

| Directory | Purpose |
|:----------|:--------|
| `src/index.ts` | `createApp()` entry point — registers tools/resources and starts the optional mirror-refresh scheduler. |
| `src/config` | Server-specific environment variable parsing and validation with Zod. |
| `src/mcp-server/tools/definitions` | Tool definitions (`*.tool.ts`). |
| `src/mcp-server/resources/definitions` | Resource definitions (`*.resource.ts`). |
| `src/services/arxiv` | `ArxivService` — live arXiv API client (search, metadata, HTML), and PDF text extraction in a worker thread (`pdf-text.ts`). |
| `src/services/arxiv/mirror` | Optional OAI-PMH mirror — harvester, SQLite + FTS5 store, query translator, runner. |
| `skills/arxiv-guide` | Agent skill published to agents that install the server, and served over MCP: citation-to-ID resolution, search gates, version history, passage lookup and section-by-section reading. |
| `scripts/arxiv-mirror-*.ts` | Mirror lifecycle scripts (`init`, `refresh`, `verify`); `scripts/tsconfig.json` resolves their `@/` imports to `src/`, or to `dist/` in an install. |
| `tests/` | Unit and integration tests. |
| `docs/` | Design document, local mirror guide, and directory structure. |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for request-scoped logging, `ctx.state` for tenant-scoped storage
- arXiv API returns HTTP 200 for everything — including rate limits — so check content-type and body before parsing
- Validate raw arXiv responses → normalize to domain types → return the output schema; never fabricate missing fields

## Contributing

Issues are welcome. Run checks before submitting:

```sh
bun run devcheck
bun run test
```

## License

Apache-2.0 — see [LICENSE](LICENSE) for details.
