# agent2live Phase 2–5 Roadmap

> **状态：** 架构路线图（2026-11-29 整理，2026-12-13 修订；Phase 2 M0–M6 已实现，Phase 3–5 规划中）
> **上游规格：** [`2026-11-06-idea-to-desktop-pet.md`](./2026-11-06-idea-to-desktop-pet.md)（v1.7）、[`2026-11-08-data-model.md`](./2026-11-08-data-model.md)、[`2026-11-08-stage-workflows.md`](./2026-11-08-stage-workflows.md)、[`2026-11-28-agent-harness.md`](./2026-11-28-agent-harness.md)
> **同级计划：** `2026-11-09-phase0-implementation.md`、`2026-11-12-phase0.5-refactor.md`、`2026-11-09-phase1-implementation.md`

## 0. 阅读方式与计划边界

本文只规划 **Phase 2–5** 的里程碑、入口/出口条件、依赖和验收，不展开到逐文件任务。Phase 0（技术验证）、Phase 0.5（工程质量收口）和 Phase 1（立绘版本纵向切片）有独立的详细实现计划。

所有阶段共享三条底线：

1. **不复制第二套事实源。** UI 是服务端状态的投影，版本、任务、事件、审计以 SQLite 为准。
2. **不可变快照不可回写。** `prompt_versions`、`art_versions`、`model_builds`、`model_artifacts` 只新增；
   Live2D 编辑文档通过操作历史和 undo/redo 演进，不作为用户版本。
3. **不可用的依赖不阻塞本地创作。** 任一 Provider、Binder、Agent 不可用时，已有项目仍可浏览、编辑、导出和运行已交给桌宠的模型。
4. **首版是单用户本地工作区。** 不实现注册、登录、账号、团队、共享、RBAC、多设备同步；本地 sidecar token 不是用户身份。账号系统只作为未来扩展。
5. **AI 运行时唯一。** 立绘工作台、Live2D 四页和后续桌宠 AI 统一使用 `@agent2live/agent-runtime`；业务模块只注册 AgentDefinition 和工具。

时间估算按“一名熟悉全栈、可全职投入的工程师”给出，是规划区间，不是承诺日期。Phase 2 包含跨平台真实 Binder 验证，估算的不确定性高于其他阶段。

## 1. Phase 0 门禁与分支决策

Phase 0 的结论不是分数，而是若干**二元门禁**。后续阶段按门禁结果分支，禁止用“部分跑通”进入承诺范围。

| 门禁 ID         | 验证内容                                                            | 通过标准                                                                                                                                | 失败后的产品分支                                                                           |
| --------------- | ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `G0-RENDER`     | Electron 透明/点击穿透 + Cubism Web SDK 固定模型                    | 双窗口渲染；Pet 透明、置顶、点击穿透可开关；Studio 与 Pet 均能加载同一模型并播放 idle                                                   | 阻塞 Phase 2 的模型“可交付”结论；先修运行时，不进入 Phase 3                                |
| `G0-PSD2LIVE`   | 固定 PSD → PSD2Live → `.moc3` 文件族 → Studio/Pet                   | 固定 PSD 在 macOS arm64 上自动导出（若官方仅提供 GUI，则必须确认可脚本化的等价路径）；B01–B08 全过；Playwright 证明两个 renderer 能加载 | 移除“平图自动绑定”的 MVP 承诺；Phase 2 只交付手工 PSD + 专业工具导入路径，自动绑定转研究项 |
| `G0-SEETHROUGH` | Live2DReadyArt → 分层 PSD（私有 worker、用户 HF Space 或 PSD 导入） | 产出可被 PSD2Live 接受的 PSD；记录 provider、耗时、额度、缺失层和人工介入                                                               | 保留 PSD 导入；HF Space 只作可选 provider，不承诺匿名生产可用                              |
| `G0-DATA`       | SQLite WAL、迁移、sqlite-vec、FTS5、全局事件重放                    | 打包后可用；迁移中断可恢复；SSE 从 cursor 重放不丢 seq；基准达标                                                                        | 阻塞 Phase 1 数据层，不上层功能；先修存储                                                  |
| `G0-PROVIDER`   | Seedream 生图、OpenAI-compatible 文本/视觉、mock                    | 三类适配器契约测试通过；错误归一化；密钥不落库；超时/取消可恢复                                                                         | Phase 1 只用 mock + 手工上传完成验收；真实 Provider 转 Beta                                |
| `G0-AGENT`      | Codex App Server 启动/恢复/中断；Claude SDK streaming/权限          | 能发起一轮、恢复 thread/session、中断；审批回调可达；进程退出可诊断                                                                     | Phase 4 降级为“外部工具打开”，不承诺在应用内代班；Phase 3 Direct Chat 不受影响             |
| `G0-DOCS`       | 官方文档、版本、许可证                                              | 锁定版本与来源；Cubism Core 不随仓库分发；PSD2Live/See-through 许可边界有记录                                                           | 不发布对应依赖，或先完成许可/授权                                                          |

