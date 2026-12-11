# Claude、DeepSeek Harness 与 Codex 外部工具机制调研

> 状态：调研结论，供 Agent 扩展与编排技术设计使用
>
> 日期：2026-12-12
>
> 调研对象：Claude Agent SDK、DeepSeek Harness（DSH）、OpenAI Codex
>
> 目的：比较三套 Harness 如何处理内置工具、用户自定义工具、MCP、Skill、权限和 Agent 级工具范围，并提炼 agent2live 的实现约束。

## 1. 结论摘要

三套 Harness 的共同做法不是“为内置工具和用户工具维护两套执行链”，而是：

1. 所有可调用能力最终进入同一个 Tool Registry。
2. 用 `source`、作用域和策略区分内置、宿主扩展、MCP 与插件，而不是复制工具循环。
3. 用户扩展主要通过 MCP、插件包、Skill 包或进程内工具 provider 接入。
4. 工具 schema 可见性与工具执行权限是两层控制。
5. Agent 可以收窄可用工具，但通常不能越过宿主或父会话的权限、审批和 MCP 配置。
6. Skill 是独立的指令与资源系统，不应被实现成普通工具或第二套 Agent。

对 agent2live 的直接约束：

- 内置 Tool、自定义 HTTP Tool、MCP Tool 最终都必须生成统一 `ToolHandle`，经过同一 Tool Gateway、PolicyEngine、审批、审计和结果限制。
- “内置/自定义”只决定 UI、可操作性和阶段授权，不决定是否进入另一套执行器。
- 自定义 HTTP Tool 应实现为宿主侧 in-process extension provider，形态接近 Claude SDK MCP server 或 DSH tool plugin，而不是新的 Agent loop。
- 后续若开放用户自建 Agent，它只能从已经启用的桌宠扩展资源中做子集选择，不能借 Agent 配置扩大工具或 Skill 授权；本版不实现该能力。
- MCP 需要服务器级命名空间、工具级 allow/deny、禁用但保留配置、健康/探测/重连状态，以及按需发现。
- Skill 必须独立版本化，支持模型调用/用户调用策略、按需读取正文和参考资源。

## 2. Claude Agent SDK

### 2.1 内置工具

Claude Agent SDK 直接复用 Claude Code 的内置工具、Agent Loop、权限、Session 和 Hooks。官方能力列表把内置文件、命令、搜索工具与 MCP、Skills、Plugins 并列为 SDK 能力。

工具控制分两层：

- **Availability**：`tools` 或 `disallowedTools` 决定工具是否出现在模型上下文中。
- **Permission**：`allowedTools` 决定已经出现的工具调用是否预批准；其余调用进入权限流程。

因此，“模型看得到工具”和“模型可以自动执行工具”不是同一个开关。

### 2.2 用户自定义工具

Claude 的官方自定义工具方式是：

```text
tool() / @tool
  → 定义 name、description、input schema、handler
  → createSdkMcpServer()
  → 作为 mcpServers 的一项传给 query()
  → 在 allowedTools 中授权 mcp__<server>__<tool>
```

关键特征：

- 自定义工具运行在**进程内 MCP server**，不是独立 Agent Runtime。
- 自定义工具与外部 MCP 工具共享 MCP 工具命名、权限和结果协议。
- result 支持 `text`、`image`、`audio`、`resource`、`resource_link` 和 `structuredContent`。
- `readOnlyHint`、`destructiveHint` 等 annotations 是调度提示，不是权限强制。
- TypeScript 可用 `permission_policy: "always_ask" | "always_deny"` 覆盖工具级审批。
- 工具多时使用 Tool Search 延迟完整 schema。

### 2.3 外部 MCP

Claude 支持：

- stdio；
- HTTP（streamable HTTP）；
- SSE；
- 进程内 SDK MCP server；
- 代码内 `mcpServers` 和 `.mcp.json` 配置。

规则：

- MCP 工具名固定为 `mcp__<server-name>__<tool-name>`，服务器名中的点和空格会归一化。
- MCP 工具必须显式列入 `allowedTools` 或权限规则才能自动调用。
- 可通过 `mcp__server__*` 授权整台服务器，也可逐工具授权。
- Tool Search 默认开启，工具定义可按需加载。
- MCP server 状态包括 `pending`、`connected`、`failed`、`needs-auth`、`disabled`。

