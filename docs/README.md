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
- [Agent 运行流渲染](./architecture/2026-12-07-agent-run-rendering.md)
- [Agent 扩展与编排管理技术设计](./architecture/2026-12-12-agent-infrastructure-management.md)
- [阶段路线图](./architecture/roadmap.md)

### Harness 调研

- [Claude、DeepSeek Harness 与 Codex 外部工具机制](./research/2026-12-12-harness-tool-extension-survey.md)

### 架构决策

- [ADR 索引](./decisions/)
- [ADR 0007：Live2D 项目版本](./decisions/0007-live2d-project-versions.md)
- [ADR 0008：Live2D 可编辑文档](./decisions/0008-live2d-editable-documents.md)
- [ADR 0009：统一 Agent Runtime](./decisions/0009-unified-agent-runtime.md)
- [ADR 0010：领域优先的 Sidecar 目录](./decisions/0010-domain-oriented-sidecar-layout.md)
- [ADR 0011：Agent 预算软收尾](./decisions/0011-agent-budget-soft-stop.md)

## 2. 当前 Phase 2 实施计划

实施计划属于执行工作区，位于 `docs/superpowers/plans/`，不进入 git：

- [M0：基础数据、版本与文档](./superpowers/plans/2026-11-27-phase2-m0-foundation.md)
- [M1：立绘准备](./superpowers/plans/2026-11-27-phase2-m1-preparation.md)
- [M2：工作台入口与历史](./superpowers/plans/2026-11-27-phase2-m2-workbench.md)
- [M3：PSD 与图层文档](./superpowers/plans/2026-11-27-phase2-m3-layer-document.md)
- [M4：PSD 图层 AI](./superpowers/plans/2026-11-27-phase2-m4-psd-layer-ai.md)
- [M5：绑定与构建](./superpowers/plans/2026-11-27-phase2-m5-rig-build.md)
- [M6：集成与门禁](./superpowers/plans/2026-11-27-phase2-m6-integration-gate.md)
- [Phase 2 Live2D UI 优化](./superpowers/plans/2026-11-29-phase2-live2d-ui-optimization.md)

Agent Harness 已按 [统一 Agent Harness 设计](./architecture/2026-11-28-agent-harness.md)
完成核心实现。旧简化实施计划已经删除，Phase 2 M0–M6 已按实际运行时接口重新对齐，计划状态为
“待实施”而不是“已完成”。

### 实施顺序

1. 执行 Phase 2 M0：Live2D 项目版本、可编辑文档、构建快照和 Live2D Harness 域注册。
2. 按顺序执行 M1–M6。
3. 每完成一个 M 计划执行一次审查；最终以 `phase2:gate` 和 `handoff_ready` 证据结束。

M0 不依赖模型调用；后续阶段只向同一个 Harness 追加定义、工具、快照解析和 base 校验，禁止
再建运行循环。

## 3. 目录职责

| 目录                      | 内容                             | 是否进入 git |
| ------------------------- | -------------------------------- | ------------ |
| `docs/architecture/`      | 当前产品与技术事实、路线图       | 是           |
| `docs/decisions/`         | 已接受的架构决策                 | 是           |
| `docs/contracts/`         | 对外协议与格式                   | 是           |
| `docs/api/`               | API 说明和 OpenAPI               | 是           |
| `docs/research/`          | 研究记录，不构成实现承诺         | 是           |
| `docs/templates/`         | 架构、ADR 和实施计划模板         | 是           |
| `docs/plans/`             | Phase 0/1 历史实施材料与本地证据 | 否           |
| `docs/superpowers/plans/` | 当前逐任务实施计划               | 否           |
| `docs/plans/evidence/`    | Gate 和 E2E 生成的证据           | 否           |
| `docs/reviews/`           | 本地评审记录                     | 否           |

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
