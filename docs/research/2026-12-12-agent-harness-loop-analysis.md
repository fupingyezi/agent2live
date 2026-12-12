# Agent Harness 对比分析：以 Agent-Loop 为主线

> 调研对象：Claude Code / Claude Agent SDK、OpenAI Codex CLI、DeepSeek Harness，对照 agent2live 当前 `packages/agent-runtime`
> 调研日期：2026-12-12
> 主线：一次 agent-loop 从「认领输入」到「写入终态」经过的全部环节；每一层（上下文、工具、策略、审批、恢复、编排）都由这条环串联，所以问题按环上的位置归类，而不是按模块目录归类
> 取证：当前项目结论均带 `文件:行号`；三家结论来自官方文档、官方仓库源码与工程博客，逐条标证据强度

---

## 0 先给结论

agent2live 的 harness 不是「设计很差」，而是**把工程预算几乎全押在了可证明性上**——append-only 事件链、链式 hash、四重恢复校验、租约护栏、fail-closed 策略，这套在三家基准里都找不到同粒度对手。代价集中在环的**中段**：Provider 调用与工具执行的容错层偏薄，扩展点形同虚设，编排把并发能力锁死在串行等待里。

按「对 agent-loop 主链的损害」排序，五个最该动的地方：

| 优先级 | 问题                      | 在环上的位置       | 一句话后果                                                        |
| ------ | ------------------------- | ------------------ | ----------------------------------------------------------------- |
| P0     | Provider 调用无重试与退避 | 环节 5 请求模型    | 一次 429/5xx 或瞬时断连直接杀死整个 run，前面几十步全废           |
| P0     | `ToolHook` 无生产挂载者   | 环节 8 执行工具    | 无法在工具前后挂确定性校验与「验证回路」，硬规则只能靠 prompt     |
| P1     | 编排同步阻塞等子 run      | 环节 8 之 dispatch | `fanOut` 策略形同虚设，多 agent 退化为串行，父上下文全程占用      |
| P1     | 无摘要式 compaction       | 环节 3 压缩边界    | 长会话只能折 tool result，触顶直接 `CONTEXT_BUDGET_EXCEEDED` 失败 |
| P1     | 停止原因不分类            | 环节 6 响应解析    | `content_filter`、`tool_calls` 等终态被当成普通输出，错误归因丢失 |

> [!NOTE]
> 与项目已有的 `docs/reviews/2026-12-05-agent-harness-review.md` 的分工：那份评审覆盖 26 条、以「模块」为轴，且其中 P0（每步 JSON 模式、12k 上限、结构化输出、schema 双轨、Skill 全文注入等）在当前代码里**已全部整改**。本文不重复这些已修项，只聚焦仍未解决、且只有放到 agent-loop 全局才看得清的结构性问题。

---

## 1 调研口径与证据分级

### 1.1 三家基准各自解决什么问题

| 基准                    | 定位                                               | 循环唯一真源                                                                | 循环实现形态                                                            | 扩展机制                                                                           |
| ----------------------- | -------------------------------------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Claude Code / Agent SDK | 终端原生编码 agent，强调「给模型一台电脑」         | 内存消息数组 + transcript 文件；SDK 侧有 `tool_runner` 的 client compaction | `async function* query()` 生成器，约 1730 行承载流式、工具、压缩、恢复  | System Prompt + Hooks（PreToolUse / PostToolUse / Stop）+ MCP + Skills + Subagents |
| Codex CLI               | Rust 重写的本地 agent，强调内核级沙箱与权限分档    | Session → Turn → Step 三级快照，Step 持请求级快照                           | 事件驱动的Tokio 异步循环，协议/事件/工具/沙箱分层                       | config.toml + AGENTS.md 链 + MCP + Skills + Plugins + 可插拔 sandbox provider      |
| DeepSeek Harness        | 「Model + Harness = Agent」，一切皆插件            | append-only SessionEvent 日志，`deriveMessages()` 派生历史                  | `agent-loop` 是可替换的 driver，插件只依赖 `agent` 接口，不依赖循环本身 | Cordis 插件树 + seam（Service/Provider/Consumer）+ 大量 waterfall 事件             |
| agent2live（本仓库）    | 桌面应用内统一 harness，强调可审计与候选不直写业务 | append-only durable 事件链 + 每步 checkpoint + hash 链                      | `runLoop()` 单个 async 函数 1912 行，`harness.ts` 门面 3202 行          | `AgentDefinition` 定义式 + Tool Registry/Hook + Skill Runtime + 领域 scope 注册    |

### 1.2 本文的证据强度

- <span class="ev ev-a">实证</span>：当前项目代码可直接定位到行号，或官方文档/源码明确写出。
- <span class="ev ev-b">推断</span>：由已证实事实推出的后果，可靠性高但未经运行时压测。
- <span class="ev ev-c">待确认</span>：现有材料不足以定论，需要运行时数据或作者确认。
- <span class="ev ev-x">作者确认</span>：由作者在 2026-12-12 明确回答，用于给悬置项定性；代码事实仍单独标 <span class="ev ev-a">实证</span>。

> [!NOTE]
> 三家的设计细节分层级：`官方` 表示来自官方文档或官方仓库源码；`三方` 表示来自可信度较高的第三方源码拆解。本文不把三方转述当作官方事实。

---

## 2 当前 agent-loop 全景：十一站

先把循环骨架摆出来，后面每一节都对应图中的一个编号站。所有行号出自 `packages/agent-runtime/src/loop/engine.ts`（下称 `engine.ts`）与 `harness/harness.ts`（下称 `harness.ts`）。