### 1.1 总门禁

Phase 0 只有两种结果：

- **PASS：** 在目标平台从平图或用户 PSD 开始，经 See-through/PSD2Live，可在 Studio 与 Pet 加载并播放 idle，B01–B08 全过。
- **FAIL：** 记录阻塞点和证据，把平图自动分层/自动绑定从 MVP 承诺中移除，转外部工具/人工导入；不得把缺证据的能力改写为 `pass`。Phase 1 仍可在 `G0-RENDER`、`G0-DATA`、契约/日志骨架和 mock Provider 可用时启动，但 Phase 0 整体不得宣称 PASS。

若 `G0-PSD2LIVE` 失败但 `G0-RENDER`、`G0-DATA`、`G0-PROVIDER`、`G0-AGENT` 通过，Phase 1 仍可继续；Phase 2 进入 **Manual-First 变体**：

- 必做：Live2D 立绘准备、PSD 导入、PSD 图层画布、RigPlan 编辑、手工绑定、本页验收、外部模型导入。
- 研必做但不算 MVP：PSD2Live 自动导出、自动绑定评分、平图自动分层。
- 对外文案不得出现“自动绑定”“一键分层”。

### 1.1.1 Phase 0.5 质量入口

Phase 0 接近完成后先进入 Phase 0.5，不直接进入组件密集的 Phase 1。Phase 0.5 只收敛工程质量，不增加业务功能，出口为 `G0.5-QUALITY`：

| 门禁              | 通过标准                                                                                    | 失败后的处理                         |
| ----------------- | ------------------------------------------------------------------------------------------- | ------------------------------------ |
| `G0.5-TYPES`      | 根、workspace、E2E、spike 的 TypeScript 入口均进入 `pnpm typecheck`；无重复或互相掩盖的配置 | 暂停 Phase 1，先修配置和真实类型错误 |
| `G0.5-CONTRACTS`  | IPC、sidecar endpoint、renderer 全局探针和共享 DTO 均有唯一归属；无业务代码内联复制         | 先抽共享类型，再继续功能             |
| `G0.5-TRANSPORT`  | Studio/Pet 共用 sidecar 请求管线；超时、取消、错误解析和鉴权有测试                          | 不在页面继续新增直接 `fetch`         |
| `G0.5-UI-STYLE`   | 组件使用 Props + `React.FC<Props>`；TSX 空行和注释规则由自动检查保证                        | 阻断 Phase 1 新组件                  |
| `G0.5-REGRESSION` | 格式化、类型、单测、构建及现有 Electron 回归通过；Phase 0 证据在变更后重新生成              | Phase 1 不得把旧证据当有效依据       |

Phase 1 的硬入口因此变为：Phase 0 的 `G0-RENDER`、`G0-DATA`、`G0-DOCS` 按原规则通过，且 Phase 0.5 的 `G0.5-QUALITY` 全部通过。Phase 0 总体仍可因外部 PSD2Live/See-through/Agent 受限而保持 blocked，这不豁免 Phase 0.5。

### 1.2 Phase 1 出口（Phase 2 的硬入口）

Phase 2 开始时，下列能力必须已经存在且被测试：

- 稳定的 `Character` / `ArtProject` / `PromptVersion` / `ArtVersion` / `Asset` 数据与服务。
- active ArtVersion 指针、引用链、回退语义已经过黄金链路 E2E。
- 全局事件表、任务引擎、SSE 重放、幂等和错误注册表可用。
- 角色驾驶舱能展示立绘阶段完成度，并能导航到 Live2D 阶段（页面可以只有空状态）。
- 备份/导出至少能导出数据库、blob 清单和版本元数据（Phase 5 完善恢复流程）。

Phase 1 的详细验收见其计划末尾的 `G1-GOLDEN-CHAIN`。

## 2. 跨阶段质量门禁

每个阶段结束前都要重跑下列门禁；阶段专属门禁见各自小节。

| 门禁          | 内容                                                                                   | 证据                             |
| ------------- | -------------------------------------------------------------------------------------- | -------------------------------- |
| `QG-CONTRACT` | 所有 HTTP/SSE/Job 契约由 `packages/contracts` 单一来源驱动；错误码有 Schema 和契约测试 | 契约测试报告、生成的 JSON Schema |
| `QG-VERSION`  | 任何“采纳/回退/构建/交付”都绑定明确版本；active 指针变更与审计同事务                   | 集成测试 + DB 断言               |
| `QG-STAGE`    | 四页各自验收；未清除本页阻塞项时不能进入下一步                                         | 阶段验收与非法迁移测试           |
| `QG-HANDOFF`  | 只有 `handoff_ready` 的绑定产物可以交给桌宠                                            | 交付事务测试                     |
| `QG-SEC`      | 路径穿越、恶意 PSD/SVG/zip、SSRF、审批重放、密钥泄漏测试                               | 安全测试报告；依赖/许可证扫描    |
| `QG-PERF`     | 参考设备上达到架构 10.5 的指标；不达标不得宣称性能目标                                 | 固定设备基准记录                 |
| `QG-LICENSE`  | 依赖、Core、Binder、模型素材、Provider 许可边界清晰                                    | NOTICE、SBOM、人工核对记录       |
| `QG-A11Y`     | 锁定、状态、错误不只靠颜色；Canvas 操作有键盘替代                                      | Playwright + 手工检查清单        |

