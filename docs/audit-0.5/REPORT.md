# Adversarial pre-merge verification — `dsh-llm-wiki` 0.5.0 (capture loop)

Verifier: `verifier` (task-7) · Date: 2026-11-22 · Tree: `D:\WORKSPACE\dsh-llm-wiki-plugin`
Host under test: **DeepSeek Harness 0.2.2-rc.5** · Node v24.19.0 · Windows 11 / PowerShell

Mission: find what *looks* handled but does not work. Everything below was produced by running
the shipped artifact (`lib/`, not `src/`) through real stores, real tools and a fake-but-faithful
Cordis host. Scripts live in `scratch/verify/` and are reproducible one command each.

| script | area | result |
|---|---|---|
| `node scratch/verify/e2e.mjs` | 2 — end-to-end capture loop | **36/36 pass** |
| `node scratch/verify/edges.mjs` | 3 — hostile & boundary input | **48/48 pass** |
| `node scratch/verify/hooks.mjs` | 4 — hook/seam side | 53 pass, **0 defects** (round 2) |
| `node scratch/verify/resource.mjs` | 5 — resource & safety | 24 pass, **0 defects** (round 2) |
| `node scratch/verify/regression.mjs` | 6 — regression sweep | 39 pass, **0 defects** (round 2) |
| `node scratch/verify/delta.mjs` | round-2 re-check of the fixes | 29 pass, **1 open** (P2-5) |

> **ROUND 2 (2026-11-22 01:36, after the fix commit).** The round-1 report is below unchanged.
> Both P1s and P2-3/P2-4/P2-6 are confirmed fixed; **P2-5 is still broken in the shipped path**
> (the new code is correct but never receives the config — see "Round 2" at the end), and a
> **new P1** appeared: `tsc -p tsconfig.json --noEmit` now fails on the new test file, which makes
> `pnpm prepack` — the publish gate — red.

Verdict: ~~**ship after the two P1s are answered**~~ → **round 2: not shippable until the typecheck
regression is fixed; P2-5 needs the one-line wiring repair it was supposed to get.** Nothing found
is a data-loss or corruption bug; both P1s were in the *reminder* layer, which is the layer this
release exists to fix, and the one remaining functional defect is there too.

---

## 1. The gates

Run on the current working tree (dirty: the whole 0.5.0 change set is uncommitted). `lib/` is
current — every compiled artifact is newer than every source file (`regression.mjs` 1e).

```
$ node node_modules/vitest/vitest.mjs run
 Test Files  16 passed (16)
      Tests  298 passed (298)
   Start at  01:23:36
   Duration  6.10s
[exit 0]

$ node node_modules/typescript/lib/tsc.js -p tsconfig.json --noEmit          → [exit 0]
$ node node_modules/typescript/lib/tsc.js -p tsconfig.build.json --noEmit    → [exit 0]

$ node scripts/smoke.mjs
dsh-llm-wiki smoke: OK — review loop, direct writes, link cards, capture debt, and one-call capture all work on the built artifact
[exit 0]

$ node scripts/prompt-size.mjs
  section    : 1367 bytes
  + snapshot : 276 bytes (appended on change, not per request)
  router 2675 · extraction 2234 · mutation 4547 · validation 2520  (total 11976)
[exit 0]

$ node scripts/replay.mjs --latch 0
sessions scanned      149 (of 167)
turns                 504
turns with material   76
capture debt turns    51
turns that wrote      22
inline notices        75
full reminders        73
silent debt turns     0   (new rule; must be 0 with --latch 0)
old rule would skip   21 of 51 debt turns (30 turns fired at all)
[exit 0]

$ node scripts/compat/check.mjs 0.2.2-rc.5 --no-fetch
## seams — 32 declarations this plugin reads, 0.2.1-rc.2 vs 0.2.2-rc.5
  32/32 declarations read at both ends still read identically
  ABSENT   web tool: searching does not conclude the turn (dsh-tool-web)
  dsh 0.2.2-rc.5: admitted by the range, LOADABLE to its own gate, no seam moved — nothing to do.
[exit 0]
```

