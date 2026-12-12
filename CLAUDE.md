# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 项目概览

agent2live 是本地优先的"角色创作与运行套件"：提示词 → 立绘版本 → PSD 分层 → Live2D 模型 → 桌宠。当前为单用户、单机、单本地工作区（ADR 0006），不是多用户 SaaS。

产品与技术文档全部使用中文（`docs/architecture/`、`docs/decisions/`），用户可见文案为 zh-CN。提交信息使用 Conventional Commits 带 scope（如 `feat(workbench): ...`、`fix(prompt): ...`）。

文档统一入口是 `docs/README.md`；当前事实、ADR、实施计划和证据的职责以该索引为准。

## 常用命令

```bash
pnpm install                  # Node >=22 <23，pnpm 11（corepack）
pnpm dev                      # 先构建 server，再并行启动 sidecar（watch 模式）与 Electron
pnpm typecheck                # 全仓类型检查（workspace + root + e2e + spikes）
pnpm test                     # Vitest 单元测试（node 项目 + ui-kit 项目）
pnpm test <文件路径>           # 运行单个测试文件，如 pnpm test packages/contracts/src/prompt/__tests__/prompt.test.ts
pnpm test:e2e                 # Playwright E2E（真实 Electron + mock provider，workers=1）
pnpm test:e2e workbench.spec.ts   # 运行单个 E2E spec
pnpm test:real-providers      # 真实云 Provider 冒烟（可选，需 .env 配置）
pnpm format                   # Prettier 格式化；format:check 只检查
pnpm check:structure          # 目录完成态检查（无仓库级 routes/services、无平铺契约与测试）
pnpm check:code-style         # 自研 AST 代码风格检查（见下方"强制代码风格"）
pnpm token:lint               # 设计 token 检查（无裸色值等）
pnpm check                    # 完整质量门：format + structure + code-style + agent-runtime + typecheck + test + gate
pnpm build                    # 构建全部 workspace 包
pnpm api:openapi              # 生成 / 校验 docs/api/openapi.json
pnpm native:electron          # 为 Electron 重编原生模块（better-sqlite3 等）
```

Cubism Core 文件不提交到源码仓库。构建方取得并验证许可后，应把 Core 内置进打包应用，使最终用户无需配置；开发构建可用 `node scripts/install-cubism-core.mjs /path/to/live2dcubismcore.min.js` 预置静态资源。只有未内置 Core 的构建才显示应用内文件选择兜底。

小改动验证到 typecheck / prettier / 相关单测为止，不要求跑 E2E。

## 架构

### 整体形态

pnpm monorepo：Electron 桌面壳（`apps/desktop`）+ Fastify sidecar 服务（`apps/server`）+ 共享包（`packages/*`）。**没有独立后端进程管理器**——sidecar 由 Electron main 作为 utilityProcess 拉起。

### Sidecar 启动与鉴权握手

关键文件：`apps/desktop/src/main/sidecar.ts`、`apps/server/src/index.ts`（进程入口）、`apps/server/src/app/app.ts`（Fastify 装配）、`apps/server/src/app/endpoint.ts`（endpoint 文件）、`apps/server/src/app/container.ts`（DI 组合根）、`apps/desktop/src/renderer/shared/http/client.ts`。

1. Electron main 启动 sidecar（utilityProcess，运行 `apps/server/dist/index.cjs`），传入 `AGENT2LIVE_DATA_DIR`。
2. Server 监听 `127.0.0.1`，自己生成 32 字节随机 token，原子写入 `<dataDir>/runtime/endpoint.json`（`{baseUrl, token, pid}`，mode 0600）。
3. Main 轮询读取 endpoint.json（zod 校验），renderer 通过 preload bridge `window.agent2live.getLocalServiceInfo()` 拿到。
4. 所有 HTTP 请求带 `authorization: Bearer <token>`；server 用 constant-time 比对。`/health` 也受保护。
5. Secrets 反向流动：sidecar 通过 utilityProcess parentPort 发 `secret.request`，main 从 Electron safeStorage vault 解析；数据库只存 `secret_ref`。

