import AppKit
import SwiftUI

/// `--render-offline-chat <dir>`: a finished Session's empty chat off screen with `ImageRenderer`, then exits.
/// - `offline-before.png`: what it said before (the pane is not offline as far as the app knows): "Waiting for its first message".
/// - `offline-after.png`: the server says `offline` and kept nothing: "This Session is offline", transcript unavailable.
/// - `offline-conversation.png`: the server kept the conversation: the offline note above the saved messages.
@MainActor
enum OfflineChatSnapshot {
    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let pane = "w1:p9"
        var ok = true
        let now = Date().timeIntervalSince1970 * 1000
        let saved = [
            ChatMessage(id: "m1", role: .user, text: "The cloud box is gone, can you pick this up and open the PR?", ts: now - 3_600_000),
            ChatMessage(id: "m2", role: .assistant, text: "Done. I pushed `fix/chat-ui-polish` and opened the PR; checks are green. The cursor no longer blinks and the scroll holds while streaming.", ts: now - 3_000_000),
        ]
        for (name, offline, messages) in [("offline-before", false, []), ("offline-after", true, []), ("offline-conversation", true, saved)] as [(String, Bool, [ChatMessage])] {
            let store = AppStore(demo: true)
            store.connection = .demo
            if offline { store.offlinePanes.insert(pane) }
            let agent = try? JSONDecoder().decode(Agent.self, from: Data(#"{"paneId":"w1:p9","kind":"claude","name":"Claude Code","status":"idle"}"#.utf8))
            let view = VStack(alignment: .leading, spacing: 22) {
                HStack(spacing: 10) {
                    BotIcon(size: 14, color: Theme.textStrong)
                    Text("Chat UI polish: rules, cursor, scroll").font(Theme.font(15, .semibold)).foregroundStyle(Theme.textStrong)
                }
                Rectangle().fill(Theme.line).frame(height: 1)
                if offline, !messages.isEmpty { OfflineNote() }
                if messages.isEmpty { NoTranscriptView(paneId: pane, agent: agent, cloudLink: nil) }
                if !messages.isEmpty { TranscriptView(messages: messages, orchestrator: nil, working: false) }
            }
            .padding(24).frame(width: 760, alignment: .leading).background(Theme.page)
            let r = ImageRenderer(content: view.environment(store).environment(\.renderingSnapshot, true).environment(\.colorScheme, ChatRenderAppearance.scheme))
            r.scale = 2
            r.proposedSize = ProposedViewSize(width: 760, height: nil)
            guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
                  let png = rep.representation(using: .png, properties: [:]) else { ok = false; continue }
            let file = url.appendingPathComponent("\(name).png")
            try? png.write(to: file)
            print(file.path)
        }
        exit(ok ? 0 : 1)
    }
}
