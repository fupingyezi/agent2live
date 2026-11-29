# ADR 0007: Live2D project versions

状态：已接受

日期：2026-11-27

## 背景

一个 ArtProject 会保存多个 ArtVersion。Live2D 制作链路中的准备提示词、分层用立绘、图层方案、
绑定方案和模型构建都依赖一张确定的来源立绘。如果把这些内容直接挂在稳定的 Live2DProject 上，
切换 ArtVersion 时只能覆盖当前状态或把整条下游标记为 stale，既不能可靠保留旧制作结果，也无法
清楚表达新旧链路之间的关系。

## 决策

- `Live2DProject` 表示稳定的 Live2D 生产项目。它属于一个 ArtProject，保存项目身份和当前活动的
  `Live2DProjectVersion`。
- `Live2DProjectVersion` 表示一条以确定 `ArtVersion` 为输入的不可变来源分支。它记录
  `live2d_project_id`、`parent_version_id`、`source_art_version_id`、`version_number` 和阶段。
- 每个 Live2DProjectVersion 包含一个可编辑的 Live2DPreparationDocument、
  Live2DLayerDocument 和 Live2DRigDocument，以及多个不可变 ModelBuild。编辑过程和 undo/redo
  按 ADR 0008 管理，不产生 PreparationPrompt、ReadyArt、LayerSpec 或 RigPlan 版本。
- Live2DRigDocument 强依赖 Live2DLayerDocument。图层文档改变后，绑定文档标记为需要重新绑定；
  不跨 Live2DProjectVersion 复用绑定数据。
- 用户选择与当前 Live2DProjectVersion 不同的 ArtVersion 时，系统必须询问用户是否创建新的
  Live2DProjectVersion。用户取消时，当前项目版本、指针和下游数据保持不变。
- 用户确认创建时，新 Live2DProjectVersion 固定所选 ArtVersion，并以用户当前查看的版本作为父版本。
  创建成功后，Live2DProject 的活动版本指针切换至新 Live2DProjectVersion；旧
  Live2DProjectVersion 完整保留。
- 如果所选 ArtVersion 已有 Live2DProjectVersion，界面优先提供打开已有版本，同时允许用户在明确知晓
  会形成新分支时再创建版本。
- 切换来源立绘不会使旧 Live2DProjectVersion stale。旧 Live2DProjectVersion 是独立历史分支，用户可以重新
  打开、查看自己的三个编辑文档、ModelBuild 和 ModelArtifact。

## 数据关系

```text
ArtProject
  -> ArtVersion
  -> Live2DProject
       -> Live2DProjectVersion
            -> Live2DPreparationDocument
            -> Live2DLayerDocument
            -> Live2DRigDocument
            -> Live2DEditRun / edit history
            -> ModelBuild
            -> ModelArtifact
```

Live2DProjectVersion 的来源 ArtVersion、项目归属、父版本和版本号创建后不可修改。三个编辑文档
归属于 Live2DProjectVersion。旧 Live2DProjectVersion 被重新打开时仍恢复自己的文档、编辑历史和
模型构建，而不是读取 Live2DProject 上另一套工作状态。

## 后果

- 旧版查询使用 `live2d_project_versions.live2d_project_id` 和历史版本列表，不依赖当前 ArtProject
  的 active ArtVersion。
- 来源 ArtVersion 切换不再产生 `source_art_changed` 项目级 stale。`stale` 只用于同一
  Live2DProjectVersion 内确实失效的 AI 候选或运行结果。
- 旧库不需要兼容迁移。当前开发数据从本决策生效前的快照重建。
- Phase 2 实施计划必须按本模型重写项目创建、历史导航、三个编辑文档、undo/redo、构建快照和
  E2E 验收，不能继续使用 `live2d_projects.base_art_version_id` 作为来源快照。