### Server 请求流（apps/server/src）

- `index.ts`（进程入口）→ `app/app.ts`（Fastify wiring + auth hook + 错误处理）→ `domains/<name>/routes/*.ts` → `domains/<name>/services/*.ts`；平台级端点（jobs、assets）在 `platform/routes/`，`/health` 与 SSE 在 `app/app.ts` 注册。
- **DI 为手写构造注入**：`apps/server/src/app/container.ts:createServices()` 按依赖序实例化全部服务；route 只接收所需服务。
- Route 输入用 `@agent2live/contracts` 的 zod schema 校验，**不要在 route 里内联定义 schema**。
- 错误：任何地方 throw `AppError('<CODE>', details)`，统一转 RFC 7807 `ProblemDetails`（`application/problem+json`）。
- 数据库：better-sqlite3 + WAL + sqlite-vec，**无 ORM**；迁移是 `apps/server/migrations/` 下的纯 SQL 文件（`platform/db/migrate.ts` 顺序应用）。
- 并发控制：`if-match` ETag + `idempotency-key` header（`platform/routes/helpers.ts`、`platform/services/idempotency.ts`）。
- Blob store：内容寻址 `<dataDir>/blobs/sha256/`，tmp+rename 写入；同一 sha256 全库只有一条 assets 行（去重 + provenance）；实现位于 `platform/services/blobs.ts`。

### 目录边界（ADR 0010）

`apps/server/src` 固定为 `index.ts`、`app/`、`platform/`、`application/`、`domains/{character,prompt,artwork,provider,live2d}`：

- `app`：进程启动、Fastify 装配、鉴权、错误边界、配置与依赖注入组合根。
- `platform`：数据库、事件、HTTP、Job、审计、Blob、资产、时钟等基础设施，**不依赖任何领域**。
- `application`：跨领域 Agent、MCP、Sandbox、Skill 与工具编排，可依赖多个领域的公共入口。
- `domains`：业务状态、规则、用例和 HTTP 入口；领域内部的 `routes/`、`services/` 只服务该领域。
- 依赖方向：`app -> application -> domains -> platform`；领域之间只经目标领域的 `index.ts` 公共入口导入，领域不得导入 `app`，领域内部使用相对导入。
- `packages/contracts/src/` 按 `agent/ character/ live2d/ prompt/ provider/ system/` 归档，源码根只保留 `index.ts`；包 `exports` 公共子路径保持稳定。
- `pnpm check:structure` 锁定完成态目录，`pnpm check:module-boundaries` 锁定跨领域导入方向。

### 后台任务（强不变量）

`platform/jobs/engine.ts` 是 SQLite 持久化任务队列（250ms 轮询、5 分钟租约、可恢复）。**"让 AI 做事"的 route 只创建 job 并返回 202 + jobId，绝不在 HTTP 请求内同步调用模型**（ADR 0005）。

### 事件与 SSE

领域事件持久化在 SQLite（单调 `seq`），与业务写操作同事务缓冲、提交后通知。`GET /api/v1/events` 为 SSE（支持 `after=<seq>` / `Last-Event-ID` 重放）。Renderer 侧由 SSE 事件驱动 TanStack Query 缓存失效（`studio/api/invalidation.ts`、`hooks/useServerEvents.ts`）。

### 共享契约（packages/contracts）

zod schema + DTO 唯一事实源。包 `exports` **直接指向 TS 源码**（`./src/api.ts` 等），无构建步骤；server 用 tsup `noExternal` 打进单 `.cjs`，desktop 由 electron-vite 打包。API 版本固定 `/api/v1`。

注意 zod 版本：apps/packages 内用 **zod 3.25**，根 devDeps 的 zod 4 仅供 agent probe 脚本使用；server 按错误 `.name` 跨副本识别 ZodError。

### Renderer（apps/desktop/src/renderer）

