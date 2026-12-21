import AppKit
import SwiftUI

/// The window: sidebar on the left; tab strip, offline banner and the selected tab on the right.
/// Overlays the ⌘K palette and toasts; presents the booking and Subagents sheets.
///
/// The floating shell (`LayoutPrefs`, `Views/Shell/ShellChrome.swift`): the page fills the window between two inset
/// panels, the sidebar on the left (⌃⌘S collapses it; collapsed, the left edge peeks it in over the page) and the side
/// chat on the right (⌘\, drag its leading edge to resize). Either one opening or closing reflows the page, animated.
struct RootView: View {
    @Environment(AppStore.self) private var store
    @Environment(LayoutPrefs.self) private var layout
    /// Off-screen renders of the setup screen only (`SetupSnapshot`).
    var setupInstabox: InstaboxStatus?
    var setupEntered = false

    /// Nothing of the app shows until the server has GitHub and a harness (`SetupStore.swift`).
    var body: some View {
        let covered = store.mismatchCovers
        Group {
            switch store.setupScreen {
            case .open: shell.transition(.opacity)
            case .blocked: SetupView(instabox: setupInstabox, entered: setupEntered).ignoresSafeArea().transition(.opacity)
            case .checking: SetupCheckingView().ignoresSafeArea()
            }
        }
        .disabled(covered)
        .accessibilityHidden(covered)
        // The server or this app is too old for the other (`VersionMismatch.swift`).
        .overlay {
            if covered { VersionMismatchOverlay().ignoresSafeArea().motionTransition(Motion.overlay) }
        }
        .motion(Motion.standard, value: covered)
        // Setup opening into the app (and back): the screens cross over.
        .motion(Motion.page, value: store.setupScreen)
    }

    /// The banner under the header row: the server updating or restarting, offline, or the server is up and herdr is
    /// not. Nil when all is well.
    private var bannerKey: String? {
        if let notice = store.serverNotice { return notice == .restarting ? "restarting" : "updating" }
        if case .offline = store.connection { return "offline" }
        if store.connection == .online, let state = store.state, !state.herdrConnected { return "herdr" }
        return nil
    }

    /// Which header the row shows; its change is a page change, so the headers cross over with the pages.
    private var headerKey: String {
        if let idea = store.selectedIdea { return "idea:\(idea.id)" }
        if store.showMachines { return "machines" }
        return store.showOverview ? "overview" : "tabs"
    }

    /// The side chat's panel is shown unless a reader covers it, or the Overview's Supervisor page (the same chat) is open.
    private var sideChatShown: Bool { layout.sideChatOpen && !store.readerOpen && !store.supervisorPageShowing && !(chatSqueezed && store.viewingFigma != nil) }

    /// The chat sits left of the page while the Figma design view is open (the mockup: chat, file panel, tabs and canvas), right everywhere else.
    private var chatSide: ChatSide { store.viewingFigma != nil ? .leading : .trailing }

    /// The collapsed sidebar's controls (traffic lights, toggle) follow the window's left edge: over the chat when it sits there.
    private var controlsAboveChat: Bool { layout.sidebarCollapsed && sideChatShown && chatSide == .leading }

    /// The design view's page needs room (its file panel and a canvas). Narrower than that (and only while it is open), the chat collapses (the preference is
    /// untouched, it comes back when the window grows). Other pages keep their old behavior.
    @State private var chatSqueezed = false
    private static let squeezeFloor = ChatSlotMetrics.chatLowerBound + ChatSlotMetrics.designPageFloor

