# 外部任务事件源可行性验证（C 阶段门禁）

> 日期：2026-12-14
>
> 对应计划：`docs/plans/2026-12-14-pet-remaining-plan.md` Task 0.2
>
> 验证目标：确认本机 Claude Code / Codex CLI 是否存在稳定的只读任务事件源或受控本地 hook，
> 能否为桌宠 D-04/D-05/D-06 提供真实的 working → completed 事件与去重键。

## 1. 验证环境

| 工具        | 本机版本            | 取版本命令         |
| ----------- | ------------------- | ------------------ |
| Claude Code | `2.1.260`           | `claude --version` |
| Codex CLI   | `codex-cli 0.153.2` | `codex --version`  |

验证方式为只读检查已安装 CLI 的帮助文本、配置与二进制内稳定字符串；未执行任何 Agent 运行，
未读取 transcript 内容，未改动本机 `~/.claude/settings.json` 或 `~/.codex/config.toml`。

## 2. Claude Code 事件能力

`claude --help` 与二进制字符串确认存在以下 hook 生命周期事件名（稳定枚举）：

`SessionStart`、`UserPromptSubmit`、`PreToolUse`、`PostToolUse`、`Stop`、`SubagentStop`、`SessionEnd`、`Notification`、`PreCompact`。

hook 以 JSON 经 stdin 传入，确认字段：`session_id`、`transcript_path`、`cwd`、`hook_event_name`、`permission_mode`。

另有 `--include-hook-events`，仅在 `--output-format=stream-json` 下把 hook 生命周期事件并入输出流。

字段映射结论：

- 有 `cwd`（可派生 projectLabel），有 `session_id`（可作为 externalRunId 的稳定基础）。
- **没有** 事件唯一 id、活动描述（activityLabel）、开始时间与持续时长（durationMs）。
- 完成语义：`Stop` / `SubagentStop` 只表示一轮助手回复结束，不等于“一个任务完成”；
  `SessionEnd` 表示会话结束。三者都不直接给出 `working → completed` 的业务转换。
- 去重键需要上报方自行合成，CLI 不提供单调递增的事件序号。

## 3. Codex CLI 事件能力

本机 `~/.codex/config.toml` 已配置 `notify = ["<客户端>", "turn-ended"]`。
`codex --help` 列出 `app-server`（实验性，含 `generate-json-schema`）、`agents`（会话列表）、
`exec` / `review` / `resume` 等子命令。二进制稳定字符串确认 `thread_id`、`cwd`、`rollout path` 等字段。

字段映射结论：

- 有 `thread_id`、`cwd`，可派生 externalRunId 与 projectLabel。
- **没有** 事件唯一 id、activityLabel、startedAt、durationMs。
- `notify` 的 `turn-ended` 只表示一轮结束；没有官方稳定的 `working → completed` 业务转换事件。
- 去重键同样需要上报方合成。

## 4. 结论与门禁判定

**没有稳定、开箱即读的任务事件源。** 两个 CLI 都提供受控本地 hook，但：

1. hook 需要用户在 CLI 侧额外配置，产品不能默认收到事件；
2. hook 缺少 `eventId`、活动描述、时长等归一化必需字段；
3. 完成语义是“轮次结束”，不是“任务完成”，`working → completed` 转换必须由上报方合成；
4. 设计明确禁止解析非稳定 transcript，也禁止轮询进程名伪造任务。

因此按计划 Task 0.2 判定为 **“受控 hook 可用但默认未接入”**，采取如下范围：

- 实现 C1–C3：归一化 schema、数据表、`POST /api/v1/external-task-events` 受限上报入口、
  `GET /pets/:id/tasks` 与监控设置。这构成计划允许的“入口”。
- C4 适配器在无上报方注册时返回 `available=false` 与原因码 `HOOK_NOT_CONFIGURED`；
  仅在收到通过 schema 校验的归一化事件后把对应 source 标记为 available。
- C5 桌面 UI 在 `available=false` 时显示“任务状态暂不可用”，不保留旧值，不伪造进度。
- 不实现进程名轮询，不解析 transcript，不合成未上报的完成事件。

## 5. 字段映射（上报方约定）

上报方需按 `normalizedExternalTaskEventSchema` 提供完整事件；CLI hook 只提供下表左侧字段，
其余由受控上报方在受信任的本地进程内合成：