两个入口：`studio/`（工作台主窗口）与 `pet/`（透明桌宠窗口）。正式用户从 Studio 主导航打开桌宠；`AGENT2LIVE_OPEN_PET=1` 仅用于自动化启动。页面在 `studio/routes/<Name>Page/`，路由集中在 `studio/App.tsx`；提示词工作台在 `studio/art/`（Zustand draft store + TanStack Query）。

导入别名（`tsconfig.paths.json`，由 `check-module-boundaries.mjs` 强制）：

- `@desktop/shared`、`@renderer/*`、`@studio/api|components|hooks|providers|routes|workbench`
- studio 各模块（api/components/hooks/providers/routes/workbench）之间只能通过这些 barrel 别名互相导入，**禁止相对路径跨模块导入、禁止别名深路径导入**（`@studio/api/foo` 不行）。
- **Electron main/preload 禁止导入任何 renderer 代码**。

### ui-kit 边界与组件使用

`packages/ui-kit` 是无业务语义的组件库：不依赖 contracts、Electron、TanStack Query、Zustand；不含领域类型（ArtVersion 等）。业务组合组件放 `apps/desktop`。只允许从包名根导入（`@agent2live/ui-kit`），禁止深路径导入。

界面统一优先使用 ui-kit 组件，非必要不直接写原生元素，保证样式与交互对齐：

- 定制组件优先用 ui-kit 基础组件组合封装，放业务侧。
- ui-kit 没有现成入口时按边界判断：无业务语义的通用能力，补充或优化 ui-kit 基础组件；业务专属且无法由基础组件组合的，才写原生实现。
- 组件与 Props 命名参照 antd 惯例（如 `variant`、`size`、`type`、`disabled`、`onChange`），不新造生僻命名。

### agent-runtime

全项目唯一 AI Harness 位于 `packages/agent-runtime`（`@agent2live/agent-runtime`），负责 Agent Loop、多 Agent DAG、结构化 Chunk、Tool Gateway、Skill Runtime、审计和动态脚本沙箱。立绘工作台、Live2D 四页、桌宠和后续 Agent 只能注册 `AgentDefinition` / `AgentWorkflow`、工具与输出 schema，不得在业务服务中自行调用 `ProviderRegistry.chat` / `ProviderRegistry.image` 或维护第二套工具循环。Provider 健康探针和底层 Adapter 适配代码不在此限制内。

### live2d-runtime

Cubism 运行时唯一封装（pixi-live2d-display-lipsyncpatch + PixiJS 7），Cubism 4.2 为导出基线（ADR 0001）。`live2dcubismcore.min.js` 用户本地提供，永不提交或再分发。

Live2D 当前数据模型见 `docs/architecture/2026-11-27-live2d-document-model.md`。三个可编辑文档、
操作历史和模型构建快照优先于旧数据模型 §7 的版本表设计。

## 强制代码风格（pnpm check:code-style，AST 级自研检查）

违反会挡 `pnpm check`，写码时直接遵守比事后修省事：

- **无 default export**：应用与包源码一律命名导出（仅构建配置文件可用 default）。共享通过带中文单行 JSDoc 的 `index.ts` barrel。
- **组件 Props 类型**：用命名 Props interface + `React.FC<Props>`（参数本身不加类型注解）；memo/forwardRef 包裹时把 Props 作为泛型传入。组件 barrel 导出必须带 JSDoc、禁止 `export *`。
- **顶层声明之间空一行**（连续 import 除外）。
- **注释只关注设计本身，不引用文档或上下文**：注释解释实现设计——数据结构选择、不变量、边界条件、为什么这样做。禁止出现 `Phase N`、`Task N`、`ADR NNNN`、`docs/` 路径、"按计划"、"按用户要求"、"执行上下文"等引用。背景与决策依据属于 docs/，代码注释只描述代码；写完自查——把注释里时间、计划、任务、文档维度的词全删掉，剩下的应当仍是一段完整的设计说明。
- **token:lint**：renderer 源码（css/scss/tsx）禁止裸十六进制/rgb/hsl 色值（用 design token）；`border-radius` 只能用 `var(--a2l-radius-*)`（0/50% 除外）。

