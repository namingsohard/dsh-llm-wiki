# Analog audit — how this harness and its plugin ecosystem make the model persist knowledge

**Author:** `analog-audit` (delegated investigator)
**Scope:** read-only study of `D:\WORKSPACE\dsh-project-memory-plugin`, the live runtime inside
`D:\dsh\DeepseekHarness\resources\app.asar`, the harness's own memory-ish features, and
`dsh-llm-wiki`'s competing machinery. No file outside `scratch/reports/analog-audit.md` and
`scratch/analog-audit/` was created or modified.

## 0. Method and how to reproduce the citations

Only the `read` tool can see inside `app.asar`, so I extracted the packages I needed with the
existing scratch reader and cited line numbers from the extracted copies:

```sh
node .compat/asar/asar.mjs extract 'node_modules/@deepseek-ai/(dsh-repeat-tool-reminder|dsh-compaction-basic|...)/lib/' scratch/analog-audit/x
```

Every `path:line` below whose path starts with `@deepseek-ai/` means
`app.asar` → `dsh/node_modules/@deepseek-ai/<path>`, and the line number is that of the extracted
copy under `scratch/analog-audit/x/dsh/node_modules/@deepseek-ai/<path>` (byte-identical to the
archive member). Repository files (`src/…`, `prompts/…`) and the sibling plugin's `src/…` are cited
directly. Measurements were produced by `scratch/analog-audit/measure.mjs`.

Packages actually read (all in the live runtime, version line 0.2.1-rc.2):

| package | why it is in the sample |
|---|---|
| `dsh-repeat-tool-reminder` | the archetype of "inject a reminder because of what a tool call did" |
| `dsh-compaction-basic`, `dsh-compaction` | the harness's only *automatic* knowledge write |
| `dsh-session-title`, `dsh-session-title-first-prompt-llm`, `dsh-session-title-llm` | an automatic auxiliary LLM call with a fixed slot |
| `dsh-agent-instructions` | a durable file-backed knowledge layer injected as history, with change reconciliation |
| `dsh-plan-mode`, `dsh-time-context` | per-step context injection with durable state + change detection |
| `dsh-tool-todo`, `dsh-tool-goal`, `dsh-tool-skill`, `dsh-skill`, `dsh-skill-filesystem` | model-driven capture affordances, measured in schema fields |
| `dsh-tools` (`pipeline.js`) | the seams themselves: `tools/post-execute`, `additionalContexts`, `deferContext` |
| `dsh-system-prompt` | what a resident section costs and how runtime context is framed |
| `dsh-tool-web`, `dsh-web-search-deepseek` | what raw material a capture could be staged from |
| `dsh` → `docs/user/guide/mcp-memory.md` | the harness's official position on memory |

**Not found:** there is no bundled `dsh-project-memory` or any other memory package in the runtime
(`scratch/analog-audit/pkglist.txt`, filtered: only `@anthropic-ai/sdk` memory-stores and an
inspector SVG match "memory"). Project Memory on this machine is **entirely** the external
plugin `dsh-project-memory-plugin`; the harness ships the *seams* but no memory feature. There is
also no `D:\WORKSPACE\dsh-extensions` directory.

---

## 1. The skeleton every mechanism hangs on

Before the catalogue, the four seams. All claims below are about these, so get them exact.

**(a) `tools/post-execute` — a waterfall over a finished call, able to attach context to *that*
result.** `dsh-tools/lib/pipeline.js:668` runs
`waterfall(scopeTarget(...), "tools/post-execute", exec, result, () => ({ kind: "accept" }))`, and
`pipeline.js:683` merges `[...result.additionalContexts ?? [], ...decisionContexts]`. The doc block
at `pipeline.js:656-665` states the contract: *"Either decision may attach `additionalContexts`,
which are ferried on the returned result for the loop's active-batch FIFO."* The handler therefore
sees the **structured result** (`value`), not just the arguments — `pipeline.js:708-729` shows a
success result carrying `value`, `content` (rendered) and `meta` (presentation). This is why an
automatic capture from a web tool result is possible with **zero model calls**.

