import SwiftUI

/// What the page area of the window shows, derived from the store's selection exactly as `RootView.content` picks it
/// (Aqua redesign). It is the identity page motion is keyed on: a Workspace, a tab, the Overview, an idea, Machines, a
/// closed Session, a terminal, and so every redirect that changes one of them (`AppStore.open(url)`, a notification
/// click, a chip opening a tab, ⌘K).
enum ShellRoute {
    /// The route as a string: "idea:<id>", "machines", "overview", "<workspace>/agent", "<workspace>/project:<id>",
    /// "<workspace>/terminal:<id>", "<workspace>/closed:<id>", "empty". A tab whose Project, terminal or closed
    /// Session isn't there (yet) shows the Workspace agent, and says so with a trailing "?", so the page that arrives
    /// when it does is a swap too.
    @MainActor static func of(_ store: AppStore) -> String {
        if let idea = store.selectedIdea { return "idea:\(idea.id)" }
        if store.showMachines { return "machines" }
        if store.showOverview && store.state != nil { return "overview" }
        guard let ws = store.selectedWorkspace else { return "empty" }
        switch store.selectedTab {
        case .workspaceAgent:
            return "\(ws.id)/agent"
        case .project(let id):
            return "\(ws.id)/project:\(id)" + (ws.orchestrators.contains { $0.id == id } ? "" : "?")
        case .terminal(let id):
            return "\(ws.id)/terminal:\(id)" + (store.terminalSessions[id] != nil ? "" : "?")
        case .closed(let id):
            return "\(ws.id)/closed:\(id)" + (store.closedSession(id) != nil ? "" : "?")
        }
    }

    /// The same page, the tab's presence aside: "w/closed:X" and "w/closed:X?" (the Session was reopened, or its tab
    /// closed) name one page.
    static func samePage(_ a: String, _ b: String) -> Bool {
        let strip = { (s: String) in s.hasSuffix("?") ? String(s.dropLast()) : s }
        return strip(a) == strip(b)
    }

    /// Which sidebar row is the selected one: "overview", "machines", "idea:<id>" or "workspace:<id>".
    @MainActor static func sidebarSelection(_ store: AppStore) -> String {
        if let idea = store.selectedIdea { return "idea:\(idea.id)" }
        if store.showMachines { return "machines" }
        if store.showOverview { return "overview" }
        return "workspace:\(store.selectedWorkspace?.id ?? "")"
    }
}

/// Page motion: put it on the container that holds a page (`RootView.content`; the window's page in `ServerWindow`).
/// When `route` changes, the page that is now shown plays the entrance of `Motion.pageSwap` (it fades up 8 pt) under
/// `Motion.page`.
///
/// It is an effect on the container, not a SwiftUI transition between two page views, on purpose:
/// - A page that stays the same view across a swap (another Workspace's agent tab, another Project tab) is not rebuilt:
///   its composer and the draft in it, its header and its columns keep their state; only the transcript is keyed by
///   its pane (`ChatView`).
/// - The page you left is gone at once. With a removal transition it stays alive until its fade ends, and in a window
///   that isn't on screen that never ends: its chat kept its pane, so the side chat on the same pane never took over
///   loading it (`SideChatMountTests.testTheSameChatOnThePageAndInThePanelLoadsOnceAndHandsOver`).
/// It reads nothing but `route`, and the page is opaque `content` to it, so a swap re-evaluates this modifier and not
/// the page. With Reduce Motion on, only a short fade is left.
struct PageSwap: ViewModifier {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var route: String
    /// How many swaps have played; the entrance animates from `entered - 1` to `entered`.
    @State private var entered = 0

    func body(content: Content) -> some View {
        content
            // The page's own content must not animate its new inputs (text and layout would morph from the last
            // page's), whatever animation the change of route came in (the palette closing, a panel opening).
            .animation(nil, value: route)
            // Scoped to the entrance alone.
            .animation(reduceMotion ? Motion.reduced : Motion.page) {
                $0.modifier(PageEntrance(target: entered, progress: Double(entered), lift: reduceMotion ? 0 : 8))
            }
            .onChange(of: route) { entered += 1 }
    }
}

/// The entrance of `Motion.pageSwap` (fade up `lift` points) as an animatable effect on a view that stays.
/// `target` jumps and `progress` animates towards it, so the first frame after a swap is the start of the entrance.
private struct PageEntrance: ViewModifier, Animatable {
    var target: Int
    var progress: Double
    var lift: CGFloat

    var animatableData: Double {
        get { progress }
        set { progress = newValue }
    }

    func body(content: Content) -> some View {
        let t = min(1, max(0, 1 - (Double(target) - progress)))
        content.opacity(t).offset(y: (1 - t) * lift)
    }
}
