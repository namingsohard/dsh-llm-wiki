# 0.6.0 — the queue gets an answerer

0.5.1 fixed the two ways the wiki had quietly stopped working (the pane's `http/400`
and a review that deleted knowledge nobody had refused). It left one thing broken on
purpose, because the fix was a feature: **with approval prompts disabled, the write
gate had no reachable answerer at all.**

This release puts the answer where the person already is — in the sidebar pane.

## 1. The dead end

### What was reported

> 可以在侧边栏上，对 staging 条目添加手动入库的功能吗？比如我批量选中一些 staging，
> 然后选择入 wiki 库，然后就能走正常流程，比如建边入图之类的？

Nine proposals sat in `~/.dsh/wiki/staging/`. The session ran with
`danger-full-access`, so `dsh-user-approval` rejects every approval request
automatically. `wiki_review action:"promote"` therefore received `rejected` every
time — indistinguishable, from the plugin's side, from a person clicking "no".

0.5.0 deleted the queue on that signal. 0.5.1 (correctly) stopped deleting it. So
after 0.5.1 the proposals were safe and *permanently unpromotable*: the only
reachable answer to the gate was `approval: "off"`, which promotes everything,
including proposals nobody has read.

### Why the seam could not be repaired from the agent side

The `approval` seam is not a policy the plugin can reinterpret. It exists so that a
**model** cannot write durable knowledge without a human in the loop; a session whose
mount has no approval surface is exactly the case it must fail closed in. Loosening
it — "if the prompt auto-rejects, treat it as consent" — would delete the guarantee
for every session, including the ones where a person really did mean "no".

The gate needed a different answerer, not a weaker question.

## 2. The answer: the pane decides

Someone is looking at the pending queue — that is what the sidebar's 待审写入 list
is. An authenticated click there **is** the human in the loop, so the route runs the
promotion and asks nobody.

The important half is what it runs. Promotion was lifted out of `wiki_review` into
two functions inside `registerWikiTools` (`applyProposals`, `settleReview`) and
exposed as `WikiToolsHandle.review(ids, action)`:

```ts
// src/tools/wiki-tools.ts — one promotion path, two callers
async function applyProposals(selected: StagedEntry[]) { /* source cards first, then mutations */ }
```

- `wiki_review` calls it after its approval step.
- `POST /wiki/review` calls it instead of an approval step.

Consequences fall out of that: sources are written before the pages that cite them,
mutations go through the same `Mutator` (graph edges, backlinks, journal lines,
lint hooks), the queue entry is dropped only after its proposal settled, and the
resident prompt counters are refreshed. A click in the pane produces byte-for-byte
what an approved `wiki_review` produces — including 建边入图, which is what the
request was actually about.

`review(ids, undefined)` means "everything pending", so a stale id in the client
never fails a whole batch: unknown ids are reported back in `unknown_ids` and the
rest go through.

## 3. The route contract

| | |
|---|---|
| Method | `POST` only (`405` + `allow: POST` otherwise) |
| Content type | must be `application/json` (`415` otherwise) |
| Body | `{ "action": "promote" \| "discard", "ids"?: string[] }`, ≤ 32 KiB (`413`) |
| Ids | ≤ 200, each matching the page-slug grammar (`400` otherwise) |
| Response | `{ ok, action, applied, rejected, discarded, unknown_ids, pending_total, results[] }` |
| No tools composed | `501 wiki-http/not-writable` — never a pretend success |

The content-type requirement is the whole cross-origin defence: a cross-origin HTML
form can POST a body but cannot set that header, and a cross-origin scripted POST
would need a CORS preflight this host never grants. Authentication is the host's own
(`WebRoute.auth`, or the 0.5.1 peer-first guard on older hosts), and ids are
re-validated against the slug grammar before anything touches the filesystem, so no
request path can escape the wiki root.

`discard` is the same route with `action: "discard"`; the pane arms it on the first
click and runs it on the second, because it is the one action with no undo.

## 4. The pane

- A checkbox per proposal, a select-all, and a count-honest pair of buttons
  (**入库 N 条** / **丢弃 N 条**), disabled while a batch is in flight.
- The receipt outlives the section: if the batch took the last proposal, the result
  line still renders below the (now gone) list — "入库 2 条 · 1 条被拒 · 待审剩 0 条",
  with each refusal's reason, capped at five lines.
- Success refetches `/wiki/tree`, so the pages just written, their edges and the
  shrunken queue appear in the same pane and the same graph summary.
- The hint line says what the button means: 点「入库」就是审批 —— it is the same path
  `wiki_review` takes.

Both dictionaries (`zh`/`en`) carry the whole set; the bundle is rebuilt to
`lib/client.js` (54890 chars).

## 5. Evidence

| Gate | Result |
|---|---|
| `tsc -p tsconfig.json --noEmit` / `tsconfig.build.json` | 0 errors |
| `vitest run` | **322 tests / 17 files** (was 310) |
| `scripts/smoke.mjs` | OK on the built artifact |
| `scripts/verify/*.mjs` (6 suites) | 230 assertions, 0 failures |
| `scripts/replay.mjs` | 156 sessions / 553 turns, 4 silent debt turns, no regression |
| resident prompt | 1367 B (< 1400 cap) |

New cases:

- `test/tools.test.ts` — "pane review path" (3): a selection promotes a page; a
  second batch links to it and the edge is asserted on disk; discard writes nothing
  and reports unknown ids; naming no ids applies everything pending.
- `test/wiki-http.test.ts` — "POST /wiki/review" (6): forwarding and the outcome
  shape, absent-ids and discard, `405`/`415`, the four malformed bodies, `413`,
  `501`.
- `test/client-review.test.ts` — "wiki browser review request" (3): the POST carries
  `content-type: application/json` and the picked ids, then refetches `/wiki/tree`;
  absent ids stay absent; a server error code reaches the pane as `reviewFailed`
  and does **not** refresh as if it had worked.

The client suite slices the fetch/face section out of the client bundle, the same
way the Markdown-renderer suite does — the bundle exports only `apply`/`inject`.

## 6. What a user has to do

Restart DeepSeek Harness (the host loads plugins at boot). Open the right-sidebar
Wiki tab, tick proposals in 待审写入, press 入库. `wiki.approval` does not need to
change; `engines.dsh` is unchanged.

The 0.5.1 escape hatch (`approval: "off"`, promote everything) still works, but it
is now the blunt instrument it always was: it approves what nobody has read.