**(b) `ToolRunContext.deferContext` — the tool body can attach context to its own result.**
`dsh-tools/lib/pipeline.js:316-318`. Used by `dsh-tool-goal` to say "now write the closing
message" (`@deepseek-ai/dsh-tool-goal/lib/index.js:91-98`). A wiki tool could use the same channel
to say "I staged this, here is the id".

**(c) `agent/pre-step` — a waterfall over the messages about to be sent.** `dsh-plan-mode:168-183`
and `dsh-time-context:249-268` both `await next()` and then append to `decision.messages`. This is
what `wiki-nudge.ts` already does.

**(d) `agent.inbox.nextStep` — a durable queue re-read at every step.** `dsh-agent-instructions`
keeps a desired message in that queue and splices it after the last claimed message
(`dsh-agent-instructions/lib/index.js:1421-1440`, `1480-1495`). This is the "keep re-asserting
state until it is true" pattern.

**Delivery format that matters.** Every injected message carries `source: { kind, form, … }`:
`dsh-repeat-tool-reminder:2245` `REMINDER_SOURCE = { kind: "repeat-tool-reminder" }` plus
`form: "notice"` at `:2355`; `dsh-agent-instructions:960-964` `form: "instructions"`;
`dsh-system-prompt:141` frames runtime context with
`"Current runtime context. This snapshot supersedes earlier runtime-context snapshots."` The
repeated idiom — **"this supersedes / replaces the earlier one"** — appears three separate times
(`dsh-agent-instructions:125`, `:126`, `dsh-system-prompt:141`). For a memory system whose state
lives in an appended transcript, saying *which* snapshot wins is a load-bearing part of the text.

---

## 2. The catalogue

| # | mechanism | where | channel | push/pull | auto vs model-driven | trigger condition | failure mode it is vulnerable to |
|---|---|---|---|---|---|---|---|
| 1 | Resident policy section (Project Memory) | `dsh-project-memory-plugin/src/index.ts:27-49`, `prompt-provider.ts:60-69` | system prompt | **push, every request** | model-driven write | always | pays tokens every request; a model that ignores prose ignores it here too |
| 2 | Bootstrap variant of the same section ("this is an outstanding task") | `prompt-provider.ts:14-20, 66` | system prompt | push, only while memory is empty | model-driven | memory file absent | self-limiting: text persists after the write (they warn about it in-line) |
| 3 | Growth-gated write (approval seam) | `approval-gate.ts:8-30, 33` | `tools/pre-execute` → `ctx.approval` | pull (only fires on a call) | model-driven | write grows the file past budget | model never calls → gate never fires |
| 4 | Same-step reminder on a tool result | `dsh-repeat-tool-reminder/lib/index.js:2336-2368` | `tools/post-execute` → `additionalContexts` | **push, per offending call** | automatic trigger, model acts | N-th identical call | fires on a proxy signal, not on the knowledge act |
| 5 | Escalating reminder (gentle → detailed) | `…:2250`, `:2251-2255`, `:2351` | same | push | automatic | count == `thresholds[0]`, then ≥next | the detailed text is longer and arrives when attention is already spent |
| 6 | Chain reset on real user input | `…:2369-2372` | `agent/pre-step` | — | automatic | a `source.kind === "user"` message | unforgiving of agent-injected "user" rows |
| 7 | Automatic auxiliary summarization (compaction) | `dsh-compaction-basic/lib/index.js:243-278`, `:305-311`, `:280` | own LLM call with the conversation replayed as prefix | **automatic, harness-initiated** | model fills a fixed template | token pressure / overflow | costs a full model call; useless for *small* durable facts (it summarizes, it does not index) |
| 8 | Automatic auxiliary title call | `dsh-session-title-first-prompt-llm/lib/index.js:46-55` | own LLM call, 0 tools | **automatic** | model fills one line | first prompt of a session | one slot, no retrieval; not knowledge |
| 9 | Durable file layer injected as history, with reconciliation | `dsh-agent-instructions/lib/index.js:124-127`, `:972-984`, `:1421-1440`, `:1480-1495` | `agent/inbox` + `agent/pre-step` splice | push, on first step and on file change | model writes with ordinary Write/Edit | instruction file exists or changed | only reacts to files the model already edits; no solicitation to write |
| 10 | Per-step context with durable state + change detection | `dsh-time-context/lib/index.js:162-171`, `:249-268`; `dsh-plan-mode:158-165`, `:168-183` | `agent/pre-step` append | push, rarely | automatic | elapsed time / mode change | one more sentence per step, forever |
| 11 | Model-facing whole-list replacement | `dsh-tool-todo/lib/index.js:97-121`, `:172-188` | tool call | **pull** | model-driven | model decides | needs *some* push to fire at all (the description is the only solicitation) |
| 12 | Persisted goal with continuation rounds | `dsh-tool-goal/lib/index.js:122`, `:91-98` | tool call + `deferContext` wrap-up | pull | model-driven | model decides | same as 11 |
| 13 | Skill body pull (one call, one name) | `dsh-skill/lib/index.js`, `dsh-tool-skill/lib/index.js` | tool call | **pull** | model-driven | model decides | catalogue must exist in prompt to be reachable |
| 14 | Skill *authoring* via ordinary file write | `dsh-skill-filesystem/lib/index.js:146-151` (`invalidate` after a first-party mutation) | none — the harness reacts to a Write | pull | model-driven | model writes `SKILL.md` | no dedicated memory tool at all; nothing solicits the write |
| 15 | Official MCP-memory guidance | `…/dsh/docs/user/guide/mcp-memory.md` ("Optional shared model instruction") | system prompt | push | model-driven | always | the doc itself concedes prompt-only guidance is unreliable |
| 16 | `dsh-llm-wiki` resident section | `src/prompt.ts:83-98, 151-156` | system prompt | push, every request | proposes | always | 1358 chars resident; prose-only enforcement |
| 17 | `dsh-llm-wiki` state line | `src/prompt.ts:163-167` | `systemPrompt.context()` | push, latched, ≤272 chars | automatic | wiki size bucket / staging latch | coarse by design; says nothing about the *turn* |
| 18 | `dsh-llm-wiki` next-step nudge | `src/hooks/wiki-nudge.ts:176-189`, `:243-273` | `agent/pre-step` append | push, once per turn | automatic trigger, model acts | turn made web calls and no wiki tool ran | fires **after** the burst, at the composing step; ends the turn's guidance immediately |

