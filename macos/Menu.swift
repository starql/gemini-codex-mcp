import AppKit

struct Snapshot: Decodable {
    struct Event: Decodable { let at: Double; let type: String }
    let pid: Int32
    let state: String
    let since: Double?
    let cause: String?
    let lostAt: Double?
    let pong: Double
    let active: Int
    let events: [Event]
}

final class MenuBar: NSObject, NSApplicationDelegate, NSMenuDelegate {
    let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    let menu = NSMenu()
    let folder = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".ai-workbench/run")
    let clock = DateFormatter()
    var timer: Timer?
    var readThrough = UserDefaults.standard.double(forKey: "readThrough")
    var snapshot: Snapshot?
    var label = ""
    var open = false
    let messages = ["done":"任务完成", "needs_decision":"等待你的决定", "failed":"任务失败", "timeout":"任务超时",
                    "unknown":"结果待核实", "stopped_job":"任务已停止", "startup_failed":"启动任务失败"]

    func applicationDidFinishLaunching(_ note: Notification) {
        clock.dateFormat = "HH:mm:ss"
        menu.delegate = self
        item.menu = menu
        refresh()
        timer = Timer.scheduledTimer(withTimeInterval: 3, repeats: true) { [weak self] _ in self?.refresh() }
        NSWorkspace.shared.notificationCenter.addObserver(self, selector: #selector(wake),
            name: NSWorkspace.didWakeNotification, object: nil)
        print("Mini MCP menu ready")
        fflush(stdout)
    }
    @objc func wake() {
        refresh()
        recheck()
    }
    @objc func recheck() {
        guard let s = snapshot, s.since != nil, s.state != "conflict", s.state != "stopped" else { return }
        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        task.arguments = ["kill", "SIGWINCH", "gui/\(getuid())/local.mini-mcp.agent"]
        try? task.run()
    }
    @objc func refresh() {
        let now = Date().timeIntervalSince1970 * 1000
        snapshot = (try? Data(contentsOf: folder.appendingPathComponent("mini-mcp-status.json")))
            .flatMap { try? JSONDecoder().decode(Snapshot.self, from: $0) }
        var icon = "exclamationmark.circle.fill"
        label = "未检测到 Agent"
        var suffix = ""
        if let s = snapshot {
            let owner = try? String(contentsOf: folder.appendingPathComponent("mini-mcp.lock"), encoding: .utf8)
            if s.state == "conflict" { label = "设备身份冲突，已暂停" }
            else if s.pid > 0 && owner?.hasPrefix("\(s.pid) ") == true && kill(s.pid, 0) == 0 {
                if s.state == "online" && (0..<30000).contains(now - s.pong) {
                    icon = s.active > 0 ? "gearshape.2.fill" : "checkmark.circle.fill"
                    label = "已连接 Worker"
                } else if s.state == "connecting" { label = "正在确认连接"; icon = "arrow.triangle.2.circlepath" }
                else if s.state == "checking" { label = "正在复核心跳"; icon = "arrow.triangle.2.circlepath" }
                else if s.state == "offline" { label = "连接中断，正在重试" }
                else if s.state == "online" { label = "心跳过期，等待重连" }
                if s.active > 0 { suffix = " \(s.active)" }
            }
            if !open && s.events.contains(where: { $0.at > readThrough }) { suffix += " •" }
        }
        item.button?.title = " MCP" + suffix
        item.button?.image = NSImage(systemSymbolName: icon, accessibilityDescription: label)
        item.button?.imagePosition = .imageLeading
        item.button?.toolTip = label
    }
    func menuWillOpen(_ menu: NSMenu) {
        open = true
        refresh()
        menu.removeAllItems()
        func row(_ text: String) {
            menu.addItem(withTitle: text, action: nil, keyEquivalent: "")
        }
        row("Mini MCP   ·   " + label)
        if let s = snapshot {
            if label == "已连接 Worker", let start = s.since, start > 0 {
                let seconds = max(0, Int(Date().timeIntervalSince1970 - start / 1000))
                row(String(format: "连续在线   %02d:%02d:%02d", seconds/3600, seconds/60%60, seconds%60))
            }
            if let lost = s.lostAt, lost > 0, let cause = s.cause {
                row("上次中断   " + clock.string(from: Date(timeIntervalSince1970: lost/1000)) + "   " + cause)
            }
            if s.pong > 0 { row("最近心跳   " + Date(timeIntervalSince1970: s.pong/1000).formatted(date: .abbreviated, time: .standard)) }
            if label == "已连接 Worker" { row(s.active == 0 ? "当前空闲" : "执行中   \(s.active) 个任务") }
            menu.addItem(.separator())
            row("本次启动的消息")
            if s.events.isEmpty { row("暂无任务消息") }
            for event in s.events {
                row(clock.string(from: Date(timeIntervalSince1970: event.at/1000)) + "    " + (messages[event.type] ?? "任务状态更新"))
            }
            if let time = s.events.first?.at {
                readThrough = time
                UserDefaults.standard.set(time, forKey: "readThrough")
            }
        }
        menu.addItem(.separator())
        if let s = snapshot, s.since != nil, s.state != "conflict", s.state != "stopped" {
            menu.addItem(withTitle: "立即检测并按需重连", action: #selector(recheck), keyEquivalent: "").target = self
        }
        menu.addItem(withTitle: "刷新状态", action: #selector(refresh), keyEquivalent: "r").target = self
        menu.addItem(withTitle: "退出菜单栏（保留 Agent）", action: #selector(quit), keyEquivalent: "q").target = self
    }
    func menuDidClose(_ menu: NSMenu) { open = false; refresh() }
    @objc func quit() { NSApp.terminate(nil) }
}

let app = NSApplication.shared
let delegate = MenuBar()
app.setActivationPolicy(.accessory)
app.delegate = delegate
app.run()