### 2.4 Skills

Claude Skill 是文件系统制品：

```text
.claude/skills/<name>/SKILL.md
~/.claude/skills/<name>/SKILL.md
```

特征：

- 不是 programmatic tool registration。
- 启动时发现元数据，调用时加载正文和资源。
- `skills` 选项可设为 `"all"`、exact-name list 或空数组。
- 支持模型自动调用和用户 `/name` 调用。
- Skill 可声明 `allowed-tools`，但仍受 Session 工具和权限规则约束。
- Plugin 可打包 Skill、Agent、Hook 和 MCP server。

### 2.5 Agents

Claude Agent SDK 的主 Agent 与 Subagent 使用同一 Agent Loop，Subagent 是独立 Agent 实例。

Anthropic 的第三方集成品牌规则要求外部产品使用 “Claude Agent”；在已说明为 Agents 的上下文中可以简称 “Claude”。“Claude Code”和仿 Claude Code 的品牌元素不应用于 agent2live 的外部应用入口。

本地进程接入边界：

- agent2live 的目标不是内嵌 SDK 登录，而是接入用户已经运行的本地 Claude 进程。
- 凭据、模型路由和原生 Session 由该进程自己管理，agent2live 不读取或转存。
- 监听模式使用该进程支持的 Hook/事件接口。
- 转发模式使用该进程支持的 query/control 接口，不通过 GUI 自动化或解析终端文本实现。
- Claude 官方关于 SDK 第三方认证的限制仍适用于“由 agent2live 自己托管 SDK 凭据”的方案；本项目不采用该模式。

定义来源：

- 代码 `query({ options: { agents: { ... } } })`，官方推荐给 SDK 应用使用。
- 文件系统 `.claude/agents/` 和 `~/.claude/agents/`。
- 内置 `general-purpose` Subagent。

`AgentDefinition` 主要字段：

- `description`：父 Agent 判断何时委派的依据。
- `prompt`：子 Agent 自己的 system prompt。
- `tools`：可用工具子集。省略时继承所有“可供 Subagent 使用”的工具。
- `disallowedTools`：从继承集合中移除工具或整个 MCP server。
- `model`：独立模型、别名或 `inherit`。
- `skills`：启动时预加载的 Skill 列表；未列出的 Skill 仍可能经 Skill tool 调用。
- `mcpServers`：在继承来源之外追加 MCP server。
- `permissionMode`、`maxTurns`、`effort`、`background`、`memory` 等。

关键规则：

- 列在 `tools` 中只表示可见，不表示预批准；调用仍受 Session 权限规则约束。
- 程序化 Agent 与文件 Agent 同名时，程序化定义优先。
- 非 fork Subagent 从空上下文开始，不继承父会话历史；只接收描述任务所需的内容和最终返回摘要。
- 父 Agent 只拿最终报告，子 Agent 的工具轨迹不污染父上下文。
- Subagent 可以设置工具收窄、并发、深度和总预算。

## 3. DeepSeek Harness

DSH 当前是官方公开预览、MIT 开源，核心是 Cordis 的“一切皆插件”架构。其 core plugin 和外部 plugin 使用同一加载和注册机制。

### 3.1 内置工具

DSH 内置工具本身就是 `dsh-tool-*` 插件，通过：

```ts
ctx.tools.register(defineTool({ ... }))
```

注册。工具注册随 plugin 生命周期自动撤销。

重要结构：

- `Service Definition` 定义可替换能力的请求/结果契约。
- `Service Provider` 实现能力。
- `Consumer` 把能力暴露成模型可调用工具。

例如 Bash 由 `dsh-shell`、`dsh-bash-local` 和 `dsh-tool-bash` 组成。用户替换 provider 时，工具消费者不变。

### 3.2 用户工具插件

用户可直接编写 TypeScript plugin，使用 `defineTool` 注册工具；也允许向 `ctx.tools.register()` 提供 raw JSON Schema `ToolDefinition`。

执行管线提供：

