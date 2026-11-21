# 案例取证：挂在图片任务上的「读了很多、什么都没写回」

调查者：`case-forensics`（子代理）· 只读调查 · 未改动 `src/ lib/ test/ prompts/ package.json` 与线上 wiki
语料：`C:\Users\pc\.dsh\sessions` 下 **160 个会话**（v4 主文件；`session-dump.cjs` 解多帧 zstd，迁移遗留的 v3 小 stub 按「新格式优先 + 文件更大优先」跳过，不重复计数）
工具调用计数口径：**`tool/call` 记录 ∪ `assistant/message` 的 `tool-call` 块，按 `callId` 去重**（BRIEF 里那列数字是字符串计数，把 `request/header` 里每个工具 schema 的名字也算进去了，不可用；见 §8 更正）

---

## 0. 结论先行（BLUF）

1. **提醒（wiki-first reminder）确实发出来了，模型也确实读到了，然后按用户的项目记忆规则主动拒绝了写入。** 逐字证据见 §2.3、§2.5。
2. **提醒在本案最关键的那一轮被代码结构性抑制。** `src/hooks/wiki-nudge.ts:55` 的注释就是设计意图：`/** Any wiki tool call counts: the wiki was part of the turn, however it was used. */`，而 `:279-280` 把 `wiki_search` 也算作「本轮用过 wiki」→ `:261` 直接 `return`。**先搜后爬**这一正确姿势恰好是永远收不到提醒的那一种。
3. **提醒收到了也基本无效。** 全语料 wiki-active 的 58 个含 web 轮次里，同一轮内收到提醒的 29 轮捕获率 **48.3%**（14/29），没收到提醒的 29 轮 **51.7%**（15/29）。**差别在噪声以内，方向上还略负。**
4. **唯一一次成功的角色知识捕获死在 `staging/` 里。** 模型为了避免弹审批窗，故意不调 `wiki_review`，并自己写下「leaving them staged is fine」；两条提案至今仍在 `C:\Users\pc\.dsh\wiki\staging\`，线上 wiki 里查不到 `调月莉音/rio` 页面。
5. 用户提出的假设「DeepSeek 的联网搜索 API/工具变了」**在当前证据下不成立**：`web_search`/`web_fetch` 在本案中 HTTP 200、正文返回正常（§2.2）。

---

## 1. 失败形态在语料里的精确画像

用户描述的现象（贴人物图 → 先 `wiki_search` → 覆盖低 → 上网 → 答完 → 什么都不写）在语料里对应 **三个不同但相邻**的失败：

| 会话 | 场景 | `wiki_search` | web | 提醒 | 写入 | 失败类型 |
|---|---|---|---|---|---|---|
| `--D-WORKSPACE-test_space--/session-a5e44369-…-3a1e7a512599` | 调月梨音 提示词（10 轮） | 5 次，全部 low/partial | `web_search` 4 + `web_fetch` 20 | **2 条，逐字收到** | **0** | **读懂提醒后明确决定不写** |
| `--E-ComfyUI--/session-45172f3d-…-cf7d7670f3d5` | 贴图 + 调月梨音 提示词（5 轮） | 1 次，low | **0**（全程没上网） | 0（无 web 则永不触发） | 0 | 没上网 → 提醒不可能出现 → 「算了，不写」 |
| `--D-WORKSPACE-test_space--/session-4af768e6-…-756d9180b84a` | 贴图 + 调月梨音 + ComfyUI 工作流（9 轮） | **0 次** | 2 次（均 fetch 失败） | **1 条，被完全忽略** | 0 | 提醒送达但模型毫无反应（全文 reasoning 零处提到 wiki） |
| `--E-ComfyUI--/session-152e6ca0-…-48fed376d4ff` | 贴图 + 打标（6 轮） | 1 次，low | 1 次 | 0（被抑制） | **1 src + 1 mutate** | 写了，但**只落 staging，永远没晋升** |

四个会话的共同点：`approval/policy = "ask"`、`cwd` 分别是 `D:\WORKSPACE\test_space` 与 `E:\ComfyUI`、每个 `request/header` 都完整列出 7 个 wiki 工具（插件一直在跑）。

---

## 2. 主案：`session-a5e44369` 逐步骤时间线（最佳匹配）

会话创建时间 `2026-11-05T02:17Z`（本地 10:17），cwd `D:\WORKSPACE\test_space`，10 轮，共 384 条记录，20 次 inbox splice。
用户首轮原话（`agent/inbox/spliced` seq=4）：`为我准备一套用于Anima模型在ComfyUI中使用的正向-负向提示词，我目标预期生成的内容是围栏档案人物 调月梨音 的正面站姿图像`

### 2.1 第 1 轮 step 1 —— 正确姿势：先搜 wiki（两次）

```
>>> TOOL wiki_search {"query":"Anima 模型 ComfyUI 提示词 正向 负向"}
>>> TOOL wiki_search {"query":"围栏档案 调月梨音 角色"}
```

第二次的返回逐字（payload 关键字段）：

```json
{
  "coverage": "low",
  "use_wiki": false,
  "need_web": true,
  "advice": "Wiki has only weakly-related pages: top hit \"kuro-character-lod-cvars\" (matched 2.6/11 of your query terms, 1.8 of them in its title or tags). Treat them as background, not as an answer; run a web search for the substance, then record its link and create wiki pages.",
  "next_step": "web_search for the substance, then wiki_source_save the URL you used and wiki_mutate create with admission scores (the page body carries the substance; the card stores only the link).",
  "guide_topic": "extraction",
  "total_pages": 47
}
```

第一次（Anima/ComfyUI 提示词）返回 `coverage: "partial"`、`use_wiki: true`、`need_web: true`。
**注意这正是产品想要的行为**：路由器明确要求 `wiki_source_save` + `wiki_mutate`，并且指了 `extraction` playbook。

### 2.2 第 1 轮 step 2–9 —— 上网（1 次 search + 13 次 fetch），一次都没回头

| step | 调用 | 结果 |
|---|---|---|
| 2 | `web_search {"queries":["调月梨音 围栏档案","围栏档案 角色 设定","Anima 模型 ComfyUI 提示词 教程","Anima SDXL 模型 提示词 写法 positive negative"]}` | 正常返回（Sources: 调月莉音_百度百科 …），并留下 4 条 `web/deepseek-search-llm-request`（`model: "deepseek-v4-flash"`） |
| 3 | `web_fetch raw.githubusercontent.com/…SKILL.md`、`…prompt-grammar.md`、`moegirl.uk/调月莉音` | 前两个 `Error: web fetch failed: TypeError: fetch failed`；第三个 HTTP 403 |
| 4 | `web_fetch github.com/AI-KSK/…/blob/main/SKILL.md`、`…prompt-grammar.md` | HTTP 200，正文已取回 |
| 5 | `web_fetch api.github.com/…/references/prompt-grammar.md`、**`wapbaike.baidu.com/item/调月莉音/63870604`** | HTTP 200 |
| 6 | `web_fetch api.github.com/…/SKILL.md`、`huggingface.co/circlestone-labs/Anima/raw/main/README.md` | 200 / fetch failed |
| 7 | `web_fetch …/source-baseline.md`、`…/examples.md`、`huggingface.co/api/models/circlestone-labs/Anima` | 200/200/failed |
| 8 | `web_fetch docs.comfy.org/tutorials/image/anima/anima` | 200 |
| 9 | `ask_user_question`（模型版本 / 场景） | 用户选 `Anima Aesthetic` + `千禧年校园/教室` |

`web_search`/`web_fetch` 全部按预期工作；**fetch 失败的只有 `raw.githubusercontent.com` 与 `huggingface.co` 两个域**（模型随后用 `api.github.com` 与 `github.com/blob` 绕过），不是「工具有变」。

### 2.3 第 1 轮 step 10–11 —— 直接落盘成本地 txt，收工

```
>>> TOOL write {"file_path":"D:\\WORKSPACE\\test_space\\anima_aesthetic_rio_prompts.txt", …}
[text] **先说一句：** 你说的「围栏档案 / 调月梨音」应该是《蔚蓝档案》的**调月莉音**（Tsukatsuki Rio）…
(turn end reason={"kind":"completed"})
```

**第 1 轮共 14 次 web 调用、0 次 wiki 写入，且整轮没有收到任何提醒**——因为 step 1 跑过 `wiki_search`：

> `src/hooks/wiki-nudge.ts:279` `if (WIKI_TOOL_NAMES.includes(exec.name)) watch.wiki = true;`
> `src/hooks/wiki-nudge.ts:261` `if (watch.web === 0 || watch.wiki) return downstream; // nothing to say`

