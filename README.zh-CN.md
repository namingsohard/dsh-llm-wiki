# DSH-Wiki — DeepSeek Harness 的 Agent 语义记忆插件

[English](README.md) | [简体中文](README.zh-CN.md)

DSH-Wiki 为 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) Agent 提供**长期语义记忆**：一个基于文件系统 + Markdown 的 Wiki，把 Web Search、文档阅读和任务过程中获取的知识沉淀一次、跨会话长期复用。

```
Search → Understand → Abstract → Store → Reuse → Update
```

设计遵循 Andrej Karpathy 的 [“LLM Wiki”](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f) 模式——由 LLM 持续维护一套互链的 Markdown 知识库，而不是每次查询都从原始文档重新推导——并把它落地为带用户审批闸门的 harness 插件。

## 特性

- **两层结构。** *源层*只存出处卡片（标题 + 链接 + 读取时间，**不存正文**）；*Wiki 层*存放蒸馏后的概念与实体，默认位于 `~/.dsh/wiki/`。
- **8 个工具 + 一段精简系统提示词。** `wiki_search`、`wiki_inspect`、`wiki_capture`、`wiki_source_save`、`wiki_mutate`、`wiki_review`、`wiki_lint`、`wiki_guide`。
- **写入闸门。** 默认 `approval: staging`：每条提案带着渲染好的摘要落到 `<wiki>/staging/`，`wiki_review` 端到你面前，批准之前什么都不生效；没人回答时提案原样留着，只有显式丢弃才会删——另外，侧栏面板自己就能回答这道闸门（勾选 + 「入库 N 条」），专治审批弹窗根本到不了你的会话。在侧栏入库走的是 `wiki_review` 同一条写入路径：建页、建边、来源卡一样不少。
- **准入控制（Admission Controller）。** 每次 `create` 必须对 `reusability / stability / novelty / abstraction` 四维打分，临时性事实在提案阶段就被拒绝——Wiki 不会退化成流水账。`wiki_capture` 不再要求模型给自己打分：它从手上的证据推导这四项（`captureAdmission: implicit`），但准入控制照旧对结果生效。
- **增量变更。** `create / update / merge / link / deprecate` 最小改动；merge 留下重定向桩页；永不删除。
- **自治维护的链接图。** 页面是节点，frontmatter 里的 `links:` 就是边——边永远即时派生、不单独存储。每次写入都会回报它对 Wiki 形态的影响：这批改动造成的悬空边、全库计数（边数 / 悬空 / 孤儿 / 孤立）、只针对这批页面的同款 lint，以及为这些页面**提名**的候选链接。插件只提名，边由你写。
- **Knowledge Router。** 确定性的覆盖度判定（`none / low / partial / high`，另有两个附注值 `staged` 与 `evidence`），每条命中附匹配证据：覆盖到就复用 wiki，没覆盖到就去联网——而答案是「有待审提案」或「日志里早就有这条材料」时，动作分别是**去批准**和**去写出来**。
- **捕获债务 + 一条知道要什么的提醒。** 一轮里从 wiki 之外拿到了材料、wiki 又没覆盖到、而且什么都没写回去——这样的轮次会在**造成它的那次工具结果**上收到一句短提示，并在组织回答之前再收到一条完整提醒。轮次从不被延长，两条提醒都只点名一个调用：`wiki_capture`。连续两次被无视后，本会话内插件闭嘴。
- **获取日志（acquisition journal）。** Agent 真正读过的每个链接都会留一张回执（URL、标题、≤200 字符的摘录，保留 90 天），哪怕它什么都没写下来——于是下一次会话知道这个题目被查过，能把 `coverage: evidence` 变成一页，而不是重爬一遍。
- **侧栏浏览器。** 宿主带 Web 界面时，右侧 Sidebar 出现「Wiki 记忆库」tab（目录树、Markdown 阅读、带勾选框的待审提案——可批量入库或丢弃，以及每页的链接图）。
- **近乎零运行时依赖**（只有设置 schema 用的 schemastery）；检索是支持中日韩分词的关键词搜索，可替换为 BM25/Embedding 而不动工具契约。

## 安装

DSH 从不构建插件：它直接加载 `package.json` 声明的构建产物（`main: ./lib/index.js`）。本仓库提交 `lib/`，以下任何一种方式都无需本地构建。

