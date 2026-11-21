# DSH-Wiki 0.5 迭代计划：从「提醒模型写」到「捕获债务驱动」

> 状态：**草案，等待你批准后开工**。本文所有结论都来自 6 份实证报告
> （`scratch/reports/*.md`，共 ~1600 行，全部标了 `path:line` 或逐字引用）。
> 规划时的宿主：**DSH 0.2.2-rc.5**，插件 0.4.0（profile 里的副本与仓库 `lib/` 逐字节一致）。

---

## 0. TL;DR

你的直觉对了一半：**不是 DeepSeek 的联网检索 API / web 工具坏了**，`web_search`
和 `web_fetch` 的 schema、描述、`tools/result` 投递方式在 0.2.2-rc.5 上全部照旧
（60 个会话、392 次真实调用，全部是 `{queries:[…]}` / `{url:…}`，且都不 `concludesTurn`）。
真正坏掉的是**插件自己的捕获闭环**，而且坏在四个彼此独立的地方：

| # | 失效点 | 一句话 | 证据 |
|---|---|---|---|
| 1 | **触发条件反了** | 最该被提醒的姿势（先 `wiki_search` → coverage 低 → 上网）恰恰是唯一被抑制的姿势 | `src/hooks/wiki-nudge.ts:261` + `:279`；回放 23/23 这种轮次全程静默 |
| 2 | **提醒没有效力** | 收到提醒的轮次捕获率 48.3%，没收到 51.7% —— 提醒的边际效用 ≈ 0（略负） | 160 会话 / 71 个上网轮次 / 29 次捕获 (40.8%) |
| 3 | **捕获是全网关最贵的一次调用** | `wiki_mutate create` 要 7 个必填（含 4 个自评分）、~1.4KB 参数、回读 3.4KB；harness 里最便宜的捕获只要 1 个字段 | `src/tools/wiki-tools.ts:648-660`；`todo_write` 1 字段 |
| 4 | **写进去了也等于没写** | 默认 `approval: staging` + 模型不愿弹审批 ⇒ 唯一成功的捕获至今躺在 `staging/`，线上 wiki 对 `调月|莉音|rio` **零命中** | `session-152e6ca0`；`~/.dsh/wiki/staging/*.json` |

一句话概括现状：**这个插件只有"读"是可靠的，"写"全靠模型自愿、且没有任何一条路径
能让"写"变成廉价动作或结构性义务。** 于是它只能在"模型主动想起来"的时候有价值——
而那正是它最没价值的时候。

---

## 1. 六份调查的实证结论

### 1.1 案子复盘（`case-forensics.md`）

真实轮次里发生了什么（`--E-ComfyUI--/session-152e6ca0`、`test_space/session-a5e44369`）：

- 模型先 `wiki_search`，得到 `coverage: "low"`, `need_web: true`, 以及
  `next_step: "web_search for the substance, then wiki_source_save the URL you used and wiki_mutate create with admission scores…"`。
  **路由器的指令完全正确，模型也读到了，然后没有执行。**
- 之后 8–21 次 web 调用，**同轮零提醒**——因为 D1 的抑制条件。
- 唯一一次真的捕获了（152e6ca0）：3 次 wiki 调用、1820B 参数、**回读 10365B**，
  产出的两条 proposal 是**合法的**（`accept:true`、引用可解析），22 分钟后仍在
  `staging/`；模型自己的理由是逐字的：
  「staging without review means it sits there invisibly. … leaving them staged is fine.」
- 下一轮再搜同一角色：`coverage:"low"`, `need_web:true`，路由器把模型**又派去重爬一遍**。
  检索层对 `staging/` 完全无感知。

还有一个必须知道的**治理层事实**：`D:\WORKSPACE\test_space\.agent\MEMORY.md:30` 里
写着「不要主动写 dsh-wiki，被否过的内容别重提」。模型的推理逐字：

> Per project memory: "不要主动写 dsh-wiki"… So I should not write wiki. But the reminder
> asks to search first. A quick wiki_search is cheap and complies. Then answer.

也就是说：提醒送达了、被读了、被"用一次 wiki_search"给**兑付掉**了。这是提醒文案自身
的漏洞（它让模型用"再搜一次"履约），也是插件缺少"用户明令禁止时闭嘴"这个概念。

### 1.2 提醒机制的代码审计（`nudge-audit.md`）

12 条缺陷，按解释力排序的前 6 条：

- **D1** `if (watch.web === 0 || watch.wiki) return downstream;` —— 任一 `wiki_*` 调用
  （包括一次空手而归的 `wiki_search`，甚至 `wiki_guide`/`wiki_lint`）都把本轮标记为
  "已经用过 wiki"。而常驻提示词恰恰命令模型第一步就调 `wiki_search`。
  **执行正确动作 = 解除执法**。