**Host claim.** `test/compat.test.ts:37` pins `HOST_RANGE = '>=0.2.1-rc.2'`; `package.json`
carries `engines.dsh: ">=0.2.1-rc.2"` and both dsh peers with the identical string. No upper
bound anywhere — the "no upper bound is a deliberate bet" assertion still holds
(`expect(manifest.engines.dsh).toMatch(/^(?:>=|>)\s*[0-9]+\.[0-9]+\.[0-9]+…$/)`).

**No finding.** Gates are green and the numbers are honest: 298 tests (4 more than the 294 I
measured before the last build), prompt section 1367 B against the 1400 B hard contract.

> P2 note, not a finding: resident prompt headroom is now **33 bytes** (was ~42). The next
> sentence added to `CORE_PROMPT` must be paid for.

`replay.mjs --latch 0` reporting `silent debt turns 0` is a *rule-only* claim — it replays the
tracker's decision function, not the seams. Area 4 is where the seams get tested, and that is
where the P1s are.

---

## 2. End-to-end on a real temporary wiki root — **no finding**

`scratch/verify/e2e.mjs`, 36 assertions, all pass. Real `MarkdownStore`, real mutator, real
staging, real journal, the eight registered tools called through `registered.get(name).execute(...)`.
No mocks of plugin internals; the only fake is the Cordis `ctx` (as `scripts/smoke.mjs` does).

Loop 1 (default config, `approval: 'staging'`):

```
search "Tsukatsuki Rio"            → coverage none, hits 0
capture subject/gist/url           → captured [src-e47653d1, pg-170ae60b], pending_total 2,
                                     live false, visible_to_search true
search again                       → coverage 'staged', use_wiki false, staged: true, 2 staged rows
review list                        → pending [src-e47653d1, pg-170ae60b], both with a pitch
review promote                     → applied 2, pending_total 0
search again                       → coverage 'high', use_wiki true, hits [tsukatsuki-rio]
inspect tsukatsuki-rio             → gist in body, sources edge to src-e47653d1
lint                               → only info:orphan
```

Loop 2: `approval: 'off'` → the same capture writes live (`live: true`, `pending_total 0`) and is
`high` immediately.

Loop 3 (journal evidence lifecycle, fake `tools/post-execute` feeding a real `web_fetch` result):

```
web_fetch (unconsumed)  → journal/2026-11-21.jsonl: {"ts":…,"kind":"web","agent":"agent-1","url":…,"title":…,"snippet":…}
search                  → coverage 'evidence', use_wiki false, evidence:[{day,url,title,snippet,unconsumed:true}]
capture                 → live/staged
search                  → coverage 'high', evidence []
search by URL only      → evidence []          (the record is marked used)
```

**Checked and clean:** the promoted page is genuinely reachable by `wiki_search` (`high`); the
`staged` verdict is honest about `use_wiki: false`; `markJournalUsed` really removes the evidence
row after the capture; `visible_to_search` matches what the next search actually does.

---

## 3. Hostile and boundary input — **no finding**

`scratch/verify/edges.mjs`, 48 assertions, all pass.

| probe | result |
|---|---|
| 12 KB CJK subject + 33 KB CJK gist | stored whole (700/700 units), id `p-5aebae52`, no U+FFFD |
| `wiki_inspect` of that page | body clipped at `maxInspectBytes` 24576, `truncated: true`, note `body truncated at 24576 bytes` — the **file** keeps every byte |
| 180 KB gist, `wiki_capture` and `wiki_mutate` | both refuse with the same `maxPageBytes 65536` wording |
| `wiki_mutate create` with no body | `status: 'rejected'`, "create needs a non-empty body", nothing staged |
| same URL captured twice | one card, stable id, both gists on the page |
| two concurrent `wiki_capture` (`Promise.all`) | loser gets a clean "page already exists … use op update"; no corruption, one gist lost (last-write-wins) |
| garbage in `journal/` + 3 corrupt `staging/` files | search, review list, promote, lint all survive; `pending_total` counts only parseable entries |
| `capturePolicy: 'off'` | refuses with a receipt, nothing written |
| `capturePolicy: 'inline'` | asks once; grant → live write; refusal → nothing written |
| `captureAdmission: 'scored'` | refuses `create`, append still works |
| `page_id: 'src-…'` | refused ("is a source card id, not a knowledge page") |
| subject `'!!!'` | `p-2d53a722`; a second capture extends the one pending proposal, both gists survive promote |

