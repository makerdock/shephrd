import AppKit
import SwiftUI

// The floating shell's chrome (`RootView`): the inset panel look, the sidebar's hover-peek, the resizable right panel and
// the toolbar toggles. Hover and drag state live in these small views, never in `RootView`, so a hover or a drag tick
// re-evaluates only the chrome and not the page between the panels.

/// Forces the collapsed sidebar's hover-peek open (the `--render-floating-shell` render only; nothing to hover there).
private struct ShellPeekOpenKey: EnvironmentKey { static let defaultValue = false }

/// Forces a side chat resize in progress at this width (tests only: nothing drags there).
private struct ShellSideChatDragWidthKey: EnvironmentKey { static let defaultValue: CGFloat? = nil }

extension EnvironmentValues {
    var shellPeekOpen: Bool {
        get { self[ShellPeekOpenKey.self] }
        set { self[ShellPeekOpenKey.self] = newValue }
    }
    var shellSideChatDragWidth: CGFloat? {
        get { self[ShellSideChatDragWidthKey.self] }
        set { self[ShellSideChatDragWidthKey.self] = newValue }
    }
}

extension View {
    /// An inset panel floating over the window: rounded, a hairline edge, a soft shadow (deeper when it floats over
    /// the page, as the peeked sidebar does).
    ///
    /// Aqua redesign: a docked panel is flat. It has the tinted `chrome` ground and no edge or shadow, so the sidebar
    /// reads as the mock's tinted column beside the paper page. Only a panel that floats over the page (the peeked
    /// sidebar, a Needs-you bar over a narrow page) keeps a hairline and a shadow, because it really is above the page.
    func floatingPanel(overPage: Bool = false) -> some View {
        let shape = RoundedRectangle(cornerRadius: Theme.radiusWindow, style: .continuous)
        return self
            .background(shape.fill(Theme.chrome))
            .clipShape(shape)
            .overlay(shape.strokeBorder(overPage ? Theme.line : .clear))
            .shadow(color: Color(hex: 0x000000, opacity: overPage ? 0.28 : 0), radius: overPage ? 22 : 0, x: overPage ? 6 : 0, y: 0)
    }
}

/// A square chrome button for the shell: the sidebar and side chat toggles.
struct ShellToggleButton: View {
    var systemImage: String
    var on: Bool
    var help: String
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: systemImage).font(.system(size: 13))
        }
        // Aqua redesign: a ghost button (no outline; a tint under the pointer), ink while its panel is open.
        .buttonStyle(QuietButtonStyle(fill: .clear, foreground: on ? Theme.textStrong : Theme.text,
                                      horizontal: 7, vertical: 5))
        .focusEffectDisabled()
        .help(help)
        .accessibilityLabel(help)
    }
}

/// The sidebar's toggle (in its top strip when docked, in the header row when collapsed).
struct SidebarToggleButton: View {
    @Environment(LayoutPrefs.self) private var layout
    var body: some View {
        ShellToggleButton(systemImage: "sidebar.left", on: !layout.sidebarCollapsed,
                          help: "\(layout.sidebarCollapsed ? "Show" : "Hide") Sidebar (\(ShortcutCatalog.for(.toggleSidebar).label))") { layout.toggleSidebar() }
    }
}

/// The side chat's toggle, at the trailing end of the header row.
struct SideChatToggleButton: View {
    @Environment(LayoutPrefs.self) private var layout
    var body: some View {
        ShellToggleButton(systemImage: "text.bubble", on: layout.sideChatOpen,
                          help: "\(layout.sideChatOpen ? "Hide" : "Show") Side Chat (\(ShortcutCatalog.for(.toggleSideChat).label))") { layout.toggleSideChat() }
    }
}

/// The header row's leading slot while the sidebar is collapsed: room for the traffic lights (it drags the window),
/// then the sidebar toggle. Matches the headers' look (canvas, bottom hairline).
/// Aqua redesign: the headers sit on paper (`Theme.surface`) now, over the same hairline.
struct CollapsedSidebarControls: View {
    var body: some View {
        HStack(alignment: .bottom, spacing: 0) {
            WindowDragArea().frame(width: Theme.trafficLightsWidth).frame(maxHeight: .infinity)
            SidebarToggleButton().padding(.bottom, 8)
        }
        .padding(.trailing, 4)
        .frame(height: Theme.tabStripHeight)
        .background(Theme.surface)
        .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
    }
}

