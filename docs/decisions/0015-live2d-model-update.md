# ADR 0015: Live2D 模型按来源立绘线绑定并在桌宠端显式更新

状态：已接受

日期：2026-12-19

## 背景

此前桌宠绑定 `model_artifacts`，即某一次 `ModelBuild` 的产物。同一条来源立绘线每次重新构建都会生成新的 `ModelArtifact`，创建桌宠时按构建列出多个可选项，语义上等同于给 live2d 模型引入了版本；同一模型线重建后，已有桌宠也无法更新到新产物，只能再创建一个桌宠。产品实际只需要区分不同风格来源立绘产生的不同模型：同一来源立绘线产生的模型只算一个产品。

## 决策

1. **模型身份是来源立绘线**：`Live2DProjectVersion`（固定一张来源 `ArtVersion`）就是一个 live2d 模型；不同来源立绘产生的新线才是不同模型。外部导入模型各自作为单产物模型（`import`）。同一线的多次 `ModelBuild` 都是该模型的产物，不构成版本。
2. **桌宠绑定模型线与当前生效产物**：`pets` 保存 `model_type`（`live2d`/`import`）+ `model_id`（`Live2DProjectVersion` ID 或 `petModelImport` ID）以及 `active_model_id`（当前生效产物）。`runtime_bindings`、`memory_spaces`、`persona_versions` 以 `(model_type, model_id)` 归属；模型更新只切换生效产物，不更换桌宠、人格、记忆空间、窗口配置与聊天记录。
3. **最新已交付产物由完成时间决定**：新增 `model_builds.completed_at`，标记 `handoff_ready`（完成）时写入。模型的最新已交付产物是该线 `handoff_ready` 构建中 `completed_at` 最新者的 `ModelArtifact`。已交付（`handed_off`）的线允许继续重新构建并再次完成。
4. **更新可检测但不自动生效**：`PetRuntimeDto.updateAvailable` 表示最新已交付产物与桌宠当前生效产物不同。运行中的桌宠不会自动切换；Studio 桌宠详情页右上角在存在更新时显示「更新」按钮。
5. **更新通过 launch 保证可回滚**：`POST /api/v1/pets/:id/update` 对未启用桌宠直接切换生效产物；对已启用桌宠在 `pet_launches` 创建 `kind='update'` 的短 TTL launch（记录 `from_artifact_id` 与 `to_artifact_id`）。模型加载成功且 `idleReady`、目标摘要匹配、桌宠仍启用、当前产物仍为基线产物时才原子切换生效产物并写入 `pet.model.updated` 事件；失败保留旧产物并结束本次更新。
6. **事件驱动界面刷新**：`live2d.model_build.handoff_ready` 触发 Studio 桌宠查询失效；`pet.model.updated` 触发桌宠与 Studio 刷新。

## 备选方案

- **保留按构建/产物绑定**：每次重建都视为新模型版本，桌宠只能通过新建或替换桌宠更新，不符合同一条线一个产品的语义。
- **模型更新自动生效**：新产物完成后直接切换正在运行的桌宠模型，用户无法决定何时更新，且加载失败会打断当前角色。
- **新建独立模型或版本表**：为每条线引入代理模型 ID 并回填，增加一层映射与迁移复杂度；现有实体 ID 已全局唯一，直接以 `(model_type, model_id)` 归属即可。

## 后果

- 桌宠创建列表按模型线去重；同一模型线反复构建只影响更新状态，不再产生多个模型条目或新桌宠。
- 桌宠更新保持人格、记忆、窗口与聊天连续；跨模型线切换仍需通过新建或替换桌宠完成。
- `pet_launches` 增加 `kind/from_artifact_id/to_artifact_id`，提交逻辑按用途分支；模型产物仍是不可变快照，回滚只需保留旧产物。
- 绑定页不再把重新构建描述为生成新的模型版本。

## 关联

- 架构文档：[桌宠实现技术设计](../architecture/2026-12-13-desktop-pet-implementation-design.md)、[Live2D 可编辑文档数据模型](../architecture/2026-11-27-live2d-document-model.md)
- 相关 ADR：[ADR 0007](./0007-live2d-project-versions.md)、[ADR 0008](./0008-live2d-editable-documents.md)
