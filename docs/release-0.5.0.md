# DSH-Wiki 0.5.0 — Capture Debt

Version 0.5.0 fixes one reported failure and everything that turned out to be
behind it:

> `wiki_search` finds nothing, the agent goes to the web, and what it learned is
> never written back to the wiki. The next session searches the same subject,
> gets nothing again, and re-crawls the same pages.

The plugin was at fault, not the harness's web tools. This document is the
record: what the recorded sessions showed, what changed, which switch controls
each piece, and what the release deliberately does not do. The six reports the
work was based on are archived under [`audit-0.4/`](audit-0.4/README.md), and the
plan that sequenced the work (with a reconciliation of plan against reality) is
[`iteration-plan-0.5-capture.md`](iteration-plan-0.5-capture.md).

## 1. Symptoms, and the evidence that proved it was the plugin

The reports were produced by decoding the harness's own session transcripts —
`session.v4.jsonl.zstd` files are multi-frame zstd, and `zlib.zstdDecompressSync`
decodes only the first frame, which is why the transcripts first looked like one
`{"type":"session"}` line. `scripts/session-read.mjs` walks the frames properly
and turns a session into a tool-call timeline; `scripts/replay.mjs` then replays a
whole corpus through the debt tracker offline.

What the corpus said:

| symptom the user reported | what the recordings showed |
| --- | --- |
| "It never remembers anything" | 160 sessions, 71 turns that went to the web, 29 captures: 40.8 %. All 14 turns that searched the wiki first and then researched the web wrote **nothing** (125 web calls, 0 writes). |
| "The reminder doesn't help" | Turns that received a reminder captured 48.3 % of the time, turns that did not 51.7 % — the nudge's marginal effect was zero, slightly negative. Worse, the reminder said "search again", and the model discharged it with one more `wiki_search` and answered. |
| "It's too expensive to write" | The cheapest capture in 0.4 was `wiki_mutate create`: seven required fields (including four self-graded admission scores), ~1.4 KB of arguments, a ≥3.4 KB read-back. An honest `{2,1,2,1}` was then refused — `average 1.50 below threshold 1.75`. |
| "Even when it writes, nothing shows up" | The one successful capture (2 valid proposals) was still sitting in `~/.dsh/wiki/staging/` long after; the live wiki had zero hits for `调月|莉音|rio`. Search had no idea staging existed, so the next turn sent the model to re-crawl. |

Two root causes were purely internal:

- **The trigger was inverted.** `src/hooks/wiki-nudge.ts` treated *any* `wiki_*`
  call as "the agent already visited the wiki". The resident prompt orders the
  agent to call `wiki_search` first, so doing the right thing was the one way to
  disarm the only enforcement the plugin had. In the replay, 23 of 23 such turns
  were silent.
- **Reading was never the problem.** Retrieval returned correct verdicts. What
  it could not do was recall across scripts and romanizations (a page titled
  `tsukatsuki-rio` was a miss for `调月梨音`, `蔚蓝档案` and `調月リオン`), and a
  `coverage: none` answer still shipped eight hit rows.

Also relevant, and unchanged by 0.5: a project-level instruction outranks this
plugin. `test_space/.agent/MEMORY.md` line 30 says *do not write to the wiki*;
the model reasoned exactly that, then paid the reminder off with one search. No
plugin-side wording can beat that, and 0.5 does not try (see §6).

## 2. The five mechanisms

### 2.1 Capture debt — `src/capture/debt.ts`

**Before.** Whether to speak was decided from tool *usage*: any wiki call meant
"the wiki was involved", so `wiki_search` returning `coverage: none` — the
strongest possible evidence that knowledge is about to be learned elsewhere —
counted as a visit.

**Now.** The question is *does this turn owe the wiki a capture?* A turn accrues
debt when all three hold (`owesCapture`):

- the wiki did not cover the subject — any recorded `wiki_search` verdict other
  than `high`, or no probe at all. `low` is `low`, and every newer verdict the
  router may grow (`staged`, `evidence`) normalizes to `low` in
  `normalizeCoverage`, because none of them is a page the model can answer from;
- at least one external *material* tool ran — `web_search`, `web_fetch`,
  `fetch_url`, any `mcp__*` tool, or any tool whose definition renders a `web`
  card (`rendersWeb` in `src/hooks/wiki-nudge.ts`);
- nothing was written back.