/// The header row's trailing slot: the side chat toggle, styled like the header it ends.
struct SideChatHeaderSlot: View {
    var body: some View {
        SideChatToggleButton()
            .padding(.trailing, 12)
            .padding(.bottom, 8)
            .frame(height: Theme.tabStripHeight, alignment: .bottom)
            .background(Theme.surface)
            .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
    }
}

/// The collapsed sidebar's hover-peek: a thin hot zone on the window's leading edge (below the header row, so reaching
/// for the traffic lights doesn't open it) slides the sidebar in as an overlay over the page — the page's frame never
/// changes. Leaving the panel hides it after a short delay, so the move from the edge into the panel doesn't flicker.
struct SidebarPeek: View {
    @Environment(\.shellPeekOpen) private var forcedOpen
    @State private var peeking = false
    @State private var hide: Task<Void, Never>?

    static let hideDelay: Duration = .milliseconds(280)

    var body: some View {
        ZStack(alignment: .topLeading) {
            Color.clear
                .frame(width: Theme.peekHotZone)
                .frame(maxHeight: .infinity)
                .contentShape(Rectangle())
                .padding(.top, Theme.tabStripHeight)
                .onHover { inside in inside ? show() : scheduleHide() }
            if peeking || forcedOpen {
                SidebarView()
                    .frame(width: Theme.sidebarWidth)
                    .frame(maxHeight: .infinity)
                    .floatingPanel(overPage: true)
                    .padding(Theme.panelInset)
                    .onHover { inside in inside ? show() : scheduleHide() }
                    .motionTransition(Motion.panel(.leading))
            }
        }
        .frame(maxHeight: .infinity, alignment: .topLeading)
        .onDisappear { hide?.cancel() }
    }

    private func show() {
        hide?.cancel()
        hide = nil
        guard !peeking else { return }
        withAnimation(Motion.standard) { peeking = true }
    }

    private func scheduleHide() {
        hide?.cancel()
        hide = Task { @MainActor in
            try? await Task.sleep(for: Self.hideDelay)
            guard !Task.isCancelled else { return }
            withAnimation(Motion.standard) { peeking = false }
        }
    }
}

/// The side chat's panel: an inset floating panel hosting `content`, resizable from its inner edge (the one facing the page)
/// within `LayoutPrefs.sideChatRange`. `side` is the edge of the page it sits on; each side keeps its own width. The width
/// follows the drag locally and is written to `LayoutPrefs` once, when it ends.
///
/// While a drag is in progress the panel's slot keeps the committed width and the panel grows past its inner edge,
/// over the page (or pulls back from it), so the page between the panels keeps its size and is not re-laid out on
/// every tick: its pages size themselves with `GeometryReader`s, and a new width there re-evaluates every row. The page
/// reflows once, when the drag ends (`SideChatMountTests` counts it).
///
/// The slot is flexible between the range's lower bound and the committed width: `ChatSlotLayout` offers it less than
/// the committed width in a narrow window, and the panel narrows with it.
struct SideChatContainer<Content: View>: View {
    @Environment(LayoutPrefs.self) private var layout
    @Environment(\.shellSideChatDragWidth) private var forcedDragWidth
    @State private var dragWidth: CGFloat?
    var side: ChatSide = .trailing
    @ViewBuilder var content: Content

    var body: some View {
        let committed = layout.sideChatWidth(on: side)
        let width = dragWidth ?? forcedDragWidth ?? committed
        let dragging = dragWidth != nil || forcedDragWidth != nil
        let lower = LayoutPrefs.sideChatRange.lowerBound
        let trailing = side == .trailing
        content
            // Resting: flexible down to the lower bound. Mid-drag: fixed at the dragged width.
            .frame(minWidth: dragging ? width : lower, idealWidth: width, maxWidth: width)
            .frame(maxHeight: .infinity)
            .floatingPanel()
            .overlay(alignment: trailing ? .leading : .trailing) {
                PanelResizeHandle(current: width, dragWidth: $dragWidth, widensLeftward: trailing) { layout.setSideChatWidth($0, on: side) }
                    .offset(x: (Theme.panelInset / 2 + 1) * (trailing ? -1 : 1))
            }
            // The slot the page sees: the committed width; mid-drag the panel overhangs it toward the page.
            .frame(minWidth: lower, idealWidth: committed, maxWidth: committed, alignment: trailing ? .trailing : .leading)
            .padding(Theme.panelInset)
    }
}

