# agent2live 桌宠实现技术设计

> 状态：设计中，M1 已落地，M2–M4 按 `docs/plans/2026-12-14-pet-remaining-plan.md` 推进
>
> 日期：2026-12-13（2026-12-14 更新实施状态与 D-10 对齐）
>
> 上位文档：[桌宠系统 PRD](../product/2026-12-08-desktop-pet-prd.md)、[技术方案总览](./2026-11-06-idea-to-desktop-pet.md)、[UI 系统](./2026-11-12-ui-system.md)、[数据模型](./2026-11-08-data-model.md)、[全项目统一 Agent Harness](./2026-11-28-agent-harness.md)
>
> 设计输入：Ardot「agent2live · UI 初稿」页面「桌宠 · 运行面与管理面」，节点 D-01 至 D-14
>
> 参考实现：`/Users/yoshiko/code/agent/lovely-buddy`，仅用于核对 Electron 透明窗口、模型几何和点击穿透方案，不作为产品事实源

## 1. 结论

桌宠采用一个透明的 Electron `BrowserWindow`，Live2D 舞台和全部临时面板都渲染在同一窗口内。窗口以模型可视边界为基准尺寸；输入框、任务条、状态面板和完整对话卡出现时，主进程在不移动角色屏幕位置的前提下扩大窗口左边界和上边界。Studio 只负责长期配置与历史管理，Pet 只负责角色、即时互动和运行时反馈。

Live2D 继续使用唯一的 `@agent2live/live2d-runtime`，在其上补充模型测量、可视命中、动作优先级和受控销毁能力，不在 Pet 内复制第二套 Pixi/Cubism 引擎。桌面能力继续由 main/preload 的受限 IPC 提供；窗口几何由纯函数统一计算，main 只负责调用 Electron API。

服务端新增 `pet` 领域，负责桌宠生命周期、运行时绑定、激活提交、记忆和外部任务投影。Direct Chat 不新建 Provider 调用链或聊天框架，而是注册 `pet.direct-chat` Agent Definition，复用统一 Agent Harness、agent session/run/event、现有 SSE 和 `AgentChat` 组件。Pet 快捷聊天与完整对话共享同一个 `agent_session`。

## 2. 现状与缺口

### 2.1 已有能力

| 能力            | 当前实现                                                                            | 可复用部分                                     |
| --------------- | ----------------------------------------------------------------------------------- | ---------------------------------------------- |
| 透明 Pet 窗口   | `apps/desktop/src/main/windows.ts` 已创建透明、无边框、置顶、跳过任务栏窗口         | BrowserWindow 安全配置、生命周期、点击穿透 IPC |
| Live2D 渲染     | `packages/live2d-runtime` 已封装 PixiJS 7 + `pixi-live2d-display-lipsyncpatch`      | Core 加载、模型加载、idle、动作/表情、MOC 探测 |
| 模型安全加载    | `agent2live-model://` 只从受控目录读取；ZIP 导入有路径和大小校验                    | 模型 URL、包校验、构建与 artifact              |
| Studio 骨架     | `StudioAppShell`、`NavigationRail`、页面路由、TanStack Query、SSE 缓存失效          | 所有管理页外层和请求管线                       |
| UI 组件         | `ui-kit` 已有 Button、Input、Switch、Slider、Tabs、Modal、ChatPanel、ChatMessage 等 | D-10 至 D-14 的业务组合基础                    |
| 聊天与运行事件  | `AgentChat`、`useAgentSessions`、`AgentRunPanel`、agent run SSE                     | 完整对话框、历史、草稿、模型选择和流式运行     |
| 持久任务        | SQLite Job Engine、状态可恢复、SSE 事件                                             | 记忆提取、记忆 embedding 等异步任务            |
| 外部 Agent 管理 | 外部 Agent 探测、配置、连接状态                                                     | Claude/Codex 的连接与健康信息                  |

### 2.2 阻塞实现的缺口

1. `apps/desktop/src/renderer/pet/main.tsx` 仍是固定 `360 × 500` 的技术验证页，只有 canvas、隐藏状态和错误文本。
2. `loadLive2DModel` 没有公开可视包围盒、头部锚点、模型命中、动作调度或安全替换接口；当前 `fitModel` 以 90% 画布比例适配，与“窗口贴合模型”冲突。
3. `windows.ts` 没有窗口测量、展开/收起、移动持久化、定位恢复和 DPI/多显示器几何。
4. 服务端没有 `pet` 领域，`pets`、`persona_versions`、`runtime_bindings`、`memory_spaces`、`memory_items` 尚未迁移。
5. 当前外部 Agent 只能判断进程是否存在，没有 Claude/Codex 任务事件、任务投影或完成转换游标；D-04 至 D-06 不能使用真实数据实现。
6. 当前 Provider 只有 chat/image/vision 能力，没有 embedding 适配；记忆可先以 FTS5 和固定优先规则工作，向量召回必须等 embedding 能力接入。
7. 当前 `model_artifacts` 依赖 `model_builds`，而 D-12 要求直接从外部模型包创建桌宠。需要把“模型包解析与校验”从 Live2D 产线 owner 中抽成共享能力，避免复制 ZIP 校验或强制用户先建一个可见的 Live2D 项目。

## 3. 目标与非目标

### 3.1 目标

- 实现 D-01 至 D-09 的 Pet 运行面：贴合模型的透明窗口、三入口、快捷聊天、任务条、任务面板、完成提醒、完整对话和恢复状态。
- 实现 D-10 至 D-14 的 Studio 管理面：总览、设置、创建/导入、记忆和启用替换。
- 同一时间只显示一个桌宠；新桌宠只有在新模型成功加载后才提交激活，失败时保留旧模型。
- Pet 的快捷聊天和完整对话共享当前会话、草稿和历史，不产生隐藏的第二会话。
- Provider、任务监听或本地服务失败只降级对应能力，已加载模型继续显示。
- 复用现有组件、请求、SSE、Job、Harness、Storybook 与测试基建；新增组件必须有明确的业务语义边界。

### 3.2 非目标

- Pet 内编辑模型、PSD、参数、绑定或人格。
- 任务状态面板内启动、停止、审批或接管 Claude/Codex。
- 多桌宠同时运行、多用户、账号、云同步、社区市场。
- 把外部 Agent transcript、推理过程或原始工具输出写入长期记忆。
- 在 Pet 内实现第二套 Agent Loop、Provider 客户端或 SSE 解析器。

