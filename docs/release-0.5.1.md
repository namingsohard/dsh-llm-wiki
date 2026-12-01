# 0.5.1 — surviving a harness upgrade

0.5.0 was correct on the host it was composed against (0.2.1-rc.2 … 0.2.2-rc.5) and
broke on the first host that moved the seam. This release is the repair, plus the
one behaviour 0.5.0 got wrong for reasons that had nothing to do with the upgrade.

Nothing here is a feature. Both fixes are about a plugin that had quietly become
unable to do the job the user installed it for.

## 1. The pane: `读取 wiki 失败：http/400`

### What was reported

After reinstalling DeepSeek Harness, the right-hand Wiki tab rendered, then refused
every read with `读取 wiki 失败：http/400`. The tools were unaffected — `wiki_search`,
`wiki_capture`, `wiki_review` all worked in the same session. Only the browser pane
was dead.

### What the code said

The plugin's three browser routes (`/wiki/tree`, `/wiki/page`, `/wiki/staged`) are
plain `webServer` routes, and 0.5.0 proved trust the way the host had taught it to:

```ts
// src/browser/wiki-http.ts, 0.5.0
const rejection = connection.requestRejection(req);
```

An unauthenticated `node` probe of the same URL still answered `401 unauthorized`,
which ruled out the plugin's own 400s (those carry a JSON body and surface as
`wiki-http/invalid-request`). A bare, body-less `400` had to come from a layer below
the handlers — and it did.

### What actually happened

The reinstall also upgraded the harness, from `0.2.2-rc.5` to **`0.2.3-alpha.2`**
(`cordis_inspect` → Runtime `getVersion`). In that release:

- `@deepseek-ai/dsh-client-connection` no longer has `requestRejection` at all.
  Admission is `connection.admit(request): PeerAdmission` (`src/rpc.ts:121`,
  `PeerAdmission = { peer } | { rejection: 401 | 403 | 503 }`).
- `@deepseek-ai/dsh-host-webserver` `lib/index.js:501-509` authenticates *before*
  calling a route: it applies `responder.auth` to the request and passes the
  admitted Peer to the handler — `handler(req, res, admission.peer)`.
- And the failure mode: `lib/index.js:519-526` catches anything the handler throws
  and answers

  ```js
  res.writeHead(400);
  res.end();
  ```

  — a bare 400 with no body, which is exactly what the client turns into
  `http/400` (`client/wiki-client.js`, `fetchJson`).

So `connection.requestRejection` was `undefined`, `guard()` threw a `TypeError`
before the handler's own `.catch` could see it, and the host answered 400. Every
route, every load. The plugin was running inside a host that had already decided
the request was trustworthy.

The vulnerability is structural and the project had documented it: `engines.dsh` is
a lower bound with no upper bound, so a new host always loads, and
`src/host-compat.ts` only logs a breadcrumb. That breadcrumb worked — it named
`0.2.3-alpha.2` as a release nobody vouched for — but nothing acted on it.

### The fix

Admission is now proven by whichever seam the host actually offers, in this order:

1. **An admitted peer** — 0.2.3 passes one to every route handler. That *is* the
   proof, so the request-time fence is not consulted at all.
2. **The request-time fence** — `requestRejection`, for 0.2.1/0.2.2 hosts, called
   through `?.` and inside `try`.
3. **Neither** — `503`, written by the plugin.

The invariant behind all three: **a route handler never throws.** Whatever goes
wrong, the response is a status this module sets, because the alternative is
indistinguishable from a client error. A fence that throws logs and answers 503
instead of the host's 400.

`scripts/compat/seams.mjs` now carries both shapes — the ≤0.2.2 fence and the
0.2.3+ admitted-peer parameter — so the next host that touches either one shows up
as a diff rather than as a mystery 400.

## 2. Staging that could never be promoted

### What was reported

Under full-access permission, the approval request never appeared, and the
proposals in `wiki/staging/` never became live pages.

### What was happening

A session that disables approval prompts answers every approval request
automatically — the same sentence this agent runtime prints: *"approval prompts are
disabled in this session: actions that require approval are rejected
automatically"*. `approval.request()` therefore returns `rejected` for a prompt no
human ever saw.

0.5.0 read `rejected` as a verdict on the content and deleted the proposals:

```ts
if (outcome === 'rejected' || outcome === 'cancelled') { await staging.drop(ids); }
```

Which means a full-access session could destroy staged knowledge just by asking to
promote it. Not a dead end — a data-loss bug that happened to look like a dead end.

### The fix

- **An unanswered review keeps the queue.** `rejected` and `cancelled` now leave the
  proposals where they are and say so, including how to act on them: `discard` for a
  real refusal, `approval: "off"` when the session auto-rejects.
- **`wiki.approval: "off"` promotes without asking.** With the gate off nothing is
  held back, so applying the leftovers is bookkeeping, not a decision. This is the
  supported way out for a user who runs full-access all the time: flip the gate off,
  call `wiki_review`, and the staged pages land.

Deleting knowledge is the one irreversible thing this plugin can do; a queue entry
the user can still drop on purpose costs one line of attention. The asymmetry
decides the default.

## How it was verified

- `vitest run`: **310 tests**, 16 files. New: the admitted-peer path serves with no
  fence present, the no-peer/no-fence path answers 503, a throwing fence answers 503,
  an unanswered review keeps its queue (targeted and whole-queue), and an
  `approval: "off"` wiki promotes a leftover queue without touching the seam.
- `node scripts/smoke.mjs` — the built artifact, including the new
  "unanswered review keeps the queue, explicit discard removes it" step.
- `scripts/verify/*.mjs`: 230 assertions across the six adversarial suites, unchanged.
- `scripts/replay.mjs` over the local session corpus: 156 sessions / 553 turns, 4
  silent debt turns (all latchable), no rule regression.
- `tsc -p tsconfig.json --noEmit` and the build: clean; resident prompt still 1367 B.

## What this release does not fix

The root cause of issue 1 is a plugin reading a host seam that host releases are free
to move. 0.5.1 tolerates both known shapes and fails closed on a third; it cannot know
about a fourth. If the pane ever answers `503` or a body-less status again, the first
thing to run is `pnpm compat <version>` — the second is to check whether the host
still hands route handlers a peer.
