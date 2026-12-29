# ADR 0017 Agent 受限 Bash 执行

状态：实施中（2026-12-29）
日期：2026-12-29

修订 ADR 0009 中任意 Shell 命令限制。仅允许显式选择 Bash 的 Agent 通过隔离执行端口运行命令。首版仅调试助手采用独立、默认关闭的设置，绑定 commands 能力并逐次审批。

系统级隔离代码归 packages/sandbox-runtime，Agent 只消费注入的 ShellExecutor。首版使用 macOS sandbox-exec 和固定可执行文件集合，禁止网络、宿主文件读取、工作区写入以及继承宿主环境。命令只进入内层 Bash 的参数。不可用、拒绝或取消时禁止降级执行。

保留原 JS/TS 图层脚本的独立 runner、输入约束和产物处理；业务 Tool、后端契约、草稿和资产证据归 Server 的 application/sandbox。Node 与 Bash 共用 sandbox-runtime 的底层进程设施，分别维护隔离策略。Bash 不获得脚本后端的授权，也不产生正式业务资产。执行目录独立且只读，因此不在用户的仓库创建或清洗 Git 文件。

完成真实平台隔离与清理测试之后方可将命令沙箱视为可交付能力。