- `tools/pre-execute`：可重排的 allow/deny/ask 策略。
- `ctx.tools.guard()`：单调最终拒绝，后续监听器无法撤销。
- `tools/execute`：超时、重试、指标等 dispatch 包装。
- `tools/post-execute`：结果变换或附加上下文。
- `tools/result`：观察不可变最终结果。

工具插件最终通过 bundle + profile + `cordis.patch.yml` 安装和组合。

### 3.3 Tool Registry 与 Scope

DSH 的 Tool Registry 支持 host/global 与 per-scope 分层：

- Scope 可以继承全局和祖先 Agent 的工具。
- `ToolRestriction` 对继承工具做 allow/deny。
- Scope 自己的注册不受该 restriction 影响。
- 多个 restriction 取交集。

这与“自定义 Agent 只能收窄，不能越过父级授权”的产品方向一致。

### 3.4 MCP

DSH MCP 采用“一台 server 一个 client plugin”：

```text
external MCP server
  → dsh-mcp-client instance
  → discover tools
  → ctx.tools.register()
```

特征：

- 支持 stdio 和 Streamable HTTP。
- 默认不启用任何 MCP server。
- 因为 stdio command 是 Agent sandbox 外的受信任可执行代码。
- 工具名使用 `mcp__<serverName>__<rawName>`。
- Settings/manager 支持添加、编辑、启用、禁用、删除、探测、重连和状态订阅。
- 配置支持 `${credential:REF}`，secret 留在 credentials provider。
- 工具级可配置 approval、timeout、输出上限、资源读取等。
- 支持 cached catalog、按需加载、连接失败保留旧工具目录等行为。
- 同一 server 的工具调用在断线重连、未知结果和不可重试错误上有明确分类。

### 3.5 Skills

DSH Skill 是独立 capability family：

- `dsh-skill`：Service Definition / registry。
- `dsh-skill-filesystem`：local provider。
- `dsh-tool-skill`：model-facing consumer。
- Skill provider 按 host+scope 分层。
- 支持 project、user、custom、bundled 等来源和优先级。
- 摘要中只给模型 `name` 与 `description`，正文由 `skill` 工具按需加载。
- 支持 `modelInvocable`、`userInvocable` 两个独立策略。
- Skill 与 Plugin 都可作为发布单元；插件可以打包 Skill。

### 3.6 用户 Agent

DSH 的 Agent Preset 是“一个 Agent 的 child plugin 列表”：

- Session 先选择一个 preset。
- Preset 内挂载 Tool、Skill、System Prompt 和 UI 等插件。
- 每次定义修改创建新 revision；已创建 Agent 保留原 composition，新 Agent 才使用新 revision。
- Preset scope 的 parent link 决定可见性；工具和 Skill registry 都按 scope 分层。
- Preset 不是安全沙箱；YAML 和插件仍能执行 Host code。

Subagent 是统一 activation 服务：

- provider registry 支持 in-process spawn、fork、ACP、DSH SDK、Codex、Claude Code。
- in-process child 可继承父 preset，也可显式选择独立 preset。
- external child 执行一次任务，不支持继续对话。
- 支持工具收窄、模型路由、结构化输出、深度、并发和终止。
- 同一棵 subagent tree 有共享 capacity 和身份；消息与中断按 Session id 授权。

## 4. OpenAI Codex

### 4.1 定制层

Codex 官方把定制拆为：

- `AGENTS.md`：持久项目指导。
- Memories：从先前工作得到的上下文。
- Skills：可复用工作流与领域知识。
- MCP：外部工具和共享系统。
- Subagents：专业任务委派。
- Plugins：Apps + Skills 的可安装分发单元。

这些是互补层，不是多个 Agent framework。

### 4.2 内置工具

Codex 的内置命令、`apply_patch`、搜索、Apps、Plugins 等能力受当前环境、sandbox、approval 和 feature 配置控制。

例如无 execution environment 时，内置 Bash、apply-patch、workspace files 和 executor MCP 不可用。

因此，内置工具并不等于无条件可调用；它们受运行环境与 Session 策略约束。

### 4.3 用户扩展工具

Codex 的用户扩展主要走：

- MCP server；
- Plugin 中的 App / MCP server；
- Skill 包；
- Custom agent 的 instructions 与能力收窄。

