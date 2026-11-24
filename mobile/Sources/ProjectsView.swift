import SwiftUI
import UIKit

/// Home once paired: the Overview page first (`OverviewPage`: "Needs you" and the agents' standups across every
/// project; what the bar's pinned first tile opens), then one page per Workspace ("project"), side by side. Swipe the
/// page left/right, or tap a tile in the bottom bar, to move between them; the bar follows. The selected page is
/// remembered across launches (the Overview on first launch).
/// Each page has its own navigation stack (a Session's plan pushes onto it); paging is off while something is pushed,
/// so the back swipe stays a back swipe, and while the keyboard is up.
struct ProjectsHome: View {
    @Environment(MobileStore.self) private var store
    @AppStorage("selectedWorkspace") private var saved = ""
    /// The bar's order on this device (`ProjectOrder`): empty until the user drags a tile.
    @AppStorage(ProjectOrder.key) private var order = ""
    @State private var selection: String?
    @State private var paths: [String: [ProjectRoute]] = [:]
    @State private var keyboard = false
    /// Where the keyboard's top edge is on screen while it's up (`keyboardFrameEndUserInfoKey`), else nil.
    @State private var keyboardTop: CGFloat?
    @State private var showAll = false
    @State private var showAdd = false
    /// The "Needs you" inbox: every project, or one (the project page's strip).
    @State private var inbox: InboxScope?
    /// The Overview page's navigation stack ("See all" pushes the full "Needs you" list); paging stops while pushed.
    @State private var overviewPath: [OverviewRoute] = []
    /// A tapped notification's card, for the Overview's deck (`showCard`).
    @State private var overviewFocus: CardFocus?