- **D2** 子代理被 `WeakSet` 排除，而它才是真正读了网页的那个 agent。
- **D3** 一次提醒投在"第一个 post-web 的 pre-step"，30 条里有 13 条在还有 36 次 web
  调用时就被花掉了（信息量最低的时刻）。
- **D4** `renderNudge` 530 字符/6 行：点名"去做一次搜索"（给了逃逸口）、不含 query/URL/
  页面 id、用 3 行讲 staging 机制、结尾还说"skip it silently"。
- **D5** 工具名硬编码 `['web_search','web_fetch']`；本机实际在用 `mcp__chrome__*` 浏览，
  完全不可见。
- **D6** `tools/result` 手上就有 `result.value`（`wiki_search` 的 verdict、web 的
  `url/title/snippet`），代码全丢了，只数了个次数。所以它分不清"coverage high，上网核对"
  （无债务）和"coverage none，上网取知识"（有债务）。

### 1.3 写入路径的成本（`write-path-audit.md`）

| 路径 | 到"线上生效"的调用数 | 模型要写的参数 | 必须自己发明 | 回读 |
|---|---|---|---|---|
| `wiki_source_save` 最小 | 1 + review + 人工 | 39 B | title | 432 B |
| `wiki_mutate` create 最小可接受 | 1 + review + 人工 | 200 B | title/body/4 个评分 | ≥1245 B |
| `wiki_mutate` create 像样的页 | 1 + review + 人工 | ~1455 B | 8+ 字段 | 3461 B |
| **一条线上页面的地板** | **2 写 + 1 review + 人工批准** | ~345 B | ≥8 字段 | ≥3900 B |

附带三个"踩了就废"的坑（都实测过）：

- 诚实评分 `{2,1,2,1}` 被拒：`average 1.50 below threshold 1.75`。
- `create` 不带 body 能进 staging（`(empty body)`），**人工批准之后**在 promote 阶段
  报 `body is required`，proposal 已被消费。
- 伪造的 source id 能过（`dangling:0, findings:[]`），因为 source 引用只查格式。

### 1.4 检索与别名（`retrieval-audit.md`）

- **检索不是这次失败的原因**：失败查询给出的 verdict 是对的（过滤掉噪音后）。
- 但**跨语言/别名召回是零**：分词是 ASCII 词 + CJK 单字/双字，无折叠。
  页面标题写成 `tsukatsuki-rio` 时，查询 `调月梨音`/`蔚蓝档案`/`調月リオン` **全部 MISS**；
  中日文互查只有一个 `月` 字重叠（score 1.6）。
- 补救很便宜：**把 `aliases:` 折进 tags 分支 → 三种文字都能召回（0 结果字节成本）**；
  再把 `id` 本身纳入打分，`tsukatsuki-rio` 从 MISS 变 high/8。
- 噪音：`角色 设定` → `high`（误命中鸣潮 cvar 页）；`不存在的东西` → `partial 4.8`
  （跨词双字垃圾 bigram）。
- 成本：每次 `wiki_search` 恒定 ~1.4–1.7k tokens，`limit×163`；`coverage:none` 也照样发
  8 条垃圾（1519 tok，其中 1411 是纯浪费）；`limit:3` 只要 631 tok。

### 1.5 同类机制怎么做的（`analog-audit.md`）

- harness 里**没有**内置记忆包——Project Memory 完全是外部插件；harness 只提供缝。
- 调得最好的提醒是 `dsh-repeat-tool-reminder`：挂在 **`tools/post-execute`**，把
  `additionalContexts` 直接塞回**造成问题的那次工具结果**里（同一步、不额外花步数），
  两级升级（温柔 → 点名证据），真实用户消息一到就复位。
- harness 里唯二"不靠模型自愿"的捕获是**机制触发的辅助调用**：compaction 用固定 8 段
  模板回放对话；session-title 用固定句式。**它们是辅助调用，不是更长的说教。**
- 捕获门槛对照：`todo_write` 1 个必填、`create_goal` 1 个、`project_memory_write` 2 个；
  `wiki_mutate create` **7 个**——全 harness 最贵，且唯一要求模型先给自己打分。
- 结论：**push 单独不够，加码 push 更不是解法**。推荐"同一步、带证据、可升级的
  post-execute 提醒" + "插件侧零模型调用地先把 source card / 草稿摆进 proposal"。

### 1.6 宿主契约（`host-contract-audit.md`）

- 宿主 **0.2.2-rc.5**（`@deepseek-ai/dsh-app-boot/package.json`；`runtime.json` 的
  `desktopVersion 0.2.2-rc.1` 是安装器编号，会滞后）。`engines.dsh: ">=0.2.1-rc.2"` 无上界
  ⇒ 正常加载。**profile 副本 == 仓库 `lib/`**（89 个文件内容一致），不存在安装陈旧。