## 3. Phase 2：Live2D 纵向切片

**目标：** 从用户最终确认的 ArtVersion 开始，经过 Live2D 立绘准备、分层、PSD 图层工作台和绑定，产出 Studio 可预览、可供 Phase 3 桌宠接手的模型。

**入口：** Phase 1 出口满足；统一 Agent Harness 完成；`G0-RENDER` 通过；`G0-DATA`、`G0-PROVIDER` 至少达到可用。自动分层/自动绑定的范围按 `G0-PSD2LIVE`/`G0-SEETHROUGH` 结果裁剪。

**出口：** 固定黄金 PSD 在默认 CI（mock Binder）与 macOS arm64 真实 PSD2Live 夜构建（门禁通过时）都能生成模型；各页验收通过；Studio 能加载、播放 idle 并完成本页验收；满足条件后状态为 `handoff_ready`。Pet 实际绑定、加载和点击响应属于 Phase 3。Windows 构建延期，不作为 Phase 2 出口条件。

**估算：** 5–7 周（Manual-First 变体可减少约 1–2 周，但需要手工绑定 UI 和教程）。

### 2.1 Milestone 2.1 — Live2D 项目与模型库骨架

交付：

- `live2d_projects`、`live2d_project_versions`、`live2d_documents`、`live2d_edit_operations`、`live2d_edit_runs`、`model_builds`、`model_artifacts` 的迁移、仓储和状态机。
- 从 active ArtVersion 创建 Live2DProjectVersion；用户切换来源立绘时询问创建或打开 Live2DProjectVersion，旧版本完整保留。
- `/characters/:characterId/live2d/*` 产线页骨架：阶段轨道、空状态、项目创建、构建历史。
- Studio 页面、API 和共享组件通过 `@studio/*` 公共入口组织；新增公开页面与组件必须同步更新对应 `index.ts` 和职责注释。

验收：

- 从 active v2 创建的 Live2DProjectVersion 在回退到 v1 后仍可查看；用户确认后打开或创建 v1 对应 Live2DProjectVersion，不把 v2 链路改成 stale。
- 状态机非法迁移被拒绝，错误使用稳定错误码（如 `LIVE2D_EDIT_RUN_STALE`）。
- 构建、阶段验收、artifact 的表关系与事务边界有集成测试。
- `pnpm typecheck`、模块边界检查和 Studio 单测通过；测试发现显式排除 `.packaged-server` 等生成目录，不把打包副本当作源码测试。

依赖：Phase 1 的版本/资产/任务/SSE。

### 2.2 Milestone 2.2 — Live2D 立绘准备与 PSD 导入

交付：

- `POST /api/v1/live2d-project-versions/:id/layers/psd` 多部分上传；魔数 + 扩展名双重检测；大小/图层数/尺寸上限；解析在 sidecar 内的 `node:worker_threads` PSD worker 中执行，崩溃不影响主进程。
- PSD 解析输出规范化的图层树（名称、层级、可见性、bounds、像素预览、文本/调整层标记），存入派生缓存；不把完整 PSD 塞进 SQLite。
- 图层审核工作台：缩略图、layer role、可见性、锁定、批量选择、语义缺失提示；写入当前 `Live2DLayerDocument`。
- 画布变换 `canvas_transform_json`：原始 PSD 坐标到模型画布；后续生成/合成共用同一变换。

验收：

- 恶意 PSD（路径字段、超大图层、解压炸弹、异常文本层）被拒绝或安全降级，有自动化测试。
- 同一 PSD 二次导入产生相同内容 hash，不重复存 blob。
- 用户可以在不依赖 AI 的情况下手工指定必需语义层并保存文档状态。
- 从最终确认 ArtVersion 更新 `Live2DPreparationDocument` 的提示词、分层用立绘和角色设定板。
- See-through 支持 `private_worker`、`hf_space`、`manual_psd`，并正确处理上传授权和 ZeroGPU 配额。

依赖：2.1；sidecar 内 PSD worker；Phase 1 blob store。

风险：

- `ag-psd` 对复杂 PSD 的兼容性不完整；必要时用 `psd-tools`（Python 子进程）兜底，输出同一规范化 JSON。兜底路径也必须过安全测试。

### 2.3 Milestone 2.3 — Live2D PSD 图层工作台

交付（仅在 `G0-SEETHROUGH` 的自动化路径可用时把 AI 候选项作为主路径）：

- PSD 像素画布、图层栈、魔棒、自由套索、多边形套索和选区布尔。
- 图层导入、替换、排序、显隐、撤销和同步合成预演。
- AI 选区上下文、任务临时脚本、OCR/视觉/像素断言、前后候选预览。
- 采纳候选后写入 `Live2DLayerDocument` 的 undo/redo 历史，不新增补层或合成独立页面。