Details worth reading twice:

**#1/#2 — the sibling plugin is push-only, and it knows a prompt is not enough.** It registers
**one** hook (`index.ts:27`), `system-prompt/assemble`, and nothing else: no `tools/post-execute`,
no `agent/pre-step`, no turn-end listener, no auto-append. The entire solicitation is a system
section. What it does that is clever is *conditional framing*: while `MEMORY.md` does not exist the
policy is followed by a paragraph that names the write as mandatory
(`prompt-provider.ts:14-18`):

> No persistent memory was recorded for this workspace when this snapshot was taken, so this is
> likely a first session here — and creating that file is an outstanding task of this session, not
> an optional extra. […] Ending this session without the file makes the next session pay for the
> same exploration again.

and it pre-empts its own staleness (`:20`): *"This snapshot stays fixed for the whole session, so it
keeps saying this after you have written the file."* Note the **absence** of any read-side
enforcement: there is no nudge on tool results, no turn-end check. Its safety comes from the fact
that its capture target is a *single small file the plugin itself surfaces in the prompt* — the
model sees the thing it must maintain on every single request. That is a much easier problem than
the wiki's, whose target (a page in a corpus) is invisible unless the model goes looking.

**#4/#5 — the reminder is attached to the *call*, in the *same step*, with a delivery channel that
does not fabricate a user turn.** This is the single most reusable mechanism in the runtime, and
`dsh-llm-wiki` does not use it. The exact strings (`index.js:2250`, `:2251-2255`):

> You are repeating the exact same tool call with identical arguments. Carefully analyze the
> previous result before calling again: if the task is not complete, try a different approach or
> different arguments instead of repeating the call.

> Repeated tool call detected:
> - tool: `${toolName}\n- consecutive_calls: ${count}\n- arguments: ${canonicalArguments}\nThe repeated calls are not making progress. Do not call this tool with these exact arguments again. Inspect the latest result and choose a different action, different arguments, or finish the task if enough evidence has been gathered.`

