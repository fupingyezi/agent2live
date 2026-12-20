# 图层画布运行契约

## 任务状态

图层助手运行本身经历 `queued -> running -> completed | failed | cancelled`。运行收尾后生成的
候选用编辑运行状态表达：

```text
preview_ready -> accepted | rejected
       |-> stale
```

候选只要处于 `preview_ready`、schema 可读取、归属当前图层文档且基底 row version / content hash
一致，就允许由用户接受；`validation.passed`、缺失必需角色、目标范围警告等质量结论不再阻断
候选接受。`stale` 表示冻结基底已被修改，候选保留供回看但不能写入。失败、取消与过期候选都不能
改变当前项目版本。

## 文档模型

- 一个 Live2D 版本只有一份可编辑的 `Live2DLayerDocument`（kind = layers），没有新的不可变
  图层版本，也不存在 LayerSpecVersion。
- 图层顺序固定自下而上：`items[0]` 是最底层，末尾是最顶层。
- 用户的手工修改与已接受的 AI 候选写入同一份文档和同一段 undo/redo 历史，默认保留最近 50
  条操作；接受候选就是追加一条操作，拒绝候选不写入任何内容。
- 候选必须基于运行开始时冻结的 row version 与 content hash；基底变化后候选变为 `stale`。

## 输入绑定

每次运行冻结：

- 基线 Live2DLayerDocument ID、row version 和 content hash；
- 用户意图、当前目标层 ID 与所有相交层 ID；
- 选区 mask 资产 ID、bbox、像素数与选择来源（选区始终由用户提供，作为分界引导锚点）；
- 用户切分线（目标层、文档坐标点列与前片一侧；路径模式下它是该目标层的权威边界）；
- 锁定图层 ID 与最近一次接受/拒绝的修正；
- skill 版本与算子默认参数表版本。

运行只操作冻结的目标层；未指定目标层时作用于整篇文档的未锁定图层。新增图层可以使用新的
稳定 ID，但它的像素、缩略图与选区资产必须按同一规则校验。锁定图层不能被 AI 修改或解锁。

如果运行期间基线 Live2DLayerDocument 发生变化，把结果标记为 stale，不得应用。

## 工具循环与候选生命周期

图层优化是一个单 Agent 工具循环：模型读取文档/原画与选区，选择宿主算子，组合声明式操作，
调用预览与校验工具检查真实结果后自行修正，最后输出提案。工具错误、预览图片和校验 issues 都
留在同一运行上下文中，不靠固定阶段或子 run 传输。

像素拆分只通过宿主固定算子完成，算子产物以内容寻址资产登记。

- `layer.reference` 裁剪分层用原画作为查看证据（来源 `live2d-layer-reference:<documentId>`），
  不修改图层，也不能进入声明式操作。
- `layer.intersect_mask` 把用户选区映射到目标图层本地坐标并登记交集 mask；选区是引导参考，
  只有走 `layer.split_by_color` 时才作为切割范围。
- `layer.split_by_occlusion` 沿参照层不透明轮廓拆出前片（a）与后片（b），输出两个同画布片段
  及各自 mask、预览资产；`generatedAssetId` 用于补全被遮挡侧缺失像素。
- `layer.split_by_color` 是颜色/亮度路径，输出两个同画布片段及各自 mask、预览资产；来源绑定
  本次运行。
- `layer.split_by_path` 只读取本次运行冻结的用户切分线（参数只有 `documentId` 与目标
  `layerId`），沿切分线把目标层拆出前片（a）与后片（b）；片段 provenance 的 `modelRef` 带
  `live2d-layer-cut-path@<w>x<h>:<a|b>:<cutPathHash>`，宿主按此核对最终操作确实消费路径产物。
- `layer.preview` 返回前后合成图与变更图层的独立预览；完整拆分的前后合成可能一致，独立预览
  用于核对片段覆盖与接缝。需要查看候选操作时把 `operations` 传给 `document.read`、
  `layer.preview`、`layer.crop` 或 `layer.locate`。
