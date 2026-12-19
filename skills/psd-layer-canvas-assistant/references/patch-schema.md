# 图层修改 Manifest 与声明式操作

图层 Agent 通过宿主工具产生两个同画布片段，再把片段资产引用为声明式 LayerOperation，交给
宿主在收尾阶段生成候选。不得直接写图层文档；宿主在用户接受候选后才把操作写入 undo/redo
历史。

## 宿主工具

- `document.read`：输入 `documentId` 与可选的 `operations`；返回图层索引、包围盒、可见性、锁定
  与缩略图引用，传 `operations` 可查看套用候选操作后的状态。
- `selection.inspect`：输入 `documentId`、`maskAssetId`、`selectionLayerId`；返回选区尺寸、
  包围盒、`origin`、`canvasBbox`、`pixelCount` 与覆盖率。
- `layer.locate`：输入 `documentId`、`layerIds`、`selectionMaskAssetId`、`selectionLayerId` 与
  可选 `operations`；返回原画定位叠加图及内外比例。
- `layer.reference`：输入 `documentId` 与可选的 `region`（原画画布坐标 `[x0, y0, x1, y1]`，
  缺省整张画布）；返回 `live2d-layer-reference/1`（`assetId`、`width`、`height`、
  `sourceAssetId`、`sourceWidth`、`sourceHeight`、`region`），裁剪图单边不超过 1024，来源
  `live2d-layer-reference:<documentId>`。只作查看证据，不能进入声明式操作。
- `layer.crop`：输入 `documentId`、`layerId`、`region` 与可选 `operations`；按图层实际尺寸裁剪
  候选图。
- `layer.preview`：输入 `documentId` 与 `operations`；返回 `live2d-layer-preview/1`
  （`beforeAssetId`、`afterAssetId`、变更图层独立预览）。
- `layer.intersect_mask`：输入 `documentId`、`layerId`、`maskAssetId`、`selectionLayerId`；
  返回 `live2d-mask-intersection/1`（`maskAssetId`、`origin`、`bbox`、`pixelCount`、
  `coverage`、`outsideRatio`）。mask 资产画布是目标图层 bbox 尺寸；选区是引导参考，只有走
  `layer.split_by_color` 时才把它当切割范围。
- `layer.split_by_occlusion`：输入 `documentId`、`layerId`、`referenceLayerId`、`frontRegion`
  （`overlap` | `outside`）、可选的 `generatedAssetId`、`featherRadius`、`minRegionArea`。
  边界由参照层不透明 alpha 轮廓确定性给出，不接受像素坐标。返回 `live2d-layer-split/1`：
  `fragments[0]`（slot `a`）为前片、`fragments[1]`（slot `b`）为后片；每片段带
  `pixelAssetId/previewAssetId/maskAssetId/bbox/contentBbox/pixelCount`。`generatedAssetId`
  宽高必须等于目标层 bbox，用于填补后片原始像素为空的区域。
- `layer.split_by_color`：输入 `documentId`、`layerId`、`maskAssetId`（null 表示整层）、
  `strategy`（`ciede2000` | `luma`）以及可缺省的 `threshold`、`initCluster`、
  `minRegionArea`、`featherRadius`。`luma` 策略拒绝 `initCluster`；`ciede2000` threshold ≤100，
  `luma` threshold ≤255。默认值来自本地实测常量表。
- `layer.split_by_path`：路径模式唯一允许的拆分方式。输入只有 `documentId`、`layerId`；边界与
  前片一侧来自本次运行冻结的用户切分线，不接受坐标或路径资产 ID。返回 `live2d-layer-split/1`：
  `fragments[0]`（slot `a`）为前片、`fragments[1]`（slot `b`）为后片；片段 `modelRef` 带
  `live2d-layer-cut-path@<w>x<h>:<a|b>:<cutPathHash>`。路径模式下最终操作必须是前片替换原目标层、
  后片以 `role: other` 新层加入且原层紧邻位于后片之上，否则宿主校验拒绝。
- `asset.generate`：为局部修补生成新像素；每次需要用户批准，结果只能作为本次运行生成资产引用。
- 所有拆分算子返回 `live2d-layer-split/1`：`width`、`height` 与两个 `a/b` 片段；所有片段
  资产画布固定为原图层 bbox 尺寸并透明补边，`maskAssetId` 使用目标图层本地尺寸。