| 归一化字段                               | 来源                                         | 说明                                                                            |
| ---------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------- |
| `eventId`                                | 上报方合成                                   | 建议 `sha256(source + thread/session + 轮次序号)`，用于 `(source,eventId)` 去重 |
| `source`                                 | 上报方声明                                   | `claude` / `codex`                                                              |
| `externalRunId`                          | `session_id`（Claude）/ `thread_id`（Codex） | 投影键 `(source,externalRunId)`                                                 |
| `projectLabel`                           | `cwd` 末段                                   | 只取项目名，不带绝对路径                                                        |
| `activityLabel`                          | 上报方合成或 null                            | 无稳定来源时传 null                                                             |
| `status`                                 | hook 事件名映射                              | `working`/`waiting`/`completed`/`failed`/`cancelled`/`unknown`                  |
| `startedAt` / `updatedAt` / `durationMs` | 上报方本地时钟                               | 毫秒整数，非负                                                                  |

完成提醒的“非首次读取”由服务端状态机保证：只有旧状态为 `working`/`waiting` 且不是应用启动后
对该投影的首次写入时才写 `pet.task.completed`，刷新或重启不补发。

## 6. 受控 Hook 能力矩阵（2026-12-22 实测）

验证环境：macOS 26.4 arm64；Claude Code 2.1.260；Codex CLI 0.153.2。所有实测使用临时 `HOME`、
`CLAUDE_CONFIG_DIR` / `CODEX_HOME`、临时工作目录与脱敏探针（只记录字段名、类型与摘要），
未改动日常配置；交互式测试显式设置 `DISABLE_AUTOUPDATER=1`。Codex 使用本地 Responses mock
服务与隔离配置做真实回调，未使用真实账号或外部模型。

### 6.1 配置与信任

| 项目       | Claude Code 2.1.260                                   | Codex CLI 0.153.2                                                                                                        |
| ---------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| 配置目录   | `~/.claude`，`CLAUDE_CONFIG_DIR`（绝对路径）可替换    | `~/.codex`，`CODEX_HOME` 可替换                                                                                          |
| Hook 文件  | `<config>/settings.json` 的 `hooks` 字段              | `$CODEX_HOME/hooks.json` 的 `hooks` 字段                                                                                 |
| 结构       | 事件名 → `[{ matcher?, hooks: [{ type, command }] }]` | 同左；`command` 处理器支持 `timeout`（秒）与 `async`                                                                     |
| 信任       | 用户 settings 中的 hook 直接执行，无单独审核          | 未信任的 handler 不执行；`codex exec` 静默跳过，TUI 启动时显示 `Hooks need review` 审核界面                              |
| 信任持久化 | 无                                                    | `$CODEX_HOME/config.toml` 的 `[hooks.state."<hooks.json 绝对路径>:<snake_event>:<group>:<handler>"]` 下的 `trusted_hash` |
| 功能开关   | 无                                                    | `hooks` feature 默认 stable 开启                                                                                         |

Codex 的 `trusted_hash` 由 CLI 内部规范化计算，外部无法稳定复现；外部只应识别状态记录是否存在。
无法确认 `trusted_hash` 与当前配置一致时按「等待验证」展示。修改 `hooks.json` 后哈希变化，需重新审核。

### 6.2 实测事件与字段

Claude Code 2.1.260（隔离配置下通过 `claude -p` 与 PTY 交互触发真实回调）：

| 事件               | 已验证 | 字段（实测）                                                                                             | 备注                                                                                             |
| ------------------ | ------ | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `SessionStart`     | 是     | `session_id`、`transcript_path`、`cwd`、`hook_event_name`、`source`（`startup` / `resume`）、`model`     | 无 `prompt_id`                                                                                   |
| `UserPromptSubmit` | 是     | `session_id`、`transcript_path`、`cwd`、`prompt_id`、`permission_mode`、`hook_event_name`、`prompt`      | 每次提交生成新的 `prompt_id`                                                                     |
| `PreToolUse`       | 是     | 通用字段、`prompt_id`、`tool_name`、`tool_input`、`tool_use_id`                                          | `tool_use_id` 为 `call_…` 形态                                                                   |
| `PostToolUse`      | 是     | 同 `PreToolUse`，另 `tool_response`、`duration_ms`                                                       | 与 `PreToolUse` 的 `tool_use_id` 相同                                                            |
| `Stop`             | 是     | 通用字段、`prompt_id`、`stop_hook_active`、`last_assistant_message`、`background_tasks`、`session_crons` | 正常结束触发；中断不触发                                                                         |
| `SubagentStop`     | 是     | 通用字段、`agent_type`、`agent_id`、`stop_hook_active`                                                   | 与父轮次 `Stop` 可区分                                                                           |
| `Notification`     | 部分   | 通用字段、`prompt_id`、`message`、`notification_type`                                                    | 已实测 `permission_prompt`；省略 matcher 与指定 `permission_prompt` 均投递；弹窗出现后数秒内发出 |
| `SessionEnd`       | 是     | `session_id`、`transcript_path`、`cwd`、`hook_event_name`、`reason`（`other`）、`prompt_id`              | `-p` 正常结束投递；强制终止进程不投递                                                            |

