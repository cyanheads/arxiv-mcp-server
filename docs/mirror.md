# Local mirror

For self-hosted deployments behind a single egress IP, arXiv's ~3-second crawl delay serializes concurrent users. The optional local mirror removes that rate-limit exposure for `arxiv_search_papers` and `arxiv_get_metadata` by serving them from a SQLite + FTS5 store harvested via OAI-PMH. It is disabled by default; the `ARXIV_MIRROR_*` variables in the README's [Configuration](../README.md#configuration) table control it.

## Setup

```sh
# 1. Cold-start harvest (~4.4h sequential). One-time per installation.
#    Waits out arXiv outages; Ctrl+C stops it, and a rerun resumes from its checkpoint.
bun run mirror:init

# 2. Enable the mirror.
export ARXIV_MIRROR_ENABLED=true

# 3. Start the server — reads switch to the mirror once the harvest completes.
bun run start:http
```

From an npm install, the `mirror:*` commands belong to the package rather than your project: run them in the package directory (`bun run --cwd node_modules/@cyanheads/arxiv-mcp-server mirror:init`), or run a script directly from your project root (`bun node_modules/@cyanheads/arxiv-mcp-server/scripts/arxiv-mirror-init.ts`). Set `ARXIV_MIRROR_PATH` to an absolute path outside `node_modules`, the same one the server reads, so a reinstall leaves the mirror in place.

## Keeping it current

Run `bun run mirror:refresh` on a schedule (cron, systemd, launchd), or set `ARXIV_MIRROR_REFRESH_CRON` to refresh in-process in HTTP mode. Check the file with `bun run mirror:verify`: it checks the schema objects, runs `PRAGMA integrity_check`, then compares the full-text index with the paper rows it indexes. That last check holds the database's write lock for about a minute on a full-size mirror (linear in rows), so a refresh or harvest that opens or commits meanwhile fails on `SQLITE_BUSY` after its 5 s busy timeout and resumes from its checkpoint on its next run; the server's reads are unaffected. Run verify outside a refresh.

An interrupted refresh picks up on the next run at the last datestamp it checkpointed, re-reading that day. When the in-process refresh runs out of its `ARXIV_MIRROR_REFRESH_TIMEOUT_MS` budget before leaving the day it started on, the next run resumes where it stopped instead.

## Schema upgrades

When a release changes the mirror's schema, the server answers from the live API until a writer migrates the file in place; there is no re-harvest. A server that already has the file open does the same once the file's recorded version drops below the one it serves, as `mirror:verify`'s full-text restore statement does: searches with a free-text term go live until a writer has migrated the file, while ID lookups and category- or date-only searches keep serving from the mirror. With `ARXIV_MIRROR_REFRESH_CRON` in HTTP mode the server starts that refresh itself, once per process: a file that drops again after that run waits for the next scheduled refresh. Otherwise, or to migrate at once, run `bun run mirror:refresh` or `bun run mirror:verify`.

One writer migrates the file at a time. A mirror command started meanwhile changes nothing and exits 75, naming the process that holds the migration; run it again once that finishes.

Cost on a full-size mirror:

| Migration | What it does | Time | Peak WAL | File growth |
|:---|:---|:---|:---|:---|
| v3 → v4 | Adds a column to the category table, fills it, rebuilds five date indexes | ~5 min | ~450 MB | ~9% |
| v4 → v5 | Rewrites each paper whose text holds `&#39;` or `&#34;` with the quote characters (about 1.2M of 3.2M papers), then rebuilds the category index searches use | 4.5–7.5 min, depending on host load | ~160 MB | ~10% |
| v5 → v6 | Converts TeX accents, letters, greek, and symbols in titles, authors, abstracts, comments, and journal refs to Unicode, as the arXiv API serves them (869,563 of 3,230,542 papers) | ~4.7 min | ~50 MB | under 0.1% |
| v6 → v7 | Rebuilds the full-text index with author names spelled in ASCII where arXiv's author search spells them so (`ł` → `l`, `ø` → `o`, `ß` → `ss`, …); no paper row changes | ~4.8 min | ~74 MB | none |
| v7 → v8 | Rebuilds the full-text index with the hyphen split in every column and author names folded as arXiv's author search spells them (accents, German and Scandinavian pairs); no paper row changes | ~5.2 min | ~77 MB | none |

A file from v3 through v7 rebuilds the index once, at its v8 step, which replaces v7's rebuild.

The v5 → v6 time and file growth were measured on a full-size mirror of 3,230,542 papers. Its peak WAL was measured on smaller copies: a v5 file built from one OAI page and replicated with distinct IDs to 130,000 and 390,000 rows peaked at 43–50 MB. The v6 → v7 time, peak WAL, and file growth were measured on the full-size mirror of 3,243,515 papers; the file was 10,836,332,544 bytes before and after. On a synthetic v6 file of 200,000 papers, over three alternating runs of each, the folded refill took 1.03–1.07× the CPU per paper of the unfolded refill v3 through v6 ran. The v7 → v8 time, peak WAL, and file growth were measured on the full-size mirror of 3,269,971 papers, with the WAL's size sampled every half second (that build's SQLite sets no `journal_size_limit`, so the WAL keeps its largest size until the writer closes); the file was 10,836,332,544 bytes before and after. On a synthetic v7 file of 200,000 papers, over alternating runs, the v8 refill took 1.07–1.22× the CPU per paper of v7's (median 1.12).