### 3.3 反目标

- 固定大透明画布、可见白底、玻璃背板或浏览器外框。
- 为了让窗口透明而吞掉桌面点击，或点击穿透后无法从 Studio 恢复。
- 用占位数据伪造任务进度、使用中状态或记忆来源。
- 用多个透明窗口分别承载角色和卡片，导致焦点、输入法和置顶层级不可控。

## 4. 设计稿映射

Ardot 中的 336×578 是样机角色尺寸，不是产品常量。实现以实际模型 `model.width × model.height` 和测得的可视边界为输入。

| 设计  | 业务状态        | 主要实现                  | 参考尺寸/行为                                            |
| ----- | --------------- | ------------------------- | -------------------------------------------------------- |
| D-01  | idle            | `PetCanvas` + 透明窗口    | 默认只显示模型；样例窗口 336×578；四周只保留透明安全边距 |
| D-02  | hover           | `PetHoverMenu`            | 3 个 32px 圆按钮，间隔 8px；整体 112×32                  |
| D-03a | 快捷输入        | `QuickChatInput`          | 268×48；头像顶部居中；发送后清空并收起                   |
| D-03b | 首字前          | `ThinkingIcon`            | 36×36；与后续气泡同一底部锚点                            |
| D-03c | 流式回复        | `SpeechBubble`            | 268px 参考宽；底部锚定，向上增长；尾字光标               |
| D-03d | 长回答          | `SpeechBubble` + 查看全文 | 最大高度 160px；超出内部截断并进入完整对话               |
| D-04  | 头顶任务条      | `WorkingStatusBar`        | 最多两行，第三行折叠为“其余 N 个”；不显示 description    |
| D-05  | 任务面板        | `AgentStatusPanel`        | 约 360×398；状态点加文字；底部两项独立开关               |
| D-06  | 完成提醒        | `TaskCompleteBubble`      | 约 180×53；4–6 秒后收起；多个完成事件聚合                |
| D-07  | 完整对话正文    | `ConversationPanel`       | 450×636 参考尺寸；内部滚动；复用 `AgentChat`             |
| D-08  | 完整对话历史    | `AgentChat` history 模式  | 今天/昨天/更早分组；新建、选择、重命名、删除             |
| D-09  | 模型失败        | `ModelErrorCard`          | 有旧模型时保留最后一帧；无旧模型时显示紧凑恢复卡         |
| D-10  | Studio 桌宠总览 | `/pets`                   | 纵向列表；行高约 72px；最多顶部“导入模型/创建桌宠”       |
| D-11  | Studio 桌宠设置 | `/pets/:id`               | 左侧实时预览，右侧分组设置；样例窗口 336×578、100%       |
| D-12  | 创建/导入       | `CreatePetModal`          | 480×470；来源二选一；只列可交付模型                      |
| D-13  | 记忆管理        | `/pets/:id/memory`        | 类型筛选、来源、状态、重要度和行操作                     |
| D-14  | 启用替换        | `ConfirmReplacePetModal`  | 460×220；提交启用前二次确认                              |

### 4.1 设计冲突处理

1. D-10 列表行内“启用”已按 PRD §10.9 移除：整行只进入设置，行内不放置启动或编辑按钮。启用只从桌宠设置页 `D-11`（首次启用）和创建/替换确认 `D-14` 进入。实现见 `PetListItem.tsx` 与 PRD §10.9。
2. D-10 导航使用“模型库”，当前工程与 Agent 基建 PRD 使用“模型与智能体”。本设计保持现有“模型与智能体”，不借桌宠任务改动无关导航。
3. D-12 顶部同时出现“导入模型”和弹窗内“导入外部模型”。顶部按钮直接以导入模式打开同一个 `CreatePetModal`，不实现第二套导入流程。

## 5. 方案选择

### 5.1 采用：单 Pet 窗口 + 窗口几何控制器

一个 `BrowserWindow` 同时承载 Pixi canvas 和 DOM 覆盖层。无面板时窗口等于模型基准边界；打开内容时，窗口按活跃面板的几何需求向左和向上扩展，模型在窗口坐标中同步平移以保持屏幕位置。点击穿透由 main 的 `setIgnoreMouseEvents` 和 renderer 的真实命中检测协作完成。

优点是面板与角色共享焦点、输入法和 z-index，D-03 至 D-08 的连续锚定容易保持一致；缺点是必须把布局计算集中在唯一几何模块，不能让各组件各自监听 resize 后计算位置。

### 5.2 未采用：角色窗口 + 独立面板窗口

角色和卡片分为两个透明窗口可以避免扩大角色窗口，但需要处理跨窗口焦点、输入法、坐标换算、always-on-top 层级、拖动时间和关闭顺序。多个透明窗口还会让“点击外部关闭”和截图/E2E 变得不稳定，收益不足以抵消复杂度。

### 5.3 未采用：全屏透明覆盖层

全屏覆盖层可以直接定位任意 UI，但窗口边界不再贴合角色，会持续合成大面积透明像素，也扩大鼠标命中、录屏和性能测试成本，违反 PRD 的窗口边界约束。

## 6. 总体架构

```text
Studio renderer                         Pet renderer
  /pets, /pets/:id                        PetCanvas / menus / panels
         │                                      │
         ├──────── HTTP + Query ───────┬────────┤
         │                             ▼        │
         │                      Fastify sidecar  │
         │                   /pets /events /agent  │
         │                             │        │
         │                 Pet domain + Agent Harness
         │                 SQLite / Blob / Jobs / SSE
         │                                      │
         └──── IPC: open, bounds, click-through ┘
                          Electron main
```

职责边界：

| 层                 | 责任                                               | 禁止                                      |
| ------------------ | -------------------------------------------------- | ----------------------------------------- |
| Electron main      | 创建/移动/缩放窗口、系统工作区、点击穿透、受控协议 | 业务状态、模型 URL 解析、聊天和记忆逻辑   |
| preload            | 暴露最小、可校验的窗口和本地服务桥接               | 通用 `ipcRenderer`、任意路径或任意 URL    |
| Pet renderer       | 模型显示、动作、命中、面板状态和运行反馈           | Node API、Provider 密钥、直接文件系统访问 |
| Studio renderer    | 管理页、创建、设置、记忆和激活交互                 | 独立 SSE 解析器、独立 API fetch           |
| sidecar `pet` 领域 | Pet、绑定、激活、记忆和任务投影                    | 第二套 Agent Loop                         |
| `live2d-runtime`   | Pixi/Cubism 模型、可视边界、动作与命中             | Pet 的业务 DTO 和 React 页面              |
| `ui-kit`           | 无业务语义的通用交互和视觉组件                     | Pet 领域类型、HTTP、Electron 依赖         |

