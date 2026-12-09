import AppKit
import SwiftUI

/// `--render-workspace <workspaceId> <dir>` (add `--demo` for the fixtures): renders the Workspace agent tab off screen
/// with `ImageRenderer` and exits. No window, no screen capture.
/// - `workspace-<id>.png`: header, the agent's chat (latest turns), composer, and the right column (Needs you + Projects + Scheduled + Closed).
/// - `needs-you-<id>.png`: every Needs-you card of the Workspace, one under the other.
/// - `scheduled-<id>.png`: the Scheduled section alone (reminders, the Session health check, routines), at full height.
/// - `todos-<id>.png`: the Projects todo list with every row and the Archived section expanded.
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
            store.attentionSnoozed[workspaceId] = loaded.snoozed
            store.requests[workspaceId] = loaded.requests
            loadThumbnails(loaded.attention, store: store)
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
        // Needs you as the sidebar shows it (the card, then "Snoozed (n)" folded), and the snoozed list opened.
        let stack = NeedsYouView(workspace: ws).padding(16).frame(width: 360).background(Theme.canvas)
        ok = write(stack, size: ProposedViewSize(width: 360, height: nil), store: store, to: url.appendingPathComponent("needs-you-stack-\(safe).png")) && ok
        if !store.snoozedItems(ws.id).isEmpty {
            let snoozed = SnoozedRow(workspaceId: ws.id, open: true).padding(16).frame(width: 360).background(Theme.canvas)
            ok = write(snoozed, size: ProposedViewSize(width: 360, height: nil), store: store, to: url.appendingPathComponent("snoozed-\(safe).png")) && ok
        }
        let scheduled = ScheduledList(workspace: ws).padding(16).frame(width: 380).background(Theme.canvas)
        ok = write(scheduled, size: ProposedViewSize(width: 380, height: nil), store: store, to: url.appendingPathComponent("scheduled-\(safe).png")) && ok
        exit(ok ? 0 : 1)
    }

    /// Fetches every card's thumbnails the way the app does (`.task` doesn't run off screen), so the render shows the
    /// images that load and "No longer available" for those that don't.
    private static func loadThumbnails(_ items: [AttentionItem], store: AppStore) {
        let media = items.flatMap { ($0.media ?? []).prefix(3) }
        guard !media.isEmpty else { return }
        var done = false
        Task { @MainActor in
            // The chat's image cache, which the cards' thumbnails read (`CardMediaView`); a file that is gone stays out.
            for m in media.map(ChatMedia.init(attention:)) where m.kind == .image {
                if let image = await ChatMediaCache.shared.image(m, maxPixel: 640, api: store.remoteAPI) { ChatMediaCache.shared.seed(image, for: m) }
            }
            done = true
        }
        let deadline = Date().addingTimeInterval(30)
        while !done && Date() < deadline { RunLoop.main.run(until: Date().addingTimeInterval(0.05)) }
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
        var snoozed: [AttentionItem] = []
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
                out.attention = try await api.attention(workspaceId)
                out.requests = (try? await api.requests(workspaceId)) ?? []
                out.snoozed = (try? await api.snoozedAttention(workspaceId)) ?? []
            } catch { out.error = error.localizedDescription }
            done.signal()
        }
        done.wait()
        return out
    }
}

/// The tab as the app lays it out, minus ScrollViews (they don't render off screen): the chat is the latest turns,
/// bottom-aligned and clipped like a scrolled-to-bottom view.
struct WorkspaceTabSnapshot: View {
    @Environment(AppStore.self) private var store
    var workspace: Workspace
    /// `--render-workspace-drawer`: the drawer open over the page (all sections open), and the chip's Prod watch read.
    var drawerOpen = false
    var prodWatch: ProdWatchModel? = nil

    var body: some View {
        let pane = AppStore.agentPane(workspace.id)
        let messages = store.messages(for: pane)
        let agent = store.agentState(workspace.id)
        HStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 0) {
                WorkspaceHeader(workspace: workspace, inVoice: false, drawerOpen: .constant(drawerOpen), prodWatch: prodWatch)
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
                ComposerMock(placeholder: "Ask for anything in \(workspace.displayName)…", paneId: pane, replying: store.replyDrafts[pane])
                    .padding(.horizontal, 40).padding(.bottom, 18)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            Rectangle().fill(Theme.line).frame(width: 1)
            Color.clear
                .overlay(alignment: .top) {
                    WorkspaceColumnSnapshot(workspace: workspace)
                        .padding(.horizontal, 12).padding(.top, 8)
                }
                .frame(width: Theme.rightPanelWidth)
                .clipped()
        }
        .background(Theme.surface)
        .overlay(alignment: .trailing) {
            if drawerOpen, let prodWatch {
                ZStack(alignment: .trailing) {
                    Color.black.opacity(0.32)
                    WorkspaceDrawer(workspace: workspace, prodWatch: prodWatch, close: {}, openOverride: [DrawerSection.scheduled.rawValue, DrawerSection.prodwatch.rawValue])
                        .frame(width: WorkspaceDrawer.width).frame(maxHeight: .infinity, alignment: .top)
                        .floatingPanel(overPage: true)
                        .padding(.vertical, Theme.panelInset).padding(.trailing, Theme.panelInset)
                }
            }
        }
    }
}

/// The right column as it is now, without its ScrollView: the bar's title row (the one "Needs you" and count), the
/// card (just "1 of N"), then Artifacts.
struct WorkspaceColumnSnapshot: View {
    @Environment(AppStore.self) private var store
    var workspace: Workspace

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            NeedsYouBarHeader(count: store.attentionItems(workspace.id).count + store.systemCards.count)
                .padding(.horizontal, 2).padding(.top, 8).padding(.bottom, 12)
            VStack(alignment: .leading, spacing: 22) {
                NeedsYouView(workspace: workspace, titled: false)
                WorkspacePullRequestsSection(workspaceId: workspace.id)
                WorkspaceArtifactsSection(workspace: workspace)
            }
        }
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
                NeedsYouCard(item: item, index: i, count: items.count)
            }
        }
        .padding(20)
        .background(Theme.surface)
    }
}

/// A static composer (TextField doesn't render off screen).
struct ComposerMock: View {
    var placeholder: String
    /// The chat the reply bar belongs to; only used while `replying`.
    var paneId: String = ""
    var replying: ReplyDraft?

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let replying { ReplyBar(paneId: paneId, draft: replying) }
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
