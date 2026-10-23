# DSH-Wiki — DeepSeek Harness 的 Agent 语义记忆插件

[English](README.md) | [简体中文](README.zh-CN.md)

DSH-Wiki 为 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) Agent 提供**长期语义记忆**：一个基于文件系统 + Markdown 的 Wiki，把 Web Search、文档阅读和任务过程中获取的知识沉淀一次、跨会话长期复用。

```
Search → Understand → Abstract → Store → Reuse → Update
```

设计遵循 Andrej Karpathy 的 [“LLM Wiki”](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f) 模式——由 LLM 持续维护一套互链的 Markdown 知识库，而不是每次查询都从原始文档重新推导——并把它落地为带用户审批闸门的 harness 插件。

## 特性

- **两层结构。** *源层*只存出处卡片（标题 + 链接 + 读取时间，**不存正文**）；*Wiki 层*存放蒸馏后的概念与实体，默认位于 `~/.dsh/wiki/`。
- **7 个工具 + 一段精简系统提示词。** `wiki_search`、`wiki_inspect`、`wiki_source_save`、`wiki_mutate`、`wiki_review`、`wiki_lint`、`wiki_guide`。
- **写入闸门。** 默认 `approval: staging`：每条提案带着渲染好的摘要落到 `<wiki>/staging/`，`wiki_review` 端到你面前，批准之前什么都不生效；一旦驳回，这一批提案当场丢弃，队列不会悄悄越积越多。
- **准入控制（Admission Controller）。** 每次 `create` 必须对 `reusability / stability / novelty / abstraction` 四维打分，临时性事实在提案阶段就被拒绝——Wiki 不会退化成流水账。
- **增量变更。** `create / update / merge / link / deprecate` 最小改动；merge 留下重定向桩页；永不删除。
- **自治维护的链接图。** 页面是节点，frontmatter 里的 `links:` 就是边——边永远即时派生、不单独存储。每次写入都会回报它对 Wiki 形态的影响：这批改动造成的悬空边、全库计数（边数 / 悬空 / 孤儿 / 孤立）、只针对这批页面的同款 lint，以及为这些页面**提名**的候选链接。插件只提名，边由你写。
- **Knowledge Router。** 确定性的覆盖度判定（`none / low / partial / high`），每条命中附匹配证据：覆盖到就复用 wiki，没覆盖到就去联网。
- **联网提醒。** 只查了网、没碰 wiki 的轮次，会有一条提醒被折进**下一步的输入**——轮次不会被延长，你的回答始终是本轮最后一条。
- **侧栏浏览器。** 宿主带 Web 界面时，右侧 Sidebar 出现只读的「Wiki 记忆库」tab（目录树、Markdown 阅读、待审提案）。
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

## 宿主兼容性

本插件对宿主提出的兼容性主张只有一个 range：**`engines.dsh: ">=0.2.1-rc.2"`**。决定一个 bundle 到底会不会被加载的是 `dsh-app-boot`，而从 0.2.1-rc.1 起这个字段单独定夺——执行的是 `semver.satisfies(宿主版本, range, { includePrerelease: true })`，预发布版本正常参与比较——`peerDependencies` 如今只为安装器携带同一份字符串。只要不满足，整个 bundle 就被跳过：宿主日志里一行 `Plugin dsh-llm-wiki@… is incompatible with dsh …: requirements {…}`，插件条目被置为 disabled，而“工具凭空消失”这件事再没有别的线索。低于下限的宿主（下表里的 0.1.5 → 0.2.1-rc.1 那条线）是被有意跳过的；逐个列举过它们的 0.3.1 及更早版本仍会在那些宿主上加载。

一个只有下限、没有上限的 range 是一次下注：此后发布的每一个宿主，都只凭一次比较就被放行。这正是刻意做出的取舍——一次宿主更新理应零成本——而下面四件事让它不至于变成耸耸肩：

- **下限是一个真正装配运行过的宿主，不是猜测。** 构建产物曾被装配进 `0.2.1-rc.1` 与 `0.2.1-rc.2` 的官方包（七个工具全部注册并被宿主执行、提示词段与 runtime-context 快照完成装配、提醒折叠进下一步），本插件读取的 28 处宿主声明也逐行比对过——下表是那次排查的记录，而不是门槛本身。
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

0.1.7 对这样一个插件改了什么，代码又是怎么应对的（在 0.2.x 上依旧成立）：

