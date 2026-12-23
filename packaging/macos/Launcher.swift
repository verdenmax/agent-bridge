import AppKit

@main @MainActor
final class Launcher: NSObject, NSApplicationDelegate {
    private let server = Process()
    private var console: URL?
    private var quitting = false
    private var status: NSStatusItem?

    static func main() {
        let app = NSApplication.shared
        let delegate = Launcher()
        app.delegate = delegate
        app.setActivationPolicy(.regular)
        withExtendedLifetime(delegate) { app.run() }
    }

    func applicationDidFinishLaunching(_ note: Notification) {
        NSApp.activate(ignoringOtherApps: true)
        let choice = NSAlert()
        choice.messageText = "选择连接方式"
        choice.informativeText = "有邀请码时，选择「直连或邀请码」，在网页的「设置 → 网络与中继」中加入。选择「公共中继」会启用 Iroh 公共中继和地址发现。"
        for button in ["直连或邀请码", "公共中继", "仅本机", "取消"] { choice.addButton(withTitle: button) }
        let idx = choice.runModal().rawValue - NSApplication.ModalResponse.alertFirstButtonReturn.rawValue
        guard (0...2).contains(idx) else { quit(); return }

        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        item.button?.title = "Agent Bridge"
        let menu = NSMenu()
        for (title, selector) in [("打开控制台", #selector(reopen)), ("停止服务并退出", #selector(quit))] {
            let entry = menu.addItem(withTitle: title, action: selector, keyEquivalent: "")
            entry.target = self
        }
        item.menu = menu
        status = item
        guard let binary = Bundle.main.executableURL?.deletingLastPathComponent().appendingPathComponent("agent-bridge") else {
            fail("找不到服务程序。"); return
        }
        var env = ProcessInfo.processInfo.environment
        env["PATH"] = (env["PATH"] ?? "/usr/bin:/bin") + ":/opt/homebrew/bin:/usr/local/bin:" + NSHomeDirectory() + "/.local/bin"
        let log = Pipe()
        server.environment = env
        server.executableURL = binary
        server.currentDirectoryURL = FileManager.default.homeDirectoryForCurrentUser
        server.arguments = ["--network", ["direct","relay","off"][idx], "serve", "--ui"]
        server.standardError = log
        server.standardOutput = FileHandle.nullDevice
        do { try server.run() } catch { fail(error.localizedDescription); return }
        Task { @MainActor in
            var detail = ""
            do {
                for try await line in log.fileHandleForReading.bytes.lines {
                    if line.hasPrefix("Open http://127.0.0.1:"), let url = URL(string:String(line.dropFirst(5))) {
                        console = url
                        reopen()
                    } else if line.hasPrefix("Error: ") {
                        detail = String(line.prefix(250))
                    }
                }
            } catch { detail = error.localizedDescription }
            if !quitting {
                if console != nil && !server.isRunning && server.terminationStatus == 0 { quit() }
                else { fail("请检查是否已有服务正在运行，以及项目和状态目录权限。\n" + detail) }
            }
        }
    }
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        reopen()
        return false
    }
    @objc private func reopen() {
        if let url = console { NSWorkspace.shared.open(url) }
    }
    @objc private func quit() { NSApp.terminate(nil) }
    func applicationWillTerminate(_ note: Notification) {
        quitting = true
        if server.isRunning { server.interrupt() }
    }
    private func fail(_ problem: String) {
        let alert = NSAlert()
        alert.messageText = "Agent Bridge 未能保持运行"
        alert.informativeText = problem
        alert.runModal()
        quit()
    }
}
