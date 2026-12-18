# 图层画布运行契约

## 任务状态

图层助手运行本身经历 `queued -> running -> completed | failed | cancelled`。运行收尾后生成的
候选用编辑运行状态表达：

```text
preview_ready -> accepted | rejected
       |-> stale
```

只有 `preview_ready` 且文档 schema 与验证结论重新核对通过的候选可以进入 `accepted`。
`stale` 表示冻结基底已被修改，候选保留供回看但不能写入。失败、取消与过期候选都不能改变
当前项目版本。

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

运行只允许操作冻结的目标层；新增图层可以使用新的稳定 ID，但它的像素、缩略图与选区资产
必须按同一规则校验。锁定图层不能被 AI 修改或解锁。

如果运行期间基线 Live2DLayerDocument 发生变化，把结果标记为 stale，不得应用。

## 算子与成片生命周期

像素拆分只通过宿主固定算子完成，算子产物以内容寻址资产登记。

- `layer.reference` 裁剪分层用原画作为查看证据（来源 `live2d-layer-reference:<documentId>`），
  不修改图层，也不能进入声明式操作。
- `layer.intersect_mask` 把用户选区映射到目标图层本地坐标并登记交集 mask；选区是引导参考，
  只有走 `layer.split_by_color` 逃生舱时才作为切割范围。
- `layer.split_by_occlusion` 沿参照层不透明轮廓拆出前片（a）与后片（b），输出两个同画布片段
  及各自 mask、预览资产；`generatedAssetId` 用于补全被遮挡侧缺失像素。
- `layer.split_by_color` 是颜色/亮度逃生舱，输出两个同画布片段及各自 mask、预览资产；来源
  绑定本次运行。
- `layer.split_by_path` 只读取本次运行冻结的用户切分线（参数只有 `documentId` 与目标
  `layerId`），沿切分线把目标层拆出前片（a）与后片（b）；片段 provenance 的 `modelRef` 带
  `live2d-layer-cut-path@<w>x<h>:<a|b>:<cutPathHash>`，宿主按此核对最终操作确实消费路径产物。
- 操作作者只组合声明式 LayerOperation，不拥有资产写入或脚本执行通道。
- 预览工具返回前后合成图与变更图层的独立预览；完整拆分的前后合成可能一致，独立预览
  用于核对片段覆盖与接缝。验证工具通过候选 `operations` 读取文档、裁剪与定位尚未落库的
  新增或替换图层。
- 运行终态（accepted、rejected、failed、stale 或 blocked）后保留候选证据，不保留临时文件。

## 重试规则

- 宿主确定性校验失败时停止并返回 `operations: []`，不进入验证子 run。
- 分析结论未给出遮挡关系、结论为 `missingPixels=absent` 或置信度不足时，不调用
  `layer.split_by_occlusion`；允许改用一次 `layer.intersect_mask` + `layer.split_by_color`，
  或在无可拆依据时返回 `operations: []` 与阻塞摘要。
- 路径模式：只允许 `layer.split_by_path` 拆分目标层，不得改走颜色/遮挡算子；切分线缺失、目标
  不匹配或几何非法时返回 `operations: []` 并说明错误码。
- 算子失败（`CUT_PATH_REQUIRED` / `CUT_PATH_TARGET_MISMATCH` / `CUT_PATH_INVALID` /
  `NO_REFERENCE_CONTOUR` / `BOUNDARY_INVALID` / `MISSING_PIXELS_UNSUPPORTED` /
  `LAYER_SPLIT_UNSUPPORTED` / `NO_REGION` / `MASK_OUTSIDE`）时停止并报告原因，同一次运行
  最多一次依据证据的修订，不用其它信号硬拆。
- 需要生成新像素时调用图像生成工具；生成资产必须标记 `live2d-layer-asset:<runId>` 来源，
  用户拒绝批准或生成失败时停止并返回 `operations: []`。
- 选区或版本冲突时立即停止，并刷新画布上下文。
- 需要 PSD2Live 拓扑修改时停在图层画布边界。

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

提案必须展示：

1. 理解到的用户意图。
2. 将变化的图层。
3. 修改前后的预览。
4. 变化像素数（按包围盒估算）和区域。
5. 校验结果。
6. 不确定项或新生成内容。

接受后候选作为一条操作写入当前 Live2DLayerDocument 的 undo/redo 历史；拒绝时精确保留基线
文档，不创建也不删除任何图层版本。采用前如果候选失去必需角色或验证未通过，服务端会再次
拒绝写入。
