# Changelog

All notable user-visible changes to `dsh-llm-wiki`. The format is a short
summary per release: what changed, and what a user has to do about it. Design
notes and evidence live in `docs/` (see `docs/release-0.6.0.md` for the latest
release). Releases before 0.5.0 were not recorded in this file.

## 0.6.1

The release that gives the plugin an update channel. 0.6.0 fixed what the wiki
*writes*; this one fixes how the wiki itself gets *delivered*. DSH's in-place
「更新」 exists for three shapes of installation — a bundle the official catalog
ships, an npm registry dependency under the package's own name, and a Git
dependency pinned to one full commit. This plugin was none of them: installed from
a branch spec, it could only be replaced by hand.

### Added

- **A plugin market index in the repository** ([`market/index.json`](market/index.json)).
  Format 1, Git sourced: every version names the commit that provides it, which is
  the shape the manager offers an update for. The chart starts at 0.4.0, the first
  release declaring `engines.dsh` — a version without that range would claim to run
  on every DSH release and leave the market's compatibility check nothing to check.
  Once the market is enabled and the index address is added, each release appears as
  「更新」 and replaces the installed copy in place through the manager's own
  remove–install–restore path.
- **`scripts/market-index.mjs`** generates the index from git history (`--check`
  reports drift), and **[`test/market-index.test.ts`](test/market-index.test.ts)**
  holds it to format 1 *and* to the obligations the Host's validator explicitly
  cannot check: the commit exists in this repository, and its manifest declares the
  listed version and range.
- **Docs.** [`docs/market-index.md`](docs/market-index.md) explains which install
  shapes get the button and why a branch spec never does; both READMEs gained an
  “Updates” section with the three setup steps.

### Notes

- Updating in place needs the installation to be a *pinned commit*, not a branch.
  The README's `github:namingsohard/dsh-llm-wiki` install resolves HEAD again and
  carries no commit, so `pinnedGitOrigin()` finds nothing to update from. The
  migration is one step — uninstall and install from the market, or
  `dsh plugin --profile desktop add 'git+https://github.com/namingsohard/dsh-llm-wiki.git#<commit>'`
  — and no wiki data moves.
- No runtime change: `lib/` is identical to 0.6.0. `package.json` gained
  `repository`, `homepage` and `author`, and the version moved so the index has a
  release commit to chart.

## 0.6.0

The release that unblocks a queue nobody could answer: with approval prompts
disabled (a full-access session auto-rejects them) the write gate had no reachable
answerer at all, so 0.5.1 could only *keep* the proposals. Now the person looking
at the pane can answer it.

### Added

- **Promote staged proposals from the sidebar.** The right-sidebar Wiki pane's
  待审写入 list now has a checkbox per proposal, a select-all, **入库 N 条**
  ("promote") and **丢弃 N 条** ("discard", which arms on the first click because
  it has no undo). Promotion is not a shortcut: the pane calls the same code
  `wiki_review` runs after its approval step, so pages, graph edges, backlinks,
  journal lines and source cards come out identical — the click is the approval,
  and the agent-side gate keeps existing so a *model* still cannot write
  unnoticed. The new `POST /wiki/review` route answers with the per-proposal
  result (and what is left in the queue), and the pane refetches the tree, so the
  freshly written pages and edges appear in the same list and graph.
- The discarded alternative — flipping `wiki.approval` to `"off"` (0.5.1) — still
  works, but it promotes *everything*, including proposals nobody has read yet.

### Notes

- The write route is POST-only, requires `content-type: application/json` (a
  cross-origin form cannot set it; a cross-origin scripted POST would need a
  preflight this host never grants), caps the body at 32 KiB and the selection at
  200 ids, and validates every id against the page-slug grammar before anything
  touches the filesystem.
- A host that composes no tools still registers the route and answers `501`; it
  never pretends to have written anything.
- No config change is needed to upgrade; `engines.dsh` is unchanged.

## 0.5.1

The release that survives a harness upgrade: 0.5.0 was correct on the host it was
composed against (0.2.1–0.2.2) and broke on the first host that moved the seam.

### Fixed

- **The right-sidebar pane answers again on DSH 0.2.3+.** The three browser
  routes proved trust by calling `connection.requestRejection`, which 0.2.3
  removed — admission moved into the web surface (`WebRoute.auth`) and the
  admitted Peer is now handed to every route handler. The call threw, and
  `dsh-host-webserver` answers a route handler that throws with a bare `400` and
  no body, which the pane can only render as `读取 wiki 失败：http/400`. The guard
  now proves admission by whichever the host offers — an admitted peer first, the
  request-time fence for ≤0.2.2 — and every other path (no peer, no fence, a
  fence that throws) ends in a `503` this plugin writes itself instead of an
  exception. One rule: a route handler never throws.
- **An unanswered review no longer deletes staged knowledge.** `wiki_review`
  `promote` now keeps the proposals when the approval comes back `rejected` or
  `cancelled`; only `action: "discard"` removes them. A session that disables
  approval prompts (full access) rejects every approval request automatically, so
  `rejected` can mean "nobody was ever asked" — and 0.5.0 dropped the queue on
  that signal, permanently.

### Added