step 10 的 reasoning 里有明确的「想过然后否掉」：

> `Wiki: should I persist knowledge? Project memory rule: "不要主动写 dsh-wiki". So no wiki write.`

依据是 `D:\WORKSPACE\test_space\.agent\MEMORY.md:30`：

> `- 不要主动写 dsh-wiki，被否过的内容别重提；可复用知识只写本文件，条目精炼。`

### 2.4 第 2 轮 —— 提醒第一次真正送达（逐字）

`user/message seq=106 id=647b754c-9106-4279-a0f5-7bd5036fb5fd`：

```json
{ "source": { "kind": "plugin:dsh-llm-wiki", "form": "notice", "summary": "wiki-first reminder" },
  "surfaceOp": "append" }
```

正文逐字：

> `[dsh-llm-wiki] This turn made 2 web call(s) and never touched the wiki (the wiki has 20 page(s) on record).`

（第 8 轮 step 1 还有一条完全相同的提醒，`user/message seq=329 id=40c476f0-3191-444c-ac16-c5f6efb4dc42`。）

送达时机与内容都对：第 2 轮 step 1 恰好是 1 次 `web_fetch` + 1 次 `web_search`（= 2 web calls）。

### 2.5 第 2 轮 step 2 —— 模型读懂了提醒，然后**只照前半句做**

