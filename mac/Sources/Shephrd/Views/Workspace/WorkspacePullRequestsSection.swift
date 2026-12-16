import AppKit
import SwiftUI

/// The colour and glyph of a PR's state, shared by the Mac's rows.
enum SessionPrStyle {
    static func color(_ pr: SessionPr) -> Color {
        switch pr.tone {
        case .merged: return Theme.merged
        case .closed: return Theme.destructive
        case .draft: return Theme.textFaint
        case .ready: return Theme.ok
        case .fix: return Theme.warning
        // Aqua: waiting on checks is not "needs you", so it is plain ink, not the accent.
        case .wait: return Theme.text
        }
    }

    static func symbol(_ pr: SessionPr) -> String {
        switch pr.state {
        case "merged": return "arrow.triangle.merge"
        case "closed": return "xmark.circle"
        default: return "arrow.triangle.pull"
        }
    }
}

/// Row chrome: the Artifacts rows' 8 pt hover wash, one step darker while pressed (feedback on mouse-down, not on release).
private struct PrRowStyle: ButtonStyle {
    var hover: Bool
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(RoundedRectangle(cornerRadius: 8).fill(configuration.isPressed ? Theme.ink3 : (hover ? Theme.ink2 : .clear)))
    }
}

/// "Pull requests" in the right column, above Artifacts: the open PRs (drafts too) the Workspace's Sessions (and their Workers)
/// raised, each with whether it is ready to merge and tagged with its Session ("No open PRs" when there are none); under them
/// the repo's "Other open PRs", then one collapsed "Merged or closed" group of the last 14 days: the Sessions' own and the repo's. A row opens the PR through `store.showPR`.
/// With `orchestratorId` it is one Session's PRs only (a Session page's column) and hides when there are none.
/// It only draws `store.workspacePrs`; the column it sits in reads the list with `.loadsWorkspacePullRequests(_:)`.
struct WorkspacePullRequestsSection: View {
    @Environment(AppStore.self) private var store
    @State private var expanded = false
    var workspaceId: String
    var orchestratorId: String? = nil
    /// False inside the accordion, whose sticky header is the section's head.
    var showsHead = true
    /// Snapshots only: leave the repo sub-section out, so one drawn open can follow the list.
    var hidesRepoGroup = false
    /// Snapshots only: rows drawn expanded, and the confirm drawn open under them.
    var snapshotOpen: Set<String> = []
    var snapshotConfirm: PrCtaId? = nil
    /// Snapshots only: the "Merged or closed" group drawn open.
    var snapshotGroupOpen = false
    static let collapsedCount = 5
    static let noOpenText = "No open PRs"

