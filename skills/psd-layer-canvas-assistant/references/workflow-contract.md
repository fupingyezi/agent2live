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
- 选区 mask 资产 ID、bbox、像素数与选择来源（选区始终由用户提供）；
- 锁定图层 ID 与最近一次接受/拒绝的修正；
- skill 版本、脚本 hash 与沙箱 profile 版本。

运行只允许操作冻结的目标层；新增图层可以使用新的稳定 ID，但它的像素、缩略图与选区资产
必须按同一规则校验。锁定图层不能被 AI 修改或解锁。

如果运行期间基线 Live2DLayerDocument 发生变化，把结果标记为 stale，不得应用。

## 脚本生命周期

一次性脚本是执行细节，不是项目资产。

- 在沙箱运行目录中创建随机子目录，并在其中生成脚本。
- 进程只能访问只读输入目录与该次运行的可写输出目录。
- 禁止安装包、读取凭据和发起网络请求。
- 脚本导出 `async function main(ctx)`，从 `ctx.inputs` 读取输入、用 `ctx.output(name)` 写输出，并返回 `{ outputs, notes }`；宿主计算 hash 并返回带 `assetId` 的 manifest。
- 脚本执行墙钟上限 150 秒，超时按失败收敛，不自动重试。
- 需要诊断时记录脚本 hash 和结构化错误码。
- 运行终态（accepted、rejected、failed、stale 或 blocked）后删除脚本和工作文件。

只持久化 patch manifest、输出资产、skill 身份、输入 hash、校验证据和运行摘要。

## 重试规则

- 沙箱或确定性校验失败时，可为同一意图修订一次脚本。
- 第二次失败后停止，并报告失败的校验条件。
- 需要生成新像素时调用图像生成工具；生成资产必须标记 `live2d-layer-asset:<runId>` 来源，
  并且只能通过 `replace_layer_pixels` 或 `add_layer` 进入候选。
- 选区或版本冲突时立即停止，并刷新画布上下文。
- 需要 PSD2Live 拓扑修改时停在图层画布边界。

## 资产与选区校验

- 像素、缩略图与选区资产必须是 `image/png`；JPEG、WebP 和未知类型都拒绝。
- `replace_layer_pixels` 的资产实际宽高必须同时等于声明尺寸和目标图层包围盒尺寸。
- 新增图层的像素与缩略图宽高必须等于新图层包围盒；选区 mask 必须等于目标图层尺寸。
- AI 候选引用的新资产必须由本次运行生成（`live2d-layer-asset:<runId>`）或已经存在于冻结
  基底文档；跨版本资产和普通上传不能冒充运行产物。
- 选区 mask 只能来自用户上传；AI 生成或沙箱输出不能作为选区。
- 候选证据中的预览资产必须由本次预览工具为同一文档登记，或来自本轮沙箱产物。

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
