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
                Text(pr.title ?? "Pull request").font(Theme.font(15, .semibold)).tracking(-0.15).foregroundStyle(Theme.textStrong)
                    .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 8)
                OpenBoardButton(repo: pr.repo, number: pr.number, url: pr.url)
                PRStateBadge(state: pr.state)
            }
            HStack(spacing: 8) {
                Text(pr.repoRef).font(Theme.mono(11.5)).foregroundStyle(Theme.text).lineLimit(1)
                if let a = pr.additions { Text("+\(a)").font(Theme.mono(11.5, .medium)).foregroundStyle(Theme.ok).fixedSize() }
                if let d = pr.deletions { Text("−\(d)").font(Theme.mono(11.5, .medium)).foregroundStyle(Theme.destructive).fixedSize() }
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
                        .font(Theme.font(11.5)).foregroundStyle(Theme.text).lineLimit(1)
                }
                .motionTransition(Motion.item)
            }
        }
        // Live status arriving, and the state or the checks changing, settle in rather than jump.
        .motion(value: pr.live)
        .motion(Motion.quick, value: pr.state)
        .motion(Motion.quick, value: pr.checks)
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

/// The Needs-you card's Merge button (lock, white pill), shared with the chat's PR card. `MergeControl`'s first step.
struct MergeButton: View {
    /// "Merge anyway" on a PR whose checks failed only because Actions couldn't run (`MergeButtonState.blockedInfra`).
    var title = "Merge"
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                Image(systemName: "lock.fill").font(.system(size: 10))
                Text(title).font(Theme.font(13, .semibold)).lineLimit(1).fixedSize()
            }
        }
        // Aqua redesign: a PR that is ready is waiting on you, so Merge is the one aqua button (the mocks' `Merge`
        // pill, `field` with `onField` text). It was a white pill.
        .buttonStyle(MergePillStyle(horizontal: 14))
        .help("Squash-merge (asks to confirm in place)")
    }
}

/// A card's merge state from the store (`AppStore.mergeProgress`), after the inline confirm.
enum MergeProgress: Equatable {
    case merging, merged
    case failed(String)
}

/// A refused or failed merge as the card shows it (`AppStore.mergeFailures`): one plain line, and `gh`'s own words for
/// a Details disclosure only.
struct MergeFailure: Equatable {
    var message: String
    var detail: String?
}

/// What `MergeControl` shows: the store's progress wins over the local armed flag, and a failure shows until it is re-armed.
enum MergeControlPhase: Equatable {
    case idle, confirming, merging, merged
    case failed(String)

    /// The confirm row reverts to the Merge button after this long without an answer.
    static let autoRevert: Duration = .seconds(5)

    static func of(armed: Bool, progress: MergeProgress?) -> MergeControlPhase {
        switch progress {
        case .merging?: return .merging
        case .merged?: return .merged
        case .failed(let e)?: return armed ? .confirming : .failed(e)
        case nil: return armed ? .confirming : .idle
        }
    }
}

/// The confirm row's buttons, left to right after the "Squash-merge #n?" prompt. The primary action goes last, as macOS
/// dialogs do: × then Confirm.
enum MergeConfirmButton: CaseIterable {
    case cancel, confirm

    static let order: [MergeConfirmButton] = [.cancel, .confirm]
}

/// Merge with an inline two-step confirm (no alert): Merge turns into "Squash-merge #n? [×] [Confirm]" in place.
/// Return confirms and Esc cancels while it has focus; it reverts after `autoRevert` or when focus leaves. Then a spinner,
/// "Merged" or the error (with Retry) on the same card. Shared by the Needs-you card and the chat's PR card.
struct MergeControl: View {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var snapshot
    var item: AttentionItem
    /// "#11", in the confirm prompt.
    var label: String
    /// `owner/repo #n · title`, the confirm's tooltip.
    var detail: String
    /// "Merge anyway": checks failed only because Actions couldn't run. Same inline confirm, worded for the override, and
    /// `anyway` goes to the server, which re-reads the runs before it lets the PR through.
    var anyway = false
    /// The confirm row is showing. The card owns it so it can make room (the Needs-you footer hides Dismiss meanwhile).
    @Binding var armed: Bool
    @FocusState private var focused: Bool