<!--FIG:loop-->
<figure class="fig">
<svg viewBox="0 0 860 507" width="860" height="507" xmlns="http://www.w3.org/2000/svg" role="img" font-family="-apple-system,BlinkMacSystemFont,'PingFang SC','Hiragino Sans GB','Microsoft YaHei',sans-serif">
<rect x="12" y="8" width="836" height="491" rx="10" fill="#fbfcfc" stroke="#d8e2e0" stroke-width="1"/>
<text x="26" y="22" font-size="12.5" fill="#22302e" font-weight="bold">agent-loop 一次运行经过的十一站（徽标 = 与三家基准的相对位置）</text>
<rect x="26" y="32" width="808" height="34" rx="7" fill="#ffffff" stroke="#d8e2e0" stroke-width="1"/>
<rect x="34" y="38" width="22" height="22" rx="6" fill="#fbeee5" stroke="#b4541f" stroke-width="1"/>
<text x="45" y="53" font-size="12" fill="#b4541f" text-anchor="middle" font-weight="bold">1</text>
<text x="74" y="54" font-size="13" fill="#22302e" font-weight="bold">认领输入</text>
<text x="224" y="54" font-size="11.5" fill="#5c6b68">inbox.claim → steer / inject</text>
<rect x="692" y="39" width="46" height="20" rx="5" fill="#fbeee5" stroke="#b4541f" stroke-width="1"/>
<text x="715.0" y="53" font-size="11" fill="#b4541f" text-anchor="middle" font-weight="bold">弱</text>
<line x1="45" y1="67" x2="45" y2="74" stroke="#0d7a6a" stroke-width="1.4"/><polygon points="42.1,67.6 47.9,67.6 45,74" fill="#0d7a6a"/>
<rect x="26" y="75" width="808" height="34" rx="7" fill="#ffffff" stroke="#d8e2e0" stroke-width="1"/>
<rect x="34" y="81" width="22" height="22" rx="6" fill="#e7f2ef" stroke="#0d7a6a" stroke-width="1"/>
<text x="45" y="96" font-size="12" fill="#0d7a6a" text-anchor="middle" font-weight="bold">2</text>
<text x="74" y="97" font-size="13" fill="#22302e" font-weight="bold">预算闸门</text>
<text x="224" y="97" font-size="11.5" fill="#5c6b68">四档状态；成本为边界，步数不设闸</text>
<rect x="692" y="82" width="46" height="20" rx="5" fill="#e7f2ef" stroke="#0d7a6a" stroke-width="1"/>
<text x="715.0" y="96" font-size="11" fill="#0d7a6a" text-anchor="middle" font-weight="bold">强</text>
<line x1="45" y1="110" x2="45" y2="117" stroke="#0d7a6a" stroke-width="1.4"/><polygon points="42.1,110.6 47.9,110.6 45,117" fill="#0d7a6a"/>
<rect x="26" y="118" width="808" height="34" rx="7" fill="#ffffff" stroke="#d8e2e0" stroke-width="1"/>
<rect x="34" y="124" width="22" height="22" rx="6" fill="#fbeee5" stroke="#b4541f" stroke-width="1"/>
<text x="45" y="139" font-size="12" fill="#b4541f" text-anchor="middle" font-weight="bold">3</text>
<text x="74" y="140" font-size="13" fill="#22302e" font-weight="bold">压缩边界</text>
<text x="224" y="140" font-size="11.5" fill="#5c6b68">只折 tool result + 独立 run 摘要</text>
<rect x="692" y="125" width="46" height="20" rx="5" fill="#fbeee5" stroke="#b4541f" stroke-width="1"/>
<text x="715.0" y="139" font-size="11" fill="#b4541f" text-anchor="middle" font-weight="bold">弱</text>
<line x1="45" y1="153" x2="45" y2="160" stroke="#0d7a6a" stroke-width="1.4"/><polygon points="42.1,153.6 47.9,153.6 45,160" fill="#0d7a6a"/>
<rect x="26" y="161" width="808" height="34" rx="7" fill="#ffffff" stroke="#d8e2e0" stroke-width="1"/>
<rect x="34" y="167" width="22" height="22" rx="6" fill="#f4f7f6" stroke="#5c6b68" stroke-width="1"/>
<text x="45" y="182" font-size="12" fill="#5c6b68" text-anchor="middle" font-weight="bold">4</text>
<text x="74" y="183" font-size="13" fill="#22302e" font-weight="bold">上下文装配</text>
<text x="224" y="183" font-size="11.5" fill="#5c6b68">投影拼一条 user 消息 + contextOnly</text>
<rect x="692" y="168" width="46" height="20" rx="5" fill="#f4f7f6" stroke="#5c6b68" stroke-width="1"/>
<text x="715.0" y="182" font-size="11" fill="#5c6b68" text-anchor="middle" font-weight="bold">中</text>
<line x1="45" y1="196" x2="45" y2="203" stroke="#0d7a6a" stroke-width="1.4"/><polygon points="42.1,196.6 47.9,196.6 45,203" fill="#0d7a6a"/>
<rect x="26" y="204" width="808" height="34" rx="7" fill="#ffffff" stroke="#d8e2e0" stroke-width="1"/>
<rect x="34" y="210" width="22" height="22" rx="6" fill="#fbeee5" stroke="#b4541f" stroke-width="1"/>
<text x="45" y="225" font-size="12" fill="#b4541f" text-anchor="middle" font-weight="bold">5</text>
<text x="74" y="226" font-size="13" fill="#22302e" font-weight="bold">调用 Provider</text>
<text x="224" y="226" font-size="11.5" fill="#5c6b68">单次调用，失败即终态（retryable 未消费）</text>
<rect x="692" y="211" width="46" height="20" rx="5" fill="#fbeee5" stroke="#b4541f" stroke-width="1"/>
<text x="715.0" y="225" font-size="11" fill="#b4541f" text-anchor="middle" font-weight="bold">P0</text>
<line x1="45" y1="239" x2="45" y2="246" stroke="#0d7a6a" stroke-width="1.4"/><polygon points="42.1,239.6 47.9,239.6 45,246" fill="#0d7a6a"/>
<rect x="26" y="247" width="808" height="34" rx="7" fill="#ffffff" stroke="#d8e2e0" stroke-width="1"/>
<rect x="34" y="253" width="22" height="22" rx="6" fill="#fbeee5" stroke="#b4541f" stroke-width="1"/>
<text x="45" y="268" font-size="12" fill="#b4541f" text-anchor="middle" font-weight="bold">6</text>
<text x="74" y="269" font-size="13" fill="#22302e" font-weight="bold">响应解析</text>
<text x="224" y="269" font-size="11.5" fill="#5c6b68">只分类 length，其余 stop_reason 忽略</text>
<rect x="692" y="254" width="46" height="20" rx="5" fill="#fbeee5" stroke="#b4541f" stroke-width="1"/>
<text x="715.0" y="268" font-size="11" fill="#b4541f" text-anchor="middle" font-weight="bold">弱</text>
<line x1="45" y1="282" x2="45" y2="289" stroke="#0d7a6a" stroke-width="1.4"/><polygon points="42.1,282.6 47.9,282.6 45,289" fill="#0d7a6a"/>
<rect x="26" y="290" width="808" height="34" rx="7" fill="#ffffff" stroke="#d8e2e0" stroke-width="1"/>
<rect x="34" y="296" width="22" height="22" rx="6" fill="#e7f2ef" stroke="#0d7a6a" stroke-width="1"/>
<text x="45" y="311" font-size="12" fill="#0d7a6a" text-anchor="middle" font-weight="bold">7</text>
<text x="74" y="312" font-size="13" fill="#22302e" font-weight="bold">工具准备与授权</text>
<text x="224" y="312" font-size="11.5" fill="#5c6b68">策略 + 审批 + proof + 重验</text>
<rect x="692" y="297" width="46" height="20" rx="5" fill="#e7f2ef" stroke="#0d7a6a" stroke-width="1"/>
<text x="715.0" y="311" font-size="11" fill="#0d7a6a" text-anchor="middle" font-weight="bold">强</text>
<line x1="45" y1="325" x2="45" y2="332" stroke="#0d7a6a" stroke-width="1.4"/><polygon points="42.1,325.6 47.9,325.6 45,332" fill="#0d7a6a"/>
<rect x="26" y="333" width="808" height="34" rx="7" fill="#ffffff" stroke="#d8e2e0" stroke-width="1"/>
<rect x="34" y="339" width="22" height="22" rx="6" fill="#fbeee5" stroke="#b4541f" stroke-width="1"/>
<text x="45" y="354" font-size="12" fill="#b4541f" text-anchor="middle" font-weight="bold">8</text>
<text x="74" y="355" font-size="13" fill="#22302e" font-weight="bold">工具执行 / dispatch</text>
<text x="224" y="355" font-size="11.5" fill="#5c6b68">护栏完整但 hook 空挂；子 run 串行 await</text>
<rect x="692" y="340" width="62" height="20" rx="5" fill="#fbeee5" stroke="#b4541f" stroke-width="1"/>
<text x="723.0" y="354" font-size="11" fill="#b4541f" text-anchor="middle" font-weight="bold">P0/P1</text>
<line x1="45" y1="368" x2="45" y2="375" stroke="#0d7a6a" stroke-width="1.4"/><polygon points="42.1,368.6 47.9,368.6 45,375" fill="#0d7a6a"/>
<rect x="26" y="376" width="808" height="34" rx="7" fill="#ffffff" stroke="#d8e2e0" stroke-width="1"/>
<rect x="34" y="382" width="22" height="22" rx="6" fill="#f4f7f6" stroke="#5c6b68" stroke-width="1"/>
<text x="45" y="397" font-size="12" fill="#5c6b68" text-anchor="middle" font-weight="bold">9</text>
<text x="74" y="398" font-size="13" fill="#22302e" font-weight="bold">结果回灌与媒体</text>
<text x="224" y="398" font-size="11.5" fill="#5c6b68">顺序落库 + 媒体去重（最近两步）</text>
<rect x="692" y="383" width="46" height="20" rx="5" fill="#f4f7f6" stroke="#5c6b68" stroke-width="1"/>
<text x="715.0" y="397" font-size="11" fill="#5c6b68" text-anchor="middle" font-weight="bold">中</text>
<line x1="45" y1="411" x2="45" y2="418" stroke="#0d7a6a" stroke-width="1.4"/><polygon points="42.1,411.6 47.9,411.6 45,418" fill="#0d7a6a"/>
<rect x="26" y="419" width="808" height="34" rx="7" fill="#ffffff" stroke="#d8e2e0" stroke-width="1"/>
<rect x="34" y="425" width="22" height="22" rx="6" fill="#e7f2ef" stroke="#0d7a6a" stroke-width="1"/>
<text x="45" y="440" font-size="12" fill="#0d7a6a" text-anchor="middle" font-weight="bold">10</text>
<text x="74" y="441" font-size="13" fill="#22302e" font-weight="bold">输出校验与守卫</text>
<text x="224" y="441" font-size="11.5" fill="#5c6b68">zod 单源 + repair；守卫仅编排挂载</text>
<rect x="692" y="426" width="46" height="20" rx="5" fill="#e7f2ef" stroke="#0d7a6a" stroke-width="1"/>
<text x="715.0" y="440" font-size="11" fill="#0d7a6a" text-anchor="middle" font-weight="bold">强</text>
<line x1="45" y1="454" x2="45" y2="461" stroke="#0d7a6a" stroke-width="1.4"/><polygon points="42.1,454.6 47.9,454.6 45,461" fill="#0d7a6a"/>
<rect x="26" y="462" width="808" height="34" rx="7" fill="#ffffff" stroke="#d8e2e0" stroke-width="1"/>
<rect x="34" y="468" width="22" height="22" rx="6" fill="#f1ecfa" stroke="#5b3d99" stroke-width="1"/>
<text x="45" y="483" font-size="12" fill="#5b3d99" text-anchor="middle" font-weight="bold">11</text>
<text x="74" y="484" font-size="13" fill="#22302e" font-weight="bold">终态与恢复</text>
<text x="224" y="484" font-size="11.5" fill="#5c6b68">事件链 + 四重校验 + 租约 + canTransition</text>
<rect x="692" y="469" width="46" height="20" rx="5" fill="#f1ecfa" stroke="#5b3d99" stroke-width="1"/>
<text x="715.0" y="483" font-size="11" fill="#5b3d99" text-anchor="middle" font-weight="bold">最强</text>
</svg>
<div class="dcap">图 1 · 以 agent-loop 为主线：十一站与每站相对三家的位置；P0 为最高优先级缺口</div>
</figure>

