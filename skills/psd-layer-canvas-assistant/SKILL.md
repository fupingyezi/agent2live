---
name: psd-layer-canvas-assistant
description: 在 agent2live 的 PSD 图层画布中分析并修复缺失图层、局部违和、跨层遮挡和用户套索指出的区域；需要写入像素时使用隔离沙箱中的一次性脚本。
---

# PSD 图层画布助手

当用户在 PSD 图层画布中要求检查或修改像素、图层归属、透明度、图层顺序或局部内容时使用本
skill。

用户选区是首要意图信号。必须原样保留选区；后续套索作为新的权威微调范围。不得用猜测出的坐标
替换用户选区。

图层助手运行在 `live2d.layers.optimize` 编排工作流中：协调者并行分析图层、视觉差异与选区，
脚本作者生成一次性脚本，确定性验证与视觉验证复核。本 skill 只描述脚本作者的职责与约束。

## 唯一执行通道

任何可能修改像素的请求都只能通过 Agent Harness 的 `sandbox.execute_script` 工具执行一次性
脚本：

- 预计超过约 4,000 字符的脚本必须先通过 `sandbox.append_script` 分成多个小块追加，再调用
  `sandbox.execute_script` 执行累计草稿；不要把完整长脚本重复放进执行参数。
- 脚本只存在于本次沙箱运行目录，不进入仓库、项目源码或交付包。
- 沙箱提供只读输入目录、只写输出目录和证据目录；脚本不得读写其它路径。
- 宿主负责把沙箱产物登记为内容寻址资产，脚本本身不持有资产 id、不写数据库。
- 脚本不得直接写入 `Live2DLayerDocument`、PSD 文件或 PSD2Live 工程；所有修改必须以声明式
  LayerOperation 返回，由宿主在收尾阶段生成候选，用户接受后才进入 undo/redo 历史。
- 一次运行最多执行一轮基于证据的脚本修订；第二次失败或输入版本失效时停止并报告阻塞项。

## 输入与上下文

运行开始时冻结以下信息，后续步骤不得重新推导：

- `live2dDocumentId`、`baseRowVersion` 与 `baseContentHash`。
- 用户意图、目标图层 ID 与相交图层 ID。
- 选区 mask 资产 ID、bbox、像素数与选择来源。
- 锁定图层 ID 与最近一次接受/拒绝的修改。
- Skill 版本、脚本 hash 与沙箱 profile 版本。

只允许把选区裁剪图、目标层和相关层缩略图、图层索引，以及 `layer.locate` 生成的原画定位叠加图
送入模型或沙箱；禁止把整张 PSD、原始原画字节、整份图层文档 JSON 或无关图层原图作为输入。

## 脚本入口与返回

脚本必须是 ES module，导出 `async function main(ctx)`；runner 会在隔离沙箱中加载它并写回证据。
不要自行写 `sandbox-manifest/1` 文件或 sha256，宿主会计算并生成 manifest。

```ts
export async function main(ctx) {
  // ctx.inputs: Array<{ name: string; path: string; bytes: number }>，按 sandbox.execute_script 的 inputs 顺序
  // ctx.output(name): 返回 output 目录内可写文件路径
  // ctx.log(message): 写入结构化日志摘要
  return {
    outputs: [{ name: 'face-pixels.png', mediaType: 'image/png' }],
    notes: ['对选区内 alpha 边缘做了 0 羽化的最小修补']
  }
}
```

- 只把 `ctx.output(name)` 写入的文件列入返回值的 `outputs`；文件名必须匹配
  `[A-Za-z0-9._-]{1,64}`，媒体类型只允许 `image/png`、`image/jpeg`、`image/webp`。
- `sandbox.execute_script` 的工具结果会返回宿主入库后的 `outputs[]`，其中带有
  `assetId`、`sha256`、`bytes` 和 `mediaType`。后续声明式操作只能引用这些返回的 `assetId`。