- **会话格式 v4** 废弃了 `{ kind: 'plugin', plugin: <name> }` 这种消息来源：以它落盘会被拒绝（*format v4 message requires a producer-owned source kind*），而 v3→v4 迁移会把未知生产者的旧记录改写成 `plugin:<name>`。因此提醒消息的来源签名为 `plugin:dsh-llm-wiki`——在 v4 上合法，在 v3 上同样合法（v3 只要求 `kind` 是非空字符串），并且与它自己的 v4 之前记录迁移后的结果完全一致。
- **观测从 waterfall 上撤下。** 回合计数器现在挂在 `tools/result`（对已冻结终态的 emit，监听器抛错由宿主自行兜住）而不是 `tools/post-execute`，一个 wiki 观测者再也不可能挡在工具决策的链路上。折叠 `agent/pre-step` 决策时用展开而非重建，晚于本插件出现的新字段能够原样穿过。

0.2.1-rc.1 改了什么，本插件又是怎么应对的：

- **准入门认识了 `engines.dsh`。** `evaluatePluginCompatibility` 从此让插件自己的 `engines.dsh` 范围单独定夺，并且完全忽略 `peerDependencies`；不匹配的诊断也把 `peerDependencies` 改称 `requirements`。本插件走的就是这条路（见上），把那串字符钉在 `test/compat.test.ts` 里，并用 `pnpm compat` 保证它不失信。值得说清的是这个 range **刻意没有**写成什么：`^0.2.1-rc.2` 会脱糖成 `>=0.2.1-rc.2 <0.3.0-0`，等于把一个谁都没写下来的上界塞进 manifest，并会在 `0.3.0` 的预发布版本上悄悄跳过插件；而手写的 `<0.3.0` 又会放进所有 `0.3.0` 预发布版本，因为 `includePrerelease: true` 关掉了那道默认的预发布限制。这两个坑在字符串上都看不出来，所以拼法是被钉住的，而不是临场发挥。
- **宿主重指向了自己的依赖**：cordis `~4.0.5`、Schemastery `3.18.5`，都已被本插件的 `^4.0.2` 与 `^3.18.4` 容纳，profile 里依旧各只有一份。

其余触点——`defineTool`、`user-approval` 的请求形态、`agent/pre-step`、`webServer.register`、`ctx.get('connection', false).requestRejection`、右侧边栏标签页的 seat 与客户端 manifest——在整个区间内声明一致。0.2.1-rc 这条线不只是照着产物读过声明：已构建的插件被装配进 `0.2.1-rc.1` 与 `0.2.1-rc.2` 的官方包里跑过，七个工具全部注册并被宿主执行、提示词段与 runtime-context 快照都完成装配、`tools/result` → `agent/pre-step` 的提醒照常带上 `plugin:dsh-llm-wiki` 落进下一步。manifest 与这份契约一旦脱节，`test/compat.test.ts` 就会失败。要把主张往前扩，先跑 `pnpm compat <版本>` 看清动了什么，再改一处常量（`HOST_RANGE`，并同步进 `engines.dsh`）——而不是每个发布改一次清单。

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
  nudge: next-step            # next-step | off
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
├── mutation/                 准入控制、审核摘要、五种变更操作
├── browser/                  供侧栏浏览器使用的只读 /wiki/* 路由
├── validator/                lint：重复 / 断链 / 过期 / 孤儿
├── hooks/                    联网提醒钩子
└── tools/                    7 个模型可见工具
client/wiki-client.js         手写浏览器 bundle（侧栏 Wiki tab）
prompts/                      路由 / 抽取 / 变更 / 校验 playbook
test/                         vitest 测试（179 个，含宿主兼容性契约测试）
```

更深的设计论证（源层为何只存链接、常驻提示词为何字节稳定、提醒为何走下一步输入）见 `DSH-Wiki_Project_Blueprint.md` 与 `prompts/` 下的 playbooks。

## 开发

```bash
pnpm install
pnpm build        # tsc -> lib/（已提交，DSH 直接加载）
pnpm typecheck
pnpm test         # vitest，179 个测试
pnpm smoke        # 对构建产物跑端到端
pnpm prompt:size  # 常驻提示词的体积守卫
```

`pnpm-workspace.yaml` 固定了 `nodeLinker: hoisted`。宿主是从本仓库之外 `import()` `lib/index.js` 的，`pnpm smoke` 也一样；pnpm 默认的隔离布局会把宿主 peer 藏在 junction 之后，而 Node 的 ESM 解析器不会从中走出来，只有扁平树才能让产物按宿主加载它的方式被加载。

## 引用

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) —— 本插件扩展的宿主。
- Andrej Karpathy，[LLM Wiki](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f) —— 本插件所实现的「源层 / Wiki 层 / Schema」模式的出处；其思想可上溯到 Vannevar Bush 的 Memex（1945）。

## 许可

MIT
