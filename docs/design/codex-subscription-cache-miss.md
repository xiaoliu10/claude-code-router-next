# Codex 订阅续轮输入未命中缓存（约 5k）— 调研与诊断设计

> 意图：判定「Codex 订阅每轮约 5k 输入未命中缓存」是否可避免、根因在哪一层、用什么实验证实
> 日期：2026-12-14 ｜ 基线：`main` = `d2900a2`（v2.3.2459），Codex 插件 `1.0.18` ｜ 状态：待评审（第 3 版，按第二轮只读复核修订）
> 方法：`auto-research`（内部摸底 → 外部一手调研 → 交叉验证）。全程只读；未重启网关、未修改插件或服务配置、未发起消耗订阅额度的探测。
>
> **本版修订要点**：① 统一统计窗口并公布复算 SQL；② 撤回「每轮恒定 5k」的过强表述，补入近零未命中反例（区分冻结窗口与快照后的延展扫描）；③ 区分官方 API 文档、同类代理实验、本机相关性与订阅计费口径；④ 解决缓存键「语义等价」与「必然变化」的自相矛盾；⑤ 更正 magpie #1473 的引用内容、移除未经核实的 #8930 数字；⑥ 第二轮复核修正：sol 周窗配对会话 **14**、`Δ≤1024`（400 对 / 5,710）与非负子集（332 对 / 5,656.5）分开、924 条中 **923** 条可验证恒等式（1 条 sol 记录总输入 NULL）、延展扫描上界 UTC 09:24Z（222 条 / +129）、原生同口径 **898** 对、H1b 语义与锚点更正（早退保留客户端指令）、A/B 判据四分并增「证据不足」、历史反例保持未知。

## 0. 结论摘要

**这个成本大概率可避免，但尚未在 CCR 上实测证明。**

- **机制层面（事实，官方文档）**：OpenAI prompt-caching 指南明确规定，自 GPT-6.2 起（点名 Astra、Sol）顶层 `instructions` 被追加到 `input` **之后**、落在可缓存断点之外，**即使每轮内容完全相同也按未缓存计费**；官方给出的修复方式是把可复用指令放进 `input` 开头的 developer 消息。
- **CCR 现状（事实，代码）**：`packages/plugins/codex/src/finalize-body.ts:282` 把模型默认指令写入顶层 `instructions`，且无模型版本门控——凡模板已同步的 6.2+ 请求都受该官方规则约束（模板未同步时走 `:270-272` 早退，顶层保留客户端自有指令）。
- **本机量化（观察）**：`gpt-6.3-astra` 在 81 对相邻续轮中，未命中中位 **4,934**、上下文净增中位仅 **918**；缺口 `P−R` 中位 **3,753**，与模板长度 **3,471** 相差 **+282**，且**全部 81 对**落在 [3072, 6144) 区间、86.4% 在模板 ±1024 内。分布之紧，与「一个固定长度块被排除在缓存外」的形状高度一致。

| 模型 | 是否落入 6.2+ 门控 | 相邻续轮对数 | 未命中中位 | 缺口 P−R 中位 | 模板估算 | 缺口 − 模板 | 落在 [3072,6144) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `gpt-6-luna` | 否（无小版本） | 16 | 470 | **98** | 3,452 | −3,354 | **0 / 16** |
| `gpt-6.2-sol` | 是 | 732 | 7,640 | **5,692** | 5,410 | +282 | 463（63.3%） |
| `gpt-6.3-astra` | 是 | 81 | 4,934 | **3,753** | 3,471 | +282 | 81（100%） |

（近 7 天窗口 `[2026-12-07T16:00Z, 2026-12-14T08:49Z)`，见 §1.3；三个模型的窗口与样本数**不同**，不可横向当作同批对照。）

- **反例（必须承认）**：统一口径下存在与上述机制预测相反的轮次——astra 冻结窗口内 **2 轮**（I=138,930 → 未命中 50；I=173,265 → 81；当天延展扫描（上界本地 17:24）共 **6 轮**、未命中 50–153）；sol 近 7 天窗口内另有 **3 轮**（未命中 126–175、I ∈ [280k, 340k]）。若「每轮恒定损失一个模板」成立，这些轮次不该出现。它们多因相邻完成间隔 >120s 被排除在配对统计之外（sol 有 1 轮间隔 115.9s，实际**在配对集内**），但**没有被解释**。这些轮次按 §5.4 作为独立观测处理：无出站记录、保持未知；如需主动判定另设诊断臂。
- **修复落点**：Codex 插件的纯函数请求构造函数即可，**不需要改 core、UI、数据库或统计口径**。但收益方向明确、幅度未知。

## 1. 现状与接入点

### 1.1 数据流（改动前）

```
Pi 客户端
  │ x-session-id / x-session-affinity（稳定会话标识）+ 每轮全量历史
  ▼
core: clients/adapters.ts ──► stableSessionId / usageSessionId
  ▼
core: ccr/request-pipeline.ts ──► 请求级用量缓存、记录分组
  ▼
plugins/codex/src/transformer.ts ──► service.getModelInstructions(model)
  ▼
plugins/codex/src/finalize-body.ts ──► codexFinalizeBody()
  │    · 客户端 instructions → 首行不同时前置为 developer（:275）
  │    · 模型默认指令        → 顶层 body.instructions（:282）   ◄── 命中官方未缓存规则
  │    · store:false（:304）、previous_response_id / prompt_cache_options 被丢弃（:52-62）
  │    · prompt_cache_key    → 客户端值优先，否则会话+稳定指令+首个 user 轮派生
  ▼
plugins/codex/src/managed-runtime.ts ──► session-id / thread-id = 最终 prompt_cache_key
  ▼
ChatGPT Codex 后端（Responses SSE，无状态：每轮重放全量 input）
  ▼
core: openai.responses.transformer.ts ──► input_tokens / cached_tokens 归一化
  ▼
core: ccr/effective-input-usage.ts ──► effective_input_tokens
  ▼
usage_records ──► apps/desktop/src/quota.js、packages/ui/src/utils/usageTokens.ts
                  「输入（未命中）」= effective_input_tokens − cache_read_input_tokens
```

