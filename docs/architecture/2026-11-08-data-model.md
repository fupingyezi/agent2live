# agent2live 数据模型 v1

> 状态：单用户本地工作区基线，已按当前迁移与四段 Live2D 工作台修订
> 日期：2026-11-26（2026-12-13 修订）
> 对应架构：[agent2live 技术方案 v1.7](./2026-11-06-idea-to-desktop-pet.md)
> 阶段流程：[各阶段完整工作流](./2026-11-08-stage-workflows.md)

## 1. 建模约定

### 1.1 存储与类型

- 首版本地数据库使用 SQLite WAL；后续云端可迁移 PostgreSQL。
- ID 使用应用侧生成的 26 位 ULID，以 `TEXT` 保存。
- 数据库时间使用 Unix 毫秒 `INTEGER`；API 输出 RFC 3339 字符串。
- 布尔值使用 `INTEGER NOT NULL CHECK(value IN (0,1))`。
- 枚举值使用 `TEXT` + CHECK，或由同一张 lookup/state 表约束。
- JSON 使用 `TEXT` 保存，并在写入前通过同版本 Zod Schema 校验。
- Blob 不写入 SQLite；`assets.sha256` 指向内容寻址 Blob Store。
- 密钥不写入数据库，只保存 `secret_ref`。
- 可变业务实体带 `row_version INTEGER NOT NULL DEFAULT 1` 做乐观并发。
- 删除默认软删除：`deleted_at INTEGER NULL`；只有纯派生数据允许硬删除。
- 术语区分：`asset` 指用户上传或系统持有的原始素材（blob、图片、PSD），`artifact` 指 AI 或工具生成的过程产物或结果。

### 1.1.1 单用户与工作区边界

首版数据库代表一个本地单用户工作区：

- 不建立 `users`、`accounts`、`tenants`、`teams` 或 `memberships` 表。
- 领域表不增加 `user_id`、`tenant_id` 或账户所有权列；`created_by`/`updated_by` 也不作为首版权限字段。
- sidecar 的本地 bearer token 只保护本机 API，不是用户身份或数据库查询范围。
- 审计中的 `local-user` 是本地操作者标签，不是账号外键。
- 领域表内的 `owner_id` 指 PromptInput、ArtVersion 等业务实体 ID，绝不表示用户 ID。
- 同一工作区内的 `assets.sha256` 全局去重；Provider 配置、备份和记忆空间都是工作区级资源。
- 未来引入账号、多工作区、共享或同步时，必须进行显式 schema migration，不能靠当前占位字段猜测。

### 1.2 外键与生命周期

- 默认 `ON DELETE RESTRICT`，避免误级联删除创作历史。
- 纯组成数据可 `ON DELETE CASCADE`；例如桌宠阶段的 `memory_vectors` 会随记忆条目清理。
- `project_forks` 不随父项目级联删除；父子关系保留 provenance。
- `live2d_project_versions` 的项目归属、父版本、来源 ArtVersion、版本号和创建时间不可变；阶段与活动指针属于该历史分支的当前状态。
- `art_versions`、`prompt_versions`、`model_builds`、`model_artifacts` 的内容都是不可变快照。
- Live2D 的立绘准备、图层和绑定改用可编辑文档与操作历史，完整定义见
  [Live2D 可编辑文档数据模型](2026-11-27-live2d-document-model.md)。
- Blob GC 根据 `assets`、`asset_links`、版本快照和模型 artifact 的总引用决定，不按单个项目目录删除。

### 1.3 通用审计字段

除纯关系表外，主要业务表包含：

| 字段          | 类型         | 说明                    |
| ------------- | ------------ | ----------------------- |
| `created_at`  | INTEGER      | 创建时间，毫秒时间戳    |
| `updated_at`  | INTEGER      | 最后修改时间            |
| `deleted_at`  | INTEGER NULL | 软删除时间              |
| `row_version` | INTEGER      | 乐观并发版本，从 1 开始 |

## 2. 实体关系

保留原全量 ER 总图用于查看全局关系，同时再按“角色创作、Live2D、桌宠、工具”提供四张可读性更高的细分图。总图与细分图并存；active 指针、审计字段和候选状态等细节放在对应表定义中。

### 2.1 总图

```mermaid
erDiagram
  CHARACTERS ||--o{ ART_PROJECTS : "拥有"
  CHARACTERS ||--o{ CHARACTER_BRIEF_VERSIONS : "定义"
  CHARACTER_BRIEF_VERSIONS |o--o{ PROMPT_INPUT_SUBMISSIONS : "供输入引用"
  CHARACTER_BRIEF_VERSIONS ||--o{ PERSONA_VERSIONS : "编译人格"
  ART_PROJECTS ||--o{ PROJECT_FORKS : "派生分支"
  ART_PROJECTS ||--o{ PROMPT_INPUT_SUBMISSIONS : "接收输入"
  ART_PROJECTS ||--o{ PROMPT_DRAFTS : "编辑草稿"
  ART_PROJECTS ||--o{ PROMPT_VERSIONS : "生成提示词版本"
  ART_PROJECTS ||--o{ ART_VERSIONS : "产生版本"
  ART_PROJECTS ||--o{ LIVE2D_PROJECTS : "创建制作项目"
  PROMPT_INPUT_SUBMISSIONS ||--o{ ASSET_LINKS : "关联素材"
  PROMPT_VERSIONS ||--o{ PROMPT_SUGGESTIONS : "接收建议"
  PROMPT_VERSIONS ||--o{ ASSET_LINKS : "保存有序参考图"
  ASSETS ||--o{ ART_VERSIONS : "提供最终立绘"
  GENERATION_CANDIDATES }o--o| ART_VERSIONS : "被采纳为"
  ART_VERSIONS ||--o{ LIVE2D_PREPARATION_PROMPT_VERSIONS : "作为准备来源"
  LIVE2D_PREPARATION_PROMPT_VERSIONS ||--o{ LIVE2D_READY_ART_VERSIONS : "生成"
  LIVE2D_PROJECTS ||--o{ LIVE2D_READY_ART_VERSIONS : "包含分层用立绘"
  LIVE2D_READY_ART_VERSIONS ||--o{ LAYER_SPEC_VERSIONS : "送入分层"
  LIVE2D_PROJECTS ||--o{ LAYER_SPEC_VERSIONS : "包含图层方案"
  LIVE2D_PROJECTS ||--o{ RIG_PLAN_VERSIONS : "包含绑定方案"
  LAYER_SPEC_VERSIONS ||--o{ RIG_PLAN_VERSIONS : "作为绑定基线"
  LAYER_SPEC_VERSIONS ||--o{ MODEL_BUILDS : "提供图层与 PSD"
  RIG_PLAN_VERSIONS ||--o{ MODEL_BUILDS : "配置绑定"
  LIVE2D_PROJECTS ||--o{ MODEL_BUILDS : "发起构建"
  MODEL_BUILDS ||--o| MODEL_ARTIFACTS : "生成模型产物"
  PETS }o--o| MODEL_ARTIFACTS : "使用模型"
  PETS ||--o{ PERSONA_VERSIONS : "拥有人格版本"
  PETS ||--o{ CONVERSATIONS : "发起对话"
  MEMORY_SPACES ||--o{ MEMORY_ITEMS : "存储记忆"
  MEMORY_ITEMS ||--o| MEMORY_VECTORS : "生成向量"
  AGENT_SESSIONS ||--o{ AGENT_RUNS : "包含运行"
  AGENT_RUNS ||--o{ AGENT_RUNS : "派生子运行"
  AGENT_RUNS ||--o{ AGENT_EVENTS : "记录事件"
  AGENT_RUNS ||--o{ AGENT_TOOL_INVOCATIONS : "调用工具"
  AGENT_RUNS ||--o{ AGENT_CHILD_RESULTS : "汇总子结果"
  AGENT_SESSIONS ||--o| AGENT_SESSION_MEMORY : "提交会话检查点"
  MCP_SERVERS ||--o{ MCP_TOOLS : "暴露工具"
  CUSTOM_TOOLS ||--o{ CUSTOM_TOOL_VERSIONS : "发布版本"
  AGENT_SKILLS ||--o{ AGENT_SKILL_BINDINGS : "绑定到运行"
```

下面的细分图用于按领域阅读；总图继续作为完整关系索引。

### 2.2 角色、提示词与立绘

```mermaid
erDiagram
  CHARACTERS ||--o{ ART_PROJECTS : "拥有"
  CHARACTERS ||--o{ CHARACTER_BRIEF_VERSIONS : "定义"
  ART_PROJECTS ||--o{ PROMPT_INPUT_SUBMISSIONS : "接收输入"
  ART_PROJECTS ||--o{ PROMPT_VERSIONS : "生成提示词版本"
  ART_PROJECTS ||--o{ ART_VERSIONS : "产生版本"
  CHARACTER_BRIEF_VERSIONS |o--o{ PROMPT_INPUT_SUBMISSIONS : "供输入引用"
  PROMPT_INPUT_SUBMISSIONS ||--o{ PROMPT_VERSIONS : "固化为"
  PROMPT_VERSIONS ||--o{ ART_VERSIONS : "生成立绘"
  PROMPT_INPUT_SUBMISSIONS ||--o{ ASSET_LINKS : "关联素材"
  PROMPT_VERSIONS ||--o{ ASSET_LINKS : "保存有序参考图"
  PROMPT_VERSIONS ||--o{ GENERATION_JOBS : "作为生成输入"
  GENERATION_JOBS ||--o{ GENERATION_CANDIDATES : "产生候选"
  GENERATION_CANDIDATES }o--o| ART_VERSIONS : "被采纳为"
  ART_PROJECTS ||--o{ PROJECT_FORKS : "派生分支"
```

PromptDraft、GenerationCandidate、ProjectFork 状态和 active 指针仍由对应表管理，不在图中展开。

### 2.3 Live2D 与模型产物

```mermaid
erDiagram
  LIVE2D_PROJECTS }o--|| ART_PROJECTS : "属于"
  LIVE2D_PROJECTS ||--o{ LIVE2D_PROJECT_VERSIONS : "包含历史版本"
  LIVE2D_PROJECTS ||--o| LIVE2D_PROJECT_VERSIONS : "当前活动版本"
  ART_VERSIONS ||--o{ LIVE2D_PROJECT_VERSIONS : "固定来源"
  LIVE2D_PROJECT_VERSIONS ||--o{ LIVE2D_PREPARATION_PROMPT_VERSIONS : "包含准备规格"
  LIVE2D_PROJECT_VERSIONS ||--o{ LIVE2D_READY_ART_VERSIONS : "包含分层用立绘"
  LIVE2D_PROJECT_VERSIONS ||--o{ LAYER_SPEC_VERSIONS : "包含图层方案"
  LIVE2D_PROJECT_VERSIONS ||--o{ RIG_PLAN_VERSIONS : "包含绑定方案"
  LIVE2D_PROJECT_VERSIONS ||--o{ MODEL_BUILDS : "发起构建"
  LIVE2D_PREPARATION_PROMPT_VERSIONS }o--|| ART_VERSIONS : "固定来源"
  LIVE2D_PREPARATION_PROMPT_VERSIONS ||--o{ LIVE2D_READY_ART_VERSIONS : "生成"
  LIVE2D_READY_ART_VERSIONS ||--o{ LAYER_SPEC_VERSIONS : "作为自动分层输入"
  LAYER_SPEC_VERSIONS ||--o{ RIG_PLAN_VERSIONS : "作为绑定基线"
  LAYER_SPEC_VERSIONS ||--o| LAYER_RIG_PLAN_HEADS : "当前绑定"
  LAYER_RIG_PLAN_HEADS }o--o| RIG_PLAN_VERSIONS : "指向"
  LAYER_SPEC_VERSIONS ||--o{ MODEL_BUILDS : "提供图层与 PSD"
  RIG_PLAN_VERSIONS ||--o{ MODEL_BUILDS : "配置绑定"
  MODEL_BUILDS ||--o| MODEL_ARTIFACTS : "生成模型产物"
```

Live2DProject 是稳定生产项目，Live2DProjectVersion 固定一张来源 ArtVersion 并承载自己的链路。
切换来源立绘时创建或打开另一个 Live2DProjectVersion，不修改旧版本。LayerSpecVersion 固定分层用立绘
或导入 PSD 来源、BindingReadyPsd 和本页验收；RigPlanVersion 固定来源 LayerSpec 和
BindingReadyPsd；ModelBuild 固化完整输入并对绑定页验收与 ModelArtifact 负责。`qc_reports`
仅作为旧库迁移别名，不进入新关系主链。

### 2.4 桌宠、聊天与记忆

```mermaid
erDiagram
  CHARACTER_BRIEF_VERSIONS ||--o{ PERSONA_VERSIONS : "编译人格"
  PETS }o--o| MODEL_ARTIFACTS : "使用模型"
  PETS ||--o{ PERSONA_VERSIONS : "拥有人格版本"
  PETS ||--o{ CONVERSATIONS : "发起对话"
  PETS ||--o{ MEMORY_SPACES : "拥有记忆空间"
  MEMORY_SPACES ||--o{ MEMORY_ITEMS : "存储记忆"
  MEMORY_ITEMS ||--o| MEMORY_VECTORS : "生成向量"
```

Direct 聊天正文、Forward 零写入和 Agent 运行投影是三条独立数据边界，不能只根据图中的 PETS 关系推断它们共享存储。本节 PETS/CONVERSATION/MEMORY 表属于 Phase 3 规划，当前迁移尚未创建；未来桌宠会话可通过 `agent_sessions.entrypoint`、`scope_kind` 与 `scope_id` 定位，不以 `pet_id` 外键建立关系。

### 2.5 工具、Skill 与扩展