    var body: some View {
        let phase = MergeControlPhase.of(armed: armed, progress: store.mergeProgress[AppStore.mergeKey(item)])
        Group {
            switch phase {
            case .idle:
                MergeButton(title: anyway ? "Merge anyway" : "Merge") { armed = true }
            case .confirming:
                confirmRow
            case .merging:
                HStack(spacing: 7) {
                    Spinner(size: 12, color: Theme.textStrong)
                    Text("Merging \(label)…").font(Theme.font(12.5, .medium)).foregroundStyle(Theme.text)
                }
                .padding(.vertical, 7)
            case .merged:
                HStack(spacing: 6) {
                    Image(systemName: "checkmark.circle.fill").font(.system(size: 12)).foregroundStyle(Theme.merged)
                    Text("Merged \(label)").font(Theme.font(12.5, .semibold)).foregroundStyle(Theme.textStrong)
                }
                .padding(.vertical, 7)
            case .failed:
                // The error itself is `MergeErrorLine`, full width on the card; here only the way back in.
                Button { armed = true } label: {
                    HStack(spacing: 5) {
                        Image(systemName: "arrow.clockwise").font(.system(size: 10.5, weight: .semibold))
                        Text("Retry merge")
                    }
                }
                .buttonStyle(ChatButtonStyle(kind: .outline, size: 12.5))
            }
        }
        .motionTransition(Motion.item)
        .id(Self.phaseKey(phase))
        .motion(value: phase)
    }

    /// One identity per phase, so a phase change swaps the control through its transition. A failure's text is left
    /// out: a changed message is the same phase.
    private static func phaseKey(_ phase: MergeControlPhase) -> Int {
        switch phase {
        case .idle: return 0
        case .confirming: return 1
        case .merging: return 2
        case .merged: return 3
        case .failed: return 4
        }
    }

    private var confirmRow: some View {
        HStack(spacing: 8) {
            // The words give way before the number does: "Squash-merge #99999?", then "Merge #99999?" on a narrow card.
            ViewThatFits(in: .horizontal) {
                ForEach(anyway ? ["Merge \(label) with failing checks?", "Merge \(label) anyway?"] : ["Squash-merge \(label)?", "Merge \(label)?"], id: \.self) { words in
                    Text(words).font(Theme.font(12.5, .medium)).foregroundStyle(Theme.textStrong).lineLimit(1).fixedSize()
                }
                Text("\(label)?").font(Theme.font(12.5, .medium)).foregroundStyle(Theme.textStrong).lineLimit(1)
            }
            ForEach(MergeConfirmButton.order, id: \.self) { button in
                switch button {
                case .cancel: cancelButton
                case .confirm: confirmButton
                }
            }
        }
        .focusable(!snapshot)
        .focusEffectDisabled()
        .focused($focused)
        .onKeyPress(.return) { confirm(); return .handled }
        .onKeyPress(.escape) { cancel(); return .handled }
        .onChange(of: focused) { _, now in
            // Focus left (a click elsewhere, another field): revert, after a beat so a click on Confirm lands first.
            guard !now else { return }
            Task {
                try? await Task.sleep(for: .milliseconds(250))
                if !focused { armed = false }
            }
        }
        .task {
            // Restarts each time the row appears, so a re-arm gets the full window.
            guard !snapshot else { return }
            focused = true
            try? await Task.sleep(for: MergeControlPhase.autoRevert)
            if !Task.isCancelled { armed = false }
        }
    }

    private var confirmButton: some View {
        Button(action: confirm) {
            HStack(spacing: 5) {
                Image(systemName: "lock.open.fill").font(.system(size: 10))
                Text("Confirm").font(Theme.font(13, .semibold)).lineLimit(1).fixedSize()
            }
        }
        .buttonStyle(MergePillStyle(horizontal: 12))
        .focusable(false)
        .help("Squash-merge \(detail) (Return)")
    }

    private var cancelButton: some View {
        Button(action: cancel) {
            Image(systemName: "xmark").font(.system(size: 10.5, weight: .semibold)).foregroundStyle(Theme.text)
                .frame(width: 28, height: 28)
                .overlay(Circle().strokeBorder(Theme.line))
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .focusable(false)
        .help("Cancel (Esc)")
        .accessibilityLabel("Cancel the merge")
    }

    private func confirm() {
        armed = false
        store.merge(item, anyway: anyway)
    }

    private func cancel() { armed = false }
}

/// The failed merge's error, full width on the card above its buttons (the button row has no room for it): one plain
/// line ("Can't merge: it conflicts with main."), with what `gh` said behind a Details toggle, never on the card itself.
struct MergeErrorLine: View {
    @Environment(AppStore.self) private var store
    var item: AttentionItem?
    @State private var showDetail = false