    var body: some View {
        // The pager follows the bar's order, so a swipe lands on the tile next to this one.
        let list = ProjectOrder.sorted(store.workspaces, saved: ProjectOrder.decode(order))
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
                    ProjectBar(workspaces: list, selection: $selection,
                               onMove: { order = ProjectOrder.encode($0) }) { showAdd = true }
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                }
            }
        }
        .animation(.easeOut(duration: 0.2), value: keyboard)
        .animation(.easeOut(duration: 0.25), value: keyboardTop)
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { note in
            keyboard = true
            keyboardTop = Self.keyboardTop(note)
        }
        // A keyboard that changes height while up (the suggestion bar, another language) moves the pages with it.
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillChangeFrameNotification)) { note in
            if keyboard { keyboardTop = Self.keyboardTop(note) }
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in
            keyboard = false
            keyboardTop = nil
        }
        .onChange(of: list.map(\.id), initial: true) { _, ids in
            // Restore the remembered page; fall back to the Overview when it's gone (or on first launch).
            if let s = selection, s == OverviewPage.id || ids.contains(s) { return }
            selection = ids.contains(saved) ? saved : OverviewPage.id
        }
        // A project that's gone leaves the saved order (new ones aren't written: they sort last until a drag saves them).
        // Only once the Mac has answered, so a list that's empty because we're still connecting doesn't wipe it.
        .onChange(of: store.workspaces.map(\.id), initial: true) { _, ids in
            guard store.state != nil, !order.isEmpty else { return }
            let live = Set(ids)
            let kept = ProjectOrder.decode(order).filter(live.contains)
            if kept != ProjectOrder.decode(order) { order = ProjectOrder.encode(kept) }
        }
        .onChange(of: selection) { _, id in if let id { saved = id } }
        // The inbox's Open / Reply: show that project, back at its root (its page switches view and scrolls itself).
        .onChange(of: store.focus?.token) { _, token in
            guard token != nil, let f = store.focus, list.contains(where: { $0.id == f.workspaceId }) else { return }
            paths[f.workspaceId] = []
            overviewPath = []
            withAnimation(.snappy) { selection = f.workspaceId }
        }
        // A tapped notification (`MobileStore.cardFocus`): the Overview, its Needs-you deck on that card.
        .onChange(of: store.cardFocus?.token, initial: true) { _, _ in showCard() }
        .sheet(item: $inbox) { scope in
            NavigationStack {
                InboxView(workspaceId: scope.workspaceId) { _ in inbox = nil }
            }
            .presentationBackground(Theme.sheet)
        }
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

    /// Pages are sized to the height measured *outside* the horizontal scroll view. A scroll view doesn't hand the
    /// keyboard's safe area down to its content (it would turn it into a content inset, which on a sideways pager does
    /// nothing), so a page left to size itself kept its full height and its composer sat under the keyboard. The
    /// `GeometryReader` is laid out like any other view, above the keyboard, so every page (and the composer at its
    /// bottom) ends exactly where the keyboard begins and moves with it.
    ///
    /// That wasn't enough, measured on iOS 26 (iPhone 17 simulator and a real phone): the `GeometryReader` did shrink to
    /// the keyboard, but it was still handed the keyboard as a bottom safe area, and each page's `NavigationStack` (UIKit
    /// underneath) grows into its parent's safe area. So the page ran on under the keyboard to the home indicator, with
    /// the composer behind the keyboard (or, on the phone, the whole chat out of sight). The keyboard safe area never
    /// reaches the pages at all inside the horizontal scroll view; the container safe area (the home indicator) does. So
    /// the pager ignores the keyboard, keeps its full height, and each page gets the keyboard's overlap as container
    /// safe area (`safeAreaPadding`): the composer's `safeAreaInset(edge: .bottom)` then sits right on the keyboard, and
    /// the transcript ends above it, by ordinary SwiftUI layout.
    private func pager(_ list: [Workspace]) -> some View {
        GeometryReader { geo in
            // How far the keyboard reaches up into the pages (0 while it's down).
            let overlap = keyboardTop.map { max(0, geo.frame(in: .global).maxY - $0) } ?? 0
            pagerScroll(list, height: geo.size.height, keyboardOverlap: overlap)
                .frame(width: geo.size.width, height: geo.size.height, alignment: .top)
        }
        .ignoresSafeArea(.keyboard, edges: .bottom)
    }

    /// Hands a tapped notification's card to the Overview page: back to its root, any inbox sheet closed, selected.
    private func showCard() {
        guard let f = store.cardFocus else { return }
        store.cardFocus = nil
        overviewFocus = f
        overviewPath = []
        inbox = nil
        withAnimation(.snappy) { selection = OverviewPage.id }
        // Only this once: coming back to the Overview later doesn't swipe or say "Already handled" again.
        Task {
            try? await Task.sleep(for: .seconds(3))
            if overviewFocus?.token == f.token { overviewFocus = nil }
        }
    }

    private static func keyboardTop(_ note: Notification) -> CGFloat? {
        (note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect)?.minY
    }

    private func pagerScroll(_ list: [Workspace], height: CGFloat, keyboardOverlap: CGFloat) -> some View {
        let pushed = selection == OverviewPage.id ? !overviewPath.isEmpty : !(paths[selection ?? ""] ?? []).isEmpty
        return ScrollViewReader { proxy in
            ScrollView(.horizontal) {
                LazyHStack(spacing: 0) {
                    NavigationStack(path: $overviewPath) {
                        OverviewPage(showAll: $showAll, focus: overviewFocus)
                            .safeAreaPadding(.bottom, keyboardOverlap)
                    }
                    .containerRelativeFrame(.horizontal)
                    .frame(height: height)
                    .id(OverviewPage.id)
                    ForEach(list) { ws in
                        NavigationStack(path: path(ws.id)) {
                            ProjectPage(workspaceId: ws.id, showAll: $showAll) { inbox = InboxScope(workspaceId: ws.id) }
                                // The keyboard as container safe area (see `pager`). Inside the stack: a padding on
                                // the `NavigationStack` itself doesn't reach the pages it hosts.
                                .safeAreaPadding(.bottom, keyboardOverlap)
                                .navigationDestination(for: ProjectRoute.self) { route in
                                    switch route {
                                    case .session(let id):
                                        if let o = ws.orchestrators.first(where: { $0.id == id }) ?? store.workspace(ws.id)?.orchestrators.first(where: { $0.id == id }) {
                                            SessionView(orchestrator: o)
                                                .safeAreaPadding(.bottom, keyboardOverlap)
                                        } else {
                                            ContentUnavailableView("Session gone", systemImage: "questionmark.circle")
                                        }
                                    case .closed(let id):
                                        if let c = store.workspace(ws.id)?.closedSessions.first(where: { $0.id == id }) {
                                            ClosedSessionView(closed: c)
                                                .safeAreaPadding(.bottom, keyboardOverlap)
                                        } else {
                                            ContentUnavailableView("Session gone", systemImage: "questionmark.circle")
                                        }
                                    }
                                }
                        }
                        .containerRelativeFrame(.horizontal)
                        .frame(height: height)
                        .id(ws.id)
                    }
                }
                .scrollTargetLayout()
            }
            .scrollTargetBehavior(.paging)
            .scrollPosition(id: $selection)
            .scrollIndicators(.hidden)
            .scrollDisabled(pushed || keyboard || store.swipingMessage)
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
    /// A closed Session, by `ClosedSession.id`: its transcript, read-only.
    case closed(String)
}

/// Which "Needs you" list is open: every project (nil) or one.
struct InboxScope: Identifiable {
    var workspaceId: String?
    var id: String { workspaceId ?? "*" }
}

/// What a project page shows. Remembered per project; Chat by default. Artifacts is its own segment rather than a
/// section in Todo: Todo is about Sessions and what needs you, artifacts are things to read, and they span Sessions.
enum ProjectMode: String {
    case chat, todo, artifacts
}

/// One project: a Chat / Todo switch at the top, then the Workspace agent chat (with its composer) or the Sessions todo
/// list (each Session opens its plan).
struct ProjectPage: View {
    @Environment(MobileStore.self) private var store
    let workspaceId: String
    @Binding var showAll: Bool
    /// Opens the inbox filtered to this project (the "Needs you · N" strip).
    var showInbox: () -> Void = {}
    @AppStorage private var mode: ProjectMode

    init(workspaceId: String, showAll: Binding<Bool>, showInbox: @escaping () -> Void = {}) {
        self.workspaceId = workspaceId
        _showAll = showAll
        self.showInbox = showInbox
        _mode = AppStorage(wrappedValue: .chat, "projectMode.\(workspaceId)")
    }

    var body: some View {
        Group {
            switch mode {
            case .chat: ChatView(workspaceId: workspaceId)
            case .todo: WorkspaceView(workspaceId: workspaceId)
            case .artifacts: ArtifactsList(workspaceId: workspaceId)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.bg)
        .safeAreaInset(edge: .top, spacing: 0) {
            VStack(spacing: 8) {
                let needs = store.needsYou(workspaceId).count
                if needs > 0 { NeedsYouStrip(count: needs, action: showInbox) }
                ModeSwitch(mode: $mode, badge: todoBadge, artifactCount: store.artifacts[workspaceId]?.count ?? 0)
                if let error = store.error {
                    Label(error, systemImage: "wifi.exclamationmark").foregroundStyle(Theme.needs).font(.caption)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .padding(.horizontal, Theme.Space.margin).padding(.top, 2).padding(.bottom, 10)
            .background(Theme.bg)
        }
        .task(id: workspaceId) { await store.loadArtifacts(workspaceId) }
        .navigationTitle(store.workspace(workspaceId)?.displayName ?? "")
        .navigationBarTitleDisplayMode(.inline)
        .toolbarBackground(Theme.bg, for: .navigationBar)
        // The inbox sent us here: show the view the item lives in. Todo clears `focus` once it has scrolled to the
        // Session (`WorkspaceView`); Chat has nothing to scroll to, so it's cleared here.
        .onChange(of: store.focus?.token, initial: true) { _, _ in
            guard let f = store.focus, f.workspaceId == workspaceId else { return }
            withAnimation(.snappy) { mode = f.mode }
            if f.mode == .chat { store.focus = nil }
        }
        .toolbar {
            // One centred block: the project's name over "● Live · Agent working" (amber only when it waits on you).
            ToolbarItem(placement: .principal) {
                VStack(spacing: 1) {
                    Text(store.workspace(workspaceId)?.displayName ?? "").font(.headline).foregroundStyle(Theme.text).lineLimit(1)
                    HStack(spacing: 4) {
                        LiveBadge(live: store.live)
                        Text("·").foregroundStyle(Theme.text3)
                        AgentStatusText(status: (store.agents[workspaceId] ?? store.workspace(workspaceId)?.workspaceAgent)?.status ?? .off)
                    }
                    .font(.caption)
                }
                .accessibilityElement(children: .combine)
            }
            ToolbarItem(placement: .topBarTrailing) { ConnectionMenu(showAll: $showAll, inToolbar: true) }
        }
    }

    /// The Todo badge: how many Sessions need you (amber), else how many are open (neutral), else none.
    private var todoBadge: ModeSwitch.Badge? {
        guard let ws = store.workspace(workspaceId) else { return nil }
        let active = WorkspacesView.active(ws)
        let needs = active.filter { $0.needsYou || $0.phase == .needsYou }.count
        if needs > 0 { return .init(count: needs, urgent: true) }
        return active.isEmpty ? nil : .init(count: active.count, urgent: false)
    }
}

/// Chat / Todo: a segmented control drawn by hand, because a stock `Picker(.segmented)` can't carry a coloured badge.
struct ModeSwitch: View {
    struct Badge: Equatable { var count: Int; var urgent: Bool }
    @Binding var mode: ProjectMode
    var badge: Badge?
    var artifactCount = 0
    @Namespace private var thumb

    var body: some View {
        HStack(spacing: 0) {
            segment(.chat, "Chat", badge: nil)
            segment(.todo, "Todo", badge: badge)
            segment(.artifacts, "Artifacts", badge: artifactCount > 0 ? .init(count: artifactCount, urgent: false) : nil)
        }
        .padding(2)
        .frame(height: 34)
        .background(Theme.surface1, in: RoundedRectangle(cornerRadius: Theme.Radius.segmentTrack, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: Theme.Radius.segmentTrack, style: .continuous).strokeBorder(Theme.line, lineWidth: Theme.hairline))
    }

    private func segment(_ m: ProjectMode, _ title: String, badge: Badge?) -> some View {
        let selected = mode == m
        return Button {
            withAnimation(.snappy) { mode = m }
        } label: {
            HStack(spacing: 6) {
                Text(title)
                    .font(.subheadline.weight(selected ? .semibold : .medium))
                    .foregroundStyle(selected ? Theme.text : Theme.text2)
                if let badge {
                    Text("\(badge.count)")
                        .font(.caption.weight(.semibold).monospacedDigit())
                        .padding(.horizontal, 6)
                        .frame(minWidth: 20, minHeight: 18)
                        .foregroundStyle(badge.urgent ? Theme.onNeeds : Theme.text2)
                        .background(badge.urgent ? Theme.needs : Theme.surface3, in: Capsule())
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background {
                if selected {
                    RoundedRectangle(cornerRadius: Theme.Radius.segmentThumb, style: .continuous)
                        .fill(Theme.surface3)
                        .matchedGeometryEffect(id: "thumb", in: thumb)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(title + (badge.map { $0.urgent ? ", \($0.count) need you" : ", \($0.count) open" } ?? ""))
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

/// The ⋯ menu: all projects as a list, this pairing, the Servers (switch, pair another, unpair one), and unpair.
struct ConnectionMenu: View {
    @Environment(MobileStore.self) private var store
    var showAll: Binding<Bool>?
    /// In a navigation bar. iOS 26 puts every toolbar item on its own glass circle, so drawing ours as well showed two
    /// rings (the project pages' ⋯); there the glass is the circle. Elsewhere (the Overview's own header) we draw it.
    var inToolbar = false

    private var drawsCircle: Bool {
        if #available(iOS 26, *) { return !inToolbar }
        return true
    }

    var body: some View {
        Menu {
            if let showAll { Button("All projects", systemImage: "list.bullet") { showAll.wrappedValue = true } }
            if let c = store.connection {
                Section {
                    Text(c.url.host ?? "")
                    Text("Paired until \(Date(timeIntervalSince1970: c.expiresAt / 1000).formatted(date: .abbreviated, time: .omitted))")
                }
            }
            ServersSection()
            Section { PushToggle() }
            // With several servers, say which one goes: only the active one is forgotten.
            Button(store.servers.connections.count > 1 ? "Unpair \(store.connection?.displayName ?? "this server")" : "Unpair this phone",
                   role: .destructive) { store.unpair() }
        } label: {
            Image(systemName: "ellipsis")
                .font(.system(size: 16, weight: .bold))
                .foregroundStyle(Theme.text)
                .frame(width: 36, height: 36)
                .background(drawsCircle ? Theme.surface2 : .clear, in: Circle())
                .accessibilityLabel("More")
        }
    }
}

/// The menu's "Servers": every paired server (the active one ticked; tap another to switch to it), pair another, and
/// unpair one. Unpairing forgets it on this phone only; revoking it on the server is the Mac's job.
private struct ServersSection: View {
    @Environment(MobileStore.self) private var store

    var body: some View {
        let list = store.servers.connections
        let activeId = store.connection?.id
        Section("Servers") {
            ForEach(list, id: \.id) { c in
                Button {
                    store.switchServer(to: c.id)
                } label: {
                    if c.id == activeId { Label(c.displayName, systemImage: "checkmark") } else { Text(c.displayName) }
                }
            }
            Button("Pair another server", systemImage: "plus") { store.addingServer = true }
            if list.count > 1 {
                Menu("Unpair a server", systemImage: "minus.circle") {
                    ForEach(list, id: \.id) { c in
                        Button(c.displayName, role: .destructive) { store.unpair(c.id) }
                    }
                }
            }
        }
    }
}

/// The bottom project slider: every Workspace as an icon with its name under it, three tiles to the bar's width (each tile
/// is exactly a third), scrolling sideways and snapping to whole tiles. The selected one is highlighted and scrolled into
/// view, centred when it isn't at either end; a dot marks a project with something waiting on you. "+" at the end brings a project
/// back or starts a new one (`AddProjectSheet`).
///
/// Long-press a tile to pick it up (it lifts and grows a little, with a haptic), drag it sideways to reorder (the other
/// tiles slide out of its way, a tick each time it passes one), and let go to drop it: `onMove` gets the new order of ids
/// (`ProjectsHome` saves it, `ProjectOrder`). A plain tap and the sideways scroll are untouched: the long press fails as
/// soon as the finger moves, so a scroll is still a scroll; the bar stops scrolling only while a tile is held.
struct ProjectBar: View {
    let workspaces: [Workspace]
    @Binding var selection: String?
    var onMove: ([String]) -> Void = { _ in }
    var onAdd: () -> Void = {}
    @Environment(MobileStore.self) private var store
    /// The tile being dragged, and how far the finger has moved it.
    @State private var dragging: String?
    @State private var dragX: CGFloat = 0
    /// Cleared by SwiftUI when the gesture ends or is cancelled, so a drag the system took away still drops.
    @GestureState private var holding = false
    /// A tile's width: a third of the slider (`containerRelativeFrame(count: 3)`).
    @State private var tileWidth: CGFloat = 0
    /// The tile at the bar's leading edge. A scroll view keeps that tile where it is when its content is reordered, so
    /// a drop that moved it jumped the whole row a slot and back; `reordered(_:)` hands the slot to its new tile instead.
    @State private var leading: String?

    var body: some View {
        HStack(spacing: 0) {
            // "Needs you" is pinned left, outside the slider, so it's always one tap away.
            // It opens the Overview (Needs you + standups) and keeps the total count.
            OverviewTile(count: store.needsYouCount, selected: selection == OverviewPage.id) {
                withAnimation(.snappy) { selection = OverviewPage.id }
            }
                .padding(.top, 10).padding(.bottom, 4)
            Rectangle().fill(Theme.line).frame(width: Theme.hairline).padding(.vertical, 14)
            projects
        }
        // The bar is as tall as its tiles, no taller. A horizontal `ScrollView` (and the divider `Rectangle`) take any
        // height they're offered, so in `ProjectsHome`'s VStack the bar and the pager split the spare height and the
        // bar took ~45% of the screen. Fixing the vertical size makes the pager the only flexible view.
        .fixedSize(horizontal: false, vertical: true)
        .background(Theme.chrome)
        .overlay(alignment: .top) { Rectangle().fill(Theme.line).frame(height: Theme.hairline) }
    }

    private var projects: some View {
        ScrollViewReader { proxy in
            ScrollView(.horizontal) {
                HStack(spacing: 0) {
                    ForEach(Array(workspaces.enumerated()), id: \.element.id) { index, ws in
                        tile(ws, index: index)
                    }
                    Button(action: onAdd) {
                        VStack(spacing: 6) {
                            Image(systemName: "plus")
                                .font(.system(size: 20, weight: .semibold))
                                .foregroundStyle(Theme.text2)
                                .frame(width: 44, height: 44)
                                .background(Theme.surface2, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                            Text("Add").font(.caption).foregroundStyle(Theme.text2).lineLimit(1)
                        }
                        .padding(.top, 4)
                        .frame(maxWidth: .infinity)
                        .contentShape(Rectangle())
                    }
                    // "+" is a tile like the others: a third of the bar, last.
                    .containerRelativeFrame(.horizontal, count: 3, spacing: 0)
                    .buttonStyle(.plain)
                    .accessibilityLabel("Add a project")
                    .id(Self.addTile)
                }
                .scrollTargetLayout()
                .padding(.top, 10)
                .padding(.bottom, 4)
            }
            .scrollTargetBehavior(ThirdsSnap())
            .scrollPosition(id: $leading, anchor: .leading)
            .scrollIndicators(.hidden)
            .scrollDisabled(dragging != nil)
            .onGeometryChange(for: CGFloat.self) { $0.size.width / 3 } action: { tileWidth = $0 }
            .sensoryFeedback(.impact(weight: .medium), trigger: dragging) { _, new in new != nil }
            .sensoryFeedback(.selection, trigger: target) { old, new in dragging != nil && old != new }
            .onChange(of: holding) { _, held in if !held { drop() } }
            .onChange(of: selection, initial: true) { _, id in
                guard let id else { return }
                withAnimation(.snappy) { proxy.scrollTo(id, anchor: .center) }
            }
        }
    }

    private func tile(_ ws: Workspace, index: Int) -> some View {
        let selected = ws.id == selection
        let lifted = ws.id == dragging
        return VStack(spacing: 6) {
            ProjectIcon(name: ws.displayName, imageURL: ws.logoURL, ground: ws.logo?.ground, size: 44)
                .overlay {
                    // A 2pt accent ring, 2pt clear of the icon (outer radius 12 + 4).
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .strokeBorder(selected ? Theme.accent : .clear, lineWidth: 2)
                        .padding(-4)
                }
                .overlay(alignment: .topTrailing) {
                    let count = store.needsYou(ws.id).count
                    if count > 0 {
                        CountBadge(count: count).offset(x: 6, y: -6)
                    } else if Self.needsYou(ws, agent: store.agents[ws.id]) {
                        // Not in the feed yet (or the feed couldn't be read): the old dot.
                        Circle().fill(Theme.needs)
                            .frame(width: 12, height: 12)
                            .overlay(Circle().stroke(Theme.chrome, lineWidth: 2))
                            .offset(x: 4, y: -4)
                    }
                }
                // The lift: a soft shadow under the held icon.
                .shadow(color: .black.opacity(lifted ? 0.35 : 0), radius: lifted ? 10 : 0, y: lifted ? 6 : 0)
            Text(ws.displayName)
                .font(.caption.weight(selected ? .semibold : .regular))
                .foregroundStyle(selected ? Theme.text : Theme.text2)
                .lineLimit(1)
                .truncationMode(.tail)
                .frame(maxWidth: 110)
        }
        .padding(.top, 4)
        .frame(maxWidth: .infinity)
        .contentShape(Rectangle())
        .containerRelativeFrame(.horizontal, count: 3, spacing: 0)
        .scaleEffect(lifted ? 1.12 : 1)
        .offset(x: offset(index, id: ws.id))
        // The others slide when the held tile crosses into a new slot; the held one follows the finger, unanimated.
        .animation(lifted ? nil : .snappy(duration: 0.25), value: target)
        .animation(.spring(duration: 0.25, bounce: 0.3), value: lifted)
        .zIndex(lifted ? 1 : 0)
        .onTapGesture { withAnimation(.snappy) { selection = ws.id } }
        .gesture(reorder(ws.id))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(ws.displayName + Self.needsLabel(store.needsYou(ws.id).count, fallback: Self.needsYou(ws, agent: store.agents[ws.id])))
        .accessibilityAddTraits(selected ? [.isButton, .isSelected] : .isButton)
        .accessibilityAction { withAnimation(.snappy) { selection = ws.id } }
        .accessibilityAction(named: "Move left") { move(index, to: index - 1) }
        .accessibilityAction(named: "Move right") { move(index, to: index + 1) }
        .id(ws.id)
    }

    /// Hold, then drag. The long press fails if the finger moves first, which leaves the scroll view its pan.
    private func reorder(_ id: String) -> some Gesture {
        LongPressGesture(minimumDuration: 0.35)
            // Pick up as soon as the hold succeeds, finger still down: that turns the bar's scrolling off before the
            // first move, or the scroll view's pan takes the touch and the drag never starts.
            .onEnded { _ in pickUp(id) }
            .sequenced(before: DragGesture(minimumDistance: 0))
            .updating($holding) { value, state, _ in
                if case .second(true, _) = value { state = true }
            }
            .onChanged { value in
                guard case .second(true, let drag) = value else { return }
                if dragging == nil { pickUp(id) }
                guard dragging == id, let from = workspaces.firstIndex(where: { $0.id == id }) else { return }
                // Kept inside the row: no further left than the first slot, no further right than the last.
                let w = drag?.translation.width ?? 0
                dragX = min(max(w, -CGFloat(from) * tileWidth), CGFloat(workspaces.count - 1 - from) * tileWidth)
            }
            .onEnded { _ in drop() }
    }

    private func pickUp(_ id: String) {
        guard dragging == nil else { return }
        dragX = 0
        dragging = id
    }

    /// Where the held tile would land, as an index into `workspaces` (nil while nothing is held).
    private var target: Int? {
        guard let dragging, tileWidth > 0, let from = workspaces.firstIndex(where: { $0.id == dragging }) else { return nil }
        return min(max(0, from + Int((dragX / tileWidth).rounded())), workspaces.count - 1)
    }

    /// The held tile follows the finger; the tiles between its slot and its target shift one slot towards its slot.
    private func offset(_ index: Int, id: String) -> CGFloat {
        guard let dragging, let to = target, let from = workspaces.firstIndex(where: { $0.id == dragging }) else { return 0 }
        if id == dragging { return dragX }
        if from < to, index > from, index <= to { return -tileWidth }
        if to < from, index >= to, index < from { return tileWidth }
        return 0
    }

    /// Let go: the new order is handed up in the same animation that settles the tile into its slot.
    private func drop() {
        guard let dragging, let from = workspaces.firstIndex(where: { $0.id == dragging }) else {
            self.dragging = nil
            dragX = 0
            return
        }
        let to = target ?? from
        withAnimation(.snappy(duration: 0.25)) {
            if to != from { reordered(ProjectOrder.moving(workspaces.map(\.id), from: from, to: to)) }
            self.dragging = nil
            dragX = 0
        }
    }

    private func move(_ from: Int, to: Int) {
        guard workspaces.indices.contains(to) else { return }
        withAnimation(.snappy) { reordered(ProjectOrder.moving(workspaces.map(\.id), from: from, to: to)) }
    }

    /// Saves the new order and keeps the bar where it is: the leading slot goes to whichever tile now sits in it.
    private func reordered(_ ids: [String]) {
        let slot = leading.flatMap { id in workspaces.firstIndex { $0.id == id } } ?? (leading == nil ? 0 : nil)
        onMove(ids)
        if let slot, ids.indices.contains(slot) { leading = ids[slot] }
    }

    private static let addTile = "project-bar.add"

    static func needsLabel(_ count: Int, fallback: Bool) -> String {
        count > 0 ? ", \(count) need you" : fallback ? ", needs you" : ""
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
    /// `WorkspaceLogo.ground`: `dark` for a light logo on transparent, `light` for a dark one (so it never vanishes).
    var ground: String? = nil
    var size: CGFloat = 40
    @Environment(MobileStore.self) private var store
    @State private var image: UIImage?

    var body: some View {
        ZStack {
            if let image {
                // Fitted on the ground the server picked, so a wide or transparent mark still reads.
                ground == "dark" ? Color(white: 0.13) : ground == "light" ? Color(white: 0.94) : Theme.surface2
                Image(uiImage: image).resizable().scaledToFit()
            } else {
                Self.color(for: name)
                Text(Self.initials(name))
                    .font(.system(size: size * 0.38, weight: .semibold, design: .rounded))
                    .foregroundStyle(Theme.ivory)
                    .minimumScaleFactor(0.5)
            }
        }
        .frame(width: size, height: size)
        .clipShape(RoundedRectangle(cornerRadius: size * 0.27, style: .continuous))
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

    /// One of six muted hues (evergreen, umber, slate blue, plum, olive, teal), picked by the name's FNV-1a hash
    /// (`hashValue` is seeded per launch, so it can't be used): a row of projects reads as one family.
    static func color(for name: String) -> Color {
        var hash: UInt32 = 2_166_136_261
        for byte in name.lowercased().utf8 { hash = (hash ^ UInt32(byte)) &* 16_777_619 }
        return hues[Int(hash % UInt32(hues.count))]
    }

    static let hues: [Color] = [0x2F6B5E, 0x7A5A3C, 0x4A6488, 0x7A4C6E, 0x66703A, 0x2E6E78].map { Color(rgb: $0) }
}