`store:false` + 丢弃 `previous_response_id` 意味着**跨轮复用完全依赖前缀字节一致**；丢弃 `prompt_cache_options` 意味着当前无法使用显式断点/TTL。这两点都影响 §5 的设计边界。

### 1.2 接触面（`main` = `d2900a2`，逐行核对）

**事实**（以下路径行号均用 `git show main:<path>` 逐行验证，复核脚本见 §附录）：

| 文件:行 | 作用 | 与本问题的关系 |
| --- | --- | --- |
| `packages/plugins/codex/src/finalize-body.ts:268-283` | `finalizeInstructions()`：客户端指令首行不同则前置 developer（:275）；随后 `body.instructions = modelInstructions`（:282） | **改动主点**：6.2+ 应把模型指令也放进 input 开头 developer，并去掉顶层字段 |
| `packages/plugins/codex/src/finalize-body.ts:321-327` | `stableInstructions` 仅当 `out.instructions === options.modelInstructions`（:323）才算稳定锚点 | 删除顶层字段会让该判定恒假，**必须同步改造**，否则缓存键退化 |
| `packages/plugins/codex/src/finalize-body.ts:139-148` | `conversationKey()` 摘要 = `sessionId + 稳定指令 + 首个 role:user 项` | 决定跨轮键稳定；改动须保持**哈希输入内容等价** |
| `packages/plugins/codex/src/finalize-body.ts:52-62`、`:304` | `DROP_FIELDS` 含 `previous_response_id`、`prompt_cache_options`；强制 `store:false` | 无状态重放；显式断点当前不可用（§5.5 的可选第二杠杆） |
| `packages/plugins/codex/src/finalize-body.ts:35` | 头注「NOT in scope：web_search 注入、`additional_tools`（Responses Lite）、zstd」 | 无需 Lite 分支，但改动不得顺手引入 |
| `packages/plugins/codex/src/protocol.ts:583-593` | 从 `/models` 的 `base_instructions` ?? `model_messages.instructions_template` 取模板 | 模板来源；保证「同一份文本」只移位置 |
| `packages/plugins/codex/src/auth-service.ts:1251-1252` | 按模型 slug 从内存 Map 取指令 | 门控谓词应与这里的 slug 取值同源 |
| `packages/plugins/codex/src/transformer.ts:231-248` | 取 `request.model` → `modelInstructions` → `codexFinalizeBody(...)` | 门控应复用**同一个** `model` 变量，避免二次解析分歧 |
| `packages/plugins/codex/src/managed-runtime.ts:89-92` | 用最终 `prompt_cache_key` 设置 `session-id`/`thread-id` | 代码注释自述头与 body 键同源；改动后须继续成立 |
| `packages/core/src/clients/adapters.ts:178-195` | Pi 稳定会话标识提取与长度上限 | 无需改动 |
| `packages/core/src/transformer/openai.responses.transformer.ts:626-650` | `cache_read_input_tokens` 取 `input_tokens_details.cached_tokens` 等 | 统计口径正确，勿动 |
| `packages/core/src/ccr/effective-input-usage.ts:46-68` | 按协议恢复总输入（Responses 分支 `total = uncached`） | 上游 `input_tokens` 已是总量语义 |
| `packages/core/src/ccr/request-pipeline.ts:699-706` | 仅在提供方**未**上报 `cache_read_input_tokens` 时才推断缓存 | Codex 上报了该字段 → 该分支不参与，排除嫌疑 |
| `apps/desktop/src/quota.js:1154`、`3583`；`packages/ui/src/utils/usageTokens.ts:11-17` | 未命中 = 总量 − 缓存读 | 展示层与库内逐条一致，非展示缺陷 |

**已排除的接触面**：`quota.js` 日图表与「—」逻辑、`usage-store.ts` 的 SQL 聚合。统计链路是忠实的，问题在出站请求形状。

### 1.3 本机观测与复算口径

**只读方式**：`mode=ro` URI + `pragma query_only=on` 打开 `~/.claude-code-router/data/usage.sqlite`，仅取计数/时序/分组字段，**未读取 `response_body` 列**。另为估算模板长度，把 `~/.claude-code-router/codex-credentials.json`（权限 0600）中 `models[]` 每项的 `slug` 与 `instructions` 交给本地分词器计数：指令全文仅在内存中处理，持久化/打印的只有模型 slug、字符数与 token 数；未读取或打印该文件的其他键（凭据、账号等），未遍历其他嵌套对象。会话历史同理，只读 `~/.codex/sessions` 的 usage 计数。

**冻结口径**：本节所有数字取自两个冻结窗口——当天 `[2026-12-13T16:00Z, 2026-12-14T08:49Z)`（本地 12-14 00:00–16:49）、近 7 天 `[2026-12-07T16:00Z, 2026-12-14T08:49Z)`（本地 12-08 00:00–16:49）。延展复算把上界放到 UTC `09:24Z`（本地 17:24）时 astra 已达 **222** 条（较冻结 +129）；以更晚上界重跑同一 SQL 会得到不同计数，属预期。

**统一筛选**（全文所有 CCR 数字都用它，SQL 见 §附录）：`client_type='pi'`、`status='success'`、`provider='codex-subscription'`；续轮对要求同 `session_id`（非空、非 `req-` 前缀）、同 model、同 provider、按 `timestamp,id` 相邻、**相邻完成时间差 0–120 秒**、本轮 `cache_read_input_tokens > 0`、前后总输入均已知且**两轮均非估算**。

