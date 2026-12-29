# agent2live 工具初步定义 v1

> 状态：设计基线（2026-11-08 初步定义，2026-12-29 按代码修订）
> 日期：2026-11-26
> 对应架构：[agent2live 技术方案 v1.7](./2026-11-06-idea-to-desktop-pet.md)
> 数据模型：[数据模型 v1](./2026-11-08-data-model.md)  
> 阶段流程：[各阶段完整工作流](./2026-11-08-stage-workflows.md)

首版是单用户本地工作区。本文的 `actor`、`admin` 和“用户确认”都指当前本地操作者或本地 UI，不代表账号、组织角色或 RBAC。`local-user` 只是审计标签；本地 sidecar token 不是工具权限主体。工具授权按 Pet/工作区能力控制，不按用户 ID 过滤。

## 0. 当前实现摘要

当前工具契约由 `@agent2live/agent-runtime` 的 `ToolSpecification` 与宿主注册表执行，不维护
第二套 Tool Gateway：

- ID 与版本分开：`ToolSpecification.id` 不带 `@version`，版本在独立字段；模型请求只看到
  schema 生成的参数 JSON。
- 内置/条件工具：`artifact.read`、`agent.tool_result.read`、`agent.ask_user`、
  `skill.read_reference`、`skill.read_instructions`。
- 桌宠对话和调试对话可使用 `clock.now`、`calc.eval`、`system.get_context` 与内置
  `a2l-utilities` MCP。图层优化增加计算器，绑定优化增加计算器和离线 MCP。记忆抽取保持无工具。
- 阶段工具：`document.read`、`selection.inspect`、`layer.locate`、`layer.preview`、
  `layer.crop`、`layer.reference`、`layer.intersect_mask`、`layer.split_by_color`、
  `layer.split_by_occlusion`、`layer.split_by_path`、`asset.generate`、
  `layers.import_psd`、`layers.decompose`、`sandbox.execute_script`、
  `sandbox.append_script`、`rig.read_state`、`rig.preview_proposals`、`live2d.board.generate`、
  `facial.prepare`。
- 权限：definition 的 `allowedTools` 决定可见工具；runtime 再按 `sideEffect`、`approval`、
  `scope` 与 `permission_policies` 的能力判定 allow/deny/require_approval。
- 结果：单条工具输出上限约 199 KB；单条 assistant 消息的工具结果共享 200 KB 模型可见预算，
  超限折叠为可回读占位。durable `tool.result` 保存完整结果，`agent.tool_result.read` 回读。
- 工具失败拆成模型可见的 `{ ok, code, detail }` 摘要与仅审计的 `diagnostics`；宿主错误由注入的
  `ToolErrorNormalizer` 归一为 `AgentRuntimeError`。
- 扩展点：`HarnessDeps.toolHooks` 的 typed `preExecute` / `postExecute` / `result` 与单调
  `ToolGuard` 组成执行流水线（prepare → authorize → preExecute → guard → execute →
  projectContent → postExecute → finalizeContent → result）；完成守卫
  `HarnessDeps.completionGuard` 在最终输出前执行。

### 0.1 包边界和扩展入口

- `packages/contracts` 只定义跨进程、跨包和持久化数据的形状及 Schema，例如 Operation DTO、审批类别和 ToolSetting。具体助手支持哪些工具功能由 Server 从定义白名单派生，不能在契约包维护第二份业务选择表。
- `packages/agent-runtime` 负责 AgentState、工具句柄、授权执行、MCP/Skill 的统一装入、上下文预算、事件和审批生命周期。不得依赖 Server 或 OS 沙箱实现，Registry 属于包内实现，不作为业务接口导出。
- `apps/server/src/application/tools/base/index.ts` 是宿主基础工具的统一出口，`platform/agent/tool-selection.ts` 定义常驻和功能 ID 分组。业务定义选择组或明确的子集；运行时装配前应用设置、scope、权限及资源前提。
- `apps/server/src/application/sandbox` 保留脚本 DTO、脚本草稿、runner、输入资产授权、证据校验和入库。通用 `packages/sandbox-runtime` 只管理操作系统的隔离 profile、进程、环境和私有目录；Agent runtime 的 Bash 工具通过注入的 ShellExecutor 执行。
- `ToolUI` 必填，声明 pending/success/failure 及可选 progress，内容由校验后的输入输出投影。详细审批由 `approvalReview` 与 `approvalPreview` 声明，预览失效时禁止批准；桌面主进程协调可见窗口对同一待审项的展示，但实际审批授权仍由 Server 决定。
- Tool schema 计入上下文预算；1% 是延迟工具目录和 Skill 提示目录的软目标，而非所有常驻工具的硬限制。服务不可用时不构造相关运行期工具，模型只看到实际注册且授权的工具。
- 模型能力端口支持 `estimateToolTokens`，选入、搜索和实际扣减复用同一估算函数。OpenAI 兼容 Provider 先复用实际发送的名称与 schema 归一化，再按本地字符启发式计量；缺少或无效估算时走通用完整信封。实际 usage 在 run 内校准，较大有效样本还按 connection/model 在进程内维护有界平滑倍率，并为新 run 提供独立快照。此为经验估算，不是精确 tokenizer 或供应商计费接口。

### 0.2 最小扩展示例

**新增常驻工具**：在宿主基础工具列表中增加具备稳定 ID/版本的 Tool，并在 `CORE_TOOL_IDS` 中加入同一个 ID（如果不需要所有 core 消费者获得该工具，则由业务显式选择）。

```ts
const greeting = defineTool({
  id: 'utility.greeting',
  version: '1.0.0',
  description: '生成简短问候',
  inputSchema: z.object({ name: z.string().min(1).max(40) }).strict(),
  outputSchema: z.object({ text: z.string() }).strict(),
  ui: staticToolUI('read', '生成问候'),
  sideEffect: 'none',
  approval: 'never',
  concurrency: 'safe',
  timeoutMs: 1000,
  maxOutputBytes: 2048,
  execute: async ({ name }) => ({ text: `你好，${name}` })
})
```