Codex 官方不把任意函数 handler 作为与内置工具并列的独立公开扩展模型。用户要实现新工具，稳定路径是 MCP 或 Plugin/App。

### 4.4 MCP

Codex 在 `~/.codex/config.toml` 或受信任项目的 `.codex/config.toml` 中配置 `[mcp_servers.<name>]`。

支持：

- stdio；
- Streamable HTTP；
- Bearer、OAuth/CIMD/DCR、ChatGPT session auth；
- `enabled` 禁用但保留配置；
- `required` 和 startup readiness；
- startup/tool timeout；
- `enabled_tools` allow list；
- `disabled_tools` deny list；
- server-level 和 tool-level approval mode；
- tool output token limit；
- plugin-provided MCP servers。

审批模式包括 `auto`、`prompt`、`writes`、`approve`。网络代理只覆盖命令流量，不自动覆盖 web search、apps、MCP、browser 或 Computer Use；这些表面有独立控制。

### 4.5 Skills 与 Plugins

Codex Skill 典型结构：

```text
my-skill/
  SKILL.md
  scripts/
  references/
  assets/
```

特征：

- 用户级或 repo 级。
- 先发现 `name`/`description`，选用后加载 `SKILL.md`，需要时再读取 references、运行 scripts。
- Skill 可显式调用，也可由模型按 description 自动选择。
- Skills 是 authoring format，Plugins 是 installable distribution unit。

### 4.6 Agents

Codex 内置 Agents：

- `default`：通用 fallback。
- `worker`：实现与修复。
- `explorer`：读取密集型代码探索。

Custom Agent 用 `~/.codex/agents/` 或 `.codex/agents/` 下的 standalone TOML 定义，必填：

- `name`
- `description`
- `developer_instructions`

Codex Custom Agent 可配置：

- name、description、developer instructions；
- model、reasoning effort；
- 关闭支持的 capabilities，如 shell tool、apps、plugins、memories、request-permissions tool；
- 逐 Skill 禁用或关闭 bundled skills。

Custom Agent **不能覆盖**：

- 父 Session 的 sandbox mode；
- approval policy；
- model provider；
- parent MCP server 配置。

MCP 在父 Session 配置，Custom Agent 只能通过 capability 和 Skill 选择收窄。这为 agent2live 后续若开放自建 Agent 时的“只能绑定已启用资源子集”提供了直接参照。

Subagent 继承父 Session 的 sandbox 与 permission mode。Subagent 可独立选择模型和 reasoning，但不能通过自己的配置创建独立 sandbox。

## 5. 横向对比

| 维度 | Claude Agent SDK | DeepSeek Harness | Codex |
| 内置工具 | Claude Code 内置工具；availability/permission 分离 | `dsh-tool-*` 也是 plugin | 宿主内置工具；受 environment/sandbox/feature 控制 |
| 自定义函数工具 | `tool()` + 进程内 MCP server | `defineTool` 或 raw JSON Schema plugin | 官方主路径为 MCP/App/Plugin |
| MCP transport | stdio、HTTP、SSE、进程内 | stdio、Streamable HTTP | stdio、Streamable HTTP |
| MCP 默认状态 | 显式配置并授权 | 默认无 server | 显式配置，可 disable 保留 |
| MCP 工具控制 | `allowedTools`、`disallowedTools`、tool search | scope restriction、pre-execute、guard | allow/deny tools、server/tool approval |
| Skill | `SKILL.md` 文件，SDK `skills` allowlist | 分层 Skill provider + `skill` consumer | 用户/repo Skill，metadata progressive disclosure |
| 分发单位 | Plugin | Bundle + Profile | Plugin |
| Agent 收窄 | tools/skills/MCP 配置子集 | scope + ToolRestriction/Skill layers | custom agent capability + skills 收窄 |
| Agent 定义 | 代码 `agents` 或 `.claude/agents` | YAML Agent Preset + child plugins | 内置 + TOML Custom Agent |
| Agent 模型 | `model` 或 `inherit` | 继承或受允许的独立模型路由 | 文件覆盖，未配置时继承 |
| Agent 继承 | 非 fork 新上下文；工具/Skill/MCP 可显式调整 | parent scope 决定可见性；可独立 preset | 继承父 sandbox/approval/provider/MCP |
| 外部 Agent | Plugin/Hook 可与外部系统集成 | ACP/DSH SDK/Codex/Claude provider | App/Agent 内部委派；外部能力由 MCP/插件接入 |
| 审批来源 | permission mode + allowedTools + canUseTool | pre-execute + approval service | permission mode + server/tool approval |
| 动态/按需 schema | Tool Search | tool search / on-demand MCP | MCP 延迟加载/延迟启动 |
| Skill 可调用面 | 模型 + 用户 `/name` | `modelInvocable` + `userInvocable` | 模型自动 + 显式调用 |