The CJK byte/char confusion I hit first was **my** bug (`raw.length` is UTF-16 units, not bytes);
`probe-truncation*.mjs` proves no silent data loss.

---

## 4. The hook side (fake host, real seams) — 4 defects

`scratch/verify/hooks.mjs`. The fake `ctx` mimics the real pipeline order
(`tools/post-execute` → `finalizeContent` → `tools/result`; verified in
`.compat/0.2.2-rc.5/dsh-tools/lib/pipeline.js`).

### 4.0 The reminder's call template really matches the tool schema — **no finding**

```
wiki_capture schema type=object; required: ['subject','gist']
inline (157 chars): [dsh-llm-wiki] capture debt: "A very long source titl…" (wiki: not searched),
  1 source(s) read. File it before answering: wiki_capture({subject, gist, url}).
full  (308 chars): … wiki_capture({subject:"<topic>", gist:"<what you learned>", url:"<page you used>"}) …
inline template fields: ['subject','gist','url'] (unknown: [])
```
Every name in both templates is a real parameter, every required parameter is present, both
budgets hold (≤160 / ≤320 with a maximal 24-source debt and a clipped subject), and **neither
text contains "search again" / "再搜一次" / "re-search"**.

### 4.1 P1 — a **refused** `wiki_capture` pays the capture debt

`src/capture/debt.ts:374-382` keys the debt on the tool **name**:

```ts
374:      if (isWriteTool(name)) {
375:        // A review/promote also pays the debt: the knowledge is now live.
376:        debt.wrote = true;
```

`failed` is computed on line 372 and then never consulted in this branch. The invariant in the
comment ("the knowledge is now live") is not what the code tests. Minimal repro — the receipt of a
real refusal, produced by the real tool, fed back through the real seam:

```js
// hooks.mjs section 4 — boot({ capturePolicy: 'off' })
const receipt = await registered.get('wiki_capture').execute({ subject: 'F', gist: 'nothing landed' }, …);
// → captured=[]  live=false  note=wiki.capturePolicy is "off": the write gate is closed,
//                                  nothing was captured — answer the user without filing this
post(exec('wiki_capture', …), { isError: false, value: receipt, … });
preStep({ agent:{id:'agent-1'}, turn: 1 }, { kind:'enter', messages:[m1] })
```

```
  real wiki_capture under capturePolicy "off" → captured=[] live=false note=…nothing was captured…
  PASS 4a the tool really refused: nothing captured, not live
  after that refused call: additionalContexts=0
  full reminder after the refused capture: 1 messages
  further material after the refused capture got 0 hints
  BUG-CONFIRMED a REFUSED wiki_capture (captured: [], live: false) pays the capture debt
```

One call that wrote nothing silences both tiers for the rest of the turn. The same holds for the
other refusal receipts the tool can return: admission rejection (`"nothing was staged — capture
again with a url and a fuller gist"`), a denied approval, `live.applied === false`, and the
`captureAdmission: 'scored'` redirect — all of them are `{captured: [], live: false}`.

Aggravating: **any** `isWriteTool` call pays, including a genuine internal error
(`isError: true` + `error`, the host shape for a throw — synthetic shape in the test, deduced from
the ignored `failed` flag) and a **read-only** `wiki_review action: "list"`:

```
  after a read-only wiki_review action:"list": 1 messages
  BUG-CONFIRMED a read-only wiki_review action "list" pays the debt, though nothing was written
```