>`The reminder says to run wiki_search on what I learned. I learned: Anima prompt guide exists at sceneworks, HF model card, character tag question. Wiki has 20 pages and previously showed no coverage on Anima. Per project memory: "不要主动写 dsh-wiki，被否过的内容别重提；可复用知识只写本文件". So I should not write wiki. But the reminder asks to search first. A quick wiki_search is cheap and complies. Then answer.`
>
> 动作：`>>> TOOL wiki_search {"query":"Anima 模型 Danbooru 角色标签 提示词指南"}` + `web_fetch api.github.com/…/prompt-guides/anima.md`

也就是说它把提醒解读成「搜一下就算合规」，写入被项目记忆明确否掉。第 2 轮 step 5 的 reasoning 把这件事写得更直白：

> `Wiki: per project memory, don't write to wiki proactively. Skip silently. The reminder asked to search (done) and write if durable — but user preference overrides: 不主动写 wiki. Answer last.`

### 2.6 整会话汇总（10 轮）

`wiki_search 5 · web_search 4 · web_fetch 20 · wiki_source_save 0 · wiki_mutate 0 · wiki_review 0`

第 2 轮 step 1 的 reasoning 还有一句解释了「为什么不再搜 wiki」：

> `先 wiki 搜？可能没必要，wiki 覆盖低。但规则说 wiki-first；这是同一个知识领域之前搜索过。可以再搜一次 wiki 快速？之前已确定 low coverage。跳过，直接 web。`

→ 这是个副产品缺陷：**路由器自己给出的 `coverage: low` 被模型当成「以后同类问题不用再搜 wiki」的理由**，而路由器的语义本来是「wiki 只是背景，正文去 web 拿，然后写回」。

---

## 3. 旁证 A：`session-45172f3d`（E:\ComfyUI，贴图 + 调月梨音）

时间 `2026-11-20T17:50Z`，5 轮，19 次工具调用：`wiki_search 1, read_image 1, grep 1, glob 1, read 2, pwsh 13`，**web 0 次**（`webTurns: []`）。

- step 1：`wiki_search {"query":"蔚蓝档案 调月梨音 調月リオ 外观 黑发 红瞳 设定"}` → `coverage: "low"`、`use_wiki: false`、`need_web: true`，`advice` 指向 `self-distillation-agentic-rl-benchmark`（"matched 3/20.6 … none of them a specific term in its title or tags"），`total_pages: 47`，`guide_topic: "extraction"`，`next_step` 与主案同款。
- step 2 reasoning：
  > `Wiki coverage low — the wiki has nothing on Blue Archive characters. The skill says this task usually needs no web. … I'll write the prompt now without web. Should I persist wiki knowledge? The guidance says wiki-first; but creating a character page from a skill task with only my own knowledge isn't a source. Skip. Not needed.`

**两种提醒都不可能出现在这里**：`watch.web === 0`（全程没调用 web 工具），所以 `:261` 永远 `return`。用户看到的「搜了 wiki、上网了、没写」在纯本地任务上会退化成「搜了 wiki、没上网、没写」——**产品连一次提醒都没机会发**。而模型给出的拒绝理由（「我自己的知识不算 source」）在语义上其实是对的：`wiki_source_save` 需要 URL，它手上没有。

---

## 4. 旁证 B：`session-4af768e6`（贴图 + 「后面我将称呼图中人物为调月梨音」，提醒被完全无视）