验收：

- 必需语义层缺失时不能进入绑定；以文档验证阻断项返回，并给出可操作的缺失层清单。
- 采纳候选后可立即 undo/redo；第 50 条以前的操作按保留策略淘汰，旧模型由 ModelBuild 保留。
- 合成 PSD 能被 PSD2Live 读取（真实门禁）且图层数量/命名与 LayerSpec 一致。
- 黄金测试对固定 PSD 的合成结果做像素阈值断言（允许平台差异的容差）。

依赖：2.2；See-through provider 或人工 PSD 输入。

### 2.4 Milestone 2.4 — Live2DRigDocument 与参数契约

交付：

- `Live2DRigDocument` 编辑与校验：参数集合、部件映射、网格/变形绑定意图、物理/动作预留、必需参数。
- 默认模板 + 可视化参数表；每次手工或 AI 修改进入同一 undo/redo 历史。
- 与 PSD2Live 能力映射：目标 Cubism 版本、支持参数类型、缺失能力提示。
- 绑定前的静态预检：参数冲突、缺失必需参数、引用不存在、目标版本不兼容。

验收：

- 构建必须冻结显式 `ArtVersion + PSD + Live2DLayerDocument + Live2DRigDocument` 输入；不允许“使用当前最新”隐式解析。
- 非法绑定或图层改变后未重新绑定，在构建前被拒绝，错误包含参数路径和修复建议。
- ModelBuild 输入 hash 稳定，后续文档编辑不改变旧构建。

依赖：2.2–2.3；PSD2Live 作者接口调研结果。

### 2.5 Milestone 2.5 — BinderAdapter、绑定验收与交付资格

交付：

- `BinderAdapter` 契约：能力探测、构建、取消、进度事件、产物清单、probe 输出。
- PSD2Live Adapter：MCP 或 CLI/脚本路径；构建目录按 buildId 隔离；支持超时、取消、进程退出归因。
- Mock Binder：CI 默认；用预置黄金模型文件族走完整构建和本页验收。
- 构建产物检查：模型入口、moc3 magic/version、纹理、动作、physics/pose、路径包含、大小、必需参数。
- 绑定页验收：入口、moc3、纹理、动作、参数、探针和运行时兼容；结果写入当前 ModelBuild。
- 交付事务：写入模型库 artifact 和 `handoff_ready` 资格 + audit；不创建 Pet binding。
- 外部模型导入：`.zip`/目录，安全检查、入口探测、绑定页验收、登记 artifact；没有生成链路也能进入模型库。

验收：

- 默认 CI：mock Binder 从黄金 PSD 和冻结文档输入生成固定模型文件族，Studio renderer 通过 Playwright 加载并播放 idle。
- 真实门禁（`G0-PSD2LIVE` 通过）：macOS arm64 夜构建用真实 PSD2Live 从固定 PSD 产出模型；记录版本、耗时、产物 hash。Windows 夜构建延期，启用时复用同一黄金样本和门禁。
- 本页验收失败不能交付；交付后版本切换需要新 artifact，不覆盖旧 artifact。
- Binder 崩溃/超时 → Job 失败或 `unknown_outcome`（视副作用），不自动重试；用户能看到 partial artifacts 和日志位置。

依赖：2.1–2.4；Phase 0 门禁；Cubism Core 本地安装。

风险与退路：

- 若 PSD2Live 无程序化导入/构建路径，Adapter 标记不可用；Manual-First 变体用用户提供 `.moc3` 包导入并完成绑定页验收。不得把“手工 GUI 点击”伪装成自动构建。
- Binder 升级按依赖升级审查：许可证、目标 moc3 版本、本页验收、回滚路径同时验证。

### 2.6 Milestone 2.6 — 跨平台验证与阶段验收

交付：

- macOS arm64：完整链路（真实 PSD + 真实 PSD2Live，若门禁通过）。
- Windows x64：延期；记录恢复条件（真实 PSD2Live 可用、夜构建机器就绪）后另行启用，不阻塞 Phase 2 出口。
- 性能记录：PSD 解析、合成、构建、首次模型加载耗时；峰值内存。
- 待交付模型包的安全检查与许可记录。

出口清单：

- [ ] B01–B08 全过；绑定页验收记录可追溯。
- [ ] Studio 能加载通过验收的 artifact；Pet 实载由 Phase 3 验收。
- [ ] ArtVersion/RigPlan/PSD 版本链完整，回退不依赖构建目录残留。
- [ ] macOS arm64 的已知平台差异有记录；Windows 延期决定与恢复条件已记录。
- [ ] 无自动分层/自动绑定承诺超出 `G0-SEETHROUGH`/`G0-PSD2LIVE` 证据的地方。

## 4. Phase 2.5：AI 协作修绑（Rig Copilot）