- 生效配置 **全是默认值**（这台机器上根本不存在 `settings.yaml`）：
  `approval: staging`, `nudge: next-step`, `searchLimit 8`, admission 1.75/1。
- web 工具：名字/schema 不变，**新增** `when: ({modelSelection}) => ctx.web.searchReady(...)`
  的逐步门 + 限额 8/4→10/10，搜索下沉到 `ctx.web` provider 注册表。对本机 profile 无影响
  （`haidong` 路由下 search 仍被允许）。
- 插件依赖的全部缝都在：`tools/result`（emit，带 `exec.agent/name/arguments` +
  `result.value/error/concludesTurn/additionalContexts`）、`agent/pre-step`（waterfall，
  `enter.messages` 就是下一步输入，**不延长轮次**——transcript 已证）、`subagent/start`、
  `approval.request`。
- 可诊断性缺陷：hook 触发/抑制**一个字节都不记**，`~/.dsh/logs` 没有一行 `dsh-llm-wiki`，
  `wiki/logs/` 停在 10-26 而 `staging/` 是 11-21 的写。所以"没触发/被抑制/被无视"三者
  在事后完全不可区分——除非解压 session。

---

## 2. 设计立场（0.5 的世界观）

三条不变量（改动必须守住）：

1. **写入路径内不允许有模型调用**（现有红线，继续守）。
2. **没有任何东西绕过人工闸门就上线**（`staging` 语义不变，"未经批准不上线"继续成立）。
3. **提名/建议永不自动写边、自动建页**——除了下面 §3.3 明确引入的 *journal*（取证层，
   不是知识层）与 *proposal 草稿*（进 staging，仍需人批）。

一句话的世界观：**插件不指望模型记得，而是让"记得"变成一次便宜到不必考虑的调用，
并且让"没记得"变成插件自己知道的状态（债务），而不是一个没人观测的沉默。**

---

## 3. 目标架构

### 3.1 核心新概念：捕获债务（Capture Debt）

把"这一轮从 wiki 之外学到了东西，但没写回去"变成一个**插件自己持有的状态**，
每 agent × 每轮一份：

```ts
interface CaptureDebt {
  turn: number;
  /** wiki_search 的结果（读 result.value，不看工具名） */
  queries: Array<{ q: string; coverage: Coverage; topId?: string; ts: number }>;
  /** 外部取得的材料（web_search/web_fetch/浏览器 MCP 的 result.value） */
  material: Array<{ tool: string; url?: string; title?: string; snippet?: string; ts: number }>;
  /** 是否已经有过写入（任何 wiki_source_save / wiki_mutate / wiki_capture） */
  wrote: boolean;
  /** 提醒投放记录（用于每轮去重 / 升级） */
  notices: Array<{ step: number; tier: 'inline' | 'full' }>;
}
```

判定（替代现在的 `watch.wiki`）：

```
有债务  ⇔  wrote === false
        ∧  material.length > 0
        ∧  ( queries 为空                       // 直接上网，没问过 wiki
           ∨ queries.some(c => c.coverage !== 'high') )   // 问过，但 wiki 没覆盖
```

- **读不再清偿债务**：`wiki_search`/`wiki_inspect`/`wiki_guide`/`wiki_lint` 只增加信息，
  不清零 `wrote`。这一条单独就能把回放语料里那 23 个静默轮次全部救回来。
- 债务跟着**读了材料的那个 agent** 走（子代理也包括；父代理通过 `parentSessionId`
  去重，避免父子双响）。
- 债务在轮结束自然消失；跨轮不结转（跨轮的义务由 §3.4 的 journal 承担）。

### 3.2 新的捕获入口：`wiki_capture`（1 次调用，2 个必填）

```ts
wiki_capture({
  subject: string,          // 必填：主题名，如 "调月梨音 (Tsukatsuki Rio)"
  gist: string,             // 必填：你学到的 1-5 句，纯文本
  url?: string,             // 你实际读过的那一页（强烈建议）
  source_title?: string,
  tags?: string[],          // 别名要放这里：跨语言写法、日文名、英文名
  page_id?: string,         // 已有页面 → 追加一段，而不是替换整页
})
```

一次调用做完全部机械劳动（**都是确定性代码，无模型调用**）：

1. `url` 去重 → 得到/创建 source card id；
2. `page_id` 存在 → 读页面、在 `## Summary` 之后**追加** gist（不要求模型重发整页）；
   否则 → 用固定模板建页（`Summary / Details / Sources`，空段写 `(none)`）；
3. `sources: [cardId]` **在同一次 payload 里**写好（引用悬空在结构上不可能发生）；
4. admission：`captureAdmission: 'implicit'`（默认，staging 模式下人工就是过滤器）
   / `'scored'`（保持旧行为）；省掉 4 个自评分；