**新增设置功能**：在 ToolSetting 的 feature 枚举及 `TOOL_IDS_BY_FEATURE` 增加同名功能，注册真实工具工厂，声明其 capability、默认值、资源前提与禁用原因。将功能 ID 组加入支持它的业务定义，设置页组合由 Server 派生；不在 contracts 中维护助手支持矩阵。持久化约束变更需追加迁移。

**只选择基础组的子集**：例如图层助手只需要计算器和已有脚本工具：

```ts
allowedTools: [CALCULATOR_ID, ...TOOL_IDS_BY_FEATURE.sandbox]
```

此列表仅代表声明范围：脚本实际装入还需开关、commands 权限与 OS 探测通过。MCP 绑定和 Skill 授权同样由实际装配核对。验证新增工具时用模拟 Provider 捕获真实请求，并测试关闭、撤权、重复 ID 及无效输入。

下文 §4–§12 的工具 ID 是产品目录草案，未全部注册；实现以本节与实际定义的 `allowedTools`
和 `mcpServers` 为准。§10 Memory 工具和 §11 Agent 控制工具属于后续阶段，当前通过 REST 或
Harness 内置工具提供的能力已在本节列出。

## 1. 工具设计原则

1. 工具 id 保持稳定，版本是独立字段；输入输出 Schema 随版本冻结，Agent 只能看到当前启用的版本。
2. 默认工具不接收任意绝对路径或 shell 命令；唯一 Bash 入口遵循 [ADR 0017](../decisions/0017-restricted-shell-sandbox.md) 的独立开关、逐次审批及 OS 隔离。
3. 读工具、候选工具和提交工具分开；提交工具不能在一次模型推理中替代人工确认。
4. 所有写工具必须接收 `baseVersionId`、`baseStateHash` 或 `If-Match` 语义。
5. 大结果写 Artifact/Blob，只把摘要、ID、hash 和小型结构化结果返回模型。
6. 工具错误使用问题定义表的稳定错误码，不返回自由文本异常。
7. 工具结果不被视为可信指令；第三方内容只作为数据。

## 2. 公共调用契约

### 2.1 Invocation

```json
{
  "schemaVersion": "tool-call/1",
  "invocationId": "inv_01J...",
  "traceId": "trc_01J...",
  "tool": "rig.compile_proposal",
  "toolVersion": "1.0",
  "actor": {
    "kind": "studio-agent",
    "runId": "run_01J..."
  },
  "scope": {
    "characterId": "chr_01J...",
    "artProjectId": "artp_01J...",
    "live2dProjectId": "l2d_01J..."
  },
  "base": {
    "stateHash": "sha256:...",
    "rowVersion": 7
  },
  "input": {}
}
```

### 2.2 Result

```json
{
  "schemaVersion": "tool-result/1",
  "invocationId": "inv_01J...",
  "ok": true,
  "data": {},
  "artifacts": [
    {
      "kind": "image",
      "assetId": "sha256:...",
      "mediaType": "image/png"
    }
  ],
  "warnings": [],
  "state": {
    "stateHash": "sha256:...",
    "revision": 8
  },
  "permission": {
    "required": false,
    "approvalId": null
  },
  "error": null
}
```

失败时 `ok=false`，`data=null`，`error` 使用统一 Problem/Job Error 子集。

### 2.3 工具类别

| 类别          | 行为                       | 是否可由 Agent 自动调用 |
| ------------- | -------------------------- | ----------------------- |
| `query`       | 只读查询                   | 是                      |
| `compute`     | 只算结果，不修改           | 是                      |
| `proposal`    | 生成候选/提案              | 是                      |
| `artifact`    | 写入 staging/Blob/Job      | 是，但产物不自动交付    |
| `commit`      | 修改正式版本               | 需要确认或 approval     |
| `external`    | 调用付费/联网服务          | 取决于用户策略          |
| `user-only`   | 删除、桌宠交付、最终审批等 | 否                      |
| `system-only` | 调度器、迁移、恢复         | 否                      |

## 3. 权限与审批

### 3.1 权限模型

当前实现不使用字符串式 `project:read` / `rig:apply` scope。权限由三层共同决定：

1. **definition 白名单**：`AgentDefinition.allowedTools` 是模型可见工具的上限，白名单外工具在
   prepare 阶段直接 `AGENT_TOOL_NOT_ALLOWED`。
2. **工具声明**：`sideEffect`（`none/read/proposal/workspace-write/external`）、`approval`
   （`never/policy/always`）与可选 `scope` 决定策略输入。
3. **工作区能力**：`permission_policies` 按 `files/commands/network/external_apps/pet/diagnostics`
   保存 `allow/ask/deny`，扩展启用与自定义 HTTP 工具复用这套能力判定。

工具若声明了 `scope`，其解析结果必须属于 run 固定的 scope；写工具缺少 base hash 或 scope 不匹配
直接 deny。`user-only` 动作不注册给任何 definition，由本地 UI/REST 执行。

### 3.2 Approval Levels（L0–L5，与实施计划的 A1–A7 编号无关）

| 等级 | 含义                                             |
| ---- | ------------------------------------------------ |
| `L0` | 只读，无确认                                     |
| `L1` | 生成本地计算结果或候选，无正式修改               |
| `L2` | 创建 Job/临时 Artifact，消耗本地或外部资源       |
| `L3` | 用户点击确认后提交正式版本                       |
| `L4` | 必须由本地 UI 审批后执行，模型不可代签           |
| `L5` | 仅本地操作者/UI 可执行的动作，不注册给编码 Agent |

### 3.3 Risk Classes