- `layer.validate` 对声明式操作做确定性检查，返回 `live2d-layer-validation/1` 的结构化
  `issues`：`block` 表示操作无法安全应用（锁定层、资产 provenance/尺寸、切分线约束、未知图层/
  非法索引等），`warning` 表示目标范围外改动或文档质量提示。该工具不写文档、不落候选。

运行收尾时，adapter 只校验候选能否安全应用（proposal schema、基底 hash、证据资产、操作批次与
锁定层/切分线约束）并渲染预览，然后记录编辑运行；内部质量提示不再作为跳过候选的理由。收尾跳过
原因写入审计 `live2d_layer_agent.finalize_skipped`。

## 错误与停止

- 算子失败（如 `CUT_PATH_REQUIRED` / `CUT_PATH_TARGET_MISMATCH` / `CUT_PATH_INVALID` /
  `NO_REFERENCE_CONTOUR` / `BOUNDARY_INVALID` / `MISSING_PIXELS_UNSUPPORTED` /
  `LAYER_SPLIT_UNSUPPORTED` / `NO_REGION` / `MASK_OUTSIDE`）是工具错误反馈；模型可检查原因、
  调整参数或改用可行的安全方案，不要求机械停止或返回空操作。
- `layer.validate` 返回 block issue 时，应先修正操作再输出提案；warning 需要判断是否处理，刻意
  保留时在摘要中说明。工具校验与收尾校验使用同一套安全规则。
- 需要生成新像素时调用 `asset.generate`；生成资产必须标记 `live2d-layer-asset:<runId>` 来源，
  用户拒绝批准或生成失败时作为工具结果反馈，模型选择安全替代方案或说明无法完成。
- 模型最终可以输出 `operations: []` 与基于事实的摘要来表示确实没有安全可应用的改动；这是正常
  完成结果，不创建候选。
- 运行 failed / cancelled 不会改写当前文档；取消、预算耗尽沿用共享 Harness 的终态与审计语义。

## 资产与选区校验

- 像素、缩略图与选区资产必须是 `image/png`；JPEG、WebP 和未知类型都拒绝。
- `replace_layer_pixels` 的资产实际宽高必须同时等于声明尺寸和目标图层包围盒尺寸。
- 新增图层的像素与缩略图宽高必须等于新图层包围盒；选区 mask 必须等于目标图层尺寸。
- AI 候选引用的新资产必须由本次运行生成（`live2d-layer-asset:<runId>`）或已经存在于冻结
  基底文档；跨版本资产和普通上传不能冒充运行产物。
- `layer.split_by_occlusion` 的 `generatedAssetId` 必须等于目标图层 bbox 尺寸且由本次运行生成。
- 选区 mask 只能来自用户上传；AI 生成或沙箱输出不能作为选区。
- 路径模式下宿主强制：目标层必须由带冻结 `cutPathHash` 标记的前片资产替换像素，后片资产以
  `role: other` 新层加入，且原目标层（前片）紧邻位于后片层之上；其它来源的片段或上传资产都会
  被拒绝。
- 候选证据中的预览资产必须由本次预览工具为同一文档登记，或由本次运行算子/生成工具登记。

## 用户确认

提案展示：

1. 理解到的用户意图（`intent`，用自然语言复述用户需求）。
2. 将变化的图层与改动摘要（`evidence.summary`，先说明完成了什么，再说明可见变化、依据与下一步）。
3. 修改前后的预览与图层对比。
4. 变化像素数（按包围盒估算）和区域（如有）。
5. 不确定项或新生成内容（如有）。

面向用户的 `intent` 与 `evidence.summary` 必须使用简体中文，不展示工具名、字段名、错误码、
标识符、原始坐标或英文状态词；这些值只保留在结构化字段中。

接受后候选作为一条操作写入当前 Live2DLayerDocument 的 undo/redo 历史；拒绝时精确保留基线
文档，不创建也不删除任何图层版本。采用前仍校验候选状态可解析、基底 hash/row version 一致与
运行就绪；内部校验列表不展示在候选卡上。