**DSH Desktop（GUI）：** 设置 → 插件 → 添加 `github:namingsohard/dsh-llm-wiki`（追加 `#<tag>` 可锁定版本）。离线场景在检出的仓库里 `pnpm pack`，选择生成的 `dsh-llm-wiki-<version>.tgz`。重启 DSH Desktop。

**CLI profile**（`dsh web`、`headless` 等）：

```powershell
dsh plugin --profile web add 'github:namingsohard/dsh-llm-wiki'
dsh --profile web --dump-config | Select-String wiki -Context 1,2
```

看到 `# == dsh-llm-wiki` 层中的 `- id: wiki` 即安装成功，然后重启应用。

**验证：** 新建会话提问 *“Wiki 里关于 X 有什么知识？”*。安装成功的表现是 Agent 调用 `wiki_search` 并在全新 Wiki 上返回 `coverage: none`；首次启动后 `~/.dsh/wiki` 下会出现骨架（`index.md`、`concepts/` 等）。

### 更新

DSH 的插件页只对三种安装形态提供「更新」：安装包自带官方目录的、从 npm 注册表安装的，以及**固定到某个 commit 的 Git 依赖**。本插件用第三种，且不需要发布到 npm——仓库里自带格式 1 的插件市场索引 [`market/index.json`](market/index.json)，其中每个版本都指向提供它的那个 commit。

一次性设置，之后每次发版都只是点一下：

1. 设置 → 插件：启用「插件市场」（`@deepseek-ai/dsh-plugin-market-bundle`，随附 profile 默认不启用）。
2. 在市场索引设置里加入：`git+https://github.com/namingsohard/dsh-llm-wiki.git?path=market/index.json&ref=main`
3. 把当前这份「分支依赖」的安装固定到某个 commit：在插件页卸载后从市场重新安装（市场用 `git+…#<commit>` 安装），或一条命令
   `dsh plugin --profile desktop add 'git+https://github.com/namingsohard/dsh-llm-wiki.git#<commit>'`

之后市场里会出现新版本条目与「更新」按钮，点一下即原地替换（宿主走移除—安装—回滚路径，新版本加载失败会回滚）。细节与生成脚本见 [docs/market-index.md](docs/market-index.md)。

## 宿主兼容性

本插件对宿主提出的兼容性主张只有一个 range：**`engines.dsh: ">=0.2.1-rc.2"`**。决定一个 bundle 到底会不会被加载的是 `dsh-app-boot`，而从 0.2.1-rc.1 起这个字段单独定夺——执行的是 `semver.satisfies(宿主版本, range, { includePrerelease: true })`，预发布版本正常参与比较——`peerDependencies` 如今只为安装器携带同一份字符串。只要不满足，整个 bundle 就被跳过：宿主日志里一行 `Plugin dsh-llm-wiki@… is incompatible with dsh …: requirements {…}`，插件条目被置为 disabled，而“工具凭空消失”这件事再没有别的线索。低于下限的宿主（下表里的 0.1.5 → 0.2.1-rc.1 那条线）是被有意跳过的；逐个列举过它们的 0.3.1 及更早版本仍会在那些宿主上加载。

一个只有下限、没有上限的 range 是一次下注：此后发布的每一个宿主，都只凭一次比较就被放行。这正是刻意做出的取舍——一次宿主更新理应零成本——而下面四件事让它不至于变成耸耸肩：