    @ViewBuilder private var shell: some View {
        let _ = RenderProbe.hit("root")
        @Bindable var store = store
        HStack(spacing: 0) {
            if !layout.sidebarCollapsed {
                // The traffic lights sit in the panel's top strip (SidebarView), which drags the window.
                SidebarView()
                    .frame(width: Theme.sidebarWidth)
                    .frame(maxHeight: .infinity)
                    .floatingPanel()
                    .padding(Theme.panelInset)
                    .motionTransition(Motion.panel(.leading))
            }
            ChatSlotLayout(side: chatSide, pageIdeal: store.viewingFigma != nil ? ChatSlotMetrics.designPageIdeal : 0) {
            VStack(spacing: 0) {
                HStack(spacing: 0) {
                    // Collapsed, the traffic lights sit over the header row: it makes room for them, then the toggle.
                    if layout.sidebarCollapsed && !controlsAboveChat { CollapsedSidebarControls().transition(.opacity) }
                    // The header of the page shown; a different header fades up with its page.
                    ZStack {
                        if let idea = store.selectedIdea { IdeaHeader(idea: idea) } else if store.showMachines { OverviewHeader(title: "Machines") } else if store.showOverview { OverviewHeader() } else { TabStripView() }
                    }
                    .modifier(PageSwap(route: headerKey))
                    SideChatHeaderSlot()
                }
                // The banners slide in under the header and out again (`Motion.item`); the page below moves with them.
                // The server said why it is away (or busy) before the offline banner gets to say "unreachable".
                if let notice = store.serverNotice { ServerNoticeBanner(notice: notice, name: store.serverName).motionTransition(Motion.item) }
                else if case .offline(let reason) = store.connection { OfflineBanner(reason: reason).motionTransition(Motion.item) }
                else if store.connection == .online, let state = store.state, !state.herdrConnected {
                    HerdrBanner(start: state.herdrStart).motionTransition(Motion.item)
                }
                // Page motion (Aqua redesign): the pages are keyed on `ShellRoute`, what the store's selection shows.
                // Whatever the swap, the page now shown fades up (`PageSwap`: the entrance of `Motion.pageSwap` under
                // `Motion.page`). A page that stays the same view (another Workspace or tab of the same kind) is not
                // rebuilt for it: its composer, draft and columns stay; only the transcript is keyed by pane (`ChatView`).
                ZStack {
                    // Under the reader the page stays mounted (chat scroll, tab, draft) but can't be reached.
                    content
                        .allowsHitTesting(!store.readerOpen && store.viewingFigma == nil)
                        .accessibilityHidden(store.readerOpen || store.viewingFigma != nil)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .modifier(PageSwap(route: ShellRoute.of(store)))
                // The artifact reader and the PR viewer: full size over the page area, under the tab strip. Not sheets.
                .overlay {
                    if let a = store.viewingArtifact {
                        ArtifactViewer(artifact: a, api: store.api, onClose: { store.viewingArtifact = nil })
                            .id(a.id)
                            .motionTransition(Motion.overlay)
                    } else if let pr = store.viewingPR {
                        PullRequestViewer(ref: pr, api: store.api, demo: store.demo, draft: store.prDrafts[pr.url],
                                          saveDraft: { store.prDrafts[pr.url] = $0 }, onClose: { store.viewingPR = nil })
                            .id(pr.id)
                            .motionTransition(Motion.overlay)
                    }
                }
                .motion(Motion.standard, value: store.viewingArtifact?.id)
                .motion(Motion.standard, value: store.viewingPR?.id)
                .modifier(CanvasReaderOverlay(store: store))
                .modifier(FigmaDesignOverlay(store: store))
            }
            .frame(minWidth: 0, maxWidth: .infinity)
            .background(Theme.surface)
            .motion(Motion.standard, value: bannerKey)
            // A reader (artifact or PR) covers the side chat too; the preference is untouched, so it comes back on close.
            if sideChatShown {
                // The side chat's slot, now holding the real panel: the selected Workspace's chats (`SideChatPanel`).
                // On the Overview or an idea page it keeps showing the last selected Workspace's.
                // One instance: `ChatSlotLayout` gives it the leading or the trailing edge, so moving sides keeps its state.
                VStack(spacing: 0) {
                    // Collapsed sidebar, chat on the window's left edge: the traffic lights and the sidebar toggle sit over the chat's column.
                    if controlsAboveChat {
                        HStack(spacing: 0) { CollapsedSidebarControls(); Spacer(minLength: 0) }.frame(height: Theme.tabStripHeight)
                    }
                    SideChatContainer(side: chatSide) { SideChatPanel() }
                }
                .motionTransition(Motion.panel(chatSide == .leading ? .leading : .trailing))
            }
            }
            .onGeometryChange(for: Bool.self) { $0.size.width < Self.squeezeFloor } action: { chatSqueezed = $0 }
        }
        .background(Theme.canvas)
        // The panels open and close at the pace of a page (`Motion.page`), whatever animation asked for it.
        .motion(Motion.page, value: layout.sidebarCollapsed)
        .motion(Motion.page, value: sideChatShown)
        .motion(Motion.page, value: chatSide)
        // Collapsed: the left edge peeks the sidebar in over the page (its own hover state; the page never relayouts).
        .overlay(alignment: .topLeading) {
            if layout.sidebarCollapsed { SidebarPeek() }
        }
        .ignoresSafeArea()
        .overlay {
            if store.showPalette {
                // The whole layer fades (scrim and sheet); the sheet also settles from slightly small, inside it.
                CommandPalette().transition(.opacity)
            }
        }
        .overlay(alignment: .bottom) { ToastView() }
        .sheet(isPresented: $store.showBooking) { BookMeetingSheet() }
        .sheet(isPresented: $store.showShortcuts) { ShortcutsHelpSheet() }
        .sheet(isPresented: $store.showCoverage) { CoverageSheet() }
        .sheet(item: Binding(
            get: { store.subagentsFor.map { IdentifiedString(id: $0) } },
            set: { store.subagentsFor = $0?.id }
        )) { item in SubagentsSheet(orchestratorId: item.id) }
        // Picking another page (tab, Workspace, Overview, idea) leaves the artifact reader and the PR viewer (shown over the page area above).
        // The PR viewer's unsent review stays in `store.prDrafts`.
        // Not when only the tab's presence changed ("…?" on or off): a Session the viewer's own write reopened, or one a
        // merge closed, is still the same page.
        .onChange(of: ShellRoute.of(store)) { old, new in
            guard !ShellRoute.samePage(old, new) else { return }
            store.viewingArtifact = nil
            store.viewingPR = nil
        }
        .motion(Motion.standard, value: store.showPalette)
        // Keyboard focus goes back to the composer after a switch, when a sheet or the palette closes, and when the
        // app becomes active (each one skipped while another field is being typed into; see `requestComposerFocus`).
        .onChange(of: store.selectedWorkspace?.id) { store.requestComposerFocus(force: true, unlessSideChat: true) }
        .onChange(of: store.selectedTab) { store.requestComposerFocus(force: true) }
        .onChange(of: store.showPalette) { if !store.showPalette { store.requestComposerFocus(force: true) } }
        .onChange(of: store.showBooking) { if !store.showBooking { store.requestComposerFocus(force: true) } }
        .onChange(of: store.showCoverage) { if !store.showCoverage { store.requestComposerFocus(force: true) } }
        .modifier(SideChatOpenRouting(store: store, layout: layout))
        .onChange(of: store.viewingArtifact?.id) { if !store.readerOpen { store.requestComposerFocus(force: true) } }
        .onChange(of: store.viewingPR?.id) { if !store.readerOpen { store.requestComposerFocus(force: true) } }
        .modifier(CanvasReaderRouting(store: store))
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            store.requestComposerFocus()
        }
    }

