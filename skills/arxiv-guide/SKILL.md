---
name: arxiv-guide
description: Resolve citations to arXiv IDs, find an author's papers, follow a paper's versions, find passages, and read long papers section by section with the arxiv_* tools. Use when a task needs arXiv preprints found by citation (author-year, CoRR abs/ refs, arXiv DOIs), author, category, or date, or needs a paper's full text.
license: Apache-2.0
metadata:
  author: "cyanheads"
  version: "1.7"
---

## Scope

arXiv preprints in physics, mathematics, computer science, quantitative biology, quantitative finance, statistics, electrical engineering, and economics: metadata, abstracts, and full text. Keyless.

- `arxiv_search_papers` searches metadata. For a phrase inside a paper, narrow the candidates by metadata, then use `arxiv_read_paper` on each ID.
- No citation counts, cited-by lists, author identifiers, or lookup of the published version. Pair with a scholarly-graph server (OpenAlex, Crossref, or INSPIRE for high-energy physics) for those, and with a bioRxiv/medRxiv server for biology preprints never posted to arXiv.
- A paper becomes findable only once arXiv announces it: Sunday through Thursday at 20:00 US Eastern, never on Friday or Saturday, and moderation can hold a submission one to four days first. A paper submitted today is not here yet, and nothing newer than Thursday's announcement over a weekend is normal.

## Identifiers

An arXiv ID is `YYMM.NNNNN` (`YYMM.NNNN` before 2015) or, before April 2007, `archive/YYMMNNN`, either with an optional `vN`. `YYMM` is the month arXiv first announced the paper, usually its submission month. Versions and sequence numbers count from 1, so `v0`, `v01`, and `2401.00000` are no IDs.

References carry IDs in several forms. Pass each as the table says:

| In the reference | Pass |
|:--|:--|
| `CoRR abs/1409.0473` (DBLP-style computer-science references) | `1409.0473` |
| `10.48550/arXiv.1706.03762`, with or without `doi:`, or its doi.org URL (arXiv's own DOI, unversioned: one ending in `vN` is not an ID) | as written |
| `arXiv preprint arXiv:1607.06450` | `arXiv:1607.06450` |
| arXiv's own citation form, `arXiv:1706.03762v7 [cs.CL] 2 Aug 2023` (the stamp in a PDF's margin; class and date are optional) | as written |
| an `arxiv.org/abs/…` or `ar5iv.labs.arxiv.org/html/…` URL | as written |

A paper's `doi` field is the journal version's DOI, never arXiv's. An ID without a version suffix means the latest version, and the `id` the tools return for it carries the latest version's suffix (on a mirror, the latest as of its last refresh); a pinned ID comes back as that version.

## Gates

