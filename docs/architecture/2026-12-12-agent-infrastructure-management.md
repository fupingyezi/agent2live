# Agent 扩展与编排管理技术设计

> 状态：已实现（2026-12-13 按代码核对；未落地项在各节标注）
>
> 日期：2026-12-12
>
> 产品依据：[Agent 扩展与编排管理 PRD](../product/2026-12-10-agent-infrastructure-management-prd.md)
>
> 上位设计：[全项目统一 Agent Harness](./2026-11-28-agent-harness.md)、[工具契约](./2026-11-08-tool-contracts.md)、[阶段路线图](./roadmap.md)
>
> 现有技术基线：[技术方案总览](./2026-11-06-idea-to-desktop-pet.md)、[数据模型](./2026-11-08-data-model.md)、[UI 系统](./2026-11-12-ui-system.md)
>
> 外部 Harness 调研：[Claude、DeepSeek Harness 与 Codex 外部工具机制](../research/2026-12-12-harness-tool-extension-survey.md)

## 1. 设计结论

“基建”只描述产品建设阶段，不是架构层级。正式实现按能力归属拆成两层：

- **Harness 外部扩展层**：Tool、MCP、Skill 及其导入、安装、校验、授权和可见性。
- **模型与编排层**：Provider 模型连接、内置智能体和 Claude/Codex 本地进程接入。

两个页面是上述两层能力的管理面组合，不新增跨层基础设施服务。

本次实现：

- 在 `application/extensions` 管理工具侧扩展。
- 扩展现有 `application/agent` 管理内置智能体投影和外部应用。
- 复用 `domains/provider` 的模型连接。
- 用户自建智能体延后实现，本版不增加动态 `AgentDefinition`。

不新建第二套 Agent Runtime，不复制 Provider 调用链，不把工作台内部工具暴露给 renderer。

核心结构：

```text
Renderer
  ToolsAndSkills / ModelsAndAgents / Settings
        │ typed HTTP + SSE invalidation
        ▼
Agent Management API
  ├── ExtensionsService
  │     ├── PetExtensionCatalog
  │     ├── PetExtensionSettings
  │     ├── CustomToolService
  │     ├── McpImportService
  │     └── SkillInstallService
  │           └── McpServerService / DiskSkillStore
  │
  └── ModelAndOrchestrationRoutes
        ├── ProviderConnectionService
        ├── ExternalAgentService
        └── 现有 Agent Harness（静态定义）
```

## 2. 当前实现盘点

### 2.1 可直接复用

| 能力             | 现有实现                                                  | 复用方式                                                           |
| ---------------- | --------------------------------------------------------- | ------------------------------------------------------------------ |
| Provider 管理    | `apps/server/src/domains/provider`                        | API 和存储保持不变，只移动 renderer 路由                           |
| Agent Harness    | `packages/agent-runtime/src/harness`                      | 继续作为唯一运行门面                                               |
| Agent 工具与审批 | `agent_tool_invocations`、`agent_approvals`、PolicyEngine | 不新增执行通道                                                     |
| MCP 工具发现     | `apps/server/src/application/mcp/tool-server.ts`          | 扩展 transport 与 server 管理                                      |
| MCP JSON Schema  | `application/mcp/json-schema.ts`                          | 自定义 HTTP 工具也复用                                             |
| Skill Runtime    | `agent_skills`、`createDiskSkillStore`                    | 增加来源、安装、删除和桌宠投影                                     |
| 外部 Agent 接口  | `packages/agent-runtime/src/external/adapter.ts`          | 实现 Claude/Codex Adapter 与注册                                   |
| UI 基础组件      | `@agent2live/ui-kit`                                      | 使用 `TabList`、`Modal`、`SurfaceCard`、`StatusPill`、`EmptyState` |

### 2.2 当前缺口

1. MCP server 只注册启用（PATCH）与导入预览/提交；测试、同步、删除、工具清单接口尚未注册。
2. 自定义 MCP 行在 UI 上有删除动作，但 `DELETE /extensions/mcp-servers/:id` 尚无后端，调用会 404。
3. Skill HTTP 安装只接受 multipart zip；目录安装只有 service 方法，没有 UI/路由。
4. 用户自建 AgentDefinition 仍延后；Agent 列表只展示内置/外部应用状态。
5. 扩展启停没有写 audit，也没有 `extension.*` / `external_agent.*` / `permission_policy.*` SSE 事件；
   renderer 的扩展页面使用内联 query key，未并入统一 invalidation。
6. 桌宠运行时仍只有 harness 骨架；`/pets` 路由不存在，侧边栏继续直接调用 `openPet()`。
7. 外部 Agent 已具备检测与持久化，但任务监控、查询转发和摘要消费仍按后续阶段实施。

### 2.3 设计不能改变的事实

- 单用户、本机、无账号、无 RBAC。
- 密钥由 Electron main 的 safeStorage vault 保存；SQLite 只保存 `secret_ref`。
- 所有模型调用和工具循环必须经过 `@agent2live/agent-runtime`。
- renderer 不直接调用 Provider、MCP 子进程或本机外部 Agent。
- 工作台内部 Agent 的模型、工具、MCP、技能和资源数量不进入用户 API。
- 自定义工具侧资源只允许桌宠阶段使用。

## 3. 方案比较

### 方案 A：按扩展层和编排层分开，页面组合展示（采用）

新增 `extensions` 管理扩展资源，扩展现有 `application/agent` 管理智能体；Provider 继续属于模型层。Renderer 只组合两个 API，不建立新的跨层服务。

优点：

- 不复制运行循环。
- 桌宠可见范围可以在服务端统一过滤。
- MCP、Skill 与自定义工具共用扩展设置与审计，权限仍由 PolicyEngine 统一判定。
- 与现有目录边界兼容。

代价：

- 需要迁移 MCP server 表和 Skill 来源元数据。

### 方案 B：只做前端聚合

Renderer 分别读取 Provider、MCP、Skill 和 Agent 定义，在客户端拼页面。

不采用的原因：

- 工作台内部资源可能通过计数、错误或接口响应泄漏。
- 无法强制自定义资源只进入桌宠阶段。
- 外部本地进程仍需要独立的状态和连接模型。

### 方案 C：新建独立 Agent 资产域

建立新的 domain、仓储和运行服务。

不采用的原因：

- 会与统一 Harness 形成两套定义与工具注册。
- MCP、Skill 已有 application 层实现，拆域只会复制生命周期。
- 与 ADR 0009 和 ADR 0010 的边界冲突。

### 3.4 外部 Harness 调研结论

Claude、DeepSeek Harness 和 Codex 的共同模式是使用统一 Tool Registry，而不是按“内置/自定义”复制执行链：

- 内置 Tool、自定义扩展 Tool 和 MCP Tool 最终都是模型可调用工具定义。
- `source` 用于 UI、生命周期、权限与审计，不用于选择不同执行器。
- MCP 是动态 Tool provider；Skill 是独立的指令/资源 provider。
- 若后续开放 User Agent，它也只能从宿主已授权能力中收窄子集，不能借 Agent 配置扩权。
- 大量工具需要 compact catalog、按需加载或 Tool Search，不能永久把所有 schema 放进上下文。

本设计据此确定：

1. 自定义 HTTP Tool 编译为 host extension provider，产出统一 `ToolHandle`。
2. MCP adapter 产出统一 `ToolHandle`。
3. 所有调用统一经过现有 Tool Gateway、PolicyEngine、Approval、Audit 与结果限额。
4. `builtin | custom` 只决定管理界面的可操作性和桌宠可见性，不决定运行路径。
5. 当前版智能体只来自 Built-in 和 External；用户自建 Agent 延后。
6. 内置 Harness 定义继续静态注册，不为未实现的自建 Agent 增加动态定义入口。

### 3.5 数据命名基线

新数据模型不再为同一概念引入多套名称。命名以三家 Harness 的公开术语为参照，并优先保持短、可检索和与 API 一致：

| 概念         | 采用名称                                        | 不再使用                                            |
| ------------ | ----------------------------------------------- | --------------------------------------------------- |
| 资源归属     | `source: builtin \| custom`                     | `origin`、并行维护两套来源字段                      |
| 稳定身份     | `id`                                            | `slug`                                              |
| 展示名称     | `name`                                          | 把 `slug` 当展示名                                  |
| 版本与内容   | `version`、`content_hash`                       | `resource_hash`、多套 hash 别名                     |
| MCP 服务     | `mcp_servers`、`server_id`、`McpServerConfig`   | `tool_sources`、`source_id`、`McpSourceConfig`      |
| MCP 工具     | `mcp_tools`                                     | 仅面向 MCP 却仍叫通用 `tool_definitions`            |
| 传输方式     | `transport: stdio \| http \| sse`               | 用 `kind=mcp-*` 同时表达实体和传输                  |
| 启用状态     | `enabled`                                       | `grant`、`enablement`、`pet_enabled`、`enabled_pet` |
| 权限         | `permission_policies`、`capability`、`decision` | 把 `grant` 当作用户权限配置实体                     |
| 外部进程接入 | `external_agents`、`connection_status`          | `external_agent_connections`                        |

约束：

