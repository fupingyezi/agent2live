# ADR 0016: Live2D 图层与绑定优化采用单 Agent 工具循环

状态：已接受

日期：2026-12-19

## 背景

`live2d.layers.optimize` 与 `live2d.rig.optimize` 曾用运行时 pipeline 把固定阶段
（analyze → script/edit → validate → verify）串起来。阶段控制流、提示词规则和多个子 run
的隔离把拆分子任务当成单任务控制流，造成两个问题：

- 模型看不到前一个阶段的工具结果、预览图片和失败细节，自我纠错只能由宿主在阶段之间重新起子
  run；验证结果还被当成候选门禁，单个 verifier 误报或空输出就会清空或丢弃结果。
- 脚本类提示词把算子选择与操作拼装写成固定步骤；验证、收尾 adapter 和前端候选卡又各自重复
  检查，用户无法决定结果，内部校验问题进入产品 UI。

ADR 0014 引入的 `pipeline` 运行时与 CLAUDE/Codex 工作流引擎的确定性脚本编排本身是有效的，
适合作为真正多 Agent 分解、并行覆盖和独立审查的编排层；问题是它被当成单任务编辑的固定控制流。
图层/绑定编辑属于单 Agent 工具循环任务：模型应在同一个 run 内读取文档和图片、调用确定性
算子、查看预览/校验结果并自行修正，最终把提案交给用户决定。

项目内其他工作流经过核对：准备阶段审计是确定性脚本 + 单 Agent 视觉检查的合流，用户显式确认
警告或接受风险；立绘提示词 Agent 使用 `outputGuard` 输出修复；桌宠与核心定义是单 Agent；
图层导入/分解、PSD 解析、脚本审计、角色板生成与图像生成是确定性 workflow。它们保持现状。

## 决策

1. **`live2d.layers.optimize` 与 `live2d.rig.optimize` 改为 `kind: 'single'` 的单 Agent
   工具循环**，复用 `@agent2live/agent-runtime` 现有模型循环、工具调用、事件持久化、重放、
   预算与快照机制；不新增第二套 Agent 循环。
2. **确定性能力保留为工具与宿主安全校验**：
   - 图层新增 `layer.validate`（`live2d-layer-validation/1`），绑定新增 `rig.validate`
     （`live2d-rig-validation/1`）；两者只返回结构化 `block` / `warning` issues，不写文档、
     不落候选，供模型自检与收尾共用。
   - 删除图层 analyze/script/verify 与绑定 analyze/edit/verify 子定义、固定 pipeline 函数及
     对应临时结果 schema；图层定义版本升到 `7.0.0`（Skill `1.5.0`），绑定定义版本升到 `3.0.0`。
3. **验证分层**：
   - 硬安全：操作 schema 不可解析/不可应用、资产 provenance/类型/尺寸、锁定层、切分线确定性约束、
     绑定未知图层/重复 id/非法范围/父链环/AI 修改 binder state、基底 hash/row version 冲突以及
     candidateState schema 非法，继续阻断落候选或接受。
   - 内部质量提示：目标层/目标部件范围外、缺少必需图层角色、`validation.passed=false` 的文档质量
     项、AI 验证/预览观感结论，只作为工具 `warning` 或审计数据，不阻断候选落库、展示与用户接受。
   - 用户/产品决策：用户接受/拒绝 AI 候选、准备阶段确认/接受风险、阶段验收条、构建与交付能力
     门禁保持显式用户动作或真实能力检查。
4. **adapter、接受接口与 UI 不再重复裁决内部质量**：
   - 删除 adapter 的 `verifyChildrenPassed`、目标范围跳过和 `validation.passed` 跳过；
     `edit_runs.accept` 只校验 preview_ready、基底 row version/base hash、candidateState 可解析与
     状态 CAS，不再复检 `validation.passed`。
   - `PsdView` 候选审查缩减为就绪/基底/归属检查并修复 `layerCandidateDiff` 的相对排名比较；
     `LayerAssistant` 移除校验胶囊、检查列表、越界和 degraded 提示。
   - `LayerView` 导入/分解候选只保留就绪、归属、基底与 schema 可读性边界；文档阶段的
     `layerGateItems` 仍显示产品完成度。`RigAssistant` 移除 `validationList`，只保留候选摘要、
     预览与根因卡片。
5. **保留 ADR 0014 的 pipeline 运行时**：以后需要多方案并行生成、独立多视角审查等真正多 Agent
   编排时，按 Claude `Workflow` 的方式让主 Agent/宿主调用 pipeline，stage 内是完整 Agent，输出作为
   数据回到主 Agent 或用户，不作为固定单任务阶段或候选门禁。
6. **不提供旧 pipeline 双轨兼容**：旧版本未完成 run 不恢复，历史记录只读保留。

## 备选方案

- **在旧 pipeline 外加有界重试（verify 失败后重新运行 script）**：仍保留固定阶段图、子运行隔离
  与 verify 门禁，模型看不到原始工具观察与图片，控制流仍可脱离模型按模板执行；不采用。
- **移除所有确定性校验，完全由用户目测**：会允许写入锁定层、非法资产/尺寸、切分线违规或不可
  应用操作；不采用。
- **把准备阶段、立绘提示词、图层分解等所有定义统一改成单 Agent**：这些工作流要么是确定性
  算法步骤，要么已是单 Agent + 输出 guard/用户决策；改造无收益且增加行为漂移风险；不采用。

## 后果

- 图层与绑定优化运行不再产生固定阶段 child run；工具调用、工具结果、图片与校验 issues 在同一
  模型上下文中连续流动。
- 候选卡的内部校验 UI 被移除；`validation.passed` 等质量状态仍保留在文档/candidate 审计数据中，
  供阶段验收或诊断使用，不阻断用户接受。
- `layer.validate` 与 `rig.validate` 的工具输出进入模型上下文与运行事件；两套安全规则分别集中在
  `layer-proposal-validation.ts` 与 `rig-agent-validation.ts`，工具和 adapter 共用。
- 绑定生产预览能力仍按 ADR 0013 门禁：不可用时 `RigAgentService.start` 继续返回
  `LIVE2D_BINDER_UNAVAILABLE`。
- 需要迁移旧的图层/绑定定义与测试，移除对子 run 验证门禁和旧 schema 的依赖；旧未完成 run 不再
  恢复。

## 关联

- 架构文档：[全项目统一 Agent Harness](../architecture/2026-11-28-agent-harness.md)、
  [Live2D 四段工作台](../architecture/2026-11-26-live2d-four-stage-workbench.md)、
  [工具契约](../architecture/2026-11-08-tool-contracts.md)
- 实施计划：`docs/plans/Live2D-Agent工作流与校验边界改造方案-2026-12-19.md`
- 取代或被取代：调整 [ADR 0014](./0014-agent-pipeline-orchestration.md) 在图层/绑定优化上的使用
  范围；ADR 0014 的 pipeline 运行时与取舍继续有效
