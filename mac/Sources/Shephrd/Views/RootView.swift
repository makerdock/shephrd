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
            if covered { VersionMismatchOverlay().ignoresSafeArea().transition(.opacity) }
        }
        .animation(.easeOut(duration: 0.15), value: covered)
    }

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
                    .transition(.move(edge: .leading).combined(with: .opacity))
            }
            VStack(spacing: 0) {
                HStack(spacing: 0) {
                    // Collapsed, the traffic lights sit over the header row: it makes room for them, then the toggle.
                    if layout.sidebarCollapsed { CollapsedSidebarControls() }
                    if let idea = store.selectedIdea { IdeaHeader(idea: idea) } else if store.showMachines { OverviewHeader(title: "Machines") } else if store.showOverview { OverviewHeader() } else { TabStripView() }
                    SideChatHeaderSlot()
                }
                if case .offline(let reason) = store.connection { OfflineBanner(reason: reason) }
                else if store.connection == .online, let state = store.state, !state.herdrConnected {
                    HerdrBanner(start: state.herdrStart)
                }
                content
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            .frame(minWidth: 0, maxWidth: .infinity)
            .background(Theme.surface)
            if layout.sideChatOpen {
                // The side chat's slot, now holding the real panel: the selected Workspace's chats (`SideChatPanel`).
                // On the Overview or an idea page it keeps showing the last selected Workspace's.
                SideChatContainer { SideChatPanel() }
                    .transition(.move(edge: .trailing).combined(with: .opacity))
            }
        }
        .background(Theme.canvas)
        // Collapsed: the left edge peeks the sidebar in over the page (its own hover state; the page never relayouts).
        .overlay(alignment: .topLeading) {
            if layout.sidebarCollapsed { SidebarPeek() }
        }
        .ignoresSafeArea()
        .overlay {
            if store.showPalette {
                CommandPalette().transition(.opacity)
            }
        }
        .overlay(alignment: .bottom) { ToastView() }
        .sheet(isPresented: $store.showBooking) { BookMeetingSheet() }
        .sheet(isPresented: $store.showCoverage) { CoverageSheet() }
        .sheet(item: Binding(
            get: { store.subagentsFor.map { IdentifiedString(id: $0) } },
            set: { store.subagentsFor = $0?.id }
        )) { item in SubagentsSheet(orchestratorId: item.id) }
        // The in-app browser for an HTML artifact (rows, chat chips, `shephrd://artifact/<id>`).
        .sheet(item: $store.viewingArtifact) { a in ArtifactViewer(artifact: a, api: store.api).id(a.id) }
        .animation(.easeOut(duration: 0.12), value: store.showPalette)
        // Keyboard focus goes back to the composer after a switch, when a sheet or the palette closes, and when the
        // app becomes active (each one skipped while another field is being typed into; see `requestComposerFocus`).
        .onChange(of: store.selectedWorkspace?.id) { store.requestComposerFocus(force: true, unlessSideChat: true) }
        .onChange(of: store.selectedTab) { store.requestComposerFocus(force: true) }
        .onChange(of: store.showPalette) { if !store.showPalette { store.requestComposerFocus(force: true) } }
        .onChange(of: store.showBooking) { if !store.showBooking { store.requestComposerFocus(force: true) } }
        .onChange(of: store.showCoverage) { if !store.showCoverage { store.requestComposerFocus(force: true) } }
        .modifier(SideChatOpenRouting(store: store, layout: layout))
        .onChange(of: store.viewingArtifact?.id) { if store.viewingArtifact == nil { store.requestComposerFocus(force: true) } }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            store.requestComposerFocus()
        }
    }

    @ViewBuilder private var content: some View {
        // An idea's page (the sidebar's Ideas section) covers the Overview and the selected Workspace.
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
        HStack(spacing: 8) {
            Text(title).font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
                .padding(.bottom, 12)
            OverviewTabPicker().padding(.bottom, 7).padding(.leading, 6)
            WindowDragArea().frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .padding(.leading, 16)
        .padding(.trailing, 12)
        .frame(height: Theme.tabStripHeight, alignment: .bottom)
        .background(Theme.canvas)
        .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
    }
}

/// Shown when there is no state yet (connecting) or herdr has no Workspaces.
struct EmptyFleetView: View {
    @Environment(AppStore.self) private var store
    var body: some View {
        VStack(spacing: 10) {
            if store.connection == .connecting {
                Spinner(size: 18)
                Text("Connecting to Shephrd…").font(Theme.font(14)).foregroundStyle(Theme.text)
            } else if store.state == nil {
                Text("No fleet yet").font(Theme.font(16, .semibold)).foregroundStyle(Theme.textStrong)
                Text(store.isRemote ? "Waiting for \(store.serverName) to answer." : "Start the server to see your herdr workspaces.")
                    .font(Theme.font(13)).foregroundStyle(Theme.text)
            } else {
                Text("No workspaces").font(Theme.font(16, .semibold)).foregroundStyle(Theme.textStrong)
                Text("Open a repo in herdr and it shows up here.").font(Theme.font(13)).foregroundStyle(Theme.text)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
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
                    .padding(.horizontal, 6).padding(.vertical, 2)
                    .background(RoundedRectangle(cornerRadius: 4).fill(Theme.ink3))
                    .textSelection(.enabled)
                Text("in the repo root. Retrying…").font(Theme.font(13)).foregroundStyle(Theme.text)
            }
            Spacer()
            Text(reason).font(Theme.font(11)).foregroundStyle(Theme.textFaint).lineLimit(1).truncationMode(.tail)
                .frame(maxWidth: 280, alignment: .trailing)
            // A moved box (new address) or a reinstalled one (new certificate) needs a new code as much as a dead token.
            if store.isRemote {
                Button("Re-pair…") { showRepair = true }
                    .controlSize(.small)
                    .disabled(store.demo)
                    .help("Pair \(store.serverName) again with a new code; its Workspaces and windows stay")
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 9)
        .background(Theme.warning.opacity(0.08))
        .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
        .sheet(isPresented: $showRepair) { PairServerSheet(replacing: store.server) }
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
                ProgressView().controlSize(.small)
                Text("Starting herdr…").font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
            } else {
                Circle().fill(Theme.warning).frame(width: 7, height: 7)
                Text("herdr isn't running").font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
                Text(start?.message ?? "Waiting for it to come back…").font(Theme.font(13)).foregroundStyle(Theme.text)
                    .lineLimit(1).truncationMode(.tail)
            }
            Spacer()
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 9)
        .background((starting ? Theme.textFaint : Theme.warning).opacity(0.08))
        .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
    }
}

struct ToastView: View {
    @Environment(AppStore.self) private var store
    var body: some View {
        if let toast = store.toast {
            Text(toast)
                .font(Theme.font(13))
                .foregroundStyle(Theme.textStrong)
                .padding(.horizontal, 14).padding(.vertical, 9)
                .background(RoundedRectangle(cornerRadius: Theme.radiusMd).fill(Theme.raised))
                .overlay(RoundedRectangle(cornerRadius: Theme.radiusMd).strokeBorder(Theme.line))
                .padding(.bottom, 24)
                .task(id: toast) {
                    try? await Task.sleep(nanoseconds: 3_500_000_000)
                    if store.toast == toast { store.toast = nil }
                }
                .onTapGesture { store.toast = nil }
        }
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