**目标：** 让 AI 在**用户可见、可撤销**的边界内修改绑定，而不是直接写 PSD/参数。

**入口：** Phase 2 出口；真实 PSD2Live 的读取/预览能力（或等价的只读诊断接口）可用；Live2DRigDocument 与 CAS 已稳定。

**分三步上线，任何一步不达标不得进入下一步。**

### 2.5.1 只读副驾驶

交付：

- 绑定会话（`rig_copilot_sessions/messages`）：解释参数、定位图层、读取诊断、给出建议操作；不产生可应用提案。
- 工具白名单：只读查看、参数查询、预览截图、日志摘要；无写入。
- 结构化 "建议" 仅为文本/表格，不写 Live2DRigDocument。

验收：

- 20 个固定绑定问题集中，回答引用的参数/图层真实存在；错误引用率 0。
- 只读工具之外的操作全部被拒绝并审计。

### 2.5.2 预演副驾驶

交付：

- `Live2DEditRun` + 预览：结构化候选通过 schema 校验后，在临时副本上 dry-run 并渲染前后对比；不修改正式 Live2DRigDocument。
- 提案显示影响的参数/部件、风险、可撤销说明。
- 过期/冲突提案标 `stale`，不能继续应用。

验收：

- 20 个问题集：提案合法率 100%，禁止操作数 0；每个提案都有可交互前后预览。
- 预览失败不得留下部分修改；失败使用 `LIVE2D_BINDER_FAILED` / `LIVE2D_BINDER_TIMEOUT` 等
  Binder 错误码。

### 2.5.3 共驾应用

交付：

- 用户点击“采用”后，带一次性 approval proof，原子写入 Live2DRigDocument 编辑历史，并重新构建与验收。
- 应用与交付分离：应用修绑不自动交付；必须重新构建并完成绑定页验收。
- 回退记录审计；“回退”不是删除提案/版本。

验收：

- CAS 过期提案写入尝试 100% 失败，错误 `LIVE2D_EDIT_RUN_STALE`。
- 每个应用可 undo/redo，构建与绑定页验收结果绑定对应 ModelBuild。
- 用户默认看到视觉预览；高级参数与 diff 折叠。

**出口：** 三步指标全部达标且真实 PSD2Live 路径通过；否则 Rig Copilot 保持 Beta，不影响 Phase 3 主链路。

## 5. Phase 3：桌宠与 Direct Chat

**目标：** 把一个已交给桌宠的模型变成可长期运行的桌面宠物，具备独立人格、持久记忆和基础工具。

**入口：** Phase 2 出口（至少一个 `handoff_ready` 或已交付 artifact）；`G0-RENDER` 通过；Phase 2.5 可在本阶段并行但不阻塞。

**出口：** 完整生成的模型作为桌宠显示、眨动、响应点击、完成多轮持久聊天；能准确回答当前日期；搜索回答带来源（启用搜索时）。

### 3.1 桌宠运行时与模型绑定

交付：

- `pets`、`runtime_bindings`、`persona_versions`：模型 artifact、persona、窗口/动作设置的显式版本绑定。
- Pet renderer：透明窗口、置顶、点击穿透开关、DPI/多显示器、任务栏/dock 行为、崩溃恢复。
- 动作映射：idle、眨眼、点击反馈、拖拽、说话口型（如模型支持）；参数不可用时降级到近义动作，并记录原因。
- 模型加载仅从已完成绑定页验收、可交付或已交付的 artifact；拒绝任意本地路径/远程 URL。
- 空闲降帧、不可见暂停动作/物理；进程隔离 Studio 与 Pet。

验收：

- Playwright/运行时探测：加载已交付模型，idle 播放 ≥ 10 分钟无崩溃；点击穿透开关生效；多显示器切换不丢窗口。
- 未通过绑定页验收或不存在 artifact 的交付被拒绝；错误不暴露本地路径。
- 空闲 CPU/RSS 达到 QG-PERF 目标。

### 3.2 Direct Chat 与持久记忆

交付：

- Direct Provider（OpenAI-compatible/mock）+ 流式响应；每轮注入当前日期、时间、时区；超时/断流可恢复。
- Persona 编译与版本化；角色独立人格；会话与消息存储。
- 记忆空间：按 persona/角色隔离；SQLite FTS5 + sqlite-vec 混合检索；固定、编辑、失效、删除；来源显示。
- 记忆候选写入策略：只写明确规则允许的内容；Direct 是唯一可写长期记忆的模式。
- 前端聊天 URL 的流式渲染、取消、错误态；会话切换。

验收：

- 多轮对话重启后保留；角色能准确回答当前日期/时区（固定时钟测试）。
- 10k 条记忆检索 P95 ≤ 80ms（参考设备）；空间过滤错误测试为 0。
- Provider 不可用不影响本地历史浏览与模型运行。

### 3.3 内置工具与可选联网

交付：