```mermaid
erDiagram
  MCP_SERVERS ||--o{ MCP_TOOLS : "暴露工具"
  CUSTOM_TOOLS ||--o{ CUSTOM_TOOL_VERSIONS : "发布版本"
  AGENT_SKILLS ||--o{ AGENT_SKILL_BINDINGS : "绑定到运行"
```

MCP 工具的 schema 审批记录在 `mcp_tools.approved_schema_hash`，Skill 审批记录在
`agent_skills.approved_at` / `approval_trigger`；扩展启用状态在 `pet_extension_settings`。
统一 Harness 的工具调用与审批审计使用 `agent_tool_invocations` 与 `agent_approvals`，
不再维护 `tool_grants` / `tool_invocations` / `tool_approvals` 这组旧表。

## 3. 平台与配置

### 3.1 `schema_migrations`

| 字段         | 类型    | 必填 | 约束 | 说明          |
| ------------ | ------- | ---- | ---- | ------------- |
| `version`    | TEXT    | 是   | PK   | 迁移版本      |
| `checksum`   | TEXT    | 是   |      | 迁移文件 hash |
| `applied_at` | INTEGER | 是   |      | 执行时间      |

### 3.2 应用设置

当前没有通用 `app_settings` 表。Provider 连接与能力存 `provider_connections`，扩展启用状态存
`pet_extension_settings`；设置页目前只有关于与权限管理，没有需要落库的通用偏好。

### 3.3 `provider_connections`

| 字段                | 类型      | 必填 | 约束         | 说明                                                 |
| ------------------- | --------- | ---- | ------------ | ---------------------------------------------------- |
| `id`                | TEXT      | 是   | PK           | Provider connection ID                               |
| `label`             | TEXT      | 是   | 1..80        | 用户可读名称                                         |
| `kind`              | TEXT      | 是   | `chat/image` | 连接用途；Ark 混合目录保留 `chat`                    |
| `adapter`           | TEXT      | 是   | enum         | `openai-compatible/seedream/mock`                    |
| `base_url`          | TEXT NULL | 否   | ≤500         | mock 可为空；其它 chat 适配器必填                    |
| `preset_id`         | TEXT NULL | 否   | enum         | 固定预设分类；自定义连接为 `custom`，Mock 为 null    |
| `model`             | TEXT NULL | 否   | ≤200         | 旧单模型字段，仅一次性转换读取，服务不再读写         |
| `secret_ref`        | TEXT NULL | 否   | `sec_` 前缀  | OS keychain 引用                                     |
| `config_json`       | TEXT      | 是   | JSON         | `provider-config/1` 模型目录与默认模型，唯一读取入口 |
| `capabilities_json` | TEXT      | 是   | JSON         | 旧单模型能力字段，仅转换清理；新连接写入空对象       |
| `enabled`           | INTEGER   | 是   | 0/1          | 是否启用                                             |
| `created_at`        | INTEGER   | 是   |              |                                                      |
| `updated_at`        | INTEGER   | 是   |              |                                                      |
| `row_version`       | INTEGER   | 是   | ≥1           |                                                      |

约束：除 `mock` 外的连接必须提供 `base_url`；`seedream` 只能用于 image，chat 使用
`openai-compatible` 或 `mock`。

`config_json` 保存 `{ schemaVersion: 'provider-config/1', models, modelsRefreshedAt, defaultModelId }`。
模型目录与默认选择只经这一份配置读取：固定预设按 `preset_id` 合并内置模型，其余模型按保存顺序保留；
默认选择按目标模型类型（chat / image）从目录中取 `defaultModelId` 命中的模型，否则取第一个可用候选。
`defaultModelId` 由连接编辑器写入，`model` 与 `capabilities_json` 不再写入。

旧单模型连接（无 `schemaVersion` 或无法解析 `config_json`）与废弃能力键（`supportsStructuredOutputs`、
`supportsPromptCache`、`supportsContextManagement`）由启动时的一次性转换写回：可用 `preflight` 预检，
重复运行不修改已转换行；合法空目录保持为空，分类不明确或损坏的连接列入跳过清单。转换完成后读取路径严格解析，
损坏配置显式失败，不回退到旧字段或预设默认模型。

### 3.4 `provider_invocations`

只记录 provider 调用元数据，不保存 Prompt、消息或响应正文。

| 字段                | 类型         | 必填 | 约束                    | 说明                                                          |
| ------------------- | ------------ | ---- | ----------------------- | ------------------------------------------------------------- |
| `id`                | TEXT         | 是   | PK                      | 调用 ID                                                       |
| `connection_id`     | TEXT         | 是   | FK provider_connections |                                                               |
| `purpose`           | TEXT         | 是   | enum                    | `prompt.reverse/prompt.suggestion/prompt.sync/image.generate` |
| `request_hash`      | TEXT         | 是   | 64 hex                  | 请求 canonical hash                                           |
| `status`            | TEXT         | 是   | enum                    | `running/succeeded/failed/cancelled`                          |
| `model`             | TEXT NULL    | 否   |                         | 实际调用的模型                                                |
| `latency_ms`        | INTEGER NULL | 否   | ≥0                      | 耗时                                                          |
| `input_units`       | INTEGER NULL | 否   | ≥0                      | token/image 数等                                              |
| `output_units`      | INTEGER NULL | 否   | ≥0                      |                                                               |
| `error_code`        | TEXT NULL    | 否   |                         | 错误注册表 code                                               |
| `error_detail_json` | TEXT NULL    | 否   | JSON                    | 失败诊断详情                                                  |
| `started_at`        | INTEGER      | 是   |                         |                                                               |
| `finished_at`       | INTEGER NULL | 否   |                         |                                                               |

## 4. 角色、项目和 Fork

### 4.1 `characters`

| 字段                      | 类型         | 必填 | 约束                                 | 说明                               |
| ------------------------- | ------------ | ---- | ------------------------------------ | ---------------------------------- |
| `id`                      | TEXT         | 是   | PK                                   | Character ID                       |
| `title`                   | TEXT         | 是   | 1..100                               | 显示名称                           |
| `summary`                 | TEXT NULL    | 否   | ≤2000                                | 显示用角色简介，不替代完整角色设定 |
| `active_brief_version_id` | TEXT NULL    | 否   | FK character_brief_versions RESTRICT | 当前角色设定版本                   |
| `created_at`              | INTEGER      | 是   |                                      |                                    |
| `updated_at`              | INTEGER      | 是   |                                      |                                    |
| `deleted_at`              | INTEGER NULL | 否   |                                      | 软删除                             |
| `row_version`             | INTEGER      | 是   | ≥1                                   |                                    |

### 4.2 `character_brief_versions`

不可变的角色设定快照，用于记录外貌、性格、背景、世界观和说话方式。只有用户提供或确认后的设定才成为正式版本；仅由参考图推断的结果只能先作为草稿候选。

| 字段                | 类型      | 必填 | 约束                        | 说明                                 |
| ------------------- | --------- | ---- | --------------------------- | ------------------------------------ |
| `id`                | TEXT      | 是   | PK                          |                                      |
| `character_id`      | TEXT      | 是   | FK characters               | 所属角色                             |
| `parent_version_id` | TEXT NULL | 否   | FK character_brief_versions | 设定版本链                           |
| `content_json`      | TEXT      | 是   | JSON                        | `character-brief/1` 完整角色设定快照 |
| `source_kind`       | TEXT      | 是   | enum                        | `user/imported/derived_confirmed`    |
| `content_hash`      | TEXT      | 是   | 64 hex                      | 快照 hash                            |
| `created_at`        | INTEGER   | 是   |                             |                                      |

约束：

- 已创建版本不可修改；修正角色设定时创建新版本并事务更新 `characters.active_brief_version_id`。
- `derived_confirmed` 表示用户已确认从素材推断出的视觉设定；未确认候选不得写入该表。
- 只有参考图、没有角色设定时，`active_brief_version_id` 允许为空，初始化仍可继续。
- `characters.active_brief_version_id` 必须指向同一 Character 的设定版本。

#### `character-brief/1`

角色设定不能退化为外貌、性格、背景和说话方式四个字段。`content_json` 至少支持以下维度；数组字段允许为空，未知信息进入 `unknowns`，不能由模型自行补成事实。

| 维度                 | 主要字段                                                                 | 用途                                               |
| -------------------- | ------------------------------------------------------------------------ | -------------------------------------------------- |
| `identity`           | fullName、givenName、aliases、codeNames、age、gender、birthday、species  | 角色身份检索、提示词主体和跨版本一致性             |
| `social`             | occupations、titles、affiliations、storyRole                             | 服装、道具、职业姿态、叙事定位                     |
| `background`         | birthplace、family、upbringing、formativeEvents、traumas                 | 性格解释、关系与聊天人格                           |
| `appearance`         | body、face、hair、outfit、accessories、props、palette、defaultExpression | 立绘提示词、候选校验、图层与模型制作的主要视觉依据 |
| `personality`        | coreTraits、contradictions、values、bottomLines、motivations、fears      | 表情、姿势、动作、对话和剧情选择                   |
| `behavior`           | speech、mannerisms、bodyLanguage                                         | 语言风格、习惯动作、Live2D 动作和待机表现          |
| `abilities`          | name、description、combatStyle、conditions、limits                       | 能力设定、动作映射和提示词冲突检查                 |
| `relationships`      | target、relation、dynamic、conflict、history                             | 聊天人格、关系记忆和情境反应                       |
| `arc`                | initialState、goal、flaw、turningPoints、growth、endState                | 长期对话、角色成长和后续创作方向                   |
| `unknowns` / `notes` | 未确定维度、自由补充                                                     | 防止模型补造设定，同时保留无法结构化表达的细节     |

建议的 JSON 结构：

```json
{
  "schemaVersion": "character-brief/1",
  "identity": {
    "fullName": "",
    "givenName": "",
    "aliases": [],
    "codeNames": [],
    "age": "",
    "gender": "",
    "birthday": "",
    "species": ""
  },
  "social": {
    "occupations": [],
    "titles": [],
    "affiliations": [],
    "storyRole": ""
  },
  "background": {
    "birthplace": "",
    "family": "",
    "upbringing": "",
    "formativeEvents": [],
    "traumas": []
  },
  "appearance": {
    "body": {
      "height": "",
      "build": "",
      "silhouette": "",
      "proportions": "",
      "posture": "",
      "distinguishingMarks": []
    },
    "face": {
      "shape": "",
      "eyes": "",
      "eyebrows": "",
      "nose": "",
      "mouth": "",
      "skin": ""
    },
    "hair": {
      "style": "",
      "color": "",
      "length": "",
      "details": []
    },
    "outfit": {
      "default": "",
      "materials": [],
      "accessories": [],
      "props": []
    },
    "palette": {
      "primary": [],
      "secondary": [],
      "accent": []
    },
    "defaultExpression": ""
  },
  "personality": {
    "coreTraits": [],
    "contradictions": [],
    "values": [],
    "bottomLines": [],
    "motivations": [],
    "fears": []
  },
  "behavior": {
    "speech": {
      "tone": "",
      "register": "",
      "catchphrases": []
    },
    "mannerisms": [],
    "bodyLanguage": []
  },
  "abilities": [
    {
      "name": "",
      "description": "",
      "combatStyle": "",
      "conditions": "",
      "limits": ""
    }
  ],
  "relationships": [
    {
      "target": "",
      "relation": "",
      "dynamic": "",
      "conflict": "",
      "history": ""
    }
  ],
  "arc": {
    "initialState": "",
    "goal": "",
    "flaw": "",
    "turningPoints": [],
    "growth": "",
    "endState": ""
  },
  "unknowns": [],
  "notes": ""
}
```

不同能力只消费同一设定的投影：

- 立绘提示词直接消费 `identity` 的基础识别信息和完整 `appearance`，并可使用 `defaultExpression`、`bodyLanguage` 来设计表情与姿势。
- Prompt 管理可以把 `personality`、`motivations`、`relationships` 作为建议上下文，但必须转换成用户可审查的视觉要求，不能擅自补造未定义的外观事实。
- 聊天 `PersonaVersion` 主要消费 `background`、`personality`、`behavior.speech`、`relationships` 与 `arc`，不能直接把生图提示词当作人格设定。
- Live2D 动作和待机表现可消费 `bodyLanguage`、`mannerisms` 与能力信息。

### 4.3 `art_projects`

| 字段                       | 类型         | 必填 | 约束                        | 说明                   |
| -------------------------- | ------------ | ---- | --------------------------- | ---------------------- |
| `id`                       | TEXT         | 是   | PK                          | ArtProject ID          |
| `character_id`             | TEXT         | 是   | FK characters RESTRICT      | 所属角色               |
| `title`                    | TEXT         | 是   | 1..100                      | 项目名                 |
| `description`              | TEXT NULL    | 否   | ≤4000                       | 项目说明               |
| `stage`                    | TEXT         | 是   | enum                        | 派生阶段               |
| `active_version_id`        | TEXT NULL    | 否   | FK art_versions RESTRICT    | 当前 active ArtVersion |
| `active_prompt_version_id` | TEXT NULL    | 否   | FK prompt_versions RESTRICT | 当前提示词版本         |
| `created_at`               | INTEGER      | 是   |                             |                        |
| `updated_at`               | INTEGER      | 是   |                             |                        |
| `deleted_at`               | INTEGER NULL | 否   |                             |                        |
| `row_version`              | INTEGER      | 是   | ≥1                          |                        |

约束：

- `active_version_id` 必须属于当前 ArtProject。
- `active_prompt_version_id` 必须属于当前 ArtProject。
- 用事务同时更新 active 指针和审计事件。

### 4.4 `project_forks`