时间 `2026-11-07T09:18Z`，9 轮。提醒 `user/message seq=137 id=4d564369-5461-4e7d-a293-f02c0e7e9da4`，正文与 §2.4 逐字相同。

- 整个会话 **`wiki_search = 0`**（一次都没搜），7 个 wiki 工具在 header 里都在。
- `nudge.cjs` / `grep 'wiki'` 扫描该会话全部 assistant `reasoning` + `text`：**零处命中**。提醒被折进下一步输入后，模型既没引用、也没顺从、也没解释。
- 它那 2 次 `web_fetch` 都失败（网络不可达），模型自己写道 `Network seems unavailable for external fetches. Fine — local facts are enough.` 然后继续答题。

→ 这个案例证明提醒**不是送达了就有用**：这条消息在 UI 上是可见的（`form: "notice"`），但对下一步的行为没有可观测影响。

---

## 5. 唯一的成功捕获，死在 staging：`session-152e6ca0`

时间 `2026-11-21T07:48Z`，cwd `E:\ComfyUI`，6 轮，工具调用共 5 次：`read_image 1, wiki_search 1, web_search 1, wiki_source_save 1, wiki_mutate 1`（**`wiki_review = 0`**）。这一轮里 `wiki_search` 在 web 之前 → 提醒同样被抑制（`notices = 0`）。

`wiki_source_save`：

```json
{"title":"调月莉音 - 百度百科（調月リオ / Blue Archive 角色条目）",
 "url":"https://baike.baidu.com/item/调月莉音/63870604",
 "why":"MOSS 打标时用于确认蔚蓝档案角色身份与官方设定…"}
```
返回逐字：

```json
{
  "id": "src-20261121-26133060",
  "staged_as": "src-d27dbe5c",
  "staged": true,
  "deduplicated": false,
  "bytes": 206,
  "note": "held for your review; nothing written to the live wiki yet: 1 proposal(s) waiting in staging/ — present them to the user with their reasons, then call wiki_review to promote or discard them (approval: \"staging\") — once approved, reference \"src-20261121-26133060\" in wiki_mutate sources"
}
```

`wiki_mutate`：

```json
{"operations":[{"op":"create","kind":"entity","id":"blue-archive-rio","title":"Blue Archive 角色：调月莉音（調月リオ）",
 "tags":["blue-archive","character","moss-captioning"],"sources":["src-20261121-26133060"],
 "admission":{"reusability":2,"stability":3,"novelty":3,"abstraction":3}, "body":"…"}]}
```
返回里关键片段逐字：

```json
{"index":0,"op":"create","id":"blue-archive-rio","status":"staged","staged":true,"staged_as":"pg-08c3fa89",
 "detail":"CREATE blue-archive-rio \"《Blue Archive 角色：调月莉音（調月リオ）》\" — … · 5 candidate link(s) in graph.suggestions"},
 "pending_total": 2, "index_rebuilt": false,
 "note":"nothing written to the live wiki yet: 2 proposal(s) waiting in staging/ — present them to the user with their reasons, then call wiki_review to promote or discard them (approval: \"staging\")",
 "graph": {"summary":"graph: 53 edge(s) (25 link, 28 source), 2 dangling, 9/47 orphan(s) — 5 candidate link(s) nominated …","stats":{"pages":47,…}}
```

**模型为什么不晋升**（step 2 reasoning，逐字节选）：

> `But the default wiki.approval="staging" — the proposals wait in staging and the user approves via wiki_review. I could wiki_source_save the Baike URL and wiki_mutate create a small entity page "blue-archive-rio" …`
>
> `… I won't push a wiki_review promote without asking — no wait, "wiki_review… 'promote' (default): ask the user once and apply the approved set." That would trigger an approval prompt to the user. The user is in the middle of the captioning task; the extra approval prompt might be fine. Hmm, but I don't want to overcomplicate.`
>
> `Decision: I'll stage the source + page (wiki_source_save + wiki_mutate), and at the end of my reply mention that I staged a wiki page about Rio (design facts), and that they can approve it via the wiki review. Actually, to avoid an unnecessary prompt, I'll just stage and mention. Hmm, but staging without review means it sits there invisibly. Per the plugin docs, a declined or canceled review discards the proposals; leaving them staged is fine.`

对线上 wiki 的只读核对（`2026-11-21T23:20+08:00`）：