    var body: some View {
        let all = store.workspacePrs[workspaceId]
        let list = (all ?? []).filter { orchestratorId == nil || $0.session.orchestratorId == orchestratorId }
        // The main list is the open ones only; merged and closed ones go in the collapsed "Merged or closed" group below it.
        let split = SessionPrSplit.split(list)
        let shown = expanded ? split.open : Array(split.open.prefix(Self.collapsedCount))
        let ready = split.open.filter { $0.ready }.count
        let repoSplit = (orchestratorId == nil && !hidesRepoGroup) ? RepoPrsGroup.split(store.workspaceRepoPrs[workspaceId] ?? []) : (open: [], settled: [])
        let settledCount = split.settled.count + repoSplit.settled.count
        // A Session's column stays quiet until it has a PR; the Workspace's says what lands here once the first read is in.
        // The list is read by `loadsWorkspacePullRequests` on the column this sits in, not here: see `WorkspacePullRequestsLoader`.
        if Self.shows(loaded: all != nil, sessionColumn: orchestratorId != nil, count: list.count) {
            VStack(alignment: .leading, spacing: 0) {
                if showsHead { HStack(alignment: .firstTextBaseline, spacing: 8) {
                    // Aqua: the section head of the mock (20 pt bold, the count beside it), hairline rows under it.
                    Text("Pull requests").font(Theme.font(20, .bold)).tracking(-0.6).foregroundStyle(Theme.textStrong)
                    if !split.open.isEmpty {
                        Text("\(split.open.count)").font(Theme.font(13, .medium)).foregroundStyle(Theme.text).monospacedDigit()
                            .contentTransition(.numericText())
                    }
                    Spacer()
                    if ready > 0 {
                        Text("\(ready) ready").font(Theme.font(12, .medium)).foregroundStyle(Theme.ok).monospacedDigit()
                            .contentTransition(.numericText())
                    }
                    if orchestratorId == nil { PrsRefreshButton(workspaceId: workspaceId) }
                }
                .padding(.bottom, 12) }
                if list.isEmpty && settledCount == 0 {
                    Text(orchestratorId == nil ? "No Session PRs yet. PRs your Sessions open, and their state, land here." : "No pull requests yet. PRs your Sessions open, and their state, land here.")
                        .font(Theme.font(12.5)).foregroundStyle(Theme.textFaint)
                        .fixedSize(horizontal: false, vertical: true).padding(.vertical, 14)
                } else {
                    if split.open.isEmpty && repoSplit.open.isEmpty {
                        Text(Self.noOpenText).font(Theme.font(12.5)).foregroundStyle(Theme.textFaint)
                            .fixedSize(horizontal: false, vertical: true).padding(.vertical, 14)
                    }
                    ForEach(shown) { pr in
                        VStack(spacing: 0) {
                            SessionPrRow(pr: pr, showSession: orchestratorId == nil, workspaceId: workspaceId,
                                         startsOpen: snapshotOpen.contains(pr.url), showsConfirmFor: snapshotOpen.contains(pr.url) ? snapshotConfirm : nil)
                        }
                        .motionTransition(Motion.item)
                    }
                    if split.open.count > Self.collapsedCount {
                        Button { withAnimation(Motion.standard) { expanded.toggle() } } label: {
                            Text(expanded ? "Show fewer" : "Show all \(split.open.count)")
                                .font(Theme.font(12.5, .medium)).foregroundStyle(Theme.accent)
                                .frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 10).contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
                // After the open Session PRs: the repo's other open PRs (open), then every PR merged or closed in the last 14 days,
                // the Sessions' own and the repo's (collapsed). A Session's column shows only its own.
                if !repoSplit.open.isEmpty {
                    RepoPrsGroup(prs: repoSplit.open, title: "Other open PRs", note: "in this repo", workspaceId: workspaceId, startsOpen: true)
                }
                if settledCount > 0 {
                    RepoPrsGroup(prs: repoSplit.settled, sessionPrs: split.settled, showSession: orchestratorId == nil,
                                 title: "Merged or closed", note: "last 14 days", workspaceId: workspaceId, startsOpen: snapshotGroupOpen)
                }
            }
            // Rows entering and leaving (a PR opened, merged away) and the section itself arriving after the first read.
            .motion(Motion.standard, value: list.map(\.url))
            .motionTransition(Motion.item)
        }
    }

    /// Whether the section draws anything: nothing before the first read, and a Session's column nothing while it has no PR.
    static func shows(loaded: Bool, sessionColumn: Bool, count: Int) -> Bool {
        loaded && !(sessionColumn && count == 0)
    }
}

/// Reads a Workspace's Pull requests list while the view it is on is in view. It goes on the column that holds
/// `WorkspacePullRequestsSection`, never on the section: the section draws nothing until the first read is in (and a
/// Session's column nothing while it has no PR), and a `.task` on a view that is not drawn never runs, so a load started
/// from the section itself never started at all.
struct WorkspacePullRequestsLoader: ViewModifier {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var rendering
    var workspaceId: String
    /// False while the column does not show the section (a Session page whose plan lists its PRs): nothing is read.
    var active = true
    /// The read itself (`workspaceId`, `force`): the store's, unless a test counts the calls.
    var load: (@MainActor (String, Bool) async -> Void)? = nil

    func body(content: Content) -> some View {
        content
            .task(id: "\(workspaceId)|\(active)") {
                guard !rendering, active else { return }
                // The server keeps GitHub reads cached, so asking again is cheap: once a minute while this column is in view.
                while !Task.isCancelled {
                    await read(force: true)
                    try? await Task.sleep(for: .seconds(60))
                }
            }
            // A card's PR moved (merged, checks done): ask again now rather than at the next minute.
            .task(id: store.attentionItems(workspaceId).compactMap { $0.pr.map { "\($0.url)|\($0.state ?? "")|\($0.checks ?? "")" } }) {
                guard !rendering, active else { return }
                await read(force: false)
            }
    }

    private func read(force: Bool) async {
        if let load { await load(workspaceId, force) } else { await store.loadWorkspacePrs(workspaceId, force: force) }
    }
}

extension View {
    /// Keeps `store.workspacePrs[workspaceId]` fresh while this view is in view (`WorkspacePullRequestsLoader`).
    func loadsWorkspacePullRequests(_ workspaceId: String, active: Bool = true) -> some View {
        modifier(WorkspacePullRequestsLoader(workspaceId: workspaceId, active: active))
    }
}

/// The Session PRs split for the list: the open ones (drafts too: anything that is not merged or closed) stay in the main list,
/// the merged and closed ones of the last 14 days go to the "Merged or closed" group, older ones are dropped. Pure: tested
/// (`SessionPrSplitTests`).
enum SessionPrSplit {
    static let windowDays = 14.0

    /// `now` in ms, like the PRs' own times. A settled PR with no time at all is kept.
    static func split(_ prs: [SessionPr], now: Double = Date().timeIntervalSince1970 * 1000) -> (open: [SessionPr], settled: [SessionPr]) {
        let since = now - windowDays * 86_400_000
        return (prs.filter { !$0.isSettled },
                prs.filter { $0.isSettled && ($0.mergedAt ?? $0.updatedAt).map { $0 >= since } ?? true })
    }
}

/// A group of the repo's PRs that none of this Workspace's Sessions raised (`WorkspacePrs.repoPrs`, from the same read as the
/// list above, so it refreshes with it): "Other open PRs" (starts open) or "Merged or closed" in the last 14 days (starts
/// collapsed, so a busy repo never pushes the rest of the column down). Open, it shows the first `collapsedCount` and "Show all".
struct RepoPrsGroup: View {
    var prs: [RepoPr]
    /// Session PRs listed ahead of `prs` (the "Merged or closed" group takes the Sessions' own settled ones), tagged with their Session when `showSession`.
    var sessionPrs: [SessionPr] = []
    var showSession = true
    var title = "Other open PRs"
    var note = "in this repo"
    var workspaceId: String? = nil
    @State private var open: Bool
    @State private var all = false
    @State private var hover = false
    static let collapsedCount = 8

    init(prs: [RepoPr], sessionPrs: [SessionPr] = [], showSession: Bool = true, title: String = "Other open PRs", note: String = "in this repo", workspaceId: String? = nil, startsOpen: Bool = false) {
        self.prs = prs
        self.sessionPrs = sessionPrs
        self.showSession = showSession
        self.title = title
        self.note = note
        self.workspaceId = workspaceId
        _open = State(initialValue: startsOpen)
    }

    /// The server's order split in two: open (and draft) ones, then merged and closed ones.
    static func split(_ prs: [RepoPr]) -> (open: [RepoPr], settled: [RepoPr]) {
        (prs.filter { !$0.isSettled }, prs.filter { $0.isSettled })
    }

    private var rows: [Row] { sessionPrs.map(Row.session) + prs.map(Row.repo) }
    private enum Row: Identifiable {
        case session(SessionPr), repo(RepoPr)
        var id: String { switch self { case .session(let p): return p.id; case .repo(let p): return p.id } }
    }

    var body: some View {
        let rows = rows
        let total = rows.count
        let shown = all ? rows : Array(rows.prefix(Self.collapsedCount))
        VStack(alignment: .leading, spacing: 0) {
            Button { withAnimation(Motion.standard) { open.toggle() } } label: {
                HStack(spacing: 8) {
                    Image(systemName: "chevron.right").font(.system(size: 10, weight: .semibold)).foregroundStyle(Theme.textFaint)
                        .rotationEffect(.degrees(open ? 90 : 0))
                    Text(title).font(Theme.font(13.5, .semibold)).foregroundStyle(Theme.textStrong)
                    Text("\(total)").font(Theme.font(12.5, .medium)).foregroundStyle(Theme.text).monospacedDigit()
                    Text(note).font(Theme.font(12)).foregroundStyle(Theme.textFaint)
                    Spacer(minLength: 0)
                }
                .padding(.vertical, 12).padding(.horizontal, 6).contentShape(Rectangle())
            }
            .buttonStyle(PrRowStyle(hover: hover))
            .onHover { hover = $0 }
            .accessibilityLabel("\(title), \(total) pull request\(total == 1 ? "" : "s")")
            .accessibilityHint(open ? "Collapses the list" : "Shows the list")
            if open {
                ForEach(shown) { row in
                    Group {
                        switch row {
                        case .session(let pr): SessionPrRow(pr: pr, showSession: showSession, workspaceId: workspaceId)
                        case .repo(let pr): RepoPrRow(pr: pr, workspaceId: workspaceId)
                        }
                    }
                    .motionTransition(Motion.item)
                }
                if total > Self.collapsedCount {
                    Button { withAnimation(Motion.standard) { all.toggle() } } label: {
                        Text(all ? "Show fewer" : "Show all \(total)")
                            .font(Theme.font(12.5, .medium)).foregroundStyle(Theme.accent)
                            .frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 10).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
        }
        .motion(Motion.standard, value: open)
    }
}

/// One of the repo's other PRs: number, status word (ready, draft, conflicts, checks failing …, or "Merged 2d ago"), then
/// author, checks, review and age. Opens the PR through `store.showPR`, like a Session's own row.
struct RepoPrRow: View {
    var pr: RepoPr
    var workspaceId: String? = nil
    var showsConfirmFor: PrCtaId? = nil
    @Environment(AppStore.self) private var store
    @State private var hover = false
    @State private var open: Bool

    init(pr: RepoPr, workspaceId: String? = nil, startsOpen: Bool = false, showsConfirmFor: PrCtaId? = nil) {
        self.pr = pr
        self.workspaceId = workspaceId
        self.showsConfirmFor = showsConfirmFor
        _open = State(initialValue: startsOpen)
    }

    /// A row with buttons expands on a click; an older server sends none, and the click opens the PR as before.
    private var expandable: Bool { workspaceId != nil && !(pr.ctas ?? []).isEmpty }

    private var session: SessionPr { pr.asSessionPr }
    /// "@ann · Checks passing · Approved · 3h ago": who, then what GitHub says, then how old (opened).
    private var detail: String {
        var parts: [String] = []
        if let a = pr.author { parts.append("@\(a)") }
        if pr.isSettled { return parts.joined(separator: "  ·  ") }
        if let c = pr.checksText { parts.append(c) }
        if let r = pr.reviewText { parts.append(r) }
        if let at = pr.createdAt ?? pr.updatedAt { parts.append(Fmt.ago(at)) }
        return parts.joined(separator: "  ·  ")
    }

    /// "Merged 2d ago" / "Closed 3d ago" for a recent row, else the open row's status word.
    private var status: String {
        if pr.state == "merged", let at = pr.mergedAt ?? pr.closedAt ?? pr.updatedAt { return "Merged \(Fmt.ago(at))" }
        if pr.state == "closed", let at = pr.closedAt ?? pr.updatedAt { return "Closed \(Fmt.ago(at))" }
        return session.statusText
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button { if expandable { open.toggle() } else { store.showPR(url: pr.url, workspaceId: workspaceId, orchestratorId: nil) } } label: {
                label
            }
            .buttonStyle(PrRowStyle(hover: hover))
            .onHover { hover = $0 }
            .simultaneousGesture(TapGesture(count: 2).onEnded { if expandable { store.showPR(url: pr.url, workspaceId: workspaceId, orchestratorId: nil) } })
            .contextMenu { PrRowMenu(url: pr.url) }
            .help("\(session.displayTitle)\n\(pr.repo ?? "")#\(pr.number) · \(status)")
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("\(session.displayTitle), number \(pr.number), \(status), \(detail)")
            .accessibilityValue(expandable ? (open ? "expanded" : "collapsed") : "")
            .accessibilityHint(expandable ? (open ? "Hides its actions" : "Shows its actions") : "Opens the pull request")
            if open, expandable, let ws = workspaceId {
                PrActionBar(url: pr.url, number: pr.number, repo: pr.repo, headSha: pr.headSha, ctas: pr.ctas ?? [], workspaceId: ws, orchestratorId: nil, showsConfirmFor: showsConfirmFor)
                    .padding(.leading, 32).padding(.trailing, 6).padding(.bottom, 12)
                    .transition(.opacity)
            }
        }
    }

    private var label: some View {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: SessionPrStyle.symbol(session))
                    .font(.system(size: 13, weight: .medium)).foregroundStyle(SessionPrStyle.color(session))
                    .frame(width: 16).padding(.top, 2)
                VStack(alignment: .leading, spacing: 3) {
                    Text(session.displayTitle).font(Theme.font(13.5, .semibold)).foregroundStyle(Theme.textStrong)
                        .lineLimit(2).multilineTextAlignment(.leading).truncationMode(.tail)
                    HStack(spacing: 0) {
                        Text("#\(pr.number)").monospacedDigit().foregroundStyle(Theme.text)
                        Text("  ·  ").foregroundStyle(Theme.textFaint)
                        Text(status).foregroundStyle(SessionPrStyle.color(session)).fixedSize()
                    }
                    .font(Theme.font(12)).lineLimit(1)
                    if !detail.isEmpty {
                        Text(detail).font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(1).truncationMode(.tail)
                    }
                    if let line = pr.sweep { PrSweepLineView(line: line) }
                }
                Spacer(minLength: 0)
                if expandable { PrRowChevron(open: open) }
            }
            .padding(.vertical, 11)
            .padding(.horizontal, 6)
            .contentShape(Rectangle())
    }
}

struct SessionPrRow: View {
    var pr: SessionPr
    var showSession = true
    /// The Workspace whose list it is in, for `store.showPR` and the row's actions.
    var workspaceId: String? = nil
    var showsConfirmFor: PrCtaId? = nil
    @Environment(AppStore.self) private var store
    @State private var hover = false
    @State private var open: Bool