- **Missing `journal_ref` or `doi` does not mean unpublished.** Authors add both by hand, and many never do: 1706.03762, a NeurIPS 2017 paper, has neither. arXiv tells authors to put acceptance notes in `comment` instead (1206.4635's reads "ICML2012"). Check `comment`, then a scholarly-graph server, before calling a paper unpublished.
- **A quoted full name can miss name variants.** Author names are free text that differ from paper to paper: middle initials come and go. A quoted name such as `au:"geoffrey hinton"` matches a paper when one author's name holds every quoted word, in any order and with other words between them, so `Geoffrey E. Hinton` matches; an initial does not match a spelled-out first name, so `au:"hinton g"` misses him. For an author's papers, search the surname alone, narrow with a category, a topic word, or a co-author's surname, then check each `authors` list yourself. A surname holding `ł`, `ı`, `ø`, `đ`, `ð`, `þ`, `ħ`, `ŋ`, `ə`, `æ`, `œ`, or `ß` matches its ASCII spelling too, whether arXiv or a deployment's local mirror answers: `au:Tworzydlo` and `au:Tworzydło` find the same papers. So do accented and digraph spellings, on both paths: `Müller`, `Mueller`, and `Muller` find the same papers, as do `Nørskov` and `Noerskov`, and `Kjærgaard`, `Kjargaard`, and `Kjargard`. arXiv's author search also merges some different surnames this way (`au:Xu` returns `Xue`'s papers, `au:Gao` `Ga`'s), so check each `authors` list. arXiv has no author identifiers, so one name can be several people: confirm by co-authors and subject. arXiv's author search also matches a paper's submitter and its owners (registered users who claimed it), so the name that matched may be absent from `authors`, and a deployment's local mirror, which holds the author list alone, can miss such a paper.
- **A category filter includes cross-lists.** `cat:cs.LG`, or `cs.LG` as `category`, matches every paper listing cs.LG in `categories`, primary or not: 1206.6445, primary cs.CV, comes back for cs.LG. For a field's own papers, keep those whose `primary_category` matches. `categories` and `primary_category` hold canonical codes only: an alias filter such as `cs.NA` matches the papers listing math.NA, and no paper lists cs.NA, so compare against the canonical code (cs.NA → math.NA, cs.SY → eess.SY, math.IT → cs.IT, math.MP → math-ph, stat.TH → math.ST, q-fin.EC → econ.GN).
- **The date window is the first version's date.** `submitted_from` and `submitted_to` filter on `published`, the v1 submission: a paper posted in 2022 and revised in 2024 falls outside a 2024 window. To find recent revisions, sort by `updated`: a `lastUpdatedDate:` range written in `query` filters on the submission date too.
- **A citation's year is the venue's, not arXiv's.** The two can be years apart: 1205.2614, posted in 2012, carries the comment "Appears in … UAI2009". Widen a year window, or drop it and match on author and title words.
- **Absence needs a second search.** Before reporting that arXiv has no such paper, search again with the first author's surname and one distinctive title word, no window and no category.
- **The metadata source bounds a claim of absence or currency.** Each answer names the backend that supplied its paper metadata: `metadataSource` on a search, `metadata_source` on a read or the paper resource, `mirror_ids` on an ID lookup (absent when arXiv supplied every paper). `mirror` is the deployment's local copy, and the time beside it (`mirrorHarvestedAt`, `mirror_harvested_at`) is when its last harvest ended: a paper submitted or revised since then, or while that harvest ran, may be missing there or held at an older version, so "no such paper" or "this is the latest version" from a `mirror` answer says only what that copy holds. `mirrorFallback` or `mirror_fallback` means the live request failed or was too slow and the copy answered instead. State such a claim with that limit, or confirm it with an answer that reads `arxiv_api`.
- **arXiv's API is one shared lane.** The server sends arXiv API requests one at a time, 3 s apart, across every caller, so parallel calls only queue. Batch IDs into one `arxiv_get_metadata` call rather than one call per paper: it takes up to 1,000, looks up 100 per call, and returns the rest in `remaining_ids`, which you pass as `paper_ids` in the next call until none are left. A timeout usually means arXiv itself is slow: retry later, not at once.
- **A pinned version the mirror does not hold needs arXiv's live API.** A deployment's local mirror holds each paper at one version, the latest as of its last refresh, and answers a pin of that version itself. While arXiv is slow, a pin of any other version can time out where the same ID without the suffix still answers.

## Workflows

**Resolve a citation.** An ID anywhere in the reference, stripped per the table, goes straight to `arxiv_get_metadata`. For a journal DOI, try a lowercase `doi:` query such as `doi:10.1103/PhysRevD.50.4079` and confirm the returned `doi`. If the paper lacks that metadata, search `au:<first author's surname> AND ti:<distinctive title word>`, widened per the year gate, and confirm title and authors before using the ID: "Vaswani et al. 2017, Attention" as `au:vaswani AND ti:attention` within 2017 returns 1706.03762 alone.

**Everything by one author in one category.** `au:<surname> AND cat:<code>` sorted by submitted date, then filter the `authors` lists per the name gate. Run it once more without the category to catch papers filed elsewhere, and apply the cross-list gate if only the category's own papers count.

**Browse a category or date window.** Omit `query` and set `category`, `submitted_from`, or `submitted_to`: a call needs a query or at least one of those three. Sort by `submitted` for the newest papers first.

**Follow a paper's versions.** The suffix on the returned `id` is the latest version, so `…v7` means v1 through v7 exist; `published` is v1's date and `updated` the latest's. `arxiv_get_metadata` takes several pinned IDs in one call and returns each version's own abstract, comment, and `updated` date: 1706.03762v1 reports 41.0 BLEU where v5 reports 41.8. For a pinned version's full text, an `arxiv_html` body is that version; an `ar5iv` body may not be — pass `confirmed_version: true` on `arxiv_read_paper` to skip ar5iv whenever it cannot confirm the requested revision and read the versioned PDF text instead (and check `comment` in the read response for withdrawal or revision notes). To date every version and check whether any was withdrawn, set `include_versions: true` on `arxiv_get_metadata`: `version_history` lists each version's submission instant and marks withdrawn or administrator-removed versions with `withdrawn: true` (`(withdrawn)` in text), for the first 5 distinct papers of the call (each costs one more arXiv request, so a call can take most of a minute when other calls are waiting, and the rest come back in `remaining_ids`). It also dates a version whose own metadata arXiv will not serve (`version_not_served`). arXiv serves these records from a cache that can be hours old, so a version submitted very recently can be missing, and a paper marked `history_unavailable` was not read, which says nothing about its versions: call again.

**Locate a passage or code link.** Pin the version, then use `find` in `arxiv_read_paper` with a distinctive fragment such as `github.com/`. A link can match in both the `href` and the visible text. Check the surrounding sentence before counting distinct repositories or attributing one to the authors. To read more, drop `find` and reuse a match’s `start` on the same version and source. To follow a cross-reference in an HTML body, find its target with `find: 'id="S1.E3"'` for `href="#S1.E3"`: the element each in-page link points to keeps its id, so the match's `start` reads the equation, figure, or reference it names. HTML tags or PDF line breaks can split a phrase, so try a shorter fragment before reporting it absent.

**Read a long paper section by section.** Call `arxiv_read_paper` with `start` 0 and a small `max_characters` (2,000 is plenty): the outline covers the whole body whatever the slice size. Then read one section with `start` set to its entry's `start` and `max_characters` set to the next entry's `start` minus this one, which returns that section and nothing more. Appendices can follow the bibliography, so References is not always the last entry. A `pdf_text` body has no outline; page through it with `start`.

**Follow references.** Read the bibliography from its outline entry. References to arXiv papers appear as `arXiv:YYMM.NNNNN` or `CoRR, abs/YYMM.NNNNN`; strip them per the table and pass them to `arxiv_get_metadata`, continuing with `remaining_ids` past 100. For a reference without an arXiv ID, follow the citation workflow above.