## 7. 桌面运行面

### 7.1 几何单一事实源

新增 main 与 renderer 共用的纯几何模块，例如 `apps/desktop/src/main/pet-window-geometry.ts`。它不依赖 Electron，输入工作区、模型基准边界和当前打开的面板，输出窗口 bounds。

```ts
interface PetModelMetrics {
  width: number
  height: number
  artBounds: { left: number; top: number; right: number; bottom: number }
  headAnchor: { x: number; y: number }
}

interface PetPanelLayout {
  id: 'quick-chat' | 'status' | 'conversation'
  width: number
  height: number
  placement: 'above' | 'left' | 'right'
}
```

不变量：

- 模型基准窗口约为 `ceil(visibleWidth * scale) × ceil(visibleHeight * scale)`，再加 4–8px 透明安全边距。
- 窗口默认位置为当前显示器工作区右下角，右侧和底部各留约 20px；恢复位置必须仍与有效显示器相交。
- 面板展开只改变窗口 `x/y/width/height`，不改变模型屏幕坐标。
- 所有当前打开的面板从同一份基准和扩展量重算，不逐面板累加，避免夹紧误差漂移。
- 窗口变化后必须等 `resize` 落地或 300ms 超时，再显示依赖头部锚点的首帧面板。
- 窄空间先尝试左侧，再尝试右侧/头部下方；仍不足时窗口夹紧到工作区，面板内部滚动。
- 窗口内容由 flex 区域组成：`TopContent` 放置头顶浮层与快捷输入，`Content` 放画布，`SideContent` 承载侧栏面板并始终预留宽度；侧栏与画布底轴对齐，面板开合不改变窗口尺寸。
- 拖拽使窗口顶边触及工作区上沿时触发竖向翻转（顶部浮层翻到画布下方），左侧放不下侧栏时触发横向翻转（侧栏翻到画布右侧）；翻转保持窗口左上边缘不动、只向翻转侧加宽或加高，两种翻转态的布局都把画布置于窗口内同一位置，因此切换翻转只改变区域排列、不改变画布屏幕位置（渲染布局更新晚于窗口边界变化也不会闪跳），离开边界留有滞回距离。

参考实现中的 `bounds.ts`、`windowAnchor.ts`、`waitForResize.ts` 已验证了这些边界条件，可复用思路，但不能直接引入其业务状态或菜单代码。

### 7.2 Live2D Runtime 扩展

在 `@agent2live/live2d-runtime` 内补充以下能力，Studio 预览与 Pet 共用：

| API                                      | 用途                                                                            |
| ---------------------------------------- | ------------------------------------------------------------------------------- |
| `measureModel(model)`                    | 汇总当前姿态的 drawable bounds，返回艺术边界、头顶/头部左缘锚点和未缩放画布尺寸 |
| `resizeStage(canvas, width, height)`     | 统一 devicePixelRatio、viewport 和 renderer resize                              |
| `LoadedLive2D.hitTest(clientX, clientY)` | 优先使用模型 HitAreas，缺失时按 drawable bounds 做可视命中                      |
| `LoadedLive2D.modelMetrics()`            | 给窗口几何提供宽度、高度和 headAnchor                                           |
| `Live2DMotionController`                 | idle、click、thinking、speaking、complete 的优先级、冷却与降级                  |
| `destroyLoadedModel()`                   | 先摘除事件与 ticker，再销毁模型和临时资源                                       |

动作规则：

- 文本生成中保持说话口型；模型没有口型动作时只显示文字，不阻断回复。
- 点击优先匹配 `Tap`、`tap_head`、`tap_body`；缺失时回退到第一个非 idle 动作，再回退 idle。
- 完成提醒动作优先级高于普通点击，低于用户主动聊天；同状态事件按序号去重。
- idle 使用 6–14 秒的随机间隔；不可见、系统减少动效或 dormant 模式下暂停动作和物理更新。
- 模型缺少某动作只记录能力降级，不在用户界面显示参数名或异常栈。

模型加载与替换采用双缓冲：

1. 新模型先加入 stage 的隐藏容器并完成首帧测量。
2. 只有加载、初始化、idle 启动和 resize 都成功后才替换旧模型。
3. 失败时移除新模型，保留旧 stage 和最后一帧。
4. 首次启动无旧模型时，窗口缩为 D-09 的恢复卡尺寸，不显示三入口。

### 7.3 悬停、点击、拖拽与穿透

Pet 默认让透明区域点击直达桌面：

- 使用 `setIgnoreMouseEvents(true, { forward: true })` 在穿透时继续接收鼠标移动。
- pointer move 以约 50ms 节流；命中模型或 `[data-interactive]` 时关闭穿透，否则恢复穿透。
- 面板打开期间整窗保持可交互，才能接收面板外关闭点击；关闭后立即恢复动态穿透。
- 用户显式开启“鼠标穿透”时强制整窗穿透，Studio 设置页始终可恢复。
- 拖拽使用 `screenX/screenY` 增量调用 main，避免窗口自身移动造成坐标反馈；位移小于 6px 视为点击。
- 拖拽结束只持久化一次位置；位置写入失败不把角色弹回。
- hover menu 的透明间隙也属于可交互区域，避免从角色移向图标时提前消失。

IPC 只增加有明确参数的窗口命令：

```text
pet-window:measure
pet-window:set-bounds
pet-window:move-by
pet-window:commit-position
pet-window:set-interactive
pet-window:open-pet-launch
pet-window:show-studio-route
```

所有 IPC 校验发送窗口 ID、数值范围和消息 schema。renderer 不传任意文件路径，也不接收 sidecar token 之外的凭据。

### 7.4 叠加层级

从下到上固定为：

```text
Live2D model
→ 三入口
→ WorkingStatusBar
→ QuickChatInput / ThinkingIcon / SpeechBubble / TaskCompleteBubble
→ AgentStatusPanel / ConversationPanel
→ ModelErrorCard
```