    init(pr: SessionPr, showSession: Bool = true, workspaceId: String? = nil, startsOpen: Bool = false, showsConfirmFor: PrCtaId? = nil) {
        self.pr = pr
        self.showSession = showSession
        self.workspaceId = workspaceId
        self.showsConfirmFor = showsConfirmFor
        _open = State(initialValue: startsOpen)
    }

    /// A row with buttons expands on a click (the server sends them; an older one sends none, and the click opens the PR).
    private var expandable: Bool { workspaceId != nil && !(pr.ctas ?? []).isEmpty }
    private func openPR() { store.showPR(url: pr.url, workspaceId: workspaceId, orchestratorId: pr.session.orchestratorId) }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button { if expandable { open.toggle() } else { openPR() } } label: { label }
                // Hover and press are a plain background change, instant: this list is looked at all day, so no motion on it.
                .buttonStyle(PrRowStyle(hover: hover))
                .onHover { hover = $0 }
                // A double click still opens the viewer (the two single clicks leave the row as it was).
                .simultaneousGesture(TapGesture(count: 2).onEnded { if expandable { openPR() } })
                .contextMenu { PrRowMenu(url: pr.url) }
                .help("\(pr.displayTitle)\n\(pr.repo ?? "")\(pr.number.map { "#\($0)" } ?? "") · \(status)")
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("\(pr.displayTitle), \(pr.number.map { "number \($0), " } ?? "")\(status)\(pr.sweep.map { ", \($0.text)" } ?? "")")
                .accessibilityValue(expandable ? (open ? "expanded" : "collapsed") : "")
                .accessibilityHint(expandable ? (open ? "Hides its actions" : "Shows its actions") : "Opens the pull request")
            if open, expandable, let ws = workspaceId {
                PrActionBar(url: pr.url, number: pr.number, repo: pr.repo, headSha: pr.headSha, ctas: pr.ctas ?? [], workspaceId: ws,
                            orchestratorId: pr.session.orchestratorId, showsConfirmFor: showsConfirmFor)
                    .padding(.leading, 32).padding(.trailing, 6).padding(.bottom, 12)
                    .transition(.opacity)
            }
        }
    }

