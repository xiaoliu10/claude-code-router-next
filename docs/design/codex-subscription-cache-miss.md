# Codex 订阅续轮约 5k 输入未命中缓存 — 调研与诊断设计

> 意图：判定「Codex 订阅每轮未命中约 5k 输入」是否可避免、根因在哪一层、用什么实验证实
> 日期：2026-12-14 ｜ 基线：`main` = `d2900a2`（v2.3.2459），Codex 插件 `1.0.18` ｜ 状态：待评审
> 方法：`auto-research`（内部摸底 → 外部一手调研 → 交叉验证）。全程只读统计与公开资料，未重启网关、未修改插件或服务配置、未发起消耗订阅额度的探测。

## 0. 结论摘要

**不是正常开销，可避免。** 首要根因是插件把 Codex 模型默认指令放在 Responses 请求的顶层 `instructions` 字段：从 GPT-6.2 起（含 Astra、Sol）上游把该字段追加到 `input` **之后**，落在缓存断点范围外，于是每轮都按未缓存计费。OpenAI 指南、官方 Codex CLI 的改动、Magpie 的 A/B 实测，以及本机跨模型版本的自然实验，四条独立证据链指向同一结论。

本机量化（详见 §1.3）：

| 模型 | 版本门控（是否 ≥6.2） | 相邻续轮对数 | 未命中中位 | 相对上轮输入的缺口 P−R | 模型默认指令估算 | 缺口 − 指令 |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| `gpt-6-luna` | 否 | 15 | 424 | **94** | 3,452 | −3,358（无惩罚） |
| `gpt-6.2-sol` | 是 | 727 | 7,630 | **5,692** | 5,410 | +282 |
| `gpt-6.3-astra` | 是 | 81 | 4,934 | **3,753** | 3,471 | +282 |

只有落入 6.2+ 门控的模型出现惩罚，且惩罚量与各自指令模板长度**分别相差同一个 ~282 tokens**；未受门控的 `gpt-6-luna` 缺口几乎为零。这条「同机、同客户端、同统计口径，仅模型版本不同」的对照，比任何单一数字都更有指向性。

修复落点是 Codex 插件的纯函数请求构造函数，**不需要改 core、UI、数据库或统计口径**。

## 1. 现状与接入点

### 1.1 数据流（改动前）

```
Pi 客户端
  │ x-session-id / x-session-affinity（稳定会话标识）
  ▼
core: clients/adapters.ts ──► stableSessionId / usageSessionId
  ▼
core: ccr/request-pipeline.ts ──► 请求级用量缓存、记录分组
  ▼
plugins/codex/src/transformer.ts ──► service.getModelInstructions(model)
  ▼
plugins/codex/src/finalize-body.ts ──► codexFinalizeBody()
  │    · 客户端 instructions → 前置 developer 消息
  │    · 模型默认指令        → 顶层 body.instructions   ◄── 问题所在
  │    · prompt_cache_key    → 客户端值优先，否则由会话+稳定指令+首个 user 轮派生
  ▼
plugins/codex/src/managed-runtime.ts ──► session-id / thread-id = 最终 prompt_cache_key
  ▼
ChatGPT Codex 后端（Responses SSE）
  ▼
core: openai.responses.transformer.ts ──► input_tokens / cached_tokens 归一化
  ▼
core: ccr/effective-input-usage.ts ──► effective_input_tokens
  ▼
usage_records ──► apps/desktop/src/quota.js、packages/ui/src/utils/usageTokens.ts
                  「输入（未命中）」= effective_input_tokens − cache_read_input_tokens
```

### 1.2 接触面（`main` = `d2900a2`，逐行核对）

**事实**（以下路径行号均在 `d2900a2` 上用 `git show` 逐行验证）：