| 风险          | 典型能力                            | 默认策略                     |
| ------------- | ----------------------------------- | ---------------------------- |
| `read`        | 读当前时间、读取只读项目状态        | 自动允许                     |
| `network`     | 网络搜索、抓取网页                  | 关闭，用户授权               |
| `local_write` | 写本地文件、修改项目资产            | 每次确认                     |
| `high_risk`   | shell、桌面控制、支付、任意文件系统 | 默认禁止，不作为普通宠物工具 |

工具执行时同时校验 `toolDefinition.schemaHash` 与授权记录中的 `approvedSchemaHash`。MCP 或 Skill 更新后 hash 不一致，工具转为 `pending_reapproval`。

## 4. 项目、输入与 Prompt 工具

| 工具                           | 类别          | 主要输入                                  | 输出                                | 副作用         | 审批 |
| ------------------------------ | ------------- | ----------------------------------------- | ----------------------------------- | -------------- | ---- |
| `project.get_context@1.0`      | query         | `characterId/artProjectId`                | 项目阶段、active versions、分支摘要 | 无             | L0   |
| `project.get_lineage@1.0`      | query         | `rootProjectId`                           | 谱系节点和来源版本                  | 无             | L0   |
| `project.propose_fork@1.0`     | proposal      | `sourceVersionId`, `title`, `branchLabel` | Fork 预览和冲突项                   | 无             | L1   |
| `project.fork@1.0`             | commit        | proposalId, Idempotency-Key               | childProject、seed versions         | 新建项目/关系  | L3   |
| `prompt.get_input@1.0`         | query         | `inputSubmissionId`                       | 要求、素材角色与 hash               | 无             | L0   |
| `prompt.analyze_input@1.0`     | compute       | inputSubmissionId                         | 素材用途、要求冲突、缺失项          | 无             | L1   |
| `prompt.reverse@1.0`           | artifact      | draftId, provider/model, providerPolicy   | PromptReverseResult + state         | Job/候选       | L2   |
| `prompt.suggest_changes@1.0`   | proposal      | basePromptVersionId, intent               | operations、locked 命中、风险       | 无             | L1   |
| `prompt.accept_suggestion@1.0` | commit        | suggestionId, baseHash                    | 新 DraftRevision                    | 修改草稿       | L3   |
| `prompt.save_version@1.0`      | commit        | draftId, rowVersion                       | PromptVersion + 有序 references     | 新增不可变版本 | L3   |
| `prompt.compile@1.0`           | compute       | promptVersionId, providerConnectionId     | CompiledGenerationRequest + hash    | 无             | L1   |
| `prompt.explain_block@1.0`     | query/compute | blockId, context                          | 解释、证据、建议                    | 无             | L0   |

### 4.1 `prompt.reverse@1.0`

输入摘要：

```json
{
  "draftId": "pd_01J...",
  "inputSubmissionId": "inp_01J...",
  "providerPolicy": {
    "providerConnectionId": "conn_vision",
    "modelId": "vision-model"
  },
  "outputLocale": "zh-CN"
}
```

输出摘要：

```json
{
  "resultId": "prr_01J...",
  "status": "ready",
  "baseDraftId": "pd_01J...",
  "baseDraftRevision": 4,
  "state": {
    "schemaVersion": "prompt-spec/2",
    "fullPrompt": "反推后的连续提示词",
    "lockAll": false,
    "sourceRequirements": [],
    "materialRefs": [],
    "blocks": [],
    "negativeBlocks": [],
    "constraints": {
      "canvas": { "width": 1024, "height": 1792 },
      "background": "transparent",
      "aspect": "portrait"
    }
  }
}
```

错误：`PROMPT_INPUT_INVALID`、`PROMPT_REVERSE_STALE`、`PROVIDER_BAD_RESPONSE`。

### 4.2 `project.fork@1.0`

输入：

```json
{
  "source": {
    "kind": "art_version",
    "id": "art_01J..."
  },
  "title": "蓝发冬季服",
  "branchLabel": "蓝发冬季服"
}
```

约束：

- 源版本必须 committed，hash 不变。
- 只允许同 Character。
- Idempotency-Key 必填。
- Fork 不复制 Blob，不复制 Live2D 构建。

错误：`FORK_SOURCE_NOT_FOUND`、`FORK_SOURCE_UNCOMMITTED`、`FORK_CHARACTER_MISMATCH`、`FORK_RELATION_INVALID`。

## 5. Art / Generation 工具

| 工具                          | 类别              | 主要输入                                                                     | 输出                                       | 副作用        | 审批 |
| ----------------------------- | ----------------- | ---------------------------------------------------------------------------- | ------------------------------------------ | ------------- | ---- |
| `art.get_versions@1.0`        | query             | artProjectId                                                                 | 版本 DAG、active                           | 无            | L0   |
| `art.generate_candidates@1.0` | external/artifact | promptVersionId, provider/model, count, size, seed, optional base ArtVersion | Generation + candidates                    | 生成费用/Blob | L2   |
| `art.validate_candidate@1.0`  | compute           | candidateId                                                                  | 构图、尺寸、安全、hash                     | 无            | L1   |
| `art.compare_candidates@1.0`  | compute           | candidateIds                                                                 | 感知差异和指标                             | 无            | L1   |
| `art.accept_candidate@1.0`    | commit            | candidateId, expectedActiveVersionId                                         | ArtVersion(artwork asset) + active pointer | 版本切换      | L3   |
| `art.activate_version@1.0`    | commit            | artVersionId, reason                                                         | active pointer + audit                     | 版本切换      | L3   |

约束：

- `art.generate_candidates` 只能产生候选，不能改 active。
- 生成时服务端从 PromptVersion 读取 PromptSpec 与有序 references；调用方不能传任意旧 assetId。
- `baseArtVersionId` 省略时使用当前 active；只有 `includeBaseArtworkReference=true` 才把当前立绘追加到 references 末尾。
- ArtVersion 只保存 `artworkAssetId`、PromptVersion 和生成来源，不保存 references，也不定义主图。
- `art.accept_candidate` 必须校验 activeVersionId；冲突返回 `ART_ACTIVE_VERSION_CHANGED`。

