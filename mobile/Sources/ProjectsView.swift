import SwiftUI
import UIKit

/// Home once paired: one page per Workspace ("project"), side by side. Swipe the page left/right, or tap a project in
/// the bottom bar, to move between them; the bar follows. The selected project is remembered across launches.
/// Each page has its own navigation stack (a Session's plan pushes onto it); paging is off while something is pushed,
/// so the back swipe stays a back swipe, and while the keyboard is up.
struct ProjectsHome: View {
    @Environment(MobileStore.self) private var store
    @AppStorage("selectedWorkspace") private var saved = ""
    @State private var selection: String?
    @State private var paths: [String: [ProjectRoute]] = [:]
    @State private var keyboard = false
    @State private var showAll = false
    @State private var showAdd = false

    var body: some View {
        let list = store.workspaces
        VStack(spacing: 0) {
            if list.isEmpty {
                NavigationStack {
                    VStack(spacing: 12) {
                        if let error = store.error {
                            Label(error, systemImage: "wifi.exclamationmark").foregroundStyle(Palette.warning).font(.footnote)
                        } else if store.state == nil {
                            ProgressView("Connecting to your Mac…")
                        } else {
                            ContentUnavailableView("No Workspaces", systemImage: "square.stack.3d.up.slash",
                                                   description: Text("Add a Workspace in Shephrd on your Mac."))
                        }
                    }
                    .padding()
                    .toolbar {
                        ToolbarItem(placement: .topBarLeading) { LiveBadge(live: store.live) }
                        ToolbarItem(placement: .topBarTrailing) { ConnectionMenu(showAll: nil) }
                    }
                }
            } else {
                pager(list)
                // The keyboard belongs to the composer: the bar steps aside rather than stacking on top of it.
                if !keyboard {
                    ProjectBar(workspaces: list, selection: $selection) { showAdd = true }
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                }
            }
        }
        .animation(.easeOut(duration: 0.2), value: keyboard)
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in keyboard = true }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in keyboard = false }
        .onChange(of: list.map(\.id), initial: true) { _, ids in
            // Restore the remembered project; fall back to the first when it's gone (or on first launch).
            if let s = selection, ids.contains(s) { return }
            selection = ids.contains(saved) ? saved : ids.first
        }
        .onChange(of: selection) { _, id in if let id { saved = id } }
        .sheet(isPresented: $showAdd) {
            AddProjectSheet { id in
                selection = id
                showAdd = false
            }
        }
        .sheet(isPresented: $showAll) {
            NavigationStack {
                WorkspacesView { id in
                    selection = id
                    showAll = false
                }
            }
        }
    }

    private func pager(_ list: [Workspace]) -> some View {
        let pushed = !(paths[selection ?? ""] ?? []).isEmpty
        return ScrollViewReader { proxy in
            ScrollView(.horizontal) {
                LazyHStack(spacing: 0) {
                    ForEach(list) { ws in
                        NavigationStack(path: path(ws.id)) {
                            ProjectPage(workspaceId: ws.id, showAll: $showAll)
                                .navigationDestination(for: ProjectRoute.self) { route in
                                    switch route {
                                    case .session(let id):
                                        if let o = ws.orchestrators.first(where: { $0.id == id }) ?? store.workspace(ws.id)?.orchestrators.first(where: { $0.id == id }) {
                                            SessionView(orchestrator: o)
                                        } else {
                                            ContentUnavailableView("Session gone", systemImage: "questionmark.circle")
                                        }
                                    case .artifact(let id):
                                        ArtifactReaderView(id: id)
                                    }
                                }
                        }
                        .containerRelativeFrame(.horizontal)
                        .id(ws.id)
                    }
                }
                .scrollTargetLayout()
            }
            .scrollTargetBehavior(.paging)
            .scrollPosition(id: $selection)
            .scrollIndicators(.hidden)
            .scrollDisabled(pushed || keyboard)
            // `scrollPosition` isn't applied before the lazy stack has laid out: jump to the remembered page once it has.
            .onAppear { if let s = selection { proxy.scrollTo(s) } }
        }
    }

    private func path(_ id: String) -> Binding<[ProjectRoute]> {
        Binding(get: { paths[id] ?? [] }, set: { paths[id] = $0 })
    }
}

enum ProjectRoute: Hashable {
    case session(String)
    case artifact(String)
}

/// What a project page shows. Remembered per project; Chat by default. Plans is the Workspace's plan artifacts
/// (`PlansView.swift`): a third segment rather than a section of Todo, because a plan is read and decided on, while
/// Todo is a glance at who is working.
enum ProjectMode: String {
    case chat, todo, plans
}

/// One project: a Chat / Todo switch at the top, then the Workspace agent chat (with its composer) or the Sessions todo
/// list (each Session opens its plan).
struct ProjectPage: View {
    @Environment(MobileStore.self) private var store
    let workspaceId: String
    @Binding var showAll: Bool
    @AppStorage private var mode: ProjectMode