- 数据库列、DTO 字段和公开 API 使用同一术语；只在现有代码迁移适配层保留旧名。
- `id` 是稳定且不可复用的引用：内置资源来自代码，导入资源来自 manifest 或导入时生成；`name` 可以修改。MCP server 的 `id` 同时作为工具命名空间。
- `source` 只表达内置或用户来源，实际执行路径由统一 `ToolHandle` 与 Tool Gateway 决定。
- 表本身已限定为桌宠范围时，布尔字段直接叫 `enabled`，不再重复写 `pet_`。
- 既有 `tool_sources`、`tool_definitions`、`McpSourceConfig` 只作为迁移前的当前实现名称记录。

## 4. 模块与文件结构

### 4.1 Contracts

新增：

```text
packages/contracts/src/agent/
  extensions.ts
  custom-tool.ts
  external.ts
  agent.ts
  operation.ts
  agent-debug.ts
  skill.ts
```

并统一从 `packages/contracts/src/agent/index.ts` 再导出。

契约约束：

- 所有 DTO `.strict()`。
- 扩展 DTO 的 `source` 为 `builtin | custom`，`extensionKind` 为 `tool | mcp | skill`。
- 智能体 DTO 的 `source` 为 `builtin | external`；不再使用 `external-app`。
- 公开路由已经限定为桌宠管理面，DTO 不携带 `entrypoint`、`stage` 或 `workbench` 字段。
- 所有时间保持 Unix ms，由服务端统一 JSON serializer 决定输出表示。
- secret 字段只允许出现在服务端内部类型，不进入 renderer DTO。

在 `packages/contracts/src/system/ids.ts` 增加：

```ts
externalAgent: 'xag'
```

### 4.2 Server application

Harness 外部扩展新增：

```text
apps/server/src/application/extensions/
  routes.ts                 扩展资源与启用
  service.ts                启停、可见性与能力校验
  custom-tools.ts           自定义 HTTP 工具
  mcp-imports.ts            导入预览/提交
  pet-extension-catalog.ts  桌宠可见资源投影
  index.ts
```

模型与编排层扩展现有 `application/agent`：

```text
apps/server/src/application/agent/
  external-agents.ts
  management-routes.ts
```

系统级设置仍由 `app` 组合：

```text
apps/server/src/application/system-management/
  permissions.ts
  about.ts
  routes.ts
  index.ts
```

模块内部可以相对导入；其他 application、app 和 domain 只从各自 `index.ts` 导入公共类型与服务。

### 4.3 MCP 扩展

保留现有目录，新增或拆分：

```text
apps/server/src/application/mcp/
  client.ts          transport factory 与连接
  safe-fetch.ts      HTTPS/loopback、DNS、重定向校验
  server-config.ts   discriminated union 与持久化归一化
  config-import.ts   mcpServers/servers/single 导入解析
  tool-server.ts     工具发现、命名与注册
  register.ts        启动时注册可用工具
  json-schema.ts     MCP 与自定义 HTTP 工具共用
```

`McpServerConfig` 改为：

```ts
type McpServerConfig =
  | {
      id: string
      transport: 'stdio'
      command: string
      args: string[]
      env: Record<string, string>
    }
  | {
      id: string
      transport: 'http'
      url: string
      headers: Record<string, string>
      timeoutMs: number
    }
  | {
      id: string
      transport: 'sse'
      url: string
      headers: Record<string, string>
      timeoutMs: number
    }
```

这里的 `env` 和 `headers` 是连接前解析后的具体值。持久化配置另用 `StoredMcpServerConfig`，值必须是 `secret:<secretRef>` 或明确允许的非敏感字面量。

### 4.4 Skills 扩展

```text
apps/server/src/application/skills/
  store.ts
  bundled.ts
  installer.ts
  archive.ts
  routes.ts
```

职责：

- `store.ts`：版本读取、审批、来源/桌宠可见性。
- `bundled.ts`：只负责随包来源，复用通用安装器。
- `installer.ts`：内存预览、临时目录、原子安装、删除。
- `archive.ts`：zip 结构预检与受限解压。

### 4.5 Renderer

新增 `studio/agent-management` UI 组合模块：

```text
apps/desktop/src/renderer/studio/agent-management/
  api/
    index.ts
    custom-tool-secrets.ts
    mcp-secrets.ts
  components/
    ManagementPage.tsx
    PageBar.tsx
    ResourceCard.tsx
    ResourceRow.tsx
    Controls.tsx
    index.ts
  index.ts
```

页面继续落在现有 `studio/routes/<Name>Page/`：

```text
routes/
  ToolsAndSkillsPage/
  ModelsAndAgentsPage/
  SettingsPage/
  AboutPage/
  PermissionsPage/
```

需要同步修改：

- `apps/desktop/src/renderer/studio/App.tsx`
- `apps/desktop/src/renderer/studio/components/StudioAppShell/StudioAppShell.tsx`
- `apps/desktop/src/renderer/studio/routes/index.ts`
- `tsconfig.paths.json` 增加 `@studio/agent-management`
- `scripts/check-module-boundaries.mjs` 的 `PUBLIC_MODULE_ALIASES` 与 `STUDIO_MODULES`

不得从 `@studio/agent-management` 深路径导入。

## 5. 资源可见性

可见性在服务端 `PetExtensionCatalog` 决定：

```ts
type McpTransport = 'stdio' | 'http' | 'sse'
type McpConnectionStatus = 'pending' | 'connected' | 'failed' | 'needs_auth'
type PetResourceStatus = 'ready' | 'needs_test' | 'reauthorization_required' | 'partial' | 'unavailable'

interface PetExtensionItemBase {
  id: string
  source: 'builtin' | 'custom'
  name: string
  description: string
  status: PetResourceStatus
  enabled: boolean
  readOnly: boolean
  rowVersion: number
}

interface PetToolItem extends PetExtensionItemBase {
  extensionKind: 'tool'
  version: string
  contentHash: string
  approval: 'never' | 'policy' | 'always'
}

interface PetMcpItem extends PetExtensionItemBase {
  extensionKind: 'mcp'
  transport: McpTransport
  connectionStatus: McpConnectionStatus
  toolCount: number
  contentHash: string
}

interface PetSkillItem extends PetExtensionItemBase {
  extensionKind: 'skill'
  version: string
  contentHash: string
  fileCount: number
  allowedToolCount: number
}

type PetExtensionItem = PetToolItem | PetMcpItem | PetSkillItem
```

规则：

1. 仅工作台使用的内置工具不在 catalog 构造范围内。
2. 内置资源必须有显式 `includedInPet: true`，不能按“未标记即默认显示”处理。
3. 自定义工具、MCP 服务和技能由数据库查询，但统一经过权限与健康检查。
4. 工作台定义、工具 ID、数量、调试元数据只存在于 Harness 的静态内部目录，不进入该 catalog 或前端 API。
5. `GET /agent-definitions` 属于内部调试接口。正式构建默认不注册该路由；只有显式设置 `AGENT_DEBUG_CONSOLE=1` 时才可访问。工具与技能、模型与智能体页面和普通 Studio renderer 均不得调用它。

DTO 使用 `extensionKind` 判别联合，禁止通过 `metadata: unknown` 携带未约束字段。`readOnly` 由 `source=builtin` 派生；自定义资源固定为 `false`。

建议在代码级建立唯一清单：

```ts
export const PET_BUILTIN_TOOL_IDS = [
  // 只列明确供桌宠使用的工具
] as const
```

未列入该集合的 `HARNESS_BUILTIN_TOOL_IDS`、领域工具和 sandbox 工具都不渲染。

内置技能也需要显式来源元数据。只靠 `agent_skills` 行无法区分随包安装和用户导入，因此增加：

- `source`: `builtin | custom`
- `included_in_pet`: `0 | 1`

`included_in_pet` 表示发布制品是否被明确列入桌宠资源，不等于用户启用状态；用户启停仍由 `pet_extension_settings.enabled` 管理。

现有随包技能迁移时默认 `source=builtin, included_in_pet=0`，避免把工作台技能暴露到新页面。将来明确供桌宠使用时，由发布清单声明 `includedInPet`，安装器写入。

## 6. 数据模型

新增迁移：

- `0023_extensions.sql`：MCP server、自定义工具、扩展设置、Skill 来源字段。
- `0024_external_agents.sql`：Claude/Codex 本地进程配置与连接状态。
- `0025_permissions.sql`：本地权限策略。
- `0026_extension_columns.sql`：`agent_skills.lifecycle` 与 `external_agents.control_channels_json`。

### 6.1 MCP servers 与 MCP tools

既有 `tool_sources` 和 `tool_definitions` 只能表达 stdio MCP。迁移后使用与各 Harness 一致的两级实体：

```sql
create table mcp_servers (
  id text primary key,
  name text not null,
  transport text not null check (transport in ('stdio', 'http', 'sse')),
  source text not null default 'custom' check (source in ('builtin', 'custom')),
  config_json text not null,
  connection_status text not null check (
    connection_status in ('pending', 'connected', 'failed', 'needs_auth')
  ),
  lifecycle text not null default 'active' check (lifecycle in ('active', 'deleted')),
  row_version integer not null default 1,
  created_at integer not null,
  updated_at integer not null
);

create table mcp_tools (
  id text primary key,
  server_id text not null references mcp_servers(id),
  name text not null,
  schema_hash text not null,
  approved_schema_hash text,
  risk text not null check (risk in ('read', 'network', 'local_write', 'high_risk')),
  status text not null check (status in ('pending_reapproval', 'approved', 'disabled')),
  created_at integer not null,
  updated_at integer not null,
  unique (server_id, name)
);
```