- **下限是一个真正装配运行过的宿主，不是猜测。** 构建产物曾被装配进 `0.2.1-rc.1` 与 `0.2.1-rc.2` 的官方包（当时上线的工具全部注册并被宿主执行、提示词段与 runtime-context 快照完成装配、提醒折叠进下一步），本插件读取的 28 处宿主声明也逐行比对过——下表是那次排查的记录，而不是门槛本身。
- **`pnpm compat <版本>` 就是每次宿主更新的全部动作。** 它会拉取新宿主的官方包，然后回答四件事：这个 range 是否覆盖该宿主；**那个宿主自己发布的准入门**（从其 bundle 里原样切出来）拿真实 manifest 跑出来是什么结论、这段门槛代码自身有没有变动；本插件所读的那些包里究竟哪些文件真的改了（版本号字段、内嵌 commit 号这类发布噪声单列）；以及每一处接缝声明是否仍与上一个宿主逐字节一致。退出码 0 就是无事可做，否则逐条列出结论。
- **这个 range 不会不小心变宽。** `test/compat.test.ts` 钉死了那串字符，断言它仍然覆盖下限之上每一个实测宿主、在下限之下止步，并且**没有**上界——于是加或减一个上界永远是一次显式可见的修改。只允许对精确版本设界：`*`、`>=x` 之类会被解析成“所有宿主”，那是唯一可能把本插件装到跑不起来的宿主上的拼写。
- **没验证过的宿主会在日志里说一声。** 没有上界就意味着新宿主被静默放行，这本是设计意图；于是 `src/host-compat.ts` 会去问宿主自己是哪个版本（先问它的 `pluginPackages` 服务，再退到任一 `@deepseek-ai/dsh-*` 同版本包的 manifest——绝不采信落在本插件自己根目录之下的副本，那是被钉死的 devDependency），若答案不是下限所依据的那次发布，就在激活时写下一行日志，并指名能给出结论的命令。每一步失败都退化成沉默，而沉默就等于“按兼容处理”：一行备忘绝不允许拦住插件启动。

| 宿主线 | 版本 | 说明 |
| --- | --- | --- |
| 0.1.5-rc.1 → 0.1.6-alpha.2 | rc.1、rc.2、rc.3、alpha.1、alpha.2 | 会话格式 **v3** |
| 0.1.7-alpha.1 → 0.1.7-rc.2 | alpha.1、alpha.2、rc.1、rc.2 | 会话格式 **v4** |
| 0.2.0-rc.1 → 0.2.1-alpha.1 | rc.1、rc.2、alpha.1 | 会话格式 **v4**；触点零变化——准入门、事件表、seat 与 0.1.7-rc.2 逐字节一致 |
| 0.2.1-rc.1 → 0.2.1-rc.2 | rc.1、rc.2 | 会话格式 **v4**；两版官方产物逐个触点复核（二者只差版本号字符串），准入门新增一条规则——见下 |
| 0.2.1-rc.3 | rc.3 | 第一个只靠 range 就覆盖到的宿主：`pnpm compat` 报门槛代码逐字节相同、28/28 触点仍然一致，于是什么都没改——右侧边栏 guide 的那次重构动的文件，本插件一处都不读 |
| 0.2.2-rc.5 | rc.5 | 当前桌面宿主；触点复核通过，并把 `dsh-tool-web` 纳入看守（它的 schema 必须继续**不**结束回合），会话格式仍是 **v4** |

0.1.7 对这样一个插件改了什么，代码又是怎么应对的（在 0.2.x 上依旧成立）：

- **会话格式 v4** 废弃了 `{ kind: 'plugin', plugin: <name> }` 这种消息来源：以它落盘会被拒绝（*format v4 message requires a producer-owned source kind*），而 v3→v4 迁移会把未知生产者的旧记录改写成 `plugin:<name>`。因此提醒消息的来源签名为 `plugin:dsh-llm-wiki`——在 v4 上合法，在 v3 上同样合法（v3 只要求 `kind` 是非空字符串），并且与它自己的 v4 之前记录迁移后的结果完全一致。
- **观测从 waterfall 上撤下。** 回合计数器改为挂在 `tools/result`（对已冻结终态的 emit，监听器抛错由宿主自行兜住）而不是 `tools/post-execute`，一个 wiki 观测者再也不可能挡在工具决策的链路上。折叠 `agent/pre-step` 决策时用展开而非重建，晚于本插件出现的新字段能够原样穿过。*0.5 有意回头用了这条缝*：捕获债务提醒重新在 `tools/post-execute` 上观测，因为它是仅有的两条「加内容但不延长轮次」的缝之一——提示必须贴在造成债务的那一次工具结果上。`tools/result` 则保留为没有 post-execute 缝的宿主上的兜底观测通道。

0.2.1-rc.1 改了什么，本插件又是怎么应对的：