这张图有三处必须先讲清的设计取舍，否则后面容易误判：

1. **预算是「成本边界」，不是「步数闸门」**。步数与工具调用次数只记账，不单独终止；真正终止的是墙钟、token、成本与共享账本。`engine.ts:95-134` 的 `BudgetStatus` 分为 `ok / warning / soft_stop / hard_stop` 四档，软收尾时**收回工具**只让模型给最终 JSON（`engine.ts:1617-1621`）。这是**优点**：它避免了「步数到了但任务正要收敛」的误杀。
2. **终止判定看「有没有 tool_calls」，不看 `stop_reason`**。这一点与 Claude Code 同源（`src/query.ts` 的 `needsFollowUp`），在流式与并行工具下更稳。但当前又把 `finishReason === 'length'` 单独拎出来做续写（`engine.ts:1744-1771`），其余原因一律忽略——问题就出在这个「一律忽略」，见 §7。
3. **每步都发 checkpoint，且压缩先于 checkpoint**（`engine.ts:1582-1584`）。顺序是刻意的：检查点链尾落在压缩事件之后，恢复时才能拿到同一份历史。这是全循环最漂亮的一处不变量。

### 2.1 一次工具调用要经过的授权链

环节 7→8 不是简单的「解析参数然后执行」，中间夹了一条很长的确定性授权链，这是当前 harness 最强的一段，也是理解后面问题的前提：