- `mcp_servers.id` 是稳定本地标识，同时作为 `mcp.<serverId>.<toolName>` 命名空间；`name` 只用于展示。
- `transport` 只表示连接方式，不再使用 `kind=mcp-stdio` 同时表达实体类型和传输类型。
- `source` 统一表示 `builtin | custom`，与自定义工具和 Skill 来源字段一致。
- `mcp_tools.id` 是模型可引用的公开工具 ID；`name` 是 MCP server 返回的工具名。
- `connection_status` 只描述最近一次连接探测结果；桌宠是否启用只由 `pet_extension_settings.enabled` 表达。

迁移需要重建父子表。当前 migration runner 在整个迁移集外层使用事务，不能在事务中切换 `PRAGMA foreign_keys`，因此按以下顺序执行：

1. 将旧 `tool_sources` 重命名为临时父表。
2. 创建 `mcp_servers`，把 `kind=mcp-stdio` 迁移为 `transport=stdio`，`status=healthy` 映射为 `connected`，`unavailable` 映射为 `failed`，`source=custom`。
3. 创建 `mcp_tools`，复制旧 `tool_definitions` 的公开 ID、`tool_name`、schema 和审批状态。
4. 删除旧 `tool_definitions` 和临时父表。
5. 执行 `PRAGMA foreign_key_check`，存在残留时迁移失败。

迁移测试必须从包含 0022 数据的数据库升级，而不能只验证空库。

### 6.2 自定义 HTTP 工具

```sql
create table custom_tools (
  id text primary key,
  current_version_id text,
  status text not null check (status in ('ready', 'invalid', 'deleted')),
  row_version integer not null default 1,
  created_at integer not null,
  updated_at integer not null
);

create table custom_tool_versions (
  id text primary key,
  tool_id text not null references custom_tools(id) on delete restrict,
  version text not null,
  name text not null,
  description text not null,
  manifest_json text not null,
  input_schema_json text not null,
  content_hash text not null check (length(content_hash) = 64),
  side_effect text not null check (side_effect in ('read', 'proposal', 'workspace-write', 'external')),
  approval text not null check (approval in ('never', 'policy', 'always')),
  created_at integer not null,
  unique (tool_id, version),
  unique (tool_id, content_hash)
);
```

`custom_tools` 是稳定逻辑资源，`custom_tool_versions` 保存不可变内容。manifest 必须包含稳定的 `id`、展示用 `name` 和 `version`；不再需要独立 `slug`。ToolHandle 使用稳定 `id=custom.<id>` 和独立 `version`，不再把 version 拼入 id。

manifest `id` 使用 `^[a-z][a-z0-9-]{1,63}$`，导入后不可修改；`name` 可修改且不参与引用。

`current_version_id` 的环形外键不放进 SQLite DDL，由 `CustomToolService` 在单事务中保证它存在且属于当前 `custom_tools.id`。

导入规则：

- 同 id、同 version、同 content hash：复用现有版本。
- 同 id、同 version、不同 content hash：拒绝覆盖，要求提升 version。
- 新内容创建新 `custom_tool_versions` 行，并更新 `current_version_id`。
- 新工具 version 创建新的 `pet_extension_settings` 行，默认 `enabled=0`；旧版本设置只服务已有 run 的解释，不自动把启用状态复制给新版本。
- 已有 run 保留旧 version、content hash 和资源快照；历史版本通过 run-scoped registry 固定解析，不能把所有历史版本同时注册进默认 registry。

### 6.3 桌宠扩展设置

```sql
create table pet_extension_settings (
  extension_kind text not null check (extension_kind in ('tool', 'mcp', 'skill')),
  extension_id text not null,
  version text not null default '',
  content_hash text not null,
  enabled integer not null default 0 check (enabled in (0, 1)),
  row_version integer not null default 1,
  updated_at integer not null,
  primary key (extension_kind, extension_id, version)
);
```

表名已经限定为桌宠设置，因此布尔字段使用 `enabled`，不增加 `workbench_enabled`、`stage` 或重复的 `pet_enabled`。阶段限制由服务端能力集合和 PolicyEngine 表达。

内置资源不写入该表；其只读可用性由发布清单、连接状态和系统能力派生。`extension_kind + extension_id` 是跨资源表的逻辑引用，不建立跨表外键，`PetExtensionSettings` 必须在同一事务内验证目标资源存在、来源为 `custom` 且 hash 一致。

`content_hash` 用于 schema 或内容变化后使旧启用状态失效：

- 自定义工具：manifest content hash。
- MCP server：server 配置 hash；单个工具 schema 仍由 `approved_schema_hash` 控制。
- Skill：manifest 与文件 content hash。

### 6.4 自建智能体延后

当前版本不创建 `pet_agents`、Agent definition version 或 Agent resource binding 表。内置 Agent 继续使用代码目录，外部 Agent 使用下面的 `external_agents`。

后续开放自建 Agent 时重新评审并新增迁移，不在当前 `0024` 中预埋半成品表。

### 6.5 外部智能体（external_agents）

```sql
create table external_agents (
  id text primary key,
  app text not null check (app in ('claude', 'codex')),
  name text not null,
  version text,
  detection_status text not null check (detection_status in ('not_detected', 'detected')),
  process_status text not null check (process_status in ('stopped', 'running', 'unavailable')),
  connection_status text not null check (
    connection_status in ('disconnected', 'monitor_only', 'connected', 'incompatible', 'error')
  ),
  allowed_workspaces_json text not null default '[]',
  permissions_json text not null,
  monitor_enabled integer not null default 1 check (monitor_enabled in (0, 1)),
  query_forward_enabled integer not null default 0 check (query_forward_enabled in (0, 1)),
  summary_enabled integer not null default 0 check (summary_enabled in (0, 1)),
  enabled integer not null default 0 check (enabled in (0, 1)),
  row_version integer not null default 1,
  checked_at integer,
  created_at integer not null,
  updated_at integer not null,
  unique (app)
);
```

该表只保存 agent2live 侧的本地进程与控制通道配置。Claude/Codex 的凭据、完整 transcript 和原生会话不落该表，也从不进入 agent2live secret store。`enabled` 是桌宠入口的启停状态；检测、进程和控制通道分别使用 `detection_status`、`process_status` 与 `connection_status`，避免一个 `status` 同时承担三种含义。

组合约束：

- `enabled=1` 要求 `process_status=running` 且 `connection_status in ('monitor_only', 'connected')`。
- `query_forward_enabled=1` 要求 `connection_status=connected`，并确认 query 控制通道可用。
- `monitor_enabled=1` 要求至少一个受支持的 monitor/Hook 通道可用。
- `permissions_json` 只能收窄全局 `permission_policies`；全局 `deny` 不允许被外部 Agent 配置覆盖。
- 三个状态列保存最近一次探测结果，仅用于展示；创建新 run 或转发 query 前必须重新检查进程和控制通道。

### 6.6 权限策略

```sql
create table permission_policies (
  capability text primary key check (
    capability in ('files', 'commands', 'network', 'external_apps', 'pet', 'diagnostics')
  ),
  decision text not null check (decision in ('allow', 'ask', 'deny')),
  options_json text not null,
  row_version integer not null default 1,
  updated_at integer not null
);
```

权限策略不包含 user、role 或 tenant 字段。迁移在空表中插入六个默认 capability：文件与命令默认收紧，外部应用和网络默认关闭，桌宠低风险能力可开启，诊断必须显式触发。

权限合并使用“全局策略 + 资源/外部 Agent 约束”的交集：任何一层为 `deny` 即拒绝；需要审批时不能被子级提升为 `allow`。运行期 `PolicyEngine` 通过 `permissionResolver` 读取当前决策：工具声明的 `capabilities` 取最严格结果，`deny` 直接拒绝（`PERMISSION_DENIED`），`ask` 进入审批（`PERMISSION_ASK`），`allow` 不削弱工具自身的 `approval: 'always'`。

## 7. 分层启用与生命周期

### 7.1 启用

桌宠扩展资源启用请求：

```http
PATCH /api/v1/extensions/{tools|mcp-servers|skills}/:id
If-Match: 3
Content-Type: application/json

{
  "version": "1.0.0",
  "contentHash": "<sha256-hex>",
  "enabled": true
}
```

外部本地进程智能体的启用请求：

```http
PATCH /api/v1/external-agents/:id
If-Match: 3
Content-Type: application/json

{
  "enabled": true
}
```

桌宠扩展启用顺序：

1. 校验资源类型与 id。
2. 校验资源存在且不是只读内置资源。
3. 校验请求携带的 `contentHash` 与当前内容一致。
4. 启用时校验资源 `status=ready`，并校验对应 permission capability；例如远程 MCP 需要
   network，stdio MCP 需要 commands。