5. 返回给模型的是**短**回执（目标 ≤220B）：
   `{ captured: [{kind, id, staged:true}], pending_total, live:false, visible_to_search:true }`。

验收数字：**1 次调用、参数 ≤400B、必填 2 个、回读 ≤220B**（现状是 2–3 次调用、
≥345B、≥8 个必填、≥3900B）。

### 3.3 提醒投放：改用「同一步 + 证据 + 两级升级」

| 位置 | 缝 | 内容 | 预算 |
|---|---|---|---|
| 同一步内联 | **`tools/post-execute` waterfall → `additionalContexts`**（harness 自己调好的那处） | 点名刚读到的材料 + 一次调用 | ≤160 字符 |
| 作答前兜底 | `agent/pre-step` waterfall（现有，不延长轮次） | 完整债务摘要 + 调用模板 + "不可复用就忽略" | ≤320 字符，每轮 1 次 |

文案草案（**不含"去做一次搜索"，那种句子会被当逃逸口兑付掉**）：

```
[dsh-llm-wiki] 捕获债务：你搜过「调月梨音」（coverage: none），随后读了 3 个网页，
wiki 里仍然没有这个主题。
一次调用即可归档：wiki_capture({ subject: "调月梨音", gist: "<2-3 句你学到的>", url: "<你实际用的那页>" })
它只进 staging，未经你批准不会上线。若这次的料没有复用价值，直接忽略并作答。
```

升级规则：第一次 web 材料只发 inline 一行；同一轮 ≥3 次材料且仍 `wrote===false` 时，
才发完整版；每轮最多 1 条完整版 + 1 条 inline。

### 3.4 取证层：acquisition journal（恢复蓝图里的 Source Layer）

蓝图画的是「Source Layer 保存原始资料」，实现时被收窄成"只存链接"。结果是：
**模型不写，等于什么都没留下。** 0.5 引入一个**零模型调用**的取证层：

- 位置：`<wiki>/journal/YYYY-MM-DD.jsonl`
- 记录（来自 `tools/result` 的 `result.value`，插件自己写）：
  `{ ts, session, agent, turn, kind: 'query'|'web', q?, url?, title?, snippet?(≤200 字符), used: bool }`
- **只存回执，不存正文**：query、URL、标题、≤200 字符摘要。不破"wiki 不存原始文本"的
  本意（那说的是不要往 pages/sources 里灌全文）。
- `wiki_search` 在 page 覆盖不足时回落到 journal：`coverage: 'evidence'`，命中带
  `unconsumed: true` —— 于是**下个会话不再从零开始**，而是知道"我查过、我读过、但我没炼"。
- `wiki_capture` 成功后把匹配的 journal 记录标 `used`。
- 开关：`journal: true`（默认开）、`journalMaxDays: 90`。

这一层是"插件地位尴尬"的直接解药：**即使模型一次都不写页，wiki 也积累了可检索的
研究足迹**；而足迹被检索到的那一刻，正好是提示它去蒸馏的最好时机。

### 3.5 让 staging 可被看见（第二序失败）

- `wiki_search` 感知 staging：`coverage: 'staged'` + 命中标 `staged:true`
  （**不计入 coverage 高判定**，只做提示），配置 `searchStaged: true`。
- staging 写入进 `logs/`（现在 `staging.put()` 什么都不记，导致"到底审没审过"无据可查）。
- 结果里加一行：`2 proposals 待批（wiki_review action:"promote"）`。

### 3.6 检索质量与成本（顺手修，都是小改）

- `aliases:` 折进 tags 打分分支；页面 `id` 参与打分（跨语言召回从 0 到可用，0 字节成本）。
- 跨词 CJK bigram 噪音闸：bigram 必须至少命中一个页面已有 token 才计分（`不存在的东西`
  的 `在的/的东` 不再造出 `partial 4.8`）。
- `coverage: none` 时实际 `limit` 收到 3（1519 → 631 tok），并在 verdict 里明写
  "no hits worth reading"。
- verdict 词表扩展为 `none | low | partial | high | staged | evidence`。

### 3.7 治理：允许用户明令禁止

- `capturePolicy: 'stage' | 'inline' | 'off'`（默认 `stage`）。
- **拒绝闩锁**：同一会话里模型/用户连续两次拒绝或无视捕获 → 本会话剩余时间静默
  （`refusalLatch: 2`）。这直接对应 `test_space/MEMORY.md:30` 那类用户禁忌：
  插件不能读心，但它可以停止自取其辱。
- 文档明确写：项目级 memory 里的禁止性指令优先于本插件的提醒。

---

## 4. 分阶段实施计划

每个阶段都**自带验收标准**，验收用 §5 的回放器跑，不需要花模型 token。