| 字段                | 类型         | 必填 | 约束                   | 说明                         |
| ------------------- | ------------ | ---- | ---------------------- | ---------------------------- |
| `id`                | TEXT         | 是   | PK                     | Fork relation ID             |
| `child_project_id`  | TEXT         | 是   | UNIQUE FK art_projects | 子项目                       |
| `parent_project_id` | TEXT         | 是   | FK art_projects        | 父项目                       |
| `root_project_id`   | TEXT         | 是   | FK art_projects        | 根项目，用于树查询           |
| `source_kind`       | TEXT         | 是   | enum                   | `prompt_version/art_version` |
| `source_version_id` | TEXT         | 是   |                        | 固定源版本 ID                |
| `source_hash`       | TEXT         | 是   | 64 hex                 | 固化源内容                   |
| `branch_label`      | TEXT         | 是   | 1..80                  | 分支名称                     |
| `status`            | TEXT         | 是   | enum                   | `active/detached`            |
| `created_at`        | INTEGER      | 是   |                        |                              |
| `detached_at`       | INTEGER NULL | 否   |                        |                              |

唯一索引：

```sql
CREATE UNIQUE INDEX ux_forks_child ON project_forks(child_project_id);
CREATE UNIQUE INDEX ux_forks_branch
  ON project_forks(parent_project_id, lower(branch_label))
  WHERE status = 'active';
```

业务约束：

- 父子项目必须同属一个 Character。
- `child_project_id != parent_project_id`。
- `root_project_id` 必须是父项目所在树的根。
- Fork 源必须已提交且 hash 未变。

## 5. 资产

### 5.1 `assets`

| 字段            | 类型         | 必填 | 约束          | 说明                     |
| --------------- | ------------ | ---- | ------------- | ------------------------ |
| `id`            | TEXT         | 是   | PK            | Asset ID                 |
| `sha256`        | TEXT         | 是   | UNIQUE 64 hex | 内容 hash                |
| `media_type`    | TEXT         | 是   |               | IANA MIME                |
| `byte_size`     | INTEGER      | 是   | ≥0            | 字节数                   |
| `storage_key`   | TEXT         | 是   | UNIQUE        | Blob 相对路径            |
| `width`         | INTEGER NULL | 否   | ≥0            | 图片/纹理                |
| `height`        | INTEGER NULL | 否   | ≥0            |                          |
| `metadata_json` | TEXT         | 是   | JSON          | 解码器输出，不含敏感数据 |
| `created_at`    | INTEGER      | 是   |               | 首次入库                 |

同一 `sha256` 只保存一条逻辑资产记录，用户原名保存在 `asset_provenance`。

### 5.2 `asset_provenance`

| 字段            | 类型      | 必填 | 约束      | 说明                                   |
| --------------- | --------- | ---- | --------- | -------------------------------------- |
| `id`            | TEXT      | 是   | PK        |                                        |
| `asset_id`      | TEXT      | 是   | FK assets |                                        |
| `source_kind`   | TEXT      | 是   | enum      | `upload/ai_generated/imported/derived` |
| `original_name` | TEXT NULL | 否   | ≤255      | 只用于显示，不参与路径                 |
| `source_ref`    | TEXT NULL | 否   |           | 来源 URL/模型/生成任务                 |
| `license`       | TEXT NULL | 否   | ≤500      | 用户声明的许可                         |
| `consent`       | TEXT NULL | 否   | ≤500      | 使用范围/授权备注                      |
| `model_ref`     | TEXT NULL | 否   |           | 生图/分层模型                          |
| `created_at`    | INTEGER   | 是   |           |                                        |

### 5.3 `asset_links`

| 字段         | 类型      | 必填 | 约束        | 说明                                           |
| ------------ | --------- | ---- | ----------- | ---------------------------------------------- |
| `id`         | TEXT      | 是   | PK          |                                                |
| `asset_id`   | TEXT      | 是   | FK assets   |                                                |
| `owner_type` | TEXT      | 是   | enum        | `prompt_input/prompt_version/layer_spec/model` |
| `owner_id`   | TEXT      | 是   |             | 对应实体                                       |
| `role`       | TEXT      | 是   | enum        | 素材用途                                       |
| `note`       | TEXT NULL | 否   | ≤1000       | 单素材要求                                     |
| `weight`     | REAL      | 是   | 0.1..2.0    | 参考权重                                       |
| `sort_order` | INTEGER   | 是   | ≥0          | PromptVersion 参考图持久化顺序                 |
| `locked`     | INTEGER   | 是   | 0/1，默认 0 | 锁定素材的角色、备注和权重                     |
| `created_at` | INTEGER   | 是   |             |                                                |

素材角色：

```text
identity_reference, style_reference, outfit_reference, color_reference,
background_reference, pose_reference, sketch, texture, other
```

`owner_id` 是 `owner_type` 指向的领域实体 ID（例如 `prompt_version`），不是用户 ID。首版没有用户表，也不按本地操作系统用户拆分数据。

PromptVersion 的有序参考图使用 `asset_links(owner_type='prompt_version')` 保存。数组顺序是权威顺序，数据库用连续的 `sort_order` 持久化；不保存主图标记。每个资产在同一 PromptVersion 中只能关联一次，且 `(owner_id, sort_order)` 唯一。PromptVersion 提交后 references 不再原地修改；提示词或参考图变化都会创建新的 PromptVersion。删除关联只减少引用计数，Blob 由延迟 GC 回收。

`PromptInputSubmission.materials[].partName` 是 `multipart/form-data` 中临时文件 part 的键，仅用于上传阶段把文件和 metadata 对应起来，不作为业务列持久化；提交完成后以 `asset_links.asset_id` 为准。素材的 `locked` 则必须写入 `asset_links.locked`，不能只存在于请求中。

## 6. 提示词与立绘

### 6.1 `prompt_input_submissions`

| 字段                         | 类型      | 必填 | 约束                        | 说明                           |
| ---------------------------- | --------- | ---- | --------------------------- | ------------------------------ |
| `id`                         | TEXT      | 是   | PK                          |                                |
| `art_project_id`             | TEXT      | 是   | FK art_projects             |                                |
| `draft_id`                   | TEXT      | 是   | FK prompt_drafts            | 本次应用的草稿                 |
| `revision`                   | INTEGER   | 是   | ≥1                          | Draft revision                 |
| `character_brief_version_id` | TEXT NULL | 否   | FK character_brief_versions | 初始化使用的角色设定快照       |
| `global_notes`               | TEXT NULL | 否   | ≤8000                       | 本次立绘创作要求，不是角色设定 |
| `requirements_json`          | TEXT      | 是   | JSON                        | must/prefer/avoid              |
| `created_at`                 | INTEGER   | 是   |                             |                                |
| `row_version`                | INTEGER   | 是   | ≥1                          |                                |

唯一约束：`UNIQUE(art_project_id, revision)`。

初始化约束：角色设定（请求中的 `characterBrief` 或已存在的 `character_brief_version_id`）与至少一张参考图必须存在一种。`global_notes` 与 `requirements_json` 是相互独立的选填补充信息，任意一项为空或两者同时为空都不影响创建 `PromptInputSubmission` 或 AI 反推任务；只有角色设定和参考图同时缺失时才拒绝初始化。

`character_brief_version_id` 如果存在，必须属于当前 ArtProject 的 Character。

创建 `PromptInputSubmission` 的请求可以直接携带 `characterBrief` 内容，也可以携带已有的 `characterBriefVersionId`。前者由 Application Service 先创建不可变的 `CharacterBriefVersion`，再让 submission 引用该版本；数据库不为两种写法保存两份设定正文。

### 6.2 `prompt_drafts`

| 字段                  | 类型      | 必填 | 约束                        | 说明                          |
| --------------------- | --------- | ---- | --------------------------- | ----------------------------- |
| `id`                  | TEXT      | 是   | PK                          | Draft ID                      |
| `art_project_id`      | TEXT      | 是   | FK art_projects             |                               |
| `revision`            | INTEGER   | 是   | ≥1                          | 单调递增                      |
| `status`              | TEXT      | 是   | enum                        | `active/committed/superseded` |
| `state_json`          | TEXT      | 是   | JSON                        | PromptSpec Draft              |
| `content_hash`        | TEXT      | 是   | 64 hex                      | Draft 完整内容 hash           |
| `input_submission_id` | TEXT NULL | 否   | FK prompt_input_submissions | 当前素材/要求快照             |
| `base_version_id`     | TEXT NULL | 否   | FK prompt_versions          | 创建 Draft 时的基线版本       |
| `created_at`          | INTEGER   | 是   |                             |                               |
| `updated_at`          | INTEGER   | 是   |                             |                               |
| `row_version`         | INTEGER   | 是   | ≥1                          |                               |

约束：每个 ArtProject 最多一个 `active` draft。

### 6.3 `prompt_versions`

| 字段                        | 类型      | 必填 | 约束                        | 说明                  |
| --------------------------- | --------- | ---- | --------------------------- | --------------------- |
| `id`                        | TEXT      | 是   | PK                          |                       |
| `art_project_id`            | TEXT      | 是   | FK art_projects             |                       |
| `parent_version_id`         | TEXT NULL | 否   | FK prompt_versions          | 项目内 DAG            |
| `parent_project_version_id` | TEXT NULL | 否   |                             | Fork 来源的跨项目版本 |
| `origin_version_id`         | TEXT NULL | 否   |                             | Fork 复制来源         |
| `input_submission_id`       | TEXT      | 是   | FK prompt_input_submissions | 固化素材与要求        |
| `content_json`              | TEXT      | 是   | JSON                        | `prompt-spec/2`       |
| `content_hash`              | TEXT      | 是   | 64 hex                      | canonical hash        |
| `version_number`            | INTEGER   | 是   | ≥1，项目内唯一              | PromptVersion 版本号  |
| `created_at`                | INTEGER   | 是   |                             |                       |

`PromptVersion` 是完整生成输入版本：`content_json` 保存 PromptSpec，`asset_links(owner_type='prompt_version')` 保存同一版本的有序 references。读取时按 `sort_order` 恢复数组，并用 references 覆盖 DTO 中派生的 `materialRefs`。空 references 表示纯文生图。

`fullPrompt` 为空时由正负块按分类与权重顺序去重派生，已写正文优先。写入（输入、反推、建议采纳、分叉种子）在落库前完成派生；版本与草稿读取只解析已存状态，不再补全。旧版本或草稿缺少正文时由启动时的一次性转换补全并同步 `content_hash`，同时更新引用该版本的 prompt fork `source_hash`；转换支持预检与重复运行。

### 6.3.1 `prompt_reverse_results`

| 字段                     | 类型         | 必填 | 约束                        | 说明                      |
| ------------------------ | ------------ | ---- | --------------------------- | ------------------------- |
| `id`                     | TEXT         | 是   | PK                          |                           |
| `agent_run_id`           | TEXT         | 是   | UNIQUE FK agent_runs        | 反推运行                  |
| `art_project_id`         | TEXT         | 是   | FK art_projects             |                           |
| `input_submission_id`    | TEXT         | 是   | FK prompt_input_submissions |                           |
| `base_draft_id`          | TEXT         | 是   | FK prompt_drafts            |                           |
| `base_draft_revision`    | INTEGER      | 是   | ≥1                          |                           |
| `base_draft_row_version` | INTEGER      | 是   | ≥1                          |                           |
| `base_content_hash`      | TEXT         | 是   | 64 hex                      | 应用前校验 base           |
| `state_json`             | TEXT         | 是   | JSON                        | 反推得到的 PromptSpec     |
| `content_hash`           | TEXT         | 是   | 64 hex                      |                           |
| `status`                 | TEXT         | 是   | enum                        | `ready/applied/discarded` |
| `provider_invocation_id` | TEXT         | 是   | FK provider_invocations     |                           |
| `created_at`             | INTEGER      | 是   |                             |                           |
| `applied_at`             | INTEGER NULL | 否   |                             | 应用时间                  |

### 6.3.2 `prompt_sync_results`

| 字段                     | 类型         | 必填 | 约束                 | 说明                  |
| ------------------------ | ------------ | ---- | -------------------- | --------------------- |
| `id`                     | TEXT         | 是   | PK                   |                       |
| `agent_run_id`           | TEXT         | 是   | UNIQUE FK agent_runs | 同步运行              |
| `art_project_id`         | TEXT         | 是   | FK art_projects      |                       |
| `draft_id`               | TEXT         | 是   | FK prompt_drafts     |                       |
| `base_draft_revision`    | INTEGER      | 是   | ≥1                   |                       |
| `base_draft_row_version` | INTEGER      | 是   | ≥1                   |                       |
| `base_content_hash`      | TEXT         | 是   | 64 hex               |                       |
| `result_json`            | TEXT         | 是   | JSON                 | 同步结果              |
| `status`                 | TEXT         | 是   | enum                 | `ready/applied/stale` |
| `created_at`             | INTEGER      | 是   |                      |                       |
| `resolved_at`            | INTEGER NULL | 否   |                      |                       |

### 6.4 `prompt_suggestions`