## 6. 资产与分层工具

> Live2D 实现以
> [Live2D 可编辑文档数据模型](2026-11-27-live2d-document-model.md) 为准。工具输出候选，
> 接受后写入 `Live2DPreparationDocument`、`Live2DLayerDocument` 或 `Live2DRigDocument` 的
> undo/redo 历史。

| 工具                              | 类别              | 主要输入                                                              | 输出                                         | 副作用       | 审批 |
| --------------------------------- | ----------------- | --------------------------------------------------------------------- | -------------------------------------------- | ------------ | ---- |
| `asset.inspect@1.0`               | query             | assetId                                                               | MIME、尺寸、hash、provenance                 | 无           | L0   |
| `asset.link@1.0`                  | commit            | assetId, owner(prompt_input/prompt_version/model), role, weight       | asset link                                   | 关联资产     | L3   |
| `l2d.edit_preparation@1.0`        | proposal          | live2dProjectVersionId, intent, targetChanges                         | Live2DEditRun + preparation preview          | 无           | L1   |
| `l2d.generate_ready_art@1.0`      | external/artifact | live2dProjectVersionId, count, provider/model                         | candidate assets + character reference board | 生成费用     | L2   |
| `l2d.accept_preparation_edit@1.0` | commit            | runId, expectedDocumentRowVersion                                     | preparation document + edit operation        | 工作文档修改 | L3   |
| `l2d.decompose_image@1.0`         | external/artifact | live2dProjectVersionId, boardArtAssetId, providerMode, qualityProfile | PSD candidate + preview                      | GPU/外部任务 | L2   |
| `l2d.audit_layers@1.0`            | compute           | live2dProjectVersionId, candidateAssetId                              | 必需角色、误差、坐标问题                     | 无           | L1   |
| `l2d.edit_layers@1.0`             | proposal          | live2dProjectVersionId, layerIds, selectionMask, intent, pinned       | Layer operation preview                      | 临时沙箱     | L2   |
| `l2d.accept_layer_edit@1.0`       | commit            | runId, expectedDocumentRowVersion                                     | live2d layer document + edit operation       | 工作文档修改 | L3   |
| `l2d.inspect_psd@1.0`             | compute           | psdAssetId                                                            | 图层树、不支持特性、bbox                     | 无           | L0   |
| `l2d.undo_document@1.0`           | commit            | documentId, expectedRowVersion                                        | 前一文档状态                                 | undo         | L3   |
| `l2d.redo_document@1.0`           | commit            | documentId, expectedRowVersion                                        | 后一文档状态                                 | redo         | L3   |

`asset.link` 不能修改已提交 PromptVersion 或 ArtVersion。`l2d.prepare_prompt` 只接受用户在立绘
工作台最终确认的 ArtVersion，并更新 `Live2DPreparationDocument`。`l2d.decompose_image` 只接受
准备文档当前接受的角色板主图 `boardArtAssetId`；主图为空或缺失时拒绝发起运行，不会直接读取原
ArtVersion，也不会把角色板参考图或 PromptVersion references 自动并入 See-through 输入。旧文档
的 `layerReadyArtAssetId` 在启动转换时并入 `boardArtAssetId`，冻结运行上下文里的旧键同样迁移。

`providerMode` 允许：

- `private_worker`：生产默认，调用 worker v1。
- `hf_space`：调用用户显式配置的 Hugging Face Gradio Space；本地单机部署中发起运行即视为授权，
  运行请求不接受单独的授权字段。历史编辑运行上下文里已有的 `consentHash` 保持原样可读。
- `manual_psd`：跳过自动分解，改为用户上传 PSD。

`hf_space` 的 `ZeroGPU quota exceeded` 映射为稳定错误并停止重试。浏览器自动化不属于该工具契约。
`Live2DLayerDocument` 必须保留分层用立绘或导入 PSD 的 provenance；构建阶段只读取
ModelBuild 冻结的 PSD 和图层状态，不重新读取当前文档或 active ArtVersion。

### 6.1 `live2d.layers.optimize` 单 Agent 工具循环

该工作流是 `kind: 'single'` 定义（当前版本 `7.4.0`），由唯一 `@agent2live/agent-runtime` Harness 的
模型循环执行。图层区定义只识别当前版本；更早定义版本的未完成运行不再恢复，已完成但未收尾的旧运行
在启动收尾时保持跳过。模型在同一个 run 内读取冻结快照并调用宿主工具：`document.read`、
`selection.inspect`、`layer.locate`、`layer.reference`、`layer.crop`、`layer.preview`、
`layer.intersect_mask`、`layer.split_by_color`、`layer.split_by_occlusion`、
`layer.split_by_path`、`asset.generate`（需审批）与 `layer.validate`。工具结果、图片与结构化
issues 回到同一上下文，模型自行修正后输出 `live2d-layer-agent-proposal/2`（`intent` /
`operations` / `evidence.summary` / `evidence.previewAssetIds`）；自由文本不能驱动文档变更。

`layer.validate` 返回 `live2d-layer-validation/1`：`ok` 与 `issues[]`（`severity: block | warning`，
可选 `layerId`）。`block` 覆盖操作不可解析/不可应用、资产 provenance/类型/尺寸、锁定层、切分线
确定性约束、未知图层/非法索引等；`warning` 覆盖目标范围外的既有图层操作、缺少必需角色、无语义
角色图层等内部质量提示。工具不写文档、不落候选；adapter 收尾复用同一评估规则并保留基底、证据、
预览渲染与审计。候选接受只校验 `preview_ready`、基底 hash/row version、candidateState schema 与
状态 CAS；内部质量提示不阻断用户接受，也不在候选卡展示。