- **`wiki.approval: "off"` promotes the queue without asking.** With the gate off
  nothing is held back any more, so applying the leftover proposals is
  bookkeeping rather than a decision. This is the way out of a session that
  auto-rejects approvals: set the gate off, call `wiki_review`, and the staged
  pages land.

### Notes

- No config change is needed to upgrade; `engines.dsh` is unchanged.

## 0.5.0

The release that closes "search found nothing → it went to the web → nothing was
ever written back".

### Added

- **`wiki_capture`** — the one-call way to persist what the agent just learned:
  `subject` + `gist` (+ the `url` it used) files the source card, the page
  (`Summary` / `Details` / `Sources`), the `sources:` edge, tags and the
  admission verdict, and returns a ≤220-byte receipt. Eight tools now.
- **Capture debt** — the plugin tracks "this turn learned something outside the
  wiki, the wiki did not cover it, and nothing was written back" and speaks only
  then. Reads no longer pay the debt; only a write does.
- **Two delivery channels** — a ≤160-character hint rides the very tool result
  that created the debt (via `tools/post-execute`), and a ≤320-character
  reminder is folded into the step where the answer is composed. The turn is
  never extended, and both name `wiki_capture`.
- **`wiki_search` answers `coverage: staged` and `coverage: evidence`** — a
  pending proposal, or a source the acquisition journal recorded and nobody ever
  wrote up, now shows up instead of sending the model to re-crawl. Every result
  carries `pending_total` / `pending_note`.
- **Acquisition journal** — `<wiki>/journal/YYYY-MM-DD.jsonl`: a URL, a title and
  a ≤200-character snippet per material tool call, 90 days retained, pruned at
  activation. A receipt of where material came from, never page text.
- **New config keys** — `nudge` (`debt` | `off`, with `next-step` / `turn-end`
  kept as aliases), `nudgeInline` (true), `nudgeSubagents` (true),
  `refusalLatch` (2), `capturePolicy` (`stage`), `captureAdmission` (`implicit`),
  `searchStaged` (true), `journal` (true), `journalMaxDays` (90),
  `journalSnippetChars` (200), `debug` (false).
- **`scripts/session-read.mjs` and `scripts/replay.mjs`** (`pnpm replay`) — decode
  the harness's multi-frame zstd sessions and replay a whole corpus through the
  debt tracker offline: `--latch`, `--limit`, `--json`, `--assert`, `--verbose`.

### Changed

- **Retrieval** — field weights are now title 4 / tags and aliases 3 / id 2 /
  body 1; the optional frontmatter key `aliases:` is folded into the tags branch,
  so the other script or romanization of a name is an identity term. `high` needs
  two strong identity hits instead of one, and a `none` verdict ships at most 3
  hits instead of 8. On the live wiki `调月梨音` went from `none/0.4` to
  `high/13.8`.
- **Resident prompt** — the `coverage low / none` line now names
  `wiki_capture({subject, gist, url})` instead of the old two-step. Still under
  the 1400-byte cap (1367).
- **Write path** — `wiki_mutate` `update` gained an internal append mode
  (`wiki_capture` appends a bullet to the page body instead of re-sending it).
- **Host compatibility** — `scripts/compat/seams.mjs` also guards the
  `dsh-tool-web` package, and DSH 0.2.2-rc.5 is recorded as a measured host. The
  claim is unchanged: `engines.dsh: ">=0.2.1-rc.2"`, lower bound only.

### Fixed

- The nudge trigger no longer treats any wiki call as a visit, so the turns that
  searched first and researched second — 23 of 23 in the recorded corpus — get
  their reminder.
- The reminder no longer suggests searching again; that sentence was being paid
  off with one extra `wiki_search` and no write.
- A second capture on a subject whose proposal is still pending extends that
  proposal instead of silently overwriting the first gist.
- With `approval: "off"` (no gate at all), `capturePolicy: "stage"` writes live
  rather than parking a proposal nobody can approve.
- **A refused write no longer counts as a capture.** `wiki_capture` under
  `capturePolicy: "off"`, a rejected admission, a denied approval, a
  `wiki_review action: "list"`, or any write that came back an error used to
  clear the debt and end the turn silently. The tracker now reads the receipt:
  nothing landed, nothing is paid, and the hint can fire on the next material
  result.
- **`nudgeSubagents: false` keeps the parent responsible.** A subagent that is
  muted for its own good now hands its debt up to the family root, so delegated
  research reaches the agent the user is talking to instead of disappearing.
- **`wiki_inspect` on a damaged page** returns `{found: false, note}` instead of
  throwing a parse error that carried an absolute host path.
- The full reminder states the landing it can actually promise (`stages for
  approval` / `asks once` / `writes straight to the wiki`) instead of always
  assuming a staging gate.
- The acquisition journal keeps every source of a long research turn; it used to
  stop at 24 per turn and silently drop the rest.

### Migration

- Page format unchanged; only the optional `aliases:` key is new, and pages
  without it behave as before.
- `staging/`, `wiki_review` and every existing config key are unchanged;
  `nudge: "next-step"` still works and resolves to `debt`. Set
  `nudgeInline: false` to keep 0.4's single-channel delivery.
- `wiki_capture` is a new tool: reload the plugin (restart DSH Desktop) after
  upgrading. Nothing was renamed or removed.