    private var label: some View {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: SessionPrStyle.symbol(pr))
                    .font(.system(size: 13, weight: .medium)).foregroundStyle(SessionPrStyle.color(pr))
                    .frame(width: 16).padding(.top, 2)
                VStack(alignment: .leading, spacing: 3) {
                    Text(pr.displayTitle).font(Theme.font(13.5, .semibold)).foregroundStyle(pr.isSettled ? Theme.text : Theme.textStrong)
                        .lineLimit(2).multilineTextAlignment(.leading).truncationMode(.tail)
                    HStack(spacing: 0) {
                        Text(pr.number.map { "#\($0)" } ?? "PR").monospacedDigit().foregroundStyle(Theme.text)
                        Text("  ·  ").foregroundStyle(Theme.textFaint)
                        Text(status).foregroundStyle(SessionPrStyle.color(pr)).fixedSize()
                        if showSession, !origin.isEmpty {
                            Text("  ·  ").foregroundStyle(Theme.textFaint)
                            Text(origin).foregroundStyle(Theme.text).lineLimit(1).truncationMode(.middle)
                        }
                    }
                    .font(Theme.font(12)).lineLimit(1)
                    if let line = pr.sweep { PrSweepLineView(line: line) }
                }
                Spacer(minLength: 0)
                if expandable { PrRowChevron(open: open) }
            }
            .padding(.vertical, 11)
            .padding(.horizontal, 6)
            .contentShape(Rectangle())
    }

    /// "Ready to merge", "Checks failing", "Merged 2h ago".
    private var status: String {
        if pr.state == "merged", let at = pr.mergedAt ?? pr.updatedAt { return "Merged \(Fmt.ago(at))" }
        return pr.statusText
    }

    /// The Session's name, with the Worker that raised it when it was one.
    private var origin: String { pr.worker.map { "\(pr.session.name) › \($0)" } ?? pr.session.name }
}