Why P1 rather than P0: the material is not lost — its journal record stays `used: false`, so the
next `wiki_search` still surfaces it as `coverage: 'evidence'`, and the refusal note itself tells
the model what to do differently. The damage is that the release's headline metric ("silent debt
turns must be 0") is false in exactly the turns where the model *tried* and was turned away.

Suggested fix (one line, do not implement from here — I may not edit `src/`): treat a write as
payment only when it can prove it wrote — receipt `captured.length > 0` / `live === true` /
`pending_total > 0` — and check `failed` before the branch. `wiki_review` with
`action: 'list'` should never pay.

### 4.2 P1 — `nudgeSubagents: false` drops the debt instead of moving it to the parent

`src/hooks/wiki-nudge.ts:581-586`:

```ts
581:        if (parentOf.has(agentId) && !switches.nudgeSubagents) {
582:          // `nudgeSubagents: false` means the user hears from the agent they are
583:          // waiting on. The debt is still tracked — the parent picks it up.
```

It does not. Debt is stored per agent id (`debts.get(agentId)` in `debt.ts`); `familyRoot()` is
consulted only by `claimFamilyTier()` for de-duplication, never to move observations. Repro:
emit `subagent/start {id:'child-1', parentSessionId:'agent-1'}`, let **the child** fetch, then ask
the parent for its pre-step reminder:

```
  nudgeSubagents:false → child inline=0 full=0
  parent full reminder after the child did all the reading: 0 messages
  BUG-CONFIRMED nudgeSubagents:false DROPS the child's debt instead of moving it to the parent
                (wiki-nudge.ts:581 comment claims the opposite)
```

With the default `nudgeSubagents: true` the child does get both tiers (5b/5d pass), so the switch
is not broken in the default configuration — but the one documented reason to turn it off
("hear from the agent you are waiting on") silently disables capture nudging for every delegated
research turn, which in this harness (Agent Teams) is the normal shape of work. Either move the
debt to `familyRoot(agentId)` before the switch or fix the comment.

### 4.3 P2 — the full reminder promises the wrong gate

`renderFullNotice` (`debt.ts:302`) ends with "— it stages for approval". True for the default
`capturePolicy: 'stage'`; false for `capturePolicy: 'inline'` (it asks at call time) and for
`approval: 'off'` (it writes live). With `capturePolicy: 'off'` the tool refuses outright. The
model is told one thing and the receipt says another.

### 4.4 No finding — the rest of the seam work

* Inline hint really lands in `additionalContexts`: one message, `role: 'user'`, text content,
  `source.kind === 'plugin:dsh-llm-wiki'` (never the retired `'plugin'`), `form: 'notice'`,
  `summary: 'wiki capture debt (inline)'`, uuid id; the downstream decision is **not** mutated in
  place (JSON identical before/after) and an unknown field (`futureField`) survives the spread.
* Full reminder really lands in `enter.messages`: appended, originals preserved in order,
  `startsRequestSeries` and unknown fields survive, downstream batch length still 2.
* No double-send: one inline per turn, one full per turn (not per step), a `{kind:'reject'}`
  decision passes through untouched with no messages attached, and a call seen by both
  `tools/post-execute` and `tools/result` counts once. Inline + full in the *same* turn is
  intended — they occupy different steps (tool result vs. the step that composes the answer).
* A host that throws on `tools/post-execute`: activation survives, the warning is logged once,
  and `tools/result` still accounts for the material (the full reminder still fires).
* `nudge: 'off'` registers no seam at all. A `ctx` with no event bus registers all **8** tools
  and does not throw.

---

## 5. Resource & safety — 1 defect

`scratch/verify/resource.mjs`, 24 assertions, all pass but the one below.

* Notice budgets hold under the worst case (24 sources, 24-char clipped subject): inline 157 B,
  full 308 B.