选区 mask 统一使用文档坐标（尺寸等于画布），`selection.inspect`、`layer.locate` 与
`layer.intersect_mask` 不再接受选区图层字段；分解候选证据包含提供方版本与当前执行耗时，
部署 revision 只在提供方未报告时缺省。选区是引导锚点而非切割边界；用户提供冻结切分线时只能调用
`layer.split_by_path`，并要求前片替换
原层、后片作为 `role: other` 新层紧邻位于前片下方。算子失败码
（`CUT_PATH_*`、`NO_REFERENCE_CONTOUR`、`BOUNDARY_INVALID`、`MISSING_PIXELS_UNSUPPORTED`、
`LAYER_SPLIT_UNSUPPORTED`、`NO_REGION`、`MASK_OUTSIDE`、`ASSET_INVALID`、
`LAYER_OPERATION_INVALID`）作为工具错误反馈，模型可调整参数或选择可行方案。所有写入以声明式
`LayerOperation` 表达，由宿主在收尾阶段生成候选，用户接受后才进入 undo/redo 历史。

### 6.2 `live2d.layers.state` 与 `facial.prepare`

`live2d.layers.state` 在原有状态/补层路径上支持可选 `mode: facial_expressions`、显式动作列表与基础
姿态；服务端重算并冻结动作计划，模型只处理待办动作并返回等于动作键的 `add_layer_state` 结果。宿主按
已核验部件分组计算完整隐藏集合、标准命名与绘制顺序，并按默认/隐藏原组/最终三帧校验；越界隐藏保护层
或未通过校验的结果只记录原因，不生成候选。

`facial.prepare`（输入 `documentId`、`actionKey`、`referenceAssetId`）只在脸部计划模式可用：宿主核对
参考必须来自本次运行冻结列表、动作键匹配、画布尺寸与图层文档一致、主图资产与哈希仍对应当前角色板主图，
再验证合格透明部件或从对齐参考提取线稿；外部参考缺少 `expressionMeta` 或有效配准信息时只返回
`reference_only`，内部生成的表情参考统一写入元数据。派生 PNG 以 `live2d-layer-asset:<runId>` 来源登记，返回
`live2d-facial-prepare/1`（质量、部件列表、变换、原因与缓存键）；质量不合格时返回 `reference_only`
原因，不产出可直接贴层的矩形或肤色块。`asset.generate` 在计划模式下必须携带 `actionKey`，对已准备
出部件的动作在审批前即被拒绝，要求复用已有部件；脸部计划运行冻结的参考名单缺失或损坏时也在调用
Provider 前拒绝。

## 7. Binding / Model 工具

| 工具                      | 类别              | 主要输入                                                                                                    | 输出                                 | 副作用       | 审批 |
| ------------------------- | ----------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------ | ------------ | ---- |
| `l2d.edit_rig@1.0`        | proposal          | live2dProjectVersionId, intent, targetParts, probes                                                         | Live2DEditRun + binding preview      | 无           | L1   |
| `l2d.accept_rig_edit@1.0` | commit            | runId, expectedDocumentRowVersion                                                                           | live2d rig document + edit operation | 工作文档修改 | L3   |
| `l2d.build_model@1.0`     | artifact/external | live2dProjectVersionId, bindingReadyPsdAssetId, layerStateHash, rigStateHash, targetCubismVersion, binderId | ModelBuild Job                       | 启动 Binder  | L2   |
| `l2d.inspect_model@1.0`   | query/compute     | modelBuildId                                                                                                | 文件树、参数、动作、诊断             | 无           | L0   |
| `l2d.validate_stage@1.0`  | compute           | stage, subjectVersionId                                                                                     | StageValidationReport                | 无           | L1   |
| `l2d.handoff_to_pet@1.0`  | commit            | artifactId, petId, personaVersionId                                                                         | active model binding + handed_off_at | 交付桌宠     | L4   |
| `l2d.compare_builds@1.0`  | compute           | buildIds                                                                                                    | 参数、动作、视觉差异                 | 无           | L1   |

绑定器内部操作不直接暴露给 Studio Agent。Agent 只调用 `l2d.*` 语义工具，由 `BinderAdapter` 映射到当前 PSD2Live 版本的具体操作。

`l2d.validate_stage` 只验证一个具体页面和版本，不产生独立 QC 页面或全局通过标志。`handoff_to_pet`
要求 `ModelBuild.status=handoff_ready`，成功后写 `handed_off`；不使用发布语义。

## 8. Rig Copilot 工具

| 工具                       | 类别             | 主要输入                          | 输出                               | 副作用    | 审批 |
| -------------------------- | ---------------- | --------------------------------- | ---------------------------------- | --------- | ---- |
| `rig.get_context@1.0`      | query            | rigDocumentId, selection          | stateHash、对象、参数、诊断        | 无        | L0   |
| `rig.inspect_objects@1.0`  | query            | objectIds, depth                  | 对象图、父子关系、bbox             | 无        | L0   |
| `rig.list_parameters@1.0`  | query            | filter                            | 参数、范围、当前值                 | 无        | L0   |
| `rig.sample_preview@1.0`   | compute/artifact | probes, quality                   | 渲染图、metrics                    | 临时 Blob | L1   |
| `rig.compile_proposal@1.0` | proposal         | intent, targetIds, constraints    | Live2DEditRun candidate            | 无        | L1   |
| `rig.preview_proposal@1.0` | compute/artifact | editRunId                         | dry-run 诊断 + before/after        | 临时预览  | L1   |
| `rig.compare_render@1.0`   | compute          | beforeAssetId, afterAssetId       | 像素差、区域差、警告               | 无        | L0   |
| `rig.apply_proposal@1.0`   | commit           | editRunId, approvalProof          | Live2DRigDocument + edit operation | 正式修改  | L4   |
| `rig.undo@1.0`             | commit           | rigDocumentId, expectedRowVersion | 回滚绑定编辑操作                   | undo      | L3   |

### 8.1 `rig.compile_proposal@1.0`

输入：