| 字段                      | 类型         | 必填 | 约束                    | 说明                               |
| ------------------------- | ------------ | ---- | ----------------------- | ---------------------------------- |
| `id`                      | TEXT         | 是   | PK                      |                                    |
| `agent_run_id`            | TEXT         | 是   | UNIQUE FK agent_runs    | 建议运行                           |
| `base_kind`               | TEXT         | 是   | enum                    | `prompt_version/prompt_draft`      |
| `base_version_id`         | TEXT NULL    | 否   | FK prompt_versions      | version 基线                       |
| `base_draft_id`           | TEXT NULL    | 否   | FK prompt_drafts        | Draft 基线                         |
| `base_draft_revision`     | INTEGER NULL | 否   | ≥1                      | Draft 基线 revision                |
| `base_draft_row_version`  | INTEGER NULL | 否   | ≥1                      | Draft CAS                          |
| `base_content_hash`       | TEXT         | 是   | 64 hex                  | 防止 stale                         |
| `operations_json`         | TEXT         | 是   | JSON                    | 结构化 patch                       |
| `warnings_json`           | TEXT         | 是   | JSON                    | 建议警告                           |
| `intent`                  | TEXT         | 是   | ≤2000                   | 用户要求                           |
| `status`                  | TEXT         | 是   | enum                    | `proposed/accepted/rejected/stale` |
| `accepted_draft_id`       | TEXT NULL    | 否   | FK prompt_drafts        | 采纳后的 Draft                     |
| `accepted_draft_revision` | INTEGER NULL | 否   | ≥1                      | 采纳后的 revision                  |
| `provider_invocation_id`  | TEXT         | 是   | FK provider_invocations | Provider 调用                      |
| `created_at`              | INTEGER      | 是   |                         |                                    |
| `resolved_at`             | INTEGER NULL | 否   |                         |                                    |

### 6.5 `generation_jobs`

| 字段                     | 类型      | 必填 | 约束                    | 说明                                                        |
| ------------------------ | --------- | ---- | ----------------------- | ----------------------------------------------------------- |
| `id`                     | TEXT      | 是   | PK                      |                                                             |
| `art_project_id`         | TEXT      | 是   | FK art_projects         |                                                             |
| `prompt_version_id`      | TEXT      | 是   | FK prompt_versions      |                                                             |
| `base_art_version_id`    | TEXT NULL | 否   | FK art_versions         | 可选的继续创作来源；默认当前 active 立绘                    |
| `provider_connection_id` | TEXT NULL | 否   | FK provider_connections |                                                             |
| `request_json`           | TEXT      | 是   | JSON                    | 编译后请求，不含密钥；使用 `generationId` 与模型选择        |
| `request_hash`           | TEXT      | 是   | 64 hex                  |                                                             |
| `legacy_request_hash`    | TEXT NULL | 否   | 64 hex                  | 统一到 `generationId` 前的旧请求哈希对照                    |
| `agent_run_id`           | TEXT      | 是   | UNIQUE FK agent_runs    | 图片生成运行                                                |
| `status`                 | TEXT      | 是   | enum                    | `queued/running/succeeded/failed/cancelled/unknown_outcome` |
| `attempts`               | INTEGER   | 是   | ≥0                      |                                                             |
| `error_json`             | TEXT NULL | 否   | JSON                    |                                                             |
| `checkpoint_json`        | TEXT NULL | 否   | JSON                    | 中断恢复进度                                                |
| `updated_at`             | INTEGER   | 是   |                         |                                                             |
| `created_at`             | INTEGER   | 是   |                         |                                                             |

### 6.6 `generation_candidates`

| 字段                      | 类型      | 必填 | 约束               | 说明                              |
| ------------------------- | --------- | ---- | ------------------ | --------------------------------- |
| `id`                      | TEXT      | 是   | PK                 |                                   |
| `generation_job_id`       | TEXT      | 是   | FK generation_jobs |                                   |
| `asset_id`                | TEXT      | 是   | FK assets          | 候选图                            |
| `validation_json`         | TEXT      | 是   | JSON               | 构图/尺寸/安全检查                |
| `status`                  | TEXT      | 是   | enum               | `ready/accepted/rejected/expired` |
| `accepted_art_version_id` | TEXT NULL | 否   | FK art_versions    |                                   |
| `created_at`              | INTEGER   | 是   |                    |                                   |

### 6.7 `art_versions`

| 字段                    | 类型      | 必填 | 约束               | 说明                                |
| ----------------------- | --------- | ---- | ------------------ | ----------------------------------- |
| `id`                    | TEXT      | 是   | PK                 |                                     |
| `art_project_id`        | TEXT      | 是   | FK art_projects    |                                     |
| `parent_version_id`     | TEXT NULL | 否   | FK art_versions    | 项目内 DAG                          |
| `origin_version_id`     | TEXT NULL | 否   |                    | Fork 复制来源                       |
| `prompt_version_id`     | TEXT      | 是   | FK prompt_versions | 生成时提示词                        |
| `artwork_asset_id`      | TEXT      | 是   | FK assets          | 最终立绘图片                        |
| `generation_job_id`     | TEXT NULL | 否   | FK generation_jobs | generated 版本对应的生成任务        |
| `source_kind`           | TEXT      | 是   | enum               | `generated/manual_upload/fork_seed` |
| `source_json`           | TEXT      | 是   | JSON               | 候选、手工上传或 Fork 来源          |
| `validation_json`       | TEXT      | 是   | JSON               | 构图/alpha/hash                     |
| `canvas_transform_json` | TEXT      | 是   | JSON               | 后续模型画布映射                    |
| `content_hash`          | TEXT      | 是   | 64 hex             | 版本快照 hash                       |
| `version_number`        | INTEGER   | 是   | ≥1，项目内唯一     | ArtVersion 版本号                   |
| `created_at`            | INTEGER   | 是   |                    |                                     |

`art_versions` 只表示最终立绘结果。`artwork_asset_id` 是唯一图片事实源，`prompt_version_id` 指向生成输入版本，`generation_job_id` 用于追溯 exact request。ArtVersion 不拥有参考图链接，也不定义主图。

`source_kind=generated` 时必须存在 `generation_job_id`；`manual_upload` 和 `fork_seed` 必须没有生成任务。`content_hash` 包含 artwork assetId/sha256、PromptVersion、generation request hash、父版本、来源、校验和画布转换；新写入的 `source_json` 与 hash 键使用 `generationId`，升级前的不可变版本保留原始 `generationJobId` 来源与旧哈希。

`generation_jobs.request_json` 统一使用 `generationId` 并必须包含 `model`；升级前带模型选择的请求由启动转换改写字段名、按新键重算 `request_hash` 并把旧哈希写入 `legacy_request_hash`。缺少模型依据的旧请求保留原始字节作为只读归档，只用于历史展示，不猜测模型重新执行。转换同时核对 request_json、不可变 art_versions 来源、候选关联与分叉引用，支持预检与重复运行。

`art_versions.canvas_transform_json` 保存该立绘版本的默认画布映射；实际模型构建必须在 `model_builds.canvas_transform_json` 再固化本次使用的值，二者相同时也要复制快照，避免后续默认映射变化影响历史构建。

## 7. Live2D 与绑定

> 当前数据模型已改为“Live2DProjectVersion + 三个可编辑文档 + 模型构建快照”，见
> [Live2D 可编辑文档数据模型](2026-11-27-live2d-document-model.md)。本节 7.1.2–7.13 的
> PreparationPrompt/ReadyArt/LayerSpec/RigPlan 版本表仅作为旧设计记录，不得按其创建新表。

### 7.1 `live2d_projects`

| 字段                | 类型      | 必填 | 约束                       | 说明                            |
| ------------------- | --------- | ---- | -------------------------- | ------------------------------- |
| `id`                | TEXT      | 是   | PK                         | 稳定 Live2D 生产项目            |
| `art_project_id`    | TEXT      | 是   | FK art_projects            | 所属美术项目                    |
| `title`             | TEXT      | 是   | 1..100                     | 用户可读项目名                  |
| `active_version_id` | TEXT NULL | 否   | FK live2d_project_versions | 当前打开的 Live2DProjectVersion |
| `created_at`        | INTEGER   | 是   |                            |                                 |
| `updated_at`        | INTEGER   | 是   |                            |                                 |
| `row_version`       | INTEGER   | 是   | ≥1                         |                                 |

Live2DProject 不保存任何一张立绘、阶段或下游活动指针。来源立绘和阶段都属于
Live2DProjectVersion。`active_version_id` 只决定用户当前打开的历史分支，不改变历史版本内容。

### 7.1.1 `live2d_project_versions`

| 字段                    | 类型      | 必填 | 约束                       | 说明                   |
| ----------------------- | --------- | ---- | -------------------------- | ---------------------- |
| `id`                    | TEXT      | 是   | PK                         | 项目版本               |
| `live2d_project_id`     | TEXT      | 是   | FK live2d_projects         | 所属稳定项目           |
| `parent_version_id`     | TEXT NULL | 否   | FK live2d_project_versions | 分支来源               |
| `source_art_version_id` | TEXT      | 是   | FK art_versions            | 固定的来源立绘         |
| `version_number`        | INTEGER   | 是   | ≥1                         | 项目内递增，创建后不变 |
| `stage`                 | TEXT      | 是   | enum                       | 本版本阶段，见 §12     |
| `created_at`            | INTEGER   | 是   |                            |                        |
| `updated_at`            | INTEGER   | 是   |                            |                        |
| `row_version`           | INTEGER   | 是   | ≥1                         |                        |

- `UNIQUE(live2d_project_id, version_number)`；父版本必须属于同一 Live2DProject。
- `live2d_project_id`、`parent_version_id`、`source_art_version_id`、`version_number` 和
  `created_at` 创建后不可修改。
- `source_art_version_id` 必须属于 Live2DProject 所在的 ArtProject。
- 立绘准备、图层与绑定内容不在本表存活动指针，而是 `live2d_documents` 中每个版本固定三行
  （kind = preparation / layers / rig），AI 与手工修改都写 `live2d_edit_operations`。
- 用户切换与当前版本不同的 ArtVersion 时，系统先询问是否创建新的 Live2DProjectVersion。
  取消时不写入任何数据；确认后才创建版本并切换 `live2d_projects.active_version_id`。
- 如果目标 ArtVersion 已有可打开的 Live2DProjectVersion，优先打开已有版本；用户明确选择另建
  分支时才创建新版本。
- 来源立绘切换不会使旧 Live2DProjectVersion stale。旧版本及其三份文档与 ModelBuild 通过
  Live2DProjectVersion 历史列表继续可读。

### 7.1.2 `live2d_preparation_prompt_versions`

| 字段                           | 类型      | 必填 | 约束                        | 说明                      |
| ------------------------------ | --------- | ---- | --------------------------- | ------------------------- |
| `id`                           | TEXT      | 是   | PK                          |                           |
| `live2d_project_version_id`    | TEXT      | 是   | FK live2d_project_versions  | 所属项目版本              |
| `source_art_version_id`        | TEXT      | 是   | FK art_versions             | 用户最终确认的 ArtVersion |
| `source_prompt_version_id`     | TEXT      | 是   | FK prompt_versions          | 原始提示词，不被覆盖      |
| `character_brief_version_id`   | TEXT NULL | 否   | FK character_brief_versions | 身份与设定来源            |
| `spec_json`                    | TEXT      | 是   | JSON                        | 结构化立绘准备 PromptSpec |
| `production_requirements_json` | TEXT      | 是   | JSON                        | 身体范围、背景和动作目标  |
| `audit_json`                   | TEXT      | 是   | JSON                        | 原图适用性检查            |
| `content_hash`                 | TEXT      | 是   | 64 hex                      |                           |
| `created_at`                   | INTEGER   | 是   |                             |                           |

### 7.1.3 `live2d_ready_art_versions`

| 字段                                   | 类型      | 必填 | 约束                                  | 说明                     |
| -------------------------------------- | --------- | ---- | ------------------------------------- | ------------------------ |
| `id`                                   | TEXT      | 是   | PK                                    |                          |
| `live2d_project_version_id`            | TEXT      | 是   | FK live2d_project_versions            | 所属项目版本             |
| `parent_version_id`                    | TEXT NULL | 否   | FK live2d_ready_art_versions          | 版本链                   |
| `live2d_preparation_prompt_version_id` | TEXT      | 是   | FK live2d_preparation_prompt_versions | 生成规格                 |
| `source_art_version_id`                | TEXT      | 是   | FK art_versions                       | 来源最终立绘             |
| `layer_ready_art_asset_id`             | TEXT      | 是   | FK assets                             | 唯一允许送入 See-through |
| `character_reference_asset_id`         | TEXT NULL | 否   | FK assets                             | 可选角色设定板           |
| `manifest_json`                        | TEXT      | 是   | JSON                                  | 画布、身体范围、表情结构 |
| `stage_validation_json`                | TEXT      | 是   | JSON                                  | 立绘准备本页验收         |
| `content_hash`                         | TEXT      | 是   | 64 hex                                |                          |
| `created_at`                           | INTEGER   | 是   |                                       |                          |

`layer_ready_art_asset_id` 和 `character_reference_asset_id` 必须分开。See-through 输入只允许前者；
拼版角色设定板不得被当作分层输入。

### 7.2 `layer_spec_versions`

| 字段                                 | 类型      | 必填 | 约束                         | 说明                                               |
| ------------------------------------ | --------- | ---- | ---------------------------- | -------------------------------------------------- |
| `id`                                 | TEXT      | 是   | PK                           |                                                    |
| `live2d_project_version_id`          | TEXT      | 是   | FK live2d_project_versions   | 所属项目版本                                       |
| `parent_version_id`                  | TEXT NULL | 否   | FK layer_spec_versions       |                                                    |
| `source_art_version_id`              | TEXT      | 是   | FK art_versions              | 来源立绘，用于身份追溯                             |
| `source_live2d_ready_art_version_id` | TEXT NULL | 否   | FK live2d_ready_art_versions | 自动分层输入；导入 PSD 时可为空                    |
| `label`                              | TEXT NULL | 否   | ≤100                         | 用户可读版本名，不进入 content hash                |
| `change_summary`                     | TEXT NULL | 否   | ≤2000                        | 相对父版本的变更说明，不进入 content hash          |
| `source_kind`                        | TEXT      | 是   | enum                         | `see_through/imported_psd/external_import/derived` |
| `source_psd_asset_id`                | TEXT NULL | 否   | FK assets                    | 用户导入或外部来源的原始 PSD；自动分层时为空       |
| `binding_ready_psd_asset_id`         | TEXT      | 是   | FK assets                    | Binder 实际读取的规范化 PSD                        |
| `compose_report_asset_id`            | TEXT      | 是   | FK assets                    | PSD 合成与不支持特性报告                           |
| `layers_json`                        | TEXT      | 是   | JSON                         | 图层语义、bbox、来源、置信度                       |
| `decomposer_json`                    | TEXT      | 是   | JSON                         | See-through 版本/权重/参数                         |
| `stage_validation_json`              | TEXT      | 是   | JSON                         | 本页主体、图层、合成和 PSD 检查                    |
| `content_hash`                       | TEXT      | 是   | 64 hex                       |                                                    |
| `created_at`                         | INTEGER   | 是   |                              |                                                    |

