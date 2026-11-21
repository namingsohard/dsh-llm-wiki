# DSH-Wiki · Knowledge Extraction

After acquiring external material (web search results, fetched pages,
documents), turn it into durable knowledge instead of leaving it in the
transcript.

**Default: one call.** `wiki_capture({subject, gist, url})` — the subject as the
page title, one sentence of substance as the gist, the URL you actually used.
That files the source card (deduplicated by URL), the page (`Summary` /
`Details` / `Sources`), the `sources:` edge, tags, and the admission verdict, and
answers with a one-line receipt. Optional: `source_title`, `tags[]`, `page_id`.
Use `page_id` (or a subject that already has a page) to append a bullet instead
of replacing the page. No admission scores are asked for — the evidence supplies
them (`captureAdmission: implicit`). Do not skip the gist: a subject+URL with no
claim is a card, not knowledge.

**When to use the fine-grained path instead** — `wiki_source_save` and then
`wiki_mutate create/update` with explicit scores — only when you need control a
capture cannot give: a full body with structure and `## Related` links, several
pages from one source, a merge, or a deliberately chosen admission score. A card
alone is never knowledge: `sources/` holds where a claim came from, the page holds
the claim.

What is worth capturing, decided while the material is still in context (after
this turn the original is gone and only your notes remain):

- Concepts — reusable abstractions, mechanisms, patterns, how-things-work.
- Entities — concrete products, projects, tools, organizations, people.
- Relations — how concepts/entities connect (part-of, competes-with, depends-on,
  supersedes...). Relations belong on a page, not in a source card.

Before capturing, `wiki_search` the subject once. `high` → update what is there.
`staged` → a proposal already holds this: say so and call `wiki_review` to get it
approved, do not capture it twice. `evidence` → the journal remembers you fetched
this and never wrote it up: `wiki_capture` it now, reusing the recorded URL.

Temporary task events, session chatter, one-off facts, and raw link dumps do not
belong in the wiki. The Admission Controller rejects weak candidates; they are
journaled, not written.
