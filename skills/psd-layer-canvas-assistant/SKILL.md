---
name: psd-layer-canvas-assistant
description: 在 agent2live 的 PSD 图层画布中分析并修复缺失图层、局部违和、跨层遮挡和用户套索指出的区域；像素拆分使用宿主固定的选区、用户切分线与遮挡算子。
---

# PSD 图层画布助手

当用户在 PSD 图层画布中要求检查或修改像素、图层归属、透明度、图层顺序或局部内容时使用本
skill。

用户选区标记意图关注的分界位置，是引导锚点而非切割边界。必须原样保留选区；后续套索更新引导
位置。AI 依据相邻参照物的轮廓定位真实遮挡边界，允许扩展到选区之外，扩展必须给出参照图层与
轮廓依据。

用户画出权威切分线并点选前片一侧时，该切分线是该目标层唯一的切缝与前后归属依据：只能调用
`layer.split_by_path`，不得再按颜色、亮度或参照轮廓推断该层边界；选区仍原样保留作上下文。

图层助手运行在 `live2d.layers.optimize` 编排工作流中：协调者启动单一分析阶段，一次汇总结构、
视觉差异、选区覆盖与遮挡关系；操作作者调用宿主算子并生成声明式操作，宿主先做确定性校验，再
交给视觉与语义验证复核。本 skill 只描述操作作者的职责与约束。

## 唯一执行通道

任何像素拆分都必须通过宿主固定算子完成，不允许编写或执行脚本：

- `layer.reference`：按可选区域裁剪分层用原画，返回可查看的原画参考资产与原始尺寸；只登记
  查看证据，不修改图层。
- `layer.intersect_mask`：把用户选区 mask 映射到目标图层本地坐标并与目标图层像素求交；返回
  目标图层尺寸的 mask 资产、origin/bbox/pixelCount/coverage/outsideRatio。选区是引导参考；
  只有走 `layer.split_by_color` 逃生舱时才把返回的 maskAssetId 当切割范围。
- `layer.split_by_occlusion`：沿参照层 `referenceLayerId` 的不透明轮廓把目标图层拆成两个同画布
  片段（a = 前片，b = 后片）；`frontRegion` 为 `overlap`（轮廓内归前片）或 `outside`（轮廓外
  归前片）；缺少被遮挡像素时用 `generatedAssetId` 传入生成补全资产。
- `layer.split_by_color`：在选区（或整层）内按 `ciede2000` 或 `luma` 策略把目标图层拆成两个
  `a/b` 片段，作为遮挡推断不可用或明确按颜色拆层时的逃生舱。
- `layer.split_by_path`：输入只有 `documentId` 与 `layerId`；切分线和前片一侧来自本次运行冻结的
  用户输入，不接受坐标或路径资产参数，且 `layerId` 必须等于切分线目标层。输出两个同画布片段
  （a = 前片，b = 后片）及各自 mask、预览资产。
- 片段资产画布固定为原图层 bbox 尺寸并透明补边；mask 资产是目标图层本地尺寸。像素/预览来源
  为 `live2d-layer-asset:<runId>`，mask 来源为 `live2d-layer-mask:<runId>`。
- 算子失败码：`CUT_PATH_REQUIRED`、`CUT_PATH_TARGET_MISMATCH`、`CUT_PATH_INVALID`、
  `NO_REFERENCE_CONTOUR`、`BOUNDARY_INVALID`、`MISSING_PIXELS_UNSUPPORTED`、
  `LAYER_SPLIT_UNSUPPORTED`、`NO_REGION`、`MASK_OUTSIDE`、`ASSET_INVALID`、
  `LAYER_OPERATION_INVALID`；失败时停止并返回 `operations: []`，不用其它信号硬拆。
- 脚本不得写 `Live2DLayerDocument`、PSD 文件或 PSD2Live 工程；所有修改必须以声明式
  LayerOperation 返回，由宿主在收尾阶段生成候选，用户接受后才进入 undo/redo 历史。
- 一次运行最多执行一轮基于证据的算子修订；第二次失败或输入版本失效时停止并报告阻塞项。

## 输入与上下文

运行开始时冻结以下信息，后续步骤不得重新推导：

- `live2dDocumentId`、`baseRowVersion` 与 `baseContentHash`。
- 用户意图、目标图层 ID 与相交图层 ID。
- 选区 mask 资产 ID、bbox、像素数与选择来源。
- 用户切分线（目标层、点列与前片一侧；路径模式存在时必须消费该边界）。
- 图层分析结论（含前后关系、参照轮廓哪侧归前片、缺失像素类型）。
- 锁定图层 ID 与最近一次接受/拒绝的修改。
- Skill 版本与算子默认参数表版本。

只允许把选区裁剪图、目标层和相关层缩略图、图层索引、`layer.locate` 生成的原画定位叠加图，以及
`layer.reference` 返回的原画局部裁剪图（单边 ≤1024）送入模型；禁止把整张 PSD、未裁剪的整张
原画、整份图层文档 JSON 或无关图层原图作为输入。