同一时间只允许一个主面板。完整对话打开时关闭快捷聊天和任务面板；快捷聊天打开时关闭其他面板。任务完成提醒在流式回复期间进入待展示队列，不覆盖正在输出的文本。

### 7.5 激活与替换

启用不能只修改数据库 `enabled` 后等待 renderer 加载，否则加载失败时会先出现空桌宠。采用可回滚的启用流程：

1. Studio 调用 `POST /api/v1/pets/:id/launches`，服务端校验绑定并返回 `launchId`、模型运行时描述和绑定版本，不修改当前 active Pet。
2. Electron main 打开 Pet 窗口，并只传 `launchId`，不把模型路径放进 URL。
3. Pet 通过 sidecar 获取 launch，双缓冲加载新模型。
4. 模型 idle 与首帧成功后调用 `POST /api/v1/pet-launches/:id/commit`；服务端在同一事务里停用旧 Pet、启用新 Pet、更新 `lastStartedAt`、写事件和审计。
5. 任一步失败调用 `POST /api/v1/pet-launches/:id/fail`；旧 Pet 继续运行。
6. launch 有短 TTL，重复 commit/fail 使用同一幂等结果。

取消启用是启用流程的逆向操作：Studio 调用 `POST /api/v1/pets/:id/deactivate`，以 `If-Match` 做行版本 CAS 清除 `enabled` 并关闭 Pet 窗口；不删除模型、绑定与设置，重启时不再恢复该 Pet。

## 8. Studio 管理面

### 7.6 模型更新

- 同一模型线出现新的 `handoff_ready` 构建后，`PetRuntimeDto.updateAvailable` 为 true；运行中的桌宠不自动切换，Studio 桌宠详情页右上角显示「更新」按钮。
- 未启用桌宠更新时直接切换 `active_model_id`；已启用桌宠调用 `POST /api/v1/pets/:id/update`，服务端在 `pet_launches` 创建 `kind='update'` 的短 TTL launch，Studio 通过 `openPet({ launchId })` 交给运行中的窗口加载。
- 更新 commit 后只切换生效产物与绑定映射，保留桌宠身份、人格、记忆空间、窗口配置和会话；加载失败调用 fail 并保留旧产物。

### 8.1 路由与页面

| 路由               | 页面     | 组合方式                                                   |
| ------------------ | -------- | ---------------------------------------------------------- |
| `/pets`            | 桌宠总览 | `StudioAppShell` + `StudioPageTopbar` + 纵向 `PetListItem` |
| `/pets/:id`        | 桌宠设置 | 左 `PetPreview`，右设置分组；窄窗口上下布局                |
| `/pets/:id/chat`   | 聊天记录 | 现有 `AgentChat` 的 Studio 大屏模式                        |
| `/pets/:id/memory` | 记忆管理 | `Tabs` + `MemoryItem` + `Modal`                            |

主导航“桌宠”从当前直接打开窗口改为导航到 `/pets`；总览页整行进入设置，启用从设置页或创建/替换确认进入运行窗口（列表行不放置启用按钮，遵循 PRD §10.9）。

### 8.2 组件复用

| 区域             | 优先复用                                                                    | 新增业务组合                               |
| ---------------- | --------------------------------------------------------------------------- | ------------------------------------------ |
| 页头、按钮、列表 | `StudioPageTopbar`、`Button`、`Card`、`ListItem`、`Avatar`、`Badge`         | `PetListItem`                              |
| 设置             | `Slider`、`Switch`、`Disclosure`、`InlineNotice`                            | `PetSettingsGroup`                         |
| 创建/替换        | `Modal`、`ConfirmModal`、`RadioGroup`、`FileDropZone`                       | `CreatePetModal`、`ConfirmReplacePetModal` |
| 对话             | `AgentChat`、`ChatPanel`、`ChatMessage`、`ChatComposer`、`AgentModelSelect` | `ConversationPanel`                        |
| 任务             | `StatusPill`、`ScrollArea`                                                  | `TaskItem`、`WorkingStatusBar`             |
| 记忆             | `Tabs`、`Badge`、`Button`、`Textarea`                                       | `MemoryItem`、`EditMemoryModal`            |
| 错误与空态       | `EmptyState`、`ErrorState`、`Banner`                                        | `ModelErrorCard`                           |

Pet 侧圆形入口按钮由 `ui-kit` 的 `Button` + `Icon`/`Tooltip` 组合；不把 `NavigationRail` 或页面级 `Card` 搬进透明运行窗口。

### 8.3 总览与设置

总览：

- 只请求 `/api/v1/pets`，排序为 enabled、最后启动时间、创建时间。
- 行内只显示头像、名称、启用状态和上次启动时间；整行进入设置。
- 行内不放启用按钮；未启用行整行进入设置页，由设置页或替换确认触达启用。
- 空状态同时提供“从 Live2D 模型创建”和“导入外部模型”，二者都进入 D-12。

设置：

- 预览使用与 Pet 相同的 `live2d-runtime` 和同一模型 URL，不截静态图。
- 缩放只改变模型比例；保存后服务端广播，Pet 重新测量并保持脚底锚点。
- 人格显示当前 `PersonaVersion` 摘要；修改人格创建新版本。
- 鼠标穿透、头顶任务条、完成提醒、Provider 独立保存，开启时立即同步 Pet。
- 存在模型更新时，顶栏右上角显示「更新」按钮；运行中的桌宠通过更新 launch 加载新产物后再切换。
- “诊断”使用折叠区，只显示运行时版本、模型加载阶段和健康码，不显示 token、hash、路径。

### 8.4 创建与导入

来源一：从 Live2D 模型创建。

- 只列已有 `handoff_ready` 构建的模型线（`Live2DProjectVersion`），每条线只出现一次，取最新完成构建的产物；不同来源立绘产生的新线才是不同模型。
- 创建时要求已有 `Character` 和 active `CharacterBriefVersion`。
- 同一模型线可创建多个 Pet，但每次创建都生成独立 `RuntimeBinding` 和记忆空间。

来源二：导入外部模型。

- 使用共享 `ModelPackageImporter` 读取 ZIP，复用 `readZipArchive`、大小上限、路径校验、`validateModelBundle`、`ModelBundleStore`；不复制解析器。
- 导入后生成通用 `ModelArtifact`，通过模型元数据创建或绑定 Character，并提供默认名称/头像。
- 导入必须先通过静态校验与运行时预检；失败不写入 Pet。
- 为了支持不经过 Live2D 项目的 artifact，需要把 `model_artifacts` 的 source 从单一 `model_build_id` 扩展为 `model_build` 或 `pet_model_import`，并让 `ModelPreviewService` 从 artifact 解析，而不是强制 join `model_builds`。这是本设计的基建前置项。