/// A PR row's right-click menu: Open on GitHub, Copy link.
struct PrRowMenu: View {
    @Environment(AppStore.self) private var store
    var url: String

    var body: some View {
        Button { if let u = URL(string: url) { NSWorkspace.shared.open(u) } } label: { Label("Open on GitHub", systemImage: "arrow.up.right.square") }
        Button { NSPasteboard.general.clearContents(); NSPasteboard.general.setString(url, forType: .string); store.toast = "Copied PR link" } label: {
            Label("Copy link", systemImage: "link")
        }
    }
}

/// The disclosure chevron on an expandable PR row: right when closed, down when open. No motion beyond the turn.
struct PrRowChevron: View {
    var open: Bool

    var body: some View {
        Image(systemName: "chevron.right").font(.system(size: 10, weight: .semibold)).foregroundStyle(Theme.textFaint)
            .rotationEffect(.degrees(open ? 90 : 0)).padding(.top, 4)
            .accessibilityHidden(true)
    }
}

/// `--render-workspace-prs <dir>`: the section off screen from fixtures (mixed states, none, ten, worst-case text, one
/// Session's column, the repo's other PRs collapsed and open), then exits. Never an on-screen window.
@MainActor
enum WorkspacePullRequestsSnapshot {
    static let width: CGFloat = 340
    private static let now = Date().timeIntervalSince1970 * 1000

    private static func pr(_ n: Int, _ title: String, _ state: String = "open", checks: String? = "passing", ready: Bool = false, blocker: String? = nil,
                           session: String = "Price alerts", worker: String? = nil, ago: Double = 30) -> SessionPr {
        SessionPr(url: "https://github.com/acme/app/pull/\(n)", number: n, repo: "acme/app", title: title, state: state, checks: checks, ready: ready, blocker: blocker,
                  additions: 40, deletions: 8, session: .init(orchestratorId: "wA:t1", name: session, requestId: nil), worker: worker,
                  mergedAt: state == "merged" ? now - ago * 60_000 : nil, updatedAt: now - ago * 60_000)
    }