- 没有 `turn_id`；轮次的稳定关联键为 `prompt_id`（同轮多个事件的 `prompt_id` 相同）。
- 二进制枚举的其它通知类型（`idle_prompt`、`auth_success`、`elicitation_dialog`、`agent_needs_input`、
  `agent_completed` 等）未逐项实测；`permission_prompt` 以外的通知不进入任务状态机。
- Claude 无 Interrupt hook 事件；交互中按 Esc 中断不会发出 `Stop` 或 `SessionEnd`。
- `PreCompact` 事件字符串存在，未做实测。

Codex CLI 0.153.2（隔离 `CODEX_HOME` 与本地 Responses mock 做真实回调；通过 TUI 审核后落盘 `hooks.state`）：

| 事件                             | 已验证         | 字段（实测与 `rust-v0.153.2` 源码一致）                                                                    | 备注                                   |
| -------------------------------- | -------------- | ---------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| `SessionStart`                   | 是             | `session_id`、`transcript_path`、`cwd`、`hook_event_name`、`model`、`permission_mode`、`source`            | 无 `turn_id`                           |
| `UserPromptSubmit`               | 是             | `session_id`、`turn_id`、`transcript_path`、`cwd`、`hook_event_name`、`model`、`permission_mode`、`prompt` | `turn_id` 为轮次稳定标识               |
| `PreToolUse`                     | 是             | 通用字段、`turn_id`、`tool_name`（shell 规范名为 `Bash`）、`tool_input`、`tool_use_id`                     | 与 `PostToolUse` 的 `tool_use_id` 相同 |
| `PostToolUse`                    | 是             | 同 `PreToolUse`，另 `tool_response`                                                                        |                                        |
| `Stop`                           | 是             | 通用字段、`turn_id`、`stop_hook_active`、`last_assistant_message`                                          | 正常结束                               |
| `SessionEnd`                     | 是             | `session_id`、`transcript_path`、`cwd`、`hook_event_name`、`reason`                                        | `reason` 实测为 `other`；无 `turn_id`  |
| `PermissionRequest`              | 否（源码核对） | `session_id`、`turn_id`、`tool_name`、`tool_input` 等                                                      | 未在本机触发授权等待                   |
| `Interrupt`                      | 否（源码核对） | `session_id`、`turn_id`、`model`、`permission_mode` 等                                                     | `codex exec` 发送 SIGINT 未产生该事件  |
| `SubagentStart` / `SubagentStop` | 否（源码核对） | `agent_id`、`agent_type`、`turn_id` 等                                                                     | 未触发子代理                           |
| `PreCompact` / `PostCompact`     | 否（源码核对） | `trigger` 等                                                                                               | 未触发压缩                             |

- hook 输入的 `session_id` 与 `codex exec --json` 输出的 `thread_id` 一致（实测哈希对应）。
- 同一轮次内 `UserPromptSubmit`、`PreToolUse`、`PostToolUse`、`Stop` 的 `turn_id` 一致。
- `timeout` 单位为秒；`SessionEnd` / `Interrupt` 默认 1 秒、上限 3 秒，其它事件默认 600 秒。
- 未信任的 hook 在 `codex exec` 中静默跳过；TUI 选择 `Trust all and continue` 后写入 `hooks.state` 才执行。

### 6.3 实测事件顺序

```text
Claude 普通轮次：SessionStart(startup) → UserPromptSubmit → [PreToolUse → PostToolUse]* → Stop → SessionEnd
Claude 续轮：    SessionStart(resume) → UserPromptSubmit → Stop → SessionEnd
Claude 子代理：  … → PreToolUse(Agent) → SubagentStop(agent_type, agent_id) → PostToolUse → Stop → SessionEnd
Claude 等待授权：… → PreToolUse → Notification(notification_type=permission_prompt)
Claude 中断：    UserPromptSubmit 之后无 Stop 与 SessionEnd
Codex 普通轮次： SessionStart → UserPromptSubmit → [PreToolUse → PostToolUse]* → Stop → SessionEnd
```