- **准入门认识了 `engines.dsh`。** `evaluatePluginCompatibility` 从此让插件自己的 `engines.dsh` 范围单独定夺，并且完全忽略 `peerDependencies`；不匹配的诊断也把 `peerDependencies` 改称 `requirements`。本插件走的就是这条路（见上），把那串字符钉在 `test/compat.test.ts` 里，并用 `pnpm compat` 保证它不失信。值得说清的是这个 range **刻意没有**写成什么：`^0.2.1-rc.2` 会脱糖成 `>=0.2.1-rc.2 <0.3.0-0`，等于把一个谁都没写下来的上界塞进 manifest，并会在 `0.3.0` 的预发布版本上悄悄跳过插件；而手写的 `<0.3.0` 又会放进所有 `0.3.0` 预发布版本，因为 `includePrerelease: true` 关掉了那道默认的预发布限制。这两个坑在字符串上都看不出来，所以拼法是被钉住的，而不是临场发挥。
- **宿主重指向了自己的依赖**：cordis `~4.0.5`、Schemastery `3.18.5`，都已被本插件的 `^4.0.2` 与 `^3.18.4` 容纳，profile 里依旧各只有一份。

其余触点——`defineTool`、`user-approval` 的请求形态、`agent/pre-step`、`webServer.register`、`ctx.get('connection', false).requestRejection`、右侧边栏标签页的 seat 与客户端 manifest——在整个区间内声明一致。0.2.1-rc 这条线不只是照着产物读过声明：已构建的插件被装配进 `0.2.1-rc.1` 与 `0.2.1-rc.2` 的官方包里跑过，当时上线的每个工具都注册并被宿主执行、提示词段与 runtime-context 快照都完成装配、`tools/result` → `agent/pre-step` 的提醒照常带上 `plugin:dsh-llm-wiki` 落进下一步。manifest 与这份契约一旦脱节，`test/compat.test.ts` 就会失败。要把主张往前扩，先跑 `pnpm compat <版本>` 看清动了什么，再改一处常量（`HOST_RANGE`，并同步进 `engines.dsh`）——而不是每个发布改一次清单。

## 配置

可选，写在 `~/.dsh/settings.yaml` 的 `wiki` 键下（下列为默认值）：

```yaml
wiki:
  wikiRoot: ""                # 留空 = $DSH_WIKI_ROOT > $DSH_HOME/wiki > ~/.dsh/wiki
  searchLimit: 8              # wiki_search 默认返回条数
  includeSourcesInSearch: false
  agingAfterDays: 90          # 新鲜度分档：fresh → aging → stale
  staleAfterDays: 365
  admissionMinAverage: 1.75   # CREATE 门槛：四维均分
  admissionMinIndividual: 1   # CREATE 门槛：单项下限
  maxPageBytes: 65536
  maxInspectBytes: 24576
  lintOrphans: true
  mutationLog: true
  approval: staging           # staging | inline | off
  maxStagedBytes: 65536       # 单条提案体积上限；超限直接拒绝，不截断
  # 捕获闭环
  nudge: debt                 # debt | off（"next-step" / "turn-end" 仍被接受，按别名归一到 debt）
  nudgeInline: true           # 是否额外把短提示贴在造成债务的那次工具结果上
  nudgeSubagents: true        # 子代理的债务也跟踪，不只跟踪父轮次
  refusalLatch: 2             # 连续 N 次提醒被无视后本会话不再出声（0 = 永不闭麦）
  capturePolicy: stage        # wiki_capture 的策略：stage | inline | off
  captureAdmission: implicit  # implicit = 从证据推导四维评分 | scored
  searchStaged: true          # 让 wiki_search 用 coverage "staged" 报告待审提案
  journal: true               # 把每次外部获取记进 <wiki>/journal/
  journalMaxDays: 90          # 日志保留天数
  journalSnippetChars: 200    # 单条记录摘录上限
  debug: false                # 记录每一次捕获债务判定（说还是不说，以及为什么）
  # 链接图
  linkTargetCheck: warn       # warn | strict | off——指向不存在页面的链接怎么处理
  linkSuggest: true           # 为正在写入的页面提名候选链接
  linkSuggestLimit: 5         # 每个被改动页面的候选数上限
  linkSuggestMinScore: 2      # 沿用 wiki_search 的分数量表
  sourceEdges: true           # 把 `sources:` 当作图中的溯源边
  wikiLinkEdges: false        # 从正文的 `[[page-id]]` 派生边（开启会改变 lint 输出）
  graphExpansion: false       # 把命中页面的一跳邻居作为 `related` 附在 wiki_search 后面
  graphExpansionLimit: 3
```

## 捕获是怎么发生的

写进 wiki 一直是 Agent 最容易松手的一步，所以 0.5 把它变成一次便宜的调用，并且让「没写」变成插件自己会察觉的状态。

