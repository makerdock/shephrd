import AppKit
import SwiftUI

/// `--render-workspace <workspaceId> <dir>` (add `--demo` for the fixtures): renders the Workspace agent tab off screen
/// with `ImageRenderer` and exits. No window, no screen capture.
/// - `workspace-<id>.png`: header, the agent's chat (latest turns), composer, and the right column (Needs you + Projects + Scheduled + Closed).
/// - `needs-you-<id>.png`: every Needs-you card of the Workspace, one under the other.
/// - `scheduled-<id>.png`: the Scheduled section alone (reminders, the Session health check, routines), at full height.
/// - `todos-<id>.png`: the Projects todo list with every row and the Archived section expanded.
/// - `plans-<id>.png`: the Plans section (plan artifacts), and `artifact-<artifact id>.png`: the reader on each of the
///   newest four, its text read from git by the server (in full: no scroll view off screen).
@MainActor
enum WorkspaceSnapshot {
    static func renderAndExit(workspaceId: String, to dir: String, demo: Bool) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let store = AppStore(demo: demo)
        if demo {
            DemoData.load(into: store)
            store.connection = .demo
        } else {
            let loaded = load(workspaceId: workspaceId)
            if let e = loaded.error { FileHandle.standardError.write(Data("render-workspace: \(e)\n".utf8)) }
            store.connection = .online
            store.state = loaded.state
            for ws in loaded.state?.workspaces ?? [] { if let a = ws.workspaceAgent { store.workspaceAgents[ws.id] = a } }
            if let a = loaded.agent {
                store.workspaceAgents[workspaceId] = a.agent
                if case .transcript(_, let messages)? = a.content { store.merge(messages, into: AppStore.agentPane(workspaceId)) }
            }
            store.attention[workspaceId] = loaded.attention
            store.requests[workspaceId] = loaded.requests
            store.artifacts[workspaceId] = loaded.artifacts
            for c in loaded.artifactContent { store.artifactContent[c.artifact.id] = c }
        }
        store.selectedWorkspaceId = workspaceId
        for line in DecodeDiagnostics.drainSkipped(type: "render-workspace") { DecodeDiagnostics.log(line) }
        guard let ws = store.workspaces.first(where: { $0.id == workspaceId }) else {
            FileHandle.standardError.write(Data("render-workspace: no workspace \(workspaceId)\n".utf8))
            exit(1)
        }

        var ok = true
        let safe = workspaceId.replacingOccurrences(of: ":", with: "-")
        let tab = WorkspaceTabSnapshot(workspace: ws).frame(width: 1208, height: 900)
        ok = write(tab, size: ProposedViewSize(width: 1208, height: 900), store: store, to: url.appendingPathComponent("workspace-\(safe).png")) && ok
        // The todo list on its own, every row and the Archived section expanded.
        let todos = TodoList(workspace: ws, collapsed: .constant(false), expandAll: true)
            .padding(.horizontal, 16).padding(.vertical, 24).frame(width: Theme.rightPanelWidth).background(Theme.surface)
        ok = write(todos, size: ProposedViewSize(width: Theme.rightPanelWidth, height: nil), store: store, to: url.appendingPathComponent("todos-\(safe).png")) && ok
        let cards = AllCardsSnapshot(workspace: ws).frame(width: 380)
        ok = write(cards, size: ProposedViewSize(width: 380, height: nil), store: store, to: url.appendingPathComponent("needs-you-\(safe).png")) && ok
        let scheduled = ScheduledList(workspace: ws).padding(16).frame(width: 380).background(Theme.canvas)
        ok = write(scheduled, size: ProposedViewSize(width: 380, height: nil), store: store, to: url.appendingPathComponent("scheduled-\(safe).png")) && ok
        let plans = ArtifactsSection(workspace: ws).padding(16).frame(width: Theme.rightPanelWidth + 40).background(Theme.surface)
        ok = write(plans, size: ProposedViewSize(width: Theme.rightPanelWidth + 40, height: nil), store: store, to: url.appendingPathComponent("plans-\(safe).png")) && ok
        if demo, let first = store.artifactList(workspaceId).first {
            store.artifacts[workspaceId] = store.artifactList(workspaceId)
            store.artifactContent[first.id] = DemoArtifacts.content(first.id, list: store.artifactList(workspaceId))
        }
        for c in store.artifactList(workspaceId).compactMap({ store.artifactContent[$0.id] }) {
            let reader = ArtifactReader(id: c.artifact.id).frame(width: 900)
            ok = write(reader, size: ProposedViewSize(width: 900, height: nil), store: store, to: url.appendingPathComponent("artifact-\(c.artifact.id).png")) && ok
        }
        exit(ok ? 0 : 1)
    }

    private static func write<V: View>(_ view: V, size: ProposedViewSize, store: AppStore, to file: URL) -> Bool {
        let r = ImageRenderer(content: view
            .environment(store)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, .dark))
        r.scale = 2
        r.proposedSize = size
        guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else { return false }
        try? png.write(to: file)
        print("\(file.path)  \(Int(img.size.width))×\(Int(img.size.height)) pt")
        return true
    }

    private struct Loaded: @unchecked Sendable {
        var state: FleetState?
        var agent: WorkspaceAgentContent?
        var attention: [AttentionItem] = []
        var requests: [RequestRecord] = []
        var artifacts: [Artifact] = []
        var artifactContent: [ArtifactContent] = []
        var error: String?
    }

    private static func load(workspaceId: String) -> Loaded {
        let done = DispatchSemaphore(value: 0)
        var out = Loaded()
        Task.detached {
            let api = APIClient()
            do {
                out.state = try await api.state()
                out.agent = try await api.workspaceAgent(workspaceId)
                out.artifacts = (try? await api.artifacts(workspaceId, archived: true)) ?? []
                for a in out.artifacts.prefix(4) {
                    do { out.artifactContent.append(try await api.artifact(a.id)) } catch {
                        FileHandle.standardError.write(Data("render-workspace: artifact \(a.id): \(error.localizedDescription)\n".utf8))
                    }
                }
                out.attention = try await api.attention(workspaceId)
                out.requests = (try? await api.requests(workspaceId)) ?? []
            } catch { out.error = error.localizedDescription }
            done.signal()
        }
        done.wait()
        return out
    }
}

