# Changelog

## [Unreleased]

### English

- On official OpenAI Responses targets (`https://api.openai.com/v1/responses` — exact `api.openai.com` host over `https` with no credentials/default port and path `/v1/responses`), the `openai-responses` transformer now translates Chat-style request fields that official Responses rejects, so models like `gpt-6.3-astra` (which refuse function tools on Chat Completions even without `reasoning_effort`) can be used via `https://api.openai.com/v1/responses`: top-level `reasoning_effort` is folded into `reasoning.effort` (trimmed, otherwise verbatim including `none`; blank/non-string values ignored) and removed; `reasoning.enabled: false` maps to `effort: "none"` and is never re-enabled by `reasoning_effort`; a non-blank explicit `reasoning.effort` wins over `reasoning_effort` and `summary` is kept (default `auto`) when a `reasoning` object exists; `max_tokens` / `max_completion_tokens` map to `max_output_tokens` with precedence valid native `max_output_tokens` > `max_completion_tokens` > `max_tokens` (only finite numbers > 0; invalid native values never shadow valid Chat caps). The caller's request is only read, so fallback attempts to Chat providers still see `reasoning_effort` and `max_completion_tokens`. Non-official upstreams (Codex `chatgpt.com`, Grok, third-party Responses relays, lookalike hosts) keep their exact pre-existing `openai-responses` behaviour. Pre-existing native `/v1/responses` inbound normalization/bypass limitations in `routes.ts` (dropping `summary`, moving `instructions` to a top-level `system` field that `transformRequestIn` does not convert, and single-transformer bypass skipping conversion) are unchanged and out of scope here; Chat `/v1/chat/completions` and `/v1/messages` clients are fully covered.

### 中文

- 在官方 OpenAI Responses 目标（`https://api.openai.com/v1/responses`——精确 `api.openai.com` 主机、`https`、无凭据/默认端口、路径 `/v1/responses`）上，`openai-responses` 转换器现在会翻译官方 Responses 不接受的 Chat 请求字段，使 `gpt-6.3-astra` 这类模型（在 Chat Completions 上即使不带 `reasoning_effort` 也拒绝函数工具）可通过 `https://api.openai.com/v1/responses` 正常调用：顶层 `reasoning_effort` 写入 `reasoning.effort`（去首尾空白后原值透传，含 `none`；空白/非字符串忽略）并删除；`reasoning.enabled: false` 映射为 `effort: "none"`，不会被 `reasoning_effort` 重新开启；非空显式 `reasoning.effort` 优先于 `reasoning_effort`，有 `reasoning` 对象时 `summary` 保留（缺省 `auto`）；`max_tokens` / `max_completion_tokens` 映射为 `max_output_tokens`，优先级为合法原生 `max_output_tokens` > `max_completion_tokens` > `max_tokens`（仅有限数值且大于 0，非法原生值不遮挡有效 Chat 上限）。调用方原请求不会被改动，回退到 Chat 供应商的尝试仍能看到 `reasoning_effort` 与 `max_completion_tokens`。非官方上游（Codex `chatgpt.com`、Grok、第三方 Responses 中转、相似域名）保持原有 `openai-responses` 行为逐字不变。`routes.ts` 中原生 `/v1/responses` 入站既有的归一化/bypass 限制（丢 `summary`、`instructions` 被改写为顶层 `system` 而 `transformRequestIn` 未将其转回、bypass 跳过转换）不在本次范围内、行为不变；Chat `/v1/chat/completions` 与 `/v1/messages` 入口已完整覆盖。

## [2.3.2464] - 2026-12-29

### English