### 7.3 `semantic_patch_candidates`

| 字段                             | 类型      | 必填 | 约束                       | 说明                                   |
| -------------------------------- | --------- | ---- | -------------------------- | -------------------------------------- |
| `id`                             | TEXT      | 是   | PK                         |                                        |
| `live2d_project_version_id`      | TEXT      | 是   | FK live2d_project_versions | 所属项目版本                           |
| `layer_spec_version_id`          | TEXT      | 是   | FK layer_spec_versions     |                                        |
| `role`                           | TEXT      | 是   | enum                       | `eyes_closed/mouth_open/svg_patch/...` |
| `asset_id`                       | TEXT      | 是   | FK assets                  | 候选                                   |
| `provider`                       | TEXT      | 是   |                            |                                        |
| `confidence`                     | REAL NULL | 否   | 0..1                       |                                        |
| `validation_json`                | TEXT      | 是   | JSON                       | 对齐、尺寸、清洗                       |
| `status`                         | TEXT      | 是   | enum                       | `ready/accepted/rejected`              |
| `accepted_layer_spec_version_id` | TEXT NULL | 否   | FK layer_spec_versions     | 采纳后生成的图层方案版本               |
| `created_at`                     | INTEGER   | 是   |                            |                                        |

### 7.4 `rig_plan_versions`

| 字段                           | 类型      | 必填 | 约束                   | 说明                                                        |
| ------------------------------ | --------- | ---- | ---------------------- | ----------------------------------------------------------- |
| `id`                           | TEXT      | 是   | PK                     |                                                             |
| `parent_version_id`            | TEXT NULL | 否   | FK rig_plan_versions   |                                                             |
| `label`                        | TEXT NULL | 否   | ≤100                   | 用户可读版本名，不进入 content hash                         |
| `change_summary`               | TEXT NULL | 否   | ≤2000                  | 相对父版本的变更说明，不进入 content hash                   |
| `source_layer_spec_version_id` | TEXT      | 是   | FK layer_spec_versions | 绑定所基于的图层方案                                        |
| `binding_ready_psd_asset_id`   | TEXT      | 是   | FK assets              | 必须等于来源 LayerSpecVersion 的 binding_ready_psd_asset_id |
| `plan_json`                    | TEXT      | 是   | JSON                   | 参数、deformer、mesh、physics                               |
| `binder_state_asset_id`        | TEXT NULL | 否   | FK assets              | PSD2Live 工程快照                                           |
| `base_state_hash`              | TEXT NULL | 否   | 64 hex                 | AI CAS 基线                                                 |
| `edit_log_json`                | TEXT      | 是   | JSON                   | 可重放编辑                                                  |
| `content_hash`                 | TEXT      | 是   | 64 hex                 |                                                             |
| `created_at`                   | INTEGER   | 是   |                        |                                                             |

### 7.4.1 `layer_rig_plan_heads`

| 字段                         | 类型      | 必填 | 约束                       | 说明                        |
| ---------------------------- | --------- | ---- | -------------------------- | --------------------------- |
| `layer_spec_version_id`      | TEXT      | 是   | PK, FK layer_spec_versions | 每个 LayerSpec 只有一条状态 |
| `active_rig_plan_version_id` | TEXT NULL | 否   | FK rig_plan_versions       | 该 LayerSpec 当前绑定方案   |
| `updated_at`                 | INTEGER   | 是   |                            |                             |
| `row_version`                | INTEGER   | 是   | ≥1                         |                             |

- 每个 LayerSpecVersion 最多有一条 head；没有 head 或指针为空表示尚未完成绑定。
- 保存新 RigPlanVersion 时，同事务插入版本并移动该 LayerSpec 的 head。
- 切换 Live2DProjectVersion 的 active LayerSpec 不修改任何 RigPlan head。目标 LayerSpec 自己的 head
  决定当前 RigPlan；因此旧 LayerSpec 及其 RigPlan 可原样恢复查看。
- `active_rig_plan_version_id.source_layer_spec_version_id` 必须等于
  `layer_spec_version_id`。

### 7.5 `rig_copilot_sessions`

| 字段                        | 类型      | 必填 | 约束                       | 说明                            |
| --------------------------- | --------- | ---- | -------------------------- | ------------------------------- |
| `id`                        | TEXT      | 是   | PK                         |                                 |
| `live2d_project_version_id` | TEXT      | 是   | FK live2d_project_versions | 所属项目版本                    |
| `model_build_id`            | TEXT NULL | 否   | FK model_builds            | 当前预览构建                    |
| `selection_json`            | TEXT      | 是   | JSON                       | 选区、参数、动作                |
| `mode`                      | TEXT      | 是   | enum                       | `explain/co-drive/sandbox-auto` |
| `status`                    | TEXT      | 是   | enum                       | `active/closed`                 |
| `created_at`                | INTEGER   | 是   |                            |                                 |
| `updated_at`                | INTEGER   | 是   |                            |                                 |

### 7.6 `rig_copilot_messages`

| 字段           | 类型    | 必填 | 约束                            | 说明                  |
| -------------- | ------- | ---- | ------------------------------- | --------------------- |
| `id`           | TEXT    | 是   | PK                              |                       |
| `session_id`   | TEXT    | 是   | FK rig_copilot_sessions CASCADE |                       |
| `role`         | TEXT    | 是   | enum                            | `user/assistant/tool` |
| `content_json` | TEXT    | 是   | JSON                            | 消息与工具摘要        |
| `created_at`   | INTEGER | 是   |                                 |                       |

该表不参与 Pet Memory 检索。

### 7.7 `rig_edit_proposals`

| 字段                | 类型         | 必填 | 约束                    | 说明                                                         |
| ------------------- | ------------ | ---- | ----------------------- | ------------------------------------------------------------ |
| `id`                | TEXT         | 是   | PK                      |                                                              |
| `session_id`        | TEXT         | 是   | FK rig_copilot_sessions |                                                              |
| `base_state_hash`   | TEXT         | 是   | 64 hex                  | CAS 基线                                                     |
| `intent`            | TEXT         | 是   | ≤4000                   | 用户目标                                                     |
| `edits_json`        | TEXT         | 是   | JSON                    | ≤32 语义操作                                                 |
| `preview_json`      | TEXT         | 是   | JSON                    | 试运行摘要                                                   |
| `verification_json` | TEXT         | 是   | JSON                    | 探针/几何检查                                                |
| `status`            | TEXT         | 是   | enum                    | `draft/preview_ready/approved/applied/rejected/stale/failed` |
| `approval_id`       | TEXT NULL    | 否   |                         | 审批记录 ID                                                  |
| `created_at`        | INTEGER      | 是   |                         |                                                              |
| `applied_at`        | INTEGER NULL | 否   |                         |                                                              |

### 7.8 `rig_preview_renders`

| 字段              | 类型    | 必填 | 约束                  | 说明            |
| ----------------- | ------- | ---- | --------------------- | --------------- |
| `id`              | TEXT    | 是   | PK                    |                 |
| `proposal_id`     | TEXT    | 是   | FK rig_edit_proposals |                 |
| `probe_id`        | TEXT    | 是   |                       | 参数/动作采样点 |
| `parameters_json` | TEXT    | 是   | JSON                  |                 |
| `before_asset_id` | TEXT    | 是   | FK assets             |                 |
| `after_asset_id`  | TEXT    | 是   | FK assets             |                 |
| `metrics_json`    | TEXT    | 是   | JSON                  | 视觉差与诊断    |
| `created_at`      | INTEGER | 是   |                       |                 |

### 7.9 `model_builds`

| 字段                         | 类型         | 必填 | 约束                       | 说明                                                                     |
| ---------------------------- | ------------ | ---- | -------------------------- | ------------------------------------------------------------------------ |
| `id`                         | TEXT         | 是   | PK                         |                                                                          |
| `live2d_project_version_id`  | TEXT         | 是   | FK live2d_project_versions | 所属项目版本                                                             |
| `art_version_id`             | TEXT         | 是   | FK art_versions            | 固定输入                                                                 |
| `layer_spec_version_id`      | TEXT         | 是   | FK layer_spec_versions     | 固定图层方案                                                             |
| `binding_ready_psd_asset_id` | TEXT         | 是   | FK assets                  | 固定 Binder 实际读取的 PSD                                               |
| `rig_plan_version_id`        | TEXT         | 是   | FK rig_plan_versions       | 固定绑定                                                                 |
| `label`                      | TEXT NULL    | 否   | ≤100                       | 用户可读构建名，不进入 content hash                                      |
| `change_summary`             | TEXT NULL    | 否   | ≤2000                      | 本次构建说明，不进入 content hash                                        |
| `canvas_transform_json`      | TEXT         | 是   | JSON                       | 本次构建固定使用的画布映射                                               |
| `target_cubism_version`      | TEXT         | 是   |                            | 目标 Cubism / moc3 版本                                                  |
| `required_capabilities_json` | TEXT         | 是   | JSON                       | 本次构建要求产物具备的参数、动作和运行能力                               |
| `binder_connection_id`       | TEXT NULL    | 否   |                            | Binder ID                                                                |
| `binder_version`             | TEXT         | 是   |                            | 版本                                                                     |
| `status`                     | TEXT         | 是   | enum                       | `queued/running/validation_pending/handoff_ready/failed/unknown_outcome` |
| `job_id`                     | TEXT         | 是   | FK jobs                    |                                                                          |
| `work_asset_id`              | TEXT NULL    | 否   | FK assets                  | 工程快照                                                                 |
| `stage_validation_json`      | TEXT         | 是   | JSON                       | 绑定页验收结果                                                           |
| `input_hash`                 | TEXT         | 是   | 64 hex                     | 构建请求、全部输入引用和配置的 canonical hash                            |
| `created_at`                 | INTEGER      | 是   |                            |                                                                          |
| `finished_at`                | INTEGER NULL | 否   |                            |                                                                          |

版本引用约束：

- `source_live2d_ready_art_version_id` 非空时必须属于当前 Live2DProjectVersion，且来源
  ArtVersion 等于该 Live2DProjectVersion 的 `source_art_version_id`；导入 PSD 时改为记录 PSD
  provenance。
- `active_layer_spec_version_id` 及其版本链必须属于当前 Live2DProjectVersion。
- 当前 RigPlan 不存放在 Live2DProjectVersion 上。它通过
  `active_layer_spec_version_id → layer_rig_plan_heads.active_rig_plan_version_id` 取得；切换
  LayerSpec 后自然切换到目标 LayerSpec 的绑定历史。
- `rig_plan_versions.binding_ready_psd_asset_id` 必须等于 `source_layer_spec_version_id.binding_ready_psd_asset_id`。
- `model_builds.binding_ready_psd_asset_id` 必须同时等于 `layer_spec_version_id.binding_ready_psd_asset_id` 和 `rig_plan_version_id.binding_ready_psd_asset_id`。
- LayerSpecVersion、RigPlanVersion 和 ModelBuild 的 `label/change_summary` 是版本注记，可独立修订并写审计，不进入 LayerSpec/RigPlan 的 `content_hash` 或 ModelBuild 的 `input_hash`。
- LayerSpecVersion 的 `content_hash` 必须覆盖 layers、decomposer、stage validation、source/binding-ready PSD 和 compose report 引用；RigPlanVersion 的 `content_hash` 必须覆盖 plan、Binder state、edit log 及来源 LayerSpec/PSD；ModelBuild 的 `input_hash` 必须覆盖全部构建输入、required capabilities 和配置。
- ModelBuild 只有 `stage_validation_json` 通过后才能进入 `handoff_ready`；artifact 的
  `handed_off_at` 只能在桌宠 active pointer 同一事务中写入。

### 7.10 `qc_reports`（迁移期别名）

该表只为已有数据库迁移保留，不再是产品中的独立 QC 阶段。新代码把验收写入版本自己的
`stage_validation_json`；旧记录读取时映射为对应页面的历史验收。

| 字段             | 类型    | 必填 | 约束            | 说明                  |
| ---------------- | ------- | ---- | --------------- | --------------------- |
| `id`             | TEXT    | 是   | PK              |                       |
| `model_build_id` | TEXT    | 是   | FK model_builds |                       |
| `passed`         | INTEGER | 是   | 0/1             | 是否阻塞通过          |
| `blockers_json`  | TEXT    | 是   | JSON            | `QC-B01..B08`         |
| `warnings_json`  | TEXT    | 是   | JSON            | `QC-W01..W06`         |
| `runtime_json`   | TEXT    | 是   | JSON            | Core/runtime/参数诊断 |
| `report_json`    | TEXT    | 是   | JSON            | 完整报告              |
| `created_at`     | INTEGER | 是   |                 |                       |

### 7.11 `model_artifacts`

