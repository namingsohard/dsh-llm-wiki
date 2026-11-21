# Nudge audit — why the web-access enforcement never causes a wiki write

`dsh-llm-wiki` @ 0.4.0 (repo and installed profile copy are the same code).
Host: DSH 0.2.1-rc.2 (`D:\dsh\DeepseekHarness\resources\app.asar\dsh`, 304 lockstep packages).
Investigation only: nothing outside `scratch/reports/` and `scratch/nudge-audit/` was written.

Method: read `src/hooks/wiki-nudge.ts`, `src/index.ts`, `src/config.ts`, `src/prompt.ts`,
`test/nudge.test.ts`, `lib/hooks/wiki-nudge.js`, `lib/index.js`; confirmed the live host
contracts with `cordis_inspect_query` (host `Event`/`Service`/`Tool` providers); replayed the
watcher's own predicate over **every session transcript on this box** (71 web-bearing turns);
reproduced the decisions by driving the **built** `lib/hooks/wiki-nudge.js` directly.
Scripts: `scratch/nudge-audit/{repro.mjs,predicate.cjs,gap.cjs,notice-timing.cjs,survey.cjs,
plugin-active.cjs,tool-names.cjs,reminder-records.cjs}`.

Build parity: `src/index.ts:93` ≡ `lib/index.js:80`; the decisive guard is
`src/hooks/wiki-nudge.ts:261` ≡ `lib/hooks/wiki-nudge.js:164`. **No install gap, no build drift.**

---

## 0. Verdict in one paragraph

The enforcement hook is *registered and firing* (30 reminders in 22 sessions on this box), but its
firing predicate is inverted with respect to the behaviour it is meant to enforce: it stays silent
for **every turn in which the model did what the resident prompt tells it to do** (call
`wiki_search` first) and only speaks on turns that skipped the wiki. Replay over the whole corpus:
**23 of 23 turns that called a wiki tool before their first web call got no reminder; 0 turns ever
got a reminder when a wiki tool had been observed before the first web step**
(`scratch/nudge-audit/predicate.cjs`: `predSilentActualSome: 0`). In 14 of those silent root-agent
turns the model read the web (125 web calls in total) and never wrote anything.

**But the hook is necessary, not sufficient, and fixing only the predicate will not produce a
single new page.** Cross-checked against `scratch/reports/case-forensics.md` (§6 below), the
flagship session shows the reminder being *delivered and read* — and then refused, because of a
standing project rule ("不要主动写 dsh-wiki") and because a capture that is staged needs a
mid-task approval popup the model declined to trigger. The three causes, ranked by how much of the
observed "read a lot, wrote nothing" they explain:

1. **the suppression predicate (D1)** — no reminder in the exact turns the user described;
2. **`approval: staging` as the default (D10)** — the one capture that did happen is invisible
   forever (2 proposals still sitting in `C:\Users\pc\.dsh\wiki\staging\`, zero hits for
   `调月|莉音|rio` in the live wiki);
3. **the mechanism competes with explicit user rules (D12)** — a project memory line forbidding
   proactive wiki writes outranks both the resident prompt and the reminder, and the reminder has
   no way to notice.

The user's "the web tool changed" hypothesis is **refuted** for this host (see §2c); the failure is
ours.

---

## 1. Defect table

Line numbers are `src/` (lib is one build behind by design: same statements, same order).

| # | file:line | Defect | What real turn shape it suppresses | Can it silently lose the reminder? |
|---|---|---|---|---|
| **D1** | `src/hooks/wiki-nudge.ts:261` (`if (watch.web === 0 \|\| watch.wiki) return downstream;`), with `:279-280` (`WIKI_TOOL_NAMES.includes(exec.name) → watch.wiki = true`) and `:55-56` ("Any wiki tool call counts") | A **wiki read** is scored as a **capture**. Any of the 7 wiki tools — including `wiki_search` that found nothing, `wiki_lint`, `wiki_guide`, `wiki_review` — permanently mutes the turn | **Exactly the reported failure**: `wiki_search` (coverage none) → web → no write. Reproduced: `scratch/nudge-audit/repro.mjs` case A/C → `messages injected: 0` | **Yes — the main loss.** 23/23 wiki-before-web turns silent, 0 exceptions |
| **D2** | `src/hooks/wiki-nudge.ts:235` (excluded agent ⇒ `undefined`) + `:337-344` (`subagent/start` → `agents().get(info.id)` → `subagents.add`) | The agent that read the web is **excluded by construction**; the parent that the user waits on has `web = 0`, so its own predicate stays false | Any delegated research (Agent Teams, `subagent`, background jobs): child fetches 20 pages, parent answers, nobody captures | Yes. Evidence: `depth=1` sessions `dc6cc4ca…`, `dd0b72de…` would-fire-else; their parents show no web calls |
| **D3** | `:262` + `:282-286` (`nudgedTurn` claim-before-publish) | One reminder per turn, delivered at the **first** pre-step after the first web call — i.e. mid-burst, about material that does not exist yet | 13 of 30 observed reminders arrived **before** the last web call (36 web calls came after the reminder) — `notice-timing.cjs` | Not lost, but spent at the moment of lowest information value |
| **D4** | `:176-189` (`renderNudge`), text at `:283`; 530 chars / 6 lines (measured, `repro.mjs` case H) | The text (a) says "run `wiki_search` on what you just learned" — a search the model just proved empty or, in D1-adjacent turns, redundant; (b) spends 3 lines on staging/`wiki_review` mechanics that compete with the user's ask; (c) contains an explicit escape hatch ("If nothing here is worth keeping, skip it silently"); (d) carries no specifics (no query, no URL, no page id) | Turns where the model is mid-task and time-pressured: the cheapest reading of the text is "acknowledge and move on" | Yes — attentionally. 19 of 30 reminded turns still wrote nothing |
| **D5** | `:67` (`WEB_TOOL_NAMES = ['web_search','web_fetch']`) | "Web access" is a **hardcoded two-name whitelist** | Browser/MCP research: `mcp__chrome__navigate`, `mcp__chrome__evaluate`, `mcp__chrome__get_web_content` etc. are used on this box (8 + 2 + … calls, `tool-names.cjs`) and are invisible to the watcher | Yes, silently |
| **D6** | `:84-125` (`ToolResultPayload` declares only `name`/`agent`), `renderNudge(:176)` takes only a count | The watcher **throws away the tool results it receives**. `tools/result` hands it `result.value`, which for `wiki_search` carries `coverage / need_web / query / advice / next_step` (`src/tools/wiki-tools.ts:329-394`) and for `web_*` the sources' `url/title/snippet`. So the trigger cannot distinguish "coverage high, went to the web to verify" (no debt) from "coverage none, went to the web for facts" (debt) | Fires on both, stays silent on the second when D1 applies. Over-firing on no-debt turns is what teaches the model to ignore it | Mixes false positives and false negatives |
| **D7** | `:248-262`: `asTurn` (`:140-142`) returns `-1` for a missing/non-numeric `turn`; `nudgedTurn` is initialised `-1` (`:296`) | A pre-step payload without a usable `turn` is **always** "already nudged" (`-1 === -1`) | Any host/format drift that drops `turn`: the hook goes permanently silent with no log | Yes, totally silent. `repro.mjs` case D → `messages injected: 0` |
| **D8** | `:254-259` — counters reset **only** when a pre-step observes a turn change | If pre-steps are missed for a turn (late registration, agent resumed mid-turn), the previous turn's `web` count leaks into the next | Over-firing on a clean turn (cosmetic) and wrong `web` counts in the text | Not lost; corrupts the message |
| **D9** | `:230-240` / `:140-142` / `:337-344` | Every early return is silent: `asAgent` undefined, `asTurn` -1, `agents()` unresolvable, disposer throw swallowed (`:367-375`) | Nothing is lost *at runtime today*, but a broken seam looks exactly like a clean turn | Turns a total failure into an invisible one. There is **no** log line, counter or `tools/result`-visible trace of "nudge decided to be quiet" |
| **D10** | `src/config.ts:14-21`, live default `approval: staging`; staging currently holds 2 files | Even an obeyed reminder does not make the wiki *searchable*: `wiki_source_save`/`wiki_mutate` only propose, and `wiki_review` needs the user. The next session still starts from zero | Any capture debt the user never reviews — which the reminder's own text ("the write gate holds it for the user") half-announces | Not a hook bug, but it removes the payoff the hook exists to protect. **Evidence (case-forensics §5):** the single successful capture of 2026-11-21 (`session-152e6ca0…`) is staged as `pg-08c3fa89` / `src-d27dbe5c` and the model's own reasoning is *"to avoid an unnecessary prompt, I'll just stage and mention … leaving them staged is fine"* |
| **D11** | `:261` trigger requires `watch.web > 0` (`:67`) | The trigger is **web-access only**, so knowledge the model already holds — its own domain knowledge, a skill file, a repo it just read — can never be captured by this mechanism. Turn `--E-ComfyUI--\session-45172f3d…` (0 web calls) answers a character/identity question from memory and writes nothing, with no path to a nudge | Local/skill/`read`-sourced research: the whole "picture → prompt" workflow the user actually runs | Yes, structurally. Compounded by an affordance gap: the model's stated reason was *"creating a character page … with only my own knowledge isn't a source. Skip."* — yet `sources:` is **optional** in `wiki_mutate`; nothing in the prompt or the tools says a page may have no source card |
| **D12** | `src/prompt.ts:83-98` (core prompt asserts wiki-first unconditionally) + the whole hook | The mechanism has **no notion of a standing user prohibition**. In `D:\WORKSPACE\test_space\.agent\MEMORY.md:30` the user had written *"不要主动写 dsh-wiki，被否过的内容别重提"*; the model obeyed the user and refused, and the reminder — delivered, read, quoted in reasoning — was satisfied by doing only its first half (*"run wiki_search"*) | Every project where the user has said "don't write to the wiki". Result: the agent looks disobedient when it obeys the user, and noisy when it obeys the plugin | Not lost, but spent on a turn where the plugin must lose. (The `project-memory` plugin is now `disabled: true` in `cordis.patch.yml:97-98`, so this particular rule is no longer injected — the *class* of conflict remains) |

Correct-by-design pieces (do not "fix"): waterfall order `await next()` then append (`:359-364`)
keeps other listeners' veto power; `kind !== 'enter'` passes through with the debt still owed
(`:262-263`, `repro.mjs` case G); claiming `nudgedTurn` before publishing is the right
at-most-once discipline; the message shape (`source.kind = plugin:dsh-llm-wiki`, `form: notice`)
is exactly what session format v4 requires and what shows up in transcripts as a notice.

---

## 2. Host-contract audit (live, this host)

### (a) `tools/result` — fires for every tool, payload is rich

```
'tools/result'(this: Scoped<ToolsService>, exec: Readonly<ToolExecution>,
               result: Readonly<ToolExecutionResult>): undefined      // mode: emit
"Observe the frozen, lossless-JSON final outcome. Listener failures are contained.
 Scope-filtered dispatch (@deepseek-ai/dsh-scope): keyed by `exec.agent`."
```

`ToolExecution extends ToolExecutionInput` → `{ callId, rootCallId?, name: string, schema?,
arguments, agent?: Agent, toolSet? }`; the result is `ToolExecutionResult` =
`ToolExecutionFailure | ToolExecutionSuccess`, and **`ToolExecutionSuccess` carries
`concludesTurn?: true` and `additionalContexts?: UserMessage[]`** (quoted from the `Service tools`
contract, see (c)). So `exec.name` / `exec.agent` are the right field names (confirmed: the hook's
own reminders fire, which requires observing `web_*` results), and `result.value` + `arguments`
are available for a smarter trigger — the current code (`ToolResultPayload`, `:117-120`) discards
them.

### (b) `agent/pre-step` — appending messages *is* the step's input

```
'agent/pre-step'(this: Scoped<Agent>, payload: { agent; messages: UserMessage[]; turn: number;
                  step: number; signal: AbortSignal; modelSelection }, next: () => Promise<PreStepDecision>)
PreStepDecision = { kind: 'reject' } | { kind: 'enter'; messages: UserMessage[]; startsRequestSeries?: true }
"Reject a proposed step or replace the messages that enter it. Calling `next()` preserves the
 current messages."                                                        // mode: waterfall
```

So `enter.messages` is literally the batch handed to the model for **that** step: the reminder
reaches the same turn, and no extra step is created (nothing is added to the next-step inbox).
Transcript-confirmed: notices appear as `user/message` records with
`source.kind=plugin:dsh-llm-wiki, form=notice, summary=wiki-first reminder` **inside** the turn,
immediately before the following step
(`reminder-records.cjs` on `session-a5e44369…`: two such records, no extra turn).
Caveat for D7: `turn` is `number` in the contract, so `-1` should not happen — but the code
degrades into silence if it ever does.

### (c) The web tools did **not** change — the hypothesis is wrong

`cordis_inspect_query(host, Tool, listTools)` lists, by those exact names:

* `web_search` — "Search the web for current information. Returns an optional summary answer and a list of source URLs." (`queries: string[]`, 1–10)
* `web_fetch`  — "Fetch the content of a specific HTTP(S) URL and return it decoded to text." (`url`)

Both are present in the live agent's tool set alongside the seven `wiki_*` tools, and
`WebSearchResultView` / `WebFetchResultView` (`card: 'web'`, `kind: 'search' | 'fetch'`,
`sources: {url,title,snippet,publishedAt}[]`) are the canonical presentation shapes. There is no
renamed, MCP-backed or bundled replacement.

`concludesTurn` is **not** a property of these tools; it is a property of a *result*
(`ToolExecutionSuccess.concludesTurn?: true` — "a tool result carrying `concludesTurn` ends the
turn at its step", quoted from `agent/turn-stopping`). Empirically the web tools never conclude a
turn: in `session-e34a07d8…` turn 1 the model fetched across steps 2→8; in `session-a5e44369…`
turn 1 the model issued `web_search` at step 2 and kept going to step 8. So the "there is no next
step to nudge" scenario does not occur here — but it is a real future risk, and the hook has no
guard for it (`result.concludesTurn` is available and ignored).

Seams that **exist** in this version and matter for a redesign:

| seam | signature (live) | available to a hook? |
|---|---|---|
| `tools/result` | emit, `exec` (name/arguments/agent/schema) + `result` (value / error / `concludesTurn` / `additionalContexts`) | yes |
| `agent/pre-step` | waterfall, `enter.messages` replacement | yes |
| `agent/turn-stopping` | serial; a listener may `agent.steer(...)` → **buys another step** (the reason WIKI-NUDGE-1 was reverted) | yes, but it extends the turn |
| `agent/inbox/*`, `agent/status`, `agent/error` | emit | yes |
| `agent/created` | emit `{ agent, source }` | yes |
| `subagent/start` | emit `info: SubagentRunInfo` (`id`, `parentSessionId`, …); "for in-process providers, `ctx.agents.get(info.id)` resolves during this notification" | yes |
| `subagent/end` | emit `info: SubagentRunEndInfo` — "run identity, durable direct creator `parentSessionId`, and terminal outcome"; same scoped audience as `subagent/start` | yes |
| `tools.register(definition, options)` / `tools.restrict` / `tools.get(name, scope, toolSet)` | registry; `ToolRegistrationOptions.when` = step-time activation condition | yes (plugin side) |
| tool-side `deferContext(context)` / result `additionalContexts` | `ToolRunContext.deferContext`, `ToolExecutionSuccess.additionalContexts` | **only inside a tool**, not from a hook |
| `systemPrompt.section` / `.context` | already used by this plugin | yes |

---

## 3. Transcript evidence (all sessions on this box, 71 web-bearing turns)

Replay of the code's own predicate, step-accurate (a step's tool calls are one batch; the pre-step
for step *k* has observed every call from steps < *k*):

```
turnsWithWeb: 71 | predicate fires: 46 | notice actually present: 30
predFiresActualNone: 16 (sessions where the resident CORE prompt is absent ⇒ plugin not loaded,
                        plus the depth=1 subagent sessions excluded by D2)
predSilentActualSome: 0   <-- no turn ever got a reminder when a wiki tool preceded the web
   (scratch/nudge-audit/predicate.cjs)
```

Root-agent confusion table:

```
silent (wiki tool seen before the first web step): 24 turns
   of those, no wiki write after the web access : 14 turns / 125 web calls
   of those, wrote anyway                      : 10 turns
predicate-live (no wiki tool before the web):     44 turns
   no wiki write: 32 | wrote: 12
notice present: 30 turns -> wrote 11 (37%) | didn't 19
silent turns               -> wrote 10 of 24 (42%)
```

Read it as: **the reminder buys no measurable lift, and the turns that most needed it (heavy web
use, no capture) are exactly the ones it never sees.** The comparison is biased (silent turns are
by construction the wiki-aware ones), but it strips the mechanism of any demonstrated effect.

The canonical failures, in the user's own shape (wiki-first, then a long research burst, no write):

* `--D-WORKSPACE-test_space--\session-e34a07d8…` **turn 1**: `wiki_search, wiki_search` in step 1,
  then **26** `web_search`/`web_fetch` across steps 2–8, `writesAfterWeb = 0`, **no reminder**.
* `--D-WORKSPACE-test_space--\session-a5e44369…` **turn 1**: 2×`wiki_search` in step 1, then
  **14** web calls, `writesAfterWeb = 0`, **no reminder**. (Turn 2, web-first, *did* get one;
  quoted verbatim from the transcript: `[dsh-llm-wiki] This turn made 2 web call(s) and never
  touched the wiki (the wiki has 20 page(s) on record).` — and it wrote nothing.)
* `--E-ComfyUI--\session-53781329…` **turn 4** (the user's own ComfyUI workspace):
  `wiki_search > pwsh > web_search > … > web_fetch > …`, `writesAfterWeb = 0`, **no reminder**.
* Also silent with zero capture: `7ad19099…` t1 (12 web calls), `f5418ea8…` t7 (10),
  `XXMI…` t1 (22), `357d78fe…` t1 (6), `6cc91e70…` t1 (7), `dc6cb845…` t1 (7),
  `6cc91e70…` t18 (4), `016562ba…` t2 (6), `64b870d0…` t3 (3), `fa2a84b0…` t1 (5).

Correction to the shared brief's table (its `wiki_search`/`web calls`/`wiki_mutate` columns count
*string occurrences*, not calls — verified against `tool/call` records):

| session | brief said | actual tool calls |
|---|---|---|
| `E-ComfyUI\…152e6ca0…` | 26 wiki / 21 web / 40 mutate | `read_image ×3, wiki_search ×1, web_search ×1, wiki_source_save ×1, wiki_mutate ×1` — and **it captured** |
| `E-ComfyUI\…45172f3d…` | 18 / 8 / 8 | 19 calls total, `wiki_search ×1`, **0 web**, 0 writes |
| `E-ComfyUI\…e16b2933…` | 18 / 18 / 24 | 70 calls, **0 wiki tools, 0 web tools** |
| `E-ComfyUI\…53781329…` | — | 14 turns, `wiki_search ×2, web_search ×1, web_fetch ×1`, 0 writes; the single web turn is the D1 case above |

So the ComfyUI sessions are *not* evidence of a silenced hook: almost no web research happened
there. The D1 failure is nonetheless real and reproduced dozens of times elsewhere on this box;
the ComfyUI turns that did go to the web (152e6ca0 t1, 53781329 t4) split one capture / one
silence — exactly the coin-flip the predicate predicts.

---

## 4. Attention / behavioural judgment on `renderNudge`

The exact text (530 chars, 6 lines, measured):

```
[dsh-llm-wiki] This turn made 1 web call(s) and never touched the wiki (the wiki has 12 page(s) on record).
Before composing your answer, run wiki_search on what you just learned.
Do not redo work you already finished.
If any of it is durable — a mechanism, a product fact, a decision you will reuse — write it once, before you answer:
wiki_source_save for the link, then wiki_mutate for the page; the write gate holds it for the user.
If nothing here is worth keeping, skip it silently and answer the user — and answer them last.
```

As an instruction to a model mid-task it is weak for structural reasons, not stylistic ones:

1. **It asks for a search the model either just ran or is about to need.** The only turns it can
   reach are ones where no wiki tool ran — so "run wiki_search on what you just learned" is a
   *first* search, and it is asked for at the moment the model has already decided the wiki has
   nothing (or, under D1, has literally just been told coverage = none by the router).
2. **It has no referent.** "what you just learned" is unresolvable: no query, no URL, no title,
   no page id, no suggested page id. The model must re-derive the capture from its own context
   while the user's actual request is still unfinished.
3. **It front-loads mechanics, then authorises inaction.** Three lines of staging/`wiki_review`
   bookkeeping ("the write gate holds it for the user") tell the model the write will not be
   visible — and the final sentence hands it a pre-approved way out ("skip it silently"). 19 of
   30 reminded turns took it.
4. **It competes for the last word.** It is a synthetic `user` turn appended after the real user's
   ask, and it ends by instructing message ordering ("answer them last"), which is exactly the
   class of instruction a model under load drops first.
5. **Its timing is wrong twice.** Delivered at the first post-web pre-step (mid-burst: 13 of 30
   reminders had 36 more web calls after them) yet it talks about the finished-work moment
   ("before composing your answer").
6. **Token cost is not near-zero where it matters.** 530 chars ≈ 130–150 tokens, and — unlike a
   tool result — it is a *message in history*: it is re-sent in every subsequent request of that
   session, not just once.

`scratch/reports/case-forensics.md` appeared while this report was being written; the cross-check
is §4b.

---

## 4b. Cross-check against `case-forensics.md` (independent investigator, same box)

That report decoded the same corpus with a different counting rule (`tool/call ∪ assistant
tool-call`, deduped by `callId`) and adds three findings this audit did not have. It **agrees with
the mechanism** and **agrees on every quantity we can compare**:

| quantity | case-forensics | this audit |
|---|---|---|
| reminders actually delivered | 30 in 22 sessions | 30 (`predicate.cjs`, `source.kind` rule) |
| reminded turns that then wrote | 11 / 30 | 11 / 30 |
| capture rate, reminded vs not | 48.3 % (14/29) vs 51.7 % (15/29) — noise, slightly negative | 37 % vs 42 % (root agents, writes after the first web call) — same direction |
| turns where a wiki tool preceded the web | 23 (14 wrote, 9 did not) | 23, all silent (denominator: it counts wiki-active sessions only) |
| `session-45172f3d…` calls | 19 total, **web 0** | 19 total, **web 0** |
| web tool health | `web_search`/`web_fetch` work; 4 failures are domain-level network errors, 3 succeed after a URL change | same; no `concludesTurn` |

What it adds that changes the causal story:

1. **A standing user prohibition outranked us.** `D:\WORKSPACE\test_space\.agent\MEMORY.md:30` says
   *"不要主动写 dsh-wiki，被否过的内容别重提"*. Turn 1 of the flagship session ends with the
   model's own reasoning: *"Wiki: should I persist knowledge? Project memory rule: '不要主动写
   dsh-wiki'. So no wiki write."* → **D12**.
2. **The reminder was delivered, read, and reinterpreted.** Turn 2 reasoning: *"The reminder says
   to run wiki_search on what I learned. … Per project memory … So I should not write wiki. But
   the reminder asks to search first. A quick wiki_search is cheap and complies. Then answer."* —
   the "run wiki_search" sentence **is itself an escape hatch**: it lets the model discharge the
   reminder by re-searching. Direct behavioural evidence for §4 item 1 and a hard constraint on
   the rewrite: the message must not name a search.
3. **Staging is a dead end, measured.** The one successful capture is `pg-08c3fa89` +
   `src-d27dbe5c` in `C:\Users\pc\.dsh\wiki\staging\`, and grepping the live wiki for
   `调月|莉音|rio` returns nothing. The model skipped `wiki_review` on purpose, to avoid popping an
   approval dialog mid-task (*"leaving them staged is fine"*) → **D10** promoted from
   "interaction" to a primary cause.
4. **The router's own verdict became an abandonment reason.** The model read
   `coverage: low / use_wiki: false` as "don't bother searching the wiki for this subject again"
   (later turns skip `wiki_search`), which flips D1's predicate back *on* for accidental reasons.
   The two mechanisms fight each other and nothing decides the outcome on purpose.

Neither report proves that the reminder is useless *to the human* (it is visible in the UI), nor
that removing the suppression would by itself cause a write — causes 2 and 3 would still have
vetoed the flagship turn.

---

## 5. Requirements for the replacement mechanism

Requirements only — no implementation. Each row names the host seam it needs and whether that
seam exists on 0.2.1-rc.2 (all verified in §2).

**R1 — Trigger on capture *debt*, never on tool usage.** Debt exists iff, in this turn, (a) a
`wiki_search` returned `coverage: none | low` (or `need_web: true`), and (b) web material was
actually read, and (c) no `wiki_source_save` / `wiki_mutate` has succeeded since (b). A wiki
*read* must never clear debt; only a wiki *write* may. Seam: `tools/result` with `result.value`
and `exec.arguments` — **exists** (`src/tools/wiki-tools.ts:329-394` emits exactly these fields).

**R2 — Carry the specifics.** The message must contain the concrete material: the `web_search`
`queries`, the `web_fetch` `url`s, and the `sources[].url/title` the model just received; and it
must name the wiki target (a suggested page id derived from the title, or the query it fills).
Seam: same as R1 (`exec.arguments` + `result.value`) — **exists**.

**R3 — One-call capture.** The reminder must point at a *single* call that performs the whole
capture (source card + page + link) with no second round-trip and no bookkeeping narration; the
credible form is a new tool registered by this plugin (`tools.register`, with
`ToolRegistrationOptions.when` so it is only visible in debt turns). Seam: `tools.register` /
`ToolRegistrationOptions.when` / `ToolDefinition` — **exists**; the tool itself is ours to add.

**R4 — Best placement the host allows, stated honestly.** The only non-turn-extending seam is
`agent/pre-step` (`enter.messages`) and it fires *per step*, after each batch: the mechanism must
therefore (a) post at the *last* pre-step before the model can answer — i.e. re-evaluate every
step and stay quiet while the turn is still fetching — and (b) accept that a reminder already in
history cannot be retracted. `agent/turn-stopping` + `agent.steer()` is the alternative and it
*extends the turn* (rejected by WIKI-NUDGE-1) — it may only be used if the product decides a
forced capture step is worth the extra step. A third, non-extending option is tool-side:
`wiki_search`'s own result can carry an `additionalContexts`/`next_step` line that pre-commits the
capture ("you are going to the web for X; when you have Y, call `wiki_capture` once"), since
`ToolExecutionSuccess.additionalContexts` and `deferContext` — **exist**, but only from inside a
tool.

**R5 — Survive subagents.** The agent that read the web is the agent that must capture; do not
exclude it. Either nudge each child on its own `agent/pre-step` (children do have turns and do
see globally registered wiki tools) or let the child report unfulfilled debt upward at its
`subagent/end` and nudge the parent on the first pre-step after that. Seams: `agent/pre-step`
(per-agent dispatch — **exists**), `subagent/start` (`info.id` + `ctx.agents.get` — **exists**),
`subagent/end` — **exists**. Dedupe per session tree so the user's agent is told once.

**R6 — Idempotent per turn, and silent by default.** At most one live reminder per (agent, turn);
if debt is discharged mid-turn, stop. When there is no debt the cost must be a couple of emitted
events, not tokens: no message, no prompt section change, no `systemPrompt.context` churn (the
existing `sizePhrase` latches show the house style for this).

**R7 — Robust observation.** "Web access" must not be a two-name whitelist: classify each
`tools/result` by the tool's own definition — `ctx.tools.get(exec.name, exec.agent)` →
`presentResult?.(exec.arguments, result)?.card === 'web'` (the `WebResultView` contract), with a
`/^web_/` fallback — and include MCP/browser tools (`mcp__chrome__*` are in live use here).
Seam: `tools.get(name, scope, toolSet)` — **exists**.

**R8 — Respect turn-concluding tools.** Read `result.concludesTurn`; when a web call ended the
turn there is no next step, so the debt must be carried to the next turn's first pre-step
(the `turn` bump already re-arms the counters) and the message must say so ("in the previous turn
you read … and wrote nothing"). Seam: `result.concludesTurn` — **exists**.

**R9 — Fail loud.** Every path that decides "stay quiet" (unresolvable agent, unusable `turn`,
missing service, thrown listener) must log once per session at `info`/`warn` and, ideally, be
visible in a tool result or a debug field. Today a totally broken hook and a clean turn are
indistinguishable (D9, D7).

**R10 — Close the loop with the write gate.** If `approval: staging` is on, the reminder must not
pretend the capture is done (and must not dwell on it either): the honest single-call affordance
is "stage it", and the product should make staged pages **visible to `wiki_search` as
'proposed'** or prompt the user to review — otherwise the enforcement's payoff is deferred to a
human who is never asked at the right moment (D10; 2 items sit in `staging/` right now, the only
capture of 2026-11-21 among them).

**R11 — Capture debt is not web debt.** (D11) The debt model must admit material obtained *without*
the web — `read` of a repo file, a skill's own reference text, the model's own domain knowledge —
otherwise the mechanism is structurally blind to the workflow the user actually runs (a picture
prompt answered from local knowledge). At minimum the affordance must make clear that a page may
carry **no** `sources:` card (`wiki_mutate` already accepts that; nothing says so), since the
model's own refusal in `45172f3d` was *"only my own knowledge isn't a source. Skip."*

**R12 — Stand down for a standing prohibition.** (D12) If the user has recorded "do not write to
the wiki" (project memory, `AGENTS.md`, a session instruction), the mechanism must detect it —
these arrive as `agent/instructions` / skill-invocation context in the very messages `agent/pre-step`
already receives — and stop nudging in that workspace, once, with a single log line (R9). Enforcing
against the user produces the worst outcome measured here: an agent that appears to disobey either
the user or the plugin, and a reminder that gets discharged by "a quick wiki_search is cheap and
complies". Product alternative: make the per-workspace opt-in an explicit config
(`approval: auto` after a one-time consent) instead of fighting a user rule with prose.

**R13 — The message must name no search.** Direct evidence (§4b item 2): a reminder whose first
actionable sentence is "run wiki_search on what you just learned" gets discharged by exactly that
search, with the write skipped. The replacement's actionable sentence must be about the *write*
(call X with these fields), and re-searching must not count as compliance.

**Delete-on-sight list** for the replacement: `watch.wiki` (D1), the subagent exclusion (D2), the
one-shot count-only predicate (D3/D6), the hardcoded `WEB_TOOL_NAMES` (D5), the `-1` sentinel
collision (D7), the web-only trigger (D11), and any reminder text that names a search instead of
the material (D4/R13).