```
prepare（registry 校验 inputSchema / allowedTools）
  → evaluatePolicy（scope + baseHash + approval + proof）
  → tool.call.decided 事件
  → invocations.begin（落审计行）
  → approvalGate.request（如需审批，可跨重启）
  → 中断检查 → 重验策略 → proof 单次消费
  → invocations.mark(started) → executePrepared
  → recordSlot（completed / result / 消息 / 媒体）
```

`resolveBindingOf` 把 scope 绑定解析交给宿主、解析失败按 null 交给策略统一拒绝（`engine.ts:535-548`），审批返回后**重跑同一策略**防止审批变成绕过 scope 的后门（`engine.ts:660-678`），proof 只在重验通过后消费一次（`engine.ts:575-592`）。这几处设计与 Codex 的「策略翻译为沙箱策略 + 越权记 violation」思路一致，且绑定得更紧。

> [!TIP]
> 读这段代码时最值得学的一句注释在 `engine.ts:688`：「启动前的最后一道检查：中断已在批准或证明消费之后到达时，不把调用推进到执行。」——**审批通过不等于可以执行，执行前还要再看一次中断状态**。这类「双阶段确认」是 agent 被用户取消后仍写副作用的高发点。

---

## 3 环节 1-2：认领输入与预算闸门

### 3.1 当前实现

每步开始先 `advanceStep()` 并读 `budget.status()`（`engine.ts:1551-1560`），然后才 `inbox.claim()` 领取用户转向（steer）与补充上下文（inject）（`engine.ts:1586`）。转向优先于补充：`messageSource()` 在两者同时存在时选 steer（`engine.ts:704-712`），领取后 `inbox.consume()` 才真正出队（`engine.ts:1683-1685`）。

### 3.2 对比：DeepSeek 的 inbox 是双队列、可编辑

DeepSeek Harness 的 `Inbox` 有两条有序队列：`next-turn`（等独立轮次）与 `next-step`（等下一步边界），并提供 `append / prepend / replace / remove / splice`（官方，DeepSeek docs `core` 子系统）。driver 在步骤边界用纯删除 splice 领取，逐条发 claimed 通知；消息 ID 是稳定标识。

当前实现只有**一个队列 + 一个 claim + 一个 consume**，steer 与 inject 靠 `kind` 字段区分，`claim()` 一次性读出全部并整体 consume（`interaction/inbox.ts` / `harness.ts:813-855`）。

### 3.3 设计不当之处

| 问题                                       | 位置                                | 后果                                                                            |
| ------------------------------------------ | ----------------------------------- | ------------------------------------------------------------------------------- |
| 领取即消费，不可替换或撤回                 | `engine.ts:1586` / `harness.ts:849` | 用户连发两条转向时后一条无法覆盖前一条；DeepSeek 的 `replace(messageId)` 能做到 |
| 无「轮次级」与「步骤级」的区分             | `contracts.ts` inbox 类型           | 转向与补充上下文都塞进下一步，无法表达「下一轮再说」                            |
| 预算警告只注入文本，不改变模型温度或工具集 | `engine.ts:257-279`                 | 只有硬收尾才收工具；warning 阶段模型仍可能发起高成本工具调用                    |

第 3 条算半个问题：Claude Code 有 `reasoningEffort` 分档（AgentOptions），DeepSeek 有 `model.select()` 在步骤间换模型，两者都能在预算压力下动态降档。当前 `provider` 在 run 创建时固定（`engine.ts:1647-1659`），无法中途换模型。

> [!NOTE]
> 预算三档本身设计得好，别把它和「缺动态降级」混为一谈。要补的不是把步数当闸门，而是给 warning 档一个**可执行的降本动作**（如收窄工具集、切低成本模型），当前只有一句 prompt 提示。

---

## 4 环节 3：压缩边界

### 4.1 当前实现：两层折叠，都不是摘要

- **run 内**：`compactHistory()` 在 token 超阈值时，把较早的 `tool.result` 折叠成占位文本，保留最近 4 条（`persistence/compaction.ts:5,47-71`），折叠事件 `context.compacted` 入链。另有 `enforceToolResultBudget()` 对单条 assistant 消息的全部工具结果做字节级上限（200KB）折叠（`engine.ts:1022-1062`）。
- **会话级**：`compactSessionIfNeeded()` 本质是**再跑一次完整的 agent run** 来产出 `AgentSessionMemory`（`harness.ts:1222-1339`、`SESSION_COMPACT_FAILURE_LIMIT = 3`）。

占位文本里带了 `readWith: 'agent.tool_result.read'`（`compaction.ts:23-30`），模型可以按需取回原文——这一点与 Claude 的 tool result clearing 用占位提示的思路一致。

### 4.2 三家做法

| 基准                                | 压缩手段                                                                                                                                                       | 关键差别                                                                                          |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Claude（官方，platform.claude.com） | 服务端 `clear_tool_uses_20250919` 按时间顺序清最老工具结果、可连 tool_use 一起清；`clear_thinking_20251015` 清思考块；客户端 SDK compaction 生成摘要替换全历史 | 压缩发生在 prompt 到模型之前，客户端仍保留完整历史；有 `keep` / `clear_at_least` 控制缓存失效成本 |
| Claude Code（三方源码拆解）         | autoCompact + microCompact 两条路径，`prompt_too_long` 触发自动压缩后回到循环                                                                                  | 压缩是循环内的一个分支，不是独立 run                                                              |
| DeepSeek（官方 docs）               | compaction 作为可选能力 seam，带锁与三种日志事件；`model/selection` 折叠包含继承的 fork 历史                                                                   | 压缩本身可被插件替换                                                                              |

