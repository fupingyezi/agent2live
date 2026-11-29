# ADR 0008: Live2D editable documents and operation history

状态：已接受

日期：2026-11-27

## 背景

立绘准备、图层编辑和绑定编辑都会发生大量高频修改。若每次手工修改、增删图层或 AI 优化都产生
独立版本，数据对象和用户需要理解的版本数量会迅速膨胀。用户真正需要的是：

- 在同一 Live2DProjectVersion 内持续编辑。
- AI 修改前能看到前后对比。
- 接受后可以撤销和重做。
- 生成的模型仍然能够长期运行和追溯。

## 决策

每个 Live2DProjectVersion 最多拥有三个可编辑文档：

- `Live2DPreparationDocument`：来源立绘引用、准备提示词规格、制作目标、分层用立绘和角色设定板。
- `Live2DLayerDocument`：当前图层树、像素与蒙版引用、合成 PSD、选区和工作状态。
- `Live2DRigDocument`：绑定参数、网格、变形、物理和 PSD2Live 工程状态。

三个文档分别保存当前状态、`row_version` 和内容 hash，并使用 CAS 更新。它们不是用户可见的独立
版本，不因每次编辑创建新对象。

### 编辑与 AI 修改

- 手工增删、排序、重命名、选区、像素修改和参数修改都记录为编辑操作。
- AI 返回的修改先进入 `Live2DEditRun`，保存基线、候选操作、前后资产、差异和校验证据。
- 用户接受 AI 候选后，将其操作写入当前文档的编辑历史。
- 手工编辑和已接受的 AI 操作都进入同一 undo/redo 历史。
- undo/redo 按操作顺序管理；执行新的编辑后清空 redo 分支。
- 每个文档持久化最近 50 条编辑操作；超过上限时淘汰最旧操作，undo/redo 不再作用于已淘汰范围。
- AI 不能直接覆盖当前文档，必须先产生可查看的候选。

### 绑定随图层变化

- `Live2DRigDocument` 记录其所依赖的 `Live2DLayerDocument` revision 和内容 hash。
- 图层文档改变后，当前绑定文档标记为需要重新绑定；不创建新的 RigPlanVersion。
- 用户重新完成绑定后继续使用同一个 `Live2DRigDocument`，其 AI 修改同样支持 undo/redo。

### 模型历史

`ModelBuild` 在创建时冻结本次构建所需的完整输入，包括 BindingReadyPsd、图层结构、Rig 数据、
画布映射、Binder 版本和构建配置。模型历史由 `ModelBuild` 与 `ModelArtifact` 承担，不依赖可编辑
文档的历史版本。

旧模型始终可运行；之后继续修改文档不会改变旧构建使用的输入快照。

## 不采用

- 不创建 `Live2DPreparationPromptVersion`、`Live2DReadyArtVersion`、`LayerSpecVersion` 或
  `RigPlanVersion`。
- 不要求用户主动保存图层检查点才能切换 AI 候选。
- 不把 undo/redo 历史作为用户可见版本列表。

## 后果

- 用户只看到来源立绘版本、Live2DProjectVersion 和生成的模型历史。
- 操作历史持久化；每个文档保留最近 50 条可撤销操作。
- 不提供恢复任意旧半成品图层现场的能力。若未来需要“命名检查点”，应作为显式、低频操作追加，
  不恢复每次编辑自动升版本的机制。
- 当前数据模型中的 PreparationPrompt/ReadyArt/LayerSpec/RigPlan 版本表在实现前删除并改写。