Three tuning decisions are visible in that text and all three transfer: (i) it **names the concrete
evidence** (tool, count, canonical arguments, truncated to `argumentsPreviewChars=500` with an
explicit `… (+N more chars)` marker, `:2288-2291`) instead of restating a principle; (ii) it offers
an **explicit exit** — *"or finish the task if enough evidence has been gathered"* — so the model is
never told "you must" without a legitimate way to decline; (iii) the two tiers differ in *kind*
(principle vs. specifics), not merely in length. And the counter reset (`:2369-2372`) keys on a real
`source.kind === "user"` message, not on any message.

**#7 — the only genuine automatic knowledge write in the harness.** Compaction decides *for* the
model that this material must be condensed, replays the conversation as the prefix of an auxiliary
call, and appends the directive as the FINAL user message (`:305-311`) — deliberately, says the doc
block at `:236-242`, so the provider's KV cache is reused. The directive (`:243-278`) is a rigid
template: 8 mandatory sections (`## Primary Request and Intent` … `## Critical Context`), *"keep
every section, in order"*, *"Write \"(none)\" for an empty section — never drop a section"*, and an
explicit merge rule for a previous checkpoint (`:277`):

> If the conversation already contains a `<compacted-summary>` block, it is a PRIOR checkpoint. Do
> not copy it forward verbatim: preserve still-true facts, drop stale ones, and merge newer
> information into a single consolidated summary under the same structure.

That is the same "one current page, stale entries rewritten or deleted" rule Project Memory writes
into its tool description, reached independently. The landing message is framed as established
background (`:280`), *"Continue the task directly from the messages that follow, without
acknowledging this checkpoint"* — i.e. the capture must not steal the turn.