### 4.3 设计不当之处

1. **折叠只覆盖 tool result，assistant 文本与投影无法压缩** <span class="ev ev-a">实证</span>：`compactHistory` 的候选集只收 `message.role === 'tool'`（`compaction.ts:53-59`）。长会话里真正吃掉窗口的往往是每一轮的 assistant 思考与投影文本，这些完全没有压缩路径，只能等 `assembleContext` 抛 `CONTEXT_BUDGET_EXCEEDED`（`context/assembler.ts:118-123`）让 run 直接失败。
2. **会话压缩是一次完整模型调用** <span class="ev ev-a">实证</span>：一次压缩要付出完整 run 的成本与延迟，且失败重试上限 3 次；Claude 的摘要压缩是同一循环内的一次请求，无需再起一个 run。
3. **压缩改写历史前缀** <span class="ev ev-a">实证</span>：折叠替换消息文本后，后续所有请求的 hash 前缀变化。当前有 `promptCacheKey` 协商（`engine.ts:1637-1644`），但压缩后的文本变化会让缓存前缀失效——这与 12-05 评审 D8b 指出的是同一个问题，该评审标记「已修正」，但从代码看折叠仍走的是改写消息文本这一路；`promptCacheKey` 只是加了缓存能力，并未消除前缀改写。<span class="ev ev-c">待确认作者意图</span>：是否已评估过「服务端 clear 语义」替代本地改写。

> [!GOTCHA]
> 这里有一个容易误判的点：`promptCacheKey` 只由 `systemHash / outputContractHash / toolSchemaHash` 组成（`engine.ts:1637-1644`），**不含对话历史**。所以严格说，压缩改写历史不会改变这个 key；但 prompt cache 的实际命中依赖**前缀字节一致**，历史前缀被改写后命中率仍会掉。key 稳定 ≠ 缓存命中。

---

## 5 环节 4：上下文装配

### 5.1 当前实现：一次装配 = 一条 user 消息 + system

`assembleContext()` 把投影节、编排阶段、运行时媒体、预算提示、Skill 指令、输出契约拼成**一条 user 文本消息**，前面放一条 system 消息，后面接历史（`context/assembler.ts:61-178`）。媒体按预算从后往前丢，丢到仍超预算就抛错。

`contextOnly` 标记让每步新装配的消息不进入下一步历史（`engine.ts:439-453`），这是 12-05 评审后的整改，解决了旧版「投影按步重复累积」的最大问题。

### 5.2 三家做法

Claude Code 的 system 稳定、消息数组增长，靠分层 CLAUDE.md 与按需披露控制体量；Codex 用 AGENTS.md 链（全局 → git 根 → cwd，默认 32KiB 上限）并在请求前拼「当前工作目录 + shell」的环境消息；DeepSeek 用 `ctx.systemPrompt` 组装请求前缀，历史由 `deriveMessages()` 从 session 派生，surface 可被 `surfaceOp` 改写。

### 5.3 设计不当之处

1. **每步重新执行 projection.project 并重算大对象 hash** <span class="ev ev-a">实证</span>：`assembleContext` 的 `input.projection.project(snapshot, steers, injected)` 与末尾 `hashCanonical({ sections, ... })` 每步都跑（`assembler.ts:62-68,155-171`），投影输入是整份业务快照。DeepSeek 的 `sessionProjections` 是常驻投影、cell 缓存，只有输入变才重算。<span class="ev ev-b">推断</span>：40 层图层文档这类大快照下，这是每步的固定 CPU 与 GC 开销。
2. **Skill 指令仍以摘要形式每步注入** <span class="ev ev-a">实证</span>：`skillSections` 每步装配都原样附加（`engine.ts:344-345`、`:1606`），虽然已从全文摘要化并配了 `skill.read_instructions` 按需读取，但没有「本轮未用到就不注入」的惰性判断。<span class="ev ev-b">推断</span>：绑定多个 Skill 时仍会固定占用上下文。

这条总体属于「已整改但有余量」，优先级低于前几节。

---

## 6 环节 5：调用 Provider

### 6.1 当前实现：一次调用，失败即终态

`gateway.chat()` 在 `try` 里只调一次（`engine.ts:1691-1712`），`catch` 里判定取消后直接 emit error 并 `return { status: 'failed' }`（`engine.ts:1713-1719`）。宿主网关 `gateway-provider.ts` 把 `ProviderError` 原样映射为 `AgentRuntimeError` 抛出（`apps/server/src/application/agent/gateway-provider.ts:177-191`）。

Provider 层其实**已经定义了重试所需的信息**：`ProviderError` 有 `retryable` 与 `retryAfterMs` 两个字段（`packages/providers/src/errors.ts:95-117`），`providerErrorCodeForHttp()` 也正确地把 429 判为 `PROVIDER_RATE_LIMITED`、5xx 判为 `PROVIDER_UNAVAILABLE`（`errors.ts:120-131`）。

### 6.2 问题：`retryable` 从未被消费

全仓库搜 `.retryable` 与 `retryAfterMs` 的生产代码，只在 jobs 引擎里用到（`apps/server/src/platform/jobs/engine.ts:440`），**agent 循环和 provider 网关都不读**。所有 `error` 事件的 `retryable` 都写死为 `false`——`engine.ts` 里 20 余处、`harness.ts` 里 10 余处，`grep` 结果无一例外。

也就是说：**模型调用这一环，一次失败 = 整个 run 失败**。一次限流、一次网关抖动、一次 TCP 断连，都会丢掉前面所有步骤的工作。

### 6.3 三家做法

- Claude Code（三方源码拆解）：核心 loop 之外有限流重试、中断恢复、超时兜底，「生产中杀死 Agent 的从来不是不够聪明，是挂了起不来」。
- DeepSeek（官方 docs）：`agent/request-error` 是 waterfall 事件，listener 可返回 `{ kind: 'retry' }` 接管恢复；不调用 `next()` 即表示自己处理，默认 `undefined` 才保持失败终态。这是把「重试策略」做成插件点，而不是硬编码在循环里。
- Codex（三方源码拆解）：Session/Turn/Step 三级快照使模型切换、策略调整能在「下一次采样」干净生效，配合事件驱动实现恢复。