    init(workspaceId: String, showAll: Binding<Bool>) {
        self.workspaceId = workspaceId
        _showAll = showAll
        _mode = AppStorage(wrappedValue: .chat, "projectMode.\(workspaceId)")
    }

    var body: some View {
        Group {
            switch mode {
            case .chat: ChatView(workspaceId: workspaceId)
            case .todo: WorkspaceView(workspaceId: workspaceId)
            case .plans: PlansView(workspaceId: workspaceId)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .safeAreaInset(edge: .top, spacing: 0) {
            VStack(spacing: 6) {
                Picker("View", selection: $mode) {
                    Text("Chat").tag(ProjectMode.chat)
                    Text(todoLabel).tag(ProjectMode.todo)
                    Text(plansLabel).tag(ProjectMode.plans)
                }
                .pickerStyle(.segmented)
                if let error = store.error {
                    Label(error, systemImage: "wifi.exclamationmark").foregroundStyle(Palette.warning).font(.caption)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .padding(.horizontal, 14).padding(.bottom, 8)
            .background(.bar)
        }
        .navigationTitle(store.workspace(workspaceId)?.displayName ?? "")
        .navigationBarTitleDisplayMode(.inline)
        // The Plans count shows on the segment before it is opened.
        .task(id: workspaceId) { if store.artifacts[workspaceId] == nil { await store.loadArtifacts(workspaceId) } }
        .toolbar {
            ToolbarItem(placement: .topBarLeading) { LiveBadge(live: store.live) }
            ToolbarItem(placement: .topBarTrailing) { ConnectionMenu(showAll: $showAll) }
            if mode == .chat {
                ToolbarItem(placement: .topBarTrailing) {
                    AgentStatusLabel(status: (store.agents[workspaceId] ?? store.workspace(workspaceId)?.workspaceAgent)?.status ?? .off)
                        .labelStyle(.iconOnly)
                }
            }
        }
    }

    /// "Plans · 2" when two wait for approval.
    private var plansLabel: String {
        let waiting = store.artifactList(workspaceId).filter { $0.status == .awaitingApproval }.count
        return waiting > 0 ? "Plans · \(waiting)" : "Plans"
    }

    private var todoLabel: String {
        guard let ws = store.workspace(workspaceId) else { return "Todo" }
        let open = WorkspacesView.active(ws).count
        return open > 0 ? "Todo · \(open)" : "Todo"
    }
}

/// The ⋯ menu: all projects as a list, this pairing, and unpair.
struct ConnectionMenu: View {
    @Environment(MobileStore.self) private var store
    var showAll: Binding<Bool>?

    var body: some View {
        Menu {
            if let showAll { Button("All projects", systemImage: "list.bullet") { showAll.wrappedValue = true } }
            if let c = store.connection {
                Section {
                    Text(c.url.host ?? "")
                    Text("Paired until \(Date(timeIntervalSince1970: c.expiresAt / 1000).formatted(date: .abbreviated, time: .omitted))")
                }
            }
            Button("Unpair this phone", role: .destructive) { store.unpair() }
        } label: { Image(systemName: "ellipsis.circle") }
    }
}

/// The bottom project slider: every Workspace as an icon with its name under it, three tiles to the bar's width (each tile
/// is exactly a third), scrolling sideways and snapping to whole tiles. The selected one is highlighted and scrolled into
/// view, centred when it isn't at either end; a dot marks a project with something waiting on you. "+" at the end brings a project
/// back or starts a new one (`AddProjectSheet`).
struct ProjectBar: View {
    let workspaces: [Workspace]
    @Binding var selection: String?
    var onAdd: () -> Void = {}
    @Environment(MobileStore.self) private var store

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView(.horizontal) {
                HStack(spacing: 0) {
                    ForEach(workspaces) { ws in
                        let selected = ws.id == selection
                        Button {
                            withAnimation(.snappy) { selection = ws.id }
                        } label: {
                            VStack(spacing: 4) {
                                ProjectIcon(name: ws.displayName, imageURL: nil, size: 40)
                                    .overlay {
                                        RoundedRectangle(cornerRadius: 40 * 0.26 + 3)
                                            .strokeBorder(selected ? Palette.accent : .clear, lineWidth: 2)
                                            .padding(-3)
                                    }
                                    .overlay(alignment: .topTrailing) {
                                        if Self.needsYou(ws, agent: store.agents[ws.id]) {
                                            Circle().fill(Palette.warning)
                                                .frame(width: 11, height: 11)
                                                .overlay(Circle().stroke(Color(.systemBackground), lineWidth: 2))
                                                .offset(x: 5, y: -5)
                                        }
                                    }
                                Text(ws.displayName)
                                    .font(.caption2.weight(selected ? .semibold : .regular))
                                    .foregroundStyle(selected ? .primary : .secondary)
                                    .lineLimit(1)
                                    .truncationMode(.tail)
                                    .padding(.horizontal, 8)
                            }
                            .padding(.vertical, 4)
                            .frame(maxWidth: .infinity)
                            .opacity(selected ? 1 : 0.75)
                            .contentShape(Rectangle())
                        }
                        .containerRelativeFrame(.horizontal, count: 3, spacing: 0)
                        .buttonStyle(.plain)
                        .accessibilityLabel(ws.displayName + (Self.needsYou(ws, agent: store.agents[ws.id]) ? ", needs you" : ""))
                        .accessibilityAddTraits(selected ? .isSelected : [])
                        .id(ws.id)
                    }
                    Button(action: onAdd) {
                        VStack(spacing: 4) {
                            Image(systemName: "plus")
                                .font(.system(size: 17, weight: .semibold))
                                .foregroundStyle(.secondary)
                                .frame(width: 40, height: 40)
                                .background(Color(.tertiarySystemFill), in: RoundedRectangle(cornerRadius: 40 * 0.26, style: .continuous))
                            Text("Add").font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                        }
                        .padding(.vertical, 4)
                        .frame(maxWidth: .infinity)
                        .contentShape(Rectangle())
                    }
                    // "+" is a tile like the others: a third of the bar, last.
                    .containerRelativeFrame(.horizontal, count: 3, spacing: 0)
                    .buttonStyle(.plain)
                    .accessibilityLabel("Add a project")
                }
                .scrollTargetLayout()
                .padding(.top, 8)
                .padding(.bottom, 2)
            }
            .scrollTargetBehavior(ThirdsSnap())
            .scrollIndicators(.hidden)
            .onChange(of: selection, initial: true) { _, id in
                guard let id else { return }
                withAnimation(.snappy) { proxy.scrollTo(id, anchor: .center) }
            }
        }
        .background(.bar)
        .overlay(alignment: .top) { Divider() }
    }

    /// Something is waiting on the user: a Session needs them, or the Workspace agent is waiting on them.
    static func needsYou(_ ws: Workspace, agent: WorkspaceAgentState?) -> Bool {
        if (agent ?? ws.workspaceAgent)?.status == .waiting { return true }
        return WorkspacesView.active(ws).contains { $0.needsYou || $0.phase == .needsYou }
    }
}

/// Snaps the project bar to whole tiles: the scroll ends on a multiple of a third of the bar's width. Explicit rather than
/// `.viewAligned`, which left the bar resting part-way through a tile after a fling.
struct ThirdsSnap: ScrollTargetBehavior {
    func updateTarget(_ target: inout ScrollTarget, context: TargetContext) {
        let tile = context.containerSize.width / 3
        guard tile > 0 else { return }
        let maxX = max(0, context.contentSize.width - context.containerSize.width)
        target.rect.origin.x = min(maxX, max(0, (target.rect.minX / tile).rounded() * tile))
    }
}

/// A project's icon: its logo when there is one, otherwise a monogram tile (initials on a colour derived from the name,
/// stable across launches and devices). The logo seam: pass `imageURL` (absolute, or a path on the Mac's LAN address)
/// and it's fetched through the paired, pinned connection (`MobileStore.imageData`). A path on the Mac must also be in
/// the LAN allowlist (server/src/lan/app.ts) or the listener answers 404 and the monogram stays.
struct ProjectIcon: View {
    let name: String
    var imageURL: URL?
    var size: CGFloat = 40
    @Environment(MobileStore.self) private var store
    @State private var image: UIImage?

    var body: some View {
        ZStack {
            if let image {
                Image(uiImage: image).resizable().scaledToFill()
            } else {
                Self.color(for: name)
                Text(Self.initials(name))
                    .font(.system(size: size * 0.4, weight: .semibold, design: .rounded))
                    .foregroundStyle(.white)
                    .minimumScaleFactor(0.5)
            }
        }
        .frame(width: size, height: size)
        .clipShape(RoundedRectangle(cornerRadius: size * 0.26, style: .continuous))
        .task(id: imageURL) {
            guard let imageURL else { image = nil; return }
            image = await store.imageData(imageURL).flatMap(UIImage.init(data:))
        }
    }

    /// "shephrd" → "SH", "capacitr-app" → "CA", "My Big Project" → "MB".
    static func initials(_ name: String) -> String {
        let words = name.split(whereSeparator: { !$0.isLetter && !$0.isNumber }).filter { !$0.isEmpty }
        let letters = words.count >= 2 ? [words[0].first!, words[1].first!] : Array((words.first ?? Substring(name)).prefix(2))
        return String(letters).uppercased()
    }

    /// A hue from the name's FNV-1a hash (`hashValue` is seeded per launch, so it can't be used).
    static func color(for name: String) -> Color {
        var hash: UInt32 = 2_166_136_261
        for byte in name.lowercased().utf8 { hash = (hash ^ UInt32(byte)) &* 16_777_619 }
        return Color(hue: Double(hash % 360) / 360, saturation: 0.55, brightness: 0.72)
    }
}
