# agent2live

本地优先的角色创作与运行套件：从想法、设定或一张参考图出发，做出可绑定的 Live2D 模型，再把它交给桌面上的透明桌宠运行——人格、聊天、记忆与 Agent 接入全部留在本机。

> 状态：早期开发（v0.1.0）。单人、单机、单本地工作区，不是多用户 SaaS（[ADR 0006](docs/decisions/0006-single-user-workspace.md)）。当前只提供源码运行，暂无预构建安装包。路线图：Phase 2（Live2D 纵向切片）已实现，Phase 3（桌宠）进行中，Phase 4–5 规划中，见 [阶段路线图](docs/architecture/roadmap.md)。

## 核心特性

- **从设定到立绘版本链**：结构化提示词草稿 → 参考图反推提示词 → 候选图生成 → 用户采纳为不可变立绘版本；也可以直接上传自己的立绘。
- **四段 Live2D 工作台**：立绘准备（元素检测与建议）→ 分层 → PSD 图层编辑 → 绑定与交付，每段独立验收后再放行。
- **不依赖生成式 AI 也能出模型**：上传一张立绘和一个合格 PSD，配合本地 Binder 即可构建桌宠可加载的模型；自动分层、自动绑定均为可选加速项。
- **版本不可变，AI 只出候选**：已采纳的提示词、立绘和模型构建不会被原地修改，修正即新建版本；AI 的修改先进入候选，经你接受后才写入版本链。
- **本地优先，可降级**：数据存放在本机（SQLite + 内容寻址 Blob）；任一云端 Provider 失败只降级对应能力，不影响读取、回滚、预览与桌宠运行。
- **桌宠与 Agent（进行中）**：透明置顶窗口渲染 Live2D 角色，支持点击、拖拽、对话与记忆；Agent 侧统一走内置的 `agent-runtime`，可接入 Codex App Server 与 Claude Agent SDK。

## 工作流程

```mermaid
flowchart LR
  A[想法 / 设定 / 参考图] --> B[提示词草稿]
  B --> C[立绘候选]
  C -->|采纳| D[立绘版本]
  D --> E[立绘准备与分层]
  E --> F[PSD 图层]
  F --> G[绑定与实时预览]
  G --> H[Live2D 模型]
  H --> I[桌宠运行]
```

其中 E→G 对应四段工作台：**立绘准备 → 分层 → PSD 图层 → 绑定与交付**，见 [Live2D 四段工作台架构](docs/architecture/2026-11-26-live2d-four-stage-workbench.md)。

## 快速开始

### 环境要求

- Node.js `>=22 <23`
- pnpm `11.25.0`（`corepack enable` 后自动使用）
- macOS（当前开发与 CI 验证平台；Windows 尚未验证）

### 安装

```bash
pnpm install
```

### 安装 Cubism Core（Live2D 渲染必需）