- `C:\Users\pc\.dsh\wiki\staging\` 里正好两条，都是这个会话的：`pg-08c3fa89.json`（2449 B，22:47:24）、`src-d27dbe5c.json`（706 B，22:47:07）。
- 递归 grep `C:\Users\pc\.dsh\wiki\**\*.md` 找 `调月|莉音|rio|tsukatsuki`：**零命中**。
- 线上 `index.md` 现有 48 个 md 文件、无 `blue-archive-rio`。

→ 「`staging` 是默认值」+「`wiki_review promote` 会弹审批窗」+「模型不愿在任务中途弹窗」= **唯一正确捕获的知识，停留在一个模型自己都说「sits there invisibly」的地方**。

---

## 6. 定量：全语料捕获率与提醒的实际效力

出处：`scratch/case-forensics/survey3.cjs` / `turns.cjs`（原始输出 `survey3.txt`、`turns.txt`）。

**总盘（160 个会话）**

| 集合 | 会话数 | 有 web 轮的会话 | 含 web 工具的轮次 | 随后发生写入的轮次 | 捕获率 |
|---|---|---|---|---|---|
| 全部 | 160 | 48 | 71 | 29 | **40.8%** |
| 插件活跃（header 里出现 `wiki_search`） | 107 | 39 | **58** | 29 | **50.0%** |
| 插件不活跃 | 53 | — | 13 | 0 | 0% |

**提醒的效力（只看 wiki-active 的 58 个 web 轮）**

| 条件 | 轮数 | 其中捕获 | 捕获率 |
|---|---|---|---|
| 同一轮内收到提醒 | 29 | 14 | **48.3%** |
| 同一轮内没有提醒 | 29 | 15 | **51.7%** |
| 本轮 web 之前就跑过任意 wiki 工具（提醒被结构性抑制） | 23 | 14 | 60.9% |

**29 个未捕获的 web 轮**：9 个属于「web 前已用过 wiki 工具 → 提醒不可能发」；20 个「提醒在首次 web 调用之后确实送达了，仍未写」。

**提醒总量**：全语料 **22 个会话**收到过至少 1 条插件提醒，共 **30 条**（`source.kind` 判定，见 §7）。其中 21 个是 wiki-active，11 个随后写了 wiki。
另一口径：字符串 `wiki-first reminder` 在 37 个会话的原始文本里出现过——**不可用**，因为插件自己的开发会话读过 `src/hooks/wiki-nudge.ts` 与测试文件，字符串是被工具结果带进 transcript 的。

**角色/图片类任务（`--E-ComfyUI--`、`--D-WORKSPACE-test_space--` 的贴图轮）捕获率 ≈ 0**：`45172f3d`、`a5e44369`、`4af768e6`、`e16b2933`（71 次工具调用、零 wiki 零 web）全部 0 次写入。

---

## 7. 提醒到底有没有出现？—— 判定方法与逐条证据

- 真实投递形态：`user/message`（或 `agent/inbox/spliced` 的 `inserted[]`）里 **`source.kind === "plugin:dsh-llm-wiki"`**，`form: "notice"`，`summary: "wiki-first reminder"`，`surfaceOp: "append"`。**不是** `agent/inbox/spliced` 的普通 user splice（那个 `source.kind` 是 `"user"`，带 `rpcId`）。
- 早期脚本只扫 `agent/inbox/spliced` 里的 `plugin:dsh-llm-wiki`，命中 2 条；补上 `user/message` 后为 **22 个会话 / 30 条**。BRIEF 里「只有 2 条提醒」是脚本缺陷，别再引用。
- 两条提醒文案至今只见过一种（页数是投递当时的实时值）：

  > `[dsh-llm-wiki] This turn made N web call(s) and never touched the wiki (the wiki has M page(s) on record).`

  其中 `N` 是该轮**已发生**的 web 调用数（主案两次都是 2），`M` 是当时的页数（主案 `20`，而 `152e6ca0` 同日的 mutate 结果显示 `stats.pages = 47`——两句话不矛盾，是时间差，但说明**这句话里的页数会随时间漂移**）。

---

## 8. 会话里关于版本/配置能读到什么（以及读不到什么）

- **读不到插件版本**：transcript 里没有任何 loader/plugin 装载记录（记录类型只有 `session`、`permission/preset`、`sandbox/mode`、`approval/policy`、`turn/*`、`step/*`、`system/message`、`user/message`、`assistant/message`、`tool/call`、`tool/result`、`request/header`、`job/*`、`plugin:translator/*`、`session/title*`）。插件是否在跑只能从两处推：`request/header.header.tools[]` 里有没有 7 个 `wiki_*`，以及有没有那条 `plugin:dsh-llm-wiki` 通知。
- 会话内 `approval/policy = "ask"`（四个焦点会话一致），`sandbox/mode = "workspace-write"`，会话格式 v4。
- 当前 profile：`C:\Users\pc\.dsh\profiles\desktop\node_modules\dsh-llm-wiki\package.json` → `0.4.0`；仓库 `package.json` → `0.4.0`。
- **配置全是默认值**：`C:\Users\pc\.dsh\profiles\desktop\` 下没有 `settings.yaml`，`cordis.patch.yml`（103 行）里没有任何 `wiki:` 配置项 → 插件跑默认（`nudge: next-step`、`approval: "staging"`、`linkSuggest: true`、`wikiLinkEdges: false` …）。注意 `cordis.patch.yml:97-98` 现在把 `project-memory` 插件 `disabled: true` 了，所以那条「不要主动写 dsh-wiki」的项目记忆**今后不会再被注入**（但历史会话里它确实生效过，见 §2.3）。

---

## 9. 这里证明了什么 / 没证明什么

**证明（有逐字引文）**

1. 提醒机制本身工作：事件、折叠时机、文案、去重（每轮一条）都对，22 个会话 / 30 条真实投递。
2. 提醒效力在统计上等于零（48.3% vs 51.7%），且**在最该提醒的形态上被代码主动关掉**（`wiki-nudge.ts:55,261,279`）。
3. 有明确「想过 → 否掉」的推理链：项目记忆里的用户明令（`test_space\.agent\MEMORY.md:30`）压过插件提示与提醒。
4. 有明确「想过 → 懒掉」的推理链：为避免弹审批窗而跳过 `wiki_review`，导致唯一成功的捕获永久滞留 `staging/`。
5. 工具链没坏：`wiki_search` 返回结构完整、`web_search`/`web_fetch` 正常取回、`wiki_source_save`/`wiki_mutate` 正常 stage。用户猜测的「搜索 API 变了」在语料里没有支撑（4 次 fetch 失败全部是域级网络失败，其中 3 个换 URL 后成功）。
6. **路由器语义反被当成放弃理由**：`coverage: low` / `use_wiki: false` 被模型读成「以后别搜 wiki」，而不是「正文去 web 拿完写回」。

**没证明**

- 不能断言提醒对**人**无效：UI 上提醒是可见的，用户没点「批准」也可能只是没注意。
- 未测「把 wiki 工具从抑制集合里去掉」的因果效用——那是修复方案，不在取证范围。
- 68 个 wiki-active 会话全程没有 web 轮（107 − 39），本报告未逐个归因（多为纯本地读写任务，提醒结构上不可能触发）。
- `staging` 的代价只有 1 个样本（`152e6ca0`），不足以量化「多少知识因此丢失」。

---

## 10. BRIEF 候选表更正（BRIEF 的数字是错的）

BRIEF 用「工具名字符串出现次数」统计，而 `request/header.header.tools[]` 每次请求都会把 7 个 wiki 工具的 schema 全文发一遍，于是数字被放大一个量级。按真实 `tool/call` 记录：

| 会话 | BRIEF 声称 | 实际（`tool/call` ∪ assistant `tool-call`，按 callId 去重） |
|---|---|---|
| `152e6ca0` | `wiki_search 26` / `wiki_mutate 40` | **5 次调用**：`read_image 1, wiki_search 1, web_search 1, wiki_source_save 1, wiki_mutate 1` |
| `a5e44369` | — | `wiki_search 5, web_search 4, web_fetch 20, 写入 0` |
| `45172f3d` | `web` 有值 | **web 0 次**（`wiki_search 1, read_image 1, grep 1, glob 1, read 2, pwsh 13`） |

---

## 11. 复现方法

```
cd D:\WORKSPACE\dsh-llm-wiki-plugin
node scratch/case-forensics/survey3.cjs --json scratch/case-forensics/survey3.json   # 全语料捕获率/提醒计数
node scratch/case-forensics/turns.cjs                                                # 逐 web 轮：抑制/提醒/捕获
node scratch/case-forensics/reason.cjs <session-dir> --turn 2                        # 某一轮的全部 reasoning
node scratch/case-forensics/ctxgrep.cjs <session-dir> "wiki_source_save|staging" --win 420
node scratch/case-forensics/verdicts.cjs <session-dir> --tail 400                    # wiki_* 调用的路由器裁决
node scratch/case-forensics/nudge.cjs <session-dir>                                  # 提醒逐字 + 提到 wiki 的推理
```