    @ViewBuilder private var content: some View {
        // An idea's page (the sidebar's Ideas section) covers the Overview and the selected Workspace.
        // `ShellRoute.of` names what this picks; keep the two in step. The swap itself is `PageSwap`, on the container.
        if let idea = store.selectedIdea {
            IdeaView(idea: idea).id(idea.id)
        } else if store.showMachines {
            MachinesPage()
        } else if store.showOverview && store.state != nil {
            OverviewPage()
        } else if let ws = store.selectedWorkspace {
            switch store.selectedTab {
            case .workspaceAgent:
                WorkspaceAgentView(workspace: ws)
            case .project(let id):
                if let o = ws.orchestrators.first(where: { $0.id == id }) {
                    ProjectView(workspace: ws, orchestrator: o)
                } else {
                    WorkspaceAgentView(workspace: ws)
                }
            case .terminal(let id):
                if let session = store.terminalSessions[id] {
                    TerminalScreen(session: session).id(id)
                } else {
                    WorkspaceAgentView(workspace: ws)
                }
            case .closed(let id):
                if let c = store.closedSession(id) {
                    ClosedSessionView(workspace: ws, closed: c)
                } else {
                    WorkspaceAgentView(workspace: ws)
                }
            }
        } else {
            EmptyFleetView()
        }
    }
}