5. 以 `If-Match` 更新 `pet_extension_settings.enabled`。

当前实现不额外检查 MCP server 是否 `connected`、是否存在已批准工具，也不检查 Skill manifest
允许的工具子集；这两项是待补的准入条件。三个写入路径分别是 `/extensions/tools/:id`、
`/extensions/mcp-servers/:id` 和 `/extensions/skills/:id`。`version` 对自定义工具和 Skill 必填；
MCP server 无独立内容版本，省略后规范化为空字符串，仍必须提供当前 `contentHash`。

当前启用/停用不写审计，也不发系统事件。

外部智能体启用当前只做 `If-Match` 与字段 schema 校验；本地进程是否 `running`、
`connection_status` 是否达到 `monitor_only`/`connected`、控制通道与权限策略是否允许接入，
仍是后续要补的准入校验。无论是否启用，都不检查 agent2live 的 Provider 模型；Claude/Codex 使用
其本地进程自己的模型。

### 7.2 停用

- 更新 `pet_extension_settings.enabled` 或 `external_agents.enabled`，不删除资源内容。
- 新 Agent Run 在创建期拒绝使用该资源。
- 用户只修改启用状态时，已创建的 run 依赖创建时冻结的静态定义与资源快照继续执行。
- MCP 工具句柄在运行时注册表中保持存在，避免停用动作中断正在执行的 run；新 run 的可用性由静态定义和准入校验控制。
- Skill 绑定已写入 run 的继续使用原 hash；新 run 不新增绑定。
- 外部 schema/hash 漂移不同于用户停用：下一次工具或 Skill 使用必须 fail closed 或进入重新授权，不得静默使用变化后的定义。

### 7.3 删除

删除采用 tombstone：

1. UI 删除前检查活跃 run、资源引用和权限状态。
2. 资源标记 `lifecycle=deleted` 或 `status=deleted`。
3. 立即从用户投影和未来定义编译中移除。
4. 保留数据库元数据与磁盘内容，直到没有活跃 run 和引用。
5. 清理任务只删除不可达内容并写审计。

删除不能级联移除仍被历史 run 引用的资源内容；历史 run 必须仍可解释自己的定义和资源快照。

### 7.4 schema 与 content hash 漂移

- MCP server 的 transport、command、URL、headers 结构或 tool allow/deny 配置变化后更新 server `contentHash`，并把桌宠 `enabled` 置为 `0`；用户重新测试后才能启用。仅轮换同一 secret 引用中的值不改变非敏感配置 hash。
- MCP：工具 hash 改变后，仅把受影响工具转为 `pending_reapproval`；server 级桌宠设置保留，其他未变化工具继续可用。受影响工具在重新审批前不可调用。
- MCP 同步新增的工具进入 `pending_reapproval`；远端消失的工具标记 `disabled` 并保留元数据，不自动删除历史。旧 run 需要该工具但远端已不存在时返回不可用，不得替换成同名新工具。
- Skill：content hash 改变后写 `pending_reapproval`，关闭桌宠启用状态。
- 自定义工具：manifest hash 改变后创建新内容版本，旧版本保留；未重新确认前不能用于新 run。

漂移处理边界：

| 变化                         | 已有 run                                           | 新 run                   |
| ---------------------------- | -------------------------------------------------- | ------------------------ |
| 用户停用资源或 Agent         | 保留创建时定义快照                                 | 拒绝使用                 |
| 本地自定义工具发布新 version | 旧 ToolHandle 在引用释放前保留                     | 使用用户确认后的 version |
| MCP 远端 schema 漂移         | 下一次调用拒绝并等待重新授权，不自动信任新 schema  | 旧启用状态失效           |
| Skill 内容/hash 漂移         | 下一次加载或执行拒绝并等待重新授权，不静默替换正文 | 旧启用状态失效           |

## 8. 自定义 HTTP 工具

### 8.1 Manifest

```json
{
  "schemaVersion": "custom-tool/1",
  "id": "project-summary",
  "version": "1.0.0",
  "name": "项目摘要",
  "description": "读取项目摘要",
  "inputSchema": {
    "type": "object",
    "properties": {
      "projectId": { "type": "string" }
    },
    "required": ["projectId"],
    "additionalProperties": false
  },
  "execution": {
    "kind": "http",
    "method": "POST",
    "url": "https://example.com/tools/project-summary",
    "headers": {
      "Authorization": { "secret": true }
    },
    "timeoutMs": 30000
  },
  "sideEffect": "read",
  "approval": "policy"
}
```

限制：

- `inputSchema` 复用 `convertMcpInputSchema` 的受限 JSON Schema 子集。
- `url` 使用与 Provider 相同的私网/loopback 规则，并对每次重定向重新校验。
- HTTP 工具执行结果上限使用 `MCP_TOOL_MAX_OUTPUT_BYTES`，超限进入 artifact。
- 自定义工具只能出现在桌宠定义中，不能注册进任何工作台静态定义。
- 不导入远程脚本、shell、任意命令或可执行代码。

执行语义固定：

- `GET` 只允许把输入中的字符串、数字和布尔值编码到 query。
- `POST` 把完整输入对象序列化为 JSON request body。
- 只接受 `2xx` 响应，响应必须是 JSON。
- 非 `2xx`、超时、过大响应或非 JSON 响应都转换为稳定工具错误。
- `manifest_json` 持久化时把 secret header 值替换为 `secret:<secretRef>`，不保存明文。

### 8.2 Host extension ToolHandle

`CustomToolService` 是 Harness 外部扩展的 host-side provider，将 manifest 转成与内置工具完全同构的 `ToolHandle`：

```ts
defineTool(
  {
    id: `custom.${manifest.id}`,
    version: manifest.version,
    description: manifest.description,
    inputSchema: converted.schema,
    parametersJson: converted.parametersJson,
    outputSchema: z.unknown(),
    sideEffect: manifest.sideEffect,
    approval: manifest.approval,
    timeoutMs: manifest.execution.timeoutMs,
    maxOutputBytes: 32_768,
    concurrency: 'exclusive'
  },
  executeHttpTool
)
```

默认 registry 对每个 Tool ID 只注册当前启用的一个 version；`allowedTools` 继续使用稳定 ID。历史 run 根据创建时快照构建 run-scoped registry，只注册其引用的精确 version。新 run 创建前再次检查 `pet_extension_settings.enabled` 和 PolicyEngine。

执行路径必须与内置工具一致：

```text
ToolHandle.execute
  → Tool Gateway preparation
  → PolicyEngine
  → ApprovalService
  → HTTP executor
  → normalized result / artifact
  → Audit
```

CustomToolService 不能自行实现第二套超时、审批、输出截断或工具循环。它只提供“如何执行 HTTP 请求”和“工具声明是什么”。

导入 API：

| 方法   | 路径                                      | 说明                    |
| ------ | ----------------------------------------- | ----------------------- |
| GET    | `/api/v1/extensions/tools`                | 桌宠可见自定义工具      |
| POST   | `/api/v1/extensions/tool-imports/preview` | 解析单份或数组 manifest |
| POST   | `/api/v1/extensions/tool-imports/commit`  | 保存工具与 secret refs  |
| DELETE | `/api/v1/extensions/tools/:id`            | tombstone 删除          |

预览收到原始 JSON 后只返回脱敏字段、schema 结果和 blocking issues；不返回 secret 明文。提交时复用 MCP 的 secret store broker，写入 database 前完成 URL、permission policy、content hash 和冲突校验。单个数组项失败只阻止该项，其他有效项仍可进入确认步骤。

## 9. MCP 传输与导入

### 9.1 Transport Factory

把单一 `createStdioMcpClientFactory` 改为：

```ts
export interface McpClientFactory {
  connect(server: McpServerConfig): Promise<McpClient>
}

export function createMcpClientFactory(options: {
  requestTimeoutMs: number
  maxToolPages: number
  fetch?: SafeMcpFetch
}): McpClientFactory
```

映射：

- `stdio` → `StdioClientTransport`
- `http` → `StreamableHTTPClientTransport`
- `sse` → `SSEClientTransport`

三类 transport 共用 `SdkMcpClient` 的分页、发现上限和调用超时。

server 与工具策略参考三家 Harness 的共同结构：

- MCP server 默认关闭，启用后独立 mount。
- stdio MCP 的 command 属于宿主进程外的受信任本地代码；保存和启用分别受 `commands` capability 约束，首次启用必须显示风险确认。
- 配置删除前可 `enabled=false` 保留，不丢失凭据与工具目录。
- server 级提供 `enabled_tools`、`disabled_tools` 和默认 approval mode。
- tool 级可覆盖 approval mode、timeout 和 output limit。
- 连接失败保留上一代工具目录，但调用返回不可用；后台按退避策略重连。
- 工具公开名使用 `mcp.<serverId>.<toolName>@1`，不信任远端 `serverInfo.name`。
- 探测使用独立连接，不影响当前已 mount 的实例。
- cached catalog 可用于启动展示；实际调用仍需 live connection 和当前审批。

### 9.1.1 按需 Tool Discovery

Claude 默认使用 Tool Search，DSH 支持 tool search/on-demand MCP，Codex 支持延迟 MCP 启动和按需加载。agent2live 当前逐工具注入完整 schema，工具多时会挤占上下文预算。