**一次调用。** `wiki_capture({ subject, gist, url })` 是默认的沉淀方式：题目变成页面标题与 id，gist 变成 `## Summary`，URL 变成一张去重后的出处卡片并写进 `## Sources`。其余全部确定性补齐——正文模板、`sources:` 边、四维准入评分（`captureAdmission: implicit` 从证据推导）、页面 id——写入路径里没有任何模型调用。传 `page_id`（或题目已有对应页面）时，gist 作为一条 bullet **追加**到正文末尾，而不是替换正文。回执就一行：抓到了什么、还有多少待审、是不是已经上线、`wiki_search` 能不能看见。需要整篇正文、merge、连边、deprecate 或显式评分时，仍然用 `wiki_mutate`。

**审批闭环。** 默认 `approval: staging` 下，捕获带着渲染好的摘要落到 `<wiki>/staging/`，你 `wiki_review` 批准之前什么都不生效。这段时间里 `wiki_search` 会答 `coverage: staged`（并带上 `pending_total` 与 `pending_note`），而不是 `none`——于是 Agent 的下一步是「请用户批准」，不是「再爬一次网页」。批准之后，同一个查询答 `high`。没人回答的审批不再丢东西：`rejected` 与 `cancelled` 都不会删除提案，只有显式 `action: "discard"` 才清空队列。审批弹窗根本到不了你手上时（全权限会话会自动驳回），直接在侧栏面板回答这道闸门：勾上要的提案，按「入库 N 条」——这一下点击就是审批，跑的是 `wiki_review` 用的同一段提升代码。

**什么样的轮次才算欠债。** 同时满足三条：wiki 没覆盖到题目（任何不是 `high` 的判定，或者压根没搜）、至少跑过一次外部取材工具（`web_search`、`web_fetch`、MCP 浏览器类工具、任何渲染成 `web` 卡片的工具）、并且什么都没写回去。**读永远不还债**——一次返回 `coverage: none` 的 `wiki_search` 是「债正在产生」的证据，而不是「债已结清」的证据。插件随后投递：贴在造成它的那次工具结果上的一句短提示（≤160 字符），以及回答之前折进下一步的一条完整提醒（≤320 字符）；每个轮次、每个「父 + 子代理」家族各一次。连续 `refusalLatch` 次提醒被无视后，本会话余下时间保持安静。

**什么都没写下来的时候。** 获取日志会留下每次外部取证的记录，于是之后同一题目的查询返回 `coverage: evidence`，附上早就抓过的 URL，并把 `wiki_capture` 连同那个 URL 一起作为下一步。

## 链接图

Wiki 本来就是图，而且不需要另建一份存储：边就是每页 frontmatter 里的 `links:`（`"target"` 或 `"target | relation"`），加上你打开之后的正文 `[[page-id]]` 提及与作为出处的 `sources:`。反链、悬空边、孤儿、孤立、邻居提名全部由这些页面即时算出——所以它永远不会与页面失同步，也不可能被迁移写坏。

在此基础上，写入路径里没有任何模型调用，全部确定性地做这些事：

| 位置 | 说清楚的事 |
| --- | --- |
| `wiki_mutate` → `graph` | 这批改动对图做了什么：全库计数、这批引入的悬空边、只覆盖这批页面的 lint 结论，以及 `suggestions`（带共享词的候选链接）。写入闸门**只提案**时同样给出（`preview: true`），所以断边在你批准之前就被点名。 |
| `wiki_inspect` | `backlinks`（含关系）、本页 `dangling` 悬空边、`candidate_links`，源卡片还有 `referenced_by`。 |
| `wiki_lint` | 同一套检查的全库扫描，另加 `unreferenced-source`：没人引用的出处卡片等于白存。 |
| `wiki_search` | 可选 `related`：命中页面的一跳邻居，标明是被哪条边带到的。它**不参与覆盖度判定**——邻居是上下文，不是答案。 |
| 侧栏阅读器 | 页面下方同样一幅图：它指向什么、谁指向它、死边、候选链接，正文里的 `[[id]]` 是可点的跨页链接。 |