**数据质量（事实）**：三模型（近 7 天窗）合计 **924** 条记录（astra 93 / sol 810 / luna 21）；其中 **923** 条可验证恒等式 `input_tokens = effective_input_tokens − cache_read_input_tokens`、违反 **0**，另有 **1 条** sol 记录 `effective_input_tokens` 为 NULL（不参与恒等式与配对）；估算标志 **0**；`cache_read_input_tokens % 128 ≠ 0` 共 **0** 条；astra 有 3 条缓存读为 0、1 条 `req-` 前缀会话（均不入配对）。

| 窗口 | 模型 | 记录 | 续轮对 | 会话 | 未命中中位 | 净增中位 | 缺口 P−R 中位 | 缺口−模板 | 加权命中率 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 当天（UTC 12-13T16:00Z – 12-14T08:49Z） | astra | 93 | 81 | 5 | 4,934 | 918 | 3,753 | +282 | 97.12% |
| 当天 | sol | 110 | **104** | 2 | **16,443** | 447 | **16,125** | **+10,715** | 95.5%* |
| 当天 | luna | 0 | — | — | — | — | — | — | — |
| 近 7 天 | astra | 93 | 81 | 5 | 4,934 | 918 | 3,753 | +282 | 97.12% |
| 近 7 天 | sol | 810 | 732 | 14 | 7,640 | 890 | 5,692 | +282 | 94.81% |
| 近 7 天 | luna | 21 | 16 | 1 | 470 | 400 | 98 | −3,354 | 94.21% |

\* 命中率 = Σ cache_read / Σ effective_input，在该行**配对集合**内加权（分母为配对轮次总输入）；「会话」列为**配对**所属会话数，记录级会话数为 astra 6、sol 周窗 27、luna 2。

astra 的当天与近 7 天**完全重合**（该模型只有今天在用）。**sol 两个窗口结论差异巨大**：近 7 天缺口中位 5,692（≈模板），当天 16,125（≈3 倍模板）；进一步按会话拆开，当天两个会话分别是 **56 对 / 缺口 18,343** 与 **48 对 / 缺口 5,734（+325）**。所以 sol 的 +282 **只在部分会话成立**，不是跨样本恒等。

**缺口分布（近 7 天，事实）**：

- astra：`[3072,6144)` **81/81（100%）**，`[6144,12288)` 0，`≥12288` 0；与模板相差 ≤1024 的 **70（86.4%）**；p25/中位/p75 = 3,640 / 3,753 / 3,998。
- sol：`[3072,6144)` 463（63.3%），`[6144,12288)` 145（19.8%），`≥12288` **123（16.8%）**；与模板相差 ≤1024 的 477（65.2%）；p25/中位/p75 = 5,571 / 5,692 / 8,707。
- luna：`[0,1024)` **15/16（93.8%）**，与模板相差 ≤1024 的 **0**。

astra 分布极紧（四分位距仅 358）、sol 明显更宽、luna 几乎为零 —— **astra 的分布形状是 H1 最强的本机支持，luna 的零缺口是版本门控存在的支持，sol 的 16.8% 大尾巴则明确告诉我们还有第二种损失机制**。

**子集复核（排除「只是新增多」）**：`Δ ≤ 1024`（含负）时 astra 44 对 → 未命中中位 4,320.5、缺口 3,757.5（+287）；sol **400 对** → 缺口 **5,710**（+300）。限定非负 `0 ≤ Δ ≤ 1024` 时 sol **332 对** → 缺口 **5,656.5**（+247）。缺口不随净增缩小而消失。严格子集 `0 ≤ Δ ≤ 1024 且 130k ≤ I ≤ 245k`（与 §1.4 原生对照同口径）：astra **43 对** → 未命中 4,317 / 缺口 3,762；sol **112 对** → 6,743 / 6,504；luna **11 对** → 416 / 101。

**反例（未解释，事实）**：统一口径下存在与「每轮恒定按未缓存计费一个模板」相矛盾的轮次：

- astra：冻结窗口内 **2 轮**（I=138,930 → 未命中 50；I=173,265 → 81）；延展扫描（上界 UTC 09:24Z / 本地 17:24，较冻结快照新增 129 条）共 **6 轮**，未命中 50 / 67 / 79 / 81 / 104 / 153，`I ∈ [138,930, 288,591]`，分布在 3 个会话各 2 轮。6 轮恒等式成立、非估算、128 对齐，除间隔外满足全部配对条件，仅因相邻完成间隔 189–291 秒 >120 秒被排除。
- sol：近 7 天窗口内 **3 轮**（未命中 126 / 159 / 175，`I ∈ [280,111, 339,710]`）。间隔 115.9 秒的 1 轮**在配对集内**且缺口为负（上轮总输入 281,965 < 本轮缓存读 285,696）；另 2 轮因间隔 246.4 / 319.5 秒被排除。

若顶层指令每轮恒定按未缓存计费，这些轮次的未命中下界应接近各自模板（astra 3,471 / sol 5,410）。可能解释包括：出站顶层指令并非模板（模板未同步 → `finalize-body.ts:270-272` 早退，顶层保留**客户端自有**指令，未缓存成本随其长短而变）、usage 归因合并、或缓存覆盖范围与文档描述不一致。无历史出站记录，**保持未知**；§5.4 以独立观测与诊断臂处理，不要求新实验复现历史条件。

**模板长度（估算）**：`o200k_base` 计数 astra 18,141 字符 / **3,471**、sol 27,750 / **5,410**、luna 17,793 / **3,452**。三者首行均以 "You are Codex, an agent based on GPT-6." 开头（`firstLine()` 去重逻辑见 :259/:275，靠首行判等，需注意其脆弱性）。此为本机分词估算，**不等于上游计费 token 数**。

### 1.4 与原生 Codex 历史对照（观察，非 A/B）