## 禁止入库的资产（check:no-prohibited-assets）

- `docs/plans/` 整个目录（实现计划与证据，必须保持 gitignored）
- `live2dcubismcore*.js` 及 map
- `*.moc3` / `*.cmo3` / `*.psd` / `*.psb` / `*.safetensors` / `*.ckpt` / `*.onnx`、`weights/` 目录
- `apps/desktop/src/renderer/public/golden|live2d/`

## 领域不变量（ADR 0005 / 0006 / 0007）

- **版本不可变**：PromptVersion / ArtVersion 提交后不可修改；修正是创建新版本。PromptDraft 是单行可变草稿（revision 递增），历史由版本承载；提交后无 active draft，继续编辑需显式新建。
- **Live2D 项目版本**：Live2DProject 是稳定生产项目；每张来源 ArtVersion 通过用户确认创建或打开独立的 Live2DProjectVersion。每个 Live2DProjectVersion 只保留立绘准备、图层和绑定三个可编辑文档，AI 与手工修改共用 undo/redo。只有 ModelBuild 冻结完整输入快照，旧模型保持可运行。
- **统一 AI 运行时**：所有业务 AI 通过 `@agent2live/agent-runtime` 运行；阶段模块只提供上下文、工具白名单、Skill 版本和输出 schema，不能直接调用 AI Provider。
- **AI 输出永不直写草稿**：reverse/suggestion 结果先进专用结果表，用户显式应用/接受，且校验 base-hash、锁定块与版本所有权。用户锁定的颗粒块 AI 只能建议不能覆盖。
- **Jobs 是唯一副作用入口**（见上）。
- 单用户：无 user_id/tenant_id 字式占位；bearer token 只是本机回环保护，不是身份。
- 任何云 Provider 失败只降级对应能力，不阻断本地读取、版本回滚、预览与桌宠运行。

## 产品边界与界面文案

- **本地单机**：产品面向本地单机使用，不设计用户、账号、租户或权限体系，不以服务器部署为目标。Electron 拉起的本地 sidecar 仅是内部实现，不构成可部署的用户服务。
- **文案从简**：页面不堆叠说明文字。默认使用单个动作词（设置、保存、导入）或动宾短语（新建任务、选择素材）；只有操作后果、权限、风险或不可逆行为需要补充文本，并用尽量少的短句表达。
- **避免口语**：用户界面不使用“出图”“一版”等口语或省略语，少用“才”等弱约束副词，以及没有信息增量的一次、一下、即可等表达。

## 测试约定

- 单测放在模块同目录的 `__tests__/` 下（文件名 `<module>.test.ts` / `<module>.test.tsx`），不与正式文件平铺。scripts 自身的测试用 `node --test`。
- 跨 HTTP、SQLite、Worker 或多个领域的集成测试放 `apps/server/tests/integration/<domain>/`；辅助代码在 `apps/server/tests/helpers/`，夹具在 `apps/server/tests/fixtures/`；`apps/server/tests/` 根目录不放 `*.test.ts`。
- E2E 驱动真实 Electron（`_electron.launch` + 临时 `AGENT2LIVE_DATA_DIR` + `AGENT2LIVE_E2E=1`，绝不触碰开发者真实 keychain vault）；helper 在 `e2e/helpers/`。视觉基线在 `e2e/visual-baselines/phase1/`。
- Playwright 默认配置用 mock provider（deterministic mocks 在 `packages/providers/src/mock*.ts`）；真实 provider 走独立配置，opt-in。

## 工作方式

