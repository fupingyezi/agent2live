# ADR 0013: Live2D 绑定文档与 PSD2Live 绑定能力的真相源

状态：已接受

日期：2026-12-16

## 背景

绑定工作台维护一份本地 `Live2DRigDocument`（参数、部件、变形器、物理与图层依赖 hash），
绑定助手生成类型化 `RigOperation` 候选，用户接受后写回该文档。模型构建任务把绑定文档
随图层文档一起冻结进快照，但真正执行导出的是打包的 PSD2Live 3.4.0。

核对 PSD2Live 3.4.0 与当前客户端适配后确认：

- PSD2Live 只提供 `import_psd`、`export_target`、`read_state` 等工程级操作，没有把
  agent2live 的 `Live2DRigDocumentState` 应用到工程、或按候选操作渲染前后预览的接口。
- `SdkPsd2LiveClient.previewProposals` 恒抛 `LIVE2D_BINDER_UNAVAILABLE`
  （reason = `preview_unsupported`），`createPsd2LiveRigPreview` 无法产出真实前后图。
- `createPsd2LiveBinder` 只把本地 `rigState` 的 hash 记入证据；`import_psd` 与
  `export_target` 的请求不携带本地参数/部件/变形器/物理改动，导出结果来自 PSD2Live
  自己导入的工作区。因此本地绑定文档当前不能驱动真实构建产物。

继续开放绑定助手会让用户看到“已完成并生成候选”的假象：候选只改本地 `rigState` 与
预览图，却不会进入真实 PSD2Live 导出，也无法验证候选对最终模型的影响。

## 决策

1. **PSD2Live 3.4.0 仍是导出与构建的唯一执行方**；在出现可应用的绑定操作协议之前，
   绑定助手不生成候选，也不再把本地 `rigState` 声称为可驱动构建的事实源。
2. **绑定助手在生产路径显式降级为不可用**：
   - `createPsd2LiveRigPreview.availability()` 返回
     `{ available: false, reason: 'preview_unsupported' }`。
   - `RigAgentService.start` 在创建任何 run 之前检查预览能力，不可用时返回稳定错误
     `LIVE2D_BINDER_UNAVAILABLE`（HTTP 503，details.reason = `preview_unsupported`）。
   - 已存在的候选仍可查看、拒绝或接受为本地文档操作，但不再产生新的未验证候选。
   - 测试与 E2E 注入的 fake preview 显式声明可用，只用于覆盖候选流程，不代表生产能力。
3. **构建链路的真相源保持现状并如实记录**：本地 `rigState` 仍随 `ModelBuild` 冻结作为
   审计/输入证据；PSD2Live 导出使用其导入工作区的状态。架构文档明确这一边界，不再把
   绑定助手描述为可直接修改 PSD2Live 内部绑定。
4. **后续接入条件**：当 PSD2Live 提供可应用的绑定操作/预览协议时，在
   `SdkPsd2LiveClient` 增加对应方法，`preview-adapter` 使用 `import_psd` 返回的
   `imported.state` 传递并应用候选操作，补齐 `mediaOutputs`、真实 opt-in 冒烟与
   `availability()`；在此之前不伪造能力。

## 备选方案

- **继续用 fake preview 冒充生产预览**：候选可接受但无法验证对真实模型的影响，用户会
  基于虚假前后图做决定，违背“失败只降级对应能力”的产品边界。
- **在 agent2live 内自行生成 moc3/绑定产物**：绕过 PSD2Live 会导致两套导出实现分叉，
  超出当前 CDC 边界与 Cubism 许可约束。
- **移除绑定文档与候选模型**：本地绑定文档仍用于冻结模型输入快照与图层依赖审计；
  保留文档和候选查看能力，只关闭无真实预览支撑的新候选生成，改动最小。

## 后果

- 用户在生产环境尝试绑定助手会得到明确的“绑定服务不可用（preview_unsupported）”，
  不再出现静默 completed 无候选或无法验证的候选卡。
- 绑定页的对话、会话与已有候选仍是只读/审查入口；后续接入真实协议时只需替换适配器
  能力与预览实现。
- 测试中的 workflow 覆盖依赖 fake preview；这些测试验证候选状态机与校验，不证明
  PSD2Live 3.4.0 具备绑定应用能力。

## 关联

- 架构文档：`docs/architecture/2026-11-26-live2d-four-stage-workbench.md`
- 相关 ADR：`docs/decisions/0001-cubism-4-2-export-baseline.md`（导出基线）
- 相关实现：`apps/server/src/domains/live2d/rig/preview-adapter.ts`、
  `rig-agent-service.ts`、`rig-agent-adapter.ts`、`binder.ts`
