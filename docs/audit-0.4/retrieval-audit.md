# Retrieval & routing audit — `wiki_search` in the capture-gap case

Scope: `src/retrieval/grep-retriever.ts`, `src/router/knowledge-router.ts`, `src/graph/suggest.ts`,
`src/graph/graph.ts`, `src/retrieval/freshness.ts`, the `wiki_search` definition/assembly in
`src/tools/wiki-tools.ts`, `prompts/router.md`. Investigation only; nothing under `src/`, `lib/`,
`test/`, `prompts/` or the live wiki was modified. Scratch scripts: `scratch/retrieval-audit/t1..t9`
(all run as plain `node` against the built `lib/`, never vitest — vitest cannot spawn here).
Scratch corpora: `scratch/retrieval-audit/wiki/` (synthetic) and
`scratch/retrieval-audit/wiki-live/` (a **copy** of `C:\Users\pc\.dsh\wiki`, 47 pages, read-only source).

**Bottom line up front: retrieval was not the cause of the observed failure.** In the real
transcript the failing query produced `coverage: "low"`, `need_web: true` and a `next_step` that
explicitly says `wiki_source_save … then wiki_mutate create` — the model was told, in the same tool
result, exactly what it did not do. What retrieval *is* guilty of: (a) it pays ~1.4–1.9k tokens per
call to say "nothing here", (b) a future page about this subject is unreachable from a
differently-scripted query, and (c) nothing in the payload is keyed to a *future* obligation, so the
miss is unobservable to the harness after the step ends.

---

## 0. Reproduction fidelity (so the numbers below can be trusted)

Running `lib/` against the copied live corpus reproduces the transcript byte-for-byte in content:
for `蔚蓝档案 调月梨音 調月リオ 外观 黑发 红瞳 设定` my run gives top hits
`self-distillation-agentic-rl-benchmark 4.2`, `kuro-character-lod-cvars 3.4`,
`dsh-multi-agent-architecture 2.4`, `dapo-algorithm 2.0` — identical ids, scores and `match` to
`session-45172f3d/tool/result` (`chatcmpl-tool-971d69654d097d95`). The three real queries used in
this report were extracted from the transcripts:

| session | query actually sent |
|---|---|
| 45172f3d | `蔚蓝档案 调月梨音 調月リオ 外观 黑发 红瞳 设定` |
| 152e6ca0 | `蔚蓝档案 Blue Archive 调月梨音 Rion 角色` |
| a5e44369 | `围栏档案 调月梨音 角色` (`围栏` is the model's own mistranslation of 蔚蓝) |

---

## 1. Tokenization

Exact tokenizer (`src/retrieval/grep-retriever.ts:25-42`):

```ts
const ASCII_WORD = /[a-z0-9]+/g;
const CJK_RUN = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]+/g;
export function tokenize(text: string): string[] {
  const lower = text.toLowerCase();
  const words = lower.match(ASCII_WORD);   // ASCII/alnum runs, lowercased
  ... for (const run of runs) { for (const char of run) tokens.push(char);          // unigram
                                for (let i = 0; i + 1 < run.length; i++) tokens.push(run.slice(i, i + 2)); } // bigram
```

Query side keeps first-seen unique tokens minus an English stopword list
(`queryTokens`, `:45-50`, `STOPWORDS` `:60-67`); a one-character token is weighted **0.4**, anything
longer **1.0** (`tokenWeight`, `:76-78`). Scoring (`scorePage`, `:101-162`): per token
title **4**, tags **3**, body **1**, times the token weight; a literal phrase match in title adds 6
(body: 4) and forces `matched = total`; freshness multiplies by 1 / 0.9 / 0.7
(`freshness.ts:21-29`); merged pages are never returned (`:102`).

Demonstrated (`node scratch/retrieval-audit/t1-tokenize.mjs`):

```
"调月梨音"    -> ["调","月","梨","音","调月","月梨","梨音"]        weights 0.4,0.4,0.4,0.4,1,1,1  (7 tokens)
"蔚蓝档案"    -> ["蔚","蓝","档","案","蔚蓝","蓝档","档案"]        (7 tokens)
"調月リオン"   -> ["調","月","リ","オ","ン","調月","月リ","リオ","オン"]   (9 tokens)
"ツカツキリオン" -> [ツ,カ,ツ,キ,リ,オ,ン, ツカ,カツ,ツキ,キリ,リオ,オン]  (13 tokens)
"Tsukatsuki Rio" -> ["tsukatsuki","rio"]                          (2 tokens)
"Blue Archive"   -> ["blue","archive"]
"梨音"         -> ["梨","音","梨音"]        "Rio" -> ["rio"]
```

Consequences, all verified:

- **There is no normalization of any kind** — no simplified↔traditional folding, no kana↔kanji
  identity, no romanization, no pinyin. The only cross-script identity that can ever fire is a shared
  Han glyph.
- **Cross-script matching is structurally near-zero.** Substring probe (`t1`):

  | query | page title | query tokens found in title |
  |---|---|---|
  | `调月梨音` | `Tsukatsuki Rio` | **∅** (score 0) |
  | `Tsukatsuki Rio` | `调月梨音` | **∅** |
  | `Blue Archive` | `蔚蓝档案` | **∅** |
  | `调月梨音` | `調月リオン` | `["月"]` → 1.6 |
  | `調月リオン` | `调月梨音` | `["月"]` → 1.6 |

  So a Chinese query meets a Japanese page only at 月 (one shared glyph, weight 0.4 → 1.6 = `low`),
  and meets an English page not at all.
- Bigrams are built by naive sliding window and therefore **cross word boundaries**: `不存在的东西`
  yields `不存, 存在, 在的, 的东, 东西` — `在的`/`的东` are junk that will match unrelated prose.
  This is what produces false `partial` verdicts (§4).
- `total` (the coverage denominator) is the sum of *all* query token weights, so a verbose,
  multi-script query punishes an otherwise perfect page: the real query
  1 against a correct Chinese page scores 37.6 but only reaches `partial`, because
  total = 20.6 and many descriptive terms (外观 黑发 红瞳 设定) are unmatched (§3).

---

## 2. Recall measurements — the identity problem

### 2.1 One page, four scripts (`t2-recall.mjs`, `t6-fixes.mjs`)

Each scenario is its own scratch wiki with exactly one page about the character. Cells are
`coverage/score`; `MISS` = page did not appear at all.

| query | page title/type = Chinese | page = Japanese | page = English | page = English title, names in body | EN title + **alias tags** |
|---|---|---|---|---|---|
| `调月梨音` (exact, zh) | high/24.4 | low/1.6 | **MISS** | low/1.8 | **high/27.6** |
| `蔚蓝档案 调月梨音` | high/36.8 | low/1.6 | **MISS** | low/1.8 | high/27.6 |
| `调月梨音 ComfyUI prompt 立绘` | high/23.8 | low/1.6 | **MISS** | partial/4.6 | partial/13.8 |
| `調月リオン` (ja) | low/1.6 | high/30 | **MISS** | partial/10 | high/18 |
| `Tsukatsuki Rio` (en) | partial/6 | partial/6 | high/14 | high/14 | high/14 |
| `tsukatsuki-rio` | low/2 | low/2 | high/8 | high/8 | high/8 |
| `Blue Archive` | **MISS** | **MISS** | high/14 | high/14 | high/14 |
| `蔚蓝档案` (work, zh) | high/24.4 | **MISS** | **MISS** | partial/8.6 | **high/13.8** |
| `梨音` (alias-only) | partial/7.2 | **MISS** | **MISS** | low/1.8 | **partial/5.4** |
| `Rio` (alias-only) | low/1 | low/1 | partial/4 | partial/4 | partial/4 |

Read the columns, not the rows: **the script a page is written in decides which sessions can ever
find it.** A page about this character written by an English-only session is invisible to every
Chinese query (and to the Japanese name); a page written in Japanese is invisible to Chinese except
for the accidental 月. Only the alias-tag column recovers all three scripts.

### 2.2 The page id is a handle, not text (`t5-id.mjs`)

`scorePage` looks at `title`, `tags`, `body` only (`:104-133`) — **`page.id` is never scored**, and
ids are ASCII-only by grammar (`id-slug.ts:10`, `PAGE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,79}$/`).
Demonstrated with a page whose id is exactly the English name and whose body is Chinese-only:

```
page id = tsukatsuki-rio, title = 调月梨音（蔚蓝档案）
  "tsukatsuki-rio" -> coverage=none  top=MISS   score=0
  "Tsukatsuki Rio" -> coverage=none  top=MISS   score=0
  "RIO"            -> coverage=none  top=MISS   score=0
  "调月梨音"        -> coverage=high  top=tsukatsuki-rio score=24.4
```

A filename that spells the name the user typed does not help retrieval at all.

### 2.3 What a future page would have to look like for the *actual* queries to hit it (`t8`)

| real query | EN title+tags | ZH title+tags | bilingual title | ZH title + alias tags |
|---|---|---|---|---|
| `蔚蓝档案 调月梨音 調月リオ 外观 黑发 红瞳 设定` | **none/MISS** | partial/37.6 | partial/37.6 | **high/50.2** |
| `蔚蓝档案 Blue Archive 调月梨音 Rion 角色` | low/8 | high/42.2 | high/50.2 | high/48.2 |
| `围栏档案 调月梨音 角色` | **none/MISS** | high/31 | high/31 | high/31 |

So: the queries the model actually typed **can** find a Chinese page (good), **cannot** find an
English-only page (the natural output of an English-titled, `tsukatsuki-rio`-id create), and both
realistic zero-code remedies — a bilingual title, or alias tags — fix it.

### 2.4 How aliases are expressed today: they are not

- Frontmatter has no alias field: `serializePage` writes exactly
  `id, kind, title, status, revision, created, updated, tags, links, sources[, url, obtained,
  superseded_by]` (`page-format.ts:84-105`), and `parsePage` silently drops unknown keys
  (`page-format.ts:107`: *"Unknown frontmatter keys are ignored"*). An `aliases:` line written by
  hand today is discarded on the next parse — it cannot even round-trip.
- `[[id]]` mentions carry an optional `|alias` tail that is **accepted and ignored**
  (`graph.ts:71-75`), and `[[id]]` requires an ASCII page-id anyway, so a `[[调月梨音]]` is prose.
- The only field that can hold an alias and is scored is `tags` (weight 3, counted as `strong`).
- There is no validator or normalizer on tags (`pitch.ts`/`mutator.ts` only union/merge them;
  `checks.ts:49` uses tags solely for duplicate detection), so alias tags need **no code change**.

### 2.5 Minimum schema change, with measured cost

| option | effect on recall | code change | cost |
|---|---|---|---|
| **A. Alias tags** (`tags: [角色, 調月リオン, tsukatsuki-rio, blue-archive]`) | ja high/18, en-name partial/6, work-zh high; kills every MISS in §2.1 | **none** (works today) | 0 bytes in the `wiki_search` result (hits carry no `tags`, `wiki-tools.ts:306-326`); ~40 B on the page file; visible in `wiki_inspect` (`:565`) |
| **B. `aliases: [...]` frontmatter folded into the *tag* branch of `scorePage`** | same as A, plus a place to keep identity distinct from classification | small: `page-format.ts` (parse+serialize), `scorePage` one more `includes` branch, `wiki_inspect` field | 0 result bytes if not echoed; +~8–15 tok/hit if echoed for judging |
| **C. Index `page.id` + its hyphen-split words at title weight** | `tsukatsuki-rio` MISS→8/high, `Tsukatsuki Rio` MISS→8/high (emulated in `t6`) | one branch in `scorePage` | 0 result bytes; rescoring is corpus-wide, so it needs a switch |
| **D. Bilingual title guidance** (`调月梨音 / Tsukatsuki Rio`) | en-name none→high, work-en none→high | none (prompt/playbook wording only) | 0 |

A and D are free wins that need only the extraction playbook to say so. B is the honest schema;
C is the cheapest single lever but couples retrieval to the id convention.

`slugifyTitle` (`id-slug.ts:43-56`) means a Chinese-titled create gets an opaque id
(`调月梨音（蔚蓝档案）` → `p-61e32b8a`), so nobody can even guess the page — the title/tags are the
only handle a later session has.

---

## 3. Verdict semantics — what the model literally receives

Buckets (`knowledge-router.ts:36-45,48-57`): `ANY_MIN_SCORE 1`, `PARTIAL_MIN_SCORE 3`,
`HIGH_MIN_SCORE 8`, plus ratio floors `0.6` (high) / `0.34` (partial) and `HIGH_MIN_STRONG 1`.
Stale top hit downgrades one step; a time-sensitive query caps at `partial` (`:89-93`).
`useWiki = coverage ∈ {high, partial}`, `needWeb = coverage !== 'high'` (`:95-98`).

Literal `advice` / `next_step` strings, quoted from `knowledge-router.ts:105-128`:

**high**
> advice: `Wiki covers this well (top hit "<id>", score <n>). Reuse it: wiki_inspect the page and cite its sources. No web search needed.`
> next_step: `wiki_inspect({ id: "<id>" }) — answer from that page and cite its sources; skip the web.`

**partial**
> advice: `Top hit "<id>" (matched a/b of your query terms, … ) may be your subject or merely share a word with it — you know the question, the score does not, so judge it from its title and snippet. Same subject: read it, fetch only what is missing, merge it back with wiki_mutate (UPDATE / LINK). Different subject: skip it, get the substance from the web, and CREATE its own page rather than folding it into "<id>".`
> next_step: `Judge "<id>" against the question first: yours → wiki_inspect it, web_search only the gap, then wiki_mutate op "update" (or "link"); not yours → web_search and wiki_mutate op "create" a separate page.`
> guide_topic: `mutation`

**low**
> advice: `Wiki has only weakly-related pages: top hit "<id>" (matched a/b of your query terms, …). Treat them as background, not as an answer; run a web search for the substance, then record its link and create wiki pages.`
> next_step: `web_search for the substance, then wiki_source_save the URL you used and wiki_mutate create with admission scores (the page body carries the substance; the card stores only the link).`
> guide_topic: `extraction`

**none**
> advice: `Wiki has no relevant knowledge yet. Acquire via web search / document reading, then persist: wiki_source_save (the link) followed by wiki_mutate (CREATE with admission scores).`
> next_step: `web_search this query, then wiki_source_save the URL you actually used, then wiki_mutate create with admission scores.`

`prompts/router.md:20-21` repeats the same routing for the model: `low` / `none` → *"run the normal
web search, then persist the result (see extraction and mutation playbooks below)"*.

### What actually reached the model in the failing case

Verbatim from `session-45172f3d` `tool/result` (4994 chars):
```json
"coverage": "low", "use_wiki": false, "need_web": true,
"advice": "Wiki has only weakly-related pages: top hit \"self-distillation-agentic-rl-benchmark\" (matched 3/20.6 of your query terms, none of them a specific term in its title or tags). Treat them as background, not as an answer; run a web search for the substance, then record its link and create wiki pages.",
"next_step": "web_search for the substance, then wiki_source_save the URL you used and wiki_mutate create with admission scores (the page body carries the substance; the card stores only the link).",
"guide_topic": "extraction", "total_pages": 47, "related": []
```
Same in `session-152e6ca0` (`low`, top `kuro-character-lod-cvars`), and in `a5e44369` one character
query returned `partial` with top hit `system1-delegation-in-agent-harness`.
**The routing text was correct and explicit about writing the page back. The model read it and
ignored it.** So the verdict layer did its job; the enforcement layer did not notice.

### Does anything survive as a *future* obligation? No.

Field inventory of the result (`wiki-tools.ts:378-407`): `hits[{id,kind,title,status,score,match,
freshness,snippet,updated}]`, `coverage`, `use_wiki`, `need_web`, `advice`, `next_step`,
`guide_topic`, `total_pages`, `related[]`.

- There is **no** `miss`/`unanswered`/`pending`/`todo` flag; `coverage` is the only machine-readable
  judgement, and it is phrased as an assessment of the wiki, not as an obligation of the turn.
- The result does not echo the query, and `wiki_search.execute` writes nothing durable: it calls
  `ensureInit()` and `refreshCounts()` only — no `appendLog` (`:360-377`), so there is no `logs/`
  trace, no staging entry, nothing a later session can find. After the step ends, "this query was a
  miss" exists nowhere.
- **But the harness can already see it.** The event is declared
  `'tools/result'(this: Scoped<ToolsService>, exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>)`
  (`cordis_inspect_query(host, Event, listEvents)`), so `result` — including
  `coverage`/`need_web` — is handed to every listener. The plugin's own listener **drops it**:
  `src/hooks/wiki-nudge.ts:354` registers `(exec: unknown) => watcher.onToolResult(exec …)`, and
  `onToolResult` reads only `exec.agent` and `exec.name` (`:275-279`). A capture reminder keyed on
  `name === 'wiki_search' && result.coverage !== 'high'` needs **zero new bytes in the tool result**.
- Worse for this case: *any* wiki tool name sets `watch.wiki = true` (`:279`), and the reminder is
  suppressed when `watch.wiki` (`:261`). `wiki_search` is in `WIKI_TOOL_NAMES` (`:56-64`).
  **Calling `wiki_search` first — the behaviour the prompt asks for — permanently disarms the
  reminder for that turn.** That is why the ComfyUI sessions have `nudge msgs = 0` despite 8–21 web
  calls: the model did the right first thing, the router said "low, and here is what to do next",
  and the enforcement path had already switched itself off.

---

## 4. Ranking on the real 47-page corpus (`t3-live.mjs`, `t9-calibration.mjs`)

Copy of the live wiki, 20 wiki-layer pages, default `limit: 8`.

| query | coverage | hits | top hit | top score / matched | top strong |
|---|---|---|---|---|---|
| `蔚蓝档案 调月梨音 調月リオ 外观 黑发 红瞳 设定` *(real)* | **low** | 8 | self-distillation-agentic-rl-benchmark | 4.2 · 3/20.6 | 0.4 |
| `蔚蓝档案 Blue Archive 调月梨音 Rion 角色` *(real)* | low | 8 | kuro-character-lod-cvars | 8 · 2.6/14 | 1.8 |
| `围栏档案 调月梨音 角色` *(real)* | low | 8 | kuro-character-lod-cvars | 8 · 2.6/11 | 1.8 |
| `Anima 模型 ComfyUI 提示词 正向 负向` *(real)* | partial | 8 | system1-delegation-in-agent-harness | 5.2 | 1.8 |
| `Anima 角色三视图 character sheet 提示词 LoRA` *(real)* | low | 8 | self-distillation… | 4.6 | 0.4 |
| `DSH MCP server 接入 工具` *(real)* | partial | 8 | system1-delegation… | 7.6 | 1 |
| `鸣潮角色 LOD cvar 距离` | high | 8 | kuro-character-lod-cvars | 33.6 | 8.4 |
| `GRPO 优势 分配到 token` | high | 8 | grpo-advantage-token-assignment | 18.6 | 4.2 |
| `角色 设定` (generic) | **high** | 8 | kuro-character-lod-cvars | 8 · 2.6/3.6 | 1.8 |
| `模型 训练 方法` (generic) | **high** | 8 | llm-rl-training-loop-rollout-sync | 16.2 | 3.6 |
| `不存在的东西` ("the nonexistent thing") | **partial** | 8 | llm-rl-training-loop-rollout-sync | 4.8 · 3.6/7.4 | 0.4 |
| `调月梨音` | none | **8** | dapo-algorithm | 0.4 | 0.4 |
| `Blue Archive` / `梨音` / `xylophone quokka` | none | 0–2 | — | 0 | — |

Findings:

1. **For the observed failing queries the verdict was right (`low`).** No false `high`, no
   misleading `partial` on the character queries — those all landed on `low` and named
   `need_web: true` with the create instruction. Retrieval did not mislead the model in the failing
   case.
2. **Two-word CJK queries do produce confident wrong answers.** `角色 设定` → **high**, i.e. the
   model is told *"Wiki covers this well … No web search needed"* by a page about Wuthering Waves
   graphics cvars. `模型 训练 方法` → high on an RL page. `不存在的东西` → **partial**, generated
   entirely by cross-boundary bigrams (`在的`, `的东`). This is a real trap for a short query, and it
   is the direction that hurts most (a false `high` suppresses the web search that would have
   answered). The real queries in the transcripts were specific enough to avoid it — by luck of
   phrasing, not by design.
3. **`none` is nearly unreachable and, when reached, still ships 8 hits.** `调月梨音` alone gives
   `coverage: "none"` with **8 hit records, every one at score 0.4** (some page title contains 月).
   The verdict string says "Wiki has no relevant knowledge yet" while the payload hands over eight
   pages. `hits` are filtered only by `score > 0` (`:135`, sort/slice `:282-283`), never by the
   router's own `ANY_MIN_SCORE`.
4. **Calibration probe.** Requiring one title/tag term (`strong >= 1`) for `partial` converts
   `不存在的东西` partial→low and leaves every genuine hit unchanged (`strong` on real hits is
   4.2–8.4). It does **not** fix the generic-pair false `high`s (1.8 and 3.6 strong), which is
   inherent to a lexical scorer: lexical overlap cannot tell "shares a word" from "same subject".
   That is exactly why `partial` deliberately hands judgement to the model (`:110-113`) — but `high`
   has no such hedge.

---

## 5. Round-trip cost (`t4-cost.mjs`)

`limit: 8` on the live corpus, estimated tokens (CJK ≈ 1 tok/char, ASCII ≈ 4 chars/tok):

| case | hits[] | verdict text | total |
|---|---|---|---|
| miss (`low`, real query) | ≈1300 | ≈154 | **≈1454 tok** |
| hit (`high`, real query) | ≈1302 | ≈98 | ≈1400 tok |
| `partial` | ≈1250–1400 | ≈223 | ≈1500–1640 tok |
| `none` **with 8 junk hits** | ≈1411 | ≈108 | **≈1519 tok** |

Measured from the transcripts (same formula): **4994, 4905, 5000, 5099, 5386, 5400 chars** →
**≈1.7–1.9k tokens** per call. Per-hit ≈163 tokens (≈180-char snippet + metadata); payload is flat at
`limit × 163` regardless of coverage. With `limit: 3` the miss costs ≈631 tokens; with `limit: 1`
≈331.

So a `wiki_search` that finds nothing **costs the same as one that finds everything**, and the 18
`wiki_search` calls in `session-45172f3d` (the brief's count) are on the order of 25k+ tokens of
retrieval, most of it noise. On `coverage: none` the payload is 100% waste: 1411 of 1519 tokens are
hits the verdict just called irrelevant.

---

## 6. Recommendations

Ordered by value per unit of risk. Every item must keep the repo's rule that new behaviour sits
behind a config switch.

1. **Filter hits to the router's own floor.** Drop (or cap at 1) hits with
   `score < ANY_MIN_SCORE` (=1) — the constant the router already uses to decide `none`
   (`knowledge-router.ts:39`). Effect: `调月梨音` costs ~180 tok instead of 1519, and `none` stops
   contradicting itself. Switch: `searchMinScore` (default on). Cost: 0 new bytes.
2. **Make the miss observable, and stop `wiki_search` from disarming the nudge.**
   `tools/result` already delivers the result; read `result.coverage` in `onToolResult`
   (`wiki-nudge.ts:275`) and treat `wiki_search` with `low`/`none` as *not* satisfying the capture
   obligation (i.e. keep `watch.wiki` false; only `wiki_source_save`/`wiki_mutate`/`wiki_inspect`
   set it). Zero change to the result payload — the natural trigger the redesign wants already
   exists in the data the hook is throwing away.
3. **Identity: aliases must be scored text.**
   - Short term, zero code: extraction playbook says *"write the title bilingually and add every
     name/script as a tag"* — measured to lift every MISS in §2.1 to `high`/`partial`.
   - Proper fix: `aliases: []` in frontmatter (`page-format.ts` parse+serialize) folded into the
     **tag** branch of `scorePage` (weight 3, counts as `strong`). Result-byte cost: **0** if not
     echoed; do **not** echo them in hits (a `tags` field would add ~10–20 tok/hit across 8 hits).
4. **Index the page id** (and its hyphen-split words) at title weight in `scorePage`, behind a switch
   (default off until rescored on a real corpus). Measured: `tsukatsuki-rio` MISS→high/8.
5. **Calibrate `partial`**: require `strong >= 1`. Kills the `不存在的东西 → partial` class without
   touching genuine hits. Consider also withholding the absolute *"No web search needed"* from `high`
   when `strong < 2` (measured false highs: 1.8) — the one verdict phrasing that actively suppresses
   the web search.
6. **`suggest.ts` inherits all of this.** `suggestNeighbors` uses the same `queryTokens`/`scorePage`
   (`suggest.ts:92-107`), so alias tags and id-indexing also improve edge nomination, and the
   cross-script blindness applies to the write path too (a Chinese page will not nominate an
   English-titled sibling).

---

## 7. Verdict on the mission question

`wiki_search` **is capable** of telling the model that a subject is unknown and must be learned and
written: for the real failing queries it said `coverage: "low"`, `need_web: true`, and named
`wiki_source_save` + `wiki_mutate create` in `next_step`. It did so with a payload that was ~92%
noise (8 hits, all `strong = 0` in the worst case) and it left no trace the harness could enforce
afterwards, but it did not misinform.

The query form the model used **can** match a future page — if that page carries the Chinese name in
its title or tags (verified `high/27.6`–`high/50.2`). It **cannot** match a page written in English
or Japanese only (verified `MISS`/`none` for every Chinese query), and it cannot match a page by its
id even when the id is the English name. A page created today by an English-only session would be
invisible to tomorrow's Chinese session — the capture gap would simply reappear one level down.

**Retrieval is not the cause of the observed failure, but it is a standing cause of the
"next session starts from zero" outcome this plugin exists to prevent.**