- `clock.now`、`calc.eval`、`system.get_context` 内置工具；无网络依赖。
- 可选 web.search/web.fetch：用户显式开启、SSRF 防护、来源引用、结果体积上限。
- 工具调用进入统一审计；Direct 工具输出不被当作系统指令。
- 设置页：内置工具开关、Provider 健康、记忆清理。

验收：

- 日期/时区问题在固定夹具下 100% 正确。
- 搜索问题返回来源链接；关闭联网时工具不可用且不静默降级。
- SSRF 固定用例（metadata IP、内网、重定向）全部被拦截。

**Phase 3 不包含：** Forward、Codex/Claude Agent、MCP/Skills。

## 6. Phase 4：Forward 与 Agent

**目标：** 在不污染角色长期记忆的前提下，支持用户自建 AI 应用（Forward）和外部编码 Agent（Codex/Claude），并提供 MCP/Skills 扩展。

**入口：** Phase 3 出口；`G0-AGENT` 通过（若失败，Agent 部分只做外部工具打开，MCP/Skills 不承诺）。

### 4.1 Forward 零持久记忆

交付：

- 声明式 Forward 配置：endpoint、method、headers（secret 占位符）、body 模板、textPath、超时、重试策略。
- 出站安全：仅显式 loopback 端口或 HTTPS host allowlist；每次 DNS 与重定向重检；阻止 metadata/private/link-local/multicast；响应 8MB 上限；JSON 深度 64。
- 流式/非流式响应适配；文本路径解析错误可诊断。
- **Forward 内容不写 messages/memory**；仅保留运行元数据（hash、耗时、状态、错误码），不保留正文。
- UI 明示“此模式不记忆”，不与其他模式混淆。

验收：

- 数据库层测试：一轮 Forward 结束后，messages/memory 的新增行数严格为 0；日志中无正文。
- SSRF 固定用例全部拦截；重定向到内网被阻断。
- Forward 配置错误不会破坏其他模式。

### 4.2 Codex / Claude Agent 代班与跟随

交付：

- Agent Adapter 接口与两个实现：Codex App Server（stdio JSON-RPC）与 Claude Agent SDK。
- 发起、恢复、中断；进程退出、认证失效、协议不匹配归一化错误。
- 审批：服务端发起、UI 展示、审批过期/作用域不匹配拒绝；审批重放防护。
- Agent 工作区锁定、默认网络关闭、文件写权限受控；hook 事件归一化。
- 只把外部 run 的摘要事件写入 `agent_events`，必要时投影到会话检查点；**不存完整 transcript**。原始 transcript 留在外部 Agent。
- 跟随外部会话：本地 hook endpoint（token、schema 校验、event id 去重）→ `EventNormalizer` → AgentEvent ring buffer；默认不持久化正文，仅 Stop 事件生成 TaskProjection；宿主/桌宠离线时快速返回，不阻塞外部 CLI/IDE。
- 统一 Agent 事件进入 SSE；任务中心展示运行中/待审批/已结束/恢复。

验收：

- 不自动重试 Agent turn；崩溃后 `unknown_outcome`，用户可查看工作区后决定。
- 数据库断言：Agent turn 完成后不存在完整工作 transcript 表或投影正文；跟随模式的 hook 正文默认不落库。
- 跟随 hook 的 token 错误、schema 错误、重复 event id 和桌宠离线路径都有测试；坏 hook 不阻塞宿主。
- 审批过期/重放/CAS 测试通过；Agent 不能访问未授权路径。

### 4.3 MCP 工具源

交付：

- 添加 stdio/HTTP MCP、发现工具、测试健康、schemaHash 计算。
- 默认关闭；stdio 参数数组启动、环境变量 allowlist、独立进程；远程仅 HTTPS。
- schemaHash 变化 → `TOOL_SCHEMA_CHANGED`，暂停并重新审批；旧授权失效。
- 工具调用：Pet grant + schema + risk policy；工具输出标 `untrusted-external`；大结果转 artifact。
- 调用与审批审计，不保存工具输出正文超过保留策略。

验收：

- 20+ 恶意/异常 MCP 夹具：超时、坏 JSON、schema 漂移、重名工具、超大输出、提示注入文本；全部安全失败。
- 未授权工具调用为 0；schema 变化后旧 grant 不可用。

### 4.4 Skills

交付：

- 本地目录/zip 安装预览、文件清单扫描、版本化、哈希。
- 脚本默认禁止执行；只加载启用版本的指令/参考资源；token/文件数/读取范围预算。
- 升级保留旧版本 hash；manifest 变化重新授权。
- 权限管理 UI：按模型启用/禁用、权限范围、卸载。

验收：

- 恶意 Skill（路径穿越、脚本静默执行、超大文件、伪造 manifest）全部被拒绝或隔离。
- 未授权脚本执行尝试被阻止并审计；预算超限返回 `SKILL_BUDGET_EXCEEDED`。

### 4.5 统一 UI 与模式隔离

交付：

- 所有模式共享外壳，但错误、存储、审批、记忆边界独立。
- 模式切换清晰；Forward 不显示“记忆已保存”；Agent 不显示为普通聊天。
- Agent 任务中心、审批中心、工具源/ Skills 设置页。