The rule that replaces the old trigger is one sentence: **a read never pays the
debt, only a write does.** `wiki_source_save`, `wiki_mutate`, `wiki_capture` and
`wiki_review` pay it (`WRITE_TOOL_NAMES`); `wiki_search`, `wiki_inspect`,
`wiki_guide` and `wiki_lint` do not. Deliberately, `read` and `skill` are not
material tools: counting a workspace file read would put almost every coding turn
in debt, and the noise would teach the model to ignore the reminder.

**The tool name is not evidence that anything was written.** Every one of the
following returns *successfully* with nothing written: `wiki_capture` under
`capturePolicy: "off"`, a rejected admission, a denied approval, an `apply()` that
came back `applied: false`, the `scored` redirect to `wiki_mutate`, `wiki_review
action: "list"` (read-only by contract), a review nobody was available to approve,
a `wiki_mutate` batch whose every op was rejected, a `wiki_source_save` refused
before review — and any of them as an error result. So `observe()` asks
`writeLanded(name, value, failed)` before clearing the debt, reading the real
receipt (`captured.length > 0`, `applied + discarded + promoted > 0`, a mutation
row that is `applied` or `staged`, …). A refusal records the reason
`write-refused`, keeps the evidence, and the next material result can still carry
the hint. The fallback is deliberate: an unrecognised shape counts as paid,
because a false "not paid" nags the user while a false "paid" is merely the old
behaviour.

Debt is per agent and per turn, and it does not survive the turn — the
cross-turn obligation is the journal's job (§2.5). The module is pure: no Cordis,
no filesystem, an injectable clock, which is what makes the replay harness able to
drive it directly.

**Switch.** `nudge` (`"debt"` by default; `"off"` registers no listeners;
`"next-step"` and `"turn-end"` are accepted as legacy spellings and normalize to
`debt`), `nudgeSubagents`, `refusalLatch`, `debug`.

### 2.2 Two delivery channels — `src/hooks/wiki-nudge.ts`

**Before.** One reminder, delivered on the first `agent/pre-step` after a web
call. In the corpus, 13 of 30 reminders were spent while 36 more web calls were
still coming — the moment of lowest information — and the copy itself invited
"do a search", which the model used as an escape hatch.

**Now.** Two notices, each delivered exactly once per turn per *session family*
(a parent and its subagents, deduplicated through `subagent/start`):

| tier | seam | what it is | budget |
| --- | --- | --- | --- |
| inline | `tools/post-execute` waterfall → `additionalContexts` | one hint attached to **the tool result that created the debt** — same step, no extra step | ≤ 160 chars |
| full | `agent/pre-step` waterfall → step messages | a fuller reminder folded into the step where the answer is composed — the turn is not extended | ≤ 320 chars |

Both name exactly one call: `wiki_capture(...)`. Neither suggests searching again.
`tools/result` remains wired as an **observation-only fallback** for hosts that
have no `tools/post-execute`; such a host still tracks debt and still gets the
full reminder, it just loses the same-step hint. The two channels deduplicate on
the call id, so a call is never counted twice.

The wording lives entirely in `debt.ts` (`renderInlineNotice`,
`renderFullNotice`); the hook is transport only. This is a rule worth keeping:
copy written next to the transport is copy nobody A/B tested. The full reminder
also takes the *landing* it can honestly promise — `stages for approval`,
`asks once`, `writes straight to the wiki` — derived from `capturePolicy` and
`approval`, because a wiki with no gate has nobody to approve anything.

**Switch.** `nudgeInline` (default true), `nudgeSubagents` (default true),
`refusalLatch` (default 2), `debug` (default false).

**`nudgeSubagents: false` does not mean the child's research is free.** A
subagent stays quiet — nobody is waiting on it — but its calls are mirrored onto
its family root while they happen, so the parent, the agent the user is actually
talking to, carries the debt and gets the reminder when *its* turn composes the
answer. Without that, delegated research in an Agent-Teams harness would be
captured by nobody, which is the original bug wearing a delegation costume.

### 2.3 One-call capture — `src/tools/wiki-capture.ts`

**Before.** Persisting knowledge was two writes: `wiki_source_save`, then
`wiki_mutate create` with a title, a full body, and four self-assigned scores —
the most expensive capture in the harness, and the only one that asked the model
to grade its own material first.

**Now.** `wiki_capture({subject, gist, url})` does the whole write in one call.
Required: `subject`, `gist`. Optional: `url`, `source_title`, `tags[]`,
`page_id`. The tool derives deterministically — no model call on the write path:

- the source card (id, title, retrieval time), deduplicated by URL against live
  cards *and* pending ones;