| 字段                  | 类型         | 必填 | 约束                   | 说明                    |
| --------------------- | ------------ | ---- | ---------------------- | ----------------------- |
| `id`                  | TEXT         | 是   | PK                     |                         |
| `model_build_id`      | TEXT         | 是   | UNIQUE FK model_builds |                         |
| `entry`               | TEXT         | 是   |                        | `.model3.json` 相对路径 |
| `content_digest`      | TEXT         | 是   | 64 hex                 | 文件族整体 hash         |
| `manifest_asset_id`   | TEXT NULL    | 否   | FK assets              | 打包 manifest           |
| `moc_version`         | INTEGER      | 是   |                        | moc3 版本               |
| `cubism_core_version` | TEXT         | 是   |                        |                         |
| `runtime_version`     | TEXT         | 是   |                        |                         |
| `capabilities_json`   | TEXT         | 是   | JSON                   | 参数、动作、物理        |
| `legacy_qc_report_id` | TEXT NULL    | 否   | FK qc_reports          | 迁移期只读引用          |
| `handed_off_at`       | INTEGER NULL | 否   |                        | 未交给桌宠时为空        |
| `handoff_target`      | TEXT NULL    | 否   | enum                   | 交付目标，固定为 `pet`  |

### 7.12 `layer_canvas_sessions`

| 字段                         | 类型    | 必填 | 约束                       | 说明                   |
| ---------------------------- | ------- | ---- | -------------------------- | ---------------------- |
| `id`                         | TEXT    | 是   | PK                         |                        |
| `live2d_project_version_id`  | TEXT    | 是   | FK live2d_project_versions | 所属项目版本           |
| `base_layer_spec_version_id` | TEXT    | 是   | FK layer_spec_versions     | 会话冻结起点           |
| `selection_json`             | TEXT    | 是   | JSON                       | 选区、当前层和锁定约束 |
| `status`                     | TEXT    | 是   | enum                       | `active/closed`        |
| `created_at`                 | INTEGER | 是   |                            |                        |
| `updated_at`                 | INTEGER | 是   |                            |                        |

### 7.13 `layer_edit_runs`

| 字段                             | 类型      | 必填 | 约束                     | 说明                   |
| -------------------------------- | --------- | ---- | ------------------------ | ---------------------- |
| `id`                             | TEXT      | 是   | PK                       |                        |
| `session_id`                     | TEXT      | 是   | FK layer_canvas_sessions | 所属会话               |
| `base_layer_spec_version_id`     | TEXT      | 是   | FK layer_spec_versions   | 冻结输入               |
| `skill_id`                       | TEXT      | 是   |                          | skill 标识             |
| `skill_hash`                     | TEXT      | 是   | 64 hex                   | skill 内容 hash        |
| `intent`                         | TEXT      | 是   |                          | 用户目标               |
| `input_hash`                     | TEXT      | 是   | 64 hex                   | 快照 hash              |
| `manifest_asset_id`              | TEXT NULL | 否   | FK assets                | 结构化修改候选         |
| `evidence_json`                  | TEXT      | 是   | JSON                     | OCR/视觉/像素/断言摘要 |
| `status`                         | TEXT      | 是   | enum                     | 任务状态               |
| `accepted_layer_spec_version_id` | TEXT NULL | 否   | FK layer_spec_versions   | 接受后生成版本         |
| `created_at`, `finished_at`      | INTEGER   | 是   |                          | 时间                   |

不保存原始一次性脚本。只保存 skill、输入 hash、结构化 manifest、验收证据和运行器错误码。

## 8. 桌宠、聊天和记忆

> 本节 8.1–8.7 属于 Phase 3 桌宠与 Direct Chat 规划；当前迁移尚未创建这些表。桌宠运行、Direct
> 聊天与记忆写入不在当前实现范围。8.8 `memory_vectors` 已由基础迁移创建，只保留向量检索原语。

### 8.1 `pets`

| 字段                 | 类型         | 必填 | 约束               | 说明               |
| -------------------- | ------------ | ---- | ------------------ | ------------------ |
| `id`                 | TEXT         | 是   | PK                 |                    |
| `name`               | TEXT         | 是   | 1..100             |                    |
| `character_id`       | TEXT         | 是   | FK characters      |                    |
| `active_model_id`    | TEXT NULL    | 否   | FK model_artifacts | 唯一模型指针       |
| `window_config_json` | TEXT         | 是   | JSON               | 窗口位置/缩放/层级 |
| `created_at`         | INTEGER      | 是   |                    |                    |
| `updated_at`         | INTEGER      | 是   |                    |                    |
| `deleted_at`         | INTEGER NULL | 否   |                    |                    |
| `row_version`        | INTEGER      | 是   | ≥1                 |                    |

### 8.2 `persona_versions`

| 字段                         | 类型      | 必填 | 约束                        | 说明                                                |
| ---------------------------- | --------- | ---- | --------------------------- | --------------------------------------------------- |
| `id`                         | TEXT      | 是   | PK                          |                                                     |
| `pet_id`                     | TEXT      | 是   | FK pets                     |                                                     |
| `model_artifact_id`          | TEXT      | 是   | FK model_artifacts          | 每模型独立人格                                      |
| `character_brief_version_id` | TEXT      | 是   | FK character_brief_versions | 角色设定来源版本                                    |
| `overrides_json`             | TEXT NULL | 否   | JSON                        | 当前模型的人格覆盖项                                |
| `persona_json`               | TEXT      | 是   | JSON                        | 从 CharacterBriefVersion 与运行时覆盖编译的人格投影 |
| `prompt_hash`                | TEXT      | 是   | 64 hex                      | 缓存失效                                            |
| `created_at`                 | INTEGER   | 是   |                             |                                                     |

`persona_versions` 保存聊天运行时需要的投影，不是角色设定的第二个事实源。重新编译时必须固定输入的 `character_brief_version_id` 或 content hash；角色设定版本、运行时覆盖或编译规则变化时创建新的 PersonaVersion。

### 8.3 `runtime_bindings`

| 字段                     | 类型      | 必填 | 约束                    | 说明                   |
| ------------------------ | --------- | ---- | ----------------------- | ---------------------- |
| `id`                     | TEXT      | 是   | PK                      |                        |
| `pet_id`                 | TEXT      | 是   | FK pets                 |                        |
| `model_artifact_id`      | TEXT      | 是   | FK model_artifacts      |                        |
| `persona_version_id`     | TEXT      | 是   | FK persona_versions     |                        |
| `motion_map_json`        | TEXT      | 是   | JSON                    | intent → motion        |
| `provider_connection_id` | TEXT NULL | 否   | FK provider_connections |                        |
| `chat_mode`              | TEXT      | 是   | enum                    | `direct/forward/agent` |
| `updated_at`             | INTEGER   | 是   |                         |                        |
| `row_version`            | INTEGER   | 是   | ≥1                      |                        |

### 8.4 `conversations`

只用于 Direct 模式。

| 字段         | 类型      | 必填 | 约束           | 说明                      |
| ------------ | --------- | ---- | -------------- | ------------------------- |
| `id`         | TEXT      | 是   | PK             |                           |
| `pet_id`     | TEXT      | 是   | FK pets        |                           |
| `mode`       | TEXT      | 是   | CHECK = direct |                           |
| `status`     | TEXT      | 是   | enum           | `active/archived/deleted` |
| `summary`    | TEXT NULL | 否   | ≤4000          | 近期摘要                  |
| `created_at` | INTEGER   | 是   |                |                           |
| `updated_at` | INTEGER   | 是   |                |                           |

### 8.5 `messages`

| 字段                     | 类型         | 必填 | 约束                     | 说明                         |
| ------------------------ | ------------ | ---- | ------------------------ | ---------------------------- |
| `id`                     | TEXT         | 是   | PK                       |                              |
| `conversation_id`        | TEXT         | 是   | FK conversations CASCADE |                              |
| `role`                   | TEXT         | 是   | enum                     | `user/assistant/system/tool` |
| `content_json`           | TEXT         | 是   | JSON                     | 文本与 action intent         |
| `provider_invocation_id` | TEXT NULL    | 否   | FK provider_invocations  |                              |
| `created_at`             | INTEGER      | 是   |                          |                              |
| `deleted_at`             | INTEGER NULL | 否   |                          |                              |

### 8.6 `memory_spaces`

| 字段                | 类型    | 必填 | 约束               | 说明                           |
| ------------------- | ------- | ---- | ------------------ | ------------------------------ |
| `id`                | TEXT    | 是   | PK                 |                                |
| `pet_id`            | TEXT    | 是   | FK pets            |                                |
| `model_artifact_id` | TEXT    | 是   | FK model_artifacts | 模型隔离                       |
| `namespace`         | TEXT    | 是   |                    | `character/shared_preferences` |
| `created_at`        | INTEGER | 是   |                    |                                |

唯一：`UNIQUE(pet_id, model_artifact_id, namespace)`。

### 8.7 `memory_items`

| 字段            | 类型         | 必填 | 约束             | 说明                                                   |
| --------------- | ------------ | ---- | ---------------- | ------------------------------------------------------ |
| `id`            | TEXT         | 是   | PK               |                                                        |
| `space_id`      | TEXT         | 是   | FK memory_spaces |                                                        |
| `kind`          | TEXT         | 是   | enum             | `profile/preference/relationship/episode/task_summary` |
| `content`       | TEXT         | 是   | ≤8000            | 记忆正文                                               |
| `importance`    | INTEGER      | 是   | 1..10            |                                                        |
| `confidence`    | REAL         | 是   | 0..1             |                                                        |
| `source_json`   | TEXT         | 是   | JSON             | Direct message IDs 或 AgentTask                        |
| `supersedes_id` | TEXT NULL    | 否   | FK memory_items  | 冲突链                                                 |
| `status`        | TEXT         | 是   | enum             | `active/pending/superseded/deleted`                    |
| `created_at`    | INTEGER      | 是   |                  |                                                        |
| `expires_at`    | INTEGER NULL | 否   |                  |                                                        |

### 8.8 `memory_vectors`

当前迁移创建的是 sqlite-vec `vec0` 虚拟表，而不是普通 BLOB 表：

| 字段        | 类型       | 说明                      |
| ----------- | ---------- | ------------------------- |
| `space_id`  | TEXT       | partition key，按空间隔离 |
| `memory_id` | TEXT       | 关联 `memory_items.id`    |
| `embedding` | float[768] | cosine 距离，维度固定 768 |

记忆检索当前没有上层业务表支撑；Phase 3 接入每轮对话与记忆写入时，再补齐 `memory_items`、
`memory_spaces` 与 embedding 版本字段。

## 9. Agent

统一 Harness 的持久状态以 session、run、event 三个层次组织。旧 `agent_tasks` /
`agent_task_projections` / `agent_event_receipts` 模型没有进入实现，不再作为当前数据结构。

### 9.1 `agent_sessions`

| 字段                      | 类型         | 必填 | 约束          | 说明                             |
| ------------------------- | ------------ | ---- | ------------- | -------------------------------- |
| `id`                      | TEXT         | 是   | PK            |                                  |
| `entrypoint`              | TEXT NULL    | 否   |               | 会话所属功能入口，如 studio、pet |
| `scope_kind`              | TEXT NULL    | 否   |               | 领域作用域类型                   |
| `scope_id`                | TEXT NULL    | 否   |               | 领域作用域 ID                    |
| `state_json`              | TEXT         | 是   | JSON          | 草稿、模型选择与滚动位置         |
| `row_version`             | INTEGER      | 是   | ≥1            | 乐观并发版本                     |
| `title`                   | TEXT         | 是   | 1..80         | 会话标题                         |
| `title_source`            | TEXT         | 是   | `auto/manual` | 自动生成或用户修改               |
| `creation_key`            | TEXT NULL    | 否   | UNIQUE        | 显式创建幂等键；隐式会话为空     |
| `archived_at`             | INTEGER NULL | 否   |               | 归档时间；归档会话从默认列表隐藏 |
| `session_memory_failures` | INTEGER      | 是   | ≥0，默认 0    | 摘要连续失败计数                 |
| `created_at`              | INTEGER      | 是   |               |                                  |
| `updated_at`              | INTEGER      | 是   |               |                                  |

部分唯一索引 `(entrypoint, scope_kind, scope_id)` 只约束 `creation_key IS NULL` 的隐式会话，
保证同一功能入口复用同一会话；显式创建不受该索引限制。

### 9.2 `agent_runs`

| 字段                     | 类型         | 必填 | 约束              | 说明                                     |
| ------------------------ | ------------ | ---- | ----------------- | ---------------------------------------- |
| `id`                     | TEXT         | 是   | PK                |                                          |
| `session_id`             | TEXT         | 是   | FK agent_sessions |                                          |
| `parent_run_id`          | TEXT NULL    | 否   |                   | 子 run 的父 run                          |
| `parent_session_id`      | TEXT NULL    | 否   |                   | 父会话 ID，用于追踪；子 run 不进入父会话 |
| `depth`                  | INTEGER      | 是   | ≥0，默认 0        | 子 run 深度                              |
| `workflow_name`          | TEXT NULL    | 否   |                   | 编排工作流名                             |
| `definition_id`          | TEXT         | 是   |                   | AgentDefinition ID                       |
| `definition_version`     | TEXT         | 是   |                   | 定义版本                                 |
| `scope_kind`             | TEXT         | 是   |                   | 作用域类型                               |
| `scope_id`               | TEXT         | 是   |                   | 作用域 ID                                |
| `status`                 | TEXT         | 是   | enum              | 见 §12                                   |
| `input_hash`             | TEXT         | 是   | 64 hex            | 创建请求与快照摘要                       |
| `context_json`           | TEXT         | 是   | JSON              | 固定快照、base hashes 与快照引用包装     |
| `provider_connection_id` | TEXT NULL    | 否   |                   | `tool_workflow` 为空                     |
| `provider_model_id`      | TEXT NULL    | 否   |                   | 同上                                     |
| `idempotency_key`        | TEXT         | 是   | UNIQUE            | 创建幂等键                               |
| `output_json`            | TEXT NULL    | 否   | JSON              | proposal / message / child result        |
| `error_code`             | TEXT NULL    | 否   |                   | 稳定错误码                               |
| `caused_by_run_id`       | TEXT NULL    | 否   |                   | 因果前置 run；不触发自动重试             |
| `lease_owner`            | TEXT NULL    | 否   |                   | 当前 worker 实例                         |
| `lease_expires_at`       | INTEGER NULL | 否   |                   | 租约到期时间                             |
| `created_at`             | INTEGER      | 是   |                   |                                          |
| `finished_at`            | INTEGER NULL | 否   |                   |                                          |