- `outputs` 最多 8 个文件，单文件最大 20 MiB，output 与 evidence 合计最大 32 MiB；超限、路径逃逸、
  符号链接或 hash 不符都会使运行失败。
- 脚本返回后由 runner 写 `evidence/result.json`，宿主再复核 output 字节与 manifest；脚本不能伪造
  hash 或 assetId。

构造声明式操作前阅读 [references/patch-schema.md](references/patch-schema.md)，任务状态和
停止条件见 [references/workflow-contract.md](references/workflow-contract.md)。

## 允许的宿主依赖

沙箱只提供 Node.js 内置模块，当前允许 `node:fs`、`node:path`、`node:zlib`、`node:crypto`
和 `node:buffer`。禁止：

- `fetch`、`http`、`https`、`net`、`dns` 或任何网络请求。
- `node:child_process`、`worker_threads` 或启动外部进程。
- 安装依赖、读取凭据、读取沙箱根目录以外的文件。
- 访问剪贴板、系统 UI、相机或麦克风。
- 写入任务目录以外的路径，或修改只读输入。

需要图像编解码时使用 `node:zlib` 与内置 API 处理 PNG 字节；sharp 等第三方库不进入沙箱。

## 选区与锁定规则

- 选区 mask 是选区图层（`selectionLayerId`）的本地像素；调用 `layer.locate` 时连同选区 mask
  一起传入 `selectionLayerId`，工具会先映射到画布再计算 `insideRatio`/`outsideRatio`。
  `outsideRatio` 只是目标层包围盒覆盖比例；`outsideRatio` 为 0 不代表像素一定属于目标层，必要时用 `layer.crop` 查看原生像素或 alpha 再判断归属。
- 默认只修改目标图层；修改其他图层必须有用户明确授权，并在提案中展示扩大后的影响范围。
- 锁定图层不可修改；AI 无法解锁图层，显式解锁只能由用户操作。
- 保留 mask 中的空洞，不得把自由套索或魔棒选区简化为 bounding box。
- 像素边界修复默认羽化为 0，不使用抗锯齿；扩展边界时说明是否包含边界像素本身。
- 保持图层画布尺寸和原点不变，不裁剪 mask 后再 stretch 回原图层。
- 新图片生成是单独可见的外部候选路径，需要用户逐次批准；生成结果只能通过
  `replace_layer_pixels` 或 `add_layer` 引用。

## 资源上限

- 单次脚本执行墙钟上限 150 秒，超时按失败收敛，不自动重试。
- 产物最多 8 个文件，单文件最大 20 MiB，输出与证据合计最大 32 MiB。
- 输入文件数量与总字节受运行上下文限制；只传选区裁剪、缩略图和必要 mask。
- 超限、超时、网络尝试或子进程尝试都会以结构化错误码终止运行。

## 校验与返回

提出操作前检查所有适用条件：

- 基线 hash 与 `baseRowVersion` 未变化。
- 每个变化像素都位于授权的目标层和选区范围内。
- 锁定图层的可见性、顺序与像素未变化。
- 输出资产与目标层的尺寸、原点一致。
- 合成预览只在预期区域变化；图层重排等明确改变合成关系的操作除外。
- 没有尝试访问网络、安装依赖或启动子进程。

最终返回 `{"schemaVersion":"live2d-layer-script/1","operations":[...],"previewAssetIds":[...],"sandboxRunId":"...","summary":"..."}`。
操作必须是声明式 LayerOperation，资产只能引用已登记的 id；无法完成的检查标记为
`not_applicable`，不得静默省略。

## 沟通

用用户能看懂的语言描述画面效果。默认回复不展示工具名、脚本源码、临时路径、hash 和 runner
细节。用户要求诊断时，提供结构化运行摘要和错误码，不暴露密钥。

接受候选、覆盖图层或引入生成像素前必须询问用户。AI 不得自行批准或接受修改。
