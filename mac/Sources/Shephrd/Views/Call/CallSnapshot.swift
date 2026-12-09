import AppKit
import SwiftUI

// The call screen without a key: `--call-demo` opens it in a window running `RealtimeCall.demo()`, and
// `--render-call <dir>` renders it off screen to PNGs. Neither needs a server, a key or a mic.

extension CallController {
    /// The fixture rail for the demo call: two Needs-you items and three PRs (the demo Workspace's).
    static var demoRail: CallRail {
        let gh = "https://github.com/Lumen-Inc/lumen-app/pull/"
        return CallRail(
            needsYou: [
                CallRailItem(id: "demo-ny-1", title: "Approve the share-links PR merge", detail: "Share links · #2477 · checks passing"),
                CallRailItem(id: "demo-ny-2", title: "Backfill the 41,208 old rows, or only fix new writes?", detail: "Coinbase venue fix"),
            ],
            prs: [
                StandupPr(url: gh + "2477", number: 2477, state: "open", checks: "passing"),
                StandupPr(url: gh + "2479", number: 2479, state: "open", checks: "failing"),
                StandupPr(url: gh + "2481", number: 2481, state: "draft", checks: "pending"),
            ])
    }

    /// The demo app's (`--demo`) rail for a Workspace: its own Needs-you items and its standup's open PRs.
    static func demoRail(items: [AttentionItem], standup: Standup?) -> CallRail {
        CallRail(needsYou: items.map { CallRailItem(id: $0.id, title: $0.title, detail: $0.summary.isEmpty ? nil : $0.summary) },
                 prs: (standup?.prs ?? []).filter { $0.state != "merged" && $0.state != "closed" })
    }
}

/// `--call-demo`: the call screen alone in the window, running the scripted demo call.
struct CallDemoWindow: View {
    @StateObject private var controller = CallController(demoWorkspaceId: "wA", workspaceName: "lumen-app", rail: CallController.demoRail)

    var body: some View {
        CallView(controller: controller, onClose: { NSApp.terminate(nil) })
            .frame(width: CallView.size.width, height: CallView.size.height)
            .onAppear { controller.start() }
    }
}

/// `--render-call <dir>`: the demo call rendered with `ImageRenderer` at points along its script, then the muted, ended
/// and no-key screens. Writes `call-1-connecting.png` … `call-8-no-key.png`, then exits.
@MainActor
enum CallSnapshot {
    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        var ok = true
        let controller = CallController(demoWorkspaceId: "wA", workspaceName: "lumen-app", rail: CallController.demoRail)
        controller.start()
        /// Runs the demo until `state` holds (polling every 20 ms, at most `timeout` s), then renders: each frame shows
        /// the state it is named for, whatever the machine's speed. A state never reached fails the run.
        func when(_ name: String, timeout: TimeInterval = 15, _ state: (RealtimeCall) -> Bool) {
            let deadline = Date().addingTimeInterval(timeout)
            while let call = controller.call, !state(call), Date() < deadline {
                RunLoop.current.run(until: Date().addingTimeInterval(0.02))
            }
            guard let call = controller.call, state(call) else {
                FileHandle.standardError.write(Data("\(name): state not reached\n".utf8))
                ok = false
                return
            }
            ok = write(controller, to: url, name) && ok
        }
        func words(_ s: String) -> Int { s.split(separator: " ").count }
        when("call-1-connecting.png") { $0.phase == .connecting }
        when("call-2-agent-speaking.png") { $0.phase == .agentSpeaking && words($0.liveAgentText) >= 8 }
        when("call-3-you-speaking.png") { $0.phase == .userSpeaking && words($0.liveUserText) >= 3 }
        when("call-4-tool-action.png") { !$0.actions.isEmpty }
        when("call-5-agent-answers.png") { $0.phase == .agentSpeaking && $0.liveAgentText.hasPrefix("Share links") && words($0.liveAgentText) >= 9 }
        controller.call?.setMuted(true)
        when("call-6-muted.png") { $0.isMuted }
        controller.hangUp()
        when("call-7-ended.png") { $0.phase == .ended }
        let noKey = CallController(demoWorkspaceId: "wA", workspaceName: "lumen-app", rail: CallController.demoRail)
        noKey.showStartError(CallController.noKeyMessage)
        ok = write(noKey, to: url, "call-8-no-key.png") && ok
        exit(ok ? 0 : 1)
    }

    private static func write(_ controller: CallController, to dir: URL, _ name: String) -> Bool {
        let view = CallView(controller: controller)
            .frame(width: CallView.size.width, height: CallView.size.height)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, SnapshotScheme.current)
        let r = ImageRenderer(content: view)
        r.scale = 2
        let file = dir.appendingPathComponent(name)
        guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else { return false }
        try? png.write(to: file)
        print(file.path)
        return true
    }
}
