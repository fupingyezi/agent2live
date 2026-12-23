# Live2D 可编辑文档数据模型

> 状态：当前方案。取代 `2026-11-08-data-model.md` 第 7 节中的
> PreparationPromptVersion、ReadyArtVersion、LayerSpecVersion、RigPlanVersion 及相关 head 设计。
> 版本来源与历史分支决策见 ADR 0007；编辑和 undo/redo 决策见 ADR 0008。
> 日期：2026-11-27

## 1. 层级

```text
ArtProject
└── Live2DProject
    └── Live2DProjectVersion
        ├── Live2DPreparationDocument
        ├── Live2DLayerDocument
        ├── Live2DRigDocument
        ├── Live2DEditRun
        ├── Live2DEditOperation
        ├── ModelBuild
        └── ModelArtifact
```

- `Live2DProject` 是稳定生产项目。
- `Live2DProjectVersion` 固定一张来源 ArtVersion，并保存自己的历史编辑状态。
- 三个编辑文档每个最多一条，按 `(live2d_project_version_id, kind)` 唯一。
- `ModelBuild` 是不可变构建快照，`ModelArtifact` 是可运行模型产物。

所有会调用 AI Provider 或受控 AI 工具的流程都通过唯一共享包
`@agent2live/agent-runtime`。Live2D 只注册 `live2d.preparation.*`、`live2d.layers.*` 和
`live2d.rig.*` AgentDefinition；`Live2DEditRun` 是业务层对 Agent proposal 的审批记录，不是第二套
Agent 运行循环。

## 2. `live2d_project_versions`

| 字段                       | 类型      | 必填 | 约束                       | 说明                      |
| -------------------------- | --------- | ---- | -------------------------- | ------------------------- |
| `id`                       | TEXT      | 是   | PK                         | 项目版本                  |
| `live2d_project_id`        | TEXT      | 是   | FK live2d_projects         | 所属稳定项目              |
| `parent_version_id`        | TEXT NULL | 否   | FK live2d_project_versions | 分支来源                  |
| `source_art_version_id`    | TEXT      | 是   | FK art_versions            | 固定来源立绘              |
| `version_number`           | INTEGER   | 是   | ≥1                         | 项目内唯一                |
| `stage`                    | TEXT      | 是   | enum                       | 当前制作阶段              |
| `created_at`, `updated_at` | INTEGER   | 是   |                            |                           |
| `row_version`              | INTEGER   | 是   | ≥1                         | 当前 Live2DProjectVersion |

`live2d_project_id`、`parent_version_id`、`source_art_version_id`、`version_number` 和
`created_at` 创建后不可修改。来源 ArtVersion 必须属于 Live2DProject 所在的 ArtProject。

阶段固定为
`preparation, layers, psd, rig, handoff_ready, handed_off`。前向逐阶段推进；允许为修正问题
回退到较早阶段，已交付版本也可回退后重新构建并再次交付。

## 3. `live2d_documents`

| 字段                        | 类型    | 必填 | 约束                       | 说明                      |
| --------------------------- | ------- | ---- | -------------------------- | ------------------------- |
| `id`                        | TEXT    | 是   | PK                         | 编辑文档                  |
| `live2d_project_version_id` | TEXT    | 是   | FK live2d_project_versions | 所属 Live2DProjectVersion |
| `kind`                      | TEXT    | 是   | enum                       | `preparation/layers/rig`  |
| `state_json`                | TEXT    | 是   | JSON                       | 当前文档状态              |
| `content_hash`              | TEXT    | 是   | 64 hex                     | 当前状态的 canonical hash |
| `created_at`, `updated_at`  | INTEGER | 是   |                            |                           |
| `row_version`               | INTEGER | 是   | ≥1                         | CAS 与 undo/redo 基线     |

唯一约束：`UNIQUE(live2d_project_version_id, kind)`。

### 3.1 `Live2DPreparationDocument`

`kind='preparation'`，状态至少包含：