| 文件:行 | 作用 | 与本问题的关系 |
| --- | --- | --- |
| `packages/plugins/codex/src/finalize-body.ts:268-283` | `finalizeInstructions()`：客户端指令非空且首行不同则前置为 developer；随后 `body.instructions = modelInstructions`（:282） | **改动主点**：6.2+ 应把模型指令也放进 input 首条 developer，并去掉顶层字段 |
| `packages/plugins/codex/src/finalize-body.ts:321-327` | `stableInstructions` 仅当 `out.instructions === options.modelInstructions`（:323）才算稳定锚点 | 删除顶层字段会让该判定恒假，**必须同步改造**，否则缓存键退化 |
| `packages/plugins/codex/src/finalize-body.ts:139-148` | `conversationKey()` 摘要 = `sessionId + 稳定指令 + 首个 role:user 项` | 决定跨轮键稳定；改动要保持哈希输入语义等价 |
| `packages/plugins/codex/src/protocol.ts:583-593` | 从 `/models` 的 `base_instructions` ?? `model_messages.instructions_template` 取模板 | 模板来源与「同一份文本」的保证 |
| `packages/plugins/codex/src/auth-service.ts:1251-1252` | 按模型 slug 从内存 Map 取指令 | 门控谓词应与这里的 slug 取值同源 |
| `packages/plugins/codex/src/transformer.ts:231-248` | 取 `request.model` → `modelInstructions` → `codexFinalizeBody(...)` | 门控应复用**同一个** `model` 变量，避免二次解析分歧 |
| `packages/plugins/codex/src/managed-runtime.ts:89-92` | 用最终 `prompt_cache_key` 设置 `session-id`/`thread-id` | 上游按头路由缓存（#1473 教训），键稳定即可沿用 |
| `packages/core/src/clients/adapters.ts:178-195` | Pi 稳定会话标识提取与长度上限 | 无需改动 |
| `packages/core/src/transformer/openai.responses.transformer.ts:626-650` | `cache_read_input_tokens` 取 `input_tokens_details.cached_tokens` 等 | 统计口径正确，勿动 |
| `packages/core/src/ccr/effective-input-usage.ts:46-68` | 按协议恢复总输入（Responses 分支 `total = uncached`） | 上游 `input_tokens` 已是总量语义 |
| `apps/desktop/src/quota.js:1154`、`3583`；`packages/ui/src/utils/usageTokens.ts:11-17` | 未命中 = 总量 − 缓存读 | 展示层与库内逐条一致，非展示缺陷 |

**已排除的接触面**：`quota.js` 的日图表与「—」逻辑、`usage-store.ts` 的 SQL 聚合、`request-pipeline.ts:699-706` 的推断缓存分支（仅对不上报 `cache_read_input_tokens` 的 Anthropic 兼容提供方生效，Codex 上报了该字段）。统计链路是**忠实的**，问题在出站请求形状。

### 1.3 本机观测与复算口径（事实）

只读查询 `~/.claude-code-router/data/usage.sqlite`（`mode=ro`、`pragma query_only=ON`），仅取计数/时序/分组字段，**未读取请求正文、响应正文、账号标识或凭据**。

窗口：UTC `2026-12-13T16:00`–`2026-12-14T08:49`（本地 +08 的 12-14 全天），`provider='codex-subscription'`、`client_type='pi'`、`status='success'`、`model='gpt-6.3-astra'` → **93 条**。

- 93 条全部满足 `input_tokens = effective_input_tokens − cache_read_input_tokens`，`usage_estimated`/`effective_input_estimated` 均为 0，`cache_read_input_tokens % 128 == 0` 全部成立（上游按块对齐），3 条缓存读为 0（首轮/未命中会话）。
- 续轮对定义：同 `session_id`（非空、非 `req-` 前缀）、同 provider+model、按 `timestamp,id` 排序相邻、相邻完成时间差 0–120s、本轮 `cache_read_input_tokens > 0`、前后总输入均已知且非估算 → **81 对**。
- 逐轮恒等式 `I − R = (I − P) + (P − R)`（I 本轮总输入、P 上轮总输入、R 本轮缓存读）。中位：未命中 **4,934**、净增 **918**、`P−R` **3,753**；`[4k,6k]` 区间 **54/81**。加权命中率 `14,603,264 / 15,036,325 = 97.12%`。
  **高总命中率与每轮固定几千未命中并不矛盾** —— 命中率由历史体量摊薄，缺口是每轮新增的固定成本。
