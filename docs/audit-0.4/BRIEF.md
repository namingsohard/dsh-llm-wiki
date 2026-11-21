# Shared investigation brief — DSH-Wiki capture gap

Read this once. It is the common context for every investigator in this round.

## The product

`dsh-llm-wiki` is a DSH (DeepSeek Harness) Cordis plugin, package name `dsh-llm-wiki`,
plugin name `wiki`. Source: `D:\WORKSPACE\dsh-llm-wiki-plugin\src\**` (TypeScript, built to `lib/`).
It is a file-backed Markdown semantic memory at `C:\Users\pc\.dsh\wiki` exposed to the model
through seven tools: `wiki_search`, `wiki_inspect`, `wiki_source_save`, `wiki_mutate`,
`wiki_review`, `wiki_lint`, `wiki_guide`. A resident system-prompt section
(`src/prompt.ts` → `CORE_PROMPT`, hard cap 1400 chars) tells the model "wiki-first"; four
on-demand playbooks live in `prompts/*.md`.

## The user-visible failure (the thing we must explain)

Real, reproduced-in-transcripts scenario:

1. The user attaches a character illustration and says the character is 调月梨音 / Tsukatsuki Rio
   (Blue Archive), and asks for e.g. a ComfyUI prompt / caption for that image.
2. The model calls `wiki_search` first — correct — and gets a low/empty coverage verdict
   (no page for that character).
3. The model then goes to the web (`web_search` / `web_fetch`), gets the visual facts it needs,
   and finishes the user's task.
4. It never writes anything back: no `wiki_source_save`, no `wiki_mutate`. The next session
   repeating the same character starts from zero. That is exactly the case where a semantic
   memory is supposed to pay for itself, so the plugin looks useless.

The user's hypothesis is that DeepSeek's web-search API / tool changed. Treat that as a
hypothesis to test, not a fact.

## Known facts (do not re-derive; verify only if you suspect they are wrong)

- DSH runtime installed at `D:\dsh\DeepseekHarness`, runtime packages live inside
  `resources\app.asar\dsh\node_modules\@deepseek-ai\*` (version 0.2.1-rc.2 line). **Only the
  `read` tool can read inside `app.asar`** — shell, glob and grep cannot.
- Profile `desktop` at `C:\Users\pc\.dsh\profiles\desktop`; the plugin is installed there as a
  real copy under `node_modules\dsh-llm-wiki` (currently version 0.4.0). Settings live in
  `C:\Users\pc\.dsh\profiles\desktop\settings.yaml` (key `wiki:`).
- There IS an enforcement hook: `src/hooks/wiki-nudge.ts` registers `tools/result` +
  `agent/pre-step` listeners and, when a turn made web calls **and no wiki tool ran**, folds one
  reminder message into the next step's input. Config switch `nudge: next-step | off`
  (`src/config.ts`, default `next-step`).
- Session transcripts live at `C:\Users\pc\.dsh\sessions\<project-dir>\<session-dir>\session.v<fmt>.jsonl.zstd`.
  They are **concatenated zstd frames**; Node's `zlib.zstdDecompressSync` decodes only the first
  frame, which makes transcripts look almost empty. Use the ready-made reader:

  ```
  node scratch/session-dump.cjs "<session-dir-or-file>" [--grep <regex>] [--tools] [--max-text N] [--limit N] [--json]
  ```
  It walks real zstd frame headers, picks the newest/largest `session.v*.jsonl.zstd` in a
  directory (migration leaves a tiny v3 stub next to the real v4 file), and prints a readable
  timeline. `require()` it for programmatic use: `{ decodeSessionFile, resolveSessionFile }`.

## Candidate sessions for the failure (already located — start here)

| session dir | first user line | wiki_search | web calls | nudge msgs | wiki_mutate |
|---|---|---|---|---|---|
| `--E-ComfyUI--\session-45172f3d-65c7-43fc-bd47-cf7d7670f3d5` | 「这张图中角色是蔚蓝档案的调月梨音，请用 /fisher-moss-prompt-expander …」 + image.png | 18 | 8 | **0** | 8 |
| `--E-ComfyUI--\session-152e6ca0-9edd-43a8-a9dd-48fed376d4ff` | 「/moss-captioning … 其中这个角色是蔚蓝档案中的调月梨音」 + image | 26 | 21 | **0** | 40 |
| `--E-ComfyUI--\session-e16b2933-bac6-4cbd-9ad9-71ce7b789ab3` | Tsukatsuki Rio / Blue Archive prompt work | 18 | 18 | **0** | 24 |
| `--D-WORKSPACE-test_space--\session-a5e44369-5062-4fab-a461-3a1e7a512599` | 「为 Anima 模型… 围栏档案人物 调月梨音…」 | 63 | 145 | 2 | 33 |
| `--D-WORKSPACE-test_space--\session-4af768e6-d87d-4e83-a54d-756d9180b84a` | image + 「后面我将称呼图中人物为调月梨音…」 | 14 | 30 | 1 | 18 |

Note the `nudge msgs = 0` column: the reminder text (`wiki-first reminder`) never appears in the
ComfyUI sessions at all. Whether that is a code defect, a version/install gap, or correct
suppression is a central question.

## Rules

- **Investigation only. Do not modify `src/`, `lib/`, `test/`, `prompts/`, `package.json`, or the
  user's live wiki at `C:\Users\pc\.dsh\wiki`.**
- Your only writable output is your own report path: `scratch/reports/<your-name>.md`.
  Never write another investigator's report.
- Scratch scripts: put them under `scratch/<your-name>/` so nothing collides.
- Every claim about behavior must carry a citation: `path:line` for code, or a verbatim quoted
  excerpt plus session id for transcripts. No assertion from vibes.
- Commands on this box: `npm.ps1`/`pnpm.ps1` are blocked by execution policy — use `cmd /c "pnpm …"`
  or plain `node <path>`. `vitest`/esbuild need child processes and will fail with `spawn EPERM`
  under the file sandbox; prefer plain `node` scripts against the already-built `lib/`.
- Never write source files through PowerShell pipelines (it mangles CJK). Use the `write`/`edit`
  tools.
- Finish with a report that is **evidence first, recommendation second**, and end your final
  message with a compact summary (≤ 40 lines) that a lead agent can merge without re-reading
  your whole report.