struct IdentifiedString: Identifiable { var id: String }

/// The design view's width budget for `ChatSlotLayout` (points). Order when the window narrows: the chat narrows to its lower bound,
/// then the file panel narrows (its own minimum, `FigmaFilePanel`), then the chat collapses.
enum ChatSlotMetrics {
    /// The chat's slot at its narrowest: the width range's lower bound plus the inset on both sides.
    static let chatLowerBound = LayoutPrefs.sideChatRange.lowerBound + 2 * Theme.panelInset
    /// The page with its file panel at full width (`FigmaFilePanel.width`) and a usable canvas.
    static let designPageIdeal = FigmaFilePanel.width + 1 + canvasFloor
    /// The page with the file panel at its minimum: below this the chat collapses.
    static let designPageFloor = FigmaFilePanel.minWidth + 1 + canvasFloor
    static let canvasFloor: CGFloat = 360
}

/// "Open in side chat" anywhere (`AppStore.openInSideChat(paneId:)`): the store mounted the pane, the window opens the
/// panel. Also the Subagents sheet's focus hand-back, which skips the main composer when the sheet closed for that.
private struct SideChatOpenRouting: ViewModifier {
    var store: AppStore
    var layout: LayoutPrefs

    func body(content: Content) -> some View {
        content
            .onChange(of: store.sideChat.openRequest) { layout.showSideChat() }
            // Closed by "Open in side chat" on a Worker row: the side panel's composer takes focus instead.
            .onChange(of: store.subagentsFor) { if store.subagentsFor == nil { store.requestComposerFocus(force: true, unlessSideChat: true) } }
    }
}

/// The Overview page's chrome, in place of the tab strip: its title, draggable like the strip.
struct OverviewHeader: View {
    /// "Machines" on the Machines page, which shares the header.
    var title = "Overview"

    var body: some View {
        // Aqua redesign: on paper like the tab strip (it was the canvas tint), everything centred on the row.
        HStack(spacing: 8) {
            Text(title).font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
            OverviewTabPicker().padding(.leading, 6)
            WindowDragArea().frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .padding(.leading, 24)
        .padding(.trailing, 12)
        .frame(height: Theme.tabStripHeight)
        .background(Theme.surface)
        .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
    }
}

/// Shown when there is no state yet (connecting) or herdr has no Workspaces.
/// Aqua redesign: a page title in the set's large tight type over one line, at the page's leading edge like every
/// other page's head; the three states cross over (`Motion.item`).
///
/// Onboarding pass: with the server up and no Workspace, this is first run's last step ("First repo"), so it says what
/// a Workspace is and offers the one button that makes one (`AddWorkspaceSheet`, the sidebar's own sheet).
struct EmptyFleetView: View {
    @Environment(AppStore.self) private var store
    @State private var showAddWorkspace = false
    var body: some View {
        let state = store.connection == .connecting ? 0 : store.state == nil ? 1 : 2
        VStack(alignment: .leading, spacing: 14) {
            if state == 0 {
                title("Connecting").motionTransition(Motion.item)
                HStack(spacing: 10) {
                    Spinner(size: 14)
                    Text("Connecting to Shephrd…").font(Theme.font(15)).foregroundStyle(Theme.text)
                }
                .motionTransition(Motion.item)
            } else if state == 1 {
                title("No fleet yet").motionTransition(Motion.item)
                Text(store.isRemote ? "Waiting for \(store.serverName) to answer." : "Start the server to see your herdr workspaces.")
                    .font(Theme.font(15)).foregroundStyle(Theme.text)
                    .motionTransition(Motion.item)
            } else {
                // (Was "No workspaces" over "Open a repo in herdr and it shows up here.")
                title("Bring in your first repo").motionTransition(Motion.item)
                Text("A Workspace is one repo and the agent that runs it. Pick a repo, its agent starts on its own, and you hand it the first task.")
                    .font(Theme.font(15)).foregroundStyle(Theme.text).lineSpacing(3)
                    .frame(maxWidth: 520, alignment: .leading)
                    .fixedSize(horizontal: false, vertical: true)
                    .motionTransition(Motion.item)
                HStack(spacing: 14) {
                    Button("Add a workspace…") { showAddWorkspace = true }
                        .buttonStyle(FolioButtonStyle(kind: .ink, height: 34))
                        .keyboardShortcut(.defaultAction)
                    Text("A repo opened in herdr shows up here too.").font(Theme.font(13)).foregroundStyle(Theme.textFaint)
                }
                .padding(.top, 8)
                .motionTransition(Motion.item)
            }
        }
        .sheet(isPresented: $showAddWorkspace) { AddWorkspaceSheet() }
        .padding(.horizontal, 40).padding(.top, 34)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .motion(value: state)
    }