P0 先保持完整 schema，满足本轮管理界面。P1 增加：

- `ToolCatalogEntry`：只含 name、description、source、extension kind。
- `tool.load_schema`：按当前 AgentDefinition 白名单加载完整 schema。
- MCP server 可标记 `onDemand`，初始只注册 loader 和 catalog section。
- 加载后的可用集合仍不能超过 AgentDefinition、启用设置与 permission policy 的交集。

按需加载只改变模型上下文注入方式，不改变权限、审批或执行器。

### 9.2 JSON 导入归一化

`config-import.ts` 接受：

- `{ mcpServers: Record<string, unknown> }`
- `{ servers: Record<string, unknown> }`
- 单个 server object
- server object array

归一化结果不直接落库：

```ts
interface McpImportCandidate {
  candidateId: string
  suggestedId: string
  name: string
  transport: 'stdio' | 'http' | 'sse'
  config: StoredMcpServerConfig
  warnings: string[]
  blockingErrors: FieldError[]
}
```

规则：

- 有 `command` 且没有 `url`：stdio。
- 有 `url`：按 `type`，未声明时按 http。
- `stdio` 只接受 command 字符串和 args 字符串数组。
- 不支持 `${ENV}`、相对命令解析和远程模板展开。
- 多个候选中单个无效只影响自身。
- 同名冲突不自动覆盖；提交请求必须带明确的 action：`create | replace`。

### 9.3 预览与提交

预览不写数据库：

```http
POST /api/v1/extensions/mcp-server-imports/preview
Content-Type: application/json
```

提交：

```http
POST /api/v1/extensions/mcp-server-imports/commit
Idempotency-Key: ...
Content-Type: application/json
```

提交步骤：

1. 再次执行归一化，不使用 renderer 返回的派生字段。
2. 将字面密钥通过扩展后的主进程 secret broker 保存。
3. 用测试连接和 `listTools()` 验证。
4. 在事务中写入 `mcp_servers`、`mcp_tools` 和发现结果。
5. 清理未使用的 secret。
6. 新建 `pet_extension_settings` 记录，`enabled=0`。

扩展 secret broker：

```text
sidecar -> main: { type: "secret.store", id, label, value }
main -> sidecar: { type: "secret.store.response", id, secretRef }
```

只在 main 的 `assertStudio` 本地进程边界内处理。server 日志不得记录 value。

### 9.4 MCP server API

当前已注册：

| 方法  | 路径                                            | 说明                        |
| ----- | ----------------------------------------------- | --------------------------- |
| GET   | `/api/v1/extensions/pet-resources`              | 工具、MCP、Skill 的统一投影 |
| PATCH | `/api/v1/extensions/mcp-servers/:id`            | 启用/停用                   |
| POST  | `/api/v1/extensions/mcp-server-imports/preview` | 解析导入并预览              |
| POST  | `/api/v1/extensions/mcp-server-imports/commit`  | 提交导入                    |

`GET /extensions/pet-resources` 只投影 `lifecycle=active`。以下接口尚未注册，UI 暂不应暴露对应动作：
`GET /extensions/mcp-servers`、`POST /extensions/mcp-servers/:id/test`、
`POST /extensions/mcp-servers/:id/sync`、`DELETE /extensions/mcp-servers/:id`、
`GET /extensions/mcp-servers/:id/tools`。

## 10. Skill 安装与删除

### 10.1 预览请求

HTTP 只接受 multipart zip：

```http
POST /api/v1/extensions/skill-imports/preview
Content-Type: multipart/form-data
```

文件字段为 `archive`。目录安装只存在于 `SkillInstaller.previewDirectory` 服务方法，当前没有 HTTP
路由或 UI 入口；需要目录安装时再补 multipart 目录上传或本地路径选择。

预览返回：

- manifest 摘要。
- 文件树。
- 文件数、总字节数。
- 指令预览。
- `references` 与 `resources` 清单。
- `allowedTools`。
- 内容 hash。
- blocking issues。

Skill manifest 增加调用策略：

```ts
interface SkillInvocationPolicy {
  model: boolean
  user: boolean
}
```

- `model=true`：Skill 元数据进入模型 catalog，并由模型按需调用。
- `user=true`：Skill 出现在用户可调用的 Skill/Command 列表。
- 两者可以独立设置，不能把用户可调用误当成模型可用。
- manifest 未声明时，自定义桌宠 Skill 默认两者都为 `true`。
- 模型只先收到 name、description 与版本；完整 instructions 和 references 按需读取。

迁移为 `agent_skills` 增加：

```sql
alter table agent_skills add model_invocable integer not null default 1
  check (model_invocable in (0, 1));
alter table agent_skills add user_invocable integer not null default 1
  check (user_invocable in (0, 1));
```

`SkillDto` 携带两个策略字段；`agent_skill_bindings` 仍只冻结 `id/version/hash`，Skill Runtime 在加载时读取当前 manifest 策略并再次校验。修改策略视为 Skill 内容元数据变化，需要关闭桌宠启用状态并重新确认。

### 10.2 安装

通用安装器复用 bundled installer 的路径与 hash 逻辑：

1. 在临时目录构造并校验包。
2. 检查 id/version 不覆盖不同内容。
3. `renameSync` 原子发布版本目录。
4. 写入或复用 `agent_skills` 审批行。
5. 写入 `source=custom, included_in_pet=1`。
6. 创建 `pet_extension_settings` 行，`enabled=0`。

失败时删除临时目录；DB 写入失败时删除刚发布且没有其他引用的版本目录。

### 10.3 zip 安全

zip 解压不使用无上限内存展开：

- 文件大小上限 16 MiB。
- 解压后单文件上限 1 MiB。
- 解压后总大小上限 8 MiB。
- 文件数上限 200。
- 压缩比上限 100。
- 拒绝绝对路径、`..`、反斜杠、NUL、符号链接条目和重复路径。

当前实现使用 `fflate.unzipSync` 在 sidecar 进程内解压，解压前检查 zip 目录与每个条目的声明大小，
尚未限制路径深度，也没有放入隔离 worker。后续如需把深度、内存与实测解压总量作为硬约束，应改为
流式 zip reader 并在 worker 中执行；在此之前该安装入口只面向用户手动选择的本地 Skill 包。

### 10.4 API

| 方法   | 路径                                       | 说明             |
| ------ | ------------------------------------------ | ---------------- |
| GET    | `/api/v1/extensions/skills`                | 桌宠可见技能摘要 |
| POST   | `/api/v1/extensions/skill-imports/preview` | zip 预览         |
| POST   | `/api/v1/extensions/skill-imports`         | 安装             |
| DELETE | `/api/v1/extensions/skills/:id/:version`   | tombstone 删除   |

现有 `/api/v1/skills/:id/:version/approve` 保留，用于 hash 复核。

## 11. 智能体列表

当前版本只实现两类智能体：

| 来源     | 存储              | 可操作性                                  |
| -------- | ----------------- | ----------------------------------------- |
| builtin  | 代码定义          | 只读                                      |
| external | `external_agents` | 检测本地进程、监听/转发、工作区与桌宠启用 |

规则：

- 内置智能体由代码静态注册，不进入创建、编辑、删除流程。
- 工作台内部 Agent 不出现在桌宠智能体列表。
- Claude Agent 与 Codex 使用用户本地进程的模型、凭据、工具和审批。
- 当前版不保存用户自定义 Agent 配置，不增加动态 `AgentDefinition` provider。
- 当前版不开放任意 Subagent/DAG 编排；现有 Harness 编排能力继续服务内部工作流。

智能体列表 API：

| 方法 | 路径                          | 说明                     |
| ---- | ----------------------------- | ------------------------ |
| GET  | `/api/v1/agents`              | 内置与本地进程智能体列表 |
| GET  | `/api/v1/external-agents/:id` | 读取只读配置或进程状态   |

External Agent DTO 包含 `source=external`、`app`、`detectionStatus`、`processStatus`、`connectionStatus`、`controlChannels`、`monitorEnabled` 与 `queryForwardEnabled`，不包含账号或凭据字段。

### 11.1 后续能力

用户自建智能体不属于当前版本。后续启动该能力前至少需要单独确定：

- 不可变 Agent 定义版本。
- 动态 Harness 注册和恢复。
- Tool/MCP/Skill 子集与 permission policy、启用设置的交集。
- 权限只能收窄、不能扩权。
- 创建、编辑、删除、试运行和迁移流程。

当前数据模型、API 和里程碑不得为未确定的自建 Agent 设计保留可误用占位。

## 12. Claude Agent 与 Codex

### 12.1 P0 检测

新增 `ExternalAgentService`：

```ts
interface ExternalAgentProbe {
  app: 'claude' | 'codex'
  detect(): Promise<{
    installed: boolean
    running: boolean
    version: string | null
    executable: string | null
    protocolCompatible: boolean
    controlChannels: Array<'monitor' | 'query'>
    controlChannelAvailable: boolean
  }>
}
```

命令探测只执行固定参数：

- `claude --version`
- `codex --version`

不拼接用户输入，不在 shell 中运行。输出有长度和超时限制。

进程接入边界：

