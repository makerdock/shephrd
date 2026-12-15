import AppKit
import SwiftUI

/// `--render-chat <paneId> <dir>`: loads the pane's live content (plus state, its prompt when blocked, and the audit),
/// renders its chat off screen with `ImageRenderer`, writes PNGs and exits. No window, no screen capture.
/// - `chat-<pane>.png`: the latest turns as the app shows them (work blocks folded, the newest open while working).
/// - `chat-<pane>-expanded.png`: fewer turns with every work block open (shell, diffs, writes, todos…).
/// - `chat-<pane>-tools.png`: the first real call of each `detail.kind` in the whole pane, as one open block.
@MainActor
enum ChatSnapshot {
    static func renderAndExit(paneId: String, to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)

        let loaded = load(paneId: paneId)
        let store = AppStore(demo: false)
        store.connection = .online
        store.state = loaded.state
        store.audit = loaded.audit
        if let p = loaded.prompt { store.prompts[paneId] = p }
        switch loaded.content {
        case .transcript(_, let messages)?: store.merge(messages, into: paneId)
        case .terminal(let text)?: store.terminals[paneId] = text
        case .offline?: store.offlinePanes.insert(paneId)
        case nil: break
        }
        if let s = loaded.state { store.selectedWorkspaceId = s.workspaces.first { ws in ws.orchestrators.contains { $0.agents.contains { $0.paneId == paneId } } }?.id }
        for line in DecodeDiagnostics.drainSkipped(type: "render-chat") { DecodeDiagnostics.log(line) }

        let orchestrator = store.workspaces.flatMap(\.orchestrators).first { $0.agents.contains { $0.paneId == paneId } }
        let messages = store.messages(for: paneId)
        let safe = paneId.replacingOccurrences(of: ":", with: "-")
        var ok = loaded.error == nil
        if let e = loaded.error { FileHandle.standardError.write(Data("render-chat: \(e)\n".utf8)) }

        // One example call per detail kind (and one failed call), from anywhere in the pane.
        var seen = Set<String>(), samples: [ToolCall] = []
        for t in messages.flatMap({ $0.tools ?? [] }) {
            let k: String = {
                switch t.detail {
                case .shell: return t.state == .error ? "shell-error" : "shell"
                case .edit: return "edit"; case .write: return "write"; case .read: return "read"; case .search: return "search"
                case .todos: return "todos"; case .agent: return "agent"; case .web: return "web"; case .mcp: return "mcp"
                case .unknown, .none: return "other"
                }
            }()
            if seen.insert(k).inserted { samples.append(t) }
        }
        let now = Date().timeIntervalSince1970 * 1000
        let toolsMessage = ChatMessage(id: "render-tools", role: .tool, text: "", ts: now, tools: samples, prUrl: nil)

        for (suffix, count, expand) in [("", 40, false), ("-expanded", 14, true), ("-tools", 0, true)] {
            let shown = suffix == "-tools" ? [toolsMessage] : lastTurns(messages, count)
            let view = ChatSnapshotView(paneId: paneId, orchestrator: orchestrator, messages: shown)
                .environment(store)
                .environment(\.expandAllWork, expand)
                .environment(\.renderingSnapshot, true)
                .environment(\.colorScheme, ChatRenderAppearance.scheme)
            let r = ImageRenderer(content: view)
            r.scale = 2
            r.proposedSize = ProposedViewSize(width: 840, height: nil)
            let file = url.appendingPathComponent("chat-\(safe)\(suffix).png")
            if let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
               let png = rep.representation(using: .png, properties: [:]) {
                try? png.write(to: file)
                print("\(file.path)  \(Int(img.size.width))×\(Int(img.size.height)) pt, \(messages.count) messages in the pane")
            } else {
                ok = false
            }
        }
        exit(ok ? 0 : 1)
    }

    /// The tail of the conversation starting at a user or text turn, so the render doesn't open mid-block.
    private static func lastTurns(_ messages: [ChatMessage], _ n: Int) -> [ChatMessage] {
        guard messages.count > n else { return messages }
        var start = messages.count - n
        while start > 0, messages[start].role == .tool || (messages[start].text.isEmpty && messages[start].role == .assistant) { start -= 1 }
        return Array(messages[start...])
    }

    private struct Loaded: @unchecked Sendable {
        var state: FleetState?
        var content: ChannelContent?
        var prompt: PanePrompt?
        var audit: AuditReport?
        var error: String?
    }

    private static func load(paneId: String) -> Loaded {
        let done = DispatchSemaphore(value: 0)
        var out = Loaded()
        Task.detached {
            let api = APIClient()
            do {
                out.state = try await api.state()
                out.content = try await api.content(paneId: paneId)
                let blocked = out.state?.workspaces.flatMap(\.orchestrators).flatMap(\.agents).first { $0.paneId == paneId }?.status == .blocked
                // A hook-held prompt is in the state already: no screen to parse.
                let held = out.state?.workspaces.flatMap(\.orchestrators).contains { $0.pendingPrompt?.paneId == paneId } == true
                if blocked && !held {
                    for _ in 0..<12 {
                        let p = try await api.panePrompt(paneId: paneId)
                        out.prompt = p
                        if case .parsing = p { try? await Task.sleep(nanoseconds: 1_500_000_000) } else { break }
                    }
                }
                out.audit = try? await api.send(AuditReport.self, "GET", "audit")
            } catch {
                out.error = error.localizedDescription
            }
            done.signal()
        }
        done.wait()
        return out
    }
}

/// The chat column as the app draws it, without the ScrollView and composer (neither renders off screen).
private struct ChatSnapshotView: View {
    @Environment(AppStore.self) private var store
    var paneId: String
    var orchestrator: Orchestrator?
    var messages: [ChatMessage]

    var body: some View {
        let agent = orchestrator?.agents.first { $0.paneId == paneId }
        VStack(alignment: .leading, spacing: 22) {
            HStack(spacing: 10) {
                BotIcon(size: 14, color: Theme.textStrong)
                Text(orchestrator.map { $0.isWorkspaceAgent ? "Workspace agent" : $0.displayName } ?? paneId)
                    .font(Theme.font(15, .semibold)).foregroundStyle(Theme.textStrong).lineLimit(1)
                Text("\(paneId) · \(agent?.kind ?? "?") · \(agent?.status.rawValue ?? "?")").font(Theme.font(12)).foregroundStyle(Theme.textFaint)
            }
            Rectangle().fill(Theme.line).frame(height: 1)
            if messages.isEmpty { NoTranscriptView(paneId: paneId, agent: agent, cloudLink: orchestrator?.session?.cloud?.link, cloudChat: orchestrator?.session?.cloud?.chat) }
            else { CloudChatStrip(chat: orchestrator?.session?.cloud?.chat, link: orchestrator?.session?.cloud?.link) }
            TranscriptView(messages: messages, orchestrator: orchestrator, working: agent?.status == .working)
            if let pending = orchestrator?.pendingPrompt, pending.paneId == paneId {
                PendingPromptBlock(prompt: pending, agentName: orchestrator.map { $0.isWorkspaceAgent ? "The Workspace agent" : $0.displayName } ?? "The agent")
            } else if agent?.status == .blocked {
                PromptCard(paneId: paneId, agentName: orchestrator.map { $0.isWorkspaceAgent ? "The Workspace agent" : $0.displayName } ?? "The agent")
            }
        }
        .padding(.horizontal, 40)
        .padding(.vertical, 28)
        .frame(width: 840, alignment: .leading)
        .background(Theme.surface)
    }
}