### 5.1 命名对标

三套 Harness 对同类能力采用了一组更稳定的实体名和布尔字段：

| 概念         | Claude Agent SDK                           | DeepSeek Harness                            | Codex                                   | agent2live 采用                                 |
| ------------ | ------------------------------------------ | ------------------------------------------- | --------------------------------------- | ----------------------------------------------- |
| MCP 服务     | `mcpServers`                               | MCP server / manager settings               | `mcp_servers.<id>`                      | `mcp_servers`、`McpServerConfig`                |
| MCP 工具     | `mcp__<server>__<tool>`                    | server 下发现并注册的 tool                  | `mcp_servers.<id>` 下的 tool            | `mcp_tools`、`server_id`                        |
| 工具可用范围 | `tools`、`allowedTools`、`disallowedTools` | `ToolRestriction`                           | `enabled_tools`、`disabled_tools`       | `enabled_tools`、`disabled_tools`、PolicyEngine |
| 启停         | MCP server 状态与工具授权分离              | server/tool enable-disable                  | `enabled`                               | `enabled`                                       |
| 权限         | `permissionMode`、`permission_policy`      | approval service / pre-execute              | `permissions.<name>`、`approval_policy` | `permission_policies`、`decision`               |
| Skill        | `skills`                                   | `skills`、`modelInvocable`、`userInvocable` | Skills                                  | `skills`、`model_invocable`、`user_invocable`   |
| 来源         | SDK、filesystem、plugin 等来源             | project/user/custom/bundled                 | built-in/user/repo/plugin               | `source=builtin\|custom`                        |
| 身份         | server key、tool name                      | registry identity                           | `<id>`                                  | `id` 稳定标识，`name` 展示名                    |
| 内容版本     | MCP schema / skill files                   | revision / hash                             | config + file content                   | `version` + `content_hash`                      |
| 外部接入     | SDK、Hook、MCP                             | provider / activation                       | App Server、MCP                         | `external_agents`                               |

Codex 的配置参考直接使用 `mcp_servers.<id>`、`enabled`、`enabled_tools`、`disabled_tools` 与 `permissions.<name>`；Claude SDK 使用 `mcpServers`、`allowedTools`、`disallowedTools`、`permissionMode` 和 `skills`。这些名称比 `tool_sources`、`origin`、`grant` 更接近用户配置和行业通用表达。

由此确定以下命名规则：

1. **来源统一用 `source`。** 不再同时使用 `origin`、来源和 source 三个词；值固定为 `builtin | custom`。
2. **身份统一用 `id`。** `id` 是本地稳定标识，`name` 只用于展示；不引入 `slug`。MCP 的 `<id>` 同时作为该 server 的工具命名空间。
3. **MCP 实体统一叫 server。** 使用 `mcp_servers`、`server_id`、`McpServerConfig`；不再使用 `tool_sources`、`source_id` 或 `McpSourceConfig` 表示同一对象。
4. **连接方式统一用 `transport`。** 值为 `stdio | http | sse`，不再用 `kind=mcp-stdio` 同时表达实体类型和传输类型。
5. **启停统一用 `enabled`。** 不再混用 `grant`、`enablement`、`pet_enabled` 和 `enabled_pet`。表的作用域已经表明它是桌宠设置时，字段直接叫 `enabled`。
6. **权限统一用 policy。** 持久化对象叫 `permission_policies`，字段用 `capability`、`decision` 和 `options_json`；`decision` 只取 `allow | ask | deny`，`grant` 不作为用户配置实体名。
7. **执行机制与归属分开。** `source` 表示内置或自定义，实际调用仍由统一 `ToolHandle`、Tool Gateway 和 PolicyEngine 决定，不额外引入 `origin` 分支。