两条规则撑住整个设计。**提名不等于写入**：自动连一条边，孤儿检查就再也不报这页——而孤儿恰恰是「这页根本到不了」的唯一信号；何况那条关系没人核实过。**指向虚无的边是值得点名的缺陷**：默认照写并说清楚；把 `linkTargetCheck` 设为 `strict`，Wiki 就守住「不存在指向空的边」（同一批 create 创建的 id 算已存在，所以一个互联的小集群仍能一次写完）。

## 权限边界

默认 wiki 根目录 `~/.dsh/wiki` **在会话工作区之外**，插件在 harness 进程内用 `node:fs` 直接写文件，因此 DSH 文件沙箱（`read-only` / `workspace-write` / `danger-full-access`）管不到这些写入。替代的两道防线：页面与待审条目 id 经过 slug 校验（`/^[a-z0-9][a-z0-9._-]{0,79}$/`），任何工具调用都跳不出 wiki 根目录；写入闸门保证任何内容都要先过准入评分、默认还要过你的批准。

## 项目结构

```
src/
├── index.ts                  插件入口：name / inject / Config / apply
├── config.ts                 Schemastery 配置 + wiki 根解析
├── prompt.ts                 常驻精简提示词 + 按需读取 playbook
├── storage/                  页面格式、原子存储、staging 暂存区
├── retrieval/                新鲜度分档 + 支持 CJK 的关键词检索
├── router/                   覆盖度判定：复用 wiki 还是去获取
├── graph/                    派生链接图 + 邻居提名
├── capture/                  捕获债务、获取日志、回放内核
├── mutation/                 准入控制、审核摘要、五种变更操作
├── browser/                  供侧栏浏览器使用的 /wiki/* 路由（三条读取 + 一条审批写入）
├── validator/                lint：重复 / 断链 / 过期 / 孤儿
├── hooks/                    捕获债务提醒（post-execute + pre-step）
└── tools/                    8 个模型可见工具
client/wiki-client.js         手写浏览器 bundle（侧栏 Wiki tab）
prompts/                      路由 / 抽取 / 变更 / 校验 playbook
test/                         vitest 测试（322 个，含宿主兼容性契约测试）
```

更深的设计论证（源层为何只存链接、常驻提示词为何字节稳定、提醒为何走工具结果与 pre-step 而不是轮次边界）见 `DSH-Wiki_Project_Blueprint.md` 与 `prompts/` 下的 playbooks。逐版本变更见 [`CHANGELOG.md`](CHANGELOG.md)；[`docs/release-0.5.0.md`](docs/release-0.5.0.md) 是本次捕获闭环版本的长文说明，其证据归档在 [`docs/audit-0.4/`](docs/audit-0.4/README.md)。

## 开发

```bash
pnpm install
pnpm build        # tsc -> lib/（已提交，DSH 直接加载）
pnpm typecheck
pnpm test         # vitest，322 个测试
pnpm smoke        # 对构建产物跑端到端
pnpm replay       # 用真实会话语料离线回放捕获债务判定
pnpm prompt:size  # 常驻提示词的体积守卫
pnpm compat <ver> # 新宿主发布意味着什么（需要联网）
```

`scripts/verify/*.mjs` 是 0.5.0 写下的对抗性套件（230 条断言：真实 wiki 根目录走完整链路、边界处的恶意输入、按宿主真实调用方式接的 seam、体积/预算面，以及逐轮 delta 套件）。它们是直接对构建产物跑的 `node` 脚本，不是 vitest 用例，因为它们需要完整激活和"每个用例一个假宿主"；单跑一个用 `node scripts/verify/hooks.mjs`。它们抓到过两个 vitest 看不见的缺陷，所以请把它们当成 `pnpm test` 之后的第二道网，而不是临时文件。报告在 [`docs/audit-0.5/`](docs/audit-0.5/)。

`pnpm-workspace.yaml` 固定了 `nodeLinker: hoisted`。宿主是从本仓库之外 `import()` `lib/index.js` 的，`pnpm smoke` 也一样；pnpm 默认的隔离布局会把宿主 peer 藏在 junction 之后，而 Node 的 ESM 解析器不会从中走出来，只有扁平树才能让产物按宿主加载它的方式被加载。

## 引用

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) —— 本插件扩展的宿主。
- Andrej Karpathy，[LLM Wiki](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f) —— 本插件所实现的「源层 / Wiki 层 / Schema」模式的出处；其思想可上溯到 Vannevar Bush 的 Memex（1945）。

## 许可

MIT