### 9.3 `agent_messages`

| 字段           | 类型    | 必填 | 约束                       | 说明                     |
| -------------- | ------- | ---- | -------------------------- | ------------------------ |
| `run_id`       | TEXT    | 是   | PK, FK runs                |                          |
| `ordinal`      | INTEGER | 是   | PK                         | 同一 run 内消息顺序      |
| `role`         | TEXT    | 是   | system/user/assistant/tool |                          |
| `content_json` | TEXT    | 是   | JSON                       | 文本、图片引用与工具调用 |
| `created_at`   | INTEGER | 是   |                            |                          |

### 9.4 `agent_events`

| 字段             | 类型      | 必填 | 约束        | 说明               |
| ---------------- | --------- | ---- | ----------- | ------------------ |
| `run_id`         | TEXT      | 是   | PK, FK runs |                    |
| `seq`            | INTEGER   | 是   | PK          | run 内单调序号     |
| `event_id`       | TEXT      | 是   | UNIQUE      | 事件幂等键         |
| `parent_run_id`  | TEXT NULL | 否   |             | 子 run 的父链      |
| `schema_version` | TEXT      | 是   |             | 事件信封版本       |
| `event_hash`     | TEXT      | 是   | 64 hex      | 链式审计 hash      |
| `kind`           | TEXT      | 是   |             | durable chunk kind |
| `payload_json`   | TEXT      | 是   | JSON        | chunk 内容         |
| `emitted_at`     | INTEGER   | 是   |             |                    |

### 9.5 `agent_tool_invocations`

| 字段           | 类型         | 必填 | 约束          | 说明            |
| -------------- | ------------ | ---- | ------------- | --------------- |
| `id`           | TEXT         | 是   | PK            |                 |
| `run_id`       | TEXT         | 是   | FK agent_runs |                 |
| `tool_id`      | TEXT         | 是   |               | 工具 ID         |
| `tool_version` | TEXT         | 是   |               | 工具版本        |
| `call_id`      | TEXT         | 是   |               | 模型工具调用 ID |
| `input_hash`   | TEXT         | 是   | 64 hex        | 参数摘要        |
| `output_hash`  | TEXT NULL    | 否   | 64 hex        | 结果摘要        |
| `status`       | TEXT         | 是   | enum          | 见 §12          |
| `error_code`   | TEXT NULL    | 否   |               |                 |
| `policy_rule`  | TEXT NULL    | 否   |               | 策略规则 ID     |
| `started_at`   | INTEGER      | 是   |               |                 |
| `finished_at`  | INTEGER NULL | 否   |               |                 |

### 9.6 `agent_approvals`

`agent_approvals`：

| 字段                  | 类型         | 必填 | 约束          | 说明                              |
| --------------------- | ------------ | ---- | ------------- | --------------------------------- |
| `id`                  | TEXT         | 是   | PK            |                                   |
| `run_id`              | TEXT         | 是   | FK agent_runs |                                   |
| `tool_call_record_id` | TEXT         | 是   |               | 工具调用记录 ID                   |
| `tool_call_id`        | TEXT         | 是   |               | 模型工具调用 ID                   |
| `tool_id`             | TEXT         | 是   |               |                                   |
| `status`              | TEXT         | 是   | enum          | `pending/approved/denied/expired` |
| `input_hash`          | TEXT NULL    | 否   | 64 hex        | 审批绑定的输入摘要                |
| `created_at`          | INTEGER      | 是   |               |                                   |
| `resolved_at`         | INTEGER NULL | 否   |               |                                   |

### 9.7 `agent_child_results`

| 字段              | 类型      | 必填 | 约束          | 说明                            |
| ----------------- | --------- | ---- | ------------- | ------------------------------- |
| `id`              | TEXT      | 是   | PK            |                                 |
| `workflow_run_id` | TEXT      | 是   | FK agent_runs | 父/协调 run                     |
| `child_run_id`    | TEXT      | 是   | FK agent_runs | 子 run                          |
| `definition_id`   | TEXT      | 是   |               | 子定义                          |
| `result_schema`   | TEXT      | 是   |               | 子结果 schema                   |
| `result_hash`     | TEXT NULL | 否   | 64 hex        |                                 |
| `payload_json`    | TEXT NULL | 否   | JSON          | 小结果内联；大结果引用 artifact |
| `novelty`         | TEXT      | 是   | enum          | `new/duplicate/not_applicable`  |
| `created_at`      | INTEGER   | 是   |               |                                 |

### 9.8 `agent_sandbox_runs`

| 字段                | 类型         | 必填 | 约束          | 说明           |
| ------------------- | ------------ | ---- | ------------- | -------------- |
| `id`                | TEXT         | 是   | PK            |                |
| `run_id`            | TEXT         | 是   | FK agent_runs |                |
| `backend`           | TEXT         | 是   |               | 沙箱后端       |
| `profile_version`   | TEXT         | 是   |               | 运行时 profile |
| `runner_version`    | TEXT         | 是   |               | runner 版本    |
| `script_hash`       | TEXT         | 是   |               | 脚本 hash      |
| `input_hashes_json` | TEXT         | 是   | JSON          | 输入 hash 清单 |
| `status`            | TEXT         | 是   | enum          | 见 §12         |
| `exit_code`         | INTEGER NULL | 否   |               |                |
| `signal`            | TEXT NULL    | 否   |               |                |
| `duration_ms`       | INTEGER      | 是   | ≥0            |                |
| `stdout_digest`     | TEXT NULL    | 否   |               | 脱敏摘要       |
| `stderr_digest`     | TEXT NULL    | 否   |               | 脱敏摘要       |
| `manifest_json`     | TEXT NULL    | 否   | JSON          | 输出 manifest  |
| `created_at`        | INTEGER      | 是   |               |                |

### 9.9 `agent_skills` 与 `agent_skill_bindings`

`agent_skills`：

| 字段               | 类型         | 必填 | 约束                     | 说明                        |
| ------------------ | ------------ | ---- | ------------------------ | --------------------------- |
| `id`               | TEXT         | 是   | PK（与 version 联合）    |                             |
| `version`          | TEXT         | 是   | PK（与 id 联合）         | SemVer                      |
| `hash`             | TEXT         | 是   |                          | 整包 hash                   |
| `manifest_json`    | TEXT         | 是   | JSON                     | `skill-manifest/1`          |
| `status`           | TEXT         | 是   | enum                     | `active/pending_reapproval` |
| `source`           | TEXT         | 是   | `builtin/custom`         |                             |
| `included_in_pet`  | INTEGER      | 是   | 0/1                      |                             |
| `model_invocable`  | INTEGER      | 是   | 0/1                      |                             |
| `user_invocable`   | INTEGER      | 是   | 0/1                      |                             |
| `approved_at`      | INTEGER NULL | 否   |                          |                             |
| `approval_trigger` | TEXT NULL    | 否   | `manual/auto_activation` |                             |
| `lifecycle`        | TEXT         | 是   | `active/deleted`         |                             |
| `created_at`       | INTEGER      | 是   |                          |                             |

`agent_skill_bindings`：

| 字段            | 类型    | 必填 | 约束          | 说明                        |
| --------------- | ------- | ---- | ------------- | --------------------------- |
| `id`            | TEXT    | 是   | PK            |                             |
| `run_id`        | TEXT    | 是   | FK agent_runs |                             |
| `skill_id`      | TEXT    | 是   |               |                             |
| `skill_version` | TEXT    | 是   |               |                             |
| `skill_hash`    | TEXT    | 是   |               |                             |
| `status`        | TEXT    | 是   | enum          | `active/pending_reapproval` |
| `created_at`    | INTEGER | 是   |               |                             |

### 9.10 `agent_run_inputs`

| 字段         | 类型         | 必填 | 约束           | 说明                      |
| ------------ | ------------ | ---- | -------------- | ------------------------- |
| `id`         | TEXT         | 是   | PK             |                           |
| `run_id`     | TEXT         | 是   | FK agent_runs  |                           |
| `kind`       | TEXT         | 是   | `steer/inject` | 转向或上下文补充          |
| `text`       | TEXT         | 是   |                | 输入正文                  |
| `status`     | TEXT         | 是   | enum           | `queued/claimed/consumed` |
| `created_at` | INTEGER      | 是   |                |                           |
| `claimed_at` | INTEGER NULL | 否   |                |                           |

### 9.11 `agent_session_memory` 与 `agent_session_images`

`agent_session_memory` 是派生投影，原始 run、事件与 asset 仍是权威来源：

| 字段             | 类型      | 必填 | 约束                          | 说明                 |
| ---------------- | --------- | ---- | ----------------------------- | -------------------- |
| `session_id`     | TEXT      | 是   | PK, FK agent_sessions CASCADE |                      |
| `through_run_id` | TEXT      | 是   |                               | 检查点覆盖到的根 run |
| `source_hash`    | TEXT      | 是   | 64 hex                        | 来源事件投影 hash    |
| `summary_json`   | TEXT      | 是   | JSON                          | 结构化摘要           |
| `facts_json`     | TEXT      | 是   | JSON                          | 确定性事实           |
| `summary_run_id` | TEXT NULL | 否   |                               | 当前实现为 null      |
| `token_count`    | INTEGER   | 是   | ≥0                            |                      |
| `created_at`     | INTEGER   | 是   |                               |                      |
| `updated_at`     | INTEGER   | 是   |                               |                      |

`agent_session_images`：

| 字段             | 类型    | 必填 | 约束                          | 说明         |
| ---------------- | ------- | ---- | ----------------------------- | ------------ |
| `session_id`     | TEXT    | 是   | PK, FK agent_sessions CASCADE |              |
| `asset_id`       | TEXT    | 是   | PK                            |              |
| `run_id`         | TEXT    | 是   | FK agent_runs CASCADE         | 图片来源 run |
| `kind`           | TEXT    | 是   |                               | 图片类别     |
| `description`    | TEXT    | 是   |                               | 一句话描述   |
| `layer_ids_json` | TEXT    | 是   | JSON                          | 关联图层     |
| `created_at`     | INTEGER | 是   |                               |              |

### 9.12 扩展与权限

- `mcp_servers`：`id`、`name`、`transport`（`stdio/http/sse`）、`source`（`builtin/custom`）、
  `config_json`、`connection_status`（`pending/connected/failed/needs_auth`）、`lifecycle`
  （`active/deleted`）、`row_version`、时间戳。
- `mcp_tools`：`id`、`server_id`、`name`、`schema_hash`、`approved_schema_hash`、`risk`、
  `status`（`pending_reapproval/approved/disabled`）、时间戳；同一 server 内工具名唯一。
- `custom_tools` / `custom_tool_versions`：自定义 HTTP 工具的当前版本指针、manifest、
  input schema、content hash、`side_effect` 与 `approval`；版本以 `tool_id + version`
  和 `tool_id + content_hash` 双唯一约束。
- `external_agents`：`app`（`claude/codex`）、检测/进程/连接状态、允许工作区、权限配置、
  监控/转发/摘要开关、`control_channels_json`、`row_version`。
- `permission_policies`：按能力（`files/commands/network/external_apps/pet/diagnostics`）
  保存 `allow/ask/deny` 与选项，`row_version` 控制并发更新。
- `pet_extension_settings`：按 `(extension_kind, extension_id, version)` 保存工具、MCP 与
  Skill 的启用状态和内容 hash。

旧 `tool_sources` / `tool_definitions` 已在扩展迁移中拆分为 `mcp_servers` / `mcp_tools`。
设计稿中的 `tool_grants` / `tool_invocations` / `tool_approvals` / `skill_packages` /
`skill_versions` / `pet_skill_bindings` 没有进入当前实现，运行时统一走 §9.5–§9.9 的
`agent_*` 表。

## 10. 任务、事件和审计

### 10.1 `jobs`

| 字段              | 类型         | 必填 | 约束   | 说明          |
| ----------------- | ------------ | ---- | ------ | ------------- |
| `id`              | TEXT         | 是   | PK     |               |
| `type`            | TEXT         | 是   |        | Job 类型      |
| `status`          | TEXT         | 是   | enum   | 完整 Job 状态 |
| `payload_json`    | TEXT         | 是   | JSON   | 输入          |
| `payload_hash`    | TEXT         | 是   | 64 hex |               |
| `idempotency_key` | TEXT NULL    | 否   | UNIQUE |               |
| `attempts`        | INTEGER      | 是   | ≥0     |               |
| `max_attempts`    | INTEGER      | 是   | ≥1     |               |
| `lease_owner`     | TEXT NULL    | 否   |        |               |
| `lease_until`     | INTEGER NULL | 否   |        |               |
| `checkpoint_json` | TEXT NULL    | 否   | JSON   | 恢复点        |
| `error_json`      | TEXT NULL    | 否   | JSON   | 归一化错误    |
| `created_at`      | INTEGER      | 是   |        |               |
| `updated_at`      | INTEGER      | 是   |        |               |