- agent2live 不提供 Claude/Codex 登录流程，不读取、复制或转存其账号凭据。
- 用户自己的本地进程负责账号、模型路由、网络和原生 Session。
- `monitor` 通过官方 Hook/事件接口接收归一化任务状态和完成摘要。
- `query` 通过本地进程受支持的 query/控制接口转发任务，不解析终端文本、不模拟 GUI。
- 只有进程运行且至少一个受支持控制通道可用时，状态才进入 `connected`。
- 未开放控制通道时只保留检测、状态和外部打开，不伪造应用内连接。
- agent2live 的 permission policy 只决定是否允许连接/转发以及向外部进程暴露哪些工作区；不能替代或伪装外部进程自己的工具审批。若控制协议不支持传入受限权限，则不得开放 query 转发。

### 12.2 状态

连接状态分三轴记录，避免一个 `status` 同时表达安装、进程和协议：

```text
detectionStatus: not_detected | detected
processStatus:   stopped | running | unavailable
connectionStatus: disconnected | monitor_only | connected | incompatible | error
```

UI 展示映射：

| PRD 状态           | detectionStatus | processStatus | connectionStatus         |
| ------------------ | --------------- | ------------- | ------------------------ |
| 未检测             | not_detected    | stopped       | disconnected             |
| 已检测，未运行     | detected        | stopped       | disconnected             |
| 运行中，控制不可用 | detected        | running       | disconnected             |
| 已连接             | detected        | running       | monitor_only / connected |
| 需要更新           | detected        | running       | incompatible             |
| 不可用             | detected        | unavailable   | error                    |

检测失败保留上次静态配置，但不得显示“已连接”。

### 12.3 运行接入

生产外部运行器实现 `ExternalAgentAdapter`，有两种接入模式：

1. **监听模式：** 不向 Claude/Codex 发任务，只通过受支持 Hook/事件接口接收任务开始、等待、完成、失败和摘要，形成 durable `external_agent.summary` 事件。
2. **转发模式：** agent2live 把 query、工作目录和显式上下文交给用户已有的本地进程，等待该进程返回终态摘要或引用；完整 transcript 留在外部进程。

实现规则：

- Codex 优先使用 App Server stdio JSON-RPC；Claude 使用其本地进程受支持的 query/control 接口。
- adapter 只返回终态摘要和受限输出，不持久化完整 transcript。
- 转发 query 通过 `external_agent` 编排节点接入同一 Harness。
- `createAgentRuntime` 把已启用的 adapter 组成 `ExternalAgentRegistry` 并传给 `createAgentHarness`；注册表为空时外部节点 fail closed。
- 若外部进程未提供受支持控制接口、版本不兼容或权限门禁未通过，只启用 monitor 或外部打开。

## 13. HTTP API 总表

### 13.1 桌宠扩展投影

```http
GET /api/v1/extensions/pet-resources
```

响应只包含桌宠阶段可见的 Tool/MCP/Skill：

```json
{
  "schemaVersion": "extensions/1",
  "tools": {
    "builtin": [],
    "custom": []
  },
  "mcpServers": {
    "builtin": [],
    "custom": []
  },
  "skills": {
    "builtin": [],
    "custom": []
  },
  "counts": {
    "builtin": 0,
    "custom": 0
  }
}
```

不包含：

- 工作台定义 ID。
- 工作台工具数量。
- 工作台模型选择。
- workbench-only built-in 名称。

### 13.2 模型、编排与系统设置

| 方法  | 路径                                 | 说明           |
| ----- | ------------------------------------ | -------------- |
| GET   | `/api/v1/agents`                     | 桌宠智能体列表 |
| GET   | `/api/v1/external-agents`            | 外部应用配置   |
| PATCH | `/api/v1/external-agents/:id`        | 配置与启停     |
| POST  | `/api/v1/external-agents/:id/detect` | 重新检测       |
| POST  | `/api/v1/external-agents/:id/test`   | 测试连接       |
| GET   | `/api/v1/system/permission-policies` | 权限策略       |
| PATCH | `/api/v1/system/permission-policies` | 修改权限策略   |
| GET   | `/api/v1/system/about`               | 关于信息       |

模型供应商继续使用现有 `/api/v1/providers`，不做数据迁移。

当前版唯一明确提供给桌宠的内置 Agent 为 `pet-companion`（桌宠助手）。它只投影公开的 id、名称、职责和只读标记，不读取 Harness 的工作台定义集合；后续新增内置 Agent 必须经过独立发布清单，不能按目录自动投影。

## 14. Renderer 设计

### 14.1 路由

```text
/tools
/tools?tab=mcp
/tools?tab=skills
/agents
/agents?tab=agents
/settings
/settings/about
/settings/permissions
```

旧路由：

```text
/settings/providers → /agents?tab=models
```

使用 React Router redirect，不保留旧页面组件入口。

### 14.2 侧边栏

`StudioAppShell` 路由选中规则：

- `/tools` → 工具与技能
- `/agents` → 模型与智能体
- `/settings`、`/settings/*` → 设置
- `/`、`/characters/*` → 角色

当前没有 `/pets/*` 路由；侧边栏的桌宠入口直接调用 `window.agent2live.openPet()` 打开独立窗口。
桌宠列表页属于后续阶段。

图标：

- 角色：`Users`
- 桌宠：`Rabbit`
- 工具与技能：`Wrench` 或 `Boxes`
- 模型与智能体：`Bot` 或 `Cpu`
- 设置：`Settings`

### 14.3 页面拆分

`ToolsAndSkillsPage` 只消费聚合资源接口：

```tsx
<TabList tabs={TOOL_TABS} active={tab} onChange={setTab} />
<ResourceSection title="桌宠内置" resources={builtin} readOnly />
<ResourceSection title="自定义" resources={custom} onImport={openImport} />
```

`ResourceSection` 不根据 `source` 自行过滤；服务端已经过滤。前端仍保留 `source` 字段用于展示，但不负责安全。

`ModelsAndAgentsPage`：

- 模型 tab 复用现有 `ProviderConnectionCard` 与 `ProviderConnectionEditor`。
- 移除 Provider 页面自己的 settings aside。
- 继续使用 `@studio/providers` 的表单流程。
- 添加官方图标映射组件和 fallback。

图标资源：

```text
apps/desktop/src/renderer/studio/assets/providers/
  deepseek-color.svg
  zhipu-color.svg
  volcengine-color.svg
  kimi-color.svg
  qwen-color.svg
  minimax-color.svg
  anthropic.svg
  openai.svg
```

映射键直接使用 `FIXED_PROVIDER_PRESETS` 的 id：

| Preset id         | 资产                   |
| ----------------- | ---------------------- |
| `deepseek-chat`   | `deepseek-color.svg`   |
| `zhipu-vision`    | `zhipu-color.svg`      |
| `volcengine-ark`  | `volcengine-color.svg` |
| `kimi-chat`       | `kimi-color.svg`       |
| `qwen-chat`       | `qwen-color.svg`       |
| `minimax-chat`    | `minimax-color.svg`    |
| `custom` 或未知值 | 字母圆形 fallback      |

只使用有明确再分发许可的本地资源；默认 fallback 使用 UI token 生成的字母圆形，不远程加载品牌素材。

### 14.4 设置

`SettingsPage` 只有两项整行列表：

- 关于 → `/settings/about`
- 权限管理 → `/settings/permissions`

不在设置列表渲染模型供应商、MCP、技能或工具。

### 14.5 查询与状态

当前页面使用组件内联 query key（如 `['extensions','pet-resources']`、`['agents']`），尚未收敛到
集中 `queryKeys`。扩展启停、外部 Agent 与权限变更没有对应 SSE 事件；`invalidateForEvent` 仍只
处理 character/project/job/system scope。页面操作后依赖 mutation 响应刷新，跨窗口同步需要手动
刷新。扩展事件与统一 invalidation 是后续缺口，不应在文档或测试中假定已存在。

### 14.6 视觉约束

当前仓库可用的页面基线为 [Provider 视觉基线](../../e2e/visual-baselines/phase1/providers-1440x900.png)。新设计图只改变信息架构与组件编排，不改变 Studio 的浅色工作台、紧凑间距、单一强调色和低噪声状态表达。

沿用现有 Studio：

- `AppFrame` + `NavigationRail` 外壳。
- `PageHeader` 承载页标题与主动作。
- 3 tab 使用 `TabList`，窄屏允许横向滚动，不把 tab 变成下拉框。
- 内置与自定义使用两个连续 section，不并排挤压。
- 资源行使用 `SurfaceCard` 或统一列表 row，保持当前 1440×900 Provider 页面的浅色工作台节奏。
- 双阶段不能出现：当前版本只显示桌宠开关，页面无“工作台”文案。
- Modal 使用现成 `Modal` 焦点管理；删除使用 `ConfirmModal`。
- 全部颜色、圆角、间距使用 ui-kit token，不新增裸值。

## 15. 权限与安全

### 15.1 权限 capability