### 6.4 优化建议

| 步骤 | 落点                  | 做法                                                                                                                                                           |
| ---- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | `packages/providers`  | 提供 `withRetry(gateway.chat, policy)` 装饰器，按 `ProviderError.retryable` / `retryAfterMs` 决定，指数退避 + jitter，重试次数按 `AgentDefinition.limits` 配置 |
| 2    | `engine.ts:1713-1719` | 区分「Provider 可重试失败」与「确定性失败」，前者在循环内续一步而不是终止；重试也要 emit 事件入链，保持可重放                                                  |
| 3    | `contracts.ts`        | 给 `AgentDefinition.limits` 加 `maxApiRetries` / `apiRetryBaseMs`                                                                                              |
| 4    | 参考 DeepSeek         | 把重试做成 hook/waterfall 而非硬编码：默认策略可重试 429/5xx/超时，插件可覆盖                                                                                  |

> [!GOTCHA]
> 重试必须用**同一份请求**，不能重新装配上下文。当前 `requestHash` 由 `assembled` 结果算出（`engine.ts:1660-1664`），若在重试时重跑 `assembleContext`，媒体解析或 Skill 状态变化会导致请求字节不同，破坏重放一致性。正确做法是把已算好的 `ordered.messages / request` 整体重发。

---

## 7 环节 6：响应解析与停止原因

### 7.1 当前实现

`response.finishReason === 'length'` 走续写分支，最多 `maxOutputContinuations = 3` 次（`engine.ts:1534,1744-1771`）；其余情况只看 `response.toolCalls.length`：非空跑工具，空则 `parseFinalOutput()`。`ProviderChatResult.finishReason` 的类型来自宿主网关（`gateway-provider.ts:175`），而 OpenAI-compatible provider 已经解析了 `finishReason`（`packages/providers/src/openai-compatible.ts`）。

### 7.2 设计不当之处

1. **停止原因未分类** <span class="ev ev-a">实证</span>：`stop / tool_calls / content_filter / other` 在 `engine.ts` 里没有分支处理。`content_filter` 触发时，模型文本为空，会走到 `parseFinalOutput` 报 `AGENT_OUTPUT_SCHEMA_INVALID`，然后按 schema 修复重试一次（默认 `maxOutputRepairs = 1`），最后失败——**真正的拒绝原因被掩盖成 schema 错误**。
2. **续写与 schema 修复共用同一个循环但没有共用的预算计数** <span class="ev ev-b">推断</span>：`outputContinuations` 与 `outputRepairs` 是两个独立计数器（`engine.ts:1536-1537`），每次 `continue` 都会再走一遍 `advanceStep()` 与 checkpoint（`engine.ts:1553`），所以「同一次模型回答的续写」在审计里表现为多个步骤。这不算错，但会让「步骤数」这个指标的含义不统一。

### 7.3 优化建议

- 在 `LoopOutcome` 里增加 `blocked` / `filtered` 状态（`engine.ts:288-292`），把 `content_filter` 单独归因。
- 给 `parseFinalOutput` 的失败原因加「空文本且非 length」的快速判定，避免把内容审查误判为 schema 违约。
- 与环节 5 的重试合并考虑：`finishReason` 应作为 `budget` 与 `recovery` 的共同输入，而不是只看 token 用量。

---

## 8 环节 7-8：工具准备、授权与执行

### 8.1 授权链是强项，先讲清楚不要动的地方

`authorizeInvocation()` 的实现（`engine.ts:599-691`）把策略、审批、proof、取消串成一条单向状态机：策略拒绝不创建生命周期、审批挂起要重验、proof 单次消费、执行前再查中断。工具执行 `executePrepared()` 也有完整护栏：zod 双端校验、输出字节上限、超时按副作用决定是否标记 `unknownOutcome`（`tools/registry.ts:137-228`）。`recovery/classify.ts:31-80` 按「已开始未完成的调用 + 副作用类型」判定重启后能否重放，fail closed。

这些与三家的安全设计处于同一水平，**不建议为了「对齐业界」而重写**。

### 8.2 问题一：`ToolHook` 是死扩展点

`ToolRegistry` 暴露 `attachHostHooks()`，`executePrepared()` 会依次调 `onPreExecute` / `onPostExecute`（`tools/registry.ts:88-91,159-168,204-214`）——但**全仓库没有任何生产代码调用 `attachHostHooks`**，`grep` 只命中定义与打包副本。<span class="ev ev-a">实证</span>

对比三家：

- Claude Code 的 PreToolUse / PostToolUse 是**确定性硬约束**——PostToolUse 在每次编辑后自动跑 lint/类型检查并把报错即时喂回循环，Stop hook 保证「测试不过不许停」（官方工程博客 + 三方拆解）。
- DeepSeek 的 tools 子系统是 waterfall 类型，工具执行流水线本身可被插件改写（官方 docs）。
- Codex 把所有真实动作收敛为 tool call，获得统一审批、审计与 UI 呈现，sandbox 是内核级而非 prompt 级（三方源码拆解）。

后果：当前 harness 的「硬规则」只能写在 prompt 或 tool 的 `outputSchema` 里。`outputSchema` 能挡格式，挡不住「改完文件要跑测试」这类过程性约束。<span class="ev ev-b">推断</span>：这正是 Claude Code 四阶段闭环（Gather → Act → **Verify** → Repeat）里当前完全缺失的一站。

**优化建议**：

| 落点                           | 做法                                                                                    |
| ------------------------------ | --------------------------------------------------------------------------------------- |
| `harness.ts:buildToolRegistry` | 创建 registry 后挂载宿主提供的 hook；`HarnessDeps` 增加可选 `toolHooks`                 |
| 新增 `verification` 环节       | PostToolUse hook 可返回结构化 `followup` 注入下一步上下文，形成验证回路（不是只记录）   |
| `contracts.ts`                 | 给 hook 增加 `onStepEnd` / `onBeforeFinal`，把「完成前必须通过检查」做成代码而非 prompt |

### 8.3 问题二：编排同步阻塞，并发策略落空