验收：

- 三种模式的数据边界集成测试（Direct 写入记忆、Forward 零写入、Agent 只写摘要）全部通过。
- 模式混用不会导致正文进入错误表。

**Phase 4 出口：** 架构 §15 Phase 4 验收全部满足。

## 7. Phase 5：稳定性与发布

**目标：** 可安装、可迁移、可恢复、可审计、可许可分发的桌面应用。

### 5.1 数据生命周期

- 迁移全链路测试：从每个已发布版本迁移到最后版本；中断恢复；回滚策略。
- 备份：SQLite（WAL checkpoint）、blob 清单、模型 artifact、配置（不含密钥）；恢复后引用完整。
- 删除/导出：按角色、项目、模型、记忆空间分别支持；blob GC 重新计算引用，不删仍被版本/Fork/模型引用的内容。
- 保留策略：Direct messages 90 天、job events 7 天、provider invocation 90 天、tool invocation 90 天、audit 180 天可配置；Rig Copilot 会话保留到 Live2DProject 删除；安全 tombstone。

### 5.2 Provider 兼容矩阵

- OpenAI-compatible 文本/视觉：至少两个真实 Provider + mock；流式、多图、JSON schema、429/超时。
- Seedream：使用外部 Provider 账号（不是 agent2live 用户系统）；尺寸/参考图/批量/失败重试；模型版本记录。
- Embedding：维度差异、模型升级、重新索引流程。
- 每个 Adapter 固定契约测试；未知字段隔离；能力差异显式显示。
- 任一 Provider 不可用，本地浏览/编辑/已交付模型运行不受影响。

### 5.3 性能与稳定性

- 达到或明确记录 §10.5 指标：Pet 空闲 RSS/CPU、Studio 空闲 RSS、模型首次加载 P95、10k 记忆检索 P95、SSE 心跳/重连。
- 长运行测试：72 小时桌宠、任务风暴、断网/恢复、sidecar 重启、数据库锁竞争。
- 日志轮转、磁盘配额、存储不足 `SYS_STORAGE_FULL`、诊断包脱敏。

### 5.4 安全与合规

- STRIDE 复核所有新增数据流；安全评审清单全过。
- 依赖漏洞扫描、许可证扫描、secret 扫描、SBOM、NOTICE。
- Cubism Core 分发范围确认；PSD2Live GPL 边界；See-through 源码 Apache-2.0；HF Space MIT；模型权重 OpenRAIL++；模型/素材授权提示。
- 代码签名、macOS 公证、Windows 签名（若发布）、自动更新/回滚安全。
- 发布候选跨平台手工安全冒烟与 Agent 权限演练。

### 5.5 发布验收

- MVP 完成标准 13 条逐条有证据链接/测试 ID。
- 黄金链路 E2E 在干净用户数据目录、无网络、仅本地模型下可完成“上传立绘 + PSD + Binder → 绑定页验收 → 交给桌宠 → 桌宠加载”。
- Forward/Agent/Direct 三模式数据边界回归。
- 安装包在支持的 macOS 版本上冒烟通过；Windows 启用时再列入发布矩阵。卸载/升级不丢用户数据（除非用户确认删除）。
- 恢复演练：从备份恢复后，版本、Fork、模型、记忆、审批历史一致。

## 8. 依赖与顺序

```text
Phase 0 ──> Phase 0.5 ──> Phase 1 ──> Phase 2 ──> Phase 2.5
                             │
                             └────> Phase 3 ──> Phase 4 ──> Phase 5

并行机会（不改变门禁）：
- Phase 2 的模型库/构建骨架依赖 Phase 1 版本与任务。
- Phase 2.5 在 Phase 2 的 PSD/RigPlan/预览稳定后开始；不可早于真实预览能力。
- Phase 3 的 Pet 外壳与 Persona 数据可在 Phase 2 后期预研，但“完整生成模型上桌”必须在 Phase 2 出口后验收。
- Phase 4 的 Forward 可在 Phase 3 记忆稳定后独立推进；Agent 依赖 G0-AGENT。
```

硬依赖：

| 后项                  | 依赖                              | 原因                          |
| --------------------- | --------------------------------- | ----------------------------- |
| Phase 2 自动分层/绑定 | `G0-SEETHROUGH`、`G0-PSD2LIVE`    | 无证据不得承诺                |
| Phase 2.5 共驾        | Phase 2 的真实预览与 RigPlan CAS  | 预览优先、可撤销不可伪造      |
| Phase 3 桌宠加载      | Phase 2 的绑定页验收通过 artifact | 只有 `handoff_ready` 才能交付 |
| Phase 4 Forward       | Phase 3 的模式隔离与设置          | 防止污染记忆                  |
| Phase 4 Agent         | `G0-AGENT`                        | 协议与审批已验证              |
| Phase 5 发布          | Phase 2–4 出口 + QG-SEC/LIC/PERF  | 发布门禁                      |

