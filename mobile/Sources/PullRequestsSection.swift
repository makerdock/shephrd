import SwiftUI

/// The Todo page's "Pull requests": what the project's Sessions (and their Workers) raised, open ones first with whether
/// each is ready to merge, then merged and closed. Read-only; a row opens the PR on GitHub. The server reads GitHub through
/// its own cache (`GET /api/workspaces/:id/pull-requests`), so asking again every minute costs it almost nothing.
struct PullRequestsSection: View {
    @Environment(MobileStore.self) private var store
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var expanded = false
    let workspaceId: String
    static let collapsedCount = 5

    var body: some View {
        // Nothing until the first read: no flash of "No pull requests" on a project that has some.
        if let list = store.workspacePrs[workspaceId] {
            let shown = expanded ? list : Array(list.prefix(Self.collapsedCount))
            let ready = list.filter(\.ready).count
            VStack(alignment: .leading, spacing: 8) {
                let header = dynamicTypeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2)) : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 6))
                header {
                    SectionHeader(title: "Pull requests", count: list.isEmpty ? nil : list.count)
                    if !dynamicTypeSize.isAccessibilitySize { Spacer() }
                    if ready > 0 {
                        Text("\(ready) ready").font(Theme.text(.caption, .semibold)).foregroundStyle(Theme.done).monospacedDigit()
                            .contentTransition(.numericText())
                            .padding(.leading, dynamicTypeSize.isAccessibilitySize ? 4 : 0)
                    }
                }
                if list.isEmpty {
                    Text("No pull requests yet. PRs your Sessions open show up here.")
                        .font(Theme.text(.footnote)).foregroundStyle(Theme.text3)
                        .padding(.horizontal, 4)
                } else {
                    VStack(spacing: 0) {
                        ForEach(Array(shown.enumerated()), id: \.element.id) { i, pr in
                            if i > 0 { Divider().overlay(Theme.line).padding(.leading, 50) }
                            PullRequestRow(pr: pr).motionTransition(Motion.item)
                        }
                        if list.count > Self.collapsedCount {
                            Divider().overlay(Theme.line)
                            Button { withAnimation(Motion.standard) { expanded.toggle() } } label: {
                                Text(expanded ? "Show fewer" : "Show all \(list.count)")
                                    .font(Theme.text(.subheadline, .medium)).foregroundStyle(Theme.accent)
                                    .frame(maxWidth: .infinity, minHeight: 44)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .card(radius: Theme.Radius.card)
                }
            }
            // The first read lands, a PR opens or merges, "Show all": rows enter, leave and move through `Motion`.
            .motion(value: list.map(\.id))
            .motion(Motion.quick, value: ready)
            .motionTransition(Motion.item)
        }
    }
}

struct PullRequestRow: View {
    @Environment(\.openURL) private var openURL
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let pr: SessionPr

    private var tint: Color {
        switch pr.tone {
        case .merged: return Theme.review
        case .closed: return Theme.destructive
        case .draft: return Theme.text3
        case .ready: return Theme.done
        case .fix: return HomeTone.warning
        case .wait: return Theme.working
        }
    }

    private var symbol: String {
        switch pr.state {
        case "merged": return "arrow.triangle.merge"
        case "closed": return "xmark.circle"
        default: return "arrow.triangle.pull"
        }
    }

    private var status: String {
        if pr.state == "merged", let at = pr.mergedAt ?? pr.updatedAt {
            return "Merged " + Date(timeIntervalSince1970: at / 1000).formatted(.relative(presentation: .named, unitsStyle: .abbreviated))
        }
        return pr.statusText
    }

    private var origin: String { pr.worker.map { "\(pr.session.name) › \($0)" } ?? pr.session.name }