`createDispatchTool` 里，父 run 派发子 run 后立即 `await config.factory.awaitChildTerminal(child.runId, context.signal)`（`orchestration/tool.ts:572-583`）。这意味着：

- 父 run 在 dispatch 工具内阻塞，状态是 `waiting_child`（`harness.ts:660-685`），要等子 run 终态才回到 `running`；
- 即使 `WorkflowDefinition` 声明了 `fanOut` 策略，实际执行仍是「派一个、等一个」的串行链；
- 父 run 的完整上下文在等待期间一直挂着。

对比 Claude Code 与 DeepSeek：子代理只返回最终回复，主 agent 的上下文只增加一份摘要；子代理在干净上下文里独立跑，可与主任务并行。DeepSeek 的 `followup/steer/inject` 与 `agent.turn-stopping` 事件让多 agent 协作是异步、事件驱动的。<span class="ev ev-a">实证</span>

**优化建议**：把 dispatch 改成「注册子 run → 返回 `pending` result → 子 run 终态作为 `tool.result` 事件回灌父 inbox」，父循环继续推进；`fanOut` 策略在调度层真正并发。这会牵动 checkpoint 与恢复语义（父 run 的等待点要从「卡在工具里」变成「等 inbox 事件」），改动面大，但这是当前与三家差距最明显的结构点。

### 8.4 问题三：工具结果一次性 JSON 化，无渐进披露

`toolResultMessage()` 把整个 result `JSON.stringify` 塞进一条 tool 消息（`engine.ts:370-376`），随后靠 200KB 上限折叠。Claude Code 与 DeepSeek 都更强调「只给模型当前需要的那部分」，DeepSeek 的 ToolExecutionResult 支持 final content / UI 回调分离。<span class="ev ev-b">推断</span>：当前做法在图像工具与大图层结果上容易一次性吃满预算。优先级低于前两条。

---

## 9 环节 9：结果回灌与媒体

工具结果按原调用顺序落一次（`engine.ts:907-949`），每批成功后收集媒体，按步累积、只留最近两步、按 assetId 去重（`engine.ts:67-85,1068-1097`）。`contextOnly` 确保旧投影不重复进入历史。

这一站设计干净，唯一可提的是：`RUNTIME_MEDIA_MAX_STEPS = 2` 是硬编码常量（`engine.ts:54`），不随 `AgentDefinition` 配置；Claude Code 把「保留多少图」交给 agent 定义与 provider 能力。<span class="ev ev-b">推断</span>：需要前后多步对比的任务（如逐层调色）会被硬上限截断。低优先级。

---

## 10 环节 10-11：输出校验、完成守卫与终态

### 10.1 强项

- 输出契约由 zod 单源编译（`output/contract.ts`），`parseFinalOutput()` 先试整段再退化为 `{`…`}` 切片，再跑 `outputSchema` 与 `outputGuard`（`engine.ts:1290-1357`）；
- schema 违约时生成带字段 schema 的 repair 消息（`engine.ts:1278-1288`），默认重试 1 次；
- 截断输出用「括号未闭合」检测，避免把截断误判成 schema 错误（`engine.ts:1217-1235`）；
- `completionGuard` 在输出前跑一次，编排场景按子 run 终态决定失败或降级（`harness.ts:1878-1907`）；
- 终态写入经状态机 `canTransition`，`failRun` 保证异常也收敛（`harness.ts:734-754`）。

### 10.2 设计不当之处

1. **完成守卫只在编排时挂载** <span class="ev ev-a">实证</span>：`completionGuard` 仅在 `orchestration` 存在时传入（`harness.ts:1725-1729`）。普通 run 没有「完成前检查」环节——无法表达「必须跑过测试才能交付」这类与编排无关的门禁。这与 §8.2 的 hook 缺口是同一个根因：**缺少通用的收尾钩子**。
2. **`unknown_outcome` 的语义正确但运营成本高** <span class="ev ev-a">实证</span>：有副作用的工具执行中崩溃就标 `unknown_outcome`（`recovery/classify.ts:56-80`），需要人工介入。三家都没有等价的「可证明不知道结果」状态——这是当前设计的**优势而非缺陷**，代价是需要运营流程配合。文档里应如实写「这是主动选择的成本」。
3. **重试因果已建模但未用于自动重试** <span class="ev ev-a">实证</span>：`contracts.ts:832,904` 有 `causedByRunId` 字段，业务层可显式记录重试因果；但结合 §6.2，Provider 瞬时失败走的是「run 失败 → 人工新建 run」，没有自动链路。

---

## 11 横向差距总表

把十一站压成一张表，标出当前与三家的相对位置（「强」指当前设计不输，「弱」指当前明显缺失）：

| 环节            | 当前做法                         | Claude Code                       | Codex                     | DeepSeek                         | 判断             |
| --------------- | -------------------------------- | --------------------------------- | ------------------------- | -------------------------------- | ---------------- |
| 1 认领输入      | 单队列 + claim/consume           | 消息数组 + steer                  | Turn/Step 快照            | 双队列 + splice 可编辑           | 弱               |
| 2 预算闸门      | 四档状态机，成本为边界           | turn 计数 + 预算                  | 沙箱策略                  | maxTokens + cancel               | 强（降级动作弱） |
| 3 压缩          | tool result 折叠 + 独立 run 摘要 | auto/micro compact + 服务端 clear | 事件驱动                  | 能力 seam                        | 弱               |
| 4 上下文装配    | 投影拼一条 user + contextOnly    | system 稳定 + 分层披露            | AGENTS.md 链 + 环境消息   | systemPrompt seam + 投影缓存     | 中               |
| 5 Provider 调用 | 单次，失败即终态                 | 重试 + 退避                       | 恢复语义                  | request-error waterfall 可 retry | **弱（P0）**     |
| 6 响应解析      | 只分类 length                    | finish_reason 多元                | 事件驱动                  | assistant-stream end outcome     | 弱               |
| 7 工具授权      | 策略 + 审批 + proof + 重验       | Hooks 硬约束                      | 内核沙箱 + 策略翻译       | waterfall + scope                | 强               |
| 8 工具执行      | 护栏完整但 hook 死代码；编排阻塞 | PostToolUse 验证回路              | 沙箱强制 + 统一 tool call | 可替换 driver                    | **弱（P0/P1）**  |
| 9 结果回灌      | 顺序落库 + 媒体去重              | 渐进披露                          | 事件流                    | tool/result 事件                 | 中               |
| 10 输出校验     | zod 单源 + repair + guard        | 结构化输出                        | structured outputs        | schema DSL                       | 强               |
| 11 终态恢复     | 事件链 + 四重校验 + 租约         | transcript 恢复                   | 三级快照                  | 日志重放 + 锁检测                | **强（最强项）** |