### P0 · 观测与回放器（半天，先做，后面全靠它）
- 把 `scratch/session-dump.cjs`（多帧 zstd 解码器，本轮踩出来的）提升为
  `scripts/session-read.mjs`；新增 `scripts/replay.mjs`：把录下来的 session 重放成
  工具调用序列，直接喂新的债务状态机，输出 `fire / suppress(reason)` 决策轨迹与汇总指标。
- 落地日志：hook 每次决策都记一行（fire/suppress + reason + debt 快照），
  `~/.dsh/logs` 与 `wiki/logs/` 各一份；新配置 `debug: boolean`。
- 基线快照写进 `test/fixtures/replay-baseline.json`：71 个上网轮、23 个 D1 静默轮、
  29 次捕获。
- **验收**：`node scripts/replay.mjs --all` 打印与报告一致的数字；`test/replay.test.ts`
  用一份小样本 transcript 做 golden 断言。

### P1 · 债务模型替换 nudge 内核（1.5 天，本轮最大改动）
- 新 `src/capture/debt.ts`（状态机 + 判定）、`src/capture/journal.ts`（P5 用，先建骨架）。
- `src/hooks/wiki-nudge.ts` 重写：读 `result.value`、按 §3.1 判定、D1/D2/D3/D5/D7 全修、
  去掉 `watch.wiki`、子代理纳入、按工具定义（`tools.get(name).presentResult().card === 'web'`
  或名字集合 + MCP 前缀）分类而不是硬编码两个名字。
- `WikiNudgeMode` 语义改为 `'debt' | 'off'`（`next-step` 与 `turn-end` 保留为别名）。
- **验收**：回放里 **23/23** 静默轮次变为"恰好 1 条完整提醒"；无债务轮次 **0** 条消息；
  每轮 ≤2 条消息；`test/nudge.test.ts` 全量更新。

### P2 · `wiki_capture`（1.5 天）
- 新工具（建议 `src/tools/wiki-capture.ts`，注册在 `wiki-tools.ts` 同一个 `registerWikiTools` 里，
  共享 store/staging/admission 实例）。
- 模板页、append 语义、source 内联、implicit admission、短回执、`staged` 可见。
- 顺手修三个坑：staging 时校验 apply 阶段要的东西（`body is required` 不许在 promote 时才发现）；
  `logs/` 记 staging；`update` 支持 append（`wiki_capture(page_id)`）。
- **验收**：单测覆盖 create/append/去重/无 url/伪 url；端到端一行脚本演示"1 调用 → 1 card + 1 page
  都在 staging → promote 成功"。参数 ≤400B。

### P3 · 提醒投放与文案（1 天）
- `tools/post-execute` waterfall → `additionalContexts`（inline 一行）。
- 保留 `agent/pre-step` 作兜底（每轮 1 次完整版）。
- 文案按 §3.3；新增字符预算断言（inline ≤160、full ≤320、常驻 `CORE_PROMPT` 仍 ≤1400）。
- **验收**：回放决策轨迹里 inline 落在"材料到达那一步"；`test/prompt-size` 通过。

### P4 · staging 可见性 + 审核闭环（1 天）
- `searchStaged`、`coverage:'staged'`、logs 记账、待批计数行。
- **验收**：把 152e6ca0 的场景重放，第二次搜索得到 `staged` 而不是 `need_web`。

### P5 · acquisition journal（1.5 天）
- 写入（tools/result 钩子）、`coverage:'evidence'` 回落、`used` 标记、保留期清理。
- **验收**：新会话搜 `调月梨音` 在 page 为 none 时拿到 evidence 命中并指向当日 journal 的 URL；
  journal 单条 ≤ ~600B；`wiki_lint` 不因 journal 报错。

### P6 · 检索与成本（1 天）
- aliases / id 打分 / bigram 噪音闸 / 动态 limit / verdict 词表。
- **验收**：新增 `test/retrieval-aliases.test.ts`：三语别名各查询一次全部命中；
  `角色 设定` 不再 `high`；`none` 时结果 ≤ ~700 tok。

### P7 · 治理、兼容、发布（1 天）
- 配置面：`capturePolicy`、`refusalLatch`、`nudgeSubagents`、`searchStaged`、`journal`、
  `captureAdmission`、`debug`；`resolveConfig` 的容错与默认值表和 README 同步。
- `CORE_PROMPT` 重写（把"捕获"提到与"检索"同级，字数仍在 1400 内）；
  `prompts/{router,extraction}.md` 围绕 `wiki_capture` 重写；`prompts/mutation.md` 降级为
  "精修已有页"的按需文档。
- 兼容：`pnpm compat 0.2.2-rc.5`，刷新 `COMPOSED_AGAINST_HOST`；**把 `dsh-tool-web` 纳入
  `scripts/compat/seams.mjs`**（工具名、schema、`concludesTurn`、`when` 门）——这次宿主
  真的动过 web 工具（限额 + `searchReady` 门），而我们此前完全没有看守它。