- 来源 ArtVersion 与来源 PromptVersion。
- 准备提示词规格和制作目标。
- 当前角色板主图资产 `boardArtAssetId`；分层输入只读取该字段，空值或缺失按缺素材处理并禁止发起分层。
  旧文档的 `layerReadyArtAssetId` 在启动转换时并入 `boardArtAssetId`：两键冲突时保留当前有效主图
  （资产缺失时退回另一有效键并记录冲突），引用不存在的资产保持原记录；撤销记录、候选状态与冻结
  运行上下文按同一映射迁移并重算哈希，素材归属与哈希校验不变。
- 当前角色板参考图 `boardReferenceAssets`：已接受主视图之外的只读参考资产列表，每项包含
  `assetId`、`role`（`expression/palette/detail/occlusion/view`）、`label` 与可选 `expressionKey`。
  主视图仍由 `boardArtAssetId` 承载，参考图只供状态/补层 Agent 只读查看与裁剪，不进入自动分层输入。
  表情参考可带可选 `expressionMeta`（版本 `board-expression-reference/1`）：动作键、主图资产与内容
  哈希、原画布尺寸、裁切与变换、蒙版资产、透明部件资产和质检结论。内部生成的表情参考统一写入元数据；
  外部参考可缺省元数据或配准信息，只能作为视觉参考，缺少有效配准信息的参考不参与动作对齐。
  角色板生成结果始终显式写入参考列表（可为空数组），缺少该字段的历史记录按空列表读取。
- 主图内容哈希 `boardArtContentHash` 与可选 `boardExpressionFailures`：单张表情参考生成失败时保留
  主图与成功项，逐项记录动作键、中文名与原因；单项重试绑定当前主图哈希并只合并指定动作。
- 角色板提示词、目标要求、生成计数与就绪标记。
- AI 候选及操作历史引用。

准备提示词和角色设定板不再各自生成版本；用户修改、AI 候选和撤销都在该文档内完成。See-through
运行请求只携带提供方选择与分解参数，冻结上下文记录 `boardArtAssetId`，不再接受 `consentHash` 字段；
既有候选与运行上下文中的历史字段保持原样可读。

### 3.2 `Live2DLayerDocument`

`kind='layers'`，状态至少包含：

- 当前图层树、layer role、可见性、锁定、顺序、透明度和混合模式。
- 每层原生像素资产与 preview asset 引用、选区 mask、当前合成 PSD。像素资产按图层包围盒尺寸
  保存，画布按原生分辨率合成；preview 只承担缩略图职责，其坐标空间由文档级 `previewSpace`
  显式记录（`layer` 按图层包围盒、`document` 覆盖整篇文档；缺省按 `document` 解析，不能对整篇
  文档预览再叠加图层原点）。新导入文档显式写入坐标空间。
- 选区 mask 统一使用文档坐标（尺寸等于画布）；旧局部 mask 在启动时按冻结图层原点一次性偏移
  转换并清空局部层标记，缺少可靠定位时清空选区要求重新选择。
- 本页验收、缺失层和改动区域。
- AI 候选及操作历史引用。
- 已确认的 `layerStates` 列表：每个状态记录 `id`、`label`、展示层 `showLayerIds`、隐藏的基础层
  `hideLayerIds`、来源 `source`（`auto/agent/manual`）与产生它的 `editRunId`。中性态不写入列表，
  由工作台固定提供；读取时缺省按空列表解析，新文档显式初始化为空列表。
- 图层条目可带 `source`：`layer_state` 表示表情/口型状态专用层（默认隐藏，只能通过状态定义显示）；
  `missing_layer` 表示补齐的缺失或被遮挡基础层（正常可见，按锚点插回图层栈）。状态切换只解析有效
  可见性用于预览，不修改条目 `visible`。所有图层（基础层、补层、表情层）都保留在文档、PSD 合成与
  构建快照中。