- 在仓库内直接开分支开发，不要自动创建 worktree。
- 用户手动删除或修改过的内容，不要擅自加回或还原。
- 架构文档是权威：改行为前先对照 `docs/architecture/` 相应文档；重大设计变化应更新文档并按需写 ADR（`docs/decisions/`）。
- 开发前先盘点相关基础设施和当前构造：读入口、组合根、共享包、现有 helper、契约、测试与架构文档，确认问题发生在哪一层后再写代码。
- 先搜索并复用已有能力，不重复造轮子：同一职责优先落到已有服务、hook、组件、契约或平台原语；发现缺失时先说明缺口，再设计最小共享接口。
- 删除、合并或重构前必须用可重复命令确认调用方；barrel、测试、脚本、动态导入和服务端兼容入口都算调用面，不能只凭文件名或局部 grep 下结论。
- 新行为或 bug 修复先写失败测试，再写最小实现；测试必须能在未修复代码上复现目标行为，而不是只验证实现细节。

## 任务执行准确性（硬规则）

- **不遗漏**：执行前提炼任务的全部显式要求、约束和交付物；复杂任务建立检查清单，完成后逐项核对并闭环。无法完成的部分必须说明原因和剩余工作，不能用已完成部分掩盖遗漏。
- **绝对不捏造**：不得编造用户意图、事实、文件或代码内容、命令与测试结果、数据、引用或来源。未经核实的信息必须明确标注为待验证，查证后再陈述，不能把推测写成事实。
- **只基于已确定内容扩展**：回答和实现必须以用户明确要求、已读代码或文档、实际命令输出及已验证数据为基础。不得在已确定内容之外凭空补充需求、数据、接口行为或实现细节，也不得把示例和占位内容当成真实结果。确需假设时，必须显式说明假设及其影响；假设会改变关键结果且无法验证时，先询问用户。
- **先理解再修改**：实现前必须能说明当前链路、职责边界、数据不变量和验证方式；解释不清时继续读代码，不能靠复制一份相似实现推进。
- **事实可追溯**：报告、结论和完成声明必须附核心文件证据或命令结果。数量、调用方、死代码和测试通过状态不得使用估算值冒充精确事实。
- **复用优先于复制**：发现第二份相似实现时，先确认是否属于同一不变量和同一生命周期；若相同，收敛到现有或新建的单一共享接口；若语义不同，明确记录边界，避免误合并。
- **失败证据优先**：修复前保留能复现问题的测试或命令结果；修复后再运行同一验证。不得用“看起来正确”“应该可行”替代通过证据。

## SDD 执行硬规则

以下五条是硬约束，与 SDD 模板或子 Agent 默认流程冲突时以本节为准：

1. **禁止长 sleep 轮询**：等待子 Agent、后台命令或异步任务时，不得使用 `sleep 300`、`sleep 240` 这类长阻塞；优先由任务完成通知驱动，收到通知立即处理。必须轮询时，单次等待不超过 15 秒，退避上限 30 秒，且不得用 sleep 结果代替事件状态判断。
2. **修复按级别合并**：每个 Task 实现后保留一次审查；修复轮次只处理 Critical/High、行为回归和测试未覆盖的风险。Low/Medium 必须合并到同一轮 fix，禁止一个 finding 开一个 Agent、再为每条 finding 单独复审。
3. **复审只在里程碑**：每个 Task 不做多轮 re-review；每个计划只在计划末尾执行一次 final review。final review 发现 Critical/High 时，允许一轮 fix + 一次针对性复审收口，之后直接进入下一计划。
4. **流水线化执行**：审查 Task N 的同时启动 Task N+1 的实现，不要等 Task N 审查完才动下一个。仅当审查结果为 Critical/High、且会改变 Task N+1 所依赖的接口或数据模型时，才暂停后续任务的合并，此时先修 Task N 再继续。实现与审查的产出分开提交，避免流水线上的改动混在一起。
5. **低风险任务批量审查**：满足以下任一条件的 Task 视为低风险，每 2–3 个合并成一次审查，不再一个 Task 配一个审查 Agent：只改文案/注释/类型标注；只加测试或改动测试数据；只改配置、脚本、文档；改动文件数 ≤2 且无公共接口变更。无法判断时按高风险处理，单独审查。批量审查发现问题时，按第 2 条合并修复，不回退到逐 Task 审查。