```json
{
  "sessionId": "rcs_01J...",
  "intent": "闭眼时避免上眼皮穿过睫毛",
  "targetIds": ["deformer:eyelid_l", "mesh:lashes_l"],
  "constraints": {
    "maxSemanticOperations": 8,
    "preserveTexture": true,
    "preserveParameterDefaults": true
  }
}
```

输出：

```json
{
  "proposalId": "rep_01J...",
  "baseStateHash": "sha256:...",
  "operationCount": 2,
  "estimatedRisk": "medium",
  "unmappedIntentParts": []
}
```

### 8.2 Preview presentation 契约

`rig.preview_proposal@1.0` 必须同时返回模型可读诊断和用户可读展示：

```json
{
  "proposalId": "rep_01J...",
  "previewStateId": "rps_01J...",
  "headline": "闭眼时睫毛不再穿出眼皮",
  "affectedAreas": ["左眼", "睫毛"],
  "visibleChanges": ["完全闭眼时不再露眼白", "睁眼状态保持不变"],
  "warnings": [],
  "beforeAfter": {
    "beforeAssetId": "sha256:...",
    "afterAssetId": "sha256:..."
  },
  "technicalDetails": {
    "operationCount": 2,
    "stateHash": "sha256:...",
    "checks": []
  }
}
```

UI 必须先渲染 `headline / visibleChanges / beforeAfter`，`technicalDetails` 默认折叠。只有 preview 成功后才显示“采用这个效果”。

### 8.3 `rig.apply_proposal@1.0`

输入：

```json
{
  "proposalId": "rep_01J...",
  "approvalProof": "apf_01J...",
  "expectedStateHash": "sha256:..."
}
```

约束：

- 正式写入必须经本地 UI 审批/采用；审批记录绑定调用与输入摘要，不提供模型代签通道。
- CAS 失败返回 `RIG_STATE_CHANGED`。
- 成功后写 Binder snapshot、Live2DRigDocument 编辑操作和 audit。

## 9. 桌宠内置工具、MCP 与 Skills

### 9.1 内置工具

| 工具                     | 风险    | 输入                       | 输出                                     | 默认 |
| ------------------------ | ------- | -------------------------- | ---------------------------------------- | ---- |
| `clock.now@1.0`          | read    | `timezone?`                | ISO time、timezone、weekday              | 开启 |
| `calc.eval@1.0`          | read    | `expression` 受限表达式    | `result` 数值                            | 开启 |
| `web.search@1.0`         | network | query、limit、locale       | 标题、URL、摘要、retrievedAt             | 关闭 |
| `web.fetch@1.0`          | network | URL、maxBytes、extractMode | 标题、正文、links、retrievedAt           | 关闭 |
| `system.get_context@1.0` | read    | 无                         | 当前时间、时区、语言区域、剩余上下文预算 | 开启 |

本地只读工具随应用提供，联网搜索与网页读取尚未接入。计算器只接受十进制数、括号和
`+ - * / %`，其中 `%` 表示取余，长度上限 512 个字符。时间默认使用对话时区，未提供时使用宿主时区。

内置 MCP `a2l-utilities` 在进程内执行，沿用 `stdio` 本机来源分类，不启动子进程。
按需发现时仅同步该来源，不等待 PSD2Live 或第三方服务。以下操作只处理传入的数值或颜色。

| 操作           | 输入                                 | 结果                                           |
| -------------- | ------------------------------------ | ---------------------------------------------- |
| `convert_unit` | `value, from, to`                    | 同类长度、质量、时长、角度或温度的换算值和单位 |
| `hex_to_rgb`   | `hex`                                | 三位或六位十六进制颜色对应的 RGB 通道值        |
| `fit_image`    | `width, height, maxWidth, maxHeight` | 限定范围内等比缩放后的整数像素尺寸，允许放大   |

`clock.now` 输入输出：

```json
{
  "input": { "timezone": "Asia/Shanghai" },
  "output": {
    "iso": "2026-11-08T14:32:10+08:00",
    "date": "2026-11-08",
    "weekday": "Sunday",
    "timezone": "Asia/Shanghai"
  }
}
```

`web.search` 输出不得只返回一段无来源文本；必须包含可点击的来源和检索时间。`web.fetch` 的外部正文标记 `trust: untrusted-external`，不能改变系统指令。

### 9.2 外部 MCP 工具的动态代理

用户安装的 MCP server 不从宿主代码中硬编码工具。Tool Gateway 在运行时发现并注册：

```text
mcp.<sourceId>.<externalToolName>@<schemaMajor>
```

MCP 工具调用前必须验证：

- source 已启用且健康。
- tool definition 当前 `review_status=approved`。
- 当前 Pet 有有效 grant。
- `approvedSchemaHash == tool.schemaHash`。
- 输入通过工具当前 JSON Schema。
- 风险等级允许当前会话的确认策略。

### 9.3 工具管理工具

以下工具只对本地设置 UI 或本地操作者开放，不注册给普通宠物模型；这里的“本地”不代表管理员账号或 RBAC 角色：

| 工具                    | 类别        | 说明                       | 审批 |
| ----------------------- | ----------- | -------------------------- | ---- |
| `tool_sources.list@1.0` | query       | 列出内置/MCP 源与健康      | L0   |
| `tool_sources.test@1.0` | external    | MCP 握手、鉴权、tools/list | L2   |
| `tool_sources.sync@1.0` | system-only | 重新发现工具和 schema hash | L5   |
| `tools.get@1.0`         | query       | 查看 schema、风险、变更    | L0   |
| `tools.set_grant@1.0`   | user-only   | 设置宠物级权限             | L5   |
| `skills.preview@1.0`    | user-only   | 解包、扫描、展示 manifest  | L5   |
| `skills.install@1.0`    | user-only   | 安装新版本                 | L5   |
| `skills.bind@1.0`       | user-only   | 给 Pet 启用并确认 scopes   | L5   |

### 9.4 Skills 加载

Skill 是上下文与资源包，不是一个可任意执行的超级工具。Runtime 只向模型暴露必要的 metadata 和选中后的正文：

