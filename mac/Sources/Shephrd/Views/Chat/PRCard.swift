import AppKit
import SwiftUI

// The PR under a chat message, and the popover of a PR chip: one model (`PRSummary`) and one detail view
// (`PRDetail`), fed by live status from `AppStore.prStatus` (`GET /prs`, the Needs-you feed's cached `gh pr view`).

/// Everything the card and the chip popover show about one PR. Built from live status when the app has it, else
/// from what the plan or the ledger knows (title, state), else just the URL.
struct PRSummary: Hashable {
    var url: String
    var number: Int?
    /// `owner/repo`.
    var repo: String?
    var title: String?
    var state: ChipPRState
    /// `passing` / `failing` / `pending`, nil without checks or when unknown.
    var checks: String?
    var checkCounts: AttentionPr.CheckCounts?
    var mergeable: Bool?
    /// `APPROVED`, `CHANGES_REQUESTED`, `REVIEW_REQUIRED`.
    var reviewDecision: String?
    var head: String?
    var base: String?
    var additions: Int?
    var deletions: Int?
    var author: String?
    var updatedAt: Double?
    /// Live status arrived (`gh pr view`), so the state is current rather than what a plan last said.
    var live: Bool
    /// The Needs-you item for this PR, when it has a Merge action: the existing merge path (`/attention/merge`).
    var mergeItem: AttentionItem?

    /// Open, not a draft, checks green or absent, no conflicts, and a Needs-you item to merge it through.
    var canMerge: Bool {
        state == .open && (checks == nil || checks == "passing") && mergeable != false && mergeItem != nil
    }

    var repoRef: String { [repo, number.map { "#\(ChatRefs.formatted($0))" }].compactMap { $0 }.joined(separator: " ") }
}

extension AppStore {
    /// Reads PR status for `urls` from the server (at most once a minute per URL unless `force`). The server answers
    /// from the same cache the Needs-you feed fills, so this never starts a poll of its own on GitHub.
    func refreshPRs(_ urls: [String], force: Bool = false) async {
        guard !demo else { return }
        let now = Date()
        let due = urls.filter { u in
            Links.prPattern.firstMatch(in: u, range: NSRange(location: 0, length: (u as NSString).length)) != nil
                && (force || prStatusAt[u].map { now.timeIntervalSince($0) > 55 } ?? true)
        }
        guard !due.isEmpty else { return }
        for u in due { prStatusAt[u] = now }
        do {
            for pr in try await api.prs(due) { prStatus[pr.url] = pr }
        } catch {
            // An older server without `/prs`, or gh is down: the card keeps what the plan and ledger know.
        }
    }

    /// The card's model for a PR URL: live status first, then the plan (`orchestrator`'s, then any Project's), the
    /// ledger, then the URL alone.
    func prSummary(url: String, orchestrator: Orchestrator? = nil) -> PRSummary {
        let number = Int(url.split(separator: "/").last ?? "")
        let item = attention.values.flatMap { $0 }.first { $0.pr?.url == url && $0.actions.contains("merge") }
        if let p = prStatus[url] {
            return PRSummary(url: url, number: p.number ?? number, repo: p.repo ?? Links.repo(ofPR: url), title: p.title,
                             state: ChipPRState(p.state), checks: p.checks, checkCounts: p.checkCounts, mergeable: p.mergeable,
                             reviewDecision: p.reviewDecision, head: p.head, base: p.base, additions: p.additions,
                             deletions: p.deletions, author: p.author, updatedAt: p.updatedAt, live: true, mergeItem: item)
        }
        let plans = ([orchestrator].compactMap { $0 } + workspaces.flatMap(\.orchestrators)).compactMap { plan(for: $0) }
        var all: [PullRequest] = []
        for p in plans { all += p.pullRequests; if let f = p.finalPr { all.append(f) } }
        let planned = all.first { (pr: PullRequest) -> Bool in pr.url == url || (pr.number == number && pr.url == nil) }
        let ledger = requests.values.flatMap { $0 }.flatMap(\.prs).first { $0.url == url }
        return PRSummary(url: url, number: number, repo: Links.repo(ofPR: url), title: planned?.title ?? ledger?.title,
                         state: planned.map { ChipPRState($0.state) } ?? .unknown, checks: nil, checkCounts: nil,
                         mergeable: nil, reviewDecision: nil, head: nil, base: nil, additions: planned?.additions,
                         deletions: planned?.deletions, author: nil, updatedAt: nil, live: false, mergeItem: item)
    }
}