- 严格子集（`130k ≤ I ≤ 245k` 且 `0 ≤ I−P ≤ 1,024`）→ **43 对**：净增中位 336、未命中中位 **4,317**、`P−R` 中位 **3,762**、落 `[4k,6k]` 33 对、低于 1k 的 **0** 对。
- 示例对：`P=236,559 → I=236,854`（净增 295），`R=232,832`，未命中 `4,022 = 295 + 3,727`。
- 模型指令长度估算（对 `~/.codex/models_cache.json` 用 `tiktoken` `o200k_base` 离线计数，**推断**用，非上游分词）：astra 18,141 字符 / **3,471** tokens；sol 27,750 / **5,410**；luna 17,793 / **3,452**。已核对 `~/.claude-code-router/codex-credentials.json` 缓存的指令与 `models_cache.json` 完全一致。
- 跨版本对照（同口径、同一台机、同一客户端）：`gpt-6-luna` 15 对 `P−R` 中位 **94**（无惩罚）；`gpt-6.2-sol` 727 对 **5,692**（≈ 模板 5,410）。扣掉模板后 astra 与 sol 残差都是 **+282**。
- 另有两条耗时 >180s 的记录未命中仅 50/81，落在时间窗外；`gpt-6.2-sol` 有一会话缺口中位达 18,661，远超模板长度 —— 记入 §3 假设 H4。

### 1.4 与原生 Codex 历史对照（观察，非 A/B）

同一台机器 `~/.codex/sessions` 内一个 `model_provider='openai'` 的 Astra 会话（UTC 12-12 07:20 → 12-13 14:37，934 条去重后有效用量记录）。同口径筛出 **247 对**：净增中位 644、未命中中位 **539**、`P−R` 中位 **−68**（缓存可覆盖上轮输出，故允许为负）、落 `[4k,6k]` **0** 对。

**必须标注的边界**：两组日期、任务、工具集不同，账号是否同一未知，原生样本仅一条会话，且未受 CCR 转换。因此 **539 vs 4,317 不能当作修复收益**，只是「同一模型在同一机器上，走 CCR 才出现固定缺口」的相关性证据。真正的因果判定要靠 §5 的同请求 A/B。

### 1.5 规模与既有坑

改动是**小切片**：插件 1 个纯函数 + 该插件测试，不动 core/UI/DB。已知坑（来自项目记忆与代码注释）：

- **只放 body 键不放头 = 0 命中**（magpie #1473），`managed-runtime.ts` 已按最终键下发头，改动要保持「头 = 最终 body 键」。
- **2026-11-02 事故**：缓存键曾把易变 preamble 卷进摘要，导致逐轮换键、命中率 10%。修复后锚定「稳定指令 + 首个 user 轮」，回归测试见 `packages/plugins/codex/test/finalize-body.test.ts:176-206`。**本次改动若破坏 `stableInstructions` 判定，会以更隐蔽的方式复发同一事故。**
- Pi 会话可并行发请求（压缩 + 用户轮 + 子代理），用量缓存是请求级的，勿改成会话级。

## 2. 外部调研（一手来源，已逐条核实返回 200）

### 2.1 OpenAI 官方规则（权威，决定性）

