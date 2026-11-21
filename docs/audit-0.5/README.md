# 0.5.0 adversarial verification

What an independent verifier found when it attacked the capture-loop release as a
product rather than as a set of unit tests, and what was done about each finding.
The suites themselves live in `scripts/verify/` (they are version-controlled, not
scratch: they caught two defects the vitest suite could not see).

| file | what it is |
| --- | --- |
| `REPORT.md` | round one — the full findings ledger (two P1s, five P2s, plus what was checked and came back clean) |
| `ROUND2.md` | rounds two and three — deltas only: what closed, and the two things that had to be reopened |

The suites, ~230 assertions in total, all run against the built `lib/` with plain
`node`:

| suite | subject |
| --- | --- |
| `e2e.mjs` | a real temporary wiki root through the real store, mutator, staging queue and journal: capture → stage → promote → `coverage: high` |
| `edges.mjs` | hostile input: 12 KB CJK subjects, 180 KB gists, concurrent captures on one page, garbage YAML in `journal/` and `staging/`, the whole policy matrix |
| `hooks.mjs` | the seams as the harness actually invokes them: real `tools/post-execute` waterfall, real `agent/pre-step`, `additionalContexts`, `enter.messages`, downstream decisions never mutated in place, hosts missing a seam |
| `resource.mjs` | budgets and cleanliness: notice sizes, HTML inertness, CJK-safe clipping, prune-on-activation, flat miss payload |
| `regression.mjs` | everything 0.4 did that must keep working — the graph, lint, retrieval, the review loop |
| `delta.mjs` | one assertion per claim in the round-two fix list, so a future regression in exactly those spots fails loudly |

Run one directly:

```bash
node scripts/verify/hooks.mjs
```

Two findings are worth remembering as rules rather than as fixed bugs:

1. **A reminder must describe the gate the wiki really has.** The wording lived in
   the tracker, which was handed a normalized switch set that had already dropped
   `approval` and `capturePolicy` — so the function was right and the product
   always said "it stages for approval". A test that calls the renderer directly
   proves the renderer, not the plugin; the assertion had to move to the entry
   point.
2. **A zero-arity `vi.fn` cannot be indexed.** `mock.calls[0][0]` does not
   typecheck, and vitest does not care because esbuild strips types — so
   `pnpm typecheck` (which is half of `prepack`) is the gate that sees it.
