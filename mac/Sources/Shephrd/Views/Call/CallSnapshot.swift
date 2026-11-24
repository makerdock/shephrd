import AppKit
import SwiftUI

// The call screen without a key: `--call-demo` opens it in a window running `RealtimeCall.demo()`, and
// `--render-call <dir>` renders it off screen to PNGs. Neither needs a server, a key or a mic.

extension CallController {
    /// The fixture rail for the demo call: two Needs-you items and three PRs (the demo Workspace's).
    static var demoRail: CallRail {
        let gh = "https://github.com/Capacitr-Inc/capacitr-app/pull/"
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
    @StateObject private var controller = CallController(demoWorkspaceId: "wA", workspaceName: "capacitr-app", rail: CallController.demoRail)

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
        let controller = CallController(demoWorkspaceId: "wA", workspaceName: "capacitr-app", rail: CallController.demoRail, speed: 2)
        controller.start()
        let began = Date()
        func at(_ seconds: TimeInterval, _ name: String) {
            RunLoop.current.run(until: began.addingTimeInterval(seconds))
            ok = write(controller, to: url, name) && ok
        }
        at(0.15, "call-1-connecting.png")
        at(2.0, "call-2-agent-speaking.png")
        at(3.25, "call-3-you-speaking.png")
        at(3.8, "call-4-tool-action.png")
        at(5.0, "call-5-agent-answers.png")
        controller.call?.setMuted(true)
        at(5.3, "call-6-muted.png")
        controller.hangUp()
        at(5.5, "call-7-ended.png")
        let noKey = CallController(demoWorkspaceId: "wA", workspaceName: "capacitr-app", rail: CallController.demoRail)
        noKey.showStartError(CallController.noKeyMessage)
        ok = write(noKey, to: url, "call-8-no-key.png") && ok
        exit(ok ? 0 : 1)
    }

    private static func write(_ controller: CallController, to dir: URL, _ name: String) -> Bool {
        let view = CallView(controller: controller)
            .frame(width: CallView.size.width, height: CallView.size.height)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, .dark)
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