- 脸部表情工作台不修改上述文档结构：逐项结果保存在 `live2d_facial_expression_results`（按
  `(agent_run_id, action_key)` 唯一，记录计划版本、来源、状态、阶段、原因、可重试性、候选关联、
  素材来源、证据与依赖指纹），用户确认的部件分组保存在 `live2d_facial_part_groups`（按文档唯一，
  保存基础图层指纹与行版本，基础层结构变化后旧确认失效）。表情候选继续以 `add_layer` 与
  `add_layer_state` 表达，派生隐藏集合、插入锚点、标准图层名和分组版本由宿主计算并写入候选上下文。

### 3.3 `Live2DRigDocument`

`kind='rig'`，状态至少包含：

- 参数、网格、deformer、物理和动作配置。
- PSD2Live 工程状态资产。
- 所依赖的 `Live2DLayerDocument` content hash。
- AI 优化候选和操作历史引用。

图层文档 hash 与绑定文档记录值不同时，绑定文档标记为需要重新绑定。重新绑定不会创建
`RigPlanVersion`，而是更新同一个 `Live2DRigDocument`。只保存依赖字段的旧绑定文档由启动时一次性
转换补全为当前 schema 的完整文档，保留文档 id、行版本与有效依赖 hash；正常读取路径只接受当前
schema，损坏文档仍按内部错误拒绝。

## 4. `live2d_edit_operations`

| 字段                 | 类型         | 必填 | 约束                | 说明                       |
| -------------------- | ------------ | ---- | ------------------- | -------------------------- |
| `id`                 | TEXT         | 是   | PK                  | 编辑操作                   |
| `document_id`        | TEXT         | 是   | FK live2d_documents | 作用文档                   |
| `sequence`           | INTEGER      | 是   | ≥1                  | 文档内顺序                 |
| `before_state_json`  | TEXT         | 是   | JSON                | 编辑前文档状态             |
| `after_state_json`   | TEXT         | 是   | JSON                | 编辑后文档状态             |
| `before_hash`        | TEXT         | 是   | 64 hex              | 编辑前内容 hash            |
| `after_hash`         | TEXT         | 是   | 64 hex              | 编辑后内容 hash            |
| `source`             | TEXT         | 是   | enum                | `manual/ai`                |
| `edit_run_id`        | TEXT NULL    | 否   | FK live2d_edit_runs | 来自 AI 时引用候选         |
| `result_row_version` | INTEGER      | 是   | ≥1                  | 应用后的文档 revision      |
| `status`             | TEXT         | 是   | enum                | `applied/undone/discarded` |
| `created_at`         | INTEGER      | 是   |                     |                            |
| `undone_at`          | INTEGER NULL | 否   |                     | 非空表示当前处于撤销状态   |

手工编辑和已接受的 AI 编辑进入同一条操作链。undo/redo 只移动操作状态并更新文档，不产生用户可见
版本。undo 恢复 `before_state_json`，redo 恢复 `after_state_json`。新操作写入后，尚未重做的
后续操作状态改为 `discarded`。

每个 `live2d_documents` 持久化最近 50 条 `live2d_edit_operations`。写入第 51 条时淘汰最旧操作，
undo/redo 不再作用于已淘汰范围。

## 5. `live2d_edit_runs`

