import SwiftUI
import UIKit

/// Home once paired: the Overview page first (`OverviewPage`: "Needs you" and each project's standup across every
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
    /// The bar's reorder mode (`ProjectBar`): its tiles wiggle and drag; a tap above the bar ends it.
    @State private var reordering = false
    @State private var selection: String?
    @State private var paths: [String: [ProjectRoute]] = [:]
    @State private var keyboard = false
    /// Where the keyboard's top edge is on screen while it's up (`keyboardFrameEndUserInfoKey`), else nil.
    @State private var keyboardTop: CGFloat?
    @State private var showAll = false
    @State private var showAdd = false
    /// The "Needs you" inbox: every project, or one (the project page's strip).
    @State private var inbox: InboxScope?
    /// A project's Standup sheet (its page's header button, or a long-press on its tile in the bar).
    @State private var standup: StandupScope?
    /// The Overview page's navigation stack ("See all" pushes the full "Needs you" list); paging stops while pushed.
    @State private var overviewPath: [OverviewRoute] = []
    /// A tapped notification's card, for the Overview's deck (`showCard`).
    @State private var overviewFocus: CardFocus?
    /// How many times each project's bar tile was tapped while its page was already the one on screen. Its chat goes to
    /// the newest message on each one (`chatRetap`, ChatView.swift), the iOS re-tap-the-current-tab convention.
    @State private var retaps: [String: Int] = [:]
    /// ⌘K or the Overview's search button: the Jump sheet (JumpSheet.swift).
    @State private var showJump = false
    /// ⌘, (⋯ → Settings has its own): Settings over the home.
    @State private var showSettings = false
    /// ⌘F: "All projects" opens with its search field focused.
    @State private var searchAll = false
    /// `-homeFixture jump|search [query]` (HomeFixtures.swift): opens the Jump sheet or the search, typed into.
    var fixtureOpen: String? = nil
    var fixtureQuery = ""

    var body: some View {
        // The pager follows the bar's order, so a swipe lands on the tile next to this one.
        let list = ProjectOrder.sorted(store.workspaces, saved: ProjectOrder.decode(order))
        VStack(spacing: 0) {
            if list.isEmpty {
                NavigationStack {
                    VStack(spacing: 12) {
                        if store.error != nil {
                            // Why (expired, revoked, certificate changed, unreachable) and the fix (ServerRepair.swift).
                            ConnectionErrorView()
                        } else if store.state == nil {
                            ProgressView("Connecting to your Mac…").motionTransition(Motion.item)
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
                    .keyScope(homeKeys(list))
                    // In reorder mode a tap anywhere above the bar ends it (and does nothing else).
                    .overlay {
                        if reordering {
                            Button(action: endReordering) {
                                Color.clear.contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            // VoiceOver ends the mode with the bar's Done chip.
                            .accessibilityHidden(true)
                        }
                    }
                // The keyboard belongs to the composer: the bar steps aside rather than stacking on top of it.
                if !keyboard {
                    ProjectBar(workspaces: list, selection: $selection, reordering: $reordering,
                               onMove: { order = ProjectOrder.encode($0) },
                               onStandup: { standup = StandupScope(workspaceId: $0) },
                               onRetap: { retaps[$0, default: 0] += 1 }) { showAdd = true }
                        .motionTransition(Motion.panel(.bottom))
                }
            }
        }
        .motion(Motion.quick, value: keyboard)
        // Connecting → the pages (or the error, or "No Workspaces").
        .motion(value: list.isEmpty)
        .task {
            guard let fixtureOpen else { return }
            try? await Task.sleep(for: .seconds(1))
            if fixtureOpen == "jump" { showJump = true }
            if fixtureOpen == "search" { searchAll = true; showAll = true }
        }
        .motion(value: keyboardTop)
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { note in
            keyboard = true
            keyboardTop = Self.keyboardTop(note)
            reordering = false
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
        .onChange(of: selection, initial: true) { _, id in
            if let id {
                saved = id
                JumpRecents.visit(id)
            }
        }
        // The ⋯ menu's "Jump to…" and the Overview's search button (`openJump`).
        .environment(\.openJump, { showJump = true })
        // The inbox's Open / Reply: show that project, back at its root (its page switches view and scrolls itself).
        .onChange(of: store.focus?.token) { _, token in
            guard token != nil, let f = store.focus, list.contains(where: { $0.id == f.workspaceId }) else { return }
            // A card whose Session closed: its transcript, read-only, on top of the project page.
            var route: [ProjectRoute] = []
            if let closedId = f.closedId { route = [ProjectRoute.closed(closedId)] }
            paths[f.workspaceId] = route
            overviewPath = []
            withAnimation(Motion.page) { selection = f.workspaceId }
        }
        // "What needs me" from Siri or Shortcuts (`OpenNeedsYouIntent`): the inbox, every project.
        .onChange(of: store.showNeedsYou, initial: true) { _, request in
            guard request != nil else { return }
            store.showNeedsYou = nil
            inbox = InboxScope(workspaceId: nil)
        }
        // A tapped notification (`MobileStore.cardFocus`): the Overview, its Needs-you deck on that card.
        .onChange(of: store.cardFocus?.token, initial: true) { _, _ in showCard() }
        // An idea link or `--open-idea` (`MobileStore.ideaFocus`, #96): the Overview, Ideas → that idea.
        .onChange(of: store.ideaFocus?.token, initial: true) { _, _ in
            guard let f = store.ideaFocus else { return }
            store.ideaFocus = nil
            inbox = nil
            overviewPath = [.ideas, .idea(f.ideaId)]
            withAnimation(Motion.page) { selection = OverviewPage.id }
        }
        // The connection error's or the Servers menu's "Edit address" (ServerRepair.swift).
        .sheet(isPresented: Binding(get: { store.editingAddress }, set: { store.editingAddress = $0 })) {
            EditAddressSheet().presentationBackground(Theme.sheet).presentationDetents([.medium])
        }
        .sheet(item: $inbox) { scope in
            NavigationStack {
                InboxView(workspaceId: scope.workspaceId) { _ in inbox = nil }
            }
            .presentationBackground(Theme.sheet)
            .escapeDismisses()
        }
        .sheet(item: $standup) { scope in
            NavigationStack { StandupSheet(workspaceId: scope.workspaceId) }
                .presentationBackground(Theme.sheet)
                .presentationDetents([.medium, .large])
                .escapeDismisses()
        }
        .sheet(isPresented: $showAdd) {
            AddProjectSheet { id in
                // The pager slides to the new project as the sheet goes down.
                withAnimation(Motion.page) { selection = id }
                showAdd = false
            }
            .escapeDismisses()
        }
        .sheet(isPresented: $showAll) {
            NavigationStack {
                WorkspacesView(startSearching: $searchAll, initialQuery: fixtureOpen == "search" ? fixtureQuery : "") { id in
                    withAnimation(Motion.page) { selection = id }
                    showAll = false
                }
            }
            .escapeDismisses()
        }
        .sheet(isPresented: $showJump) {
            JumpSheet(current: selection, initialQuery: fixtureOpen == "jump" ? fixtureQuery : "") { jump($0, in: list) }
                .presentationBackground(Theme.sheet)
        }
        .sheet(isPresented: $showSettings) {
            NavigationStack { PhoneSettingsView() }
                .presentationBackground(Theme.sheet)
                .escapeDismisses()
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
        withAnimation(Motion.page) { selection = OverviewPage.id }
        // Only this once: coming back to the Overview later doesn't swipe or say "Already handled" again.
        Task {
            try? await Task.sleep(for: .seconds(3))
            if overviewFocus?.token == f.token { overviewFocus = nil }
        }
    }

    private func endReordering() {
        withAnimation(Motion.standard) { reordering = false }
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
                            ProjectPage(workspaceId: ws.id, showAll: $showAll, showStandup: { standup = StandupScope(workspaceId: ws.id) }) { inbox = InboxScope(workspaceId: ws.id) }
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
                        // Swiping back to this page lands its chat on the newest message (ChatView.swift).
                        .environment(\.chatPageIsCurrent, selection == ws.id)
                        // Its tile tapped again while on screen: the chat goes to the newest message too.
                        .environment(\.chatRetap, retaps[ws.id] ?? 0)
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
            .scrollDisabled(pushed || keyboard)
            // `scrollPosition` isn't applied before the lazy stack has laid out: jump to the remembered page once it has.
            .onAppear { if let s = selection { proxy.scrollTo(s) } }
        }
    }

    /// The home's hardware-keyboard shortcuts (`ShortcutCatalog`; JumpSheet.swift lists where every key lives).
    /// ⌘↑/↓ move between pages (the Overview, then each project in the bar's order) and ⌘←/→ between the project's
    /// Chat / Todo / Artifacts tabs, as the Mac's Navigate menu does. With text in the page's composer the plain ⌘-arrows
    /// stay the text field's (line and document start/end) and only the ⌥⌘ ones navigate. An end of a list unbinds
    /// its key, so it falls through.
    private func homeKeys(_ list: [Workspace]) -> [KeyBinding] {
        let pages = [OverviewPage.id] + list.map(\.id)
        let typing = selection.map { store.composerHasText(in: $0) } ?? false
        let previousPage = ShortcutCatalog.adjacent(pages, from: selection, by: -1)
        let nextPage = ShortcutCatalog.adjacent(pages, from: selection, by: 1)
        // The project's tab is the page's `@AppStorage`, which the home doesn't observe: the step is read when the key
        // is pressed, so at either end ⌘←/→ do nothing (on the Overview they are unbound).
        let tab = selection.flatMap { id in id == OverviewPage.id ? nil : id }
        return [
            KeyBinding(.jumpTo) { showJump = true },
            KeyBinding(.previousWorkspace, enabled: previousPage != nil && !typing) { go(previousPage) },
            KeyBinding(.nextWorkspace, enabled: nextPage != nil && !typing) { go(nextPage) },
            KeyBinding(.previousWorkspaceTyping, enabled: previousPage != nil) { go(previousPage) },
            KeyBinding(.nextWorkspaceTyping, enabled: nextPage != nil) { go(nextPage) },
            KeyBinding(.previousTab, enabled: tab != nil && !typing) { stepTab(-1, in: tab) },
            KeyBinding(.nextTab, enabled: tab != nil && !typing) { stepTab(1, in: tab) },
            KeyBinding(.previousTabTyping, enabled: tab != nil) { stepTab(-1, in: tab) },
            KeyBinding(.nextTabTyping, enabled: tab != nil) { stepTab(1, in: tab) },
            KeyBinding(.needsYou) { inbox = InboxScope(workspaceId: nil) },
            KeyBinding(.settings) { showSettings = true },
            KeyBinding(.search) {
                searchAll = true
                showAll = true
            },
        ]
    }

    private func go(_ page: String?) {
        guard let page else { return }
        withAnimation(Motion.page) { selection = page }
    }

    private func stepTab(_ delta: Int, in workspaceId: String?) {
        guard let workspaceId, let mode = ProjectMode.adjacent(to: ProjectMode.stored(workspaceId), by: delta) else { return }
        withAnimation(Motion.standard) { ProjectMode.store(mode, for: workspaceId) }
    }

    /// A Jump sheet pick: that page, back at its root (a Session pushes its plan; an idea opens under the Overview's Ideas).
    private func jump(_ target: JumpTarget, in list: [Workspace]) {
        switch target {
        case .overview:
            overviewPath = []
            go(OverviewPage.id)
        case .workspace(let id):
            paths[id] = []
            go(id)
        case .session(let ws, let id):
            paths[ws] = [.session(id)]
            go(ws)
        case .idea(let id):
            overviewPath = [.ideas, .idea(id)]
            go(OverviewPage.id)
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
enum ProjectMode: String, CaseIterable {
    case chat, todo, artifacts

    /// Where `ProjectPage` keeps each project's tab (`@AppStorage`).
    static func key(_ workspaceId: String) -> String { "projectMode.\(workspaceId)" }

    static func stored(_ workspaceId: String, _ defaults: UserDefaults = .standard) -> ProjectMode {
        defaults.string(forKey: key(workspaceId)).flatMap(ProjectMode.init(rawValue:)) ?? .chat
    }

    /// Writing the default is enough: the page's `@AppStorage` follows it.
    static func store(_ mode: ProjectMode, for workspaceId: String, _ defaults: UserDefaults = .standard) {
        defaults.set(mode.rawValue, forKey: key(workspaceId))
    }

    /// The tab beside `mode`, in the switch's order; nil past either end.
    static func adjacent(to mode: ProjectMode, by delta: Int) -> ProjectMode? {
        ShortcutCatalog.adjacent(allCases, from: mode, by: delta)
    }
}

/// One project: a Chat / Todo switch at the top, then the Workspace agent chat (with its composer) or the Sessions todo
/// list (each Session opens its plan).
struct ProjectPage: View {
    @Environment(MobileStore.self) private var store
    let workspaceId: String
    @Binding var showAll: Bool
    /// Opens the inbox filtered to this project (the "Needs you · N" strip).
    var showInbox: () -> Void = {}
    /// Opens this project's Standup sheet (the header's Standup button).
    var showStandup: () -> Void = {}
    @AppStorage private var mode: ProjectMode
    @State private var logoTaps = 0

    init(workspaceId: String, showAll: Binding<Bool>, showStandup: @escaping () -> Void = {}, showInbox: @escaping () -> Void = {}) {
        self.workspaceId = workspaceId
        _showAll = showAll
        self.showStandup = showStandup
        self.showInbox = showInbox
        _mode = AppStorage(wrappedValue: .chat, ProjectMode.key(workspaceId))
    }

    var body: some View {
        // Chat / Todo / Artifacts swap as pages (`Motion.pageSwap`); `ModeSwitch`, ⌘←/→ and the inbox's redirect all
        // change `mode` inside an animation.
        ZStack {
            switch mode {
            case .chat: ChatView(workspaceId: workspaceId).motionTransition(Motion.pageSwap)
            case .todo: WorkspaceView(workspaceId: workspaceId, showInbox: showInbox).motionTransition(Motion.pageSwap)
            case .artifacts: ArtifactsList(workspaceId: workspaceId).motionTransition(Motion.pageSwap)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.bg)
        .safeAreaInset(edge: .top, spacing: 0) {
            VStack(spacing: 8) {
                let needs = store.needsYou(workspaceId).count
                // Aqua: in Todo the page itself opens with the aqua field (`WorkspaceView`), so the strip is for Chat
                // and Artifacts only.
                if needs > 0, mode != .todo { NeedsYouStrip(count: needs, action: showInbox).motionTransition(Motion.item) }
                ModeSwitch(mode: $mode, badge: todoBadge, artifactCount: store.artifacts[workspaceId]?.count ?? 0)
                if store.error != nil { ConnectionErrorView(compact: true).motionTransition(Motion.item) }
            }
            .padding(.horizontal, Theme.Space.margin).padding(.top, 2).padding(.bottom, 10)
            .background(Theme.bg)
            .motion(value: needs(mode))
            .motion(value: store.error != nil)
        }
        .task(id: workspaceId) { await store.loadArtifacts(workspaceId) }
        .navigationTitle(store.workspace(workspaceId)?.displayName ?? "")
        .navigationBarTitleDisplayMode(.inline)
        .toolbarBackground(Theme.bg, for: .navigationBar)
        // The inbox sent us here: show the view the item lives in. Todo clears `focus` once it has scrolled to the
        // Session (`WorkspaceView`); Chat has nothing to scroll to, so it's cleared here.
        .onChange(of: store.focus?.token, initial: true) { _, _ in
            guard let f = store.focus, f.workspaceId == workspaceId else { return }
            withAnimation(Motion.page) { mode = f.mode }
            if f.mode == .chat { store.focus = nil }
        }
        .toolbar {
            // One centred block: the project's name over "● Live · Agent working" (amber only when it waits on you).
            // Aqua: in Todo the page opens with the name set large (`WorkspaceView`'s `PageTitle`), so the bar's block
            // fades out there rather than say it twice.
            // Tapping it opens the Needs-you sheet (empty or not: its own "Nothing needs you" state).
            ToolbarItem(placement: .principal) {
                Button {
                    logoTaps += 1
                    showInbox()
                } label: {
                VStack(spacing: 1) {
                    HStack(spacing: 5) {
                        Text(store.workspace(workspaceId)?.displayName ?? "").font(.headline).foregroundStyle(Theme.text).lineLimit(1)
                        // The harness the Workspace agent runs on.
                        if let harness = (store.agents[workspaceId] ?? store.workspace(workspaceId)?.workspaceAgent)?.harness {
                            HarnessMark(harness: harness, size: 13)
                        }
                    }
                    HStack(spacing: 4) {
                        LiveBadge(live: store.live)
                        Text("·").foregroundStyle(Theme.text3)
                        AgentStatusText(status: (store.agents[workspaceId] ?? store.workspace(workspaceId)?.workspaceAgent)?.status ?? .off)
                    }
                    .font(.caption)
                }
                .opacity(mode == .todo ? 0 : 1)
                .motion(Motion.quick, value: mode)
                .accessibilityElement(children: .combine)
                .accessibilityHidden(mode == .todo)
                }
                .buttonStyle(PressFadeButtonStyle())
                // Todo draws the name large on the page and hides this block: it must not catch taps there.
                .allowsHitTesting(mode != .todo)
                .accessibilityLabel("Show Needs you")
                .sensoryFeedback(.impact(weight: .light), trigger: logoTaps)
            }
            // A call with this Workspace's agent (CallIntents.swift).
            ToolbarItem(placement: .topBarTrailing) { CallWorkspaceButton(workspaceId: workspaceId) }
            // The project's standup, one tap from its page (the Mac's Workspace header has the same button).
            ToolbarItem(placement: .topBarLeading) { StandupButton(action: showStandup) }
            ToolbarItem(placement: .topBarTrailing) { ConnectionMenu(showAll: $showAll, inToolbar: true) }
        }
    }

    /// Whether the strip shows in `mode` (what its appearing and leaving animates on).
    private func needs(_ mode: ProjectMode) -> Bool { mode != .todo && !store.needsYou(workspaceId).isEmpty }

    /// The Todo badge: how many Sessions need you (amber), else how many are open (neutral), else none.
    /// Aqua: the "need you" badge is the aqua one.
    private var todoBadge: ModeSwitch.Badge? {
        guard let ws = store.workspace(workspaceId) else { return nil }
        let active = WorkspacesView.active(ws)
        let needs = active.filter { $0.needsYou || $0.phase == .needsYou }.count
        if needs > 0 { return .init(count: needs, urgent: true) }
        return active.isEmpty ? nil : .init(count: active.count, urgent: false)
    }
}

/// Chat / Todo: a segmented control drawn by hand, because a stock `Picker(.segmented)` can't carry a coloured badge.
/// Aqua: capsule tabs as in the Mac's tab strip. The selected one is an ink capsule (`accent` / `onAccent`) that slides
/// between the tabs; the others are plain text on the page, with no track.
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
        .frame(height: 36)
    }

    private func segment(_ m: ProjectMode, _ title: String, badge: Badge?) -> some View {
        let selected = mode == m
        return Button {
            withAnimation(Motion.standard) { mode = m }
        } label: {
            HStack(spacing: 6) {
                Text(title)
                    .font(.subheadline.weight(selected ? .semibold : .medium))
                    .foregroundStyle(selected ? Theme.onAccent : Theme.text2)
                if let badge {
                    Text("\(badge.count)")
                        .font(.caption.weight(.semibold).monospacedDigit())
                        .padding(.horizontal, 6)
                        .frame(minWidth: 20, minHeight: 18)
                        .contentTransition(.numericText(value: Double(badge.count)))
                        .foregroundStyle(badge.urgent ? Theme.onNeeds : selected ? Theme.accent : Theme.text2)
                        .background(badge.urgent ? Theme.needs : selected ? Theme.onAccent : Theme.surface3, in: Capsule())
                        .motionTransition(Motion.overlay)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background {
                if selected {
                    Capsule()
                        .fill(Theme.accent)
                        .matchedGeometryEffect(id: "thumb", in: thumb)
                }
            }
            .contentShape(Capsule())
            .motion(Motion.quick, value: badge)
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
    /// ⋯ → Settings: harness, model and Instabox (PhoneSettingsView.swift).
    @State private var showSettings = false
    /// ⋯ → Machines: the servers, devices, boxes and NoMac, read-only (MachinesView.swift).
    @State private var showMachines = false

    private var drawsCircle: Bool {
        if #available(iOS 26, *) { return !inToolbar }
        return true
    }

    /// "Jump to…" (⌘K), from `ProjectsHome`.
    @Environment(\.openJump) private var openJump

    var body: some View {
        Menu {
            if let openJump { Button("Jump to…", systemImage: "magnifyingglass") { openJump() } }
            if let showAll { Button("All projects", systemImage: "list.bullet") { showAll.wrappedValue = true } }
            Button("Settings", systemImage: "gearshape") { showSettings = true }
            Button("Machines", systemImage: "server.rack") { showMachines = true }
            if let c = store.connection {
                Section {
                    Text(c.url.host ?? "")
                    // Within three days of the end (or past it) the warning replaces the date: re-pair before it runs out.
                    if let expiry = PairExpiry.of(c.expiresAt) {
                        Label(expiry.text, systemImage: "exclamationmark.triangle")
                    } else {
                        Text("Paired until \(Date(timeIntervalSince1970: c.expiresAt / 1000).formatted(date: .abbreviated, time: .omitted))")
                    }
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
        .sheet(isPresented: $showSettings) {
            NavigationStack { PhoneSettingsView() }
                .presentationBackground(Theme.sheet)
                .escapeDismisses()
        }
        .sheet(isPresented: $showMachines) {
            NavigationStack { MachinesView() }
                .presentationBackground(Theme.sheet)
        }
    }
}

extension EnvironmentValues {
    /// Opens the Jump sheet (`ProjectsHome`); nil outside the home.
    @Entry var openJump: (() -> Void)? = nil
}

/// The menu's "Servers": every paired server (the active one ticked; tap another to switch to it), re-pair or edit the
/// address of the active one (ServerRepair.swift), pair another, and unpair one (the server revokes this phone's token first; unreachable → "Forget anyway", `UnpairDialogs`).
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
            if let active = store.connection {
                Button("Re-pair \(active.displayName)", systemImage: "arrow.triangle.2.circlepath") { store.startRepair() }
                Button("Edit address", systemImage: "pencil") { store.editingAddress = true }
            }
            Button("Pair another server", systemImage: "plus") { store.addingServer = true }
            if list.count > 1 {
                Menu("Unpair a server", systemImage: "minus.circle") {
                    ForEach(list, id: \.id) { c in
                        Button(c.displayName, role: .destructive) { store.requestUnpair(c.id) }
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
/// Reordering is a mode, like the home screen's: long-press a tile and pick "Reorder Projects". The tiles wiggle, the
/// Overview tile becomes a **Done** chip, and dragging a tile moves it (the others slide out of its way; holding it near
/// either edge scrolls the bar). Done, or a tap anywhere above the bar (`ProjectsHome`), ends the mode. Every drop hands
/// the new order to `onMove` (`ProjectsHome` saves it, `ProjectOrder`).
///
/// Outside the mode the tiles are the plain `Button`s they always were, with no gesture of their own on the scroll
/// content (the long press is the system's context menu), so tapping and scrolling feel exactly as before.
struct ProjectBar: View {
    let workspaces: [Workspace]
    @Binding var selection: String?
    @Binding var reordering: Bool
    var onMove: ([String]) -> Void = { _ in }
    /// A tile's long-press "Standup": that project's Standup sheet.
    var onStandup: (String) -> Void = { _ in }
    /// The selected project's tile tapped again (`ProjectsHome` scrolls its chat to the newest message).
    var onRetap: (String) -> Void = { _ in }
    var onAdd: () -> Void = {}
    @Environment(MobileStore.self) private var store
    /// Reorder mode: the tile under the finger, and the finger's x in the scroll content.
    @State private var held: String?
    @State private var fingerX: CGFloat = 0
    /// Reorder mode: the order while a tile is held (the bar shows it; it's saved on drop).
    @State private var live: [String]?
    /// A tile's width: a third of the slider (`containerRelativeFrame(count: 3)`).
    @State private var tileWidth: CGFloat = 0
    /// The tile at the bar's leading edge. Reorder mode needs it to scroll near the edges, and to keep the row still
    /// when the order changes (a scroll view keeps its leading tile in place across a reorder, so a move of that tile
    /// would jump the whole row).
    @State private var leading: String?
    /// Scrolls the bar while a held tile sits near an edge.
    @State private var edgeScroll: Task<Void, Never>?

    private static let content = "project-bar.content"
    private static let addTile = "project-bar.add"

    var body: some View {
        HStack(spacing: 0) {
            leadingTile
            Rectangle().fill(Theme.line).frame(width: Theme.hairline).padding(.vertical, 14)
            projects
        }
        // The bar is as tall as its tiles, no taller. A horizontal `ScrollView` (and the divider `Rectangle`) take any
        // height they're offered, so in `ProjectsHome`'s VStack the bar and the pager split the spare height and the
        // bar took ~45% of the screen. Fixing the vertical size makes the pager the only flexible view.
        .fixedSize(horizontal: false, vertical: true)
        .background(Theme.chrome)
        .overlay(alignment: .top) { Rectangle().fill(Theme.line).frame(height: Theme.hairline) }
        .sensoryFeedback(.impact(weight: .medium), trigger: reordering) { (_: Bool, on: Bool) in on }
        .sensoryFeedback(.impact(weight: .light), trigger: held) { (_: String?, id: String?) in id != nil }
        .sensoryFeedback(.selection, trigger: live) { (old: [String]?, new: [String]?) in Self.moved(old, new) }
        .onChange(of: reordering) { (_: Bool, on: Bool) in if !on { drop() } }
    }

    /// A tick each time the held tile changes slot (not when it's picked up or dropped).
    private static func moved(_ old: [String]?, _ new: [String]?) -> Bool {
        guard let old, let new else { return false }
        return old != new
    }

    /// The Overview tile, or in reorder mode the Done chip in its place.
    @ViewBuilder private var leadingTile: some View {
        if reordering {
            ReorderDoneChip(action: endReordering)
                .padding(.top, 10).padding(.bottom, 4)
                .motionTransition(Motion.overlay)
        } else {
            // "Needs you" is pinned left, outside the slider, so it's always one tap away.
            // It opens the Overview (Needs you + standups) and keeps the total count.
            OverviewTile(count: store.needsYouCount, selected: selection == OverviewPage.id) {
                withAnimation(Motion.page) { selection = OverviewPage.id }
            }
                .padding(.top, 10).padding(.bottom, 4)
                .motionTransition(Motion.overlay)
        }
    }

    /// The projects in the order shown: the held order while a tile is being dragged, else as given.
    private var shown: [Workspace] {
        guard let live else { return workspaces }
        return ProjectOrder.sorted(workspaces, saved: live)
    }

    private var projects: some View {
        ScrollViewReader { proxy in
            ScrollView(.horizontal) {
                HStack(spacing: 0) {
                    let list = shown
                    ForEach(Array(list.enumerated()), id: \.element.id) { index, ws in
                        if reordering {
                            reorderTile(ws, index: index)
                        } else {
                            tile(ws)
                        }
                    }
                    Button(action: onAdd) {
                        VStack(spacing: 6) {
                            Image(systemName: "plus")
                                .font(.system(size: 20, weight: .semibold))
                                .foregroundStyle(Theme.text2)
                                .frame(width: 44, height: 44)
                                .background(Theme.surface2, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                                .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Theme.line, lineWidth: Theme.hairline))
                            Text("Add").font(.caption).foregroundStyle(Theme.text2).lineLimit(1)
                        }
                        .padding(.top, 4)
                        .frame(maxWidth: .infinity)
                        .contentShape(Rectangle())
                    }
                    // "+" is a tile like the others: a third of the bar, last.
                    .containerRelativeFrame(.horizontal, count: 3, spacing: 0)
                    .buttonStyle(.plain)
                    .disabled(reordering)
                    .opacity(reordering ? 0.35 : 1)
                    .accessibilityLabel("Add a project")
                    .id(Self.addTile)
                }
                .scrollTargetLayout()
                .padding(.top, 10)
                .padding(.bottom, 4)
                .coordinateSpace(.named(Self.content))
                // The held tile, drawn over the row at the finger. Its own slot stays empty underneath.
                .overlay(alignment: .topLeading) {
                    if let held, let ws = workspaces.first(where: { $0.id == held }) {
                        ProjectTileLabel(workspace: ws, selected: ws.id == selection)
                            .frame(width: tileWidth)
                            .scaleEffect(1.12)
                            .shadow(color: .black.opacity(0.35), radius: 10, y: 6)
                            .padding(.top, 10)
                            .offset(x: fingerX - tileWidth / 2)
                            .allowsHitTesting(false)
                            .accessibilityHidden(true)
                    }
                }
            }
            .scrollTargetBehavior(ThirdsSnap())
            .scrollPosition(id: $leading, anchor: .leading)
            .scrollIndicators(.hidden)
            .scrollDisabled(held != nil)
            .onGeometryChange(for: CGFloat.self) { $0.size.width / 3 } action: { tileWidth = $0 }
            .onChange(of: selection, initial: true) { _, id in
                guard let id else { return }
                withAnimation(Motion.standard) { proxy.scrollTo(id, anchor: .center) }
            }
            // A project added, closed or reordered on the Mac: its tile enters, leaves or slides over.
            .motion(value: workspaces.map(\.id))
        }
    }

    /// The plain bar's tile: a button that selects the project. Long-press for its context menu: its Standup, and
    /// Reorder Projects, where reordering starts.
    private func tile(_ ws: Workspace) -> some View {
        let selected = ws.id == selection
        return Button {
            if selected { onRetap(ws.id) } else { withAnimation(Motion.page) { selection = ws.id } }
        } label: {
            ProjectTileLabel(workspace: ws, selected: selected)
        }
        .containerRelativeFrame(.horizontal, count: 3, spacing: 0)
        .buttonStyle(.plain)
        .contextMenu {
            Button("Standup", systemImage: "text.badge.checkmark") { onStandup(ws.id) }
            Button("Reorder Projects", systemImage: "arrow.left.arrow.right") {
                withAnimation(Motion.standard) { reordering = true }
            }
        }
        .accessibilityLabel(ws.displayName + Self.needsLabel(store.needsYou(ws.id).count, fallback: Self.needsYou(ws, agent: store.agents[ws.id])))
        .accessibilityAddTraits(selected ? .isSelected : [])
        .id(ws.id)
    }

    /// Reorder mode's tile: it wiggles, and a drag from it moves it. Its slot is left empty while it's held.
    private func reorderTile(_ ws: Workspace, index: Int) -> some View {
        ProjectTileLabel(workspace: ws, selected: ws.id == selection)
            .modifier(Wiggle(flipped: index.isMultiple(of: 2)))
            .opacity(ws.id == held ? 0 : 1)
            .containerRelativeFrame(.horizontal, count: 3, spacing: 0)
            .gesture(
                DragGesture(minimumDistance: 0, coordinateSpace: .named(Self.content))
                    .onChanged { value in dragged(ws.id, to: value.location.x) }
                    .onEnded { _ in drop() }
            )
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(ws.displayName)
            .accessibilityHint("Use the actions to move it")
            .accessibilityAction(named: "Move left") { step(ws.id, by: -1) }
            .accessibilityAction(named: "Move right") { step(ws.id, by: 1) }
            .id(ws.id)
    }

    /// The finger moved (or a tile was just picked up): follow it, move the held tile to the slot under it, and scroll
    /// when it's near an edge.
    private func dragged(_ id: String, to x: CGFloat) {
        if held == nil {
            held = id
            live = workspaces.map(\.id)
        }
        guard held == id else { return }
        fingerX = x
        settle()
        scrollIfAtEdge()
    }

    /// Puts the held tile in the slot under the finger; the tiles in between slide over.
    private func settle() {
        guard let held, let order = live, tileWidth > 0, let from = order.firstIndex(of: held) else { return }
        let to = min(max(0, Int(fingerX / tileWidth)), order.count - 1)
        guard to != from else { return }
        let moved = ProjectOrder.moving(order, from: from, to: to)
        withAnimation(Motion.standard) {
            live = moved
            keepLeading(from: order, to: moved)
        }
    }

    /// Near an edge, scroll a tile at a time (every 0.45 s) for as long as the tile is held there. The finger hasn't
    /// moved but the row has, so its place in the row moves by a tile too.
    private func scrollIfAtEdge() {
        edgeScroll?.cancel()
        edgeScroll = nil
        guard held != nil, tileWidth > 0 else { return }
        let ids = (live ?? workspaces.map(\.id)) + [Self.addTile]
        guard let start = leading.flatMap({ ids.firstIndex(of: $0) }) ?? (leading == nil ? 0 : nil) else { return }
        let inView = fingerX - CGFloat(start) * tileWidth
        let step = inView > tileWidth * 2.6 ? 1 : inView < tileWidth * 0.4 ? -1 : 0
        let next = start + step
        guard step != 0, next >= 0, next <= ids.count - 3 else { return }
        edgeScroll = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(450))
            guard !Task.isCancelled, held != nil else { return }
            withAnimation(Motion.standard) { leading = ids[next] }
            fingerX += CGFloat(step) * tileWidth
            settle()
            scrollIfAtEdge()
        }
    }

    /// Lets go of the held tile and saves the order.
    private func drop() {
        edgeScroll?.cancel()
        edgeScroll = nil
        guard held != nil else { return }
        withAnimation(Motion.standard) {
            if let live, live != workspaces.map(\.id) { onMove(live) }
            held = nil
            live = nil
        }
    }

    /// VoiceOver's Move left / Move right.
    private func step(_ id: String, by delta: Int) {
        let ids = workspaces.map(\.id)
        guard let from = ids.firstIndex(of: id), ids.indices.contains(from + delta) else { return }
        let order = ProjectOrder.moving(ids, from: from, to: from + delta)
        withAnimation(Motion.standard) {
            onMove(order)
            keepLeading(from: ids, to: order)
        }
    }

    /// After an order change, gives the leading slot to whichever tile now sits in it, so the row doesn't move.
    private func keepLeading(from before: [String], to after: [String]) {
        let before = before + [Self.addTile], after = after + [Self.addTile]
        guard let slot = leading.flatMap({ before.firstIndex(of: $0) }), after.indices.contains(slot) else { return }
        leading = after[slot]
    }

    private func endReordering() {
        withAnimation(Motion.standard) { reordering = false }
    }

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
                // Aqua: the monogram is ink on the tinted ground, hairline-edged: the app has one colour and it means
                // "needs you", so a project's tile carries none of its own (`color(for:)` is kept for callers).
                Theme.surface2
                Text(Self.initials(name))
                    .font(.system(size: size * 0.38, weight: .bold))
                    .tracking(-0.3)
                    .foregroundStyle(Theme.text)
                    .minimumScaleFactor(0.5)
            }
        }
        .frame(width: size, height: size)
        .clipShape(RoundedRectangle(cornerRadius: size * 0.27, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: size * 0.27, style: .continuous).strokeBorder(Theme.line, lineWidth: Theme.hairline))
        // The logo fades in over the monogram once it is fetched.
        .motion(value: image != nil)
        .task(id: imageURL) {
            guard let imageURL else { image = nil; return }
            image = await store.imageData(imageURL).flatMap(UIImage.init(data:))
        }
    }

    /// "shephrd" → "SH", "lumen-app" → "CA", "My Big Project" → "MB".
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