- the page body from a fixed `## Summary` / `## Details` / `## Sources`
  template, empty sections written as `(none)`;
- `sources: [cardId]` in the same payload, so a capture can never produce a
  dangling provenance edge;
- the page id from `subject`, or the caller's `page_id`;
- the admission verdict from the evidence (`captureAdmission: "implicit"`,
  default): a URL plus a real gist scores `{2,2,2,2}`, a gist with no source
  behind it `{2,2,2,1}`. The Admission Controller still runs; a capture does not
  get to skip it.

`page_id`, or a subject that already has a page, **appends** instead of
replacing: one bullet with the gist and a link, joined onto the existing body at
apply time (`AppendOp` / `appendBlock` in `src/mutation/mutator.ts`), so a page
edited between staging and promotion keeps those edits. A second capture on a
subject that is not live yet but has a **pending proposal** extends that proposal
instead of overwriting it (the staging queue keys its files by page id, so a bare
put used to destroy the first gist); the receipt then says
`· appended to the pending proposal`.

The receipt is five fields and no prose — `{captured, pending_total, live,
visible_to_search, note}` — kept under 220 bytes (asserted by
`test/capture.test.ts`), because a capture that costs its own explanation will not
be made twice.

**Switch.** `capturePolicy` (`stage` default / `inline` / `off`) and
`captureAdmission` (`implicit` default / `scored`). Note the interaction with the
low-level gate: with `approval: "off"` there is no gate at all, so
`capturePolicy: "stage"` writes **live** — parking a proposal in a wiki whose
owner has turned review off would queue work nobody will ever do.
`capturePolicy: "off"` still refuses everything.

Two other places had to stop teaching the old two-step, or the cheap path would
have been the one thing the model never heard about: the resident prompt (§3) and
the router's own `advice` / `next_step` for `coverage: none | low`, which are the
lines read at exactly the moment capture matters
(`src/router/knowledge-router.ts`, asserted in `test/retrieval.test.ts`).

The schema is also asserted, not just described: `test/capture.test.ts` measures
the registered `wiki_capture` parameters and requires them to stay under 1000
bytes and under half of `wiki_mutate`'s, with exactly `["subject","gist"]`
required and no `reusability`/`stability`/… properties.

### 2.4 Staging is no longer invisible — `src/tools/wiki-tools.ts`, `src/router/knowledge-router.ts`

**Before.** `wiki_search` searched live pages only. A proposal sitting in
`staging/` was, from the model's point of view, indistinguishable from knowledge
that had never existed — so the next turn re-crawled the web for material the
user already had in front of them.

**Now.** Two new coverage values, both annotations rather than retrieval
verdicts:

- **`staged`** — only a *pending proposal* matches. Rows carry `staged: true` and
  `status: "staged"`, capped at 3, added only when the live verdict is `none` or
  `low`, and **never** allowed to raise coverage to `high`. The advice says:
  approve it with `wiki_review({action: "promote"})` and search again — do not
  re-fetch.
- **`evidence`** — only the acquisition journal matches (§2.5). Returned in an
  `evidence[]` array with day / url / title / snippet / `unconsumed`, and the
  next step names `wiki_capture` with the recorded URL.

Every `wiki_search` answer also carries `pending_total` and, when it is non-zero,
a one-line `pending_note` about approving what is already queued. The verdict is
still computed from live pages *first*: a proposal or a receipt can only ever
downgrade the label, never inflate it.

**Switch.** `searchStaged` (default true). With it off, staged material stays
invisible until `wiki_review` promotes it.

### 2.5 Acquisition journal — `src/capture/journal.ts`

**Before.** If the model declined to write — the normal case in the corpus — the
turn left no trace at all. A later session could not even tell that this subject
had been researched.

**Now.** One JSONL file per UTC day under `<wiki>/journal/YYYY-MM-DD.jsonl`,
written from the hook when a material tool runs: timestamp, session, agent, turn,
URL, title and a snippet capped by `journalSnippetChars` (200). At most two URLs
per call — a receipt of where the material came from, never page text. Day files
older than `journalMaxDays` (90) are pruned when the plugin activates.

`wiki_capture` marks the matching records `used`, so `coverage: evidence` stops
resurfacing material that has already been distilled. A journal record is
evidence, not knowledge: it is never scored as coverage, never becomes a page,
and never appears in `sources/`.

**Switch.** `journal` (default true), `journalMaxDays` (90),
`journalSnippetChars` (200).

### 2.6 Retrieval, so the wiki answers in the language it is asked in — `src/retrieval/grep-retriever.ts`