`~/.codex/sessions` 2026-12 目录下 3 个 `model_provider='openai'` 文件（记录时间 UTC 2026-12-12T07:20Z – 12-14T09:45Z），astra 有效 usage 记录 937 条（按 `total_token_usage.total_tokens` 与上一条相同即去重）。与 CCR 同口径配对（相邻、同模型、间隔 0–120 秒、本轮缓存读 > 0）得 **898 对**：未命中中位 **1,004.5**、净增 1,259.5、**缺口中位 −89.5**（若不滤零缓存读则 899 对 / 1,008 / 1,258 / −89）。严格子集 `0 ≤ Δ ≤ 1024 且 130k ≤ I ≤ 245k` → **247 对、单会话**：未命中 **539**、净增 644、缺口 **−68**、落 [4k,6k] **0** 对。与 §1.3 的 CCR 同口径严格子集（43 对 / 4,317 / 3,762）并排：同机同模型，缺口符号相反。

缺口为负说明缓存前缀可覆盖上一轮输出，**没有出现「一个模板长度」的固定缺口**。

**边界**：两组日期、任务、工具集不同，账号是否同一未知，原生子集仅 1 条会话，且未受 CCR 转换链路。因此 **539 vs 4,317 只能说明「同一模型在本机走原生 Codex 时看不到该固定缺口」，是相关性证据，不是修复收益**。因果判定见 §5 的 A/B。

### 1.5 规模与既有坑

改动是**小切片**：插件 1 个纯函数 + 该插件测试，不动 core/UI/DB。已知坑（项目记忆 + 代码注释）：

- **只放 body 键不放头 = 0 命中**（`packages/plugins/codex/src/managed-runtime.ts:10-12` 注释自述，源自早期 magpie 排查）；改动后头必须继续等于最终 body 键。
- **2026-11-02 事故**：缓存键曾把易变 preamble 卷进摘要，逐轮换键、命中率 10%。修复后锚定「稳定指令 + 首个 user 轮」，回归测试 `packages/plugins/codex/test/finalize-body.test.ts:176-206`。**本次若破坏 `stableInstructions` 判定，会以更隐蔽方式复发同一事故。**
- Pi 会话可并行发请求（压缩 + 用户轮 + 子代理），用量缓存是请求级的，勿改成会话级。

## 2. 外部调研（一手来源，逐条以 GitHub API 取得 200 并核对正文）

### 2.1 OpenAI 官方规则（权威，决定性）

