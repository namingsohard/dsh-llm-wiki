# DSH-Wiki — Agent Semantic Memory for DeepSeek Harness

[English](README.md) | [简体中文](README.zh-CN.md)

DSH-Wiki gives a [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) agent **long-term semantic memory**: a file-based Markdown wiki where knowledge gained from web searches, document reading, and task work is distilled once and reused across every future session.

```
Search → Understand → Abstract → Store → Reuse → Update
```

The design follows Andrej Karpathy's ["LLM Wiki"](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f) pattern — the LLM maintains a persistent, interlinked Markdown wiki instead of re-deriving knowledge from raw documents at query time — adapted to a harness plugin with a user-approved write gate.

## Highlights

- **Two layers.** A *Source Layer* of provenance cards (title + URL + date, never the page text) and a *Wiki Layer* of distilled concepts and entities under `~/.dsh/wiki/`.
- **Eight tools + a compact prompt section.** `wiki_search`, `wiki_inspect`, `wiki_capture`, `wiki_source_save`, `wiki_mutate`, `wiki_review`, `wiki_lint`, `wiki_guide`.
- **Write gate.** Default `approval: staging`: proposals land in `<wiki>/staging/` with a rendered pitch; `wiki_review` puts them in front of you, and nothing is live until you approve. An unanswered review keeps the proposals — only an explicit discard removes them — and the sidebar pane can answer the gate itself (checkboxes + **Promote N**), for sessions where approval prompts never reach you. Promoting there writes through the same path `wiki_review` uses: pages, graph edges and source cards included.
- **Admission Controller.** Every `create` must score `reusability / stability / novelty / abstraction`; transient facts are refused at proposal time, so the wiki never becomes a log dump. `wiki_capture` derives those scores from the evidence it was handed (`captureAdmission: implicit`) instead of asking the model to grade its own material; the controller still runs on the result.
- **Incremental mutation.** `create / update / merge / link / deprecate` with minimal diffs; merges leave redirect stubs; nothing is deleted.
- **Self-maintaining link graph.** Pages are nodes, frontmatter `links:` are edges — derived, never stored. Every write answers with what it did to the shape of the wiki: dangling edges on the pages it touched, corpus counts (edges / dangling / orphans / isolated), the same lint checks scoped to those pages, and candidate links nominated for them. The plugin nominates; only you write an edge.
- **Knowledge Router.** Deterministic coverage verdicts (`none / low / partial / high`, plus the two annotations `staged` and `evidence`) with per-hit match evidence: reuse the wiki when it is covered, go to the web when it is not — and *approve* or *write up* when the answer is a pending proposal or an acquisition the journal already recorded.
- **Capture debt and a nudge that knows what it wants.** A turn that learned something outside the wiki while the wiki did not cover it, and wrote nothing back, gets one short hint attached to the very tool result that caused it plus one reminder folded into the step where the answer is composed. The turn is never extended, and both name one call: `wiki_capture`. After two ignored reminders the plugin stays quiet for the rest of the session.
- **Acquisition journal.** Every link the agent actually read is recorded as a receipt (URL, title, ≤200-character snippet, 90 days) even when nothing is written up — so the next session knows the subject was researched, and can turn `coverage: evidence` into a page instead of re-crawling.
- **Sidebar browser.** On hosts with a web surface: a "Wiki memory" tab on the right Sidebar (tree, page reader, staged proposals with per-row checkboxes for promote/discard, and each page's link graph).
- **Zero runtime dependencies** beyond the settings schema; retrieval is CJK-aware keyword search, swappable for BM25/embeddings without touching tool contracts.

## Installation

DSH never builds a plugin: it loads the built entry declared in `package.json` (`main: ./lib/index.js`). This repository commits `lib/`, so every path below works without a build step.

**DSH Desktop (GUI):** Settings → Plugins → add `github:namingsohard/dsh-llm-wiki` (append `#<tag>` to pin a release). Offline, `pnpm pack` in a checkout and pick the generated `dsh-llm-wiki-<version>.tgz`. Restart DSH Desktop.

**CLI profiles** (`dsh web`, `headless`, …):

```powershell
dsh plugin --profile web add 'github:namingsohard/dsh-llm-wiki'
dsh --profile web --dump-config | Select-String wiki -Context 1,2
```

Expect a `# == dsh-llm-wiki` layer containing `- id: wiki`. Then restart the app.

**Verify:** start a session and ask *"What does the wiki know about X?"* A working install calls `wiki_search` and reports `coverage: none` on a fresh wiki; the skeleton (`index.md`, `concepts/…`) appears under `~/.dsh/wiki` on first start.

### Updates

DSH offers an in-place 「更新」 for three shapes of installation: a bundle its official catalog ships, an npm registry dependency under the package's own name, and a Git dependency **pinned to one full commit**. This plugin uses the third, without publishing to npm — the repository carries a format-1 plugin market index, [`market/index.json`](market/index.json), whose every version names the commit that provides it.

Set it up once; after that each release is a click:

1. Settings → Plugins: enable the plugin market (`@deepseek-ai/dsh-plugin-market-bundle`; shipped profiles leave it off).
2. Add this address to the market's indexes: `git+https://github.com/namingsohard/dsh-llm-wiki.git?path=market/index.json&ref=main`
3. Pin this installation to a commit: uninstall it in the plugin page and install it from the market (which installs `git+…#<commit>`), or in one step
   `dsh plugin --profile desktop add 'git+https://github.com/namingsohard/dsh-llm-wiki.git#<commit>'`

The market then lists each newer version with 「更新」, which replaces the copy in place through the manager's own remove–install–restore path (a version that fails to load is rolled back). Details and the generator: [`docs/market-index.md`](docs/market-index.md).

## Host compatibility

The claim this plugin makes on a host is one range: **`engines.dsh: ">=0.2.1-rc.2"`**. `dsh-app-boot` is what decides whether a bundle loads at all, and from 0.2.1-rc.1 that field settles it alone — `semver.satisfies(hostVersion, range, { includePrerelease: true })`, prereleases included — while `peerDependencies` now carry the same string for the installer. One miss and the bundle is skipped: `Plugin dsh-llm-wiki@… is incompatible with dsh …: requirements {…}` in the host log, the plugin row disabled, and nothing else to explain why the tools never appeared. Hosts older than the floor (the 0.1.5 → 0.2.1-rc.1 line in the table below) are skipped on purpose; releases up to 0.3.1 enumerated them and still load there.

A floor with no ceiling is a bet: every host that ships from here on loads this plugin on the strength of one comparison. That is exactly the trade being made — a harness release should cost nothing — and four things keep it from being a shrug:

- **The floor is a host this plugin was composed against**, not a guess. The built plugin was composed with the published `0.2.1-rc.1` and `0.2.1-rc.2` packages (every tool it then shipped registered and executed, prompt section and runtime-context snapshot assembled, the nudge folded into the next step), and the 28 host declarations it reads were compared line by line — the table below is the record of that, not the gate.
- **`pnpm compat <version>` is the whole per-release routine.** It fetches the new host's official packages and answers four things: does the claim admit this host; what does **the gate that host itself ships** (sliced verbatim out of its bundle) say when it is run against this manifest, and did that gate's own source move; which files of the packages this plugin reads actually changed, with the release noise (version fields, the embedded commit hash) shown apart; and whether every seam declaration still reads byte-identically to the previous host. Exit 0 means nothing to do; anything else names the finding.
- **The range cannot widen by accident.** `test/compat.test.ts` pins the exact string, asserts it still admits every measured host at or above the floor, asserts it stops below the floor, and asserts that it has *no* upper bound — so adding or removing a ceiling is always a visible edit rather than a surprise. Only bounds on exact versions are allowed: `*`, `>=x` and friends parse as "every host there is" and would load this plugin on a host it cannot work on.
- **An unverified host says so in the log.** With no ceiling a newer harness loads silently, which is the point; `src/host-compat.ts` therefore asks the host which release it is (its `pluginPackages` service, else the manifest of any co-versioned `@deepseek-ai/dsh-*` package — never a copy under this plugin's own root, which is a pinned devDependency) and writes one line when the answer is not the release the floor was measured on, naming the command that would settle it. Every step degrades to silence, and silence means "assume compatible": a breadcrumb is never allowed to hold up activation.

| host line | versions | note |
| --- | --- | --- |
| 0.1.5-rc.1 → 0.1.6-alpha.2 | rc.1, rc.2, rc.3, alpha.1, alpha.2 | session format **v3** |
| 0.1.7-alpha.1 → 0.1.7-rc.2 | alpha.1, alpha.2, rc.1, rc.2 | session format **v4** |
| 0.2.0-rc.1 → 0.2.1-alpha.1 | rc.1, rc.2, alpha.1 | session format **v4**; no seam changes — the gate, the events, and the seats below are byte-identical to 0.1.7-rc.2 |
| 0.2.1-rc.1 → 0.2.1-rc.2 | rc.1, rc.2 | session format **v4**; every seam re-checked on both artifacts (they differ only in version strings), one gate rule added — see below |
| 0.2.1-rc.3 | rc.3 | the first host the range covered on its own: `pnpm compat` reported the gate source byte-identical and 28/28 seams still matching, so nothing was changed — the sidebar-right guide rework moved files this plugin reads nothing of |
| 0.2.2-rc.5 | rc.5 | current desktop host; seams re-checked, `dsh-tool-web` now guarded too (its schema must keep *not* concluding the turn), session format still **v4** |

What 0.1.7 changed for a plugin like this one, and what the code does about it (all still true on 0.2.x):

- **Session format v4** retired the `{ kind: 'plugin', plugin: <name> }` message source: appending one is refused with *"format v4 message requires a producer-owned source kind"*, and the v3→v4 migration rewrites old rows of unknown producers to `plugin:<name>`. The nudge therefore signs its reminder as `plugin:dsh-llm-wiki` — valid on v4, valid on v3 (which only requires a non-empty `kind`), and identical to what its own pre-v4 reminders become after migration.
- **Observation moved off the waterfall.** The turn counters began riding `tools/result` (an emit over the frozen outcome, listener failures contained by the harness) instead of `tools/post-execute`, so a wiki observer could never sit in the path of a tool decision. Folded `agent/pre-step` decisions are spread rather than rebuilt, so decision fields newer than this plugin survive. *0.5 revisited this on purpose*: the capture-debt nudge observes on `tools/post-execute` again, because it is one of only two seams that add context without extending the turn — the hint has to arrive on the very tool result that created the debt. `tools/result` stays wired as a fallback observation channel for hosts that lack the post-execute seam.

What 0.2.1-rc.1 changed, and what this plugin does about it:

- **The gate learned `engines.dsh`.** `evaluatePluginCompatibility` now lets an own `engines.dsh` range decide alone, ignoring `peerDependencies` entirely, and the mismatch diagnostic renamed `peerDependencies` to `requirements`. This plugin takes that route (above), with the string pinned in `test/compat.test.ts` and `pnpm compat` as the way to keep it honest. Note what the range is deliberately *not* written as: `^0.2.1-rc.2` desugars to `>=0.2.1-rc.2 <0.3.0-0`, so a caret would put an upper bound nobody wrote down into the manifest and quietly skip the plugin on `0.3.0` prereleases — and a hand-written `<0.3.0` admits every `0.3.0` prerelease, because `includePrerelease: true` drops the usual prerelease guard. Both traps are invisible in the string, so the spelling is pinned rather than improvised.
- **The runtime re-pointed its own pins**: cordis `~4.0.5` and Schemastery `3.18.5`, both already admitted by `^4.0.2` and `^3.18.4` here, and still one copy each in a profile.

Everything else this plugin touches — `defineTool`, the `user-approval` request shape, `agent/pre-step`, `webServer.register`, `ctx.get('connection', false).requestRejection`, the sidebar-right tab seats, the client manifest — is declared identically across the whole range. On the 0.2.1-rc line that was not just read off the artifacts: the built plugin was composed against the published `0.2.1-rc.1` and `0.2.1-rc.2` packages, where every tool it then shipped registered and executed, the prompt section and the runtime-context snapshot assembled, and the `tools/result` → `agent/pre-step` nudge folded its `plugin:dsh-llm-wiki` reminder. `test/compat.test.ts` fails if the manifest and this contract drift apart. Extending the claim is one edited constant (`HOST_RANGE`, mirrored into `engines.dsh`) after a `pnpm compat <version>` run that says what moved — not a manifest edit per release.

## Configuration

Optional, under the `wiki` key in `~/.dsh/settings.yaml` (defaults shown):

```yaml
wiki:
  wikiRoot: ""                # empty = $DSH_WIKI_ROOT > $DSH_HOME/wiki > ~/.dsh/wiki
  searchLimit: 8              # default wiki_search hits
  includeSourcesInSearch: false
  agingAfterDays: 90          # freshness buckets: fresh → aging → stale
  staleAfterDays: 365
  admissionMinAverage: 1.75   # CREATE gate: mean of the four scores
  admissionMinIndividual: 1   # CREATE gate: per-dimension floor
  maxPageBytes: 65536
  maxInspectBytes: 24576
  lintOrphans: true
  mutationLog: true
  approval: staging           # staging | inline | off
  maxStagedBytes: 65536       # per-proposal cap; oversized bodies are refused
  # capture loop
  nudge: debt                 # debt | off ("next-step" / "turn-end" accepted as aliases)
  nudgeInline: true           # also attach the short hint to the tool result that created the debt
  nudgeSubagents: true        # track debt for subagents too, not only the parent turn
  refusalLatch: 2             # stay quiet for the session after N ignored reminders (0 = never latch)
  capturePolicy: stage        # what wiki_capture does: stage | inline | off
  captureAdmission: implicit  # implicit = derive the four scores from the evidence | scored
  searchStaged: true          # let wiki_search report pending proposals as coverage "staged"
  journal: true               # record every external acquisition in <wiki>/journal/
  journalMaxDays: 90          # days of journal to keep
  journalSnippetChars: 200    # per-record snippet cap
  debug: false                # log every capture-debt decision (fire or suppress, and why)
  # link graph
  linkTargetCheck: warn       # warn | strict | off — a link to a page that does not exist
  linkSuggest: true           # nominate candidate links for a page being written
  linkSuggestLimit: 5         # candidates per touched page
  linkSuggestMinScore: 2      # floor on the wiki_search score scale
  sourceEdges: true           # treat "sources:" as provenance edges of the graph
  wikiLinkEdges: false        # derive edges from [[page-id]] mentions (changes lint output)
  graphExpansion: false       # append one-hop neighbours to wiki_search as `related`
  graphExpansionLimit: 3
```

## How capture works

Writing to the wiki is where agents stop paying attention, so 0.5 makes it one cheap call and makes "not writing" a state the plugin itself notices.

**The one-call path.** `wiki_capture({ subject, gist, url })` is the default way to persist something: the subject becomes the page title and id, the gist becomes `## Summary`, and the URL becomes a deduplicated source card cited in `## Sources`. Everything else — the body template, the `sources:` edge, the admission scores (`captureAdmission: implicit` derives them from the evidence), the page id — is filled in deterministically, with no model call on the write path. Pass `page_id` (or a subject that already has a page) and the gist is *appended* as one bullet instead of replacing the body. The receipt is one compact line: what was captured, how many proposals are waiting, whether it is live, and whether `wiki_search` can already see it. `wiki_mutate` remains the fine-grained tool for full bodies, merges, links, deprecation and explicit scores.

**The approval loop.** With the default `approval: staging`, a capture lands in `<wiki>/staging/` with a rendered pitch; nothing is live until you approve it with `wiki_review`. Until then, `wiki_search` answers `coverage: staged` (with `pending_total` and a `pending_note`) rather than `none`, so the agent's next move is "ask the user to approve this", not "crawl the web again". Approve, and the same query answers `high`. A review that never gets answered keeps its proposals: `rejected` and `cancelled` no longer delete anything, so only an explicit `action: "discard"` empties the queue. When approval prompts cannot reach you at all (a full-access session auto-rejects them), answer the gate from the sidebar pane instead: tick the proposals you want and press **Promote N** — that click is the approval, and it runs the same promotion code `wiki_review` runs.

**The debt it takes to get there.** A turn owes the wiki a capture when the wiki did not cover the subject (any verdict other than `high`, or no search at all), at least one external material tool ran (`web_search`, `web_fetch`, MCP browser tools, anything that renders a `web` card), and nothing was written back. Reads never pay that debt — a `wiki_search` returning `coverage: none` is evidence the debt is being created, not that it was settled. The plugin then delivers at most one hint on the tool result that caused it (≤160 characters) and one reminder before the answer (≤320 characters), once per turn per parent-and-subagent family, and stays silent for the rest of the session after `refusalLatch` ignored reminders.

**When nothing is written at all.** The acquisition journal keeps a receipt of every external source the agent read, so a later search returns `coverage: evidence` with the URL that was already fetched, and the suggested next step is `wiki_capture` with that URL.

## The link graph

A wiki is a graph, and this one needs no separate store: the edges are the `links:` entries in each page's frontmatter (`"target"` or `"target | relation"`), plus — when you turn them on — `[[page-id]]` mentions in a body and the `sources:` refs that ground a page. Everything else (backlinks, dangling edges, orphans, neighbour nominations) is computed from those pages, so it can never drift out of sync and no migration can corrupt it.

What the plugin then does with it, all deterministically and with no model call in the write path:

| where | what it says |
| --- | --- |
| `wiki_mutate` → `graph` | what this batch did to the graph: corpus counts, the dangling edges it introduced, the scoped lint findings, and `suggestions` — candidate links with the shared terms that earned them. Also filled for a batch the write gate is only *proposing* (`preview: true`), so a doomed edge is named before you approve it. |
| `wiki_inspect` | `backlinks` with their relations, `dangling` edges of this page, `candidate_links`, and `referenced_by` for a source card. |
| `wiki_lint` | the same checks as a corpus sweep, plus `unreferenced-source`: a card nobody cites was saved for nothing. |
| `wiki_search` | optionally `related`: one-hop neighbours of the hits, marked with the edge that reached them. Never counted as coverage — a neighbour is context, not an answer. |
| sidebar reader | the same picture under the page: what it claims, what claims it, dead edges, candidates, and `[[id]]` mentions as live links. |

Two rules hold the design in shape. **Nomination is not writing**: an auto-linked page stops looking like an orphan, so an automatic edge disarms exactly the check that tells you a page is unreachable — and it asserts a relation nobody verified. **An edge to nothing is a defect worth naming**: by default a write applies and says so; set `linkTargetCheck: strict` to hold the wiki to "no edge points at nothing" (ids created by the same batch count as existing, so a linked cluster can still land in one call).

## Privilege boundary

The wiki lives at `~/.dsh/wiki` by default — **outside the session workspace** — and the plugin writes it with plain `node:fs` calls inside the harness process, so the DSH file sandbox (`read-only` / `workspace-write` / `danger-full-access`) does not gate these writes. Two things hold the line instead: page and staging ids are slug-validated (`/^[a-z0-9][a-z0-9._-]{0,79}$/`), so no tool call can escape the wiki root; and the write gate means nothing reaches the wiki layers without passing admission and, by default, your approval.

## Project layout

```
src/
├── index.ts                  plugin entry: name / inject / Config / apply
├── config.ts                 Schemastery config + wiki-root resolution
├── prompt.ts                 compact resident prompt + on-demand playbook reader
├── storage/                  page format, atomic markdown store, staging area
├── retrieval/                freshness buckets + CJK-aware keyword retriever
├── router/                   coverage verdict: reuse the wiki or go acquire
├── graph/                    derived link graph + neighbour nomination
├── capture/                  capture debt, acquisition journal, replay core
├── mutation/                 admission, review pitches, the five ops
├── browser/                  /wiki/* routes for the sidebar browser (three reads + the review write)
├── validator/                lint: duplicates, broken links, stale, orphans
├── hooks/                    capture-debt nudge (post-execute + pre-step)
└── tools/                    the eight model-facing tools
client/wiki-client.js         hand-written browser bundle (sidebar Wiki tab)
prompts/                      router / extraction / mutation / validation playbooks
test/                         vitest suites (322 tests, incl. the host-compatibility contract)
```

Deep design notes (why link-only sources, why the resident prompt is byte-stable, why the nudge rides the tool result and the pre-step rather than the turn boundary) live in `DSH-Wiki_Project_Blueprint.md` and the playbooks under `prompts/`. Per-release notes are in [`CHANGELOG.md`](CHANGELOG.md); [`docs/release-0.5.0.md`](docs/release-0.5.0.md) is the long form of the capture-loop release, with the evidence behind it archived in [`docs/audit-0.4/`](docs/audit-0.4/README.md).

## Development

```bash
pnpm install
pnpm build        # tsc -> lib/ (committed; DSH loads it directly)
pnpm typecheck
pnpm test         # vitest, 322 tests
pnpm smoke        # end-to-end passes against the built artifact
pnpm replay       # replay recorded sessions through the capture-debt tracker
pnpm prompt:size  # guard the resident-prompt byte budget
pnpm compat <ver> # what a new host release means for this plugin (needs network)
```

`scripts/verify/*.mjs` are the adversarial suites written for 0.5.0 (230 assertions: a real wiki root end to end, hostile input at the edges, the seams as the harness really invokes them, the resource surface, and a per-round delta suite). They are plain `node` scripts against the built `lib/`, not vitest files, because they need whole activations and per-case fake hosts; run one with `node scripts/verify/hooks.mjs`. They found two defects the vitest suite could not see, so treat them as the second net after `pnpm test`, not as scratch. The write-ups are in [`docs/audit-0.5/`](docs/audit-0.5/).

`pnpm-workspace.yaml` pins `nodeLinker: hoisted`. The harness `import()`s `lib/index.js` from outside this tree, and `pnpm smoke` does the same; the default isolated layout hides the harness peers behind junctions Node's ESM resolver will not walk back out of, so a flat tree is what makes the built artifact loadable the way the host loads it.

## References

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) — the host this plugin extends.
- Andrej Karpathy, [LLM Wiki](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f) — the source-layer/wiki-layer/schema pattern this plugin implements; itself in the lineage of Vannevar Bush's Memex (1945).

## License

MIT