## 6. 对 agent2live 的设计修正

### 6.1 统一 Tool Registry

内置、自定义 HTTP 工具和 MCP 工具都必须产出同一个 `ToolHandle`。

```text
Built-in Provider ─┐
Custom HTTP Tool ──┼─→ Host Extension Tool Registry
MCP Adapter ───────┘             │
                                 ▼
                       Agent Tool Gateway
                                 │
                                 ▼
                 Policy → Approval → Execute → Audit
```

`source=builtin|custom` 只用于展示、阶段启用和生命周期，不用于选择另一套执行逻辑。

### 6.2 自定义 HTTP Tool 采用 in-process provider

参考 Claude 的 `createSdkMcpServer` 和 DSH 的 tool plugin，不创建新的 Agent Runtime：

- 自定义 HTTP manifest 在宿主内编译成 ToolHandle。
- 输入 schema 走当前受限 JSON Schema → zod 转换。
- 执行只负责 HTTP 请求和结果 envelope。
- 审批、超时、输出截断、重试、审计全部仍由统一 Tool Gateway 处理。

### 6.3 MCP 是 Tool 来源，不是第二套工具系统

- 一台 server 一个 client instance。
- `mcp_servers.id` 是稳定本地命名空间，不信任远端 `serverInfo.name`；展示名单独保存为 `name`。
- 工具名使用 `mcp.<serverId>.<toolName>@1`，与现有契约保持一致。
- 当前全局 MCP client 策略改为 per-server transport union。
- 支持 server 级 enable、tool 级 allow/deny、health、probe、sync、restart 和 cached catalog。
- MCP 工具注册后与宿主工具共用 PolicyEngine 和审批。

### 6.4 Skill 保持独立

Skill 不应被编译成工具定义：

- Skill provider 负责发现和读取。
- Skill manifest 带版本、hash、资源、invocation policy。
- 模型只先看到 name/description；需要时读取正文/参考。
- Skill 声明的工具只能收窄 Agent 的已有工具集合。

建议在当前 `skillManifestSchema` 增加：

```ts
invocation: {
  model: boolean
  user: boolean
}
```

这与 Claude 的模型/用户调用双通道、DSH 的 `modelInvocable/userInvocable` 一致。

### 6.5 后续若开放自建 Agent，只能收窄

以下仅作为后续版本的设计输入，不属于当前实现范围。User Agent 配置可以做：

- 选择模型；
- 选择已启用的桌宠内置/自定义 Tool 子集；
- 选择已启用的 MCP server/tool 子集；
- 选择已启用的 Skill 子集；
- 收窄 Skill 可用工具。

User Agent 配置不能做：

- 自动修改桌宠扩展的 `enabled` 设置；
- 放宽 sandbox 或 approval；
- 引用工作台内部 Tool；
- 让未启用的 MCP/Skill 仅因 Agent 引用而变为可用；
- 修改已有运行中的定义快照。

### 6.6 Tool discovery 需要按需化

三套 Harness 都在处理大量工具导致的上下文膨胀。agent2live 当前逐工具发送完整 schema，MCP 上限为 100 个工具。

首版可先保留完整 schema，但技术设计需要预留：

- compact tool catalog：只给 name/description；
- `tool.load_schema` 或等价 discovery 工具；
- MCP `onDemand` 工具加载；
- 不改 AgentDefinition 的最终工具白名单。

这是一项 P1，但 MCP 工具数量较大时应提前开关启用。

### 6.7 内置展示与执行解耦

工作台内置工具不渲染，是 UI/API 可见性策略，不是执行架构差异。

服务端仍需：

- 在统一 Registry 中保留这些工具；
- 通过 AgentDefinition 白名单限制工作台内部 Agent；
- 不通过桌宠资源投影返回它们；
- 不因 `source` 不同而绕过 PolicyEngine。

### 6.8 智能体只组合资源，不产生新的授权

三家 Harness 都把 Agent 看作：

```text
模型与推理配置
  + instructions
  + Tool 子集
  + Skill 子集
  + 上下文/继承策略
  + 预算与并发限制
```