- 像素/预览来源为 `live2d-layer-asset:<runId>`，mask 来源为 `live2d-layer-mask:<runId>`。
- `layer.validate`：输入 `documentId`、`operations` 与可选 `previewAssetIds`；返回
  `live2d-layer-validation/1`（`ok`、`issues`）。`block` issue 阻断应用，`warning` issue 只是
  提示；工具不写文档、不落候选。

算子失败码（`CUT_PATH_REQUIRED`、`CUT_PATH_TARGET_MISMATCH`、`CUT_PATH_INVALID`、
`NO_REFERENCE_CONTOUR`、`BOUNDARY_INVALID`、`MISSING_PIXELS_UNSUPPORTED`、
`LAYER_SPLIT_UNSUPPORTED`、`NO_REGION`、`MASK_OUTSIDE`、`ASSET_INVALID`、
`LAYER_OPERATION_INVALID`）作为工具错误反馈，模型可据此调整参数、更换可行路径或说明无法完成。

## 最终提案

Agent 最终输出 `live2d-layer-agent-proposal/2`：

```json
{
  "intent": "沿选区把图层拆成两个片段",
  "operations": [
    {
      "type": "replace_layer_pixels",
      "layerId": "l_face",
      "assetId": "ast_pixels_a",
      "previewAssetId": "ast_preview_a",
      "width": 320,
      "height": 480
    },
    {
      "type": "add_layer",
      "layer": {
        "id": "l_face_split_b",
        "name": "face split b",
        "role": "other",
        "bbox": [100, 80, 420, 560],
        "visible": true,
        "opacity": 1,
        "blendMode": "normal",
        "previewAssetId": "ast_preview_b",
        "pixelAssetId": "ast_pixels_b",
        "locked": false
      }
    },
    { "type": "reorder_layer", "layerId": "l_face_split_b", "toIndex": 2 }
  ],
  "evidence": {
    "summary": "按算子结果拆成两个同画布片段，图层顺序与锁定图层未变化",
    "previewAssetIds": ["ast_preview_before", "ast_preview_after"]
  }
}
```

运行上下文已经冻结目标层、选区 mask 与锁定图层；提案不再重复声明 scope 或 constraints。
`previewAssetIds` 应来自本次 `layer.preview` 结果；最终输出前调用 `layer.validate` 检查操作与
证据。输出不包含 `schemaVersion`、`boundaryBasis` 或脚本字段。

`operations` 的每一项都是 `LayerOperation`，字段必须与下列类型逐项一致；未知字段或未知操作
类型都会被拒绝。

## 操作类型

- `rename_layer`：`{ type, layerId, name }`，只改名称。
- `set_visibility`：`{ type, layerId, visible }`。
- `set_locked`：`{ type, layerId, locked }`，AI 不能解锁锁定图层。
- `set_opacity`：`{ type, layerId, opacity }`，0 到 1。
- `reorder_layer`：`{ type, layerId, toIndex }`。
- `remove_layer`：`{ type, layerId }`，仅在用户明确授权时使用。
- `add_layer`：`{ type, layer }`，携带完整图层条目（id、名称、角色、bbox、可见性、透明度、
  混合模式、预览资产、锁定状态）；省略 selectionMaskAssetId。
- `replace_layer_pixels`：`{ type, layerId, assetId, previewAssetId?, width, height }`，资产
  必须是 PNG，实际宽高必须同时等于声明尺寸和目标图层 bbox 的宽高；`previewAssetId` 同步替换
  图层缩略图。
- `set_selection_result`：`{ type, layerId, maskAssetId }`，`null` 表示清除选区引用；mask 必须
  是用户提供的 PNG，尺寸等于目标图层 bbox。

一次提案最多 100 个操作；操作按数组顺序应用，任何阻塞项都会拒绝整批候选。

## 资产规则

- 资产 id 是不透明标识，只能引用宿主已登记或本次运行算子产物登记后的 id。
- 拒绝任意文件路径、URL、data URL 和可执行载荷。
- 图层像素、缩略图和选区资产必须是 PNG；JPEG、WebP 和未知类型都会被拒绝。
- 未在冻结基底中出现的资产必须由本次运行生成（`live2d-layer-asset:<runId>`）；普通上传和
  其它版本的资产不能冒充运行产物。
- 选区 mask 必须保留空洞和精确画布坐标，并且只能来自用户上传。
- 输入 hash 与本次运行不一致时拒绝整批操作。

## 禁止项

- 不得访问网络、安装依赖、启动子进程或读取凭据。
- 不得直接写 PSD、Live2DLayerDocument 或 PSD2Live 工程。
- 不得绕过宿主自行合并、接受或应用候选。
