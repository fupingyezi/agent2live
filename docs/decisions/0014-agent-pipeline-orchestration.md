# ADR 0014: Agent 编排采用运行时 Pipeline

状态：已接受（2026-12-16）

日期：2026-12-16

## 背景

图层与绑定优化的多子 Agent 编排原先由 `kind: 'coordinator'` 定义承担：系统提示词约定阶段，
模型通过 `orchestration.dispatch` 动态派发子 run，运行时再用 `stages`、配额与完成守卫限制
派发，并在派发工具内部对前置阶段未完成的调用隐式等待。阶段推进因此同时由模型、守卫和工具
调用栈持有，曾出现阶段拒绝与长时间挂起，且失败、取消和恢复语义分散在提示词与多套等待机制中。

Claude workflow-engine 的 pipeline 把控制流放在脚本：阶段由 `prev = await stage(prev, item, i)`
串成链，并发由 `parallel` 的 `Promise.all` 表达，等待是显式 `await`。LLM 只在具体子任务内
工作，不决定阶段何时推进。

## 决策

1. **新增 `kind: 'pipeline'` 定义**：父 run 不运行模型循环，不声明系统提示词、工具白名单或
   上下文投影；定义体是确定性函数 `pipeline(ctx)`。运行时提供 `ctx.stage(stageId, fn)` 与
   `ctx.runAgent(slotId, request)`，由代码顺序、条件和 `Promise.all` 决定阶段与并发。
2. **运行时拥有子 run 生命周期**：`runAgent` 以 `child:<parentRunId>:<slotId>` 作为确定性幂等键
   创建或复用子 run、冻结上下文、等待终态并返回结构化 `PipelineChildResult`；失败、取消与未知
   结果作为返回值数据交给 pipeline 定义分支，运行时只负责超时、取消、错误收敛与输出校验。
3. **删除旧协调者抽象**：移除 `kind: 'coordinator'`、`orchestration`、`orchestration.dispatch`、
   `WorkflowStage`/`WorkflowDefinition`、`DispatchNodeType`（含 `join`）、阶段守卫、隐式等待、
   `childBarrier`/`child.settled` 通知与 `childCompletionPolicy`。阶段持久事件改为
   `pipeline.stage.started/completed`，阶段摘要直接带 `slotId`、`childRunId` 与子定义版本。
4. **不设迁移期**：不保留旧定义兼容、提示词回退、派发工具别名或双运行时；图层与绑定优化定义
   直接改为 pipeline 并将定义版本升至 `2.0.0`，旧未完成 run 不恢复，历史记录只读保留。
5. **恢复与预算沿用现有基础设施**：pipeline 函数只依赖冻结快照与子结果，重启后重跑函数并按
   `slotId` 复用已有子 run；阶段事件按 `stageId` 去重，结果不一致按 `AGENT_PIPELINE_REPLAY_MISMATCH`
   失败。子 run 共享 `RolloutBudget`；pipeline runner 复用 `createRunBudget`、租约与父 run 取消
   级联。外部 Agent 的模型派发桥接随工具一并移除；外部 Agent 服务本身保留。

## 备选方案

- **保留 LLM 派发并增加阶段状态机/守卫**：仍然让模型决定阶段推进，状态从工具回执、结算事件与
  内存跟踪器拼接，隐式等待问题不消失；本次不采用。
- **双轨兼容或按运行逐步切换**：会同时保留两套控制流、两套事件语义和两套恢复路径，增加长期
  维护成本；本次不采用。

## 后果

- 阶段顺序、并发、条件分支与失败策略可静态审查并直接单元测试；模型无法跳过阶段或递归派发。
- 结构化输出由确定性 pipeline 定义汇总，`degradedBy` 只来自非 `completed` 子 run；子 run 的
  Provider 调用、工具权限、Skill、上下文预算与审批语义保持不变。
- 旧 `coordinator`/dispatch 相关类型、错误码、测试与界面投影删除；旧运行数据不参与新运行时恢复。
- 新增 pipeline 定义的提示词任务由定义代码生成；需要自适应拆分任务时应增加普通 child，而不是
  把阶段控制权交回模型。

## 关联

- 架构文档：[全项目统一 Agent Harness](../architecture/2026-11-28-agent-harness.md)
- 取代或被取代：取代 [ADR 0009](./0009-unified-agent-runtime.md) 中 Coordinator 动态派发的编排方式