- 版本 0.5.0：build + typecheck + test + smoke；`lib/` 提交；按既有流程重装进 profile
  （先完全退出 DSH）。README/README.zh-CN 增一节「0.5 为什么变了」，CHANGELOG 记录
  D1–D12 与四个根因。

**总量：约 9–10 个工作日**（其中 P1/P2 可以并行给两个 agent，因为写作用域不重叠：
`src/capture/**` + `src/hooks/**` 与 `src/tools/**` + `src/mutation/**`）。

---

## 5. 验收指标（回放器可测 / 上线后实测）

| 指标 | 现状 | 0.5 目标 | 怎么测 |
|---|---|---|---|
| 债务轮次被提醒覆盖率 | 0/23 (D1 场景) | 23/23 | `scripts/replay.mjs --all` |
| 提醒的边际效力 | 48.3% vs 51.7%（≈0） | 收到提醒的轮次捕获率 ≥ 未收到的 +25pp | 语料对比 + 5 个脚本化场景实跑 |
| 捕获成本 | 2–3 调用 / ≥345B / ≥8 必填 / ≥3.9KB 回读 | 1 调用 / ≤400B / 2 必填 / ≤220B 回读 | 单测断言 |
| 一条线上页面的路径 | 2 写 + 1 review + 人工 | 1 写 + 1 review + 人工 | 端到端脚本 |
| staged → 线上 的转化 | 0%（2 条滞留至今） | 首周 ≥50% | journal 的 `promoted` 计数 |
| 每轮额外 token（无债务） | 0 | 0（严格） | 回放 + 预算测试 |
| 每轮额外 token（有债务） | ~0（因为没触发） | ≤400 | 同上 |
| `wiki_search` 成本 | ~1.4–1.7k tok 恒定 | `none` 时 ≤700 tok | 单测 |
| 跨语言别名召回 | 0/3 | 3/3 | `test/retrieval-aliases.test.ts` |

---

## 6. 风险与取舍（写下来，免得以后反复）

1. **journal 会落盘外部内容**：只存 ≤200 字符摘要 + URL + 标题，默认 90 天保留，
   开关可关。它是取证层，不进 `sources/`、不参与知识层评分。
2. **staging 感知搜索**可能让未审草稿污染检索：`coverage:'staged'` 单独一档、
   **不计入 high 判定**，只在 `none/low` 时作为提示出现。
3. **不要用 `ToolRegistrationOptions.when` 动态开关新工具**：工具集变化会打断 prompt
   prefix 缓存，省下的 schema 字节抵不过缓存失效。统一常驻注册（初始方案，已否决备选）。
4. **提醒必然有成本**：无债务时严格 0 字节是硬约束，靠 §3.1 的判定而不是"小心一点"。
5. **宿主 `when: searchReady` 门**：某些 provider 下 `web_search` 可能整步不可见。
   所以债务不能只认 web 工具——`read`/skill 得到的材料同样该算（P1 里一并做）。
   否则换了模型路由，整个机制会静默失效。
6. **`approval: staging` 是产品选择，不改默认**。但 0.5 保证"可爱地提醒你批"：
   待批计数进搜索结果、进 sidebar、进日志。
7. **不要重新引入 `agent/turn-stopping` / `agent.steer` / `agent.inject`**：
   WIKI-NUDGE-1 已经证明它们会把记账文推成最后一句话。pre-step 与 post-execute 是唯一
   两条不延长轮次的缝。

---

## 7. 明确不做（被否决的方向，留档）

- 自动建边 / 自动提名落盘（会让 orphan 检查失效，孤儿是"这页到不了"的唯一信号）。
- 把 web 全文灌进 `sources/`（体积 + 隐私 + 与"知识层"定位冲突）。
- 强制 `inline` 审批弹窗（模型实测会为了不弹窗而放弃捕获）。
- 写路径里调模型（红线）。
- 继续加长常驻提示词（1400 字符已是硬契约，且证据显示"再说一遍"无效）。
- 用"再做一次 wiki_search"当提醒的履约方式（实测被当逃逸口）。

---

## 8. 现在就能开始的最小子集

如果只想先验证方向、不想一次上 10 天，**P0 → P1 → P2 → P3** 是闭环最小集
（约 4.5 天）：它把"该提醒的没提醒、提醒了也没用、想写太贵"三件事一次性解决，
不动存储格式、不动既有页面的语义，风险集中在插件内部。

回复「开工」我就按 P0 起手；也可以指定只做其中几项，或要求我先出 P1/P2 的详细设计
（含新工具 schema 终稿、债务状态机的状态转移表、回放器的输入输出契约）。

---

## 实施结果（0.5.0）

