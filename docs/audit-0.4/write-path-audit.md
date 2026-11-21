# Write-path audit — what "I learned something from the web" costs, and where it dies

Scope: the DSH plugin `dsh-llm-wiki` in this checkout (version 0.4.0), config at defaults
(`approval: 'staging'`, `admissionMinAverage: 1.75`, `admissionMinIndividual: 1`,
`maxStagedBytes: 64 KiB` — `src/config.ts:97-104`).
Everything below is measured against the built `lib/` with plain `node`, or read from the real
session transcripts; no `src/`, `lib/`, `test/`, `prompts/` or live-wiki file was modified.
Reproduction commands are in §8.

The one-sentence finding: **capture is cheap to *record* and expensive to *finish*.** A competent
model already pays 3 calls, 1 820 B of arguments and **10 365 B of results to read**, and still
ends with **zero live pages**, because the last step of the pipeline (promotion) is a separate
human-gated call that nothing ever makes it take. The failure is not at the writing — it is at the
gap between "staged" and "searchable", which the *retrieval* side then actively hides.

---

## 1. Receipts: one real capture, end to end

The two entries sitting in `C:\Users\pc\.dsh\wiki\staging\` came from
`--E-ComfyUI--/session-152e6ca0-…`, turn 1, steps 1–3. That is a model doing the documented
thing correctly (`prompts/extraction.md` 1→4). Its exact wiki traffic:

| # | call | model-written args | result the model had to read |
|---|---|---|---|
| 1 | `wiki_search "蔚蓝档案 Blue Archive 调月梨音 Rion 角色"` | 62 B | 6 472 B (`coverage: low`, `need_web: true`) |
| 2 | `wiki_source_save {title, url, why}` | 303 B | 432 B (`staged: true`) |
| 3 | `wiki_mutate {op:'create', kind, id, title, body, tags, sources, admission×4, why}` | 1 455 B | 3 461 B (`staged: true`, `pending_total: 2`) |
| — | **no `wiki_review` call, ever** | — | — |

**Totals: 3 calls, 1 820 B written by the model, 10 365 B read back, 0 pages live.**

Note which half is bigger: the model spends 5.7× more context *reading the receipts* than writing
the knowledge. Most of the 3 461 B create result is graph feedback —
`"5 candidate link(s) nominated — verify them with wiki_inspect and add the ones that hold with op \"link\""`
plus five candidate objects — i.e. the capture path ends by handing the model a new to-do list
(`src/graph/suggest.ts`, surfaced through `graphPayload`, `src/tools/wiki-tools.ts:77-87`).

Resident cost on top: the seven tool definitions are **18 849 B in every request**
(`wiki_mutate` alone: 832 B description + 2 484 B params + 3 540 B schema).

---

## 2. Cost table — every write path

Bytes are UTF-8 JSON of the `arguments` string, measured; "inventions" are the fields the tool will
**not** default and the model must author (`scratch/write-path-audit/measure.mjs`).

| path | calls to be *live* | model args | must invent | result read | live after? |
|---|---|---|---|---|---|
| `wiki_source_save` minimal (`{title}`) | 1 (+1 review) | **39 B** | title (url optional → provenance lost) | 432 B | no (staged) |
| `wiki_source_save` honest (`{title,url,why}`) | 1 (+1 review) | 141 B | title, url, why | 432 B | no |
| `wiki_mutate` create, minimal accepted | 1 (+1 review) | **200 B** | title, body, 4 admission ints | ≥1 245 B | no |
| `wiki_mutate` create, *good* page | 1 (+1 review) | ~1 455 B (measured above) | kind, id/slug, title, full body, tags, links, sources, 4 ints, why | 3 461 B | no |
| `wiki_mutate` update — metadata only (`sources`/`tags`/`links`) | 1 (+1 review) | 92 B | id + the new values | ~2 100 B | no |
| `wiki_mutate` update — add one sentence | 1 (+1 review) | 84 B **+ the entire body re-emitted** | full replacement body (measured: 261 of 261 B on disk rewritten for one added sentence) | ~2 100 B | no |
| `wiki_mutate` link | 1 (+1 review) | 98 B | id, to_id, relation | ~1 900 B | no |
| `wiki_review` promote (everything pending) | 1 | 20 B | nothing | 604–1 696 B | **yes**, after a human approves |
| the intended minimal capture (`source_save` → `create`) | **2 write calls + 1 review + 1 approval** | ~345 B | ≥8 fields | ≥3 900 B | yes |

So the *floor* for "the wiki now knows it" is **three tool calls plus a human approval**, of which
two are model-authored write calls that must agree on an id the model cannot know until call 1
returns (§3.2).

### What the schema actually requires
The JSON schema the model sees declares exactly **one** required property for a mutation item —
`op` (`src/tools/wiki-tools.ts:659`; the other fifteen fields in `:655-687` carry no `required`),
confirmed on the built tool: `items.required = ["op"]`. The real requirements (`title`, `body`, four
admission integers for `create`; `id` for every op) live in runtime checks
(`src/mutation/mutator.ts:342-349`, `src/mutation/admission.ts:25-31`) and in the field
descriptions (`src/tools/wiki-tools.ts:662-663,673-683`). Consequence:
a model that reads only the schema will fail on its first call and learn the requirement from an
error string — one wasted round trip, and in staging mode some of those failures are silent (§4.3).

---

## 3. Friction, with file:line

### 3.1 There is no one-call capture, and no field that could carry a URL
`wiki_mutate` has no `url` argument anywhere in its item schema (`src/tools/wiki-tools.ts:655-687`).
A mutation can only cite `sources: ["<id>"]`, and that id is invented by `wiki_source_save` from the
URL and the day (`src/storage/id-slug.ts`, `sourceId()` → `src-<yyyymmdd>-<fnv8>`). Therefore
**nothing single-call can both record provenance and create a page.** The model must either make
two calls, or fabricate a source id — and fabrication is accepted in silence (§4.4).

### 3.2 The gate makes the model track two ids for one object
`wiki_source_save` returns both `id` (`src-20261121-26133060`) and `staged_as` (`src-d27dbe5c`)
(`src/tools/wiki-tools.ts:596-607`, `src/storage/staging.ts:123-149`). The first is what
`wiki_mutate.sources` must contain; the second is what `wiki_review({ids})` must contain. The
result note only says the first half:
`— once approved, reference "src-20261121-26133060" in wiki_mutate sources` (`:637`).
`prompts/mutation.md:46-47` adds the second half (`Read back staged_as`). Two id namespaces, one
sentence each, in two places.

### 3.3 The model is told the write is held, then retrieval contradicts it
Staging results say, verbatim:
`"note": "nothing written to the live wiki yet: 2 proposal(s) waiting in staging/ — present them to the user with their reasons, then call wiki_review to promote or discard them (approval: \"staging\")"`
(`gateNote`, `src/tools/wiki-tools.ts:192`, used at `:637`, `:900`).
That is honest and *still* insufficient: one turn later the same wiki answers a search with
`"coverage": "low" … "need_web": true` and
`"next_step": "web_search for the substance, then wiki_source_save the URL you used and wiki_mutate create with admission scores"`
(§4.5, measured over the **real 47-page corpus with both proposals staged**). The retrieval side has
no staging awareness at all — `WikiStore` search reads pages, never `staging/`
(`src/storage/markdown-store.ts`), and the router's advice is a fixed template
(`src/retrieval/*`). **The wiki forgets what it is holding, and instructs the model to re-derive it.**

### 3.4 Staging journals nothing, so a lost proposal leaves no trace
`staging.put()` (`src/storage/staging.ts:123`) writes the envelope and appends **no** `logs/` entry;
the live wiki has no `logs/2026-11-21.jsonl` at all today, while `staging/` holds two entries from
22:47 local. Promotion/decline *do* journal (`src/tools/wiki-tools.ts:1181`), so the missing log
file is positive proof that **no review was ever completed** on this queue. A later session's only
signal is the `pending` count in the runtime-context snapshot (`src/prompt.ts:80`: `proposals may
still sit in staging/ from an earlier turn — nothing is live until the user approves it`), which
names no subject and no id.

### 3.5 Admission is a second censorship layer in front of the human censorship layer
With `approval: 'staging'`, a human already reads the pitch and decides
(`renderApprovalPitch`, `src/mutation/pitch.ts`). The model must *also* grade itself on four 0..3
axes first (`src/tools/wiki-tools.ts:876`, `prompts/extraction.md:20-27`), and an honest grading of
a modest but genuine fact is rejected outright (§4.1). The rejection text is a dead end when no
host page exists:
`admission rejected (average 1.50 below threshold 1.75); if this belongs with an existing page use update/merge instead.`
(`src/mutation/mutator.ts:360`). The message never offers "say why it matters and let the human
decide", which is precisely what staging mode is for.

### 3.6 The gate validates less than the apply path
The staging branch checks only: admission present+in range (`:872-880`), payload size
(`:860-861`, `payload is … bytes, over maxStagedBytes … — condense the page before proposing it`),
and link targets in preview. `create` with **no body** stages happily as `(empty body)` (§4.3) and
then fails at promote time with `body is required` (`src/mutation/mutator.ts:343,111`) — *after*
the user has been asked and has approved, and with the proposal already consumed
(`pending_total: 0`). The knowledge is gone, the user saw a prompt for nothing.

### 3.7 `update` cannot be incremental
`update` takes a **full replacement body** (`src/tools/wiki-tools.ts:659`, `prompts/mutation.md:9-11`).
Measured: adding one sentence re-emits 261/261 bytes and rewrites the file. There is no `append`,
no `body_append`, no section-addressed write. Mid-task refinement — the normal shape of learning —
is therefore either a full rewrite (risking clobber of a concurrent session's edit, guarded only by
an in-process lock, `src/storage/markdown-store.ts`) or nothing. Metadata-only updates are cheap and
merge correctly (`src/mutation/mutator.ts:428`), which is the one bright spot.

### 3.8 The nudge asks for the whole pipeline at the worst moment
`src/hooks/wiki-nudge.ts:181-188` folds this into the next step:
`write it once, before you answer: wiki_source_save for the link, then wiki_mutate for the page; the write gate holds it for the user.`
That is a two-call, ~1 800 B, body-authoring interruption at the instant the model is trying to
compose its answer — with no cheap alternative offered ("save the link, refine next session" does
not exist as a mode).

---

## 4. Demonstrated failure modes (verbatim tool output)

All from `scratch/write-path-audit/probe*.mjs` against a throwaway `wikiRoot`
(`scratch/write-path-audit/wiki*`), rendering results through the tool's own `output.render`.

### 4.1 A modest, honest score is rejected
`scores {reusability:2, stability:1, novelty:2, abstraction:1}` →
```json
{"index":0,"op":"create","id":"…","status":"rejected","staged":false,"staged_as":"",
 "detail":"admission rejected (average 1.50 below threshold 1.75); if this belongs with an existing page use update/merge instead."}
```
The same content with `{3,3,3,2}` stages fine. Full matrix (`probe.mjs matrix`):
`RICH(3,3,3,2)` staged · `HONEST_AVG20(3,2,2,1)` staged · `ONE_ZERO(3,0,3,3)` rejected
`below individual floor 1: stability` · `LOW_EVERYTHING` rejected
`below individual floor 1: abstraction; average 0.75 below threshold 1.75`.
The gate is a threshold on *self-assessment*, not on knowledge: a model that grades itself honestly
is discouraged from capturing, and one that inflates four integers is not.

### 4.2 The staged write, as the model sees it
`wiki_source_save {title, url, why}` →
```json
{"id":"src-20261121-018f2ad2","staged_as":"src-8d99a652","staged":true,"deduplicated":false,
 "bytes":206,
 "note":"held for your review; nothing written to the live wiki yet: 1 proposal(s) waiting in staging/ — present them to the user with their reasons, then call wiki_review to promote or discard them (approval: \"staging\") — once approved, reference \"src-20261121-018f2ad2\" in wiki_mutate sources"}
```
On disk afterwards: `staging/src-8d99a652.json` (436 B), `logs/` **empty**, `entities/` **empty**.

### 4.3 The gate accepts what the apply path will refuse
`wiki_mutate {op:'create', title:'调月莉音（調月リオ）', admission:{3,3,3,2}, sources:['src-20261121-deadbeef']}` (no `body`) →
```json
{"status":"staged","staged":true,"staged_as":"pg-1d77fe3d",
 "detail":"CREATE 调月莉音（調月リオ） \"《调月莉音（調月リオ）》\" — (empty body) · sources: src-20261121-deadbeef"}
```
then `wiki_review {action:'promote'}` (approval granted by the seam):
```json
{"promoted":1,"applied":0,"rejected":1,
 "results":[{"id":"pg-1d77fe3d","status":"error","detail":"body is required"}],
 "note":"0 of 1 proposal(s) are now live; 1 not applied (each reason is in results)"}
```
Also visible here: `kind` defaulted to `concept` — a character page would land in `concepts/`
unless the model remembers `kind:'entity'` (`src/mutation/mutator.ts:344`).

### 4.4 A fabricated source id passes in complete silence
Create citing `src-19990101-00000000`, a card that was never saved: staged with
`"dangling": 0`, `"findings": []`, no warning. With `approval:'off'` it went live, and
`wiki_lint` reported only an unrelated `broken-link`. Cause: source refs are format-checked only
(`assertPageId`, `src/mutation/mutator.ts:398`); `checkTargets` covers `links` alone
(`:333-339`); `danglingOf` skips `kind === 'source'` (`src/graph/graph.ts:161`,
`src/validator/checks.ts:70-79`). The design reason (a card promoted out of order is a staging
race) is sound — but the result is that **provenance is unverified on the one path that needs it**.
Downstream, `wiki_inspect` renders the hole as
`"sources":[{"id":"unresolved","title":"missing source page","url":null}]` (`src/tools/wiki-tools.ts:546`) —
model-visible, but only if something inspects later.

### 4.5 The second-order failure, over the real corpus
`probe2.mjs live-copy` copies the live 47-page wiki (both proposals included) and searches:
```
wiki_search "调月莉音 蔚蓝档案 角色 外观 光环"  →
 "hits": [ … kuro-character-lod-cvars 9.8 … ],
 "coverage": "low", "use_wiki": false, "need_web": true,
 "advice": "Wiki has only weakly-related pages: … run a web search for the substance, then record its link and create wiki pages.",
 "next_step": "web_search for the substance, then wiki_source_save the URL you used and wiki_mutate create with admission scores …",
 "total_pages": 47
```
English query and `include_sources:true` variants: same verdict. **The answer is already sitting in
`staging/`; the wiki tells the model to go fetch it again.** This is the loop the user reported.

### 4.6 Promotion needs a human, and there is no fallback
`probe2.mjs reviewed-again` with no approval seam installed:
```json
{"pending_total":2, … "promoted":0,"applied":0,
 "note":"no approval channel is available and \"never\" policies reject automatically — leave the knowledge out of this turn (proposals stay in staging/ and can be reviewed again later)"}
```
`approvalNote`, `src/tools/wiki-tools.ts:108-117`; same phrasing for decline/cancel. In a
non-interactive or approval-less session, **nothing can ever become live by any path.**

### 4.7 Promotion order can still leave a page ungrounded
`probe2.mjs promote mutation-only` promotes the page alone (the user may approve a subset,
`prompts/mutation.md:55`): the page goes live, `wiki_inspect` reports
`"sources":[{"id":"unresolved","title":"missing source page","url":null}]`, `wiki_lint` says nothing
(`orphan` info only), and the card still sits in `staging/`. Provenance survives only if the human
picked both rows.

---

## 5. The live queue: what is stuck, and why

`C:\Users\pc\.dsh\wiki` (read-only): 19 `concepts/`, 1 `entities/`, 27 `sources/` = **47 pages**;
`index.md` 8 312 B; 12 log files, newest `logs/2026-10-26.jsonl` — the wiki had been idle for
about a month until tonight.

| staged file | what it is | staged_at (UTC) | waited at audit (23:09 +08:00) |
|---|---|---|---|
| `staging/src-d27dbe5c.json` | source card `调月莉音 - 百度百科（調月リオ / Blue Archive 角色条目）`, url `https://baike.baidu.com/item/%E8%B0%83%E6%9C%88%E8%8E%89%E9%9F%B3/63870604`, title-based id `调月莉音 - 百度百科（…）` | `2026-11-21T14:47:07.041Z` | ~22 min |
| `staging/pg-08c3fa89.json` | create `entity blue-archive-rio`, ~700-char body, `tags [blue-archive, character, moss-captioning]`, `sources ["src-20261121-26133060"]`, scores `{2,3,3,3}` → `average 2.75, minimum 2, accept:true` | `2026-11-21T14:47:24.599Z` | ~22 min |

Both are **valid** proposals: the citation resolves (`src-20261121-26133060` is exactly what
`wiki_source_save` returned in that session), and the admission verdict is `accept: true`. Nothing
is wrong with them.

Why nobody promoted them — from the transcript (`--E-ComfyUI--/session-152e6ca0-…`, turn 1):
1. The model called `wiki_search`, `wiki_source_save`, `wiki_mutate` (steps 1–3, 22:47) and then
   **went straight back to the user's task** (MOSS captioning); it never issued `wiki_review`.
2. `prompts/mutation.md:51-53` asks it to (`Before ending a turn that proposed anything, call
   wiki_review({action:"list"})` …), but the CORE prompt (`src/prompt.ts:83-98`) does not, and the
   nudge (`src/hooks/wiki-nudge.ts:185-187`) only covers "web used, wiki untouched" — here the wiki
   *was* touched, so no reminder was owed.
3. Promotion is the one write step that needs the human approval seam
   (`src/tools/wiki-tools.ts:1041-1195`), so even a model that calls it can do nothing alone.
4. The turn ended. `staging.put()` journals nothing, so the queue is invisible in `logs/`; the next
   turn's only reminder is the one-line `pending` note in the runtime snapshot. The session
   continued (turn 6, 23:13) on unrelated image work, with the two proposals still waiting —
   and a `wiki_search` in that later turn would have said `need_web: true` (§4.5).

So the queue is not stuck because of a bug; it is stuck because **"propose" and "publish" are
separate turns, and only the first one is on any model's critical path.**

---

## 6. Specification: one-call capture that keeps provenance and the approval guarantee

Principle: the *record* must be one call with no invented structure; the *publication* stays a
human decision. Everything the model currently has to guess (id, kind, four integers, why, the
source id) is either derivable from what it just read or deferrable.

### 6.1 New tool `wiki_capture` (or `wiki_mutate {op:'capture'}`)

```
wiki_capture({
  fact:   string   // REQUIRED — 1..3 sentences of what you learned, in your own words
  url?:   string   // REQUIRED in practice: the page you actually used
  title?: string   // source title; defaults to the URL's host+path
  subject?: string // page it belongs to; omit → a new page titled from `title`
  tags?:  string[] // optional
  merge?: 'auto'   // default: if a page on `subject` exists, append; else create
})
```
One call does all of it, in the same order the plugin already enforces internally:

1. allocate the source card id (`sourceId(url, title, obtained)`, `src/storage/id-slug.ts`) and stage
   the card;
2. resolve/create the subject page — append `fact` (+ `## Sources` cite) to an existing page instead
   of ever asking for a full replacement body;
3. set `sources: [<card id>]` **on the page it is creating, in the same payload** — so a dangling
   source edge becomes structurally impossible on the capture path (§4.4);
4. stage both, atomically, under **one** pending id, and return
   `{ id, staged_as, live: false, page: 'created'|'appended', next: 'wiki_review() on your next turn' }`
   — a single id to carry forward (§3.2), and one that is *also* the future page id.

Cost: **1 call, ~200–400 B of arguments, ~150 B of result** — versus the measured 3 calls /
1 820 B / 10 365 B (§1). No `admission` block: the four integers are replaced by deriving a
default from the request itself (`{reusability:2, stability:2, novelty:2, abstraction:2}`,
`accept:true` at today's 1.75 threshold) and surfacing `why` as *the human's* decision input, since
in `staging` mode the human is the filter anyway (§3.5). Keep scored admission for
`approval: 'off'` / `'inline'`, where no human reads the pitch and the gate is the only filter.

### 6.2 The three cheap changes that make the capture path *hold*

**(a) Make retrieval staging-aware — highest value, no capture cost.**
`wiki_search` (and the router verdict) scans staged proposals with the same
`queryTokens`/`scorePage` machinery and reports them:
```json
"staged": [{"id":"pg-08c3fa89","title":"Blue Archive 角色：调月莉音","op":"create","matched":9}],
"coverage": "staged",
"advice": "2 proposal(s) already staged on this subject — promote them instead of re-fetching.",
"next_step": "wiki_review({action:'promote'}) — or answer from the proposal without touching the web."
```
This single change closes the loop the user reported: no model that already staged something is ever
told to go to the web again (§4.5). It also gives the *human* the queue at the only moment they
look at the wiki.

**(b) Journal staging, so a proposal cannot vanish silently.**
`staging.put()` should append one `logs/<date>.jsonl` line (`op:'stage'`, id, kind, subject, why).
Today a staged proposal leaves no trace at all (§3.4); with a log line, a later session (or a
`wiki_lint` finding) can see the queue and the missing-promotion gap.

**(c) Validate at stage time what apply time will demand.**
Refuse a proposal that will be unappliable — `create` without `body`, unknown op, missing `id` on
non-create — when it is staged, not after the user has approved it (§4.3). One predicate, shared by
both paths, so the gate cannot promise what the mutator will not deliver.

### 6.3 Optional, in order of value per line of code
1. **`body_append`** on `update` (append text + merge sources) so refinement is a 100-B call instead
   of a full-body rewrite (§3.7). Guard it with the existing page lock.
2. **Verify source refs at promote time** (existence check in
   `Mutator.create/update`, not in `dangling`): a card that is not a page yet and not staged in the
   same review batch is a finding. Keeps the staging-race rationale intact while removing silent
   fabrication (§4.4).
3. **Trim the create result**: `suggestions` for a brand-new page are invitations to more work
   (five candidates = up to five `wiki_inspect` calls). Return them only when the page already has
   neighbours, or cap at two.
4. **Promote the whole capture atomically**: when several staged entries share a capture group,
   approving the page must pull its card along, so a human cannot approve half a provenance pair (§4.7).

---

## 7. Invariants a fix must not break
- **Nothing is live until the human approves** (`prompts/mutation.md:45-61`, `src/tools/wiki-tools.ts:1045`).
  `wiki_capture` stages; it must never write live unless `approval` says so.
- **No model call on the write path** — the staged path never invokes a model; defaults must be
  computed, not generated.
- **Nominations never write edges** (`src/graph/suggest.ts`); the capture path may create `source`
  edges only for the card it just made.
- **The core prompt is a 1 400-character contract** (`test/tools.test.ts`, `scripts/smoke.mjs`);
  the one-line capture must be sold in a sentence already there (`src/prompt.ts:92-93`), not by
  adding lines.
- **`lib/` stays committed** and the client bundle stays a single file; no new runtime asset.

---

## 8. Reproduction

```powershell
cd D:\WORKSPACE\dsh-llm-wiki-plugin
node scratch\write-path-audit\probe.mjs matrix            # admission accept/reject matrix
node scratch\write-path-audit\probe.mjs update            # full-body rewrite vs metadata merge
node scratch\write-path-audit\probe.mjs dangling-source   # fabricated source id, silent
node scratch\write-path-audit\probe.mjs sizes             # resident tool-definition bytes
node scratch\write-path-audit\probe2.mjs promote both|mutation-only
node scratch\write-path-audit\probe2.mjs validate-mismatch # §4.3
node scratch\write-path-audit\probe2.mjs reviewed-again    # §4.6
node scratch\write-path-audit\probe2.mjs live-copy         # §4.5 (copies the live wiki, read-only)
node scratch\write-path-audit\measure.mjs                  # §2 argument bytes
node scratch\write-path-audit\schema.mjs                   # required vs optional, from the built tool
node scratch\write-path-audit\real-cost.mjs                # §1, from the real transcript
```
Scratch roots (`scratch/write-path-audit/wiki*`) are disposable and were deleted/recreated by the
probes. The live wiki was only read and copied.