| 组       | 存储键          | 服务端执行点                                                                                                                  |
| -------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| 文件     | `files`         | 外部 Agent workspace、技能目录选择；不拦截本地文档读写与 OS 沙箱脚本                                                          |
| 命令     | `commands`      | stdio MCP 启动、外部 CLI 检测与非隔离命令；不拦截已隔离的沙箱脚本                                                             |
| 网络     | `network`       | 外部模型/图像 Provider（image.generate、board.generate、asset.generate 等）、See-through 分解、HTTP/SSE MCP、自定义 HTTP 工具 |
| 外部应用 | `external_apps` | Claude/Codex 连接与外部 Agent 转发                                                                                            |
| 桌宠     | `pet`           | 通知、动作、桌面控制                                                                                                          |
| 诊断     | `diagnostics`   | 诊断导出与日志附件                                                                                                            |

运行期 `PolicyEngine` 在每次工具判定时读取当前策略，权限变更影响后续工具决策（包括进行中 run
的下一次调用）；已创建 run 的冻结上下文与已执行动作不受影响。工具没有声明 capability 时不参与
权限审批。

### 15.2 SSRF

新增 `mcpEndpointSchema`：

- 仅 HTTPS；仅 loopback 允许 HTTP。
- 拒绝 userinfo。
- 拒绝 private/link-local/metadata address。

`safeMcpFetch`：

1. 每次请求前解析 DNS。
2. 拒绝任一解析结果为受禁地址。
3. `redirect: manual`，最多 5 跳。
4. 每一跳重新验证 URL 和 DNS。
5. 限制响应大小和超时。

### 15.3 输出与注入

- MCP 和自定义 HTTP 工具结果继续标记 `trust: untrusted-external`。
- 超限结果进入 artifact，只返回摘要。
- Skill 内容只作为上下文数据，不能改变 system prompt 或工具权限。
- renderer 不展示原始 secret、进程环境或命令完整输出。

### 15.4 审计

动作至少包含：

- `extension.tool.imported`
- `extension.tool.deleted`
- `extension.tool.enabled_changed`
- `extension.mcp_server.created`
- `extension.mcp_server.deleted`
- `extension.mcp_server.enabled_changed`
- `extension.skill.installed`
- `extension.skill.deleted`
- `extension.skill.enabled_changed`
- `external_agent.changed`
- `permission_policy.changed`

审计只记录 id、hash、结果、动作类型和稳定错误码，不记录 secret、headers、完整 manifest 或用户指令正文。
当前扩展启停、外部 Agent 更新与权限策略修改尚未写入这些审计动作；此清单是待实现的安全要求。

## 16. 错误与恢复

新增稳定错误码：

| 错误码                         | HTTP | 场景                       |
| ------------------------------ | ---- | -------------------------- |
| `PET_RESOURCE_NOT_FOUND`       | 404  | 桌宠资源不存在             |
| `PET_RESOURCE_DISABLED`        | 409  | 资源未启用                 |
| `PET_RESOURCE_HASH_CHANGED`    | 409  | 内容 hash 变化             |
| `PET_RESOURCE_SCOPE_DENIED`    | 403  | 自定义资源被请求用于工作台 |
| `MCP_IMPORT_INVALID`           | 422  | JSON 或传输配置无效        |
| `MCP_TRANSPORT_UNSUPPORTED`    | 422  | 当前构建不支持该传输       |
| `MCP_CONNECTION_FAILED`        | 503  | 预览/测试连接失败          |
| `SKILL_INVALID`                | 422  | Skill 结构或文件不合法     |
| `SKILL_HASH_CHANGED`           | 409  | 内容 hash 变化             |
| `EXTERNAL_AGENT_NOT_DETECTED`  | 404  | 外部应用未安装             |
| `EXTERNAL_AGENT_NOT_CONNECTED` | 409  | 外部应用未连接             |

已知缺口：安装器的 `SKILL_PACKAGE_INVALID` / `SKILL_PACKAGE_TOO_LARGE` 尚未登记到错误注册表，
HTTP 层会落成 `SYS_INTERNAL`；`PET_RESOURCE_IN_USE` 也没有实现。两者登记前不能作为稳定 API 错误。

恢复规则：

- 导入/安装失败不能留下新资源行。
- MCP 同步失败保留上次连接状态与启用设置，只标记当前不可用。
- 单独工具 schema 漂移只停用该工具，不停整个 MCP server。
- 删除失败保持 tombstone 前的原状态。
- 外部进程控制通道断开时保留最近状态，但禁止新任务转发，等待重新检测或连接。

## 17. 测试设计

### 17.1 Contracts

- 所有 DTO 拒绝额外字段。
- DTO 不包含 `entrypoint`、`stage` 或 `workbench` 字段。
- `PetExtensionItem` 按 `extensionKind` 正确收窄，不接受 `metadata: unknown` 绕过类型约束。
- `source=builtin` 的 DTO 固定 `readOnly=true`，`source=custom` 固定 `readOnly=false`。
- 自定义工具 manifest 只接受 HTTP 执行。
- MCP import 的常见 JSON 形状归一化稳定。
- secret/header 字段不会出现在 DTO。

### 17.2 MCP

- stdio、HTTP、SSE 三种 fake server 的发现和调用。
- HTTP redirect、DNS rebinding、私网地址、metadata IP。
- JSON 导入多服务、单服务、`servers`/`mcpServers` 兼容。
- schema 漂移只撤销受影响工具。
- MCP server 删除 tombstone 不打断已运行任务。
- `connection_status` 不包含 `disabled`；启用状态只能从 `pet_extension_settings.enabled` 读取。
- 0023 数据迁移后只保留 `mcp_servers`/`mcp_tools` 目标名称，旧 `tool_sources`/`tool_definitions` 不进入新 API。
- 同名 server 使用不同 id 时按显式 `create` 处理，不得静默覆盖已有配置。
- 内置 server 的写启用请求被拒绝，也不创建 `pet_extension_settings` 行。
- 过期 `contentHash` 的启用请求返回稳定冲突错误，不更新 `enabled`。
- MCP server 的连接配置或 tool allow/deny 变化会关闭桌宠启用状态并要求重新测试；纯 secret 值轮换不受影响。
- MCP 同步新工具需要重新审批，消失工具标记 `disabled` 且不破坏历史记录。
- `commands=deny` 时 stdio MCP 可保存但不能启用，首次启用必须有独立风险确认。

### 17.3 Skills

- 目录和 zip 的正常安装。
- 路径穿越、符号链接、绝对路径、反斜杠、重复路径。
- zip bomb、超大文件、超深目录。
- 同 id/version 内容冲突不覆盖。
- hash 变化进入待重审。
- 删除后历史 run 绑定仍可解释。
- 随包 Skill 迁移默认为 `source=builtin, included_in_pet=0`，不会因缺少标记而进入桌宠列表。

### 17.4 Agent

- 当前版智能体列表只包含内置和 External 两类来源。
- 内置 Agent 以只读 DTO 投影，没有创建、编辑、删除或版本接口。
- 正式构建中不存在自建 Agent 的配置表、API、路由或测试入口。
- `GET /agents` 与 `GET /agents/:id` 不返回工作台内部 Agent。
- 内置 Agent 的资源目录、数量和工作台状态不出现在响应中。
- 当前版不提供动态 `AgentDefinition` provider，create/resume 始终使用静态注册定义。
- 自定义资源无法进入工作台定义。
- 内置资源目录不泄漏 workbench-only 工具。
- 同一 Tool ID 无论来自内置、HTTP extension 还是 MCP，都经过同一 Policy/Approval 路径。
- Skill 的 `model` 与 `user` invocation 独立生效。
- External Agent DTO 不混入 Provider 密钥、账号、登录态或凭据字段。
- External Agent 配置不能覆盖 agent2live 的 Provider、Tool Gateway 或本地权限边界。
- `enabled=1`、query 转发与控制通道能力不满足组合约束时，写入被拒绝。
- 外部 Agent 的 `permissions_json` 只能收窄全局 `permission_policies`，无法把全局 `deny` 改为 `allow`。
- 缓存的检测/进程/连接状态不能代替 run 创建前和 query 转发前的实时探测。
- External Agent monitor 模式只生成任务投影，不读取或保存完整 transcript。
- External Agent query 模式只通过受支持控制通道发送任务并接收摘要，不解析 GUI/终端文本。
- Claude/Codex 页面不存在登录、账号凭据或 API Key 字段。
- 自定义工具同一 ID 发布新 version 后，默认 registry 只注册新版本，`allowedTools` 中的 ID 不变。
- 恢复旧 run 时使用 run-scoped registry 注册其记录的旧 version，不依赖 `registry.resolve(id)` 在多个版本间猜测。

### 17.5 API 与 E2E

- If-Match 冲突返回 `RESOURCE_STALE`。
- 导入失败没有半写行。
- 侧边栏五项与 active 状态。
- 三个 tab 刷新保持。
- 自定义资源只显示桌宠开关，无工作台文案。
- 模型配置从 settings 迁移并重定向。
- 设置列表只显示关于和权限管理。
- 关于页与权限页真实数据。
- `/extensions/pet-resources` 及所有页面中不存在 workbench-only 工具名称或计数。
- 正式构建中 `/api/v1/agent-definitions` 返回 `RESOURCE_NOT_FOUND`，不通过接口暴露工作台定义目录。
- 正式构建中不存在 `POST/PATCH/DELETE /api/v1/agents` 路由。
- 正式构建中不存在 `/harness-extensions` 或 `/agent-orchestration` 旧路由别名。
- 资源列表和详情中不出现 `slug`、`origin`、`grant` 或互相冲突的 `petEnabled/enabledPet` 字段。
- 智能体页面没有新建、编辑、复制、试运行或版本历史入口。
- Playwright 覆盖 1440×900 与窄屏。