[Prompt caching 指南](https://developers.openai.com/api/docs/guides/prompt-caching) 原文（本会话抓取页面后抽取，非二手转述）：

> "Use top-level instructions for developer guidance that applies only to the current request. … **Models starting with GPT-6.2, including Astra and Sol, append these instructions after input, beyond eligible cache breakpoints.** You can change them between turns while keeping the earlier prefix eligible for cache reuse. They do not carry over with `previous_response_id`. **OpenAI bills those instruction tokens at the uncached input-token rate on every request, even if you repeat identical instructions. To make reusable instructions eligible for caching, put them in a developer message at the beginning of input.**"

同页两条相关规则：GPT-5.6+ 隐式查找边界包含「**the endpoint of the initial consecutive block of developer messages**」（把指令作为**开头**的 developer 块正是可复用前缀的边界）；最小可缓存前缀为 **1,024 tokens**（GPT-5.6+），隐藏系统内容不计入。API 平面读取价对 GPT-6.3 Astra 等为 0.05×；**订阅平面文档未给出等价计费口径**（见 §6）。

### 2.2 官方 Codex 客户端

[openai/codex PR #51156](https://github.com/openai/codex/pull/51156)（2026-10-05 合并，标题 *Send base instructions as Responses input messages*）：

> "Move base instructions from the top-level `instructions` field into a prefixed `developer` message in `input` for standard Responses requests, matching Responses Lite. Remove the field from HTTP and WebSocket request types…"

Magpie 修复提交进一步指认 `codex-rs/core/src/client.rs` 的 `BaseInstructionsFragment` 把指令置于 input 首位，且**官方客户端不再发送顶层 instructions**。

### 2.3 Magpie：同型问题的 A/B 与修复

- [Magpie #7063](https://github.com/yetone/magpie/issues/7063)（open，2026-11-18）：v0.1.4445、`codex/gpt-6.2-sol`、原生 `POST /v1/responses`，标题即「续接少报告 **5,376** 个缓存 token」；正文含净增 84 token 时 `29,102` 输入仅 `23,296` 命中，以及固定 `prompt_cache_key`、合成消息、A 组顶层 / B 组首条 developer 的实验设计。维护者 11-19 回复确认机制成立，并说明该构建早于修复两个版本。
- [修复提交 `f7e0f68ca`](https://github.com/yetone/magpie/commit/f7e0f68ca215541073ee0b9d75b4613ac20742b6)（2026-11-18，改动 `internal/provider/codex_request.go`、`internal/gateway/responses.go` 等 5 个文件）。提交说明实测（真实 ChatGPT 账号、增长会话的第三轮）：`gpt-6.2-sol` 顶层布局 `1,920 / 8,271` 命中，改为 input 首位后 **6,016**；`gpt-6-sol` 顶层布局 `5,632 / 6,843` 命中（**旧顺序在该模型仍有效**）。并给出门控定义：**`gpt-N.M` 且 `N.M >= 6.2`、以及 `gpt-7` 及以后走新布局；`gpt-6`、`gpt-6.1`、`gpt-5.x`、o 系列及其他厂商模型保持顶层 `instructions`**。原文强调 "The instruction text itself is unchanged; only where it sits moves."，并诚实注明其缓存数字来自对后端的直连双序请求，未经完整客户端链路。
- [Magpie #7738](https://github.com/yetone/magpie/issues/7738)（open）：Anthropic→Responses 转换把 system 放进顶层 `instructions`，同样在 GPT-6.2 上破缓存。**反面/警示价值**：同一根因在不同入口反复出现，转换链路要逐条入口验证，不能只修一处。

### 2.4 其他同类实现

- [OpenCode PR #64542](https://github.com/anomalyco/opencode/pull/64542)（merged 2026-11-17，*fix(ai): send the OpenAI system prompt as a developer message*）：作者报告「GPT-6.2 模型不再缓存 Responses 请求的顶层 `instructions` 字段」，与 §2.1 一致。
- CC Switch [#10516](https://github.com/farion1231/cc-switch/issues/10516) / [#10517](https://github.com/farion1231/cc-switch/pull/10517)（merged 2026-12-13，*fix(proxy): keep GPT-6.3-Astra system prompt cacheable*）：**针对的正是本机在用的 `gpt-6.3-astra`**。作者描述 `cache_read_input_tokens = 0`，根因是其前置 developer 与 `prompt_cache_key` 判定未把 `gpt-6.3-astra` 纳入；维护者在合并评论中报告续聊命中率约 78% → 98–99%。**边界**：该改动同时涉及缓存键逻辑，且环境与 CCR 不同，收益数字不可移植到本设计。

### 2.5 对本项目的适配判断（逐条：外部做法 → 接入点）

| 外部做法 | 本项目现状 | 适配判断 |
| --- | --- | --- |
| 指令放 input 首条 developer、删顶层字段（OpenAI/Codex/Magpie） | `finalize-body.ts:282` 写顶层 | 直接照搬：新增门控谓词 + 前置注入 + 删除顶层 |
| 门控 `gpt-N.M >= 6.2` / `gpt-7+`，其余保持旧序（Magpie） | 无门控，恒写顶层 | 必须做门控；本机 luna（无惩罚）/sol+astra（有惩罚）印证边界存在 |
| 保留指令**全文**，只移位置（Magpie） | 已持有完整模板 | 严禁用截断/删除指令「优化」未命中，那会改变模型行为 |
| 只注入一份指令、避免重复（Sub2API #8930 的教训） | 客户端与模板同首行时会跳过注入（`:275`） | 复用现有去重，但「同首行、不同正文」需另行防护 |
| 键 = 会话稳定值，头与 body 同源（Magpie #1473） | 已实现（`managed-runtime.ts:89-92`） | 保持；改动后键会一次性变化，属预期 |
| Lite / 无指令轮次走原路径（Magpie） | 本插件 MVP 明确**不支持** Responses Lite / `additional_tools`（`finalize-body.ts` 头注 NOT in scope） | 无需 Lite 分支，但要确认无模板时行为不变 |

## 3. 假设清单（按可能性排序，附验证方法与证据）

| # | 假设 | 可能性 | 支持证据 | 反对/未决 | 判定方法 |
| --- | --- | --- | --- | --- | --- |
| **H1** | 模型默认指令位于顶层 `instructions`，6.2+ 被排除在缓存前缀外，逐轮按未缓存计费 | **高（首要）** | 官方指南原文；Codex #51156；Magpie A/B 与修复；OpenCode；CC Switch 同模型；本机 sol/astra 缺口≈模板且 luna 无缺口；扣模板残差同为 +282 | 未经 CCR 同请求 A/B；历史出站体未捕获 | §5 的 A/B（唯一决定性实验） |
| H2 | 每轮在**开头 developer 块内**注入易变内容（时间戳、路径、动态工具说明），把可缓存前缀截断在指令之前 | 中 | 项目记忆记载此前 preamble 曾致命中率 10%；官方规则「开头连续 developer 块结尾」是隐式边界，块内任何变化都截断 | 无法解释 luna 的 94 缺口 | 离线对比相邻出站摘要：developer 块前缀是否逐轮字节一致（只记 hash，不记正文） |
| H3 | 工具定义或历史消息在每轮被重排/改写，破坏前缀匹配 | 中低 | 官方「整段渲染前缀必须匹配」；`openai.responses.transformer.ts` 会重排 tool 项、剥离 `thinking`、截断 orphan 输出 | 无法解释固定 ~3.5k 量级；luna 无缺口 | 同上，对 `tools` 与 `input` 前缀做逐轮 hash 比对 |
| H4 | 会话/账号切换或键重派生导致整段历史失效（如压缩、子代理并发） | 中低 | sol 存在缺口中位 18,661 的会话，远超模板长度；astra 有 `req-` 会话样本 | 不影响 81 对主体的固定量级 | 按 `session_id`/`codex_account_id` 分组看缺口分布；`[4k,6k]` 外样本单独归因 |
| H5 | 缓存过期（TTL）或同机路由未命中 | 低 | — | 12–37s 的连续轮次同样稳定缺 3.5–3.8k；luna 无缺口 | A/B 固定 ttl 与账号，交替顺序重复 |
| H6 | 展示/统计口径重复扣减，虚增未命中 | **已排除** | 93 条逐条满足恒等式、无估算标志、128 对齐全部成立；原生对照口径独立 | — | 已由 §1.3 复算关闭；改公式只会掩盖真实缺口 |
| H7 | 上游按块对齐（128）造成小量固定损失 | 已量化，非主因 | `cache_read_input_tokens % 128 == 0` 全部成立 | 上界 127，无法解释 3.5k+ | 记录进 A/B 期望残差即可 |

## 4. 方案对比与推荐

| 方案 | 改动面 | 侵入度 | 风险 | 判定 |
| --- | --- | --- | --- | --- |
| **A（推荐）** 插件内按模型门控，把模型指令前置为 input 首条 developer，删除顶层字段，并保持缓存键锚定语义等价 | `finalize-body.ts` + 该插件测试 | 仅 Codex 订阅出站形状 | 键一次性失效（每会话首轮重新预热）；门控误判会影响 6.1 及更早模型 | 采纳 |
| **B** 只改 `prompt_cache_key`/会话头（继续换键） | `finalize-body.ts:139-148` | 中 | 键越不稳定命中越差；**与官方根因无关**，且会干扰 H1 归因 | 否决（暂缓） |
| **C** 截断或省略模型指令以降低未命中 | 1 行 | 低 | 改变模型行为与工具纪律，属「用行为换数字」；违反 Magpie「文本不变，只移位置」原则 | 否决 |
| **D** 调整 UI/SQL 的未命中公式 | `usage-store.ts`、`quota.js`、`usageTokens.ts` | 中 | 掩盖真实成本、污染既有可复算文档口径 | 否决 |

**为什么不用更简单的替代**：最省事的是「接受它」或「缩短指令」，但前者与官方文档冲突（该成本是布局选择的结果，不是订阅固有开销），后者牺牲行为换指标；两者都不需要新工具，因此值得明确否决。方案 A 的额外成本只有 1 个纯函数分支与若干测试。

## 5. 详细设计（方案 A）

### 5.1 数据流（改动后）

```
GPT-6.2+（Astra / Sol / 及 gpt-7+）
  input[0]  developer  = 模型默认指令（全文，字节稳定）
  input[1]  developer  = 客户端自有指令（与模板不同时）
  input[2..]           = 原对话项（user/assistant/function_call/…）
  顶层 instructions    = 删除
  prompt_cache_key     = 仍锚定「稳定指令 + 首个 user 轮 + 会话标识」

其他模型（gpt-6、gpt-6.1、gpt-5.x、o 系列、非 OpenAI）
  维持现状：顶层 instructions，input 不动
```

### 5.2 文件级改动清单

| 文件 | 职责与改动 |
| --- | --- |
| `packages/plugins/codex/src/finalize-body.ts` | 新增导出常量/谓词（建议 `codexInstructionsAfterInput(model)`）：解析 `gpt-<N>.<M>[-suffix]`，`N.M >= 6.2` 或 `N >= 7` → 新布局；无小版本（`gpt-6`）或解析失败 → **保守走旧布局**。`finalizeInstructions()` 按谓词分支：新布局时把模型指令（若与客户端指令首行不同则两条）作为开头连续 developer 块注入 `input`，`delete out.instructions`；旧布局保持现逻辑。`stableInstructions` 改为显式「已应用稳定模板」标志（或等价内容摘要），使 :282 的删除不影响 `conversationKey` 锚定 |
| `packages/plugins/codex/src/transformer.ts` | 把门控所需 `model` 传入 `codexFinalizeBody` 选项（与 `getModelInstructions(model)` **同源变量**，不二次解析） |
| `packages/plugins/codex/test/finalize-body.test.ts` | 门控矩阵（6.2-sol / 6.2-astra / 6.3-astra / 6.1 / 6-luna / 未知 slug / 带提供方前缀）；新布局下「无顶层字段、两条 developer 顺序正确、模板全文保留、不重复注入」；相邻两轮 `prompt_cache_key` 相等且与会话隔离；无模板时不变；客户端指令与模板同首行但正文不同时不误删 |
| `packages/plugins/codex/test/protocol.test.ts`、`transformer.test.ts` | 断言头 = 最终 body 键；Responses 与 Chat 两条入口（`/v1/responses`、`/v1/messages`）出站形状一致；工具往返不受影响 |
| 不变 | core 转换层、`usage-store.ts`、`quota.js`、`usageTokens.ts`、Pi 适配器 |

**分阶段（第一步为最小可验证切片）**

1. **切片一（可独立验证，不依赖网关）**：仅纯函数 + 测试。用合成两轮输入断言出站形状与键稳定，跑插件全套。此时未接真实请求，可安全合入（默认对未命中门控的模型零影响）。
2. **切片二（真实 A/B，需你授权）**：在隔离环境（独立 `CCR_CONFIG_DIR` + 独立端口，绝不碰 PID 70268）用固定账号/模型/工具/推理配置发**合成**内容：A 组现状、B 组新布局，各自独立稳定键；首轮原样预热后各追加两轮相同短消息，交替顺序重复多组。记录 `response.completed.usage` 的总输入、缓存读、未命中、重试次数与错误；**只记计数与字段 hash，不落正文与凭据**。
3. **切片三**：判定通过后按发布流程切版本，并在 CHANGELOG/README 记录门控范围与实测收益；同时补上「本机真实 Pi 会话命中率前后对比」的观测口径。

**A/B 通过判据（可证伪）**：B 组在追加轮次的未命中相对 A 组**稳定减少约一个模板量**（astra ≈3.4k、sol ≈5.4k，容差含 128 对齐与 ~300 的已知残差），同时总输入基本不变、工具调用与指令遵循行为不变。若 B 组仅因指令被删短而下降、或续轮无改善、或行为改变 → 判 H1 不成立，回滚并转查 H2/H3/H4。

### 5.3 测试与回归策略

- 单测：门控矩阵、键稳定、注入顺序、去重、无模板、异常 slug。
- 集成：`/v1/responses` 与 `/v1/messages` 双入口、多轮工具往返、并行请求（压缩轮 + 用户轮同会话）。
- 回归纪律（项目规则要求共享组件全量回归）：`packages/plugins/codex` 全套（基线 350 通过）+ core 全套（基线 1,034 通过，`--no-file-parallelism` 单独跑）+ `pnpm build`；**同一 worktree 内严禁并行两个 vitest**（共享确定性 test HOME 会互删导致假失败）。
- 防回归守卫：新增断言禁止「门控为真时顶层 `instructions` 仍存在」。

### 5.4 风险与回滚

| 风险 | 处置 |
| --- | --- |
| 门控误判导致旧模型（6/6.1）命中下降 | 解析失败/无小版本一律保守走旧布局；矩阵测试覆盖 `gpt-6-luna`、`gpt-5.x`、带前缀 slug |
| 缓存键一次性变化（每会话首轮重新预热） | 属预期一次性成本；在 PR 与 CHANGELOG 说明，不做历史回填 |
| 同首行不同正文的模板被去重误删 | 保留首行比较**并**追加内容摘要不等价时的独立注入路径 |
| 上游后续再改规则 | 门控集中一处、显式注释引用官方指南；命中率纳入现有 usage 观测 |
| 回滚 | 纯函数分支 + 无 DB 迁移、无 UI 改动，单提交 revert 即恢复 |

## 6. 盲区与待拍板

**本调研未覆盖 / 证据不足**：

1. **未做 CCR 同请求 A/B** —— H1 目前是最强解释而非已证事实；§5 切片二是决定性步骤，需你授权（会用真实订阅额度，量级为几组短请求）。
2. **历史出站体未捕获** —— 无法逐字节确认已发出请求里 developer 块前缀是否曾变化（H2/H3 的分辨能力有限）。需要新记录器时先定脱敏字段。
3. **订阅扣费口径未知** —— 官方文档只给 API 平面的 0.1×/0.05× 与写入倍率，**未公布 ChatGPT 订阅额度的消耗公式**。因此本文所有「未命中 tokens」**不能换算成额度节省比例**，只能作为相对改善方向。
4. **原生对照只有一条会话** —— 539 vs 4,317 是相关性，不是收益预估。
5. **sol 的 18,661 缺口会话未归因** —— 可能存在 H2/H4 的第二类损失。
6. **128 块对齐** 是已量化的次要常数（上界 127），残差 ~282 的构成尚未定位。

**需要你拍板**：

- 是否授权 §5 的**切片二真实 A/B**（以及是否允许为此建隔离端口/独立配置目录，绝不触碰当前网关 PID 与桌面进程）。
- 门控范围要不要把「`gpt-7` 及以后」也一并纳入新布局（Magpie 纳入了；我们目前无该族模型，倾向纳入以免再犯 #7738 式遗漏）。
- 修复完成后是否顺带处理 `#266/#267` 之后仍待授权的 `scripts/release.sh` 内嵌常量自动断言缺口（与本问题无关，属发版工具）。

> 记忆沉淀建议：本文结论应作为项目记忆 `codex-instructions-after-input-62`（含官方原文、门控定义、本机跨版本对照数字、A/B 判据），待切片二实测后回填「已证实/已修正」。
