# 图层修改 Manifest 与声明式操作

脚本作者通过 `sandbox.execute_script` 产生两类结构化结果：

1. 沙箱产物 manifest（`sandbox-manifest/1`）：声明输出文件的名称、媒体类型、大小与 sha256。
2. 图层修改提案：把输出资产引用为声明式 LayerOperation，交给宿主生成候选。

脚本不得直接写图层文档；宿主在用户接受候选后才把操作写入 undo/redo 历史。

## 沙箱产物与返回

脚本通过 `export async function main(ctx)` 返回 `{ outputs, notes }`：

```json
{
  "outputs": [{ "name": "face-pixels.png", "mediaType": "image/png" }],
  "notes": ["只修补选区内 alpha 边缘"]
}
```

- 文件写到 `ctx.output(name)`；不要在脚本里写 `sandbox-manifest/1` 文件或自行计算 sha256。
- 文件名只能是扁平的 `[A-Za-z0-9._-]{1,64}`，不得包含目录或路径分隔符。
- `mediaType` 只接受 `image/png`、`image/jpeg`、`image/webp`。
- 宿主 runner 写入 `evidence/result.json`、复算 sha256 并在资产入库后返回带 `assetId` 的
  `sandbox-manifest/1` 工具结果；未声明、路径逃逸、符号链接、尺寸不符或 hash 不符的产物都会让
  运行失败。
- 最多 8 个产物，单文件最大 20 MiB，输出与证据合计最大 32 MiB。

## 修改提案

```json
{
  "intent": "修掉选区内的暗色边缘",
  "operations": [
    {
      "type": "replace_layer_pixels",
      "layerId": "l_face",
      "assetId": "ast_pixels_01",
      "previewAssetId": "ast_pixels_01",
      "width": 320,
      "height": 480
    }
  ],
  "evidence": {
    "summary": "只修补选区内的 alpha 边缘，图层顺序与锁定图层未变化",
    "previewAssetIds": ["ast_preview_before", "ast_preview_after"],
    "sandboxRunId": "asin_01"
  }
}
```

运行上下文已经冻结目标层、选区 mask 与锁定图层；提案不再重复声明 scope 或 constraints。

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
  混合模式、预览资产、锁定状态）。
- `replace_layer_pixels`：`{ type, layerId, assetId, previewAssetId?, width, height }`，资产
  必须是 PNG，实际宽高必须同时等于声明尺寸和目标图层 bbox 的宽高；`previewAssetId` 同步替换
  图层缩略图。
- `set_selection_result`：`{ type, layerId, maskAssetId }`，`null` 表示清除选区引用；mask 必须
  是用户提供的 PNG，尺寸等于目标图层 bbox。

一次提案最多 100 个操作；操作按数组顺序应用，任何阻塞项都会拒绝整批候选。

## 资产规则

- 资产 id 是不透明标识，只能引用宿主已登记或本次沙箱产物入库后的 id。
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
