
---

# Round 2 — re-verification after the fix commit

Tree at `debt.ts` 01:30:53 / `wiki-nudge.ts` 01:33:29 / `lib/` 01:33:57 (`lib/capture/debt.js` and
`lib/hooks/wiki-nudge.js` both rewritten, so the artifact I validated in round 1 was stale).
New suite: `node scratch/verify/delta.mjs` — it drives only the changed claims.

## Gates

| gate | round 1 | round 2 |
|---|---|---|
| `vitest run` | 298 passed / 16 files | **306 passed / 16 files** |
| `tsc -p tsconfig.json --noEmit` | exit 0 | **exit 2 — NEW FAILURE** |
| `tsc -p tsconfig.build.json --noEmit` | exit 0 | exit 0 |
| `scripts/smoke.mjs` | OK | OK |
| `scripts/prompt-size.mjs` | 1367 B | 1367 B |
| `scripts/replay.mjs --latch 0` | 504 turns, silent 0 | 505 turns, silent 0 |
| `scripts/compat/check.mjs 0.2.2-rc.5 --no-fetch` | 32/32 seams | 34/34 seams (see P2-6) |

## P1 (NEW) — `pnpm typecheck` is red; `pnpm prepack` cannot publish

```
$ node node_modules/typescript/lib/tsc.js -p tsconfig.json --noEmit
test/nudge.test.ts(464,33): error TS2493: Tuple type '[]' of length '0' has no element at index '0'.

[exit 2]
```

`package.json` `"typecheck": "tsc -p tsconfig.json --noEmit"` and `"prepack": "pnpm build && pnpm
typecheck"` — so the publish gate fails. The cause is the new 40-source test: `vi.fn(async () =>
undefined as void)` has no parameters, so `append.mock.calls` is typed `[[]]` and `call[0]` does not
exist (`test/nudge.test.ts:454-464`). Vitest is green because esbuild strips the types; only the
`tsconfig.json` project (which includes `test/`) sees it. `tsconfig.build.json` excludes `test/`,
which is why "tc=0" looked true.

Minimal repro: the command above. One-line fix: type the mock with a parameter
(`vi.fn(async (_records: unknown[]) => undefined)`) or index `append.mock.calls` through a
cast.

## P2-5 — still broken: the `landing` plumbing never receives the config

The new pieces are all correct in isolation — `CaptureLanding`, `landingPhrase()` (`debt.ts:369-372`),
`renderFullNotice(debt, landing)` (`debt.ts:379`), `landingOf()` (`wiki-nudge.ts:158-161`) — and the
new test `capture-debt.test.ts:187` "names the real landing" passes. But it calls
`renderFullNotice(debt, 'approved')` **directly**, so it never exercises the wiring. The wiring is:

```ts
// src/hooks/wiki-nudge.ts
201: function switchesOf(input: WikiNudgeMode | NudgeSwitches): ResolvedSwitches {
204:   return {
205:     nudge: …, nudgeInline: …, nudgeSubagents: …, refusalLatch: …, debug: …,   // ← no approval, no capturePolicy
210:   };
211: }
...
729:  const nudge = createCaptureNudge({
730:    config: switches,          // ← a ResolvedSwitches; landingOf() can only see 'staged'
```

`ResolvedSwitches` (`wiki-nudge.ts:198`) is by its own type `Required<Pick<NudgeSwitches, 'nudge' |
'nudgeInline' | 'nudgeSubagents' | 'refusalLatch' | 'debug'>>` — `approval` and `capturePolicy` are
excluded, yet `landingOf()` reads exactly those two. So through the real entry point the landing is
always `'staged'`, and `landingOf` is dead code in production.

Evidence, three real activations through `apply(ctx, { wikiRoot, ...config })` and the real
`agent/pre-step` seam (`delta.mjs` §1):

```
  stage  (307 chars): …it stages for approval. Nothing reusable? Ignore this and answer.
  inline (307 chars): …it stages for approval. Nothing reusable? Ignore this and answer.
  off    (307 chars): …it stages for approval. Nothing reusable? Ignore this and answer.
  BUG-CONFIRMED the reminder says "it stages for approval" under capturePolicy "inline"
  BUG-CONFIRMED the reminder says "it stages for approval" when approval is off (the write is live)
  FAIL 1d the three wordings are not all identical
```

The three texts are byte-identical: `307` chars each = the `'staged'` wording. Fix: pass
`landing: landingOf(config)` from `registerNudgeHook` (it has the full `WikiConfig` in hand at
`wiki-nudge.ts:707`) into `createCaptureNudge`, or widen `switchesOf` to carry the two fields. Then
the test should assert through `registerNudgeHook`, not through `renderFullNotice` — otherwise the
same class of defect returns.

## Confirmed fixed (with the evidence that shows it)

**P1-1, refused writes no longer pay** — `delta.mjs` §2, one fresh host per case (the full-reminder
tier is claimed once per turn per agent, so a shared host reports "paid" for every case after the
first — that was a bug in *my* round-1 harness, now fixed, and it is worth knowing since it can hide
a regression in a hurried re-run):