    var body: some View {
        Button { if let url = URL(string: pr.url) { openURL(url) } } label: {
            HStack(alignment: .top, spacing: Theme.Space.m) {
                Image(systemName: symbol)
                    .font(Theme.font(14, .semibold)).foregroundStyle(tint)
                    .frame(width: 24).padding(.top, 2)
                VStack(alignment: .leading, spacing: 3) {
                    Text(pr.displayTitle).font(Theme.text(.callout, .medium)).foregroundStyle(pr.isSettled ? Theme.text2 : Theme.text)
                        .lineLimit(dynamicTypeSize.isAccessibilitySize ? 4 : 2).multilineTextAlignment(.leading)
                    // Number and status never give way; only the Session's name is cut (in the middle, so a Worker's name survives).
                    // At accessibility sizes the line wraps instead of cutting anything.
                    let line = dynamicTypeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2)) : AnyLayout(HStackLayout(spacing: 0))
                    line {
                        HStack(spacing: 0) {
                            Text(pr.number.map { "#\($0)" } ?? "PR").foregroundStyle(Theme.text2)
                            Text("  ·  ").foregroundStyle(Theme.text3)
                            Text(status).foregroundStyle(tint)
                        }
                        .fixedSize(horizontal: !dynamicTypeSize.isAccessibilitySize, vertical: true)
                        if !origin.isEmpty {
                            HStack(spacing: 0) {
                                if !dynamicTypeSize.isAccessibilitySize { Text("  ·  ").foregroundStyle(Theme.text3).fixedSize() }
                                Text(origin).foregroundStyle(Theme.text2).lineLimit(dynamicTypeSize.isAccessibilitySize ? 3 : 1).truncationMode(.middle)
                            }
                        }
                    }
                    .font(Theme.text(.caption))
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                Spacer(minLength: 0)
                if !dynamicTypeSize.isAccessibilitySize {
                    Image(systemName: "arrow.up.right").font(Theme.text(.caption, .semibold)).foregroundStyle(Theme.text3).padding(.top, 5)
                }
            }
            .padding(.horizontal, 14).padding(.vertical, 11)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(pr.displayTitle), \(pr.number.map { "number \($0), " } ?? "")\(status)")
        .accessibilityHint("Opens the pull request on GitHub")
    }
}

#if DEBUG
/// `-prFixture [mixed|ten|worst|empty]`: the section on made-up PRs, no server (for screenshots).
struct PullRequestsFixtureScreen: View {
    @Environment(MobileStore.self) private var store

    var body: some View {
        ScrollView { PullRequestsSection(workspaceId: "wA").padding(16) }
            .background(Theme.bg)
            .onAppear {
                let args = ProcessInfo.processInfo.arguments
                let i = args.firstIndex(of: "-prFixture") ?? 0
                store.workspacePrs["wA"] = Self.prs(args.indices.contains(i + 1) ? args[i + 1] : "mixed")
            }
    }

    static func prs(_ kind: String, now: Double = Date().timeIntervalSince1970 * 1000) -> [SessionPr] {
        func pr(_ n: Int, _ title: String, _ state: String = "open", ready: Bool = false, blocker: String? = nil, session: String = "Price alerts",
                worker: String? = nil, ago: Double = 30) -> SessionPr {
            SessionPr(url: "https://github.com/acme/app/pull/\(n)", number: n, repo: "acme/app", title: title, state: state, checks: nil, ready: ready, blocker: blocker,
                      additions: 1, deletions: 1, session: .init(orchestratorId: "t\(n)", name: session, requestId: nil), worker: worker,
                      mergedAt: state == "merged" ? now - ago * 60_000 : nil, updatedAt: now - ago * 60_000)
        }
        switch kind {
        case "empty": return []
        case "one": return [pr(412, "feat: price alerts for signals", ready: true, ago: 12)]
        case "ten":
            return (1...10).map { (i: Int) -> SessionPr in pr(500 + i, "PR number \(i): \(["add", "fix", "cut", "move"][i % 4]) the thing", i % 3 == 0 ? "merged" : "open", ready: i % 3 == 1, blocker: i % 3 == 2 ? "conflicts" : nil, ago: Double(i) * 40) }
        case "worst":
            return [
                pr(777, "feat: " + String(repeating: "a really very quite long pull request title that keeps going ", count: 4), ready: true, session: "A Session whose name is also far too long to fit on one line of a phone"),
                pr(778, "Averyveryveryverylongunbrokenwordwithoutanyspacesatallinthetitleofapullrequest_" + String(repeating: "x", count: 60), blocker: "checks failing"),
                pr(779, "日本語のタイトル：価格アラートの修正 🚀", "merged", session: "週次レビュー", worker: "ワーカー"),
                SessionPr(url: "https://github.com/acme/app/pull/780", number: nil, repo: nil, title: "", state: "open", checks: nil, ready: false, blocker: nil, additions: nil, deletions: nil,
                          session: .init(orchestratorId: nil, name: "", requestId: nil), worker: nil, mergedAt: nil, updatedAt: nil),
            ]
        default:
            return [
                pr(412, "feat: price alerts for signals", ready: true, ago: 12),
                pr(409, "fix: retry the webhook when the queue is full", blocker: "checks failing", session: "Webhook retries", ago: 50),
                pr(405, "feat: Terminal tab", "draft", session: "Terminal", worker: "pty bridge", ago: 90),
                pr(391, "fix: Mac Artifacts call over the LAN", "merged", ago: 60 * 5),
                pr(380, "feat: old experiment", "closed", session: "Spike", ago: 60 * 24 * 6),
            ]
        }
    }
}
#endif
