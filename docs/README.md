# agent2live 文档

本文是项目文档的唯一入口。文档按“决策 → 当前架构 → 实施计划 → 证据”分层，避免把历史计划当成
当前设计。

## 1. 当前权威文档

### 架构与产品

- [技术方案总览](./architecture/2026-11-06-idea-to-desktop-pet.md)
- [桌宠系统 PRD](./product/2026-12-08-desktop-pet-prd.md)
- [Agent 扩展与编排管理 PRD](./product/2026-12-10-agent-infrastructure-management-prd.md)
- [数据模型](./architecture/2026-11-08-data-model.md)
- [阶段工作流](./architecture/2026-11-08-stage-workflows.md)
- [工具契约](./architecture/2026-11-08-tool-contracts.md)
- [UI 系统](./architecture/2026-11-12-ui-system.md)
- [Live2D 四段工作台](./architecture/2026-11-26-live2d-four-stage-workbench.md)
- [Live2D 可编辑文档数据模型](./architecture/2026-11-27-live2d-document-model.md)
- [全项目统一 Agent Harness](./architecture/2026-11-28-agent-harness.md)
- [Agent 调试台](./architecture/2026-12-04-agent-debug-console.md)
- [Agent 运行流渲染](./architecture/2026-12-07-agent-run-rendering.md)
- [Agent 扩展与编排管理技术设计](./architecture/2026-12-12-agent-infrastructure-management.md)
- [桌宠实现技术设计](./architecture/2026-12-13-desktop-pet-implementation-design.md)
- [阶段路线图](./architecture/roadmap.md)

### Harness 调研

- [Claude、DeepSeek Harness 与 Codex 外部工具机制](./research/2026-12-12-harness-tool-extension-survey.md)
- [Agent Harness 循环与工具链分析](./research/2026-12-12-agent-harness-loop-analysis.md)

### 架构决策

- [ADR 0001：Cubism 运行时](./decisions/0001-cubism-runtime.md)
- [ADR 0002：Agent 运行时](./decisions/0002-agent-runtime.md)
- [ADR 0003：Phase 0 门禁策略](./decisions/0003-phase0-gate-policy.md)
- [ADR 0004：Phase 0 范围](./decisions/0004-phase0-scope.md)
- [ADR 0005：Phase 1 领域模型](./decisions/0005-phase1-domain.md)
- [ADR 0006：单用户工作区](./decisions/0006-single-user-workspace.md)
- [ADR 0007：Live2D 项目版本](./decisions/0007-live2d-project-versions.md)
- [ADR 0008：Live2D 可编辑文档](./decisions/0008-live2d-editable-documents.md)
- [ADR 0009：统一 Agent Runtime](./decisions/0009-unified-agent-runtime.md)
- [ADR 0010：领域优先的 Sidecar 目录](./decisions/0010-domain-oriented-sidecar-layout.md)
- [ADR 0011：Agent 预算上限与耗尽中止](./decisions/0011-agent-budget-limits.md)
- [ADR 0012：Agent Provider 步骤内重试](./decisions/0012-agent-provider-in-step-retry.md)
- [ADR 0013：Live2D 绑定文档与 PSD2Live 绑定能力的真相源](./decisions/0013-live2d-rig-binding-source.md)
- [ADR 0014：Agent 编排采用运行时 Pipeline](./decisions/0014-agent-pipeline-orchestration.md)
- [ADR 0015：Live2D 模型按来源立绘线绑定并在桌宠端显式更新](./decisions/0015-live2d-model-update.md)
- [ADR 0016：Live2D 图层与绑定优化采用单 Agent 工具循环](./decisions/0016-live2d-single-agent-workflows.md)
- [ADR 0017：Agent 受限 Bash 执行](./decisions/0017-restricted-shell-sandbox.md)

### 版本、契约与 API

- [已验证依赖版本](./versions.md)
- [See-through worker 契约](./contracts/see-through-worker-v1.md)
- [内置 Agent 工具能力表](./contracts/tool-ability.md)
- [本地 API 与 OpenAPI 说明](./api/README.md)
- [OpenAPI 文档](./api/openapi.json)

## 2. Phase 2 历史实施计划