| 字段                        | 类型         | 必填 | 约束                | 说明                                           |
| --------------------------- | ------------ | ---- | ------------------- | ---------------------------------------------- |
| `id`                        | TEXT         | 是   | PK                  | AI 修改运行                                    |
| `agent_run_id`              | TEXT         | 是   | FK agent_runs       | 共享 AgentHarness 的源运行                     |
| `result_id`                 | TEXT         | 是   | 默认 `default`      | 同一运行内子任务结果 ID；传统候选为 `default`  |
| `document_id`               | TEXT         | 是   | FK live2d_documents | 作用文档                                       |
| `base_row_version`          | INTEGER      | 是   | ≥1                  | 请求时文档 revision                            |
| `base_content_hash`         | TEXT         | 是   | 64 hex              | 防止过期候选被应用                             |
| `intent`                    | TEXT         | 是   | 1..4000             | 用户目标                                       |
| `proposal_schema`           | TEXT         | 是   |                     | 领域 proposal schema                           |
| `proposal_hash`             | TEXT         | 是   | 64 hex              | proposal canonical hash                        |
| `context_json`              | TEXT         | 是   | JSON                | 选区、相关层、约束和证据                       |
| `candidate_state_json`      | TEXT NULL    | 否   | JSON                | 整份文档候选应写入的状态                       |
| `candidate_operations_json` | TEXT NULL    | 否   | JSON                | 补层候选的增量 `LayerOperation[]`              |
| `before_asset_ids_json`     | TEXT         | 是   | JSON                | 前后对比资产                                   |
| `after_asset_ids_json`      | TEXT         | 是   | JSON                | 前后对比资产                                   |
| `evidence_json`             | TEXT         | 是   | JSON                | 校验、差异和错误摘要                           |
| `status`                    | TEXT         | 是   | enum                | `preview_ready/accepted/rejected/stale/failed` |
| `created_at`                | INTEGER      | 是   |                     |                                                |
| `finished_at`               | INTEGER NULL | 否   |                     | 结束时间                                       |

`UNIQUE(agent_run_id, result_id)`：传统定义（分解、PSD 导入、图层优化、绑定优化等）一个运行产生
一条 `result_id='default'` 候选；`live2d.layers.state` 一次运行可把 `results[]` 拆成多条独立候选
（不同 `result_id`）。失败的子任务（`status='failed'`）不记录候选也不进入文档，界面不显示；
校验或预览不通过的子任务同样只保留在 Agent 运行输出中，不影响同一运行内其他结果。

候选有两种形态：

- 整份文档候选：使用 `candidate_state_json`，接受时要求 `base_row_version` 与 `base_content_hash`
  仍匹配当前文档（现有分解、图层优化等行为）。
- 增量操作候选：补层候选使用 `candidate_operations_json` 保存 `add_layer` / `add_layer_state` 等
  操作，不固化整份文档。接受时先校验当前文档可应用这些操作，再原子合并写入并记录 `source='ai'`
  编辑操作；若操作引用的图层/状态或锚点冲突则转 `stale`。同一运行产出的闭眼、张嘴、后发等候选
  相互独立，接受一个不会使其他候选过期。

PSD 导入是确定性的本地转换：导入运行在工具执行时直接写入一条 `source='manual'` 的图层文档编辑，
不产生 `live2d_edit_runs` 行。`edit_run` 只承载需要人工审查的 AI 产出（See-through、图层助手、
图层状态补层）。

接受 AI 候选时必须验证：

- 文档属于当前 `Live2DProjectVersion`。
- 候选没有被拒绝或标记为 stale。
- 整份文档候选的 `base_row_version` 与 `base_content_hash` 仍匹配当前文档；增量操作候选在当前文档上
  可应用。
- 用户已明确选择该候选。
- 脸部表情候选额外核对依赖指纹：画布、非状态层的顺序与像素/预览内容标识、包围盒、可见性、透明度、
  混合、锁定及分组版本；忽略无关新增状态专用层，同时检查动作键冲突、锚点与素材有效性。依赖变化时
  候选在列表与接受时都判为过期。

AI 不会直接修改 `live2d_documents`。接受后由宿主生成一个 `source='ai'` 编辑操作，立即支持
undo/redo；操作反向引用 `edit_run_id`，运行记录不反向指向操作，避免循环外键。

## 6. `model_builds`