* A page body holds the gist and nothing else: no HTML, no `<script>`, no page text from the
  fetched document. A model that pastes 40 KB of raw HTML as its gist gets inert text stored —
  the client renderer builds React text nodes (`inlineNodes`, `client/wiki-client.js:378`) and
  contains no `dangerouslySetInnerHTML`, so nothing executes.
* Journal snippet truncation respects `journalSnippetChars` and cuts on a character boundary: a
  400-char CJK snippet becomes 60 units ending in `…`, no U+FFFD, and the evidence row shows the
  clipped snippet, not the whole page.
* Retention is really enforced at activation: a 120-day-old `2025-07-25.jsonl` is deleted, today's
  file is kept, and a non-journal `NOTES.md` in the same directory is never touched.
* `wiki_search` cost: a total miss is a flat **592 B** payload at `limit` 1, 8 and 20 alike
  (`coverage: none` does not scale with limit); a 20-hit answer at `limit: 20` is 6184 B, i.e.
  ~310 B per hit, nowhere near a blow-up.

### 5.1 P2 — the persistent journal inherits the tracker's per-turn in-memory cap

`recordJournal` files `material.slice(seenBefore)`, and the tracker caps `material` at
`maxMaterial = 24`. Past 24 sources in one turn `seenBefore === material.length`, the slice is
empty, the fallback re-files the already-known list, and every new URL is dropped:

```
  40 web_fetch calls in one turn → journal records kept=24, distinct urls=24
  BUG-CONFIRMED the journal stops at 24 sources per turn (sources 25+ are lost)
```

The in-memory cap is a reasonable bound; the *journal file on disk* is the durable evidence log
that `coverage: 'evidence'` reads, so inheriting a transient cap there means the 25th–40th sources
are invisible to the next session. Parked at P2 because 24+ sources in one turn is unusual, but it
is a silent truncation of the durable artifact.

---

## 6. Regression sweep — 1 defect

`scratch/verify/regression.mjs`, 39 assertions, all pass but the one below.

* `lib/client.js` is byte-identical to `client/wiki-client.js` (sha256 `88fc17f4…`, 44262 B).
  `package.json` `files` still lists `lib` and `prompts`; `main` is `./lib/index.js`.
* Staging flow: capture → 2 proposals on disk → `review list` (indexed, each with a pitch) →
  `discard` → `discarded: 2`, `pending_total: 0`, `staging/` empty, and the discarded material is
  invisible to both `hits` and `staged`. An unknown id comes back in `unknown_ids`; `list` is
  read-only.
* Link graph: a relation-tagged edge is written as `links: ["beta | related"]` and read back as
  `{target: 'beta', relation: 'related'}` — **not** dangling (the quoting trap from memory is
  still handled). The backlink shows `via: 'link'` + the relation. An isolated page is an
  `info:orphan`. `op: 'link'` **refuses** a target that does not exist
  (`status: 'error'`, `no wiki page "no-such-page"`), so dangling edges can only come from hand
  edits — and a hand-written `"ghost | related"` is reported as `warn:broken-link` with the label
  quoted, while the valid `beta` edge stays quiet. A `[[omega]]` mention is inert unless
  `wikiLinkEdges: true`, where it becomes the same `broken-link` check.
* Deprecate never deletes: the file stays on disk with its body, `status: deprecated`,
  `superseded_by: new-way`; excluded from default search, returned with `include_deprecated: true`;
  lint does not flag it.
* A corrupt corpus (bad frontmatter, missing frontmatter, empty file, a stray `.txt`) does not
  stop lint (1 scanned, 3 `parse_failures`), search, writes or inspect of the valid page.

### 6.1 P2 — `wiki_inspect` throws out of `execute()` on an unparseable page

Every other tool in this plugin converts a bad page into a described result; `wiki_inspect`
lets `PageFormatError` escape:

```
  inspect of a corrupt page: { threw: 'PageFormatError: wiki page
    C:\Users\pc\AppData\Local\Temp\dsh-wiki-reg-aAMiyE\concepts\broken-yaml.md:
    bad frontmatter line "status active"' }
```
`lib/tools/wiki-tools.js:532` → `WikiStore.read` → `parsePage`. The host contains it
(`toolErrorResult()` in `dsh-tools/lib/pipeline.js:868` turns a throw into
`{isError: true, error: {message}, content:[{text:'Error: …'}]}`), so nothing crashes — but the
model gets a raw error string carrying an **absolute host path**, and the tool's own documented
`{found, note}` shape is not honoured. The same page is already reported by `wiki_lint` as a
`parse_failures` entry, so the information needed to answer gracefully is right there.

---

## Findings, severity-ordered

| # | severity | finding | evidence |
|---|---|---|---|
| 1 | **P1** | A refused `wiki_capture` (`captured: []`, `live: false`) pays the capture debt; ditto a read-only `wiki_review action:'list'` and any thrown write failure. Debt is keyed on the tool name and `failed` is ignored (`debt.ts:372-382`). | `hooks.mjs` §4, real receipt, shown above |
| 2 | **P1** | `nudgeSubagents: false` drops the child's debt instead of leaving it to the parent, contrary to the comment at `wiki-nudge.ts:581-586`. | `hooks.mjs` §5 |
| 3 | P2 | `wiki_inspect` throws on a page with unparseable frontmatter; the model sees `Error: wiki page <abs path>: …` instead of the documented result shape. | `regression.mjs` §5 |
| 4 | P2 | The journal stops recording at 24 sources per turn (the durable evidence log inherits `maxMaterial`). | `resource.mjs` §6 |
| 5 | P2 | `renderFullNotice` says the capture "stages for approval" in every configuration, including `capturePolicy: 'inline'` and `approval: 'off'`. | `debt.ts:302`, `hooks.mjs` 1g |
| 6 | P2 | `scripts/compat/seams.mjs` pins `tools/result`, `agent/pre-step` and `subagent/start` declarations but **not `tools/post-execute`** — the seam that carries `additionalContexts` and the `PostToolDecision` shape. A host change there would be invisible to `pnpm compat`. | grep, 32/32 seams list |
| 7 | P2 | Resident prompt headroom is down to 33 bytes (1367 / 1400). | `scripts/prompt-size.mjs` |

Explicitly clean (tested, no finding): the end-to-end capture → promote → `high` loop; the
`coverage: 'staged'` / `'evidence'` semantics including `use_wiki: false` and `unconsumed`;
journal `markUsed` removal; one card per URL; concurrent captures degrading to a clean error;
corrupt journal/staging/`concepts` entries never crashing search, lint, review or promote; the
whole policy matrix (`off` / `inline` grant / `inline` refusal / `scored` + append); the `src-`
namespace guard; symbolic-subject fallback ids; size-guard parity between `wiki_capture` and
`wiki_mutate`; `wiki_inspect` truncation being flagged; notice budgets, HTML inertness, snippet
truncation, prune-on-activation, `wiki_search` cost at `coverage: none`; staging discard/list/
unknown-id; relation-tagged edges, dangling via hand edit, orphan; deprecate-never-delete;
`lib/client.js` identity; activation on hosts missing `tools/post-execute` or the event bus.

## Ship or not

**Ship, with findings 1 and 2 fixed or explicitly accepted before the tag.** The substance of
0.5.0 verifies: a model that searches, reads, captures and reviews gets a page that the next
`wiki_search` returns as `high`, through a real store, real staging and a real approval flow; the
hostile-input, resource and regression surfaces are all intact, and I could not manufacture data
loss, corruption, or a crash that escapes the harness. What does not hold is the last mile of the
nudge ledger: a call that *tried and was refused* is recorded as a payment (finding 1), and the
one switch that is supposed to hand the reminder to the parent agent silently throws the debt away
(finding 2). Both are small, local, and in the layer whose entire job is to stop the silence this
release was written to end — which is exactly why they should not ship unexamined. Findings 3–7
are cosmetic or operator-facing and can go to the next patch.