    var body: some View {
        if let item, let failure = failure(item) {
            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 10.5)).foregroundStyle(Theme.warning)
                    Text(failure.message).font(Theme.font(12, .medium)).foregroundStyle(Theme.textStrong)
                        .lineLimit(2).fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 4)
                    if failure.detail != nil {
                        Button(showDetail ? "Hide details" : "Details") { chatAnimate { showDetail.toggle() } }
                            .buttonStyle(.plain)
                            .font(Theme.font(11.5)).foregroundStyle(Theme.text)
                            .fixedSize()
                    }
                }
                if showDetail, let detail = failure.detail {
                    Text(detail).font(.system(size: 11, design: .monospaced)).foregroundStyle(Theme.text)
                        .lineLimit(8).fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .motionTransition(Motion.item)
                }
            }
            .motionTransition(Motion.item)
        }
    }

    /// The store's failure; a bare `.failed` (a snapshot, an older path) shows its text as the line.
    private func failure(_ item: AttentionItem) -> MergeFailure? {
        let key = AppStore.mergeKey(item)
        if let f = store.mergeFailures[key] { return f }
        if case .failed(let error)? = store.mergeProgress[key] { return MergeFailure(message: error, detail: nil) }
        return nil
    }
}

/// A PR under a chat message: `PRDetail`, then Review (the in-app viewer, `showPR`), Open on GitHub and (open and green,
/// with a Needs-you item) Merge.
/// Re-reads its status when it appears and every minute while it is on screen.
struct PRCard: View {
    @Environment(AppStore.self) private var store
    var url: String
    /// The Project whose plan the card reads first. An id, not the Orchestrator: its Verdict and activity change often.
    var orchestratorId: String?
    /// The inline merge confirm is showing (`MergeControl`); `--render-merge-confirm` starts it true.
    @State var mergeArmed = false

    var body: some View {
        let pr = store.prSummary(url: url, orchestrator: orchestratorId.flatMap(store.orchestrator))
        VStack(alignment: .leading, spacing: 12) {
            PRDetail(pr: pr)
            MergeErrorLine(item: pr.mergeItem)
            HStack(spacing: 8) {
                Button { store.showPR(url: url, workspaceId: nil, orchestratorId: orchestratorId) } label: {
                    HStack(spacing: 5) {
                        Image(systemName: "text.bubble").font(.system(size: 11))
                        Text("Review")
                    }
                }
                .buttonStyle(ChatButtonStyle(kind: .ink, size: 12.5))
                .help("Open it in the PR viewer: diff, comments, checks")
                Button { if let u = URL(string: url) { NSWorkspace.shared.open(u) } } label: {
                    HStack(spacing: 5) {
                        Image(systemName: "arrow.up.right.square").font(.system(size: 11))
                        Text("Open on GitHub")
                    }
                }
                .buttonStyle(ChatButtonStyle(kind: .outline, size: 12.5))
                Spacer()
                // Stays after the merge (the PR is no longer open) so the card shows the ✓ or the error.
                if let item = pr.mergeItem, pr.canMerge || store.mergeProgress[AppStore.mergeKey(item)] != nil {
                    MergeControl(item: item, label: pr.number.map { "#\($0)" } ?? "this PR",
                                 detail: [pr.repoRef, pr.title].compactMap { $0 }.joined(separator: " · "), armed: $mergeArmed)
                }
            }
        }
        .padding(.horizontal, 18).padding(.vertical, 16)
        .frame(maxWidth: 620, alignment: .leading)
        .chatCard()
        .motion(value: store.mergeFailures[pr.mergeItem.map(AppStore.mergeKey) ?? ""] != nil)
        .task(id: url) {
            while !Task.isCancelled {
                await store.refreshPRs([url])
                try? await Task.sleep(for: .seconds(60))
            }
        }
    }
}

/// The Merge and Confirm pills (Aqua redesign): the aqua field with `onField` text, a little darker when pressed.
struct MergePillStyle: ButtonStyle {
    var horizontal: CGFloat

    func makeBody(configuration: Configuration) -> some View { Styled(configuration: configuration, horizontal: horizontal) }

    private struct Styled: View {
        var configuration: Configuration
        var horizontal: CGFloat
        @State private var hover = false

        var body: some View {
            configuration.label
                .foregroundStyle(Theme.onField)
                .padding(.horizontal, horizontal).padding(.vertical, 7)
                .background(Capsule().fill(Theme.field))
                .overlay(Capsule().strokeBorder(Theme.onFieldLine.opacity(hover ? 1 : 0)))
                .contentShape(Capsule())
                .opacity(configuration.isPressed ? 0.8 : 1)
                .scaleEffect(configuration.isPressed ? 0.97 : 1)
                .onHover { hover = $0 }
                .motion(Motion.quick, value: hover)
                .motion(Motion.quick, value: configuration.isPressed)
        }
    }
}