[Prompt caching 指南](https://developers.openai.com/api/docs/guides/prompt-caching) 原文（本会话抓取页面后抽取）：

> "Use top-level instructions for developer guidance that applies only to the current request. … **Models starting with GPT-6.2, including Astra and Sol, append these instructions after input, beyond eligible cache breakpoints.** You can change them between turns while keeping the earlier prefix eligible for cache reuse. They do not carry over with `previous_response_id`. **OpenAI bills those instruction tokens at the uncached input-token rate on every request, even if you repeat identical instructions. To make reusable instructions eligible for caching, put them in a developer message at the beginning of input.**"

同页相关规则（事实）：GPT-5.6+ 隐式查找边界包含「**the endpoint of the initial consecutive block of developer messages**」——正是把指令作为**开头** developer 块可被复用的原因；「整段渲染前缀必须匹配，断点之前任何内容或设置变化都会使其后无法命中」；最小可缓存前缀 **1,024 tokens**（GPT-5.6+，隐藏系统内容不计入）。

**口径边界**：该页同时给出的 1.25×/2.5× 写入、0.1×/0.05× 读取价仅适用于 **API 计费平面**。**文档未公布 ChatGPT 订阅额度的消耗公式**，因此本文所有 token 数字不能换算成额度节省比例。

### 2.2 官方 Codex 客户端

[openai/codex PR #51156](https://github.com/openai/codex/pull/51156)（closed/**merged 2026-10-05T18:53Z**，标题 *Send base instructions as Responses input messages*）正文：

> "Move base instructions from the top-level `instructions` field into a prefixed `developer` message in `input` for standard Responses requests, matching Responses Lite. Remove the field from HTTP and WebSocket request types…"

即官方客户端**不再发送顶层 instructions**，与 §2.1 的规则一致。

### 2.3 Magpie：同型问题的实测与修复

- [修复提交 `f7e0f68ca`](https://github.com/yetone/magpie/commit/f7e0f68ca215541073ee0b9d75b4613ac20742b6)（**2026-11-18T07:35:35Z**，改动 `internal/provider/codex_request.go`、`internal/gateway/responses.go` 等 5 文件）。提交说明（原文）：*From GPT-6.2 on, OpenAI reads a Responses request's top-level instructions after its input, not before it*，并引用同一份官方指南；实测「真实 ChatGPT 账号、增长会话第三轮」`gpt-6.2-sol` 顶层布局命中 **1,920 / 8,271**，改为 input 首位后 **6,016**；`gpt-6-sol` 顶层布局命中 **5,632 / 6,843**（**旧顺序在该模型仍有效**）。门控定义原文：*`gpt-N.M` with `N.M >= 6.2`、`gpt-7` 及以后走新布局；`gpt-6`、`gpt-6.1`、`gpt-5.x`、o 系列及其他厂商模型保持顶层 `instructions`*。并强调 *"The instruction text itself is unchanged; only where it sits moves."*，且诚实注明缓存数字来自对后端的**直连双序请求**，未经完整客户端链路。
- [Magpie #7063](https://github.com/yetone/magpie/issues/7063)（open，**2026-11-18 创建**）：v0.1.4445、`codex/gpt-6.2-sol`、原生 `POST /v1/responses`，标题即「续接少报告 **5,376** 个缓存 token」；正文含净增 84 token 时 `29,102` 输入仅 `23,296` 命中、固定 `prompt_cache_key`、A 组顶层 / B 组首条 developer 的实验设计。维护者 11-19 回复确认机制成立，并说明该构建早于修复两个版本。**注意时间线**：提交 `f7e0f68ca`（11-18 07:35Z）早于该 issue 创建（11-18），因此它是**已修后的社区复现**，不是驱动修复的实验。
- [Magpie #7738](https://github.com/yetone/magpie/issues/7738)（open，2026-11-25，v0.1.4786）：Claude Code → Anthropic→Responses 转换把 system 放进顶层 `instructions`，在 GPT-6.2 上破缓存。**警示价值**：同一根因在不同入口反复出现，转换链路要逐入口验证，不能只修一处。
- **更正先前引用**：[Magpie #1473](https://github.com/yetone/magpie/issues/1473) 的实际内容是「**带 tools 的请求完全不复用缓存、裸请求稳定命中**」（gpt-6.1-sol，v0.1.1150 实测：裸请求命中 4,096，带 13 个 function tools 的逐字节相同请求命中 0/0/0），**不是**会话头路由。该结论对本设计反而重要：Pi 每轮都带 tools，属于 §3 的 H3 候选；且它是 6.1 上的老观测，与 6.2 规则不同代，不可与 §2.1 混用。

### 2.4 其他独立实现（同一机制）

- [OpenCode PR #64542](https://github.com/anomalyco/opencode/pull/64542)（merged 2026-11-17T23:58Z，*fix(ai): send the OpenAI system prompt as a developer message*）：作者称用户报告「GPT-6.2 模型不再缓存 Responses 请求的顶层 `instructions` 字段」，正是 OpenCode 放系统提示的位置。
- CC Switch [#10516](https://github.com/farion1231/cc-switch/issues/10516)（2026-12-12，*[Bug] GPT-6.3-Astra 多轮对话无法命中系统提示词前缀缓存*）/ [#10517](https://github.com/farion1231/cc-switch/pull/10517)（**merged 2026-12-13T12:53Z**，*fix(proxy): keep GPT-6.3-Astra system prompt cacheable*）：**针对的正是本机在用的 `gpt-6.3-astra`**，根因是其前置 developer 与 `prompt_cache_key` 判定未把该模型纳入。维护者在合并评论中报告续聊命中率约 78% → 98–99%，但该改动**同时**调整了缓存键逻辑，环境也与 CCR 不同，收益数字不可移植。
- [Sub2API #8930](https://github.com/Wei-Shaw/sub2api/issues/8930)（open）标题为「GPT-6.2 has changed the caching semantics of the Responses API `instructions` field」，正文引用官方文档说明同一规则，可作第 4 个独立实现佐证。**先前版本引用的 `2,176 / 3,550` 分字段数字未在正文中核实到，本版已删除该引用**；该 issue 的可用信息仅是「规则存在 + 多项目独立命中」。

### 2.5 对本项目的适配判断（逐条：外部做法 → 接入点）

| 外部做法 | 本项目现状 | 适配判断 |
| --- | --- | --- |
| 指令放 input 首条 developer、删顶层字段（OpenAI/Codex/Magpie/OpenCode/CC Switch） | `finalize-body.ts:282` 写顶层，无门控 | 直接照搬：新增门控谓词 + 前置注入 + 删除顶层 |
| 门控 `gpt-N.M >= 6.2` / `gpt-7+`，其余保持旧序（Magpie 提交原文） | 无门控 | 必须做门控；本机 luna 缺口 98 vs astra 3,753 与边界一致 |
| 保留指令**全文**，只移位置（Magpie） | 已持有完整模板 | 严禁用截断/删除指令「优化」未命中，那会改变模型行为 |
| 避免同一模板注入两份 | 客户端与模板**首行相同**时跳过注入（:275），三模型首行前缀相同 | 复用现有去重，但「同首行、不同正文」需另行防护（首行判等本身脆弱） |
| 头 = 最终 body 键（`managed-runtime.ts:10-12` 注释） | 已实现 | 保持；并注意布局变化可能触发上游重新预热（≠ 键变化，见 §5.1） |
| tools 存在时缓存行为可能不同（Magpie #1473，6.1 老实测） | Pi 每轮带 tools | 列入 §3 H3，A/B 必须带真实工具集，不能用裸请求 |
| Lite / 无指令轮次走原路径（Magpie） | 本插件明确不支持 Lite / `additional_tools`（`:35`） | 无需 Lite 分支，但要确认无模板时行为不变 |

## 3. 假设清单（按可能性排序，附验证方法与已排除证据）

| # | 假设 | 可能性 | 支持证据 | 反对 / 未决 | 判定方法 |
| --- | --- | --- | --- | --- | --- |
| **H1** | 顶层 `instructions` 在 6.2+ 被排除在可缓存前缀外，逐轮按未缓存计费，构成 astra 约 3.5k、sol 约 5.4k 的主体缺口 | **高（首要）** | 官方指南原文；Codex #51156；Magpie f7e0f68ca 实测；OpenCode / CC Switch / Sub2API 独立命中；本机 astra 缺口 100% 落 [3072,6144)、86.4% 在模板 ±1024、净增≤1024 子集仍 3,758；luna 缺口仅 98 | **未做 CCR 同请求 A/B**；近零反例无出站记录、保持未知（冻结窗口内 astra 2 个、sol 3 个，其中 sol 1 个在配对集内）；sol 仅 65.2% 落在模板 ±1024 | §5 的 A/B + 出站字段观测 |
| **H1b** | 上述近零未命中轮次出站的顶层指令**不是模板**：模板未同步时走 `:270-272` 早退，顶层 `instructions` 保留**客户端自有**内容（仅 :282 才被模板覆盖），未缓存成本随客户端指令长短而变 | **中（与 H1 并存，未经证实）** | 同一会话内既有 4,934 也有 50，成本是**条件性**的；早退路径确实存在 | 无历史出站记录，无法确认当时顶层指令内容；客户端自有指令也可能很长 | 切片二按出站 `instructions` 内容分组观测（不落正文）；离线单测锁定早退路径行为 |
| H2 | 每轮在**开头 developer 块内部**注入易变内容（时间戳、路径、动态工具说明），把可缓存前缀截断在指令之前 | 中 | 项目记忆记载 preamble 曾致命中率 10%；官方规则「开头连续 developer 块结尾」是隐式边界，块内任何变化都截断 | 无法解释 luna 的 98 缺口；也无法解释 astra 分布的紧凑性 | 离线对比相邻出站的 developer 块**前缀 hash**（只记摘要，不记正文） |
| H3 | **tools 定义存在**导致缓存不可复用，或工具集/顺序逐轮变化 | 中 | Magpie #1473 在 6.1 上实测「裸请求命中、带 tools 命中 0」；Pi 每轮带 tools；`finalize-body.ts` 会稳定化部分工具字段 | 无法解释 sol 中 63.3% 落在模板区间；6.2 后上游行为可能已变 | A/B 必须固定并携带真实工具集；另跑「无 tools」对照组判定上游是否仍对 tools 敏感 |
| H4 | 会话/账号切换、压缩或并发导致整段历史失效（解释 sol 16.8% 的 ≥12,288 长尾与 18,343 会话） | 中 | sol 当天两会话缺口分别为 18,343 与 5,734；同模型跨会话差异巨大 | 不影响 astra 主体分布 | 按 `session_id` 分组看缺口分布；对长尾会话单独归因 |
| H5 | 缓存过期（TTL）或同机路由未命中 | 低 | — | 十几秒内的连续轮次同样稳定缺 3.5–3.8k；luna 无缺口 | A/B 固定 ttl 与账号，交替顺序重复 |
| H6 | 展示/统计口径重复扣减，虚增未命中 | **已排除** | 924 条记录恒等式违反数 **0**、估算标志 **0**、缓存读全部 128 对齐；`request-pipeline.ts:699-706` 的推断分支对 Codex 不生效 | — | 已由 §1.3 复算关闭；改公式只会掩盖真实缺口 |
| H7 | 上游按 128 块对齐造成固定小额损失 | **已降级** | `cache_read_input_tokens % 128 ≠ 0` 记录数为 0（事实） | 「上界 127」是**推断**，依赖「被丢弃部分必在缓存边界之后」这一未证实前提；且无法解释 3.5k+ | 不作为独立成本项；A/B 残差里吸收即可 |

## 4. 方案对比与推荐

| 方案 | 改动面 | 侵入度 | 风险 | 判定 |
| --- | --- | --- | --- | --- |
| **A（推荐）** 插件内按模型门控：把模型指令前置为 input 首条 developer、删除顶层字段，并保持缓存键哈希输入等价 | `finalize-body.ts`（+ `transformer.ts` 传参）+ 该插件测试 | 仅 Codex 订阅出站形状 | 上游可能对**新布局**重新预热（首轮/首轮后一次）；门控误判会影响 6.1 及更早模型 | 采纳 |
| **B** 只改 `prompt_cache_key` / 会话头 | `packages/plugins/codex/src/finalize-body.ts:139-148` | 中 | 键越不稳定命中越差；**与官方根因无关**，且会干扰 H1 归因 | 否决（暂缓） |
| **C** 截断或省略模型指令以降低未命中 | 1 行 | 低 | 改变模型行为与工具纪律，属「用行为换数字」；违背「文本不变、只移位置」原则 | 否决 |
| **D** 调整 UI/SQL 的未命中公式 | `usage-store.ts`、`quota.js`、`usageTokens.ts` | 中 | 掩盖真实成本、污染既有可复算文档口径 | 否决 |

**为什么不用更简单的替代**：最省事的是「接受它」或「缩短指令」。前者与官方文档冲突——该成本是布局选择的结果，且官方直接给出了规避写法；后者牺牲行为换指标。两者都不需要新工具，因此值得明确否决。方案 A 的额外成本只有 1 个纯函数分支与若干测试。

## 5. 详细设计（方案 A）

### 5.1 数据流（改动后）与「键」和「预热」的区别

```
GPT-6.2+（Astra / Sol；gpt-7+ 是否纳入待拍板，见 §6）
  input[0]  developer  = 模型默认指令（全文，字节稳定）
  input[1]  developer  = 客户端自有指令（与模板首行不同时）
  input[2..]           = 原对话项（user / assistant / function_call / …）
  顶层 instructions    = 不再出现
  prompt_cache_key     = 哈希输入内容等价 → 取值不变

其他模型（gpt-6、gpt-6.1、gpt-5.x、o 系列、非 OpenAI）
  维持现状：顶层 instructions，input 不动
```

**两个必须分开的概念**（第 1 版在此自相矛盾，已修正）：

1. **缓存键本身不变**：`conversationKey` 的哈希输入是「会话标识 + 已应用的稳定指令 + 首个 user 轮」。只要改造后仍把同一份模板内容作为 `stableInstructions` 参与摘要（用显式标志替代 `out.instructions === modelInstructions` 判定），键值逐轮稳定，无需担心 2026-11-02 事故复发。
2. **上游需重新预热**：渲染后的 prompt 顺序变了，旧缓存条目的前缀不再匹配，切换后需要重新预热；预计是一次性的（每会话首轮或升级后首次），**具体影响轮数与成本未实测**。这是布局变化的结果，不是键变化，也**不会**回填历史。

方案 A 的预期效果是「缺口从模板长度量级降到接近新增内容量级」，**具体幅度未知**（见 §6）。

### 5.2 文件级改动清单

| 文件 | 职责与改动 |
| --- | --- |
| `packages/plugins/codex/src/finalize-body.ts` | 新增门控谓词（建议 `codexInstructionsAfterInput(model)`）：解析 `gpt-<N>.<M>[-suffix]`，`N.M >= 6.2` 或 `N >= 7` → 新布局；无小版本（`gpt-6`）或解析失败 → **保守走旧布局**。`finalizeInstructions()` 按谓词分支：新布局时把模型指令（客户端指令首行不同则两条）作为**开头连续 developer 块**注入 `input`，随后 `delete out.instructions`；旧布局保持现逻辑。同时把 `:321-327` 的 `stableInstructions` 判定改为显式「已应用稳定模板」标志（或等价内容摘要），使删除顶层字段**不影响**摘要输入内容。客户端已提供非空 `prompt_cache_key` 时仍原样透传，派生分支输入（会话标识 + 稳定指令 + 首个 user 项）保持不变；新布局下去重沿用 :275 的首行判等（首行相同 → 不前置客户端指令），以测试锁定该语义 |
| `packages/plugins/codex/src/transformer.ts` | 把门控所需 `model` 传入 `codexFinalizeBody` 选项（与 `getModelInstructions(model)` **同源变量**，不二次解析） |
| `packages/plugins/codex/test/finalize-body.test.ts` | 门控矩阵（6.2-sol / 6.2-astra / 6.3-astra / 6.1-sol / 无小版本 / 未知 slug / 带提供方前缀）；新布局下「无顶层字段、两条 developer 顺序正确、模板全文保留、不重复注入」；**改造前后 `prompt_cache_key` 对同一会话内容取值不变**；相邻两轮键相等、跨会话不等；空模板时早退分支行为不变；同首行不同正文不被误删 |
| `packages/plugins/codex/test/transformer.test.ts`、`managed-runtime.test.ts`、`integration.ccr.test.ts` | 断言头 = 最终 body 键；`/v1/responses` 与 `/v1/messages` 双入口出站形状一致；带 tools 的多轮往返不受影响 |
| 不变 | core 转换层、`usage-store.ts`、`quota.js`、`usageTokens.ts`、Pi 适配器 |

### 5.3 分阶段实施（第一步为最小可验证切片）

1. **切片一（纯离线，可独立验证）**：只做纯函数 + 单测。用合成两轮输入断言出站形状、键不变性与门控矩阵；跑 `packages/plugins/codex` 全套 + core 全套 + `pnpm build`。**不发任何真实请求**，因此不消耗额度、不影响现网。
2. **切片二（真实 A/B，需授权）**：隔离环境（独立 `CCR_CONFIG_DIR` + 独立端口，**绝不触碰当前监听 3456 的进程与桌面进程**）。固定账号、模型、推理配置、服务层级、工具集与输出约束，发**合成**内容：A 组现状、B 组新布局，各自独立稳定键；首轮预热后各追加两轮相同短消息，交替顺序重复多组。记录 `response.completed.usage` 的总输入、缓存读、未命中、重试与错误，**并记录出站 `instructions` 字段是否存在及其 token 数**（用于判定 H1b）；只记计数与字段 hash，不落正文与凭据。
3. **切片三**：判定通过后按发布流程切版本，在 CHANGELOG/README 记录门控范围与**实测**收益；补「本机真实 Pi 会话缺口分布前后对比」口径。

### 5.4 A/B 判据（三种结论必须分开，第 1 版混在一起，已修正）

| 结论 | 判据 | 处置 |
| --- | --- | --- |
| **实验无效** | 两组消息 / tools / 模型 / 推理配置 / 服务层级任一不一致、总输入差异 >5%、重试不为 0、或某组缓存读恒为 0 | 判为**实验无效**；修复实验重跑，不得据此写任何结论 |
| **证据不足** | 实验有效但可对比轮次过少（如多数轮次未携带模板、命中 H1b 条件）或方向不一致 | 判为**证据不足**，H1 保持未决；不得写成立或证伪 |
| **假设被证伪** | 实验有效且对比充分，而 B 组缺口未稳定下降约一个模板量（操作化：A 组缺口中位在模板 ±1,024 内、B 组缺口中位未落入 A 组净增量级 ±1,024） | H1 不成立 → 回滚，转查 H2/H3/H4 |
| **成立但有回归** | B 组缺口降至净增量级，同时总输入明显变化、工具调用形态或指令遵循行为改变 | 判为**不可采纳的收益**（方案 C 的伪装），回滚并复核注入 |

**可比较性与优先级**：两组使用完全相同的消息序列、tools、模型、推理配置与服务层级，唯一差异是指令位置；主指标为逐轮未命中与缺口 `P−R`，并按出站 `instructions` 是否为模板分组报告（携带模板的轮次进主对比，未携带的单独统计——即 H1b 观测）。优先级：主对比判 H1 → 出站字段观测给 H1b 相关性 → 离线 developer 块前缀 hash 判 H2 → 会话分组归因 H4。**§1.3 的历史近零轮次无出站记录，保持未知**，不要求新 A/B 复现历史条件；如需主动判定 H1b/H3，可另设无模板 / 无 tools **诊断臂**（改变行为，仅诊断用，不作为采纳依据）。

### 5.5 可选第二杠杆（不在本次切片内）

指南显示 GPT-5.6+ 支持 `prompt_cache_options` 显式断点与 12h TTL，而 `DROP_FIELDS`（`:52-62`）当前把它丢弃。若 §5 的 A/B 证明布局修复后仍有显著尾部损失，可另立 PR 评估显式断点；**本次不做**，避免与布局改动混杂导致归因失败。

### 5.6 测试与回归策略

- 单测：门控矩阵、键不变性、注入顺序、去重、空模板、异常 slug。
- 集成：`/v1/responses` 与 `/v1/messages` 双入口、多轮工具往返、并行请求（压缩轮 + 用户轮同会话）。
- 回归纪律（项目规则要求共享组件全量回归）：`packages/plugins/codex` 全套（基线 350 通过）+ core 全套（基线 1,034 通过，`--no-file-parallelism` **单独串行**跑）+ `pnpm build`。**同一 worktree 内严禁并行两个 vitest**（`packages/core/vitest.config.ts` 用共享确定性 test HOME，并发会互删导致假失败）。
- 防回归守卫：断言「门控为真时顶层 `instructions` 必须不存在」「同一会话连续两轮 `prompt_cache_key` 必须相等」。

### 5.7 风险与回滚

| 风险 | 处置 |
| --- | --- |
| 门控误判导致旧模型（gpt-6 / 6.1）命中下降 | 解析失败或无小版本一律保守走旧布局；矩阵测试覆盖 `gpt-6-luna`、`gpt-5.x`、带前缀 slug |
| 上游对新布局一次性重新预热 | 属预期一次性成本，仅影响切换后会话首轮；不做历史回填，并在 PR/CHANGELOG 说明 |
| 摘要输入变化导致键逐轮换（复发 2026-11-02 事故） | 用「显式标志」替代字段相等判定，并用「改造前后键值不变」的回归测试锁死 |
| 同首行不同正文的模板被去重误删 | 保留首行比较**并**在内容摘要不等价时走独立注入路径 |
| 上游再改规则 | 门控集中一处、注释引用官方指南；缺口分布纳入现有 usage 观测 |
| 回滚 | 纯函数分支 + 无 DB 迁移、无 UI 改动，单提交 revert 即恢复 |

## 6. 盲区与待拍板

**本调研未覆盖 / 证据不足**：

1. **未做 CCR 同请求 A/B** —— H1 是最强解释而非已证事实；§5.3 切片二是决定性步骤，需授权（消耗真实订阅额度，量级为几组短请求）。
2. **历史出站体未捕获** —— 无法确认 §1.3 所列近零未命中轮次（astra 6 个、sol 3 个）当时是否发送了顶层 `instructions`（H1b 未判定），也无法确认 developer 块是否逐轮字节一致（H2/H3 分辨能力有限）。
3. **订阅扣费口径未知** —— 官方只给 API 平面的 1.25×/2.5× 写与 0.1×/0.05× 读，**未公布 ChatGPT 订阅额度的消耗公式**。本文所有 token 数**不能换算成额度节省比例**。
4. **原生对照仅 1 条会话、247 对** —— 是相关性，不是收益预估。
5. **sol 的长尾未归因** —— 16.8% 的缺口 ≥12,288，当天一个会话达 18,343，可能存在与 astra 主体不同的第二类损失。
6. **模板 token 数为本机 `o200k_base` 估算** —— 与上游实际分词和计费单位可能不一致，只能用于量级判断。
7. **`firstLine()` 判等本身脆弱** —— 三模型模板首行前缀相同，跨模型或模板更新时可能误判去重，需单独评估。

**需要你拍板**：

- 是否授权 §5.3 **切片二真实 A/B**（含建立隔离端口 / 独立配置目录，绝不触碰现网进程与桌面进程）。
- 门控范围是否把「`gpt-7` 及以后」一并纳入新布局（Magpie 提交原文如此；我们目前无该族模型，倾向纳入以免重犯 #7738 式遗漏）。
- §5.5 的显式 `prompt_cache_options` 是否另立 PR 评估（本次默认不做）。

> 附：本文所有 CCR 数字可用 §附录 SQL 复算；验收脚本逐表执行查询并逐值断言（一次性工具，未入库）。

## 附录：复算 SQL（只读）

```sql
-- 参数：:lo / :hi 为 UTC ISO 字符串。窗口见 §1.3 表。
with e as (
  select timestamp, id, model, provider, session_id,
         effective_input_tokens as i, cache_read_input_tokens as r, input_tokens as n,
         (usage_estimated or effective_input_estimated) as est,
         lag(effective_input_tokens) over w as p,
         lag(usage_estimated or effective_input_estimated) over w as pe,
         lag(model) over w as pm, lag(provider) over w as pp,
         lag(timestamp) over w as pt
  from usage_records
  where client_type='pi' and status='success' and provider='codex-subscription'
    and timestamp >= :lo and timestamp < :hi
  window w as (partition by session_id order by timestamp, id)
)
select model,
       i - r          as uncached_input,   -- 未命中
       i - p          as delta,            -- 相对上轮总输入的净增
       p - r          as gap,              -- 上轮总输入 − 本轮缓存读
       r, i, n, session_id
from e
where pm = model and pp = 'codex-subscription'
  and p is not null and p > 0 and r > 0
  and i is not null and est = 0 and pe = 0
  and session_id <> '' and session_id not like 'req-%'
  and (julianday(timestamp) - julianday(pt)) * 86400 between 0 and 120;
```

**原始行与专项核查**（与查询 1 同一 CTE，仅去掉配对过滤；供逐值断言）：

```sql
select model, session_id,
       effective_input_tokens i, cache_read_input_tokens r, input_tokens n,
       (usage_estimated or effective_input_estimated) est,
       lag(effective_input_tokens) over w p
from usage_records
where client_type='pi' and status='success' and provider='codex-subscription'
  and timestamp >= :lo and timestamp < :hi
window w as (partition by session_id order by timestamp, id);
-- 冻结周窗断言：i IS NULL 恰 1 条（sol）；n <> i - r（非 NULL）0 条；
-- r % 128 <> 0 共 0 条；est = 1 共 0 条；
-- i > 100000 AND n < 1000 即近零轮次（astra 2、sol 3）。
-- :hi 换成 '2026-12-14T09:24:00.000Z' → astra 记录 222（较冻结 +129）、近零 6 轮。
-- 分组中位数：查询 1 结果按 session_id 分组（sol 当天 = 56 对/18,343 与 48 对/5,734.5）。
```