    static func renderAndExit(to dir: String) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        guard let ws = store.workspaces.first(where: { $0.id == "wA" }) else { exit(1) }
        let mixed = [
            pr(412, "feat: price alerts for signals", ready: true, ago: 12),
            pr(409, "fix: retry the webhook when the queue is full", checks: "failing", blocker: "checks failing", session: "Webhook retries", ago: 50),
            pr(405, "feat: Terminal tab", "draft", checks: nil, session: "Terminal", worker: "pty bridge", ago: 90),
            pr(398, "feat: billing migration", checks: "pending", blocker: "checks running", session: "Billing", ago: 240),
            pr(391, "fix: Mac Artifacts call over the LAN", "merged", ago: 60 * 5),
            pr(388, "chore: bump version to 0.2.1", "merged", session: "Release", ago: 60 * 30),
            pr(380, "feat: old experiment", "closed", session: "Spike", ago: 60 * 24 * 6),
        ]
        let ten = (1...10).map { (i: Int) in
            pr(500 + i, "PR number \(i) — \(["add", "fix", "cut", "move"][i % 4]) the thing", i % 3 == 0 ? "merged" : "open", ready: i % 3 == 1, blocker: i % 3 == 2 ? "conflicts" : nil, ago: Double(i) * 40)
        }
        let long = [
            pr(777, "feat: " + String(repeating: "a really very quite long pull request title that keeps going ", count: 4), ready: true,
               session: "A Session whose name is also far too long to fit in one line of a 340 point column"),
            pr(778, "Averyveryveryverylongunbrokenwordwithoutanyspacesatallinthetitleofapullrequest_" + String(repeating: "x", count: 60), checks: "failing", blocker: "checks failing"),
            pr(779, "日本語のタイトル：価格アラートの修正 🚀", "merged", session: "週次レビュー", worker: "ワーカー"),
            SessionPr(url: "https://github.com/acme/app/pull/780", number: nil, repo: nil, title: "", state: "open", checks: nil, ready: false, blocker: nil,
                      additions: nil, deletions: nil, session: .init(orchestratorId: nil, name: "", requestId: nil), worker: nil, mergedAt: nil, updatedAt: nil),
            pr(99999, "x", "merged", session: "S", ago: 60 * 24 * 400),
        ]
        // The repo's other PRs: collapsed under the Session's own list (the default), opened, ten of them, worst-case text, and with none of the Session's own.
        let others = [
            repoPr(431, "feat: dark mode for the settings sheet", author: "ann", ready: true, review: "APPROVED", ago: 25),
            repoPr(430, "fix: crash when a repo has no remote", author: "bob", checks: "failing", blocker: "checks failing", ago: 140),
            repoPr(428, "chore: bump swift-markdown", author: "dependabot[bot]", checks: "pending", blocker: "checks running", ago: 300),
            repoPr(425, "wip: new onboarding", state: "draft", author: "cy", checks: nil, ago: 60 * 26),
            repoPr(421, "refactor: split the store", author: "dee", mergeable: false, blocker: "conflicts", ago: 60 * 24 * 3),
            repoPr(417, "docs: nomac setup", author: "ann", checks: nil, blocker: "needs review", review: "REVIEW_REQUIRED", ago: 60 * 24 * 9),
        ]
        let manyOthers = (1...14).map { (i: Int) in repoPr(300 + i, "PR number \(i) from the rest of the team", author: ["ann", "bob", "cy"][i % 3], ready: i % 2 == 0, ago: Double(i) * 70) }
        let worstOthers = [
            repoPr(901, "feat: " + String(repeating: "a really very quite long pull request title that keeps going ", count: 4), author: String(repeating: "averylonggithubloginname", count: 3), ready: true, ago: 5),
            repoPr(902, "Averyveryveryverylongunbrokenwordwithoutanyspacesatallinthetitleofapullrequest_" + String(repeating: "x", count: 60), author: nil, checks: "failing", blocker: "checks failing", ago: 5000),
            repoPr(903, "日本語のタイトル：価格アラートの修正 🚀", author: "日本語", checks: nil, ago: 60 * 24 * 400),
        ]
        // In-place actions (docs/API.md "PR actions"): one row per state, collapsed, then all open, the confirms, the header.
        func c(_ id: PrCtaId, _ label: String, primary: Bool = false, confirm: String? = nil, disabled: String? = nil) -> PrCta {
            PrCta(id: id, label: label, primary: primary ? true : nil, confirm: confirm, disabled: disabled)
        }
        let gh = c(.openGithub, "Open on GitHub")
        func with(_ p: SessionPr, _ ctas: [PrCta], sweep: PrSweepLine? = nil) -> SessionPr { var p = p; p.ctas = ctas; p.sweep = sweep; p.headSha = "abc123"; return p }
        let states = [
            with(pr(412, "feat: price alerts for signals", ready: true, ago: 12),
                 [c(.merge, "Merge", primary: true, confirm: "Merge #412 into main?"), c(.review, "Review"), c(.open, "Open"), gh]),
            with(pr(409, "fix: retry the webhook when the queue is full", checks: "failing", blocker: "checks failing", session: "Webhook retries", ago: 50),
                 [c(.fixChecks, "Fix checks", primary: true), c(.rerun, "Re-run"), c(.open, "Open"), gh]),
            with(pr(407, "refactor: split the store", checks: "passing", blocker: "conflicts", session: "Store split", ago: 70),
                 [c(.fixConflicts, "Fix conflicts", primary: true), c(.open, "Open"), gh],
                 sweep: PrSweepLine(text: "Fixing: Store split asked 12m ago", tone: "working", at: now - 12 * 60_000)),
            with(pr(406, "feat: Terminal tab", checks: "passing", blocker: "behind main", session: "Terminal", ago: 80),
                 [c(.updateBranch, "Update branch", primary: true), c(.open, "Open"), gh],
                 sweep: PrSweepLine(text: "Updated with main 5m ago", tone: "info", at: now - 5 * 60_000)),
            with(pr(380, "feat: old experiment", "draft", checks: nil, session: "Spike", ago: 60 * 24 * 21),
                 [c(.open, "Open"), c(.close, "Close (draft, inactive 21d)", confirm: "Close #380? It's a draft, inactive 21d. The branch is kept."), gh]),
            with(pr(402, "fix: answer cards on the phone", checks: "failing", blocker: "checks failing", session: "Phone cards", ago: 30),
                 [c(.merge, "Merge", disabled: "Checks are failing"), c(.fixChecks, "Fix checks", primary: true), c(.open, "Open"), gh],
                 sweep: PrSweepLine(text: "A fix failed twice: it went to the Workspace agent", tone: "warning", at: now - 40 * 60_000)),
        ]
        store.workspaceRepoPrs[ws.id] = nil
        store.workspacePrs[ws.id] = states
        shoot("20-ctas-collapsed", WorkspacePullRequestsSection(workspaceId: ws.id, hidesRepoGroup: true).padding(14), out, store)
        store.prsRefreshing.insert(ws.id)
        shoot("21-header-refreshing", WorkspacePullRequestsSection(workspaceId: ws.id, hidesRepoGroup: true).padding(14), out, store)
        drawAccordion("21-accordion-prs-refreshing", ws, states, .prs, store, out)
        store.prsRefreshing.remove(ws.id)
        drawAccordion("21-accordion-prs-idle", ws, states, .prs, store, out)
        for (i, p) in states.enumerated() {
            let name = ["ready", "failing", "conflicts", "behind", "draft-stale", "pinned-disabled"][i]
            shoot("22-ctas-open-\(name)", WorkspacePullRequestsSection(workspaceId: ws.id, hidesRepoGroup: true, snapshotOpen: [p.url]).padding(14), out, store)
        }
        shoot("23-ctas-merge-confirm", WorkspacePullRequestsSection(workspaceId: ws.id, hidesRepoGroup: true, snapshotOpen: [states[0].url], snapshotConfirm: .merge).padding(14), out, store)
        shoot("23-ctas-close-confirm", WorkspacePullRequestsSection(workspaceId: ws.id, hidesRepoGroup: true, snapshotOpen: [states[4].url], snapshotConfirm: .close).padding(14), out, store)
        store.prActionsRunning[states[1].url] = .rerun
        shoot("24-ctas-running", WorkspacePullRequestsSection(workspaceId: ws.id, hidesRepoGroup: true, snapshotOpen: [states[1].url]).padding(14), out, store)
        store.prActionsRunning = [:]
        // Worst case: every button at once, long labels, a narrow column; and the repo's other PR row expanded.
        let all = with(pr(777, "feat: " + String(repeating: "a really very quite long pull request title ", count: 3), checks: "failing", blocker: "checks failing",
                          session: "A Session whose name is far too long"),
                       [c(.fixConflicts, "Fix conflicts", primary: true), c(.fixChecks, "Fix checks"), c(.rerun, "Re-run"), c(.updateBranch, "Update branch"),
                        c(.addressReview, "Address review"), c(.markReady, "Mark ready"), c(.review, "Review"), c(.merge, "Merge", disabled: "It conflicts with main"),
                        c(.close, "Close (inactive 400d)", confirm: "Close #777?"), c(.open, "Open"), gh],
                       sweep: PrSweepLine(text: "Fixing: " + String(repeating: "a very long Session name ", count: 4) + "asked 3h ago", tone: "working", at: now))
        store.workspacePrs[ws.id] = [all]
        shoot("25-ctas-worst", WorkspacePullRequestsSection(workspaceId: ws.id, hidesRepoGroup: true, snapshotOpen: [all.url]).padding(14), out, store, width: 280)
        var other = repoPr(431, "feat: dark mode for the settings sheet", author: "ann", ready: true, review: "APPROVED", ago: 25)
        other.ctas = [c(.merge, "Merge", primary: true, confirm: "Merge #431 into main?"), c(.open, "Open"), gh]
        shoot("26-repo-row-open", RepoPrRow(pr: other, workspaceId: ws.id, startsOpen: true).padding(14), out, store)
        drawRepo("10-repo-collapsed", ws, mixed, others, open: false, store, out)
        drawRepo("11-repo-open", ws, mixed, others, open: true, store, out)
        drawRepo("12-repo-many", ws, mixed, manyOthers, open: true, store, out)
        drawRepo("13-repo-worst", ws, mixed, worstOthers, open: true, store, out)
        drawRepo("14-repo-only", ws, [], others, open: true, store, out)
        // Recently merged and closed rows under the open ones (the section as the app draws it: open group open, recent collapsed),
        // then the recent group itself open.
        var recent = [repoPr(480, "Bump version to 0.4.0", state: "merged", author: "dev", checks: nil, mergeable: nil, ago: 600),
                      repoPr(476, "Agent telemetry (dropped)", state: "closed", author: "bot", checks: nil, mergeable: nil, ago: 60 * 50)]
        recent[0].mergedAt = now - 600 * 60_000
        recent[1].closedAt = now - 60 * 50 * 60_000
        drawRepo("15-repo-recent", ws, mixed, others + recent, open: false, store, out)
        shoot("16-repo-recent-open", RepoPrsGroup(prs: recent, title: "Merged or closed", note: "last 14 days", startsOpen: true).padding(14), out, store)
        // The main list is open PRs only: merged and closed ones sit in the collapsed "Merged or closed" group (Sessions' own with the repo's).
        // 0 open (the empty line over the group, collapsed and open), 1 open, many of each, a very long title, and a Session's column.
        func shootOpenOnly(_ name: String, _ own: [SessionPr], _ repo: [RepoPr] = [], groupOpen: Bool = false, orchestratorId: String? = nil, width: CGFloat? = nil) {
            store.workspacePrs[ws.id] = own
            store.workspaceRepoPrs[ws.id] = repo
            let section = WorkspacePullRequestsSection(workspaceId: ws.id, orchestratorId: orchestratorId, snapshotGroupOpen: groupOpen).padding(14)
            if let width { shoot(name, section, out, store, width: width) } else { shoot(name, section, out, store) }
        }
        let settledOwn = [pr(391, "fix: Mac Artifacts call over the LAN", "merged", ago: 60 * 5), pr(380, "feat: old experiment", "closed", session: "Spike", ago: 60 * 24 * 6),
                          pr(300, "chore: too old to show", "merged", ago: 60 * 24 * 20)]
        shootOpenOnly("30-open-none-collapsed", settledOwn, recent)
        shootOpenOnly("31-open-none-open", settledOwn, recent, groupOpen: true)
        shootOpenOnly("32-open-one", [mixed[0]] + settledOwn, recent)
        shootOpenOnly("33-open-many", ten + settledOwn, recent, groupOpen: true)
        shootOpenOnly("34-open-worst", long + settledOwn, recent + worstOthers, groupOpen: true, width: 300)
        shootOpenOnly("35-session-column-none-open", settledOwn, [], groupOpen: true, orchestratorId: "wA:t1")
        shootOpenOnly("36-no-prs-at-all", [], [])
        shootOpenOnly("37-repo-open-no-session-open", settledOwn, others + recent, groupOpen: true)
        store.workspaceRepoPrs[ws.id] = nil
        draw("1-mixed", ws, mixed, nil, store, out)
        draw("2-empty", ws, [], nil, store, out)
        draw("3-ten", ws, ten, nil, store, out)
        draw("4-worst-case", ws, long, nil, store, out)
        draw("5-one-session", ws, mixed, "wA:t1", store, out)
        draw("8-one", ws, [mixed[0]], nil, store, out)
        drawRTL("9-rtl-worst", ws, long, store, out)
        // The whole right column: before (no list read yet) and after.
        drawColumn("6-column-before", ws, nil, store, out)
        drawColumn("7-column-after", ws, mixed, store, out)
        // The exclusive accordion at a fixed height: Needs you open, PRs open (Needs you a compact strip), Artifacts
        // open.
        drawAccordion("8-accordion-needs", ws, mixed, .needsYou, store, out)
        drawAccordion("8-accordion-prs", ws, mixed, .prs, store, out)
        drawAccordion("8-accordion-artifacts", ws, mixed, .artifacts, store, out)
        // The pager in Needs you's top row at its worst: one card (no pager), 99 / 120, and a narrow column.
        let real = store.attention[ws.id] ?? []
        if let first = real.first {
            store.attention[ws.id] = [first]
            drawAccordion("8-accordion-needs-1of1", ws, mixed, .needsYou, store, out)
            store.attention[ws.id] = (0..<120).map { i in var c = first; c.id = "\(first.id).\(i)"; return c }
            store.attentionCurrent[ws.id] = "\(first.id).98"
            drawAccordion("8-accordion-needs-99of120", ws, mixed, .needsYou, store, out)
            shoot("8-accordion-needs-narrow", WorkspaceAccordionColumn(workspace: ws, open: .needsYou).frame(height: 820).background(Theme.chrome).padding(12), out, store, width: 280)
            store.attention[ws.id] = real
            store.attentionCurrent[ws.id] = nil
        }
        // An option card ("Close anyway / Keep it open"): its footer row.
        if let opt = real.first(where: { !$0.options.isEmpty && ($0.kind == .approval || $0.kind == .blocked) }) {
            shoot("8-option-card", NeedsYouCard(item: opt, index: 0, count: 1).padding(12).background(Theme.canvas), out, store)
        }
        // All clear: the open section is one ground from its header to the PRs strip, at a tall and a short window.
        store.attention[ws.id] = []
        for (tag, h) in [("tall", CGFloat(900)), ("short", 480)] {
            shoot("8-accordion-allclear-\(tag)", WorkspaceAccordionColumn(workspace: ws, open: .needsYou).frame(height: h).background(Theme.chrome).padding(12), out, store)
        }
        store.attention[ws.id] = real
        // Needs you half-way through folding into its strip (blur 3.5 pt, half opacity).
        store.workspacePrs[ws.id] = mixed
        shoot("8-accordion-folding", WorkspaceAccordionColumn(workspace: ws, open: .needsYou, foldPreview: 0.5)
            .frame(height: 820).background(Theme.chrome).padding(12), out, store)
        // ⌥← / ⌥→ took the field: the current card's focus ring.
        shoot("8-accordion-keyfocus", NeedsYouView(workspace: ws, titled: false, queue: true)
            .environment(\.needsKeyFocus, true).environment(\.onNeedsField, true)
            .padding(20).background(Theme.field).padding(12), out, store)
        exit(0)
    }

    private static func repoPr(_ n: Int, _ title: String, state: String = "open", author: String?, checks: String? = "passing", ready: Bool = false, mergeable: Bool? = true,
                               blocker: String? = nil, review: String? = nil, ago: Double = 30) -> RepoPr {
        RepoPr(url: "https://github.com/acme/app/pull/\(n)", number: n, repo: "acme/app", title: title, author: author, state: state, checks: checks, mergeable: mergeable,
               reviewDecision: review, ready: ready, blocker: blocker, additions: 12, deletions: 3, head: "b\(n)", createdAt: now - ago * 60_000, updatedAt: now - ago * 30_000)
    }

    /// The Session's own list with the repo's other PRs under it; `open` shows the sub-section expanded (a click in the app).
    private static func drawRepo(_ name: String, _ ws: Workspace, _ own: [SessionPr], _ others: [RepoPr], open: Bool, _ store: AppStore, _ out: URL) {
        store.workspacePrs[ws.id] = own
        store.workspaceRepoPrs[ws.id] = others
        if open {
            shoot(name, VStack(alignment: .leading, spacing: 0) {
                WorkspacePullRequestsSection(workspaceId: ws.id, orchestratorId: nil, showsHead: true, hidesRepoGroup: true)
                RepoPrsGroup(prs: others, startsOpen: true)
            }.padding(14), out, store)
        } else {
            shoot(name, WorkspacePullRequestsSection(workspaceId: ws.id).padding(14), out, store)
        }
    }

    private static func draw(_ name: String, _ ws: Workspace, _ list: [SessionPr], _ orchestratorId: String?, _ store: AppStore, _ out: URL) {
        store.workspacePrs[ws.id] = list
        shoot(name, WorkspacePullRequestsSection(workspaceId: ws.id, orchestratorId: orchestratorId).padding(14), out, store)
    }

    private static func drawRTL(_ name: String, _ ws: Workspace, _ list: [SessionPr], _ store: AppStore, _ out: URL) {
        store.workspacePrs[ws.id] = list
        shoot(name, WorkspacePullRequestsSection(workspaceId: ws.id).padding(14).environment(\.layoutDirection, .rightToLeft), out, store)
    }

    private static func drawColumn(_ name: String, _ ws: Workspace, _ list: [SessionPr]?, _ store: AppStore, _ out: URL) {
        store.workspacePrs[ws.id] = list
        shoot(name, WorkspaceColumnSnapshot(workspace: ws).padding(12), out, store)
    }

    private static func drawAccordion(_ name: String, _ ws: Workspace, _ list: [SessionPr], _ open: WorkspaceAccordionSection, _ store: AppStore, _ out: URL) {
        store.workspacePrs[ws.id] = list
        shoot(name, WorkspaceAccordionColumn(workspace: ws, open: open).frame(height: 820).background(Theme.chrome).padding(12), out, store)
    }

    private static func shoot<V: View>(_ name: String, _ content: V, _ out: URL, _ store: AppStore, width: CGFloat = width) {
        let view = content
            .frame(width: width, alignment: .topLeading)
            .environment(store).environment(\.renderingSnapshot, true)
            .background(Theme.surface).environment(\.colorScheme, RenderAppearance.scheme)
        let host = NSHostingView(rootView: view)
        host.appearance = RenderAppearance.ns
        host.frame = NSRect(origin: .zero, size: host.fittingSize)
        let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        defer { window.contentView = nil; window.close() }
        host.layoutSubtreeIfNeeded()
        guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { exit(1) }
        host.cacheDisplay(in: host.bounds, to: rep)
        try? rep.representation(using: .png, properties: [:])?.write(to: out.appendingPathComponent("\(name).png"))
        print(name)
    }
}