/// The tab as the app lays it out, minus ScrollViews (they don't render off screen): the chat is the latest turns,
/// bottom-aligned and clipped like a scrolled-to-bottom view.
private struct WorkspaceTabSnapshot: View {
    @Environment(AppStore.self) private var store
    var workspace: Workspace

    var body: some View {
        let pane = AppStore.agentPane(workspace.id)
        let messages = store.messages(for: pane)
        let agent = store.agentState(workspace.id)
        HStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 0) {
                WorkspaceHeader(workspace: workspace, inVoice: false)
                // An overlay doesn't size its container, so a long chat is clipped at the top like a view scrolled
                // to the bottom, and the header stays put.
                Color.clear
                    .overlay(alignment: messages.isEmpty ? .top : .bottomLeading) {
                        VStack(alignment: .leading, spacing: 22) {
                            if messages.isEmpty { WorkspaceAgentEmptyChat(workspaceId: workspace.id, paneId: pane) }
                            TranscriptView(messages: Array(messages.suffix(30)), orchestrator: nil, working: agent.status == .working)
                            AgentActivityRow(workspaceId: workspace.id, state: agent)
                            if let a = agent.approval { AgentApprovalCard(workspaceId: workspace.id, approval: a) }
                        }
                        .padding(.horizontal, 40)
                        .padding(.vertical, 20)
                    }
                    .clipped()
                ComposerMock(placeholder: "Ask for anything in \(workspace.displayName)…", replying: store.replyTo[workspace.id])
                    .padding(.horizontal, 40).padding(.bottom, 18)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            Rectangle().fill(Theme.line).frame(width: 1)
            Color.clear
                .overlay(alignment: .top) {
                    VStack(alignment: .leading, spacing: 22) {
                        NeedsYouView(workspace: workspace)
                        ArtifactsSection(workspace: workspace)
                        TodoList(workspace: workspace, collapsed: .constant(false))
                        ScheduledList(workspace: workspace)
                    }
                    .padding(.horizontal, 16).padding(.top, 24)
                }
                .frame(width: Theme.rightPanelWidth)
                .clipped()
        }
        .background(Theme.surface)
    }
}

/// Every Needs-you card, for comparing them against the design reference.
private struct AllCardsSnapshot: View {
    @Environment(AppStore.self) private var store
    var workspace: Workspace

    var body: some View {
        let items = store.attentionItems(workspace.id)
        VStack(alignment: .leading, spacing: 18) {
            if items.isEmpty { NeedsYouView(workspace: workspace) }
            ForEach(Array(items.enumerated()), id: \.element.id) { i, item in
                NeedsYouCard(item: item, index: i, count: items.count, onMerge: { _ in })
            }
        }
        .padding(20)
        .background(Theme.surface)
    }
}

/// A static composer (TextField doesn't render off screen).
private struct ComposerMock: View {
    var placeholder: String
    var replying: AttentionItem?

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let replying { ReplyBar(item: replying) }
            HStack(spacing: 10) {
                Text(replying == nil ? placeholder : "Reply…").font(Theme.font(14.5)).foregroundStyle(Theme.textFaint)
                Spacer()
                Image(systemName: "arrow.up").font(.system(size: 13, weight: .semibold)).foregroundStyle(Theme.textStrong)
                    .frame(width: 34, height: 34)
                    .background(Circle().fill(Theme.page))
                    .overlay(Circle().strokeBorder(Theme.textStrong.opacity(0.85), lineWidth: 1.5))
            }
            .padding(.leading, 16).padding(.trailing, 9).padding(.vertical, 9)
            .background(RoundedRectangle(cornerRadius: Theme.radiusWindow).fill(Theme.raised.opacity(0.75)))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusWindow).strokeBorder(Theme.lineFaint))
            Text("@ a session to point the agent at it").font(Theme.font(12)).foregroundStyle(Theme.textFaint).padding(.leading, 16)
        }
    }
}