```
  PASS 2a a real staged capture pays the debt
  PASS 2b wiki_review action "list" does NOT pay
  PASS 2d a mutate whose only row was rejected does NOT pay        {"status":"rejected",…}
  PASS 2e a mutate with an applied row pays
  PASS 2f a source save pays
  PASS 2g a write tool that threw does NOT pay                     threw=invalid arguments: "gist" must be a string
```

and in `hooks.mjs` §4 all three round-1 bugs now print `clean` — the refused `capturePolicy:'off'`
receipt leaves the debt intact (full reminder delivered, `2 messages`), the thrown-failure shape and
`wiki_review action:"list"` no longer pay.

**P1-2, the subagent mirror** — `hooks.mjs` 5e/5f/5g and `delta.mjs` §3 with three reading children:

```
  PASS 3a child-1/2/3 stay silent
  PASS 3b no child got an inline hint
  parent full reminder: 1 message(s) — [dsh-llm-wiki] capture debt: "Title https://m.test/ch…" — … 3 external source(s) read, nothing written b…
  PASS 3c the parent gets exactly one reminder for three reading children
  PASS 3d that reminder is the capture debt
  PASS 3e and not a second one on the next step
```

**P2-4, the journal cap** — 24 → 200 is real: `resource.mjs` §6 now reports `records kept=40,
distinct urls=40` (was `kept=24`), and `test/nudge.test.ts:450` asserts it through the hook.

**P2-3, `wiki_inspect` on a corrupt page** — no throw, documented shape, path-free:

```
  inspect: { found: false, note: 'page "broken-yaml" exists but could not be parsed
    (wiki page <path> bad frontmatter line "status active"); wiki_lint lists it under
    parse_failures — fix the file, or recreate the page under a new id' }
  PASS 5a/5b/5c/5d/5e   (no [A-Za-z]:[\\/] and no wiki.root substring; still actionable; ≤200)
  PASS 5f a valid page is still inspectable next to it  (found=true, 11 keys)
```

**P2-6, the seam coverage** — `seams.mjs` is 32 → 34 entries and both new ones are real:
`'events: tools/post-execute declaration'` and `'post-execute: PostToolDecision carries
additionalContexts'`, with the declaration pattern
`/'tools\/post-execute'\(this: Scoped<\w+>, (exec: ToolExecution, result: Readonly<ToolExecutionResult>, next: \(\) => Promise<PostToolDecision>\): Promise<PostToolDecision>;)/`
— the receiver is pinned as `Scoped<\w+>` exactly like the `tools/result` entry, so the
`ToolRuntime`→`ToolsService` move does not produce a false NO MATCH.

**P2-7, accepted on purpose** — 1367/1400 B is asserted and fails loudly; no delta.

## Round-2 verdict

The two P1s are genuinely fixed — I attacked both with the real tools and the real seams and could
not make a refused write pay or make a child's debt vanish. What remains is smaller but embarrassing
in exactly the way this exercise was meant to catch: the one P2 that was "fixed" by adding a new
parameter is fixed in the function and not in the caller, and its new test confirms the function
rather than the product. Plus the publish gate is red from the new test file. **Do not tag until
`tsc -p tsconfig.json --noEmit` exits 0 and the three reminder wordings actually differ at runtime.**

---

# Round 3 — final confirmation (both round-2 findings closed)

Re-ran on the tree after the entry-point fix.

```
$ node node_modules/typescript/lib/tsc.js -p tsconfig.json --noEmit          → [exit 0]
$ node node_modules/typescript/lib/tsc.js -p tsconfig.build.json --noEmit    → [exit 0]

$ node scratch/verify/delta.mjs        §1, through real apply() and the real agent/pre-step seam
  stage  (307 chars): …it stages for approval. Nothing reusable? Ignore this and answer.
  inline (310 chars): …it asks once, then writes. Nothing reusable? Ignore this and answer.
  off    (315 chars): …it writes straight to the wiki. Nothing reusable? Ignore this and answer.
  PASS 1a ×3 (each ≤320)  PASS 1b ×3  PASS 1c  PASS 1d (the three wordings differ)
  clean the reminder says "it stages for approval" under capturePolicy "inline"
  clean the reminder says "it stages for approval" when approval is off (the write is live)
  no test failures  (30 assertions passed, 0 failed, 0 defects confirmed)   [exit 0]

$ node scratch/verify/hooks.mjs        (sharpest net: the whole hook/seam surface, 53 assertions)
  no test failures  (53 assertions passed, 0 failed, 0 defects confirmed)   [exit 0]
```

Landing now varies with the configuration (307 / 310 / 315 chars, three distinct phrases), so
`landingOf` is live on the production path and P2-5 is closed. The typecheck regression is gone from
both projects. Every other suite still passes unchanged: e2e 36, edges 48, hooks 53, resource 24,
regression 39, delta 30, vitest 307 in 16 files, smoke OK, prompt section 1367 B, replay 0 silent
debt turns, compat 34/34 seams (the lead's `--keep` run; the `( … )` capture-group convention is what
`hitsOf()` compares, which is why the receiver move no longer reports DIFFERS).

**No open findings. Ship.**
