# Mac 菜单栏

用户登录后用两个独立的 LaunchAgent 运行。后台 Agent 按 docs/operations.md 生成登录项。菜单栏无需读配对配置，退出菜单栏不会停 Agent。系统重启后需要先登录。不要同时运行第二个 Agent。

菜单栏显示 MCP、连接图标、运行中的任务数及未读圆点。点开可查看心跳与本次启动最近六条消息。菜单只读本机 ~/.ai-workbench/run 下的 mini-mcp-status.json 和实例锁。状态文件以 0600 原子更新，不包含项目、路径、密钥、任务内容或模型回复。心跳超过 30 秒或进程已退出时不显示在线。在线只证明 Worker 与本机通道可用，Gemini 授权需要单独检查。

本机可用 swiftc macos/Menu.swift -o MiniMCPMenu 编译 AppKit 程序。登录项 local.mini-mcp.menu 指向 ~/Applications/Mini MCP.app/Contents/MacOS/MiniMCPMenu，RunAtLoad 开启，KeepAlive 仅在异常退出后生效。退出菜单栏后用 Finder 再打开应用，或执行以下命令。

    launchctl kickstart "gui/$(id -u)/local.mini-mcp.menu"

任务完成、失败、超时、等待决策以及断连超过一分钟时，Agent 尝试发送系统通知。横幅显示受 macOS 通知设置和专注模式影响。设备身份冲突时不会反复抢连。休眠期间不提供服务，唤醒后检查心跳并按需重连。

菜单会显示本次连续在线时长和最近一次中断的时间及原因。唤醒和点击「立即检测并按需重连」都通过 launchctl 向本机服务发送 SIGWINCH。健康连接继续使用，5 秒仍未响应才换连接。常规心跳每 10 秒一次，20 秒未见回应时再确认，30 秒未响应才重连。连续失败时退避最多约 5 秒。关闭码 4000 表示设备身份冲突，需人工核对。

连接事件在 mini-mcp-multi.log 中以 UTC 时间记录。异常断开或连续失败时最多每分钟请求一次无凭据的 Worker 健康页。HTTP 正常只能证明短请求可用。菜单栏与 Agent 配套升级，降级前先退出菜单栏。