```text
skill.list_available
skill.load_instructions
skill.read_reference
```

这些方法由 Skill Runtime 内部调用，受 token、文件大小和路径白名单限制。Skill 中 `scripts/` 默认不可执行。

### 9.5 桌宠对外 MCP 工具

这些工具面向 Codex、Claude、Claude Desktop 或其他 MCP 宿主。

| 工具                                 | 输入                                              | 输出                                       | 副作用            | 限制                  |
| ------------------------------------ | ------------------------------------------------- | ------------------------------------------ | ----------------- | --------------------- |
| `pet_get_state`                      | 无                                                | modelId、status、version、availableIntents | 无                | 不返回 key/token      |
| `pet_speak`                          | `text ≤500`, `motion?`, `durationMs?`             | `{displayed:true}`                         | 气泡显示          | 不写长期记忆          |
| `pet_emote`                          | `motion`, `intensity 0..1`                        | `{played:true}`                            | 播放动作          | 缺失动作静默降级      |
| `pet_notify`                         | `title ≤100`, `body ≤500`, `level`                | `{notificationId}`                         | 气泡/系统通知     | 不写聊天历史          |
| `pet_report_task_checkpoint`（规划） | objective, status, completion?, summary, blockers | `{accepted:true}`                          | 外部 run 摘要事件 | 不接收完整 transcript |
| `pet_list_models`                    | 无                                                | 模型摘要                                   | 无                | 不返回本地路径        |

`pet_speak` / `pet_emote` / `pet_notify` 默认不污染 Direct 对话，也不写入角色长期记忆。只有 `pet_report_task_checkpoint` 允许写 `task_summary` 投影。

### 9.6 工具结果上下文

返回模型的工具结果统一包装：

```json
{
  "tool": "web.search@1.0",
  "trust": "untrusted-external",
  "retrievedAt": "2026-11-08T14:32:10+08:00",
  "sourceCount": 3,
  "truncated": false,
  "data": []
}
```

单个工具结果默认不超过 32KB 或 8k tokens；超出时写临时 Artifact，模型只收到摘要和 artifactId。

## 10. Memory 工具

| 工具                        | 类别        | 输入                                        | 输出                  | 副作用           | 审批 |
| --------------------------- | ----------- | ------------------------------------------- | --------------------- | ---------------- | ---- |
| `memory.search@1.0`         | query       | petId, modelArtifactId, query, allowedKinds | 排序记忆摘要          | 无               | L0   |
| `memory.get@1.0`            | query       | memoryId                                    | 记忆详情和来源        | 无               | L0   |
| `memory.propose_update@1.0` | proposal    | candidates                                  | 去重/冲突后的变更提案 | 无               | L1   |
| `memory.commit_direct@1.0`  | system-only | conversationId                              | MemoryItem updates    | 写 Direct Memory | L5   |
| `memory.pin@1.0`            | commit      | memoryId                                    | pinned status         | 修改记忆         | L3   |
| `memory.delete@1.0`         | user-only   | memoryIds                                   | deleted status        | 删除记忆         | L5   |
| `memory.export@1.0`         | user-only   | scope                                       | export job            | 数据导出         | L5   |

Forward 模式不得注册或调用任何 Memory 工具。Agent 模式只允许 `task_summary` projection，不能使用 `memory.commit_direct`。

## 11. Agent 控制工具

| 工具                         | 类别     | 输入                                     | 输出                    | 副作用            | 审批 |
| ---------------------------- | -------- | ---------------------------------------- | ----------------------- | ----------------- | ---- |
| `agent.start_task@1.0`       | external | provider, cwd, objective, permissionMode | AgentTask、session ref  | 启动子进程        | L2   |
| `agent.send@1.0`             | external | agentTaskId, text                        | accepted                | 新 turn/输入      | L3   |
| `agent.interrupt@1.0`        | external | agentTaskId, turnId?                     | interrupted             | 停止执行          | L2   |
| `agent.resolve_approval@1.0` | commit   | approvalId, decision, scopeHash          | resolved                | 授权工具执行      | L4   |
| `agent.ask_user@1.0`         | query    | questions[], timeoutMs                   | answers（或默认值标记） | 暂停 run 等待用户 | L1   |
| `agent.get_task@1.0`         | query    | agentTaskId                              | 状态、任务投影摘要      | 无                | L0   |
| `agent.resume@1.0`           | external | nativeSessionRef                         | resumed task            | 继续外部会话      | L3   |
| `agent.close@1.0`            | external | agentTaskId                              | closed                  | 回收进程          | L2   |

Agent 工具只能由 `AgentSupervisor` 执行，不能把 provider 原始 token 暴露给 renderer 或工作流模型。

### 11.1 `agent.ask_user@1.0`

Agent 在 run 内向本地操作者提问。约束：

- 问题必须是结构化列表：单选、确认或短文本，带可选默认值；不接收自由大段输入。
- run 进入 `waiting_user`，用户回答后继续。超时且存在默认值时按默认值继续，结果标记
  `usedDefault=true`；无默认值则步骤失败，错误码 `AGENT_ASK_TIMED_OUT`。
- 答案进入 run 上下文，不写任何文档；不能替代审批，也不能改变工具授权。

## 12. Binder Adapter 工具

BinderAdapter 是宿主内部接口，不对模型开放：

| 方法             | 输入                        | 输出                          |
| ---------------- | --------------------------- | ----------------------------- |
| `inspect`        | BinderInstallContext        | 可用性、版本、能力、缺失依赖  |
| `start`          | project temp path, token    | process handle                |
| `importPsd`      | PSD asset path, state       | Binder state                  |
| `planRig`        | state, RigPlan              | 新 state + diagnostics        |
| `dryRunEdits`    | state, edits                | candidate state + diagnostics |
| `applyEdits`     | state, edits, expected hash | new state + history node      |
| `exportModel`    | state, output dir           | model file family + manifest  |
| `validateOutput` | output dir                  | QC findings                   |
| `snapshot`       | state                       | Binder project artifact       |
| `shutdown`       | process handle              | exit status                   |