Cubism Core 不进入仓库，需从 [Live2D 官方](https://www.live2d.com/sdk/download/web/) 下载后本地放置：

```bash
node scripts/install-cubism-core.mjs /path/to/live2dcubismcore.min.js
```

不涉及 Live2D 渲染的开发（契约、server、提示词工作台）可以跳过这一步。打包应用由构建方内置已获许可的 Core，终端用户不需要这一步。

### 启动

```bash
pnpm dev
```

先构建 server，再并行启动 sidecar（watch）与 Electron。默认使用 **Mock 模式**（确定性离线 mock，见 `packages/providers/src/mock.ts`），不需要任何 API Key，E2E 也基于它运行。

启动后：

1. 侧栏「角色」→ 新建角色，或导入已有立绘 / 模型。
2. 进入角色，按立绘、分层、PSD 图层、绑定四段依次完成。
3. 交付模型后，在侧栏「桌宠」创建桌宠并上桌。

### Live2D 绑定助手

打包应用自带 PSD2Live 和 Cubism Core。开发时默认查找同级 `../psd2live`，也可在项目根目录
`.env` 设置 `PSD2LIVE_DIR` 指向 PSD2Live 源码目录。开发环境需具备该项目的 Java 和 Gradle 构建条件。
应用自动注册和启动内置 MCP。在「工具与技能」中可以查看 PSD2Live 的连接状态和工具数量。
助手按服务接入动态发现的全部工具。PSD2Live 3.4.0 的 CORE 配置提供 25 个顶层工具，
通过 `workspace_list_operations` 分页列出 190 项操作，并可用 `workspace_call` 调用。数量随服务版本变化。

旧项目先在绑定工作台生成绑定。助手可在工程副本上编辑参数、变形器、网格、部件与物理等内容。
同一轮调用共享工程副本，临时文件仅在本轮工作目录内可用。
例如要让手中的道具跟手移动，可指定托住道具的那只手和需要一起移动的道具图层。改挂会替换网格原先继承的动作。
在「绑定改动」卡片中检查前后图，点击「接受并重建」可更新画布。「接受改动」仅保存工程，可稍后手动重建。
重新打开工作台时，当前版本待确认的改动会显示在助手中，无需再次发送指令。重新绑定会从当前 PSD 建立新工程，不自动迁移旧调整。

使用可生成 `warp:DeformBodyXY` 的分层 PSD 验证真实绑定、预览与模型导出，测试中的对话模型使用固定响应。

```sh
PSD2LIVE_DIR=../psd2live AGENT2LIVE_RIG_SMOKE_PSD=/path/to/fixture.psd pnpm exec vitest run apps/server/tests/integration/live2d/live2d-rig-ai.test.ts -t 'binds, previews|discovers the built-in MCP'
```

### 常见问题

- **模型预览空白或报缺少 Core**：确认已执行上面的 Cubism Core 预置脚本。
- **原生模块加载失败**：Node 版本需为 22.x；必要时运行 `pnpm native:electron` 为 Electron 重编原生模块。

## 配置

### 应用内配置

正常使用不需要改代码，也不需要准备 `.env`：开发构建与打包应用都在界面里配置。

- **「模型与智能体」→ 服务商**：添加并启用 Chat、生图、视觉、See-through 等连接。密钥保存在本机安全存储，数据库只保存引用。
- **「设置」**：关于、权限。
- **「工具与技能」**：Agent 可用的工具与技能。

### 开发与冒烟环境变量（可选）

默认 Mock 模式不需要任何环境变量。只有以下仓库开发场景需要把 `.env.example` 复制为 `.env` 并按注释填写：

- 运行真实 Provider 冒烟：`pnpm test:real-providers`（DeepSeek Chat、Seedream 生图、Zhipu 视觉）。
- 开发时覆盖 worker 路径等内部参数，变量说明见 `.env.example`。

打包应用不依赖 `.env`；真实模型均在应用内配置。

## 常用命令

| 命令                | 用途                                                           |
| ------------------- | -------------------------------------------------------------- |
| `pnpm dev`          | 构建 server 并启动 sidecar 与 Electron                         |
| `pnpm test`         | Vitest 单元测试                                                |
| `pnpm typecheck`    | 全仓类型检查                                                   |
| `pnpm check`        | 完整质量门：格式、目录结构、代码风格、Agent 运行时、类型与单测 |
| `pnpm build`        | 构建全部 workspace 包                                          |
| `pnpm pack:desktop` | 打包桌面端                                                     |

更多开发命令与约定见 [CLAUDE.md](CLAUDE.md)。

## 架构

Electron 桌面壳内嵌一个本地 sidecar 服务，数据全部留在本机：

```text
┌────────────────────────── Electron 桌面壳 ──────────────────────────┐
│  Studio 窗口（React）        Pet 窗口（透明桌宠）                     │
│        │  Bearer token + SSE          │                              │
│        ▼                              ▼                              │
│  ┌─────────────────── utilityProcess ───────────────────┐            │
│  │  Fastify sidecar（127.0.0.1）                        │            │
│  │  · REST /api/v1 + SSE 事件流                         │            │
│  │  · SQLite WAL（元数据）+ 内容寻址 Blob Store          │            │
│  │  · 持久化 Job 队列（AI 调用一律异步 202 + job）        │            │
│  │  · Provider 适配（Chat / Image / Vision / See-through）│           │
│  └──────────────────────────────────────────────────────┘            │
│        ▲ secrets（Electron safeStorage vault，DB 只存 secret_ref）    │
└──────────────────────────────────────────────────────────────────────┘
```

| 层          | 选择                                                       |
| ----------- | ---------------------------------------------------------- |
| 桌面壳      | Electron + React 18 + TypeScript + electron-vite           |
| 本地后端    | Node.js + Fastify sidecar，domain-first 模块化单体         |
| 本地存储    | SQLite WAL + sqlite-vec + 内容寻址 Blob Store（sha256 键） |
| 实时通道    | SSE + HTTP 命令（AI 调用走持久化 Job 队列）                |
| Live2D 渲染 | PixiJS 7 + pixi-live2d-display-lipsyncpatch                |
| PSD 处理    | `ag-psd` + `sharp`（Node worker）                          |
| Agent 接入  | `@agent2live/agent-runtime`；Codex App Server；Claude SDK  |
| 自动绑定    | PSD2Live（独立进程 / MCP 接入）                            |

## 仓库结构

```text
apps/
  desktop/   Electron 桌面壳：Studio 工作台、Pet 桌宠窗口、sidecar 拉起
  server/    Fastify sidecar：REST/SSE、任务队列、生成编排、SQLite
packages/
  contracts/       跨端契约：Zod Schema + DTO 唯一事实源
  agent-runtime/   统一 Agent 运行时：循环、工具网关、Skill、沙箱
  live2d-runtime/  Live2D 运行时封装（Studio 与桌宠共用）
  providers/       AI Provider 适配
  ui-kit/          共享组件库与设计 token
  logging/         结构化日志
docs/      架构、ADR、API 与产品文档（入口 docs/README.md）
e2e/       Playwright E2E（真实 Electron + mock provider）
scripts/   质量门、AST 风格检查、打包与证据脚本
spikes/    可行性验证原型（Codex/Claude probe、PSD2Live 等）
```

Sidecar 的目录边界由 ADR 锁定，见 [ADR 0010](docs/decisions/0010-domain-oriented-sidecar-layout.md)。

## 文档

- [文档总览](docs/README.md)
- [技术方案总览（架构基线）](docs/architecture/2026-11-06-idea-to-desktop-pet.md)
- [Live2D 四段工作台架构](docs/architecture/2026-11-26-live2d-four-stage-workbench.md)
- [全项目统一 Agent Harness 设计](docs/architecture/2026-11-28-agent-harness.md)
- [本地 API 与 OpenAPI 说明](docs/api/README.md)
- [ADR 决策记录](docs/decisions/)

## 贡献

- 改动前先开 Issue 说明问题或方案，再提交 PR。
- 提交前读 [CLAUDE.md](CLAUDE.md)（开发约定与代码风格）与 [docs/README.md](docs/README.md)（文档入口）。
- PR 必须通过 `pnpm check`，CI 在 macOS 上运行同一命令。
- 提交信息使用 Conventional Commits 并带 scope，例如 `feat(workbench): ...`、`fix(prompt): ...`。
- 产品与技术文档、用户可见文案统一使用中文（zh-CN）。

## 第三方边界与许可证

| 组件        | 说明                                                                                   |
| ----------- | -------------------------------------------------------------------------------------- |
| Cubism Core | 不包含在仓库与源码分发中，需自行从 Live2D 官方获取并遵守其许可。                       |
| `moc3`      | 专有格式，不逆向编辑其二进制内部网格；绑定微调作用于绑定计划与可编辑资产，再重新构建。 |
| PSD2Live    | GPL-3.0，以独立进程 / MCP 方式接入。                                                   |
| See-through | 源码 Apache-2.0；模型权重按权重发布页许可单独处理。                                    |

本项目采用 [GPL-3.0-only](LICENSE)。各子依赖保留自己的许可证与声明。