/// Places the page and, when there is one, the side chat beside it: the chat on `side`, the page taking the rest. One layout
/// for both sides, so moving the chat is a different position for the same view (peek, drafts and chips stay), not a second view.
///
/// Narrowing, in order, when the width is short: the chat gives up width down to its lower bound; only then does the page get
/// less than `pageIdeal` (the Figma file panel narrows inside it). The collapse of the chat itself is decided by the caller
/// (`RootView`), which knows when even that is not enough.
struct ChatSlotLayout: Layout {
    var side: ChatSide
    /// The page's preferred width; the chat narrows before the page gets less than this. 0: the page takes what the chat leaves.
    var pageIdeal: CGFloat = 0

    private func split(_ total: CGFloat, _ chat: LayoutSubview) -> (chat: CGFloat, page: CGFloat) {
        let ideal = chat.sizeThatFits(.unspecified).width
        let lower = chat.sizeThatFits(ProposedViewSize(width: 0, height: nil)).width
        let w = min(ideal, max(lower, total - pageIdeal))
        return (w, max(0, total - w))
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        CGSize(width: proposal.width ?? 0, height: proposal.height ?? 0)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard let page = subviews.first else { return }
        guard subviews.count > 1 else {
            page.place(at: bounds.origin, proposal: ProposedViewSize(width: bounds.width, height: bounds.height))
            return
        }
        let chat = subviews[1]
        let (chatW, pageW) = split(bounds.width, chat)
        let chatX = side == .leading ? bounds.minX : bounds.maxX - chatW
        let pageX = side == .leading ? bounds.minX + chatW : bounds.minX
        chat.place(at: CGPoint(x: chatX, y: bounds.minY), proposal: ProposedViewSize(width: chatW, height: bounds.height))
        page.place(at: CGPoint(x: pageX, y: bounds.minY), proposal: ProposedViewSize(width: pageW, height: bounds.height))
    }
}

/// The side chat's grab area on its inner edge (in the gap beside it): drag to resize, double-click to reset.
/// A 2 pt accent line shows while hovered or dragged.
struct PanelResizeHandle: View {
    var current: CGFloat
    @Binding var dragWidth: CGFloat?
    /// The panel is on the right: dragging left widens it. On the left it is the other way round.
    var widensLeftward = true
    var commit: (CGFloat) -> Void
    @State private var dragStart: CGFloat?
    @State private var hovering = false

    var body: some View {
        Color.clear
            .frame(width: Theme.panelInset + 2)
            .frame(maxHeight: .infinity)
            .contentShape(Rectangle())
            .overlay {
                Capsule().fill(Theme.ink).frame(width: 2).padding(.vertical, 24)
                    .opacity(hovering || dragStart != nil ? 1 : 0)
                    .motion(Motion.quick, value: hovering || dragStart != nil)
            }
            .onHover { inside in
                guard inside != hovering else { return }
                hovering = inside
                if inside { NSCursor.resizeLeftRight.push() } else if dragStart == nil { NSCursor.pop() }
            }
            .gesture(
                DragGesture(minimumDistance: 1, coordinateSpace: .global)
                    .onChanged { value in
                        let start = dragStart ?? current
                        if dragStart == nil { dragStart = start }
                        dragWidth = LayoutPrefs.clampWidth(start + (widensLeftward ? -value.translation.width : value.translation.width))
                    }
                    .onEnded { _ in
                        if let w = dragWidth { commit(w) }
                        dragWidth = nil
                        dragStart = nil
                        if !hovering { NSCursor.pop() }
                    }
            )
            .simultaneousGesture(TapGesture(count: 2).onEnded { commit(LayoutPrefs.defaultSideChatWidth) })
            .help("Drag to resize · double-click to reset")
    }
}