并发工具调用时 `PreToolUse` / `PostToolUse` 可能交错出现且各工具的 `tool_use_id` 不同。

### 6.4 Electron 运行时载体基准

原型以 `ELECTRON_RUN_AS_NODE=1 <Electron 可执行文件> <reporter.cjs> <endpoint>` 启动，读取 stdin、
发送一次本地 HTTP POST 后退出（Electron 44.7.2 / Node 24.21.0 / macOS 26.4 arm64）。每方案预热
5 次后顺序 100 次，另 20 路并发 5 轮，所有请求均收到 202：

| 载体                | P50    | P95    | 最大   | 20 路并发批次 P95 | 失败 |
| ------------------- | ------ | ------ | ------ | ----------------- | ---- |
| 开发目录 Electron   | 46.1ms | 47.9ms | 62.2ms | 179.7ms           | 0    |
| 打包 app 可执行文件 | 46.4ms | 48.2ms | 49.2ms | 191.7ms           | 0    |
| 系统 node           | 32.5ms | 34.3ms | 36.1ms | 158.2ms           | 0    |

- 满足初始目标（P50 ≤ 50ms、P95 ≤ 150ms、单次总预算 1s）；开发与打包载体均可通过
  `ELECTRON_RUN_AS_NODE=1` 直接执行 `.cjs`，不依赖外部 node。
- 以上为系统页缓存已热时的数据，未做清空页缓存的冷启动测量。
- 交互式隔离测试必须设置 `DISABLE_AUTOUPDATER=1`，否则 CLI 会触发自更新。

### 6.5 对实现的约束

- Claude 以 `prompt_id` 作为轮次键；缺失时由 sidecar 在接受 `submit` 的事务内生成。
- Codex 以 `turn_id` 作为轮次键；`SessionStart` / `SessionEnd` 无 `turn_id`，`SessionEnd` 只按
  `session_id` 关闭所属会话。
- 已验证可注册的事件：Claude 为 `SessionStart`、`UserPromptSubmit`、`PreToolUse`、`PostToolUse`、
  `Stop`、`SubagentStop`、`Notification(permission_prompt)`、`SessionEnd`；Codex 为 `SessionStart`、
  `UserPromptSubmit`、`PreToolUse`、`PostToolUse`、`Stop`、`SessionEnd`。
- Codex 的 `PermissionRequest`、`Interrupt`、子代理与压缩事件尚未完成本机真实回调验证，在验证前
  不注册；等待授权与中断状态在该来源上保持不可用或由超时转 unknown。
- 仅 macOS arm64 完成验证；Windows 与 Linux 未验证，保持 unsupported。

### 6.6 真实链路与自动化验证（2026-12-22）

- 隔离 sidecar（临时 `AGENT2LIVE_DATA_DIR`）下由安装器写入 Hook 配置并同步来源状态：
  Claude Code 2.1.260 使用安装器生成的真实命令执行两轮（第二轮 `--resume`），
  `UserPromptSubmit`、`Read` 工具前后、`Stop`、`SessionEnd` 均到达 sidecar，来源转为 `active`，
  两轮均 `completed` 并产生两次完成事件；卸载后 `settings.json` 恢复为 `{}`，旧凭证失效。
  Codex CLI 0.153.2 经 TUI 完成目录信任与 `Hooks need review` 审核并写入 `config.toml`
  `hooks.state`，校准转为 `installed`，`codex exec` 与 `codex exec resume --last` 两轮
  均上报 `UserPromptSubmit`、`Stop` 并产生完成事件；卸载后 `hooks.json` 恢复为 `{}`。
- `e2e/external-task-hook.spec.ts` 在真实 Electron 双窗口下覆盖：设置页安装 Claude/Codex、
  读取隔离配置中的真实 runner 命令、写入含敏感探针的脱敏 stdin、真实 HTTP/SQLite/SSE 到桌宠
  状态栏与「本轮已结束」气泡、监控开关、Codex 审核状态转换、卸载与旧命令重放拒绝；
  测试断言数据库文件不包含 prompt、工具输入输出与回复正文探针。
- 未完成真实 CLI 回调的部分保持未注册：Codex `PermissionRequest`、`Interrupt`、子代理与压缩事件；
  Claude 的授权等待与中断只完成过探针级真实回调（未重复使用安装器命令验证）。