Rolling back to 1.7.1 or earlier and refreshing stores those character references again in each paper the refresh rewrites. After rolling forward, run `UPDATE schema_version SET version = 4` on the file and then `bun run mirror:verify` to repeat the repair. Likewise, a release before schema v6 (1.8.0 or earlier) that refreshes a v6 file stores TeX again in each paper it rewrites; after rolling forward, run `UPDATE schema_version SET version = 5` and then `bun run mirror:verify` to repeat the conversion. A release before schema v7 (1.8.1 or earlier) serves a v7 file, but it searches an author name holding `ł`, `ø`, `ß`, or another letter v7 spells in ASCII as written, while the index holds it in ASCII, so `au:Tworzydło` misses there; `au:Tworzydlo` still matches. Its refreshes keep the index folded, since the triggers that fold it live in the file, so rolling forward needs no repair. Its `mirror:verify` reports the v7 file as a migration that did not complete and exits 1, though serving and refreshing work. A release before schema v8 (1.8.2 or earlier) serves a v8 file, but its `au:` search matches no paper for a name the v8 fold rewrites beyond its accents (`au:Mueller`, `au:Gao`, `au:Moore`, `au:Michael`, `au:Joël`, `au:Kjaergaard`) or for any hyphenated `au:` value, since it folds an `au:` value as v7 did while the index holds the digraph and accent folds and each `-` as a private-use character; `au:Müller` and `au:Muller` still find all three spellings. Its `mirror:verify` reports the v8 file as a migration that did not complete and exits 1, though serving and refreshing work. Its refreshes keep the index in step, so rolling forward needs no repair.

## How mirror answers differ from the live API