### 10.2 `job_events`

| 字段           | 类型    | 必填 | 约束            | 说明                      |
| -------------- | ------- | ---- | --------------- | ------------------------- |
| `id`           | TEXT    | 是   | PK              |                           |
| `job_id`       | TEXT    | 是   | FK jobs CASCADE |                           |
| `seq`          | INTEGER | 是   |                 | 每个 Job 内单调           |
| `type`         | TEXT    | 是   |                 | `log/progress/done/error` |
| `payload_json` | TEXT    | 是   | JSON            | 脱敏事件                  |
| `created_at`   | INTEGER | 是   |                 |                           |

唯一：`UNIQUE(job_id, seq)`。

### 10.3 `outbox`

| 字段             | 类型         | 必填 | 约束 | 说明 |
| ---------------- | ------------ | ---- | ---- | ---- |
| `id`             | TEXT         | 是   | PK   |      |
| `topic`          | TEXT         | 是   |      |      |
| `aggregate_type` | TEXT         | 是   |      |      |
| `aggregate_id`   | TEXT         | 是   |      |      |
| `payload_json`   | TEXT         | 是   | JSON |      |
| `created_at`     | INTEGER      | 是   |      |      |
| `published_at`   | INTEGER NULL | 否   |      |      |

### 10.4 `audit_events`

| 字段            | 类型      | 必填 | 约束             | 说明                    |
| --------------- | --------- | ---- | ---------------- | ----------------------- |
| `seq`           | INTEGER   | 是   | PK AUTOINCREMENT | 单调顺序                |
| `at`            | INTEGER   | 是   |                  |                         |
| `actor_json`    | TEXT      | 是   | JSON             | 本地用户/系统/Agent     |
| `action`        | TEXT      | 是   |                  | `rig.proposal.apply` 等 |
| `target_type`   | TEXT      | 是   |                  |                         |
| `target_id`     | TEXT      | 是   |                  |                         |
| `outcome`       | TEXT      | 是   | enum             | `success/denied/failed` |
| `request_id`    | TEXT      | 是   |                  |                         |
| `trace_id`      | TEXT      | 是   |                  |                         |
| `before_hash`   | TEXT NULL | 否   | 64 hex           |                         |
| `after_hash`    | TEXT NULL | 否   | 64 hex           |                         |
| `metadata_json` | TEXT      | 是   | JSON             | 不含正文与密钥          |

## 11. 索引

```sql
CREATE INDEX ix_art_projects_character
  ON art_projects(character_id, deleted_at, created_at);
CREATE INDEX ix_forks_parent
  ON project_forks(parent_project_id, status);
CREATE UNIQUE INDEX ux_forks_branch_active
  ON project_forks(parent_project_id, lower(branch_label))
  WHERE status = 'active';
CREATE INDEX ix_character_brief_versions_character
  ON character_brief_versions(character_id, created_at DESC);
CREATE INDEX ix_prompt_inputs_brief
  ON prompt_input_submissions(character_brief_version_id);
CREATE INDEX ix_prompt_drafts_project
  ON prompt_drafts(art_project_id, revision DESC);
CREATE UNIQUE INDEX ux_prompt_drafts_active
  ON prompt_drafts(art_project_id) WHERE status = 'active';
CREATE INDEX ix_asset_links_owner
  ON asset_links(owner_type, owner_id, sort_order);
CREATE UNIQUE INDEX ux_asset_links_prompt_version_asset
  ON asset_links(owner_id, asset_id)
  WHERE owner_type = 'prompt_version';
CREATE UNIQUE INDEX ux_asset_links_prompt_version_order
  ON asset_links(owner_id, sort_order)
  WHERE owner_type = 'prompt_version';
CREATE INDEX ix_art_versions_project
  ON art_versions(art_project_id, created_at);
CREATE INDEX ix_art_versions_parent
  ON art_versions(parent_version_id);
CREATE INDEX ix_art_versions_artwork
  ON art_versions(artwork_asset_id);
CREATE INDEX ix_art_versions_generation_job
  ON art_versions(generation_job_id);
CREATE INDEX ix_prompt_versions_project
  ON prompt_versions(art_project_id, created_at);
CREATE INDEX ix_prompt_versions_parent
  ON prompt_versions(parent_version_id);
CREATE INDEX ix_prompt_reverse_project
  ON prompt_reverse_results(art_project_id, status, created_at);
CREATE INDEX ix_prompt_reverse_draft
  ON prompt_reverse_results(base_draft_id, created_at);
CREATE INDEX ix_prompt_suggestions_version
  ON prompt_suggestions(base_version_id, created_at);
CREATE INDEX ix_prompt_suggestions_draft
  ON prompt_suggestions(base_draft_id, created_at);
CREATE INDEX ix_prompt_suggestions_status
  ON prompt_suggestions(status, created_at);
CREATE INDEX ix_prompt_sync_results_project
  ON prompt_sync_results(art_project_id, status, created_at);
CREATE INDEX ix_prompt_sync_results_draft
  ON prompt_sync_results(draft_id, created_at);
CREATE INDEX ix_generation_jobs_project
  ON generation_jobs(art_project_id, created_at);
CREATE INDEX ix_live2d_projects_art_project
  ON live2d_projects(art_project_id, created_at);
CREATE INDEX ix_live2d_project_versions_project
  ON live2d_project_versions(live2d_project_id, created_at);
CREATE INDEX ix_live2d_project_versions_source
  ON live2d_project_versions(live2d_project_id, source_art_version_id);
CREATE INDEX ix_live2d_project_versions_parent
  ON live2d_project_versions(parent_version_id);
CREATE INDEX ix_live2d_documents_version
  ON live2d_documents(live2d_project_version_id);
CREATE INDEX ix_live2d_edit_runs_document
  ON live2d_edit_runs(document_id, created_at);
CREATE INDEX ix_model_builds_version
  ON model_builds(live2d_project_version_id, created_at);
CREATE INDEX ix_jobs_claim
  ON jobs(status, next_attempt_at, created_at);
CREATE INDEX ix_jobs_lease
  ON jobs(status, lease_until);
CREATE INDEX ix_job_events_job
  ON job_events(job_id, seq);
CREATE UNIQUE INDEX agent_runs_idempotency_key
  ON agent_runs(idempotency_key);
CREATE INDEX agent_runs_status
  ON agent_runs(status);
CREATE INDEX agent_runs_parent
  ON agent_runs(parent_run_id, created_at);
CREATE INDEX agent_runs_session
  ON agent_runs(session_id, created_at);
CREATE INDEX agent_runs_lease
  ON agent_runs(lease_expires_at);
CREATE UNIQUE INDEX agent_events_event_id
  ON agent_events(event_id);
CREATE INDEX agent_tool_invocations_run
  ON agent_tool_invocations(run_id, started_at);
CREATE INDEX agent_approvals_run
  ON agent_approvals(run_id, status);
CREATE INDEX agent_child_results_workflow
  ON agent_child_results(workflow_run_id, created_at);
CREATE INDEX agent_sandbox_runs_run
  ON agent_sandbox_runs(run_id, created_at);
CREATE INDEX agent_skill_bindings_run
  ON agent_skill_bindings(run_id, created_at);
CREATE INDEX agent_run_inputs_queue
  ON agent_run_inputs(run_id, status, created_at);
CREATE INDEX agent_session_images_recent
  ON agent_session_images(session_id, created_at DESC);
CREATE INDEX agent_sessions_stage_history
  ON agent_sessions(entrypoint, scope_kind, scope_id, archived_at, updated_at DESC);
CREATE UNIQUE INDEX agent_sessions_creation_key
  ON agent_sessions(creation_key)
  WHERE creation_key IS NOT NULL;
CREATE UNIQUE INDEX agent_sessions_implicit_scope
  ON agent_sessions(entrypoint, scope_kind, scope_id)
  WHERE creation_key IS NULL
    AND entrypoint IS NOT NULL
    AND scope_kind IS NOT NULL
    AND scope_id IS NOT NULL;
CREATE INDEX mcp_tools_server
  ON mcp_tools(server_id, status);
CREATE INDEX external_agents_enabled
  ON external_agents(enabled, app);
CREATE INDEX ix_audit_target
  ON audit_events(target_type, target_id, at);
CREATE INDEX ix_audit_action
  ON audit_events(action, at);

CREATE VIRTUAL TABLE messages_fts USING fts5(
  content,
  tokenize = 'unicode61'
);
```

`messages_fts` 当前是独立 FTS5 表，不绑定任何内容表；桌宠消息接入后由写入方同步。向量检索
使用 sqlite-vec `memory_vectors`，当前只固定按 `space_id` 分区和 768 维 cosine 距离，没有
embedding model/revision 过滤列。

## 12. 状态枚举

| 域                   | 枚举                                                                                                            |
| -------------------- | --------------------------------------------------------------------------------------------------------------- |
| PromptDraft          | `active, committed, superseded`                                                                                 |
| PromptSuggestion     | `proposed, accepted, rejected, stale`                                                                           |
| GenerationCandidate  | `ready, accepted, rejected, expired`                                                                            |
| ArtVersionSourceKind | `generated, manual_upload, fork_seed`                                                                           |
| Live2DProjectVersion | `preparation, layers, psd, rig, handoff_ready, handed_off`                                                      |
| Live2DEditRun        | `preview_ready, accepted, rejected, stale, failed`                                                              |
| ModelBuild           | `queued, running, validation_pending, handoff_ready, failed, unknown_outcome`                                   |
| Job                  | `queued, leased, running, waiting_user, succeeded, failed, retrying, cancelled, unknown_outcome`                |
| AgentRun             | `queued, running, waiting_approval, waiting_user, waiting_child, completed, failed, cancelled, unknown_outcome` |
| AgentApproval        | `pending, approved, denied, expired`                                                                            |
| AgentToolInvocation  | `prepared, pending_approval, started, succeeded, failed, denied`                                                |
| AgentSandboxRun      | `succeeded, failed, timeout, limit_exceeded, manifest_invalid, unavailable`                                     |
| AgentRunInput        | `queued, claimed, consumed`                                                                                     |
| AgentSkill           | `active, pending_reapproval`                                                                                    |
| McpServerConnection  | `pending, connected, failed, needs_auth`                                                                        |
| McpToolReview        | `pending_reapproval, approved, disabled`                                                                        |
| ExternalAgentConn    | `disconnected, monitor_only, connected, incompatible, error`                                                    |
| PermissionDecision   | `allow, ask, deny`                                                                                              |
| Fork                 | `active, detached`                                                                                              |

## 13. 事务边界

| 操作                           | 必须同事务写入                                                                                           |
| ------------------------------ | -------------------------------------------------------------------------------------------------------- |
| 修改角色设定                   | 新 CharacterBriefVersion + characters.active_brief_version_id + audit                                    |
| 保存 PromptInput               | Submission + asset_links + draft revision                                                                |
| 提交 PromptVersion             | Version + 有序 prompt_version asset_links + input snapshot + active prompt pointer + audit               |
| 采纳候选                       | Candidate status + ArtVersion(artwork asset/generation source) + active pointer + audit                  |
| 手工上传立绘                   | ArtVersion(artwork asset/manual source) + active pointer + audit                                         |
| Fork                           | Child project + seed versions + fork relation + audit                                                    |
| 基于新 ArtVersion 创建项目版本 | Live2DProjectVersion(parent/source/version number) + live2d_projects.active_version_id + audit           |
| 接受 AI 文档编辑               | `live2d_edit_runs.status` + `live2d_documents` state/hash/row_version + `live2d_edit_operations` + audit |
| 手工修改文档                   | `live2d_documents` state/hash/row_version + `live2d_edit_operations` + audit                             |
| 撤销/重做文档操作              | `live2d_edit_operations.status` + `live2d_documents` state/hash/row_version + audit                      |
| 创建 ModelBuild                | 固定三份文档/PSD/画布转换引用 + Job + audit                                                              |
| 交给桌宠                       | ModelArtifact `handed_off_at` + Pet active_model_id + runtime binding + handoff audit                    |
| 安装 MCP 工具源                | mcp_servers + mcp_tools + schema hashes + audit                                                          |
| 修改 Tools/Skills 权限         | mcp_tools approved_schema_hash / agent_skills approval + audit                                           |
| 提交会话检查点                 | agent_session_memory CAS(source_hash) + updated_at；`session.compacted` 事件提交后写入                   |
| 删除角色/项目                  | 软删除 + audit；不做级联物理删除                                                                         |

## 14. 保留与删除

| 数据                        | 默认策略                                         |
| --------------------------- | ------------------------------------------------ |
| 版本、模型、Fork provenance | 随项目保留，用户明确删除后才进入可回收区         |
| Direct messages             | 默认 90 天可配置；长期记忆独立                   |
| Forward 内容                | 不落库                                           |
| Agent messages / events     | 随 run 保留；用户显式清理会话或工作区时才删除    |
| 外部 Agent transcript       | 不落本地表；归 Codex/Claude，只保留摘要事件      |
| Live2D 编辑操作             | 默认保留到 Live2DProjectVersion 删除，可单独清理 |
| Job events                  | 最近 7 天或项目删除                              |
| Audit                       | 180 天或随项目导出；安全 tombstone 保留          |
| Provider invocation         | 90 天，只保留元数据                              |
| Tool invocation             | 90 天；只保存 hash、状态、耗时和错误码           |
| Tool/Skill 安装内容         | 用户卸载前保留；升级保留旧版本 hash              |

删除 Blob 前必须重新计算所有引用。任何仍被父版本、Fork seed、模型或导出快照引用的内容不能物理删除。