    private func title(_ text: String) -> some View {
        Text(text).font(Theme.font(56, .bold)).tracking(-3).foregroundStyle(Theme.textStrong)
            .lineLimit(1).minimumScaleFactor(0.6)
            .accessibilityAddTraits(.isHeader)
    }
}

/// A banner's ground (the mock's `.note`): the tinted `canvas` strip under the header row, over a hairline. The state
/// is said by the small dot and the words, not by a coloured fill.
private struct BannerStrip: ViewModifier {
    func body(content: Content) -> some View {
        content
            .padding(.horizontal, 24)
            .padding(.vertical, 10)
            .background(Theme.canvas)
            .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
    }
}

/// "Server offline" with the command that starts it; for a remote server, that the box is unreachable (it can't be
/// started from here) or refused this Mac's token (expired or revoked), with "Re-pair…": the pair sheet bound to this
/// server (`PairServerSheet(replacing:)`), which keeps the connection and swaps its address, certificate and token.
struct OfflineBanner: View {
    @Environment(AppStore.self) private var store
    var reason: String
    @State private var showRepair = false

    var body: some View {
        HStack(spacing: 10) {
            Circle().fill(Theme.warning).frame(width: 7, height: 7)
            if store.isRemote && store.server.needsRepair {
                Text(store.server.isExpired() ? "\(store.serverName)'s pairing expired" : "\(store.serverName) refused this Mac")
                    .font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
                Text("Re-pair it with a new code from the server.").font(Theme.font(13)).foregroundStyle(Theme.text)
            } else if store.isRemote {
                Text("\(store.serverName) is unreachable").font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
                Text("Check that the box is up and this Mac is on its Tailscale network. Retrying…").font(Theme.font(13)).foregroundStyle(Theme.text)
                    .lineLimit(1).truncationMode(.tail)
            } else {
                Text("Server offline").font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
                Text("Start it with").font(Theme.font(13)).foregroundStyle(Theme.text)
                Text("npm run dev").font(Theme.mono(12, .medium)).foregroundStyle(Theme.textStrong)
                    .padding(.horizontal, 6).padding(.vertical, 1)
                    .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).strokeBorder(Theme.line))
                    .textSelection(.enabled)
                Text("in the repo root. Retrying…").font(Theme.font(13)).foregroundStyle(Theme.text)
            }
            Spacer()
            Text(reason).font(Theme.mono(11)).foregroundStyle(Theme.textFaint).lineLimit(1).truncationMode(.tail)
                .frame(maxWidth: 280, alignment: .trailing)
            // A moved box (new address) or a reinstalled one (new certificate) needs a new code as much as a dead token.
            if store.isRemote {
                Button("Re-pair…") { showRepair = true }
                    .buttonStyle(QuietButtonStyle(size: 12, horizontal: 11, vertical: 4))
                    .disabled(store.demo)
                    .help("Pair \(store.serverName) again with a new code; its Workspaces and windows stay")
            }
        }
        .modifier(BannerStrip())
        .sheet(isPresented: $showRepair) { PairServerSheet(replacing: store.server) }
    }
}