- **Paper text is always live.** `arxiv_read_paper` fetches the body from arXiv (full-content harvesting is against arXiv's data policy). It takes metadata from the mirror, with no live lookup, for an ID pinned to the stored version, and otherwise only when the live lookup fails or, for an ID without a version, is still pending after `ARXIV_API_TIMEOUT_MS`. When the mirror answers an ID without a version, the read gets the stored version, which can trail arXiv's latest until the next refresh.
- **Metadata matches the live API, with one exception.** The mirror converts TeX and splits author lists with arXiv's own rules, so titles, authors, abstracts, comments, journal references, and dates read as the live API returns them. `primary_category` and `categories` list the codes the API lists: an alias code (`cs.NA`, `math.MP`, `stat.TH`, …) reads as its canonical code (`math.NA`, `math-ph`, `math.ST`), and a defunct archive (`chao-dyn`, `funct-an`, …) as the category that subsumed it (`nlin.CD`, `math.FA`). A `, Jr.` suffix stays with its name on the mirror (`James F. Leathrum, Jr.`), where the API returns `James F. Leathrum,`.
- **A defunct archive in `cat:`.** arXiv's search matches none of the 18 archives later folded into categories (`cat:chao-dyn` returns nothing live), while the mirror's stored lists still carry them, so the mirror matches the papers filed there. Search the successor (`cat:nlin.CD`) instead. A few old papers list a defunct archive without its successor (`chem-ph/9603001` lists `atom-ph` alone), and the mirror's search for the successor (`cat:physics.atom-ph`) misses those where the live API finds them.
- **Relevance ranking.** Mirror search ranks with FTS5 BM25, so `sort_by=relevance` returns a different top set than the live API.
- **Counts.** A search with no free-text term counts exactly when it filters on one category code. One that spans several codes (`cat:cs`, two categories) or a submitted-date window alone stops counting at 50,000; a total that reaches it carries `totalFoundIsLowerBound: true`, meaning 50,000 or more.
- **Names in an unprefixed or `all:` phrase.** The mirror matches a quoted phrase's words in order, and across the whole author list; arXiv matches a name inside one author's name, in any order. `"hinton geoffrey"` finds 59 papers live and none on the mirror. Search names with `au:`, which matches the same spellings on both paths.
- **Author name spellings.** Both paths match an author name across the spellings arXiv's author search equates, in either case: `au:Tworzydlo` and `au:Tworzydło` find the same papers on each (the search spells `ł`, `ı`, `ø`, `đ`, `ð`, `þ`, `ħ`, `ŋ`, `ə`, `æ`, `œ`, and `ß` in ASCII), and so do `Müller`, `Mueller`, and `Muller`, `Nørskov`, `Noerskov`, and `Norskov`, and `Kjærgaard`, `Kjaergaard`, `Kjargaard`, and `Kjargard`, since it also drops accents and folds German and Scandinavian digraphs. A hyphenated name stays one word (`au:jarillo-herrero`). arXiv's author search merges some different surnames this way on both paths (`au:Xu` returns `Xue`'s papers, `au:Gao` `Ga`'s), so check each `authors` list.
- **Accents in titles, abstracts, comments, and journal refs.** The mirror's index folds a letter that decomposes into a base letter and an accent in every field, so `ti:Poincaré` matches what `ti:Poincare` does, where arXiv matches `ti:`, `abs:`, `co:`, and `jr:` values as written.
- **Searches that go to the live API instead:**
  - `sort_by=submitted` descending, while `ARXIV_MIRROR_RECENT_DAYS_LIVE` is positive
  - free-text terms that match 50,000 or more papers
  - a `cat:` or `submittedDate:` operand the mirror cannot apply as a filter (joined to the rest by `OR` or by a space, or on the right of an `ANDNOT`), or a query left with only `ANDNOT` terms once those operands are taken out
  - unbalanced parentheses, a field prefix with no value (`ti: x`, `ti:`, `ti:-`), an empty quoted phrase, a bare `-`, or nothing left to match (`()`)
  - an `rn:`, `id:`, or `lastUpdatedDate:` operand, or a malformed `submittedDate:`
  - a word arXiv's index drops (`of`, `the`, `and`, …) outside a longer quoted phrase, or a hyphenated value made only of them (`ti:of-the`)
  - an `au:` value of more than one word (`au:"geoffrey hinton"`, `au:J.A.Hinton`) or one holding an underscore (`au:del_maestro`): arXiv matches it inside one author's name, in any order, and reads `_` as a space
  - a `cat:` wildcard that names no category (`cat:zzz.*`)
- **Version-pinned IDs.** The mirror holds each paper at one version, the latest as of its last refresh. `arxiv_get_metadata` and `arxiv_read_paper` answer a pin of that version from the mirror with no live lookup. A pin of any other version goes to the live API: always for `arxiv_read_paper`, and for `arxiv_get_metadata` while `ARXIV_MIRROR_FALLBACK_LIVE` is on (off, it comes back `version_not_in_mirror`).