> 状态：**P0–P7 全部落地，已发版 0.5.0**。本节只写「计划说要做的 / 实际做成什么样 / 差在哪」。
> 面向用户的说明见 [`release-0.5.0.md`](release-0.5.0.md)，证据归档在
> [`audit-0.4/`](audit-0.4/README.md)。回放实测：**147 个会话 / 502 轮 / 76 轮有外部材料 /
> 51 个债务轮 / 22 轮写回 / 静默债务轮 0**；0.4 的旧规则会漏掉其中 **21** 个。

### P0 · 观测与回放器

- **落地**：`scripts/session-read.mjs`（按 RFC 8878 走多帧 zstd，输出时间线）、
  `scripts/replay.mjs`（`pnpm replay`，旗标 `--latch` / `--limit` / `--json` / `--assert` /
  `--verbose`）。回放的**判定核心**没有留在脚本里，而是放进 `src/capture/replay-core.ts`：
  这样它被 `tsc` 检查、被 `test/replay.test.ts`（12 例）单测，脚本只负责读文件和打印。
- **偏差**：计划里的 `test/fixtures/replay-baseline.json` **没有落地**——回放断言改用
  `test/replay.test.ts` 内的合成 transcript 片段（每个片段钉住一种姿势：先搜后爬、无债务、
  已写回、闭麦），全语料的数字由 `pnpm replay` 现场打印。`--all` 旗标也不需要：
  `pnpm replay` 默认就扫全语料。决策日志落在 `src/hooks/wiki-nudge.ts` 的 `log()`，
  仅在 `debug: true` 时走 `logger.info`（不写 `~/.dsh/logs` 第二份：宿主日志已经在那里了）。

### P1 · 债务模型替换 nudge 内核

- **落地**：`src/capture/debt.ts`（纯函数、可注入时钟）+ `src/hooks/wiki-nudge.ts` 重写。
  触发条件改成 `owesCapture`：wiki 没覆盖（任何非 `high` 判定，或压根没探）+ 至少一次外部
  材料 + 没写回；读永不还债，写（含 `wiki_review`）才还债。子代理经 `subagent/start` 归到
  父族，一父一子不重复提醒。工具分类按「名字集合 + 工具定义渲染 `web` 卡片 + `mcp__` 前缀」。
  `WikiNudgeMode` 改为 `'debt' | 'next-step' | 'off'`，`turn-end` 在 schema 层也被接受并归一。
- **偏差（唯一一处与 §6.5 相反）**：计划要求把 `read` / `skill` 拿到的材料也算作外部材料。
  **没有做**：实测这会让几乎每个编码轮次都成立债务，而噪声一旦出现，提醒就被学成「可以忽略」。
  `isMaterialTool` 因此明确排除 `read` / `skill`，理由写在代码注释里。如果有语料证据表明
  「从文件里学到的知识也该回写」，这是第一个该重新评估的决定。

### P2 · `wiki_capture`

- **落地**：`src/tools/wiki-capture.ts`（与另外七个工具同一次 `registerWikiTools` 注册，
  共享 store / staging / admission 实例），配 `src/mutation/mutator.ts` 的
  `AppendOp` / `appendBlock` 与 `src/storage/staging.ts` 的 `validate`。
  必填 2 个（`subject` / `gist`），回执 ≤220B 由 `test/capture.test.ts` 断言。
  §3.2 列出的三个坑一并修掉：**staging 阶段就校验 apply 阶段要的 body**（0.4 是批准之后
  promote 才报 `body is required`，提案已被消费）、`logs/` 记每一行 staging、`update` 支持
  append（append 只对 `wiki_capture` 开放，**不进**模型可见的 `wiki_mutate` schema）。
- **偏差 1（append 的位置）**：计划写「在 `## Summary` 之后追加」。实际实现是
  `appendBlock` 把 gist 作为一条 bullet 接到**正文末尾**：apply 时纯字符串拼接，因此不需要模型
  重发整页、不会重写作者写过的任何一个字、也不会和「staging 到 promote 之间别人改了这页」打架。
  代价是最新那句不在摘要段里——要合并成散文，就 `wiki_inspect` 读一遍再用 `wiki_mutate update`
  精修，而这正好是本来就会读页面的人的工作。
- **偏差 2（计划没预见的 bug）**：staging 队列按 page id 存文件，于是对「同一主题、提案还没批」
  的第二次捕获会**静默覆盖**第一条 gist。修法：新增 `stagedPage()` 读回待审提案，把新 bullet
  追加进去，回执注明 `· appended to the pending proposal`。

### P3 · 提醒投放与文案

- **落地**：`tools/post-execute` waterfall → `additionalContexts`（inline，≤160 字符，贴在
  造成债务的那次工具结果上，同一步、不花步数）；`agent/pre-step` waterfall（full，≤320 字符，
  折进作答那一步的输入，轮次不延长）。`tools/result` 保留为**没有 post-execute 缝的宿主**上的
  兜底观测通道，两条通道按 call id 去重。文案全部在 `debt.ts`，钩子只管运输。
  预算由 `test/capture-debt.test.ts` 断言。