## 9. 服务端领域

### 9.1 模块结构

新增 `apps/server/src/domains/pet/`：

```text
domains/pet/
├── index.ts
├── pets.ts
├── launches.ts
├── bindings.ts
├── persona.ts
├── chat.ts
├── memories.ts
├── task-status.ts
├── routes/
│   ├── pets.ts
│   ├── launches.ts
│   ├── memories.ts
│   └── tasks.ts
└── __tests__/
```

该领域只通过 `index.ts` 向组合根暴露服务，更新 ADR 0010 的领域清单和 `check:structure`。`app/container.ts` 按现有手写 DI 顺序创建；`app/app.ts` 只注册 route。

Contracts 新增 `packages/contracts/src/pet/`：

```text
pet.ts
launch.ts
memory.ts
task-monitor.ts
chat.ts
index.ts
```

所有 HTTP 输入使用严格 zod schema，所有 DTO 从 schema 推导；未知字段拒绝。

### 9.2 数据模型

迁移新增：

| 表                      | 关键字段与不变量                                                                                                                                                                                                     |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pets`                  | `id,name,character_id,model_type,model_id,active_model_id,window_config_json,enabled,last_started_at,row_version`；`model_type=live2d/import` 时 `model_id` 指向来源立绘线或导入模型，active artifact 必须属于该模型 |
| `persona_versions`      | 固定 `pet_id,model_type,model_id,character_brief_version_id,overrides_json,persona_json,prompt_hash`；创建后不可变                                                                                                   |
| `runtime_bindings`      | 固定 `pet_id,model_type,model_id,persona_version_id,motion_map_json,provider_connection_id,memory_space_id`；Pet 的运行时投影                                                                                        |
| `pet_launches`          | `id,pet_id,binding_id,kind,from_artifact_id,to_artifact_id,status,expires_at,created_at,committed_at,error_code`；短生命周期                                                                                         |
| `memory_spaces`         | `pet_id,model_type,model_id,namespace` 唯一；模型切换默认新建空间                                                                                                                                                    |
| `memory_items`          | 内容、类型、重要度、置信度、来源、状态、`supersedes_id`、过期时间                                                                                                                                                    |
| `memory_fts`            | FTS5 检索内容；必须能回连接 `memory_id` 和 `space_id`                                                                                                                                                                |
| `external_tasks`        | 归一化任务状态、连接 ID、外部游标、状态、时间、去重字段                                                                                                                                                              |
| `external_task_sources` | 每个监听源的最近事件游标和最后同步时间                                                                                                                                                                               |

部分唯一索引保证最多一个 `pets.enabled = 1`。模型身份由 `(model_type, model_id)` 固定，
`active_model_id` 指向当前生效产物；`model_builds.completed_at` 记录完成时间，模型线的最新已交付
产物取 `completed_at` 最新的 `handoff_ready` 构建，同一线重建只改变最新产物而不创建新模型。
模型 artifact 的 handoff 字段和 Live2D version stage 在同一事务更新。

保留 `memory_vectors`，但增加业务写入前的 embedding 可用性检查。当前没有 embedding Provider 时，不写空向量；检索降级为 FTS5 + 固定记忆 + 近期记忆。

### 9.3 API

| 方法             | 路径                                    | 作用                                             |
| ---------------- | --------------------------------------- | ------------------------------------------------ |
| GET              | `/api/v1/pets`                          | 总览列表与 active 标记                           |
| POST             | `/api/v1/pets`                          | 从模型线创建 Pet                                 |
| POST             | `/api/v1/pet-model-imports`             | 上传并校验外部模型包，返回可创建 Pet 的 artifact |
| GET/PATCH/DELETE | `/api/v1/pets/:id`                      | 设置、软删除、CAS 更新                           |
| POST             | `/api/v1/pets/:id/launches`             | 准备启用，返回短 TTL launch                      |
| POST             | `/api/v1/pets/:id/update`               | 模型更新：未启用直接应用；已启用返回更新 launch  |
| POST             | `/api/v1/pets/:id/deactivate`           | 取消启用，CAS 清除当前 active Pet                |
| GET              | `/api/v1/pet-launches/:id`              | Pet renderer 获取运行时描述                      |
| POST             | `/api/v1/pet-launches/:id/commit`       | 模型成功后原子替换或切换更新产物                 |
| POST             | `/api/v1/pet-launches/:id/fail`         | 模型失败，保留旧 Pet                             |
| GET              | `/api/v1/pets/active/runtime`           | Pet 启动时恢复当前绑定                           |
| POST             | `/api/v1/pets/:id/chat-runs`            | 创建一轮 `pet.direct-chat` 运行                  |
| GET              | `/api/v1/pets/:id/memories`             | 筛选与分页                                       |
| PATCH/DELETE     | `/api/v1/pet-memories/:id`              | 固定、编辑、失效、删除                           |
| GET              | `/api/v1/pets/:id/tasks`                | 任务列表、摘要和连接健康                         |
| PATCH            | `/api/v1/pets/:id/monitor-settings`     | 头顶条、完成提醒、监听开关                       |
| POST             | `/api/v1/external-task-events`          | 外部任务源受限上报入口                           |
| GET              | `/api/v1/external-task-sources`         | 来源安装与观测状态                               |
| PATCH            | `/api/v1/external-task-sources/:source` | main 校准后同步来源安装状态（CAS）               |

表中 `POST /api/v1/pets/:id/deactivate` 已实现，是唯一的取消启用入口（CAS 清除 `enabled`，不删除模型、绑定与设置）。

聊天执行仍使用 `/api/v1/agent-runs/:id/events` 和 `/api/v1/agent-sessions/*`；不新增聊天 SSE 格式。

### 9.4 事件与失效

新增 `pet` 事件 scope，事件类型至少包括：

```text
pet.created
pet.updated
pet.launch.started
pet.launched
pet.launch.failed
pet.model.failed
pet.memory.updated
pet.task.status.updated
pet.task.completed
```

`event_log.scope_kind` 当前使用表级 CHECK，迁移必须重建表并保留既有 `seq/type/scope/payload`；不能只修改 TypeScript 联合类型。

Studio 和 Pet 继续共享 `ServerEventStream`，由统一的 TanStack Query invalidation/extractor 处理。完成提醒由 `pet.task.completed` 的转换游标驱动，不在刷新或重启时根据旧的 completed 行补发。

## 10. Direct Chat、人格与记忆

### 10.1 统一聊天实现

服务端注册 `pet.direct_chat` Agent Definition，入参至少包含：

```ts
interface PetDirectChatContext {
  petId: string
  runtimeBindingId: string
  personaVersionId: string
  personaPromptHash: string
  memorySpaceId: string
  time: string
  timezone: string
  retrievedMemories: string[]
  sessionSummary?: string | null
  recentMessages?: string[]
}
```

流程：

1. `POST /pets/:id/chat-runs` 读取当前 binding、PersonaVersion 和 provider。
2. 从 `memorySpaceId` 检索记忆；检索失败时以空记忆继续。
3. 创建或复用 `agent_session(entrypoint='pet.chat', scope=pets:<id>)`。
4. 通过 Agent Harness 启动 Definition，返回 `sessionId + runId`。
5. Pet 订阅现有 agent run 事件；首字前显示思考态，文本 delta 进入气泡或对话卡，完成后进入 idle。
6. 运行结束后创建 `pet.memory.extract` Job；Job handler 启动独立的 `pet.memory.extract` Agent Run，抽取出候选记忆时只写 `status=pending`，D-13 显示来源和管理动作。
7. 对话持久化、中断内容和 run 状态都由现有 agent session/run/message 结构承载。

快捷聊天与完整对话只改变展示容器，不改变 session/run 数据源。点击“查看全文”切换到完整对话面板，并定位同一 session。

### 10.2 时间与人格

- 每轮上下文由服务端生成 `time` 和 IANA `timezone`；renderer 提供当前时区，服务端固定时钟可注入。
- 人格来自已确认的 `PersonaVersion`，不可读取其他 Pet 或未绑定角色的人格。
- `persona_versions` 由数据库触发器约束为插入后不可变；角色设定或编译规则变化必须生成新版本，并写入新的 `runtime_bindings`；同一模型线的产物更新沿用人格与运行时绑定。
- 设置页只展示人格来源与摘要，不提供编辑入口；未绑定时显示“待接入”，不暴露内部版本 ID。
- Prompt 前缀顺序固定为：人格 → 运行时动作约束 → 长期记忆 → 会话摘要 → 最近消息 → 本轮时间/时区 → 当前输入。

### 10.3 记忆管理

检索顺序：

1. 当前空间的固定记忆，按重要度和更新时间。
2. FTS5 命中的 pending/active 记忆。
3. embedding 可用时补足向量召回；无 embedding 时不伪造相似度。
4. 最终按 token 预算截断，并保留来源 ID。

写入规则：

- 只从 Direct Chat 和用户明确操作生成可写候选。
- 每次写入保留 message/run source；任务摘要只保留最小投影。
- 冲突默认新增记录并通过 `supersedes_id` 表达关系，不静默覆盖。
- 删除先写 tombstone 和审计，再异步清理 FTS/vector。
- 修改或删除后下一轮立即按新状态检索。

## 11. Claude/Codex 任务投影

当前只有外部 Agent 进程探测，不能直接支持 D-04 至 D-06。实现增加 `ExternalTaskSource` 抽象：

```ts
interface NormalizedExternalTaskEvent {
  eventId: string
  source: 'claude' | 'codex'
  externalRunId: string
  projectLabel: string
  activityLabel: string | null
  status: 'working' | 'waiting' | 'completed' | 'failed' | 'cancelled' | 'unknown'
  startedAt: number
  updatedAt: number
  durationMs: number
}
```

- Claude/Codex adapter 只接受官方稳定事件源或受控本地 hook；不解析非稳定 transcript。
- 摄入先按 `(source,eventId)` 去重，再按 `externalRunId` 更新同一条投影。
- “完成提醒”只在数据库旧状态为 working/waiting、且不是应用重启首次读取时触发。
- 头顶条只取 working/waiting，按状态和最近活动排序，最多显示两行。
- 任务面板可显示 `activityLabel`，头顶条不得显示任务 description。
- 数据源不可用时返回 `available=false`，界面显示“任务状态暂不可用”，不保留旧值冒充当前状态。

接入前需用真实 Claude/Codex 版本验证事件字段和完成语义。若当前版本没有稳定只读事件源，D-04 至 D-06 保留入口但明确显示不可用，不以轮询进程名伪造任务。

### 11.1 实现状态（2026-12-22）

外部任务监听已改为受控 Hook 信号链路，旧版归一化事件上报被版本化信号替换：

- 契约：`packages/contracts/src/pet/task-monitor.ts` 增加 `hookSignalSchema`（`version: 2`，白名单字段与受限枚举）、`patchExternalTaskSourceInputSchema`、`externalTaskSourceDtoSchema`、`hookRuntimeDescriptorFileSchema`；`ExternalTaskDto` 增加 `expiresInMs`，`ExternalTaskSourceHealth` 增加 `status`。`POST /api/v1/external-task-events` 请求体改为 Hook 信号，`Idempotency-Key` 必须与 `deliveryId` 一致；新增 `GET /api/v1/external-task-sources` 与 `PATCH /api/v1/external-task-sources/:source`（`If-Match`，main 校准后同步启用意图、安装实例、配置状态与受限原因码，不能直接写可用性）。
- 存储：迁移 `0047_external_task_hooks.sql` 重建 `external_task_sources` / `external_task_events` / `external_tasks`，旧投影清空、两个来源默认禁用（`not_installed`）。新增轮次、会话、安装实例、观测时间、关闭时间与启动标识等字段；去重记录与关闭轮次保留 7 天分批清理。
- 鉴权：sidecar 为每个启用且配置完整的来源生成独立上报凭证并原子发布到 `<dataDir>/runtime/hook-reporter.json`（0600）；凭证只允许精确匹配的 `POST /api/v1/external-task-events`，绑定来源与安装实例，随安装实例变化或来源停用轮换/撤销。客户端 PATCH 与其余路由继续使用本地管理 token。
- Reporter：`apps/server/src/hook-reporter.ts` 由 `ELECTRON_RUN_AS_NODE=1 <Electron 可执行文件>` 启动，不依赖外部 node；流式提取顶层白名单字段（不保存 `tool_input`、`tool_response`、prompt 或消息正文），单次预算 1 秒（HTTP ≤ 500 ms），失败安全退出 0；打包为 `hook-reporter.cjs` 随 `extraResources` 分发。
- 安装：Electron main 负责合并/移除 Claude `settings.json` 与 Codex `hooks.json` 中的自有 handler（保留其他 hook 与未知字段，原子写与冲突重试），维护 `runtime/hook-installations.json` 安装记录；启动、sidecar 重连、配置变化与打开设置时校准并同步。Codex 未审核时显示 `pending_trust`，在 TUI 的 `Hooks need review` 审核后转为已安装。macOS 以外的平台保持 `unsupported`，不写配置。
- 状态机与提醒：轮次以 `prompt_id`（Claude）或 `turn_id`（Codex）派生 `externalRunId`，缺失时在事务内生成。同一事务检查来源启用/校准、安装实例、判重、顺序、终态保护与 5 分钟活动过期；`Stop` 仅在本次 sidecar 运行期内观测过该轮活动且轮次具备可靠关联时触发一次 `pet.task.completed`，文案为「本轮已结束」，不推断任务整体完成。`SessionEnd` 将会话内活动轮次关闭为 `unknown`；来源禁用/卸载时原子撤销活动投影。
- 桌宠与设置：`GET /pets/:id/tasks` 返回 `expiresInMs`；桌宠按最近截止点设置一次性定时器，在事件、休眠恢复与 SSE 重连时重拉快照，完成提醒按 `source + externalRunId` 去重且不重放历史气泡。Studio 桌宠设置新增两个来源的安装/修复/卸载入口与两项监控开关，默认关闭。

验证范围与限制：

- 仅 macOS arm64 完成实测（Claude Code 2.1.260、Codex CLI 0.153.2）；Windows/Linux 未验证，保持 `unsupported`。
- 已注册事件：Claude 为 `UserPromptSubmit`、`PreToolUse`、`PostToolUse`、`Stop`、`Notification(permission_prompt)`、`SessionEnd`；Codex 为 `UserPromptSubmit`、`PreToolUse`、`PostToolUse`、`Stop`、`SessionEnd`。Codex `PermissionRequest`、`Interrupt`、子代理与压缩事件未实测，不注册；等待授权/中断状态在该来源上依靠 5 分钟静默转 `unknown`。
- 性能原型（开发与打包 Electron 均可经 `ELECTRON_RUN_AS_NODE=1` 执行）P50 ≤ 47 ms、P95 ≤ 49 ms、20 路并发批次 P95 ≤ 192 ms，满足初始目标；详见来源笔记 §6.4。
- 已知限制：不读取 transcript 或进程列表、不截获审批、不补发丢失提醒；5 分钟静默只移出活动栏，不判定失败；stdin 超过 8 MiB 时丢弃该事件并安全退出；Codex 修改 `hooks.json` 后需重新在 CLI 审核。

## 12. 失败、安全与性能

### 12.1 失败恢复

| 故障            | 行为                                              |
| --------------- | ------------------------------------------------- |
| 首次无模型      | 紧凑 D-09 恢复卡；不显示三入口                    |
| 新模型加载失败  | 保留旧模型与最后一帧；一次轻提示；可重试/打开设置 |
| 激活提交失败    | 旧 Pet 保持 enabled，新 Pet 不变                  |
| Provider 不可用 | 模型和动作继续；输入禁用并给出重试/设置入口       |
| 流式中断        | 保留已收文本，标记中断，允许重试                  |
| sidecar 断连    | 已加载模型继续；重连后恢复 Query/SSE              |
| 记忆检索失败    | 本轮无记忆注入继续；记录诊断                      |
| 任务监听断开    | 图标显示异常点；面板显示连接错误                  |
| 拖拽位置失效    | 选择最近有效显示器并夹紧到工作区                  |

### 12.2 安全

- Pet renderer 保持 `sandbox: true`、`contextIsolation: true`、`nodeIntegration: false`。
- 模型只从 `agent2live-model://` 受控根加载；外部导入拒绝任意路径、远程 URL、符号链接和越界 ZIP。
- IPC 使用固定频道、schema 校验和发送窗口断言，不暴露通用 shell、文件或系统 API。
- Provider 密钥只由 main safeStorage 和 server resolver 使用，不进入 Pet DOM、日志或 DTO。
- 记忆、任务投影和诊断不保存完整外部 transcript、隐藏推理、token、原始工具输出。
- 删除、禁用和替换桌宠写审计事件；敏感正文不进入普通日志。

### 12.3 性能

- 透明窗口只覆盖模型和当前内容所需区域。
- Pixi resolution 上限为 2；空闲目标 20–30 FPS，交互/说话时再提升。
- `document.hidden` 或系统锁屏时暂停 ticker、物理和动作；恢复时重新同步时间。
- 任务条只替换变化的行，不重建整组；计时用本地 1 秒 tick 更新，不每秒请求服务端。
- Query 缓存以 Pet/session/task 为 key；SSE 只失效受影响 scope。
- 模型首次加载 P95 ≤ 2.5s，空闲 CPU P95 ≤ 2%，空闲 30 分钟总 RSS ≤ 350MB；用真实模型和 72 小时运行证据验收。

### 12.4 无障碍与输入法

- hover menu、面板、关闭、重试和记忆操作均可键盘访问，关闭后焦点回到触发点。
- 状态不只依赖颜色；焦点环使用 token。
- 尊重 `prefers-reduced-motion`，关闭跳动、淡入位移和循环脉冲。
- 打开含输入的面板时，窗口层级降至 `floating`，避免 macOS 输入法候选窗被 `screen-saver` 层级覆盖。
- 普通点击、拖拽和穿透不产生文本选择或浏览器上下文菜单。

## 13. 测试与验收

### 13.1 单元测试

- `pet-window-geometry`：初始右下角、保存位置恢复、显示器消失、模型 resize、面板展开/收起、屏幕夹紧、DPI 缩放和负空间。
- `live2d-runtime`：可视 bounds、headAnchor、hitTest、动作降级、优先级、idle 重排、模型双缓冲和销毁幂等。
- `contracts/pet`：未知字段、CAS、launch TTL、记忆状态和任务事件 schema。
- `domains/pet`：active 唯一、launch 原子提交/失败、persona 不可变、记忆空间隔离和完成事件去重。
- React 组件：三入口互斥、输入→思考→流式切换、长回答截断、完成提醒排队、恢复卡。

### 13.2 集成与 E2E

1. 从 `handoff_ready` 模型创建 Pet，进入 D-11，启用后出现在桌面并播放 idle。
2. B 替换 A 时，B 加载失败保持 A；B 成功后更新 active 和 lastStartedAt。
3. hover、拖拽、点击穿透、Studio 恢复交互和重启位置恢复。
4. 快捷聊天写入当前会话；完整对话显示同一消息；关闭后草稿和会话保留。
5. 输入首字前显示思考态，流式文本位于头部中心锚点，长回答通过“查看全文”进入完整会话。
6. Provider 失败时角色仍运行，恢复后继续发送。
7. 任务源发出 working → completed 时只提醒一次；刷新/重启不补发；同一批完成聚合。
8. 记忆编辑、固定、失效、删除后下一轮检索遵循新状态，且不跨模型空间。
9. D-01 至 D-14 在 1440×900 和窄 Studio 窗口下无重叠、裁切、空白大画布和错误焦点。

### 13.3 发布门禁

- `pnpm check` 全通过，OpenAPI manifest 覆盖所有新增 route。
- `pnpm test:e2e` 使用真实 Electron、临时数据目录、确定性 mock model/provider。
- 真实模型完成 idle 10 分钟、切换失败回滚、输入法、点击穿透和多显示器手工冒烟。
- 视觉证据同时覆盖 D-01 至 D-14；性能证据附目标机器和环境。

## 14. 实施顺序

> 状态更新（2026-12-14）：M1–M4 的代码实现已完成；M2–M4 的任务拆解与逐项状态见
> `docs/plans/2026-12-14-pet-remaining-plan.md`。对应关系：M2 = 阶段 A（A1–A9），
> M3-1 = 阶段 B（B1–B7），M3-2 = 阶段 C（C1–C5），M4 = 阶段 D（D1–D4）。
> 外部任务事件源的门禁结论见 `docs/architecture/2026-12-14-external-task-source-notes.md`：
> Claude Code 2.1.260 与 Codex CLI 0.153.2 均没有稳定只读事件协议，因此 C4 只登记
> `available=false`，不解析 transcript、不轮询进程名；D-04 至 D-06 保留入口并显式降级。
>
> 自动化验证（2026-12-14）：`pnpm typecheck:workspace`、`pnpm api:openapi:check`、
> `pnpm check:structure`、`pnpm check:code-style`、`pnpm check:agent-runtime`、
> `pnpm check:tsx-style`、`pnpm check:code-comments`、`pnpm check:module-boundaries`
> 全部通过；`pnpm test` 除 sandbox 进程相关项外全部通过（本会话的 `sandbox-exec`
> 被系统拒绝，属环境限制）。新增回归覆盖：聊天七段投影、记忆去重与检索、异步候选、
> 外部任务去重与完成转换、桌宠任务三种面板、跨屏 `displayId` 持久化。
>
> 状态更新（2026-12-22）：外部任务监听已落地：迁移 `0047_external_task_hooks.sql`、Hook 信号 v2 与来源同步 API、
> reporter 与打包入口、Electron 安装器与受限 IPC、状态机/过期/提醒以及 Studio 设置页均完成。
> `e2e/external-task-hook.spec.ts` 覆盖安装 → 真实 reporter → HTTP/SQLite/SSE → 桌宠双窗口 → 卸载；
> 真实 Claude Code 2.1.260 与 Codex CLI 0.153.2 在隔离配置下完成安装、Hook 上报与卸载验证（Codex 经 TUI 审核）。
> 仅 macOS arm64 声明支持，Windows/Linux 保持 `unsupported`；能力矩阵、性能与限制见
> `docs/architecture/2026-12-14-external-task-source-notes.md` §6 与本文件 §11.1。
>
> 仍需真实环境验收（本会话未执行）：真实模型 idle 10 分钟、72 小时性能与 RSS、
> 多显示器热插拔、真实 Provider 故障切换、系统输入法组合与 `test:e2e` 的 Electron 冒烟。

### M1：上桌外壳

- `live2d-runtime` 测量/命中/动作接口。
- 单窗口几何、点击穿透、拖拽、位置保存、双缓冲与失败恢复。
- Pet 路由 `/pets`、`/pets/:id`、D-10/D-11/D-12/D-14。
- Pet/绑定/launch 表与 API。

出口：通过验收的 Live2D 模型可创建、启用、替换和恢复；D-01/D-02/D-09/D-10/D-11/D-12/D-14 可用。

### M2：对话面

- `pet.direct_chat`、session 复用、快捷聊天和完整对话。
- 思考/流式/中断状态、气泡锚定、查看全文。
- Studio 聊天记录页。

出口：Direct Chat 在重启后连续；D-03 和 D-07/D-08 可用；Provider 故障不阻断模型。

### M3：记忆与任务

- persona 快照、记忆空间、FTS5 检索、异步记忆候选和 D-13。
- 外部任务投影、D-04/D-05/D-06、两项独立设置。
- embedding 能力可用后接入向量召回。

出口：记忆管理和任务提醒使用真实数据；数据源/Provider 不可用时明确降级。

### M4：发布收口

- 多显示器、DPI、长运行、性能、无障碍、审计和恢复演练。

## 15. 待确认与设计调用

1. **D-10 行内启用**：已解决。列表行内启用按钮已移除，启用只从 D-11/D-14 进入，与 PRD §10.9 一致。
2. **外部模型 artifact 泛化**：为直接导入外部模型，需要重构建 `model_artifacts` 的 source 关系和预览服务。若不改基建，只能先提供“从 Live2D 模型创建”，D-12 的导入外部模型延后。
3. **任务事件源**：Claude/Codex 的稳定只读事件协议必须先验证。没有可靠数据源时，不实现 D-04 至 D-06 的伪造投影。
4. **记忆向量召回**：当前 Provider 没有 embedding 能力。首版可以交付 FTS5 检索和可管理记忆，但不能声称已达到完整语义召回。

上述四项中，1 影响界面操作路径，2 影响数据库迁移与模型预览服务，3 影响 M3 可交付范围，4 影响记忆验收口径。进入实现前需要逐项确认。