- The web console's Codex subscription card now offers the service tier selector that so far only existed in the desktop quota panel: Follow request / Standard / Fast is read once per visit, saved with an explicit PUT that echoes the applied tier; when a save's reply is lost (timeout/transport) the stored tier is verified once and reported truthfully — the applied tier with its toast, otherwise the previous value with the stable failure note; a first-ever browser login and a successful model sync read the tier for the fresh session; and an old gateway whose /service-tier answers 404 now gets an update hint instead of a silently hidden feature, while other failed reads still hide quietly and retry on the next visit (the desktop panel's in-place retry button stays desktop-only). The plugin-API error boundary of the web console now carries the HTTP status. This closes the web/desktop parity gap left by the desktop-only selector shipped in 2.3.2438.

### 中文

- 网页控制台的 Codex 订阅卡片现在提供此前只有桌面额度面板才有的服务层级选择器：每次访问读取一次「跟随请求 / 标准 / 快速（Fast）」，保存用显式 PUT 并以响应回显的档位为准；保存的响应丢失（超时/传输中断）时重读一次存储值并如实呈现——已应用则显示成功提示，未应用则保留原值并给出失败文案；首次浏览器登录与「同步模型」成功后为当前会话补读档位；读取失败或网关/插件版本过旧（/service-tier 返回 404）时显示更新提示而非直接隐藏，其余读取失败仍安静隐藏、下次访问自动重试（桌面面板的就地「重新读取」按钮网页卡片不提供）。插件 API 错误边界（网页控制台共享）现在附带 HTTP 状态码。由此补齐 2.3.2438 只做桌面一侧留下的网页/桌面功能差距。

## [2.3.2463] - 2026-12-29

### English

- Kimi Coding Plan quota now distinguishes legacy 5h + 30-day plans from plans with a 7-day limit instead of forcing every response into 5h + 7d. Legacy plans return `usages.limit_5h` and `usages.limit_month_total` / `limit_month_code` without any weekly field, and previously CCR never parsed the 30-day figures and mislabelled the legacy top-level `usage` object as a 7-day quota. The adapter now matches `limits[]` entries by declared window duration, reads exact counts from `detail` first and fills gaps from `usages.*.used_ratio` / `reset_time` (percentage scale `limit = 100`, kept unrounded so every representable ratio below 1 — 0.99996 up to 0.99999999999 — stays strictly under the cap and only ratio ≥ 1 reaches it), ranks fallback keys by completeness (a limit-only placeholder never shadows usable figures), treats negative figures as absent data instead of fabricating 0% usage or a negative quota, and never attributes the windowless legacy top-level `usage` object to any plan window: Kimi removed weekly caps from personal plans entirely (old and new tiers alike), so a 7-day row only appears when the payload carries an explicit weekly window (`usages.limit_7d` / `limit_week` / `limit_weekly` / `limit_1w`, or a 7-day entry in `limits[]` — e.g. enterprise seats). Explicit weekly fields (`usages.limit_7d` / `limit_week` / `limit_weekly` / `limit_1w` or a 7-day entry in `limits[]`) still populate 7d for plans that have it. Probe results now carry `planWindows` (e.g. `["5h","30d"]` or `["5h","7d"]`) which the core admin API, web provider cards, desktop popup and desktop tray all honour so undeclared windows are never rendered from local token counts or local config limits. The Kimi quota request now reuses the shared `fetchJson` request helper (keeping the pre-existing `Accept-Encoding: identity` header and shared proxy dispatcher) and trims the auth token. Router and active-probe quota-exhaustion checks now share one reset-aware helper: a window whose reset has already passed no longer blocks routing or opens the health breaker, for probes that declare their plan windows, ONLY declared windows participate in the exhaustion check (undeclared slots can never be contaminated by local token counts or mirrors), adapters without that metadata keep their pre-existing 5h/7d semantics and never gain a monthly gate (a budget merely mirrored into the monthly fields is not a new breaker), and a quota-exhausted breaker is lifted at routing time once every declared window's reset has passed — routing resumes across a window reset without waiting for the next periodic probe, while independent rate-limit cooldowns and non-quota failures are preserved. On restart, pre-upgrade Kimi cache entries that lack window metadata are dropped when the provider can be identified as Kimi from the current config; unidentifiable entries are kept best-effort until the next successful probe replaces them. The quota cache now persists only a coarse adapter kind — provider endpoints (which can embed credentials) are never written to it.

### 中文

- Kimi Coding Plan 配额现在区分只有 5 小时 + 30 天的老套餐和带 7 天限额的新套餐，不再把所有响应硬套进 5h + 7d。老套餐返回 `usages.limit_5h` 与 `usages.limit_month_total` / `limit_month_code`，没有 7 天字段；此前 CCR 既不解析 30 天用量，又把顶层遗留的 `usage` 对象误当成 7 天额度。现在适配器按 `limits[]` 声明的窗口时长匹配窗口，优先取 `detail` 精确数值，缺失时用 `usages.*.used_ratio` / `reset_time` 补齐（按 limit=100 的百分比刻度、不做任何提前舍入，所有可表示的小于 1 的比值——0.99996 到 0.99999999999——都严格低于上限，只有比值 ≥ 1 才触顶），后备键之间按完整度取候选（只有上限的占位项不会遮挡可用的真实用量），负数一律视为缺失数据（不再伪造 0% 用量或负数额度），且顶层无周期信息的遗留 `usage` 对象不再归入任何套餐窗口：Kimi 已在个人套餐（新老皆然）中整体取消周限额，只有上游返回明确的周窗口（`usages.limit_7d` / `limit_week` / `limit_weekly` / `limit_1w`，或 `limits[]` 中的 7 天项，例如企业席位）才会显示 7 天行。新套餐的明确周限额字段（`usages.limit_7d` / `limit_week` / `limit_weekly` / `limit_1w` 或 `limits[]` 中的 7 天项）照常显示 7d。探测结果新增 `planWindows`（如 `["5h","30d"]` 或 `["5h","7d"]`），Core 管理 API、网页供应商卡片、桌面弹窗和桌面托盘统一据此过滤，未申报的窗口不会再被本地 token 统计或本地配置限额冒充展示。Kimi 配额请求改用共享的 `fetchJson` 请求封装（保留既有的 `Accept-Encoding: identity` 头与共享代理 dispatcher），并对令牌做 trim。路由与主动探测的额度耗尽判断统一走同一个感知 reset 过期的辅助函数：reset 已越过的窗口不再阻断路由或触发健康熔断，申报了套餐窗口的探测只让已申报的窗口参与耗尽判断（未申报槽位不会被本地 token 统计或镜像污染），未申报元数据的适配器保持既有 5h/7d 语义、也不会新增月度拦截（仅把预算镜像进月度字段不构成新的熔断闸门）；额度耗尽熔断在所有已申报窗口的 reset 都已越过时会在路由时直接解除——跨过重置边界后无需等待下一次周期探测即可恢复路由，独立的限流冷却与非配额故障不受影响。重启时，缺少窗口元数据的升级前 Kimi 缓存条目在能够按当前配置识别为 Kimi 时会被丢弃，而不会短暂复活伪造的 7 天额度；无法识别的条目按尽力而为保留，等下一次成功探测覆盖。额度缓存现在只落盘粗粒度的适配器类别标签——供应商端点 URL（可能内嵌凭据）不再写入其中。

## [2.3.2462] - 2026-12-28

### English

- `reasoning` sent to an OpenAI Chat Completions upstream is now mapped to `reasoning_effort` (PR #285). The unified `reasoning` object the Anthropic transformer builds was serialised verbatim, so every such turn on `api.openai.com/v1/chat/completions` was refused with `400 Unknown parameter: 'reasoning'`; the first same-model retry repeated the identical body and failed the same way. The OpenAI transformer now normalises the object only when the upstream base URL is sniffed as Chat Completions: an existing `reasoning_effort` wins, `enabled: false` becomes `none`, a named effort passes through, `max` becomes `xhigh`, numeric `max_tokens` fall back to the shared think-level helper, a bare `enabled: true` becomes `medium`, and an empty object is dropped. Messages and Responses upstreams are untouched, the request body is never mutated (so fallback copies stay intact), and only an adapter that declares `handlesUnifiedReasoning` may take over the mapping — plain parameter transformers (max-token, sampling) keep receiving the normalised body. `xhigh` and `none` are still gated by the model on the OpenAI side and were not exercised against the live model in this release.
- The contributor guide keeps release artifacts and backups out of `~/Documents`, `~/Desktop` and `~/Downloads` (PR #284): stage them under repo-ignored paths (`apps/desktop/src-tauri/target/`, `.artifacts/`, `/tmp`), never under any `dist/` (the npm publish payload), verify other paths with `git check-ignore -v`, delete staged copies only after a SHA-256 match against the published GitHub Release digest, keep one rollback anchor per install in a sibling directory, and list created artifacts in the wrap-up.
- This release is npm-only (shared / core / cli): CCR Desktop stays at 0.1.21 and no plugin version changes. The desktop scope gate was released with an explicit recorded reason (`DESKTOP_SCOPE_ACK`); the desktop source is unchanged in this cut, and the carried desktop update manifest is published automatically by the release workflow.

### 中文

- 发往 OpenAI Chat Completions 上游的 `reasoning` 现在被映射为 `reasoning_effort`（PR #285）。此前 Anthropic 转换器构造的统一 `reasoning` 对象被原样序列化，导致 `api.openai.com/v1/chat/completions` 上的每个此类回合都被 `400 Unknown parameter: 'reasoning'` 拒绝；首次同模型重试重复了同样的请求体，同样失败。OpenAI 转换器现在只在上游 base URL 被识别为 Chat Completions 时归一化该对象：已有的 `reasoning_effort` 优先，`enabled: false` 变为 `none`，具名 effort 原样透传，`max` 变为 `xhigh`，数值型 `max_tokens` 回退到共享的思考档位辅助函数，裸 `enabled: true` 变为 `medium`，空对象被移除。Messages 与 Responses 上游不受影响；请求体从不被原地修改（回退副本保持完整）；只有声明了 `handlesUnifiedReasoning` 的适配器才能接管映射——普通参数转换器（max-token、sampling）继续接收归一化后的请求体。`xhigh` 与 `none` 在 OpenAI 侧仍受模型门控，本版未对真实模型实测。
- 贡献者指南要求把发版产物与备份放在 `~/Documents`、`~/Desktop`、`~/Downloads` 之外（PR #284）：暂存在仓库忽略的路径（`apps/desktop/src-tauri/target/`、`.artifacts/`、`/tmp`），绝不放进任何 `dist/`（npm 发布载荷）；其他路径用 `git check-ignore -v` 核实；暂存副本只有在与已发布 GitHub Release 的 SHA-256 摘要一致后才删除；每个安装目录只保留一个位于同级目录的回滚锚点；收尾时列出本次创建的产物。
- 本版只发 npm（shared / core / cli）：CCR Desktop 保持 0.1.21，插件版本无变化。desktop 范围闸门以记录在案的明确理由（`DESKTOP_SCOPE_ACK`）放行；本版未改动 desktop 源码，桌面更新清单由发版 workflow 自动携带发布。

## [2.3.2461] - 2026-12-23

### English

- Streaming truncation is now judged by the upstream's own terminal signal rather than by delivery (PR #281). An error frame arriving after a real `finish_reason` or an explicit `[DONE]` is late noise and the turn stays a success (the 2026-11-10 behaviour is preserved); an error frame with no such signal ended the stream, so the partial turn is recorded as a failure carrying the upstream message and booked against the provider's health. Previously a Codex stream that delivered text and then died with `response.failed` ("currently overloaded") was booked as a success with no confirmable input, which fail-closed the whole day's totals in the usage UI.
- The transformer no longer fabricates `stop_reason: end_turn` on top of a truncating error, and now forwards a single explicit `event: error` so a half answer is not indistinguishable from a clean end. A bare `finish_reason: "error"` is recognised as truncation, the flag is sticky so a relay that always closes with `[DONE]` cannot launder a truncated turn, and the router-estimated input of a turn that carried no usage frame is labelled estimated — only an input-side usage count clears that marker.
- Fallback bookkeeping now carries the verdict in both directions across the attempt boundary: a native-Anthropic (passthrough) fallback is no longer judged by the previous provider's error frame, and a converted fallback whose own stream truncated is no longer booked as a clean success. A fallback that truncates after delivering content ends the chain rather than replaying a client that is already reading.
- `/v1/responses` now converts non-stream Anthropic bodies correctly, preserving the actual upstream shape (PR #280). `/v1/models` follows the live config and an unresolved route returns a clearer 404 (PR #276). `ccr ui` / `ccr code` never rewrite the existing config on a startup timeout (PR #275).
- The usage view gains a route-prefix filter and a unified partial-token accounting scope shared by the web console and the desktop panel (PR #274). The web daily and model charts keep one caliber per chart: when a bucket cannot produce a total, the whole chart falls back to one named raw unit, the tooltip names the quantity actually drawn, a covered subset keeps its `*` and coverage note even without a denominator, and an unmeasurable bucket renders a dash instead of a fabricated zero (PR #281).
- Desktop: the usage records table splits the model and route columns to match the web table (PR #273), plugin cards show subscription status and the visible model list (PR #277), disabled providers stay selectable in the routing editors (PR #278), and a typed CNY balance gets a 50-yuan balance meter (PR #279).
- Release tooling gains a desktop scope gate and signed update-manifest carry/verify tooling (PR #272); a new doc records Codex subscription cache misses and the 1.0.19 template layout (PR #271).
- This release is npm-only (shared / core / cli): CCR Desktop stays at 0.1.21 and no plugin version changes. The desktop scope gate was released with an explicit recorded reason (`DESKTOP_SCOPE_ACK`) because this cut ships the npm packages only; the desktop source changes are merged and will ship in a later desktop build.

### 中文

- 流式截断现在按上游自己的终止信号判定，而不是按「是否已交付内容」（PR #281）。在真实 `finish_reason` 或显式 `[DONE]` 之后到达的 error 帧属于迟到噪声，该回合仍记为成功（保持 2026-11-10 的行为）；没有这类终止信号的 error 帧则意味着流被错误终止，这个不完整的回合计为失败、带上上游错误信息并计入该供应商健康度。此前 Codex 流在输出内容后以 `response.failed`（"currently overloaded"）中断却被记为成功且没有可确认的输入，导致用量页整天的总量被拉黑。
- 转换器不再在截断错误之上伪造 `stop_reason: end_turn`，并改为转发一次显式的 `event: error`，让半截答案不再与正常结束无法区分。裸 `finish_reason: "error"` 被识别为截断；该标记具有粘性，总是以 `[DONE]` 收尾的中转无法把截断回合洗白；对没有 usage 帧的回合，路由器估算的输入被如实标记为估算——只有上报了输入侧计数才会清除该标记。
- 回退记账现在跨尝试边界双向传递判定：原生 Anthropic（直通）回退不再被上一家供应商的错误帧误判；自身流被截断的转换型回退也不再被记成干净的成功。已交付内容后才截断的回退会终止回退链，不会向正在读取的客户端重放请求。
- `/v1/responses` 现在正确转换非流式 Anthropic 响应体，保留上游真实结构（PR #280）；`/v1/models` 跟随实时配置，未解析的路由返回更清晰的 404（PR #276）；`ccr ui` / `ccr code` 在启动超时后绝不重写已有配置（PR #275）。
- 用量视图新增路由前缀筛选，并让网页控制台与桌面板共享统一的部分 token 统计口径（PR #274）。网页日图与模型图在同一图内保持单一口径：某桶算不出总量时整图回退到一个具名原始单位，悬停说明标注实际绘制的量；覆盖子集即使缺少分母也保留 `*` 与覆盖说明；不可测量的桶显示破折号而非编造的零（PR #281）。
- 桌面端：用量记录表把模型列与路由列拆开以对齐网页表（PR #273）；插件卡片显示订阅状态与可见模型列表（PR #277）；被禁用的供应商在路由编辑器中仍可选择（PR #278）；类型化的人民币余额获得 50 元余额表（PR #279）。
- 发版工具新增 desktop 范围闸门与签名更新清单的携带/校验工具（PR #272）；新增一篇文档记录 Codex 订阅缓存缺失与 1.0.19 模板布局（PR #271）。
- 本版只发 npm（shared / core / cli）：CCR Desktop 保持 0.1.21，插件版本无变化。因本次仅发布 npm 包，desktop 范围闸门以记录在案的明确理由（`DESKTOP_SCOPE_ACK`）放行；desktop 源码改动已合并，将在后续 desktop 构建中一并发出。

## [2.3.2460] - 2026-12-15

### English

- Codex plugin 1.0.19 places the synced template first in the developer messages for GPT-6.x models with an explicit minor version of 2 or higher. This makes the template eligible for prefix caching. Distinct client instructions survive even if the first line matches. Cache savings have not been measured on live subscriptions. (PR #269)
- Both Messages and Responses use the applied template when deriving a cache key. Nonblank client-supplied keys pass through unchanged. Requests without a synced template and models outside this range retain the previous layout.
- Update the Codex plugin separately and restart CCR when convenient to load it. CCR Desktop remains at 0.1.21.

### 中文

- Codex 插件 1.0.19 对明确标注次版本且次版本至少为 2 的 GPT-6.x 模型，将已同步的模板放在首条 developer 消息中，使其有机会命中前缀缓存。即使首行相同，正文不同的客户端指令也会保留。真实订阅的缓存收益尚未实测。（PR #269）
- Messages 和 Responses 两个入口在派生缓存键时都使用实际应用的模板。客户端提供的非空白缓存键会原样透传。未同步模板的请求和范围外的模型沿用原有布局。
- 请单独更新 Codex 插件，方便时重启 CCR 加载新版。CCR Desktop 保持 0.1.21。

## [2.3.2459] - 2026-12-14

### English

- Release-note corrections for 2.3.2458 (PR #266). The published section cited source lines that had already drifted (one pointed at the first line of a comment, the other at a property six lines above the actual write); the notes now name the sites by symbol instead of by line number, because the drift was caused by comment lines inserted above them within that same release. The "~99%" estimate figure now carries a reproducible provenance — the 2026-11-29…2026-12-12 window, counted by UTC day with both endpoints inclusive, 51,616 rows, 2,863 failed rows carrying `input_tokens > 0` against the 5 successful rows this release's rule covers — and states that history is not backfilled. The success-only claim is scoped to the router-derived label, the previously missing CCR Desktop 0.1.21 line is added, and both README version rows carry the same facts.
- The in-code comments now say the same thing (PR #267). The rule is now stated in one voice at the three sites that spell it out — the primary failed-attempt `recordUsage` call in `api/routes.ts`, the shared `recordUsage` sink in `create-server.ts`, and the invariant comment in `request-pipeline.ts` — namely that the router-derived label is success-only and that a provider-reported estimate is not gated on the record's status, though a hard HTTP failure suppresses it too. The fallback failed-attempt writer in `api/routes.ts` carries the first clause and defers to the primary attempt by reference. The previous wording ("the estimate label is success-only", then "applies to any status") overstated the rule in both directions. Comment-only: the minified output of all three files is byte-identical to the previous release.
- Fixes the 2.3.2458 npm packaging defect. Those tarballs were packed from a `dist/` built *before* the version bump, so the CLI's embedded update-check constant still read `2.3.2457` while the package version was `2.3.2458` — every 2.3.2458 install was therefore told an update was available, forever. Functionality was unaffected. 2.3.2459 is built after the bump, and its packed tarball was checked by hand to embed `2.3.2459` before publishing. `scripts/release.sh` does **not** assert this automatically — its pre-publish gates validate manifest versions, file names and changelog rows, never the contents of `dist/` — so building after the bump and checking the embedded constant remain operator responsibilities.
- CCR Desktop stays at 0.1.21 and the Codex plugin stays at 1.0.18. This release changes documentation and comments only, so no new desktop installer and no new plugin build are shipped; the 0.1.21 desktop bundle already carries this runtime behaviour.

### 中文

- 2.3.2458 发版说明勘误（PR #266）。原节引用的源码行号已经漂移（一个命中注释首行，另一个命中写入点上方六行的属性），现改为按符号引用而非行号——漂移的根因正是同一版本在锚点上方插入了注释行。「约 99%」的估算断言现在给出可复现出处：2026-11-29…2026-12-12 窗口、按 UTC 日期计数且含首尾两天、51,616 行，其中带 `input_tokens > 0` 的失败行 2,863 行，对照本版规则覆盖的 5 个成功回合；并明示历史不回填。「仅限成功行」收窄到路由器推导的标签，补上此前漏写的 CCR Desktop 0.1.21 条目，两份 README 版本行事实对齐。
- 源码注释现在与之一致（PR #267）。口径现已在三个把话说全的位置统一表述——`api/routes.ts` 的主失败尝试 `recordUsage` 调用、`create-server.ts` 的共享 `recordUsage` 写入器、`request-pipeline.ts` 的不变式注释——即：路由器推导的标签仅限成功行；供应商自行上报的估算不受记录状态门控，但硬 HTTP 失败同样会抑制它。`api/routes.ts` 的回退失败写入处写明第一条，并以引用方式沿用主尝试的表述。此前措辞（先「估算标签仅限成功行」、后「适用于任何状态」）在两个方向上都说过头了。纯注释改动：三个文件的压缩产物与上一版逐字节相同。
- 修复 2.3.2458 的 npm 打包缺陷。那批 tarball 是用**版本号提升之前**构建的 `dist/` 打的，因此 CLI 内嵌的更新检查常量仍是 `2.3.2457`，而包版本已是 `2.3.2458`——所有 2.3.2458 安装都会永远提示「有新版本」。功能不受影响。2.3.2459 在版本号提升之后构建，其打包产物在发布前经人工校验内嵌常量为 `2.3.2459`。`scripts/release.sh` **并不会**自动断言这一点——它的发布前闸门只校验 manifest 版本、文件名与 changelog 条目，从不检查 `dist/` 内容——因此「先提升版本号再构建」与「核对内嵌常量」仍是发版操作者的职责。
- CCR Desktop 保持 0.1.21，Codex 插件保持 1.0.18。本版只改文档与注释，因此不发布新的桌面安装包、也不重新构建插件；0.1.21 桌面内置运行时已具备本版行为。

## [2.3.2458] - 2026-12-14

### English

- CCR 2.3.2458 with the Codex plugin 1.0.18 fixes the account's Codex model discovery and usage end to end: the pinned `client_version` is raised from 0.170.0 to the account-verified 0.177.4 on **both** planes. Upstream gates the model list on the declared client version — at the old pin, `gpt-6.3-astra` was invisible to model sync, and once visible, every turn naming it was refused outright with 400 `model_not_found` ("The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account") while a real CLI at 0.177.4 streamed it fine. The turn headers (`version` + `User-Agent`) now share one source with the management calls, so the card can never list a model every request then refuses, and the split-brain alias constant is removed. A `CODEX_CLIENT_VERSION` override below the verified floor is clamped to the floor and reported once instead of thrown, because every consumer of that value builds request headers and a throw would break turns while the plugin's consumers swallow or genericize errors anyway.
- Usage records now tell the truth about a turn whose usage frame never arrived: when a successful non-Chat turn has no reported usage, its `input_tokens` column silently fell back to the router's own `req.tokenCount` while the record claimed `usage_estimated = 0` — a precise-looking "129,124" for an estimate. Such rows are now labelled `usageEstimated` at the source, feeding the web dashboard's "N estimated / 估算" badge. The **router-derived** label is success-only by design (a provider-reported estimate is not gated on the record's status, though a hard HTTP failure suppresses it too): the two failed-attempt `recordUsage` call sites in `api/routes.ts` (primary and fallback) and the shared `recordUsage` sink in `create-server.ts` keep their rows unlabelled, now commented at each site so the asymmetry is not "fixed" piecemeal — failed rows enter no token sum. Widening `estimatedCount` to failures stays a separate, conscious decision: in the 2026-11-29…2026-12-12 sample behind the original report (51,616 rows from one account's local usage database, counted by UTC day, both endpoints inclusive) the badge would have grown from 0 to ~2,868 rows — 2,863 failed rows carrying `input_tokens > 0` plus 5 successful ones, i.e. 99.8% failed turns. This release's rule covers only those 5 successful turns; the historical rows stay unlabelled, because there is no backfill. No aggregation semantics change and no data migration: days containing a genuinely unaccountable turn keep rendering the covered subset with " *".
- The Desktop daily-usage chart for the days in the original report keeps rendering the covered subset marked " *"; this release makes new occurrences identifiable, it does not repaint history.
- CCR Desktop 0.1.21 ships this same runtime (bundled core 2.3.2458), so the Desktop usage view reads the labelled rows without installing a separate gateway.

### 中文

- CCR 2.3.2458 携 Codex 插件 1.0.18 端到端修复账号的 Codex 模型发现与调用：`client_version` 钉死值在**两个平面**上从 0.170.0 提升到实测可用的 0.177.4。上游按声明的客户端版本门控模型列表——旧 pin 下 `gpt-6.3-astra` 对模型同步不可见，可见之后每一笔点名它的调用都被直接拒绝（400 `model_not_found`："The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account"），而真实 CLI 在 0.177.4 下流式正常。对话头的 `version` + `User-Agent` 现在与管理调用共用同一版本源，卡片永远不会「列得出但调不通」，分裂的别名常量已删除。低于实测下限的 `CODEX_CLIENT_VERSION` 覆盖值被钳制到下限并告警一次而非抛错——该值的每个消费方都在构造请求头，抛错会打断对话，而插件的消费方会把错误吞掉或泛化掉。
- 用量记录现在如实反映「上游没回 usage 帧」的回合：非 Chat 成功回合无上报用量时，`input_tokens` 列会静默回退到路由器自己的 `req.tokenCount`，记录却写着 `usage_estimated = 0`——一个估算值看起来像精确的 "129,124"。这类行现在在源头被标记 `usageEstimated`，计入网页看板的「N estimated / 估算」徽章。**路由器推导出的**标签仅限成功行是刻意设计（供应商自行上报的估算不受记录状态门控，但硬 HTTP 失败同样会抑制它）：`api/routes.ts` 中两处失败尝试的 `recordUsage` 调用（主尝试与回退尝试）以及 `create-server.ts` 的共享 `recordUsage` 写入器都保持不打标，并已就地加注释，避免被顺手「修齐」——失败行不进任何 token 总量。把 `estimatedCount` 扩到失败行仍是一次需要单独裁定的变更：在原始报告所依据的 2026-11-29…2026-12-12 样本里（单个账号本地用量库，按 UTC 日期计数、含首尾两天，共 51,616 行），该徽章会从 0 涨到约 2,868 行——即 2,863 行带 `input_tokens > 0` 的失败行加 5 行成功行，其中 99.8% 是失败回合。本版规则只覆盖那 5 个成功回合；历史行保持不打标，因为不做回填。无聚合语义变更、无数据迁移：含真正不可确认回合的日子继续渲染带 " *" 的覆盖子集。
- 原报告涉及日期的桌面每日用量图继续显示带 " *" 的覆盖子集；本版让新发生的可识别，不重绘历史。
- CCR Desktop 0.1.21 内置同一运行时（捆绑 core 2.3.2458），桌面用量视图可直接读取新标记的行，无需另外安装网关。


## [2.3.2457] - 2026-12-11

### English

- CCR 2.3.2457 stops routine service restarts from invalidating open routing drafts: `ccr start` / `ccr stop` / `ccr restart` no longer rewrite config.json when a client's takeover state is unchanged, and `restart` no longer disables-then-re-enables clients (two unconditional writes). The write gate compares the semantic [enabled, managed] tuple, genuine drift is repaired once, and later restarts are byte-identical no-ops, so a desktop/web panel opened before a restart keeps a valid draft revision.
- CCR Desktop 0.1.20 rebases routing saves per slot instead of rejecting on any revision move: an unrelated external config write no longer poisons an open draft; only a same-slot move conflicts and names the route key. The edit base is frozen at first edit, re-anchored when the draft's own save is confirmed and when a refresh adopts a changed fallback list, and saves use the gateway's conditional PUT with a single 409 rebase retry. Creating a new alias and the first fallback edit after a refresh no longer spuriously conflict; the preview mirrors the native gate.
- The Desktop daily-usage chart no longer shows a dash for a day containing unknown-caliber records: it falls back to the confirmable covered-subset total marked with " *" and a coverage tooltip (single-day summary included), matching the detail tables and the web console.
- CCR Desktop 0.1.20 rebuilds the bundled runtime with these fixes.

### 中文

- CCR 2.3.2457 让例行服务重启不再使已打开的路由草稿失效：`ccr start` / `ccr stop` / `ccr restart` 在客户端托管状态未变化时不再重写 config.json，`restart` 不再先停用再启用（两次无条件写入）。写入门比较语义 [enabled, managed] 元组，真实漂移只修复一次，之后重启为字节级无操作，重启前打开的桌面/网页面板草稿修订号保持有效。
- CCR Desktop 0.1.20 路由保存改为按槽位 rebase，不再因任何修订号变动而拒绝：无关的外部配置写入不再污染已打开草稿，仅同槽移动报冲突并点名路由键。编辑基线在首次编辑时冻结、草稿自身保存确认后重锚、刷新 adopt 了变化的回退列表时同步重锚；保存走网关条件 PUT 并在 409 时做一次重基重试。新建别名与刷新后首次编辑回退不再误报冲突；preview 与原生门一致。
- 桌面每日用量图对含口径未知记录的天不再显示破折号：回退显示可确认的覆盖子集总量，带 * 与覆盖悬停说明（含单日摘要），与明细表及网页控制台一致。
- CCR Desktop 0.1.20 同步重建内嵌 runtime 携带上述修复。

## [2.3.2456] - 2026-12-10

### English

- CCR 2.3.2456 fixes two web console stalls: an expired session (HTTP 401) no longer leaves the UI hanging forever on "Loading configuration" — the request now rejects and the existing login/error screens take over; the config read is also bounded by a 15-second timeout instead of waiting indefinitely on a stalled gateway. The login screen shows the proper "session expired" message for 401s instead of a dead-end "System Error" card.
- The usage summary's Total Tokens tile no longer shows a permanent dash when only part of the window has accountable token accounting: it falls back to the confirmable covered-subset total, marked with " *" and a "(partial)" label plus a covered-requests tooltip. Marking follows the source of the displayed number — exact and historical-recovered totals stay unmarked — and the cache-hit-rate tile keeps showing the covered-subset rate with its coverage note whenever the subset stands in for the window.
- CCR Desktop 0.1.19 rebuilds the bundled runtime with these fixes.

### 中文

- CCR 2.3.2456 修复网页控制台两处卡死：会话过期（HTTP 401）不再让界面永远停在「加载配置中」——请求改为正常拒绝，由既有登录/错误界面接管；配置读取增加 15 秒超时，网关停滞时不再无限等待。登录页对 401 显示正确的「会话过期」提示，不再落到无出路的「系统错误」卡片。
- 用量汇总的「总 Token」格在窗口内仅部分记录口径可确认时不再永久显示破折号：回退显示可确认的覆盖子集总数，带 * 与「（部分）」标签及覆盖请求数悬停说明。标注跟随显示数字的来源——精确与历史恢复的完整总数不带标注；缓存命中率格在子集为窗口兜底时继续显示子集命中率并保留覆盖说明。
- CCR Desktop 0.1.19 同步重建内嵌 runtime 携带上述修复。

## [2.3.2455] - 2026-12-09

### English

- CCR 2.3.2455 fixes Volcengine Coding Plan quota handling during reward campaigns. The quota adapter now honours the `Cap` ceiling reported by `GetCodingPlanUsage` (for example 130 with `RewardTotalPercent` 30) instead of a hard-coded 100, so usage above 100 % of the nominal plan no longer trips the 5-hour exhaustion breaker and parks the provider for the rest of the window while upstream is still serving. Only a finite `Cap` above 100 is honoured and it is bounded, so an implausible value cannot disable exhaustion detection, and a campaign ending lowers `Cap` back to 100 with no code or config change. Other percentage-quota providers are unchanged.
- CCR Desktop 0.1.18 rebuilds the bundled runtime with this fix.

### 中文

- CCR 2.3.2455 修复火山 Coding Plan 在奖励活动期间的配额处理：配额适配器改为采用 `GetCodingPlanUsage` 返回的 `Cap` 上限（例如 130，对应 `RewardTotalPercent` 30），不再写死 100，用量超过名义套餐的 100% 时不再触发 5 小时耗尽熔断、在上游仍正常服务时把供应商停用整个窗口。仅接受大于 100 的有限 `Cap` 并设上限护栏，异常值不会让耗尽检测失效；活动结束后 `Cap` 回到 100 即自然恢复，无需改代码或配置。其他百分比配额供应商不受影响。
- CCR Desktop 0.1.18 同步重建内嵌 runtime 携带此修复。

## [2.3.2454] - 2026-12-09

### English

- Qoder plugin 0.3.9 self-heals an expired access-token latch: before refusing a request it attempts one throttled (30 s), single-flighted PAT re-exchange, so a single upstream 401 no longer locks the provider until reconnect or restart. A successful exchange clears the latch, a refused PAT or transient upstream error is surfaced honestly instead of being overwritten with a generic 401, and the 429 cooling gate is unchanged.
- CCR Desktop 0.1.17 names the exact routing target and reason when a routing save fails — unknown provider, disabled provider, model not listed, or invalid format — instead of the generic "Routing choice is no longer available". Names are truncated and control characters sanitized, and these diagnostics are no longer mislabelled as a stale-revision conflict.
- Desktop usage tables now render a marked partial figure instead of a dash when only some successful records in a bucket have a confirmed input caliber: the covered subset is shown with a ` *` marker, a per-cell hover note (covered n of N successful requests) and a table footnote. Fully-known buckets render byte-identically, buckets without coverage still show a dash, fail-closed totals are unchanged, and the web UI is unaffected.
- CCR Desktop 0.1.17 rebuilds the bundled runtime with these fixes.

### 中文

- Qoder 插件 0.3.9 支持访问令牌锁存过期自愈：拒绝请求前会做一次限速（30 秒）、单飞的 PAT 重交换，单次上游 401 不再把供应商锁死到重连或重启。交换成功即清除锁存；PAT 被拒或上游临时故障会如实上抛，不再被泛化为 401；429 冷却门控不变。
- CCR Desktop 0.1.17 在路由保存失败时给出具体目标与原因——未知供应商、供应商已停用、模型未列出或格式非法——不再是笼统的「路由选项已失效」。名称做截断与控制字符净化，这类诊断不再被误标为「版本过期」冲突。
- 桌面用量表在某个桶仅部分成功记录口径可确认时，显示带标记的部分数值而非破折号：可确认子集以 ` *` 标记渲染，每格悬停注明「部分覆盖 n / N 次成功请求」并附表下注释。口径完整的桶渲染字节不变，无覆盖信息的桶仍显示破折号；fail-closed 总量口径不变，网页端不受影响。
- CCR Desktop 0.1.17 同步重建内嵌 runtime 携带上述修复。

## [2.3.2453] - 2026-12-07

### English

- CCR 2.3.2453 fixes a routing hijack on /v1/messages and /v1/responses: an explicit provider,model request is no longer re-owned by an earlier provider in the configuration that merely re-exposes the same model id. Only the named provider may canonicalize its own catalog spelling; bare model names keep first-owner semantics, and Router.models mapping, strict project mode and family-routing precedence are unchanged.
- When the named provider does not list the requested model, the request follows the documented family-mapping / fallback precedence instead of being silently re-owned by a different provider.
- CCR Desktop 0.1.16 rebuilds the bundled runtime with this fix; no other desktop behavior changes.

### 中文

- CCR 2.3.2453 修复 /v1/messages 与 /v1/responses 的路由劫持：显式 provider,model 请求不再被配置中靠前、仅重名暴露同一模型 id 的其他供应商认领。只有被点名的供应商可以做自家目录拼写规范化；裸模型名保持 first-owner 语义，Router.models 映射、严格项目模式与家族路由优先级均不变。
- 被点名供应商未列出所请求模型时，请求按既有文档的家族映射/回退优先级处理，不再被其他供应商静默改派。
- CCR Desktop 0.1.16 同步重建内嵌 runtime 携带此修复；桌面无其它行为变化。

## [2.3.2452] - 2026-12-07

### English

- CCR Desktop 0.1.15 shows Qoder subscription, add-on, shared and dedicated-model credits in the Quota tab with Qoder plugin 0.3.8. The international and China sites have independent cards.
- Each dedicated package shows its own remaining credits and expiry. Exhausted balances display zero. Expired, disabled and malformed packages are excluded.
- The desktop checks the plugin connection around each usage read. A failed connection check or a changed account clears the quota rows. Cached observations carry their original timestamp and a warning.

### 中文

- CCR Desktop 0.1.15 搭配 Qoder 插件 0.3.8，可在「额度」页查看订阅、额外、共享及专属模型积分。国际站和中国站分别展示。
- 专属积分包逐笔显示剩余积分与到期时间。已用尽的余额显示为零。过期、禁用或数据异常的积分包会被过滤。
- 桌面在查询用量前后核对插件连接。连接校验失败或账号发生变化时清空额度行。缓存数据会保留采样时间并标注提示。

## [2.3.2451] - 2026-12-03

### English

CCR 2.3.2451 and CCR Desktop 0.1.14 are a packaging correction for 2.3.2450 / 0.1.13. The npm artifacts of 2.3.2450 were built before the version bump, so the CLI binary still embedded the 2.3.2449 version constant: the update checker reported an update forever and the UI could loop on "update available" while reinstalling the same bytes. 2.3.2451 rebuilds every artifact after the bump (the embedded version now matches the published one) and carries the exact same functional changes as 2.3.2450 — the Aliyun Token Plan quota fix (caller-workspace scoping and the monthly "30 days" window) and Desktop drag-to-reorder fallback lists. Desktop 0.1.14 rebuilds the bundled runtime on both platforms for consistency; no other behavior changes.

### 中文

CCR 2.3.2451 与 CCR Desktop 0.1.14 是对 2.3.2450 / 0.1.13 的打包修正。2.3.2450 的 npm 产物在升版之前构建，CLI 二进制内嵌的版本常量仍是 2.3.2449：更新检查永远提示有新版，UI 可能在「立即更新」后重装同样的字节并再次提示，形成循环。2.3.2451 在升版之后重新构建全部产物（内嵌版本与发布版本一致），功能改动与 2.3.2450 完全相同——阿里云 Token Plan 用量修复（调用方工作区归属 + 月度「30 天」窗口）与桌面回退列表拖拽排序。Desktop 0.1.14 同步重建两平台的内嵌 runtime 保持一致；无其它行为变化。


## [2.3.2450] - 2026-12-03

### English

CCR 2.3.2450 and CCR Desktop 0.1.13 fix the Aliyun Token Plan quota display and add drag-to-reorder for Desktop fallback lists. The Aliyun console adapters no longer send a hardcoded workspace id (switchAgent) that belonged to a single account and rejected every other account with BailianGateway.Workspace.NotAuthorised; omitting it lets the gateway resolve the caller's own default workspace. Solo token plans that meter a single monthly window (per1MonthPercentage / per1MonthResetTime) are now parsed into the dedicated monthly slot and render as the "30 days" window instead of returning no data, and the monthly reset is kept out of the 5h/7d staleness checks so it can never expire or relabel unrelated windows. In the Desktop control center, fallback lists on the routing tab and custom project routes can be reordered by dragging a new handle (Pointer Events, same-list only, 4px threshold, drop indicators, Escape / pointer-cancel / blur all cancel the drag); the existing arrow buttons share the same reorder path, dragging never auto-saves, and read-only, busy or single-item lists keep the handle disabled.

### 中文

CCR 2.3.2450 与 CCR Desktop 0.1.13 修复阿里云 Token Plan 用量显示，并为桌面回退列表新增拖拽排序。阿里云 console 适配器不再发送写死的工作区 id（switchAgent）——该常量只属于单一账号，其它账号一律被 BailianGateway.Workspace.NotAuthorised 拒绝；省略后由网关解析调用方自己的默认工作区。按月计量的单人套餐（per1MonthPercentage / per1MonthResetTime）现在解析进专用月度槽位，显示为「30 天」窗口而不再返回空数据；月度重置时间不再进入 5h/7d 的过期判定，不会误杀或误标其它窗口。桌面控制中心的路由页与项目自定义路由的回退列表可拖动新增的手柄排序（Pointer Events、仅限同列表、4px 阈值、放置指示线，Escape / 指针取消 / 失焦均取消拖拽）；原有箭头按钮与拖拽共用同一排序路径，拖拽不会自动保存，只读、忙碌或仅一项的列表手柄保持禁用。


## [2.3.2449] - 2026-12-03

### English

CCR 2.3.2449 and CCR Desktop 0.1.12 contain two reliability fixes. Chat Completions requests that fail with HTTP 401 (a provider's revoked or expired credential) now follow the normal retry and fallback chain instead of aborting immediately: the same payload is valid for another provider, so the router retries once, moves the session to a healthy fallback model, and isolates the failing provider/model in the health store instead of locking every request onto the dead key. This mirrors the HTTP 402 handling from 2.3.2448; managed-plugin account budgets and the 400/403 request-rejection semantics are unchanged. The Desktop control center's usage records table renames the model column to Route and renders the full originalModel → model → upstreamModel chain as wrapped text instead of truncating it, so fallback and family-routing hops are fully visible.

### 中文

CCR 2.3.2449 与 CCR Desktop 0.1.12 包含两项可靠性修复。Chat Completions 请求遇到 HTTP 401（供应商凭据被吊销或过期）时不再直接中止，而是走正常的重试与回退链：同一请求对其他供应商仍然有效，因此路由器会重试一次、把会话切到健康的备用模型，并将失败的供应商/模型写入健康隔离，不再让每个请求都死锁在失效的 key 上。这与 2.3.2448 对 HTTP 402 的处理保持一致；托管插件的账号预算与 400/403 的请求拒绝语义均不变。桌面控制中心的调用记录表将「模型」列改名为「路由」，并把完整的 originalModel → model → upstreamModel 链以自动换行的文本完整展示，不再截断，回退与家族路由的跳变全程可见。


## [2.3.2448] - 2026-12-02

### English

CCR 2.3.2448 and Qoder plugin 0.3.7 bring three changes. Chat Completions requests that fail with HTTP 402 (a provider account's exhausted balance) now follow the normal retry and fallback chain instead of aborting immediately: the router can move the session to a healthy model and the failed one is isolated in the health store, so an unpaid primary can no longer lock every request into an error loop; a 402 raised mid-chain also no longer aborts the remaining fallback candidates, and 400/403 request-rejection semantics are unchanged. The Qoder international site (qoder.com) gains the daily **Check in** action and automatic daily check-in on its card — the campaigns page accepts the PAT job token, so both sites claim credits with one click or on the same local-midnight schedule as Qoder CN (first attempt 1-10 minutes after activation, then next midnight plus 0-45 minutes of jitter, at most five retries a day). The Antigravity TOS compliance of gemini-agy-acp is now audited in docs/design/agy-tos-compliance.md (unmodified binary, ACP-only surface, no internal APIs, single account) with a regression test suite pinning those invariants.

### 中文

CCR 2.3.2448 与 Qoder 插件 0.3.7 包含三项改动。Chat Completions 请求遇到 HTTP 402（供应商账户余额耗尽）时不再直接中止，而是走正常的重试与回退链：路由器可把会话切到健康模型，失败模型会进入健康隔离，欠费主路由不再把每个请求锁进报错循环；回退链中候选模型返回 402 也不再中断后续候选，400/403 的请求拒绝语义保持不变。Qoder 国际站（qoder.com）卡片新增每日「签到」按钮与自动签到——campaigns 页面接受 PAT 换取的 job token，两站点可一键领取积分，或使用与 Qoder CN 相同的本地午夜调度（激活后 1-10 分钟首次签到，之后下一个午夜加 0-45 分钟抖动，每日最多重试 5 次）。gemini-agy-acp 的 Antigravity TOS 合规性已整理为 docs/design/agy-tos-compliance.md 审计文档（不修改二进制、仅 ACP、不用内部 API、单账号），并配套防回归测试固定这些约束。


## [2.3.2447] - 2026-12-02

### English

CCR 2.3.2447 and Qoder plugin 0.3.6 show the upstream model display names in the Qoder subscription cards instead of raw routing keys. Visible chips keep the key as a tooltip, hidden rows show both name and key, and missing or blank names fall back to the key. Hide and restore actions still use the stable routing key.

### 中文

CCR 2.3.2447 和 Qoder 插件 0.3.6 将 Qoder 订阅卡片的模型显示改为上游展示名，不再只显示路由键。可见模型 chip 的悬停提示保留路由键，隐藏列表同时显示展示名与路由键，名称缺失或为空白时回退到路由键；隐藏与恢复操作仍使用稳定的路由键。

## [2.3.2446] - 2026-12-01

### English

CCR 2.3.2446 and Gemini OAuth 1.0.15 normalize missing image MIME types across Anthropic tool-result and user images, Gemini inline/file data, and the OAuth plugin. Gemini requests no longer lose inlineData.mime_type or emit data:undefined image URLs. The web console now reports a successful configuration save followed by a Desktop-managed restart as a warning with instructions to restart from CCR Desktop, instead of a misleading save failure.

### 中文

CCR 2.3.2446 和 Gemini OAuth 插件 1.0.15 为 Anthropic 工具结果与用户图片、Gemini inline/file 数据以及 OAuth 插件统一补齐缺失的图片 MIME 类型。Gemini 请求不再丢失 inlineData.mime_type，也不再生成 data:undefined 图片链接。网页控制台在配置已保存、但网关由 CCR Desktop 托管而无法通过网页重启时，改为显示警告并引导到桌面端重启，不再误报配置保存失败。

## [2.3.2445] - 2026-11-30

### English

CCR Desktop 0.1.9 adds a per-provider enable/disable switch to the control center's provider cards. Toggling writes only the `enabled` field and re-reads the configuration to verify, managed (plugin-owned) providers keep the switch disabled with a hint to manage them from the plugin card, and a failed toggle rolls the switch back with the error shown on the card.

### 中文

CCR Desktop 0.1.9 为控制中心的供应商卡片新增独立的启用/停用开关。切换只写入 `enabled` 字段并回读配置校验；托管（插件自管）供应商的开关保持禁用并提示到插件卡片管理；切换失败时开关回滚并在卡片上显示错误。

## [2.3.2444] - 2026-11-30

### English

CCR Desktop 0.1.8 uses the web console’s Deep Nebula light theme in the control center, menu bar panel, and connection help. Usage charts use blue bars, quota meters stay red at high usage, and keyboard focus remains visible on the selected tab.

### 中文

CCR Desktop 0.1.8 将网页控制台的 Deep Nebula 浅色主题应用到桌面控制中心、菜单栏弹窗和连接帮助页。用量图表使用蓝色柱条，高用量额度条保留红色提示，选中标签页的键盘焦点清晰可见。

## [2.3.2443] - 2026-11-28

### English

CCR Desktop 0.1.7 adds LiteLLM per-key budget and CNY support. A LiteLLM relay provider can be configured to report the budget and spend of its own API key rather than only the user budget, and the quota display currency is configurable (CNY or USD), shown in the configured currency on the provider quota cards in the web console and the desktop control center. Windows x64 Desktop 0.1.7 is available as a signed update to 0.1.6.

### 中文

CCR Desktop 0.1.7 新增 LiteLLM 按 key 预算与人民币支持。LiteLLM 中转供应商可配置为上报所设 API key 自身的预算与已用额度，而不再只有用户预算；额度显示币种可配置（人民币或美元），网页控制台与桌面控制中心的供应商额度卡片按所选币种显示金额。Windows x64 桌面客户端 0.1.7 提供从 0.1.6 升级的签名更新。

## [2.3.2442] - 2026-11-27

### English

CCR Desktop 0.1.6 adds searchable provider/model choices for routes and fallbacks, searchable transformer names, and usage filters for client, provider and model. Daily usage bars fit the window width. Switching windows preserves the current provider draft.

### 中文

CCR Desktop 0.1.6 支持搜索路由目标和回退模型、按名称查找转换器，以及按客户端、供应商和模型组合筛选用量。每日用量柱状图随窗口宽度换行。切换窗口时保留正在编辑的供应商配置。

## [2.3.2441] - 2026-11-27

### English

CCR Desktop 0.1.5 and the Codex 1.0.17 plugin add a confirmed usage reset on the Codex subscription card. The desktop usage panel recovers historical totals and daily charts and keeps the horizontal scroll control visible for call records. Web usage charts support daily and model views, calendar-day filters, and model rankings of up to 50 entries.

### 中文

CCR Desktop 0.1.5 和 Codex 插件 1.0.17 支持在 Codex 订阅卡片确认重置用量。桌面用量面板恢复历史汇总与每日图表，调用记录支持浮动横向滚动条。网页用量页支持每日与按模型切换、自然日筛选，以及最多 50 项的模型排行。

## [2.3.2440] - 2026-11-27

### English

Windows x64 Desktop 0.1.4 is available as a signed update to 0.1.3. Open Settings to check for the update, then choose Update now.

### 中文

Windows x64 桌面客户端 0.1.4 提供从 0.1.3 升级的签名更新。在设置里检查更新后，点击「立即更新」即可安装。

## [2.3.2439] - 2026-11-27

### English

CCR Desktop 0.1.3 for Windows x64 adds signed updates. Install this first version manually. The control center can then check for a later version and offer to download and install it.

### 中文

Windows x64 版 CCR Desktop 0.1.3 新增签名更新。首次需要手动安装，之后控制中心可检查新版，并提示下载安装。

## [2.3.2438] - 2026-11-26

### English

CCR Desktop 0.1.2 and the Codex 1.0.16 plugin add a service tier selector to the Codex subscription card. Follow Request is the default. Select Fast to send `priority` on subsequent subscription requests, or Standard to use the upstream default.

### 中文

CCR Desktop 0.1.2 和 Codex 插件 1.0.16 在 Codex 订阅卡片新增服务层级选择。默认跟随请求，选择「快速（Fast）」后，后续订阅请求会发送 `priority`。选择「标准」可使用上游默认层级。

## [2.3.2437] - 2026-11-26

### English

- CCR Desktop adds a Windows x64 installer, launch at login, general settings, provider and plugin management, project search, and automatic usage refresh. This release also updates quota reporting, usage accounting, and Gemini and Codex request handling.
- The desktop usage tab refreshes every 30 seconds while open. The charts support weekly and all-time views, and the call records retain their horizontal scroll position across refreshes.
- Quota reporting covers Step Plan, LiteLLM relay budgets, and the Volcengine monthly window. The web settings form preserves stored Coding Plan credentials on unrelated saves.
- Family routing skips Agy for tool requests on the Anthropic and Chat paths. Explicit Agy requests can still use caller-provided tools.

### 中文

- CCR Desktop 新增 Windows x64 安装包、登录启动、通用设置、供应商与插件管理、项目搜索及用量自动刷新。本版也更新了额度展示、用量统计和 Gemini、Codex 的请求处理。
- 用量页打开时每 30 秒刷新。图表支持最近七天和全部历史，调用记录刷新后保留横向滚动位置。
- 额度展示涵盖 Step Plan、LiteLLM 中转用户预算和火山月度窗口。网页端保存其他配置时保留已有的 Coding Plan 凭据。
- Anthropic 和 Chat 的家族路由会为带工具的请求跳过 Agy。显式选择 Agy 时仍可使用调用方提供的工具。

## [2.3.2436] - 2026-11-24

### Added

- **Tool calling for the Agy ACP provider** (`@wengine-ai/ccr-provider-gemini-agy-acp` 0.2.0): a request that declares tools used to be rejected with `400 agy_unsupported_request`, so a caller routed to Agy for tool use fell back to another provider for that turn. It is now served. The plugin publishes the caller's tools to the agent through an MCP server bound to `127.0.0.1` (ephemeral port, random bearer token compared with `timingSafeEqual`, 1 MiB body / 64 tools / 64 KiB per schema caps); the agent raises a call, the caller receives it as `tool_calls`, and a follow-up request carrying the caller's results resumes the **same** ACP turn instead of starting a new conversation. The agent never executes anything — every tool result is one the caller returned, and a missing answer is reported back as an error rather than hanging the turn. The bridge descriptor, its token and the tool schemas travel only to the agent subprocess through `session/new`, never into a caller response, usage record or log. A tool set the agent cannot serve is an explicit `400` naming the reasons rather than a silent answer. Parked calls are keyed per caller (a resume only resumes the bridge whose parked calls are exactly the ones it answers, a strict bijection), any other turn avoids a worker holding a live parked call, and the default worker count is 2 because a parked call holds its worker warm. Tool requests are skipped for a family's text-only Agy candidate without booking an attempt or penalising health, so a tool request still reaches the family's capable providers.
- **Agy provider chain**: the management card drives the full opt-in flow (connect / disconnect / model sync / per-model hide) over loopback-only admin routes, with a non-reversible credential fingerprint instead of any key material; agy is auto-installed on first use when enabled (pinned vendor manifest, HTTPS-only, SHA-512 verified, payload allowlist), and installing never enables the provider — Connect stays the only enabling action. Google-account (OAuth personal) login is verified with a real bounded ACP handshake rather than `--version` alone, and the account email shown on the card comes exclusively from that handshake.

### Fixed

- **A stable upstream code survives a Chat stream error in the usage row.** A provider that reports a code-shaped error inside an HTTP 200 stream lost it, recording only `Chat stream returned an error`. The code is now kept; free-form upstream prose still is not, so usage rows and health messages never echo upstream text.
- **Usage accounting for Chat completions**: the final outcome is attributed to the provider that actually served it (including after failover), rejected and incomplete completions are recorded instead of silently dropped, and a terminal upstream 400 is booked once without a health penalty.
- **Codex rejection of streaming Chat requests that ask for token usage**: the Chat-only `include_usage` field is removed when converting to Responses.
- **Family routing with an empty default** resolves through its configured fallbacks instead of returning `404 provider_not_found` before reaching them.
- **Legacy Chat function calling** (`functions` / `function_call`) is recognised when deciding whether a route can serve a request.

## [2.3.2435] - 2026-11-23