- **偏差**：计划 §3.3 的「同一轮 ≥3 次材料才升级成完整版」**没有落地**——债务一成立就给
  一次完整版（每轮每族一次）。回放里 inline 与 full 的先后并不取决于材料次数，多一条阈值
  只会多一个「这条本可以发却省掉了」的分支；而 0.4 的教训正是省掉的是最该说的那一条。

### P4 · staging 可见性 + 审核闭环

- **落地**：`searchStaged`、`coverage: 'staged'`（只在 live 判定为 `none|low` 时出现，
  最多 3 行，行上 `staged: true` / `status: "staged"`，**永远不参与 `high`**）、
  `pending_total` 与一行 `pending_note`；staging 写入记账进 `logs/`。
- **偏差**：待审行会**并进 `hits`**（带 `staged` 标记），而不是只做一个旁路数组——模型看的是
  同一张表，少一个需要理解的新结构。计划 §5 的「staged → 线上 转化率」指标**没有做成
  journal 计数器**：目前只能从 `logs/` 的 review 行人工统计。

### P5 · acquisition journal

- **落地**：`src/capture/journal.ts`，`<wiki>/journal/YYYY-MM-DD.jsonl`，一天一个文件；
  每轮每次材料工具最多记 2 个 URL，snippet 由 `journalSnippetChars`（200）截断；
  `journalMaxDays`（90）在插件激活时 prune（`src/index.ts`）；`wiki_capture` 把匹配记录标
  `used`，`journal.search()` 只返回未 used 的记录，于是 `coverage: 'evidence'` 不会二次叫卖。
- **偏差**：计划说写入来自 `tools/result` 的 `result.value`；实际在 `tools/post-execute` 的
  材料分类命中那一刻写（同一份 `value`，与 inline 提示共用一次 URL 抽取），因为那次派发里
  已经有解析好的 `{url,title,snippet}`。

### P6 · 检索与成本

- **落地**：`src/retrieval/grep-retriever.ts` 权重 title 4 / tags+aliases 3 / **id 2** /
  body 1，frontmatter `aliases:` 折进 tags 分支（storage + types 同步），CJK 停用词与跨词
  bigram 闸；`src/router/knowledge-router.ts` 的 `high` 要求 **2** 个强命中（不是 1 个），
  `none` 只发 3 条（`NONE_COVERAGE_LIMIT`）。新增 `test/retrieval-aliases.test.ts`（9 例）。
- **实测**：`调月梨音` 从 `none / 0.4` 变成 `high / 13.8`；一个 `none` 桶从 8 条 / 5450 B
  降到 3 条 / 2204 B；`角色 设定` 不再误判 `high`。

### P7 · 治理、兼容、发布

- **落地**：`src/config.ts` 新增 11 个键（`nudge` 的 `debt` 模式、`nudgeInline`、
  `nudgeSubagents`、`refusalLatch`、`capturePolicy`、`captureAdmission`、`searchStaged`、
  `journal`、`journalMaxDays`、`journalSnippetChars`、`debug`），每个都带 schemastery 描述。
  `scripts/compat/seams.mjs` 纳入 `dsh-tool-web`（4 条接缝 + 一条 absences 断言：
  `concludesTurn` 必须继续不在 web 工具 schema 里），`test/compat.test.ts` 把
  **DSH 0.2.2-rc.5** 记为实测宿主；`engines.dsh` 仍是 `>=0.2.1-rc.2`，只有下限、没有上界。
  发布面：两份 README、`CHANGELOG.md`（新建）、`docs/release-0.5.0.md`、
  `docs/audit-0.4/`（六份报告 + BRIEF + 索引，从 `scratch/reports/` 归档）。
- **偏差 1（常驻提示词）**：计划说「把捕获提到与检索同级」。实际是在 1400 字符硬契约下做
  最省的等价改动——`coverage low / none` 那一行的两步骤换成
  `wiki_capture({subject, gist, url})` 一次调用。当前常驻段 **1367/1400 字节**，只剩 33 字节；
  想把捕获再抬高一级，必须先裁掉别的句子。
- **偏差 2（计划没有覆盖的配置交互）**：`capturePolicy` 与 `approval` 的组合。最终决定是
  **`approval: "off"` + `capturePolicy: "stage"` 直接写线上**——一个关掉了审批的 wiki 里没有
  人会去批停车场的提案，把捕获停在 staging 等于丢弃。`capturePolicy: "off"` 仍然一律拒绝。

### 没做的（与 §7 一致，留档）

自动建边、把 web 全文灌进 `sources/`、强制 `inline` 审批、写路径里调模型、继续加长常驻
提示词、用「再做一次 wiki_search」当履约方式——这六条一条都没做。