| 字段                         | 类型         | 必填 | 约束                       | 说明                                                                     |
| ---------------------------- | ------------ | ---- | -------------------------- | ------------------------------------------------------------------------ |
| `id`                         | TEXT         | 是   | PK                         | 构建                                                                     |
| `live2d_project_version_id`  | TEXT         | 是   | FK live2d_project_versions | 所属 Live2DProjectVersion                                                |
| `source_kind`                | TEXT         | 是   | enum                       | `binder/external_import`                                                 |
| `binding_ready_psd_asset_id` | TEXT NULL    | 否   | 图层导入资产引用           | `source_kind='binder'` 时必填；不直接 FK assets                          |
| `preparation_document_hash`  | TEXT         | 是   | 64 hex                     | 冻结时的准备文档 hash                                                    |
| `layer_state_json`           | TEXT         | 是   | JSON                       | 冻结的图层结构与画布映射                                                 |
| `rig_state_json`             | TEXT         | 是   | JSON                       | 冻结的绑定状态                                                           |
| `canvas_transform_json`      | TEXT         | 是   | JSON                       | 冻结的画布转换                                                           |
| `input_manifest_json`        | TEXT         | 是   | JSON                       | 三个文档 hash、资产引用、版本和能力配置                                  |
| `input_hash`                 | TEXT         | 是   | 64 hex                     | 完整输入 canonical hash                                                  |
| `model_manifest_hash`        | TEXT NULL    | 否   | 64 hex                     | `source_kind='external_import'` 时必填                                   |
| `binder_version`             | TEXT         | 是   |                            | Binder 版本                                                              |
| `status`                     | TEXT         | 是   | enum                       | `queued/running/validation_pending/handoff_ready/failed/unknown_outcome` |
| `stage_validation_json`      | TEXT         | 是   | JSON                       | 本页验收                                                                 |
| `job_id`                     | TEXT         | 是   | FK jobs                    | 构建任务                                                                 |
| `row_version`                | INTEGER      | 是   | ≥1                         | 乐观并发                                                                 |
| `created_at`                 | INTEGER      | 是   |                            |                                                                          |
| `finished_at`                | INTEGER NULL | 否   |                            |                                                                          |
| `completed_at`               | INTEGER NULL | 否   |                            | 标记 `handoff_ready` 的时间；同线最新已交付产物按此排序                  |

`ModelBuild` 一旦创建，冻结字段不可修改。它是旧模型可复现的唯一依据，不依赖当前可编辑文档。
绑定构建与预览以冻结的 `layer_state_json` 中的图层顺序、属性和原生像素资产重新合成 PSD 后交给
PSD2Live；旧图层文档缺少原生像素时按冻结图层几何从 `binding_ready_psd_asset_id` 的 PSD 元数据
重建像素（旧解析器元数据在构建前重解析），后续图层编辑一并进入合成；几何或来源无法对应时阻止
构建并保留原项目，不再静默回退原始 PSD。

同一 `Live2DProjectVersion`（来源立绘线）下的多个 `ModelBuild` 属于同一个 Live2D 模型产品，
不构成模型版本；`handoff_ready` 只表示该构建成为当前产品的可交付产物，新完成的构建会让已绑定
桌宠出现更新提示，由用户在桌宠端显式更新。

## 7. 删除的版本对象

以下表不再创建：

- `live2d_preparation_prompt_versions`
- `live2d_ready_art_versions`
- `layer_spec_versions`
- `rig_plan_versions`
- `layer_rig_plan_heads`
- `semantic_patch_candidates`
- `layer_canvas_sessions`
- `layer_edit_runs`
- `rig_copilot_sessions`
- `rig_copilot_messages`
- `rig_edit_proposals`
- `rig_preview_renders`

其中仍需要保留的 AI 分析、前后对比、问答摘要和预览资产，统一由 `live2d_edit_runs` 及其上下文、
候选和证据承载。

## 8. 事务边界

| 操作            | 同一事务                                                             |
| --------------- | -------------------------------------------------------------------- |
| 手工编辑文档    | document state + content hash + row version + edit operation + audit |
| 接受 AI 候选    | run status + operation + document state + row version + audit        |
| undo/redo       | document state + operation status + row version + audit              |
| 图层改变        | layer document + 绑定需重做标记 + audit                              |
| 保存绑定        | rig document + layer dependency hash + row version + audit           |
| 创建 ModelBuild | 冻结 PSD/layer state/rig state/input manifest + Job + audit          |
| 交付模型        | ModelArtifact + 桌宠绑定 + handoff audit                             |