### 17.6 门禁

至少运行：

```bash
pnpm typecheck
pnpm test
pnpm check:module-boundaries
pnpm check:structure
pnpm check:code-style
pnpm token:lint
pnpm api:openapi:check
pnpm test:e2e
```

若新增依赖，再运行 `pnpm check:no-prohibited` 和打包冒烟。

## 18. 实施顺序

### 阶段 0：分层契约与迁移

- 新增 contracts。
- 新增 `0023_extensions`、`0024_external_agents`、`0025_permissions` 三个迁移。
- 添加 OpenAPI manifest 与 response types。
- 增加 error registry、ID prefix 和审计动作。

### 阶段 1：扩展资源

- `PetExtensionCatalog`。
- `PetExtensionSettings`。
- 聚合资源和启用设置 API。
- 内置资源过滤测试。

### 阶段 2：MCP

- transport discriminated union。
- safe fetch。
- JSON import normalizer。
- MCP server CRUD、test、sync、delete。
- secret broker store。
- server/tool allow-deny 与 approval defaults。
- P1：cached catalog、on-demand tool loading 与 compact catalog。

### 阶段 3：Skill

- universal installer。
- directory/zip preview。
- tombstone 删除。
- `source/included_in_pet` 元数据。

### 阶段 4：自定义 HTTP 工具

- manifest contract。
- JSON Schema 转换。
- ToolHandle 注册。
- 稳定 ID / 独立 version 与 run-scoped registry。
- 权限和输出边界。

### 阶段 5：外部应用

- Claude/Codex 检测。
- workspace 与权限配置。
- 可选的 ExternalAgentAdapter 注册。

### 阶段 6：前端

- Extension / agent API、query keys、SSE invalidation。
- 新侧边栏与路由。
- ToolsAndSkills。
- ModelsAndAgents。
- Settings/About/Permissions。
- 旧 Provider 路由重定向。

### 阶段 7：集成收口

- E2E、视觉基线、OpenAPI、打包。
- 安全 fixture。
- 迁移回滚/备份验证。
- 验证正式构建没有自建 Agent 的持久化、API、路由和 UI。

## 19. 风险与处理

| 风险                            | 影响                   | 处理                                      |
| ------------------------------- | ---------------------- | ----------------------------------------- |
| 把内置 Agent 展示成可编辑配置   | 用户误以为能改内部编排 | 只读 DTO、静态定义、拒绝写接口            |
| MCP HTTP 重定向绕过 SSRF 限制   | 本机数据暴露           | 手动重定向、每跳 DNS/IP 重校验            |
| stdio MCP 执行任意本地命令      | 本机文件或进程被控制   | 默认关闭、命令权限、风险确认、无自动启用  |
| zip 解压占用内存                | sidecar 崩溃           | 独立 worker/进程与压缩比、大小、时间上限  |
| 删除活跃资源破坏历史            | run 无法恢复           | tombstone、引用检查、延迟 GC              |
| 前端自行过滤造成泄漏            | 用户看到内部资源       | 服务端 catalog 唯一过滤来源               |
| 旧 Skill 无法区分来源           | 工作台技能误显示       | 迁移默认 `builtin + included_in_pet=0`    |
| Provider 页面迁移造成回归       | 模型配置不可用         | 复用 API/表单流程，旧路由重定向，E2E 回归 |
| Claude/Codex 本地控制通道不兼容 | 只能监听或外部打开     | 官方控制接口门禁；禁止 GUI/终端文本解析   |

## 20. 验收映射

| PRD 需求                | 技术落点                                                |
| ----------------------- | ------------------------------------------------------- |
| 五项侧边栏与三条新路由  | `StudioAppShell`、`App.tsx`                             |
| 工具、MCP、技能三 tab   | `ToolsAndSkillsPage` + `TabList`                        |
| 只显示桌宠扩展资源      | `PetExtensionCatalog`                                   |
| 自定义资源只有桌宠开关  | `pet_extension_settings.enabled` 无 workbench 字段      |
| 内置只读                | resource DTO `source/readOnly` + 服务端拒绝写           |
| MCP JSON 导入           | `config-import.ts` + preview/commit                     |
| stdio/HTTP/SSE          | `createMcpClientFactory`                                |
| Skill 目录/zip 导入     | `installer.ts` + `archive.ts`                           |
| 模型配置迁移            | `ModelsAndAgentsPage` + 旧路由重定向                    |
| 当前版不支持自建智能体  | 无 `pet_agents` 表、写 API、路由与 UI                   |
| Agent 来源与只读边界    | `source` DTO + builtin static catalog + external source |
| Claude/Codex            | `external_agents` + detector/adapter                    |
| 设置列表                | `SettingsPage`                                          |
| 关于                    | `/api/v1/system/about`                                  |
| 权限管理                | `permission_policies` + permission guard                |
| 工作台内部 Agent 不透明 | 服务端 catalog 过滤 + 不调用 agent-definitions 调试接口 |

本文定义的是 Harness 外部扩展与模型/编排管理面的目标实现。落地时必须先完成 Contracts、migration、权限边界和投影，再接前端；不得先做静态页面后补权限，否则会形成无法证明的阶段隔离。

## 21. 设计评审记录

### 21.1 已修正

| 严重度 | 发现                                                               | 结论                                                                          |
| ------ | ------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| High   | Custom Tool 说“版本不可变”，但初稿只有单行可更新 manifest          | 拆为 `custom_tools` 逻辑资源与 `custom_tool_versions` 不可变内容              |
| High   | “所有变化只影响新 run”与 MCP/Skill 远端内容漂移冲突                | 区分用户启停/配置变更与外部 schema/content 漂移；后者在下一次使用 fail closed |
| High   | 第三方产品直接使用 “Claude Code” 名称与官方品牌规则冲突            | UI 改为 “Claude Agent”，明确不使用 Claude Code 品牌                           |
| High   | 把“本地进程接入”误解成 agent2live 登录或托管 Claude 凭据           | 明确只监听官方事件或转发 query，凭据与原生 Session 留在用户进程               |
| High   | 当前范围仍包含自建 Agent 的数据、API、测试与里程碑                 | 全部移出本版，作为需重新评审的后续能力；正式构建验证不存在可误用占位          |
| High   | 外部 Agent 的 `permissions_json` 可能被误用为覆盖全局权限          | 明确只能收窄，合并规则为交集；全局 `deny` 不能被子级改为 `allow`              |
| High   | 自定义工具把 version 拼入 ToolHandle ID，且多版本可能同时注册      | ID 保持稳定，version 独立；默认与历史 run 使用不同 scope 的单一版本 registry  |
| Medium | Skill 调用策略未落数据模型                                         | `agent_skills` 增加 `model_invocable` 与 `user_invocable`                     |
| Medium | 调研中的未来 Agent 语义可能被误写成当前实现范围                    | 调研结论保留为后续输入，不进入当前数据模型、API 或里程碑                      |
| Medium | 数据命名混用 `origin/source`、`grant/enabled`、`slug/id`           | 统一为 `source`、`enabled`、`id`，并按 Harness 术语使用 MCP server/tool       |
| Medium | MCP `connection_status=disabled` 与桌宠 `enabled` 重复表达启停     | 连接状态只保留探测结果，启停只由 `pet_extension_settings.enabled` 表达        |
| Medium | `PetExtensionItem.metadata: unknown` 使判别联合失去类型安全        | 改为按 `extensionKind` 收窄的 Tool/MCP/Skill DTO，并显式提供 `readOnly`       |
| Medium | MCP 单工具 schema 漂移被写成清除整个 server 的启用状态             | 改为只停受影响工具，server 和未变化工具继续可用                               |
| Medium | Claude/Codex、内置/自定义、Tool/MCP/Skill 可能被实现成多套执行路径 | 统一为 ToolHandle + Tool Gateway + Policy/Approval + Audit                    |
| Medium | 大量 MCP Tool 会占满上下文                                         | 增加 P1 compact catalog / on-demand schema / Tool Search 方案                 |

### 21.2 剩余非阻塞决策

以下事项不阻塞管理面和数据模型落地，但会影响发布范围：

1. 用户本机 Claude 进程是否稳定开放受支持的事件监听和 query/control 接口。
2. Codex App Server 的商业与分发条款是否允许目标使用方式。
3. 自定义 HTTP Tool 首版只做声明式 provider，是否需要在后续提供 plugin bundle 分发。
4. P1 Tool Search 的默认开关和工具数量阈值。

### 21.3 评审结论

技术设计内部已不存在需要新建第二套 Agent Runtime、第二套 Tool Gateway 或跨层 Infrastructure Service 的阻塞问题。外部应用接入按“用户本地进程 + 官方控制通道”设计；控制通道不可用时降级为监听或外部打开，不进入登录托管流程。