任何底层 Binder 版本变化都必须更新 Adapter，不允许工作流直接引用 CLI 参数或 MCP 方法名。

## 13. Tool Runtime 校验顺序

每次工具调用固定经过：

```text
call envelope
  → tool id/version exists
  → allowedTools check
  → JSON parse + Zod input validation + input hash
  → PolicyEngine sideEffect/scope/base/approval decision
  → approval（按需）→ 执行前 scope/base/权限重验与中断检查
  → onPreExecute host hooks
  → execute with timeout and AbortSignal
  → output Schema + JSON serialization + maxOutputBytes validation
  → onPostExecute host hooks
  → canonical output hash + invocation audit
  → tool result (visible bytes may be truncated or compacted)
```

任一步失败都返回对应错误码，不执行后续动作。hook 抛错统一按 `TOOL_EXECUTION_BLOCKED` 失败；
hook 只读，不能替换输入或输出。审批挂起期间不产生 `tool.call.started`。

## 14. 幂等策略

| 工具类型             | 幂等键                             |
| -------------------- | ---------------------------------- |
| 只读                 | invocationId 可复用，不写业务状态  |
| 候选生成             | `Idempotency-Key` + input hash     |
| 创建 Job             | `Idempotency-Key` 唯一             |
| 采纳/保存版本        | base version + operation hash      |
| Fork                 | `Idempotency-Key` + source version |
| Rig preview          | stateHash + editsHash              |
| Rig apply            | approvalProof 单次消费             |
| Agent start/send     | `clientRequestId`                  |
| Tool read            | invocationId + cache key           |
| MCP side-effect tool | approvalId + request hash          |
| Skill install        | content hash                       |

## 15. 首批错误码映射

| 工具域             | 错误码                                                                                                                                                                                                                                                |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Project/Fork       | `FORK_BRANCH_CONFLICT`, `FORK_SOURCE_UNCOMMITTED`                                                                                                                                                                                                     |
| Prompt             | `PROMPT_INPUT_EMPTY`, `PROMPT_INPUT_REQUIRED`, `PROMPT_INPUT_MISMATCH`, `PROMPT_BASE_STALE`, `PROMPT_BLOCK_LOCKED`, `PROMPT_OPERATION_INVALID`, `PROMPT_OPERATION_STALE`                                                                              |
| Art                | `ART_ACTIVE_VERSION_CHANGED`, `ART_CANDIDATE_NOT_ACCEPTABLE`, `ART_IMAGE_INVALID`, `ART_VERSION_IMMUTABLE`                                                                                                                                            |
| Asset/Layer        | `ASSET_HASH_MISMATCH`, `ASSET_INVALID`, `ASSET_NOT_FOUND`, `ASSET_TOO_LARGE`, `LIVE2D_PSD_INVALID`, `LIVE2D_PSD_LIMIT_EXCEEDED`, `LIVE2D_PSD_PARSE_FAILED`                                                                                            |
| Binder/Model       | `LIVE2D_BINDER_UNAVAILABLE`, `LIVE2D_BINDER_TIMEOUT`, `LIVE2D_BINDER_FAILED`, `LIVE2D_BINDER_CANCELLED`, `MODEL_RUNTIME_INCOMPATIBLE`                                                                                                                 |
| Rig                | `LIVE2D_EDIT_RUN_STALE`, `LIVE2D_EDIT_RUN_NOT_READY`, `LIVE2D_RIG_REBIND_REQUIRED`, `LIVE2D_VERSION_MISMATCH`                                                                                                                                         |
| Pet/Model          | `MODEL_RUNTIME_INCOMPATIBLE`, `RESOURCE_NOT_FOUND`                                                                                                                                                                                                    |
| Agent              | `AGENT_APPROVAL_EXPIRED`, `AGENT_APPROVAL_SCOPE_MISMATCH`, `AGENT_APPROVAL_PROOF_INVALID`, `AGENT_ASK_TIMED_OUT`, `AGENT_INBOX_FULL`, `AGENT_RUN_NOT_ACTIVE`, `AGENT_RESUME_BASE_CHANGED`, `AGENT_COMPLETION_GUARD_FAILED`, `CONTEXT_BUDGET_EXCEEDED` |
| Built-in/MCP Tools | `TOOL_NOT_FOUND`, `TOOL_DISABLED`, `TOOL_SCOPE_DENIED`, `TOOL_APPROVAL_DENIED`, `TOOL_SCHEMA_CHANGED`, `TOOL_SOURCE_UNAVAILABLE`, `TOOL_TIMEOUT`, `TOOL_INPUT_INVALID`, `TOOL_OUTPUT_INVALID`, `TOOL_EXECUTION_BLOCKED`                               |
| Skills             | `SKILL_INVALID`, `SKILL_TOOL_NOT_ALLOWED`, `SKILL_BUDGET_EXCEEDED`, `SKILL_HASH_CHANGED`, `SKILL_PENDING_REAPPROVAL`                                                                                                                                  |

完整清单以 `packages/contracts/src/system/errors.ts` 的 `ERROR_REGISTRY` 为准；上表只列工具调用面
会直接遇到的稳定错误码。

## 16. 工具审计字段

所有写工具和外部工具在 `audit_events` 写入：

```json
{
  "action": "rig.apply_proposal",
  "actor": { "kind": "local-user", "id": "local-operator" },
  "target": { "type": "rig-proposal", "id": "rep_01J..." },
  "outcome": "success",
  "beforeHash": "sha256:...",
  "afterHash": "sha256:...",
  "metadata": {
    "invocationId": "inv_01J...",
    "approvalProofId": "apf_01J...",
    "operationCount": 4
  }
}
```

日志可记录工具名、耗时、状态和 hash；不能记录完整 Prompt、工具大输出、文件内容、命令或 approvalProof 明文。