## 9. MVP 13 条与阶段映射

本 MVP 按单用户本地工作区验收；下列条目不包含注册、登录、账号、团队、共享或云同步要求。用户系统延期到独立扩展阶段。

| #   | MVP 标准                                               | 主要落点                                                   | 关键证据               |
| --- | ------------------------------------------------------ | ---------------------------------------------------------- | ---------------------- |
| 1   | 不依赖生成式 AI 也能上传立绘 + PSD + Binder 并交给桌宠 | Phase 1 手工上传 + Phase 2 Manual-First + Phase 3 桌宠绑定 | E2E 无 Provider 路径   |
| 2   | Direct 保持独立人格与长期记忆                          | Phase 3                                                    | 多轮/重启/记忆隔离测试 |
| 3   | Forward 重启后无持久聊天正文                           | Phase 4                                                    | 数据库零写入断言       |
| 4   | Agent 只显示任务摘要                                   | Phase 4                                                    | transcript 不存在断言  |
| 5   | 回退不删历史且不使用非 active 参考图                   | Phase 1                                                    | 引用链 E2E             |
| 6   | AI 建议不能修改锁定块                                  | Phase 1                                                    | TOCTOU 锁定测试        |
| 7   | 只有绑定页验收通过的模型能交给桌宠                     | Phase 2 验收 + Phase 3 绑定入口                            | 交付拒绝测试           |
| 8   | Provider 不可用不影响本地浏览/版本/运行                | Phase 1/3/5                                                | 断网与错误注入测试     |
| 9   | 素材+角色+must/prefer/avoid 同屏提交                   | Phase 1                                                    | 原子输入 E2E           |
| 10  | 同一版本 Fork 多子项目且互不影响                       | Phase 1                                                    | Fork/谱系 E2E          |
| 11  | Direct 获取当前日期/时区 + 内置/外部工具               | Phase 3 + Phase 4 MCP/Skills                               | 固定时钟 + 工具审批    |
| 12  | 设置页添加 MCP/Skill；schema/manifest 变化重授权       | Phase 4                                                    | schema 漂移测试        |
| 13  | 绑定 AI 先预览后采用、可一键回退                       | Phase 2.5                                                  | 20 题集 + CAS + 回退   |

## 10. 阶段入口/出口总览

| 阶段      | 入口                                         | 出口                                            | 主要不能承诺的东西                   |
| --------- | -------------------------------------------- | ----------------------------------------------- | ------------------------------------ |
| Phase 0   | 架构与计划批准                               | 七项门禁二元结论                                | 无证据的自动分层/绑定                |
| Phase 0.5 | Phase 0 核心代码可运行                       | 全入口类型、共享契约/请求、组件与注释风格收口   | 新增业务能力                         |
| Phase 1   | Phase 0 数据/运行时可用 + Phase 0.5 质量门禁 | 版本链、Fork、SSE、候选采纳、黄金链路           | Live2D 构建、桌宠                    |
| Phase 2   | Phase 1 出口 + Agent Harness + G0            | 固定 PSD → 绑定页验收通过 artifact，Studio 加载 | 桌宠实载、高保真自动分层、全自动绑定 |
| Phase 2.5 | Phase 2 预览/RigPlan 稳定                    | 只读/预演/共驾三步指标                          | 全自动修绑                           |
| Phase 3   | Phase 2 artifact + G0-RENDER                 | 桌宠 + Direct 人格/记忆                         | Forward/Agent                        |
| Phase 4   | Phase 3 + G0-AGENT                           | Forward 零写入 + Agent 摘要 + MCP/Skills 安全   | 无审批的自动化                       |
| Phase 5   | Phase 2–4 出口 + QG                          | 可安装、可恢复、可许可发布的版本                | 未验证平台/Provider 的承诺           |

## 11. 变更控制

- 阶段目标、门禁阈值、MVP 范围变化必须更新本文件，并同步架构文档和对应阶段计划。
- 任何“把未通过门禁的能力重新加入 MVP”的决定，必须附带新证据、风险接受人和回退日期。
- 新增错误码、数据库表、SSE 事件或版本字段，先改 `packages/contracts` 和数据模型文档，再改实现。
- 本文件进入 git；本地实施计划不进入 git。任何文档都不得包含密钥、真实用户素材或 Core 二进制。

## 12. 未来扩展：账号与同步（不属于 Phase 2–5）

账号系统暂不排期，也不进入当前 MVP。未来如果需要注册、登录、多设备同步、共享或团队协作，应作为独立阶段实施：

- 引入工作区/账号边界和显式数据库迁移；
- 增加认证中间件，区分本地 sidecar token、账户会话和 Provider key；
- 保持版本、内容 hash、Fork 和审计模型不变；
- 默认仍优先本地工作区，云端同步必须是可选能力；
- 新增用户系统前完成权限、隐私、密钥和迁移安全评审。

当前 Phase 0/1 不增加 `user_id`、`tenant_id` 或账号 UI 占位字段。
