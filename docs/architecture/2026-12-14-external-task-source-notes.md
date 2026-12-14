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