---

## 12 优化路线（按投入产出排序）

| 优先级 | 动作                                                                       | 涉及文件                                                            | 环上收益                             |
| ------ | -------------------------------------------------------------------------- | ------------------------------------------------------------------- | ------------------------------------ |
| P0     | Provider 重试装饰器，消费 `retryable` / `retryAfterMs`，同一请求重发并入链 | `packages/providers`、`engine.ts:1713`、`contracts.ts`              | 消除「一次抖动毁掉整个 run」         |
| P0     | 打通 `attachHostHooks`，新增宿主 `toolHooks` 与验证回路                    | `harness.ts:buildToolRegistry`、`tools/registry.ts`、`contracts.ts` | 补上缺失的 Verify 站，硬规则落到代码 |
| P1     | 通用 `completionGuard` / 收尾钩子，与编排解耦                              | `engine.ts`、`harness.ts:1709`                                      | 把「完成前检查」开放给所有 run       |
| P1     | dispatch 改异步回灌，真正启用 fanOut                                       | `orchestration/tool.ts:583`、`harness.ts:660`                       | 多 agent 从串行变并发，父上下文释放  |
| P1     | 摘要式 compaction 作为循环内分支 + 停止原因分类                            | `persistence/compaction.ts`、`engine.ts:1744`                       | 长会话不再触顶失败，错误归因准确     |
| P2     | inbox 双队列与可替换消息                                                   | `interaction/inbox.ts`、`harness.ts:813`                            | 用户转向可撤回、可延后               |
| P2     | 投影结果缓存、Skill 惰性注入                                               | `context/assembler.ts`、`harness.ts:1690`                           | 降低每步固定成本                     |
| P2     | 媒体保留步数可配置                                                         | `engine.ts:54`                                                      | 多步视觉对比不被截断                 |

> [!TIP]
> 如果只做一件事：先做 P0 的 Provider 重试。它不需要改状态机、不需要改事件格式、不影响重放语义，却直接消掉最常见的一类整 run 失败。做完后用「同一请求重发」的不变量补一条重放测试，防止后续有人顺手把 assemble 挪进重试分支。

---

## 13 三个悬置问题的结论（作者确认，2026-12-12）

三个问题已由作者给出回答。这里把**代码事实**与**成因判断**分开写：代码现状可验证；至于「为何遗漏」（作者判断为 AI 生成代码时的漏接），报告不从代码推断成因，只按作者确认的定性推进。

- <span class="ev ev-x">作者确认</span> **缓存没有 provider 侧实测数据**。压缩改写历史前缀对 `promptCacheKey` 命中率的影响从未实测。所以这项不是「有数据待解读」，而是**需要补测**：`promptCacheKey` 稳定只保证 key 不变，不保证字节前缀命中，§4.3 的风险判断仍然成立。接入 provider 时记录 cache hit/miss 与前缀字节 hash，用实测校准。
- <span class="ev ev-x">作者确认</span> **`ToolHook` 属于遗漏**，既不是预留给未来宿主，也不是已废弃。代码事实 <span class="ev ev-a">实证</span>：`attachHostHooks()` 与 `onPreExecute` / `onPostExecute` 调用链都在（`tools/registry.ts:88-91,159-168,204-214`），但 `HarnessDeps` 没有注入点、生产代码没有挂载者。**按确定缺陷处理，维持 P0**，按 §8.2 补接线与验证回路。
- <span class="ev ev-x">作者确认</span> **编排同步阻塞属于遗漏**，异步回灌尚未实现，不是 caller 交付模式的刻意取舍。代码事实 <span class="ev ev-a">实证</span>：`orchestration/tool.ts:583` 派子 run 后 `awaitChildTerminal`，`fanOut` 没有并发效果。**按确定缺陷处理，维持 P1**，按 §12 改异步回灌。架构文档 §5.3 中「父 run 卡在 dispatch 工具内」一句需要标注为当前实现限制，否则后来者会误读为设计意图。

---

## 14 来源

### 当前项目

- `packages/agent-runtime/src/loop/engine.ts`（1912 行）
- `packages/agent-runtime/src/harness/harness.ts`（3202 行）
- 同包 `context/assembler.ts`、`persistence/compaction.ts`、`recovery/classify.ts`、`policy/engine.ts`、`tools/registry.ts`、`orchestration/tool.ts`、`events/emitter.ts`
- `packages/providers/src/errors.ts`
- `apps/server/src/application/agent/gateway-provider.ts`
- `docs/architecture/2026-11-28-agent-harness.md`
- `docs/reviews/2026-12-05-agent-harness-review.md`
- `docs/research/2026-12-12-harness-tool-extension-survey.md`（上一份工具扩展调研，本文不重复其内容）

### 三家（一手优先）

- Claude Agent SDK 官方文档：代理循环如何工作（压缩、PreCompact hook、上下文策略、会话连续性）— code.claude.com/docs/zh-CN/agent-sdk/agent-loop
- Claude 官方 Context editing 文档：`clear_tool_uses_20250919`、`clear_thinking_20251015`、客户端 compaction、与 prompt caching 的相互影响 — platform.claude.com/docs/en/build-with-claude/context-editing
- OpenAI 官方：展开 Codex 智能体的运作循环（请求构造、AGENTS.md 链、沙箱说明）— openai.com/index/unrolling-the-codex-agent-loop
- DeepSeek Harness 官方参考文档：core / agent-loop / session / system-prompt / tools 子系统 — deepseek-harness.github.io/deepseek-harness/reference/subsystems/core
- DeepSeek Harness 官方仓库 — github.com/deepseek-ai/deepseek-harness
- 三方源码拆解（标注为三方）：Claude Code `query.ts` async generator 循环、Codex CLI 沙箱与 Session/Turn/Step 分层、Claude Code 生命周期 hooks 工程实践