实施计划属于本地执行工作区，位于 `docs/superpowers/plans/`，不进入 git；以下链接只在本地工作区
可用，干净检出中不存在这些文件：

- [M0：基础数据、版本与文档](./superpowers/plans/2026-11-27-phase2-m0-foundation.md)
- [M1：立绘准备](./superpowers/plans/2026-11-27-phase2-m1-preparation.md)
- [M2：工作台入口与历史](./superpowers/plans/2026-11-27-phase2-m2-workbench.md)
- [M3：PSD 与图层文档](./superpowers/plans/2026-11-27-phase2-m3-layer-document.md)
- [M4：PSD 图层 AI](./superpowers/plans/2026-11-27-phase2-m4-psd-layer-ai.md)
- [M5：绑定与构建](./superpowers/plans/2026-11-27-phase2-m5-rig-build.md)
- [M6：集成与门禁](./superpowers/plans/2026-11-27-phase2-m6-integration-gate.md)
- [Phase 2 Live2D UI 优化](./superpowers/plans/2026-11-29-phase2-live2d-ui-optimization.md)

Phase 2 M0–M6 已实现：Live2D 领域、四段工作台与 E2E 均已存在。实施计划只保留为历史执行材料，
不再代表待办状态。

### 历史执行顺序

1. Phase 2 M0：Live2D 项目版本、可编辑文档、构建快照和 Live2D Harness 域注册。
2. 按顺序执行 M1–M6。
3. 每个 M 计划执行一次审查；最终以 `handoff_ready` 证据结束。

Agent Harness 已按 [统一 Agent Harness 设计](./architecture/2026-11-28-agent-harness.md)
完成核心实现并持续扩展；所有阶段只向同一个 Harness 追加定义、工具、快照解析和 base 校验，不
再建运行循环。

## 3. 目录职责

| 目录                      | 内容                       | 是否进入 git |
| ------------------------- | -------------------------- | ------------ |
| `docs/architecture/`      | 当前产品与技术事实、路线图 | 是           |
| `docs/decisions/`         | 已接受的架构决策           | 是           |
| `docs/contracts/`         | 对外协议与格式             | 是           |
| `docs/api/`               | API 说明和 OpenAPI         | 是           |
| `docs/research/`          | 研究记录，不构成实现承诺   | 是           |
| `docs/templates/`         | 架构、ADR 和实施计划模板   | 是           |
| `docs/plans/`             | 历史实施材料与本地证据     | 否           |
| `docs/superpowers/plans/` | 本地逐任务实施计划（历史） | 否           |
| `docs/plans/evidence/`    | E2E 生成的证据             | 否           |
| `docs/reviews/`           | 本地评审记录               | 否           |

## 4. 文档规则

1. **ADR 优先于架构文档，架构文档优先于实施计划，实施计划优先于测试证据。**
2. 架构文档写“当前是什么”，不保留多套并行方案；历史决策由 ADR 记录。
3. 实施计划写“具体如何实现”，必须引用对应架构和 ADR。
4. 证据只证明某次运行，不产生新的产品规则。
5. 文件名使用 `YYYY-MM-DD-topic.md`；ADR 使用 `NNNN-topic.md`。
6. 文档顶部必须包含状态和日期。被取代的文档直接删除，不能在当前目录继续保留。
7. 当前实施计划采用统一结构：Goal、Architecture、Tech Stack、Spec、Global Constraints、
   Review Focus、File Structure、Tasks、Exit Criteria。
8. 代码注释仍只解释实现设计，不引用文档路径或计划任务。

新增文档使用：

- [架构模板](./templates/architecture.md)
- [ADR 模板](./templates/decision.md)
- [实施计划模板](./templates/implementation-plan.md)

## 5. Live2D 特殊说明

旧数据模型与总架构中仍保留少量 Live2D 历史章节。它们只用于解释迁移来源，不构成实现依据。
Live2D 当前实现以以下文档为准：

- [可编辑文档数据模型](./architecture/2026-11-27-live2d-document-model.md)
- [四段工作台](./architecture/2026-11-26-live2d-four-stage-workbench.md)
- [Agent Harness](./architecture/2026-11-28-agent-harness.md)