**Before.** Scoring was title ≫ tags ≫ body with no identity weighting, `aliases:`
did not exist, and CJK bigrams were counted even when they crossed word
boundaries.

**Now.** Field weights are title 4 / tags and aliases 3 / **id 2** / body 1;
frontmatter `aliases:` is folded into the tags branch (storage and types
updated), so the other script of a name is an identity term; the rigged-up
bigram noise is filtered; and the router needs **two** strong identity hits (not
one) to call something `high`, and caps a `none` answer at 3 hits instead of 8.
Measured on the live wiki: `调月梨音` went from `none / 0.4` to `high / 13.8`, and
one `none` bucket shrank from 8 hits / 5450 B to 3 hits / 2204 B.

There is no switch beyond `searchLimit`: this is the correct behaviour, not an
option.

## 3. What to expect in practice

1. The model searches the wiki, gets `coverage: none`, and reads a page on the
   web. **On that tool result** it now sees one line: capture debt, the subject,
   the source count, and `wiki_capture({subject, gist, url})`.
2. If it ignores it, then **before it composes the answer** one fuller reminder
   is folded into that step's input — again naming `wiki_capture`, this time with
   the full argument template and "nothing reusable? ignore this and answer".
   The turn is never lengthened, so the answer stays the last thing on screen.
3. One call files the card, the page, the `sources:` edge and the admission
   verdict. In the default `stage` policy it lands in `staging/`, and the receipt
   says so in one line: `live: false`, `visible_to_search: true`.
4. The **very next** `wiki_search` on the same subject answers
   `coverage: staged` with the pending row and `pending_total`, instead of
   `none` and a fresh crawl. After `wiki_review({action: "promote"})` the same
   query answers `high` and the page is live.
5. If the model declines to capture at all, the journal still records that the
   subject was researched, and a later search answers `coverage: evidence` with
   the URL that was already read.

Measured on the recorded corpus (`cmd /c "pnpm replay"`): 149 sessions, 504
turns, 76 turns with external material, **51 debt-bearing turns, 22 wrote back,
0 silent debt turns**. Under the 0.4 rule, 21 of those 51 turns would have
received no reminder at all. The same corpus replayed through the *real hook*
instead of the bare rule (`pnpm replay --hook`) reports identical numbers, which
is what makes the figure evidence about the seams and not just the policy —
both drivers share one implementation (`simulateTimeline` /
`simulateThroughHook` in `src/capture/replay-core.ts`), so they cannot drift.

## 4. Migration

Nothing persisted changed shape.

- **Pages**: no format change. One optional frontmatter key was added,
  `aliases:`; a page without it behaves exactly as before.
- **Staging**: the directory, the file format and `wiki_review` are unchanged. An
  old proposal still promotes the way it did.
- **Config**: every new key has a default, so an existing `settings.yaml` keeps
  working untouched. `nudge: "next-step"` (and `"turn-end"`) are still accepted
  and resolve to the one live implementation, `debt`. `nudge: "off"` is still
  `off`. If you want to keep 0.4's single-channel behaviour, set
  `nudgeInline: false`.
- **Tools**: `wiki_capture` is a new tool, so it appears the next time the plugin
  loads — restart the app (or reload the plugin) after upgrading. Nothing else
  was renamed or removed.
- **Journal**: starts empty. There is nothing to migrate — with `journal: false`
  it is never created.
- **Host claim**: unchanged, `engines.dsh: ">=0.2.1-rc.2"`, lower bound only.
  0.2.2-rc.5 is now recorded as a measured host, and `scripts/compat/seams.mjs`
  additionally guards the `dsh-tool-web` package (including an absence assertion
  that `concludesTurn` stays out of the web tool schema).

## 5. How it was verified

Three nets, in the order they catch things:

- **`pnpm test` (307 assertions, 16 files)** — the semantics of each module:
  tracker rules, router verdicts, retrieval weights, the write path, the prompt
  byte budget (asserted, so it fails loudly instead of truncating).
- **`scripts/verify/*.mjs` (230 assertions, plain `node`)** — the release was
  attacked as a product rather than as a set of units: a real temporary wiki root
  through the real store, mutator, staging queue and journal (capture → stage →
  promote → `high`, and the `evidence` fallback with its `unconsumed` flag);
  hostile input at the edges (12 KB CJK subjects, 180 KB gists, concurrent
  captures on one page, garbage in `journal/` and `staging/`, the whole policy
  matrix); the seams exactly as the harness invokes them (real
  `tools/post-execute` waterfall, real `agent/pre-step`, `additionalContexts`,
  `enter.messages`, downstream decisions never mutated, hosts missing a seam);
  the resource surface (notice budgets, HTML inertness, CJK-safe snippet
  clipping, prune-on-activation, flat miss payload). Two defects it found were
  invisible to the unit suite: a reminder that described the wrong gate through
  the real entry point, and a typecheck regression that vitest could not see.
  Both are fixed, and both now have a test.