Agent 不会因为“引用了某个 Tool/MCP/Skill”而自动为宿主创建授权。

三套 Harness 的共同约束对 agent2live 仍然适用：

- `permission_policies` 与桌宠扩展设置为能力上限。
- 外部 Claude/Codex 使用用户本地进程自己的凭据、模型、工具和审批；agent2live 只管理事件监听或 query 转发。
- 当前版只有静态内置 Agent 和 External Agent，不提供自建 Agent 定义。
- 后续若开放 User Agent，它只选择上限内的子集，与内置 Agent 共用同一个 Harness，且不能修改 `allowedTools` 编解码结果、sandbox、approval 或 MCP server config。

## 7. 需要修改的技术设计

1. 将 CustomToolService 明确为 host extension provider，输出 `ToolHandle`。
2. 将 MCP server 明确视为动态 Tool provider，而非独立执行通道。
3. 为 Skill manifest 增加模型/用户 invocation policy。
4. 为 MCP 增加 server-level allow/deny tools 和 approval defaults。
5. 增加 Tool Search/P1 on-demand schema 方案。
6. 禁止 UI 将“内置”和“自定义”映射为不同执行器。
7. 当前版 Agent 来源只允许 `builtin | external-app`，内置 Agent 只读。
8. External Agent 配置不能混入 Provider 密钥表单。

以下事项仅记录为后续版本输入，不进入本版技术设计或里程碑：

- 自建 Agent 的不可变定义版本、资源绑定与动态 Harness 注册。
- User Agent 只能从 permission policy 与已启用扩展上限内收窄能力。
- 区分 `builtin | custom | external-app` 的 Agent 编辑与版本生命周期。

## 8. 来源

### Claude

- [Agent SDK overview](https://code.claude.com/docs/en/agent-sdk/overview)
- [Give Claude custom tools](https://code.claude.com/docs/en/agent-sdk/custom-tools)
- [Connect to external tools with MCP](https://code.claude.com/docs/en/agent-sdk/mcp)
- [Extend agents with skills](https://code.claude.com/docs/en/agent-sdk/skills)
- [Subagents in the SDK](https://code.claude.com/docs/en/agent-sdk/subagents)
- [Hooks](https://code.claude.com/docs/en/agent-sdk/hooks)

### DeepSeek Harness

- [DeepSeek Harness 官方介绍](https://www.deepseek.com/en/harness/)
- [Your first harness plugin](https://deepseek-harness.github.io/deepseek-harness/en/develop/basic/)
- [Build a tool](https://deepseek-harness.github.io/deepseek-harness/en/develop/basic/tool)
- [Three-role capability design](https://deepseek-harness.github.io/deepseek-harness/en/develop/practice/)
- [Tools subsystem source](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/tools.md)
- [MCP subsystem source](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/mcp.md)
- [Skills subsystem source](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/skills.md)
- [MCP client source](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/mcp/mcp-client/README.md)
- [MCP manager source](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/mcp/mcp-manager/README.md)
- [Extension cookbook](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/cookbook/extension-cookbook.md)
- [Agent preset](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/preset/agent-preset/README.md)
- [Agent preset registry](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/preset/agent-preset-registry/README.md)
- [Subagent subsystem](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/subagent.md)
- [DSH source repository](https://github.com/deepseek-ai/deepseek-harness)

### OpenAI Codex

- [Configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference)
- [Customization overview](https://learn.chatgpt.com/docs/customization/overview)
- [Model Context Protocol](https://learn.chatgpt.com/docs/extend/mcp)
- [Subagents and custom agents](https://learn.chatgpt.com/docs/agent-configuration/subagents)
- [Build plugins](https://learn.chatgpt.com/docs/build-plugins)
- [Codex App Server](https://learn.chatgpt.com/docs/app-server)

## 9. 调研限制

- DeepSeek Harness 处于公开预览，核心插件与 API 仍会演进；本结论对应 2026-12-12 的官方文档和 `master` 源码。
- Claude、Codex 的产品能力因客户端版本、账号、workspace 管理策略而不同；本文只比较公开文档中的稳定扩展模型。
- 本文不评价模型质量、推理能力或价格，只比较 Harness 的外部扩展机制。
