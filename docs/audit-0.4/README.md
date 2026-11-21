# Audit archive — the capture-gap investigation (0.4.0)

This directory is the evidence base for DSH-Wiki 0.5.0. Six investigators (plus a shared
brief) worked read-only against the plugin at 0.4.0, the live DSH installation, and the
recorded session corpus, and produced the six reports below (~1600 lines, every claim
tagged with a `path:line` or a verbatim quote). They are archived verbatim, including the
scratch paths and helper-script locations they cite — those scripts lived under `scratch/`
and are not part of the repository.

Read them together with [`../release-0.5.0.md`](../release-0.5.0.md) (what was fixed, and
why) and [`../iteration-plan-0.5-capture.md`](../iteration-plan-0.5-capture.md) (the plan,
with an implementation reconciliation at the end).

| file | what it answers |
| --- | --- |
| [`BRIEF.md`](BRIEF.md) | The shared brief every investigator worked from: the product, the corpus, the reporting contract, and the questions to answer. Start here. |
| [`case-forensics.md`](case-forensics.md) | The case itself, decoded from real transcripts (`--E-ComfyUI--/session-152e6ca0`, `test_space/session-a5e44369`): what the model did turn by turn, the only successful capture (3 calls, 1820 B of arguments, 10365 B read back, two valid proposals still in `staging/`), and the project-level instruction that told it not to write. |
| [`nudge-audit.md`](nudge-audit.md) | Why the enforcement never produced a write: 12 defects in `src/hooks/wiki-nudge.ts`, the inverted trigger (any `wiki_*` call disarmed the reminder), the "search again" escape hatch, the 48.3 % vs 51.7 % capture-rate comparison, and a replay of the watcher's own predicate over every transcript on the box. |
| [`write-path-audit.md`](write-path-audit.md) | What persistence cost: a table of calls, argument bytes and read-back bytes per path, the honest `{2,1,2,1}` refusal (`average 1.50 below threshold 1.75`), a `create` with no body that passed staging and failed at promotion, and where the pipeline actually dies. |
| [`retrieval-audit.md`](retrieval-audit.md) | Whether search was the problem (it was not — the verdict was right), and what it could not do: cross-script and alias recall (`调月梨音` / `蔚蓝档案` / `調月リオン` against `tsukatsuki-rio`), the id field not being scored, and the cost of shipping 8 hits on a `none` verdict. |
| [`analog-audit.md`](analog-audit.md) | How this harness and its plugin ecosystem make a model persist knowledge: the sibling `dsh-project-memory-plugin`, the harness's own memory-ish features, and which of their mechanisms transfer to a wiki with an approval gate. |
| [`host-contract-audit.md`](host-contract-audit.md) | What the host actually does: versions, install state, config in force, the real web-tool surface (60 sessions / 392 calls, all plain `{queries}` / `{url}`, none concluding the turn), and the real event contracts the two delivery seams depend on. |