**#9 — the closest thing to a knowledge base inside the harness.** AGENTS.md/CLAUDE.md files are
rendered into a **user message in history** (not the system prompt), with `form: "instructions"`,
an intro that states precedence (`:124`: *"Use them as guidance when applicable. More specific
instructions take precedence over broader ones. They do not override system, developer, or direct
user instructions."*), byte-budgeted truncation, a `<system-reminder>` frame whose close tag is
escaped in the body (`:138-140`), and — the interesting part — **reconciliation**: it tracks
per-scope content digests and re-emits a *replacement* baseline message when a file changes
(`:125-126`, `:1421-1440`). Capture is not its job: the model writes those files with ordinary
`write`/`edit`, and `dsh-skill-filesystem:146-151` shows the same stance for skills (*"Invalidate
this provider synchronously after a first-party filesystem mutation"*). The harness's answer to
"how does the model persist this?" is, in both cases, **the file tools it already has, plus a
watcher**.

**#11/#12/#13 — measure the capture in schema fields.** The smallest capture affordances in the
system:

| affordance | required model-authored fields | who else supplies |
|---|---|---|
| session title | **0** (the harness supplies the input) | everything |
| `todo_write` | **1** (`todos[]`; whole list replaced, `dsh-tool-todo:100-121`) | — |
| `create_goal` | **1** (`objective`, `dsh-tool-goal:122, :280-286`) | — |
| `project_memory_write` | **2** (`base_revision`, `content`, `tools.ts:69-84`) | revision from a read; `reason` optional |
| `wiki_source_save` | **1** (`title`; `url`/`obtained`/`why` optional, `src/tools/wiki-tools.ts:587-600`) | retrieval time defaults to now |
| `wiki_mutate` (create) | **7** (`op`, `title`, `body`, + `admission.{reusability,stability,novelty,abstraction}`, `src/tools/wiki-tools.ts:648-660` and the `admission: {` block) | — |

The wiki's *read* path is cheap; its *write* path is the most expensive capture in the entire
harness by a factor of 3.5 over the next worst, and the four admission integers are the only fields
in any of these schemas that ask the model to **introspect and score its own output** before it is
allowed to record anything. `todo_write` gets away with 1 field because the tool description
carries the policy (`dsh-tool-todo:21-24`) and the whole list is re-sent (last-write-wins, replay
deterministic, `:81-96`); the wiki's `wiki_mutate` chose whole-body replacement for `update` for
the same reason, but stacked a scoring rubric on top.

---

## 3. What each unit of `dsh-llm-wiki`'s own text costs

Measured by `scratch/analog-audit/measure.mjs`:

| unit | size | kind | when the model pays it |
|---|---|---|---|
| `CORE_PROMPT` (`src/prompt.ts:83-98`) | **1181 chars** (219 under the 1400 contract) | push | every request, byte-stable |
| resident section = core + wiki root + "live state rides in the snapshot" line (`:151-156`) | **1358 chars** | push | every request |
| state line via `systemPrompt.context()` (`:163-167`) | ≤ **272 chars** | push, latched | only when its text changes (prefix-cache conscious) |
| `renderNudge` (`src/hooks/wiki-nudge.ts:176-189`) | 6 lines, **≈570 chars** rendered | push | at most once per turn, and only after a web-without-wiki turn |
| `prompts/router.md` | 1906 chars | **pull** | only on `wiki_guide('router')` |
| `prompts/extraction.md` | 2063 chars | **pull** | only on `wiki_guide('extraction')` |
| `prompts/mutation.md` | 3879 chars | **pull** | only on `wiki_guide('mutation')` |
| `prompts/validation.md` | 2029 chars | **pull** | only on `wiki_guide('validation')` |

The resident budget is already 97% spent (1358 of the ~1400 the contract effectively governs), so
**any** improvement that adds resident prose must delete resident prose. The 9943 bytes of playbooks
cost nothing until asked for — which is also exactly why they cannot cause a capture: the model in
the failing transcripts never asked. `prompts/extraction.md:3-5` states the capture obligation
plainly (*"turn it into durable knowledge instead of leaving it in the transcript"*), and it is
still inert, because a pull document only reaches a model that already decided to look.

For comparison, the nudge is the single most expensive *per-turn* push the plugin has (≈570 chars)
and it is the one its authors wrote as enforcement.

---

## 4. The three strongest patterns

### Pattern A — attach the reminder to the tool result that caused it (same-step escalation)

**Borrowed from** `dsh-repeat-tool-reminder:2336-2368` (delivery channel) and its two-tier text
(`:2250`, `:2251-2255`).

**Why it is stronger than what the wiki does now.** `wiki-nudge.ts` listens on `agent/pre-step` and
fires at the *next* step after a web call (`:243-273`, one reminder per turn). The bundled reminder
fires on `tools/post-execute` for the call itself and rides `additionalContexts` onto that result.
Three consequences: the model reads it in the same step as the material, so the material is still in
context and it can act immediately; the trigger can carry **the actual evidence** (the URL it just
fetched) instead of a count; and it can escalate per-call rather than firing once. `wiki-nudge.ts`
already knows the failure it is defending against — its own module note (`:34-38`) argues for one
reminder per *turn* to avoid "spending the model's attention on the same sentence twelve times".
That argument is right about the *identical* sentence and is exactly why the bundled plugin
escalates instead of repeating.

**Sketch for `dsh-llm-wiki`.**

- New listener on `tools/post-execute` (in addition to the existing `tools/result` observation),
  matching `WEB_TOOL_NAMES`. Read the structured result: `web_search` returns
  `sources: [{ url, title?, snippet? }]` (`dsh-tool-web/lib/index.js:294-307, :344-345`), so the
  URLs are *right there* — no parsing of rendered text.
- Condition: first web call of the turn that has no wiki write yet (enter chrome), **and** the
  result yielded ≥1 URL. Return `{ ...downstream, additionalContexts: [msg, ...downstream.additionalContexts] }`
  — prepend, copy the downstream batch, never mutate it (the frozen-batch discipline at
  `repeat-tool-reminder:2366` and `wiki-nudge.ts:268-272`).
- Message: `createUserMessage({ content: [{type:'text', text}], source: { kind: NUDGE_SOURCE_KIND, form: 'notice', summary: 'wiki capture' } })`.
- Text, tier 1 (≈180 chars), naming the evidence:

  > `[dsh-llm-wiki] You just fetched N source(s) the wiki does not have: <url1>, <url2>.`
  > `Cheapest durable record: wiki_source_save(title, url). Page body can follow if the material is reusable.`
  > `If it is not worth keeping, ignore this and answer the user.`

- Tier 2 (second offending call in the same turn) adds the two facts the model actually lacks:
  the *id* semantics (*"`wiki_source_save` returns the card id; `wiki_mutate` `sources:` wants that
  id, not the URL"*) and the fact that a create needs admission scores.
- Keep the current pre-step nudge as the **turn-end backstop** — it is the only thing that survives
  a turn whose web calls happened before any listener was registered.

Cost: 0 resident chars, ≈180–300 chars per offending call, nothing when the turn touched the wiki.

**Vulnerable to:** firing on web calls that legitimately need no capture (a one-off lookup), which
is what the "ignore this and answer the user" exit is for; and to becoming the very repetition the
module note warns about if it does not escalate.

### Pattern B — the plugin stages the draft itself, then asks the model (or the user) to accept it

**Borrowed from** the three automatic captures: `dsh-compaction-basic:243-278` (machinery decides
that a capture happens; the model only fills a template) and
`dsh-session-title-first-prompt-llm:46-55` (a fixed slot with a fallback:
*"If the messages give little to name, still return a short best-effort title"*). Also from
`dsh-agent-instructions`' reconciliation: the harness re-derives the artifact from observed state
instead of trusting the model to remember to write it.

**The argument in one line:** every mechanism that *works* in this runtime is triggered by
machinery, and every mechanism that *fails* (a resident section, a playbook, a nudge) is triggered
by the model's own judgment — and the observed failure is precisely a model that chose not to.

**Absolute cheapest version, zero model calls.** On `tools/post-execute` for a successful
`web_search` / `web_fetch`, the plugin already receives structured `value` (`dsh-tools/lib/pipeline.js:708-729`).
It can write a **staged source card** (`staging/`, which already exists — `src/storage/staging.ts`)
and a **draft page skeleton** with the fetched snippet under an `## Evidence` heading and no claims,
then deliver one notice via `deferContext`/`additionalContexts`: *"staged source `<card-id>` and draft
`<page-id>` from the 3 URLs this call returned; run `wiki_mutate { op:'update', id:'<page-id>', body }`
to turn it into a page, or `wiki_review action:'discard'`."* The model's minimum job shrinks from
7 required schema fields to **one rewrite of a body it is looking at**.

**Why this is not cheating on the wiki's own design.** The write gate already stages nothing live
without approval (`src/tools/wiki-tools.ts:587-600` — `staged`, `staged_as`), and the plugin's own
`extraction.md:7-13` already asserts that a source card holds *only* title/URL/time. A staged card
produced from observed tool output is exactly the same artifact the model would have produced, minus
the step where it decided not to. The one hard constraint from `PROJECT_MEMORY` that this must not
break: **no model call on the write path** — and this design has none.

**Medium version, one auxiliary call (the compaction pattern).** At the end of a turn that made web
calls with no wiki write, issue an auxiliary `ctx.llm.stream()` call with the same cheap shape
compaction uses — replay the turn's material as the prefix, append a rigid template as the final
user message (cache-friendly, `dsh-compaction-basic:236-242`), steps:
`## Subject / ## Durable facts / ## Source URLs / ## Admission (4 scores, 0-3) / ## Worth keeping? (yes|no)`.
The `(yes|no)` slot with an explicit "no" is the analogue of the title prompt's
*"still return a short best-effort title … instead of explaining"*: it gives the model a
first-class way to decline, which a "you must write memory" instruction does not. Land the result in
`staging/` so the user's approval stays the last word.

**Vulnerable to:** drafting thin pages nobody accepts (mitigated by `staging/` and by asking for
`Worth keeping?` rather than "write a page"); cost, in the auxiliary-call version; and the epistemic
risk of a card that asserts provenance the model never actually used — the card records the URL the
tool returned, not the URL the answer relied on.

### Pattern C — make the capture affordance as small as `todo_write`

**Borrowed from** `dsh-tool-todo/lib/index.js:97-121` (1 required field, whole-list replacement,
`last-write-wins`) and `dsh-tool-goal:122` (1 required field). The wiki's create path currently
requires 7 model-authored values, four of which are self-assessment integers.

**Sketch.** A single `wiki_note` tool: `{ text: string (required), url?: string, title?: string }`.
Its body: default `admission` from the deployment (not from the model — the Admission Controller in
`src/mutation/admission.ts` already scores and journals weak candidates, so asking the model to
pre-score duplicates machinery the plugin owns); treat `url` as an implicit `wiki_source_save` and
return both ids; stage everything. Return the ids plus one line of `next_step`, and
`deferContext` a notice that names the staged ids (`dsh-tools/lib/pipeline.js:316`). The
`admission` scores can stay in `wiki_mutate` for callers who want to override the default.

**Vulnerable to:** a fourth overlapping write tool (the wiki already has 7) and to the model
inventing facts under a low-friction name — the staging gate and the "no raw material in a card"
rule are what must hold.

---

## 5. Judgment: is a push reminder ever enough on its own?

**The case that it is.** Push is cheap, stateless, and observable, and this runtime's own
best-tuned reminder is a push. `dsh-repeat-tool-reminder` is pure push on a heuristic signal, and
its authors clearly believe it works — they built escalation tiers, an arguments preview, and a
reset rule rather than an enforcement. `wiki-nudge.ts:10-13` argues the same thing
(*"a prompt is the weakest constraint in the system: under load the model skips it. This module is
the enforcement a prompt cannot be"*), and the sibling Project Memory plugin ships **no nudge at
all** and is treated as working. Pattern A costs no resident bytes, cannot corrupt a page, and
cannot be wrong about what the material was. If the only goal is "more captures than zero", A is
sufficient, and it is a strictly better version of what already exists.

**The case that it is not.** Three pieces of evidence, in increasing strength:

1. **The harness's own two functioning captures are not pushes.** Compaction and session titles are
   auxiliary calls that *machinery* initiates; the model fills a slot. Nothing in the runtime relies
   on a model choosing, mid-turn, to write durable knowledge — `todo_write` and `create_goal` are
   the only model-chosen captures and both are (a) about the turn's own progress, not about
   external knowledge, and (b) visible in the UI as their own card, which is a second enforcement
   the wiki has not got.
2. **The official memory guidance concedes the point.** `docs/user/guide/mcp-memory.md` offers a
   "shared model instruction" only as a fallback, prefaced with the reason it is needed: *"Add this
   short, vendor-neutral instruction to your existing model instructions if the server's tool
   descriptions do not trigger memory use reliably."* The harness's answer to unreliable capture is
   still prose — because for MCP it has no other seam. `dsh-llm-wiki` **does** have another seam.
3. **The failure is a decision, not an oversight.** In the brief's scenario the model called
   `wiki_search` first — it knew the wiki existed, it obeyed the resident policy, it received a
   `coverage: none` verdict — and then declined to write. A message at the composing step is
   competing against the user's actual request, and the request wins. Nothing about the *content*
   of the push changes that; the nudge already says exactly the right thing
   (`wiki-nudge.ts:182-187`). Meanwhile the `nudge msgs = 0` column in the brief means the existing
   push did not even fire — a push whose trigger is wrong cannot be the whole answer.

**Recommendation.** Push alone is not enough, and *more* push is not the fix. Do **A** because it is
cheap, correct, and fixes a trigger defect (same-step, evidence-bearing, escalating), and pair it
with **B's zero-model-call half**: the plugin stages the source card and a draft skeleton from the
tool result it already receives, and the notice says what was staged. That combination inverts the
question the model is asked. Today it is *"having finished the user's task, do you also feel like
producing 7 schema fields?"* — a question the transcripts say it answers "no". After A+B it is
*"here is a draft I already prepared from what you just read; say the word (or edit it)"* — one tool
call, or none, with `staging/` and the user's approval as the safety valve that both this plugin and
Project Memory already have. Pattern C follows for free if the staged draft is reachable through one
small tool rather than through `wiki_mutate` with four self-scored integers.

What I would **not** do: spend the remaining 219 resident characters on stronger prose. The
resident section is at 97% of budget and the failure mode it is trying to prevent is a model that
read it and moved on.