- **`pnpm replay --latch 0`** — 149 recorded sessions, 504 turns, 76 with
  external material, **51 with capture debt, 22 that wrote, 0 silent**, identical
  through the rule driver and through the real hook. The 0.4 rule would have
  stayed silent on 21 of those 51.

The adversarial rounds (two P1s, five P2s, the fixes, and what was accepted)
are archived in [`docs/audit-0.5/`](audit-0.5/): `REPORT.md` for round one,
`ROUND2.md` for the closing deltas.

## 6. Known limits and deliberate non-goals

- **The notice budget is small on purpose.** One inline hint (≤160 chars) and one
  full reminder (≤320 chars) per turn per family, and strictly zero bytes on a
  turn with no debt. A turn that already paid its debt gets nothing. Sending a
  second reminder does not produce a second write; the corpus shows it produces a
  second search.
- **The refusal latch is crude.** After `refusalLatch` (default 2) consecutive
  turns that received the full reminder and then ended *without a write*, the
  plugin goes quiet for the rest of that session, per agent. It cannot tell
  "the model refused" from "the material genuinely was not worth keeping", and it
  resets when a write happens. `0` disables the latch. That is the whole policy —
  it exists so the plugin can stop nagging, not so it can judge.
- **The append block lands at the end of the page body, not inside
  `## Summary`.** Appending is a pure string join at apply time
  (`appendBlock`), so it needs no model call, cannot rewrite a word the author
  wrote, and cannot conflict with edits made between staging and promotion. The
  cost is that the newest sentence is not in the summary paragraph: with
  `wiki_capture` the page reads "this is what the page says now, one bullet per
  capture". Folding those bullets into prose is a `wiki_mutate` `update`, i.e. a
  job for the model that actually read the page.
- **`captureAdmission: "scored"` still refuses to create.** Under that policy the
  tool answers with a refusal naming `wiki_mutate create`, because the four
  scores are a judgement no deterministic tool can invent — and inventing them is
  exactly what 0.5 stopped doing. Appends keep working in both modes, since an
  append needs no admission.
- **A project-level instruction beats the reminder, correctly.** `MEMORY.md`
  saying "do not write to this wiki" is the user's rule; the plugin's notice is a
  heuristic. The latch exists so this ends in silence rather than a fight. The
  plugin does not, and should not, try to detect such rules by reading project
  memory.
- **Staged work never counts as coverage.** `coverage: staged` exists so the
  model knows to *approve*, not so it can answer from a proposal it cannot cite.
  Likewise `evidence`: the journal proves a source was fetched, not what it said.
- **The journal is not a corpus.** Two URLs per call, a 200-character snippet,
  one file per day, 90 days. It cannot be searched for content, and it is never
  promoted into knowledge automatically.
- **The resident prompt has ~33 bytes of headroom** (section 1367 of the 1400
  the harness contract allows, asserted in `test/tools.test.ts` and
  `scripts/smoke.mjs`). That is a hard ceiling, not a target: the one-line
  `wiki_capture` mention earned its place, and anything further belongs in the
  playbooks the model pulls on demand. The next sentence added to the prompt must
  first delete one.
- **`wiki_inspect` reports an unparseable page, it does not repair it.** A page
  whose frontmatter was hand-mangled comes back as `{found: false, note:
  "… could not be parsed … wiki_lint"}`, with any host path scrubbed out of the
  note: the model gets a shape it can branch on and no absolute path to echo.
  `wiki_lint` is still the only place that lists the file.
- **Replay sees the decision, not the payload.** The transcript keeps the
  rendered tool result the model read, not the structured value, so coverage is
  parsed out of that text. The replay harness measures whether the plugin would
  have spoken; `test/capture-debt.test.ts` is what pins the tracker's semantics.
- **Untouched on purpose**: no auto-created edges (an auto-linked page stops
  looking like an orphan, and an orphan is the only signal that a page is
  unreachable), no web text in `sources/`, no forced `inline` approval prompt, no
  model call on the write path, and no further growth of the resident prompt
  (1367 bytes against a 1400-byte cap).