## 算子使用与操作映射

1. 存在用户切分线（当前任务的 `cutPath` 指向目标层）时，调用一次 `layer.split_by_path`
   （只传 `documentId` 与目标 `layerId`），不得对该目标层调用 `layer.split_by_color` 或
   `layer.split_by_occlusion`；`a` 为前片、`b` 为后片，映射方式见第 4、5 条，且原层（前片）
   必须紧邻位于新增后片层之上；路径模式不要求 `boundaryBasis`。
2. 分析结论给出某目标层的遮挡关系时，先用 `layer.reference` 对照原画确认参照物轮廓，再按
   结论的 `referenceLayerId` 与 `frontRegion` 调用 `layer.split_by_occlusion`；不要猜测像素
   坐标。
3. 分析结论未给出遮挡关系、结论为 `missingPixels=absent` 或置信度不足时，不调用
   `layer.split_by_occlusion`；可改用一次 `layer.intersect_mask` + `layer.split_by_color`，
   或在无可拆依据时返回 `operations: []` 与阻塞摘要。
4. `missingPixels=generated` 时先调用 `asset.generate`（宽高等于目标图层 bbox，参考图取
   `layer.reference` 的原画裁剪），把返回的 `assetId` 作为 `generatedAssetId` 传入；用户
   拒绝或生成失败时停止并返回 `operations: []`。
5. 原图层保留前片：用 `replace_layer_pixels` 替换像素与预览，`width`/`height` 始终等于原图层
   bbox 尺寸。
6. 后片新增为完整图层：`add_layer` 携带完整条目（新 id、`role: other`、原 bbox、复制
   visible/opacity/blendMode、`locked: false`、片段 preview/pixel 资产、省略 selectionMaskAssetId），
   再用 `reorder_layer` 放到目标相对位置；路径模式下原层（前片）必须紧邻位于新增后片层之上。
7. 调用 `layer.preview` 生成前后对比图与变更图层独立预览，并把返回的 before/after 资产 id
   写入 `previewAssetIds`；前后合成图可能相同（完整拆分重组后纹理不变），拆分质量以独立
   图层预览为准。

构造声明式操作前阅读 [references/patch-schema.md](references/patch-schema.md)，任务状态和
停止条件见 [references/workflow-contract.md](references/workflow-contract.md)。

## 选区与锁定规则

- 选区 mask 是选区图层（`selectionLayerId`）的本地像素；调用 `layer.locate`、
  `layer.intersect_mask` 时连同选区 mask 一起传入 `selectionLayerId`，工具会映射到画布坐标。
- 选区引导分界位置，允许按参照物轮廓扩展到选区之外；扩展必须写入 `boundaryBasis`（目标层、
  参照层、frontRegion 与轮廓依据），否则只在选区范围内保守拆分。存在用户切分线时，切分线
  是权威边界，不需要 `boundaryBasis`。
- 默认只修改目标图层；修改其他图层必须有用户明确授权，并在提案中展示扩大后的影响范围。
- 锁定图层不可修改；AI 无法解锁图层，显式解锁只能由用户操作。参照层只读，可以是锁定图层。
- 保留 mask 中的空洞，不得把自由套索或魔棒选区简化为 bounding box。
- 保持图层画布尺寸和原点不变，不裁剪 mask 后再 stretch 回原图层。
- 新图片生成是单独可见的外部候选路径，需要用户逐次批准；生成结果只能通过
  `replace_layer_pixels` 或 `add_layer` 引用，或作为 `split_by_occlusion` 的
  `generatedAssetId` 补全资产。

## 校验与返回

提出操作前检查所有适用条件：

- 基线 hash 与 `baseRowVersion` 未变化。
- 每个变化像素位于授权的目标层内；超出选区范围的变化必须对应分析结论中的参照图层与轮廓
  依据，并写入 `boundaryBasis`。路径模式下最终操作必须精确消费 `layer.split_by_path` 的
  前/后片段，并满足前片紧邻位于后片之上。
- 锁定图层的可见性、顺序与像素未变化。
- 输出资产与目标层的尺寸、原点一致。
- 合成预览的合成差异与变更图层独立预览都符合预期；完整拆分重组后合成图可以不变，
  此时以独立图层预览与候选裁剪为准，图层重排等明确改变合成关系的操作除外。
- 没有依赖未声明的外部副作用。

最终返回 `{"schemaVersion":"live2d-layer-script/3","operations":[...],"previewAssetIds":[...],"boundaryBasis":[...],"summary":"..."}`。
操作必须是声明式 LayerOperation，资产只能引用已登记的 id；无法完成的检查标记为
`not_applicable`，不得静默省略。

## 沟通

用用户能看懂的语言描述画面效果。默认回复不展示工具名、临时路径、hash 和内部算子细节。用户
要求诊断时，提供结构化运行摘要和错误码，不暴露密钥。

接受候选、覆盖图层或引入生成像素前必须询问用户。AI 不得自行批准或接受修改。