/// The server is updating itself or restarting (`ServerNotice`, from its `server-lifecycle` events and
/// `UpdateStatus.running`): a spinner and what it is doing, in place of "unreachable" for an absence it announced.
struct ServerNoticeBanner: View {
    var notice: ServerNotice
    var name: String

    var body: some View {
        HStack(spacing: 10) {
            Spinner(size: 12)
            switch notice {
            case .updating(let step):
                Text("Updating \(name)").font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
                Text("\(step.map { "\($0). " } ?? "")It restarts when this is done, and is away for a few seconds.")
                    .font(Theme.font(13)).foregroundStyle(Theme.text).lineLimit(1).truncationMode(.tail)
            case .restarting:
                Text("\(name) is restarting").font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
                Text("It will be back in a few seconds. Reconnecting…").font(Theme.font(13)).foregroundStyle(Theme.text)
                    .lineLimit(1).truncationMode(.tail)
            }
            Spacer()
        }
        .modifier(BannerStrip())
        .motion(value: notice)
        .accessibilityElement(children: .combine)
    }
}

/// The server is up but herdr isn't answering: "Starting herdr…" while the server starts it
/// (server/src/herdr/autostart.ts), else that herdr isn't running and why. Gone once herdr answers.
struct HerdrBanner: View {
    var start: HerdrStart?
    var body: some View {
        let starting = start?.state == "starting"
        HStack(spacing: 10) {
            if starting {
                Spinner(size: 12).motionTransition(Motion.item)
                Text("Starting herdr…").font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
                    .motionTransition(Motion.item)
            } else {
                Circle().fill(Theme.warning).frame(width: 7, height: 7).motionTransition(Motion.item)
                Text("herdr isn't running").font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
                    .motionTransition(Motion.item)
                Text(start?.message ?? "Waiting for it to come back…").font(Theme.font(13)).foregroundStyle(Theme.text)
                    .lineLimit(1).truncationMode(.tail)
                    .motionTransition(Motion.item)
            }
            Spacer()
        }
        .modifier(BannerStrip())
        .motion(value: starting)
    }
}

/// Aqua redesign: an ink capsule with paper text near the window's bottom edge; it settles in and fades out
/// (`Motion.overlay`), and a new message while one shows crosses over.
struct ToastView: View {
    @Environment(AppStore.self) private var store
    var body: some View {
        ZStack {
            if let toast = store.toast {
                Text(toast)
                    .font(Theme.font(13, .medium))
                    .foregroundStyle(Theme.onInk)
                    .lineLimit(3)
                    .padding(.horizontal, 16).padding(.vertical, 9)
                    .background(RoundedRectangle(cornerRadius: 18, style: .continuous).fill(Theme.ink))
                    .padding(.horizontal, 40)
                    .padding(.bottom, 24)
                    .task(id: toast) {
                        try? await Task.sleep(nanoseconds: 3_500_000_000)
                        if store.toast == toast { store.toast = nil }
                    }
                    .onTapGesture { store.toast = nil }
                    .id(toast)
                    .motionTransition(Motion.overlay)
            }
        }
        .motion(Motion.standard, value: store.toast)
    }
}

/// Drag the window from an empty part of the chrome (the title bar is hidden).
struct WindowDragArea: NSViewRepresentable {
    final class DragView: NSView {
        override func mouseDown(with event: NSEvent) { window?.performDrag(with: event) }
        override var mouseDownCanMoveWindow: Bool { true }
    }
    func makeNSView(context: Context) -> NSView { DragView() }
    func updateNSView(_ nsView: NSView, context: Context) {}
}