/// Title, repo and number, the state, checks, mergeability and review, the branch, the diff size, author and age.
struct PRDetail: View {
    var pr: PRSummary

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(systemName: pr.state.symbol)
                    .font(.system(size: 11.5)).foregroundStyle(PRStateBadge.color(pr.state))
                Text(pr.title ?? "Pull request").font(Theme.font(13.5, .semibold)).foregroundStyle(Theme.textStrong)
                    .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 8)
                PRStateBadge(state: pr.state)
            }
            HStack(spacing: 8) {
                Text(pr.repoRef).font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(1)
                if let a = pr.additions { Text("+\(a)").font(Theme.font(12, .medium)).foregroundStyle(Theme.ok).fixedSize() }
                if let d = pr.deletions { Text("−\(d)").font(Theme.font(12, .medium)).foregroundStyle(Theme.destructive).fixedSize() }
                if let head = pr.head {
                    HStack(spacing: 4) {
                        Image(systemName: "arrow.triangle.branch").font(.system(size: 10))
                        Text("\(head) → \(pr.base ?? "main")").font(Theme.mono(11)).lineLimit(1).truncationMode(.middle)
                    }
                    .foregroundStyle(Theme.text)
                }
                Spacer(minLength: 0)
            }
            if pr.live {
                HStack(spacing: 6) {
                    if let checks = pr.checks { ChecksBadge(checks: checks, counts: pr.checkCounts) }
                    if pr.state == .open || pr.state == .draft {
                        if pr.mergeable == false {
                            Pill(text: "Conflicts", fill: Theme.destructive.opacity(0.14), color: Theme.destructive, size: 10.5)
                        } else if pr.mergeable == true {
                            Pill(text: "No conflicts", fill: Theme.ink2, color: Theme.text, size: 10.5)
                        }
                    }
                    switch pr.reviewDecision {
                    case "APPROVED"?: Pill(text: "Approved", fill: Theme.ok.opacity(0.13), color: Theme.ok, size: 10.5)
                    case "CHANGES_REQUESTED"?: Pill(text: "Changes requested", fill: Theme.warning.opacity(0.13), color: Theme.warning, size: 10.5)
                    case "REVIEW_REQUIRED"?: Pill(text: "Review required", fill: Theme.ink2, color: Theme.text, size: 10.5)
                    default: EmptyView()
                    }
                    Spacer(minLength: 0)
                    Text([pr.author, pr.updatedAt.map { "updated \(Fmt.ago($0))" }].compactMap { $0 }.joined(separator: " · "))
                        .font(Theme.font(11.5)).foregroundStyle(Theme.textFaint).lineLimit(1)
                }
            }
        }
    }
}

/// Open, draft, merged (purple) or closed.
struct PRStateBadge: View {
    var state: ChipPRState

    static func color(_ s: ChipPRState) -> Color {
        switch s {
        case .open: return Theme.ok
        case .merged: return Theme.merged
        case .closed: return Theme.destructive
        case .draft, .unknown: return Theme.text
        }
    }

    var body: some View {
        if let label = state.label {
            Pill(text: label.capitalized, fill: state == .draft ? .clear : Self.color(state).opacity(0.15),
                 color: Self.color(state), size: 10.5, dashed: state == .draft)
        }
    }
}

/// The Needs-you card's Merge button (lock, white pill), shared with the chat's PR card.
struct MergeButton: View {
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                Image(systemName: "lock.fill").font(.system(size: 10))
                Text("Merge").font(Theme.font(13, .semibold))
            }
            .foregroundStyle(Theme.page)
            .padding(.horizontal, 14).padding(.vertical, 7)
            .background(Capsule().fill(Theme.textStrong))
        }
        .buttonStyle(.plain)
        .help("Squash-merge after a confirmation")
    }
}

/// A PR under a chat message: `PRDetail`, then Open on GitHub and (open and green, with a Needs-you item) Merge.
/// Re-reads its status when it appears and every minute while it is on screen.
struct PRCard: View {
    @Environment(AppStore.self) private var store
    var url: String
    var orchestrator: Orchestrator?
    @State private var confirmMerge = false

    var body: some View {
        let pr = store.prSummary(url: url, orchestrator: orchestrator)
        VStack(alignment: .leading, spacing: 12) {
            PRDetail(pr: pr)
            HStack(spacing: 8) {
                Button { if let u = URL(string: url) { NSWorkspace.shared.open(u) } } label: {
                    HStack(spacing: 5) {
                        Image(systemName: "arrow.up.right.square").font(.system(size: 11))
                        Text("Open on GitHub")
                    }
                }
                .buttonStyle(QuietButtonStyle(fill: Theme.ink3, foreground: Theme.text, size: 12.5))
                Spacer()
                if pr.canMerge, let item = pr.mergeItem {
                    MergeButton { confirmMerge = true }
                        .confirmationDialog("Squash-merge \(pr.repoRef)?", isPresented: $confirmMerge, titleVisibility: .visible) {
                            Button("Squash and merge") { store.merge(item) }
                            Button("Cancel", role: .cancel) {}
                        } message: { Text(pr.title ?? url) }
                }
            }
        }
        .padding(.horizontal, 14).padding(.vertical, 12)
        .frame(maxWidth: 620, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: Theme.radiusMd).fill(Theme.ink1))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusMd).strokeBorder(Theme.lineFaint))
        .task(id: url) {
            while !Task.isCancelled {
                await store.refreshPRs([url])
                try? await Task.sleep(for: .seconds(60))
            }
        }
    }
}
