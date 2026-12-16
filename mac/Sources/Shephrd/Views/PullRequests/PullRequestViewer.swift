import AppKit
import SwiftUI
import WebKit

/// The in-app PR viewer: full size over the page area (`RootView`, like `ArtifactViewer`), covering the chat and the
/// right column, with the side chat hidden. A toolbar (title, `#n · state · checks · author · branch`, the owning
/// Session's chip, Merge, Open on GitHub, with Back leading), then Conversation / Files changed / Checks, and the review bar
/// (Comment / Approve / Request changes, a summary, the pending line comments, Send to Session). Back, Esc or ⌘[ closes it;
/// so does picking another page.
struct PullRequestViewer: View {
    @Environment(AppStore.self) private var store
    @Environment(\.colorScheme) private var scheme
    var onClose: () -> Void
    @State private var model: PRViewerModel
    /// The merge method waiting for its confirmation (`squash`, `merge`, `rebase`).
    @State private var confirmMerge: String?
    /// Back or Esc with an unsent review: asks whether to keep it for later or discard it.
    @State private var confirmClose = false

    /// `draft`: what was being written the last time this PR was open (`AppStore.prDrafts`); `saveDraft` keeps it there.
    init(ref: PRRef, api: APIClient, demo: Bool = false, draft: PRReviewDraft? = nil, saveDraft: ((PRReviewDraft?) -> Void)? = nil,
         onClose: @escaping () -> Void) {
        self.onClose = onClose
        let model = PRViewerModel(ref: ref, api: api, demo: demo, detail: demo ? PRViewerFixtures.detail(url: ref.url) : nil)
        if demo { model.tab = PRViewerFixtures.startTab }
        model.restore(draft)
        model.onDraftChange = saveDraft
        _model = State(initialValue: model)
    }

    /// Back, Esc and ⌘[: straight away with nothing unsent, else ask (the draft is kept either way unless you discard it).
    private func close() {
        if model.hasUnsent { confirmClose = true } else { onClose() }
    }

    /// Off-screen renders and tests: a model built by the caller.
    init(model: PRViewerModel, onClose: @escaping () -> Void = {}) {
        self.onClose = onClose
        _model = State(initialValue: model)
    }

    var body: some View {
        VStack(spacing: 0) {
            toolbar
            tabBar
            Rectangle().fill(Theme.line).frame(height: 1)
            ZStack {
                if let d = model.detail {
                    page(d)
                } else if let e = model.loadError {
                    failure(e)
                } else {
                    ProgressView().controlSize(.small).frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            if model.detail != nil, model.tab != .checks {
                Rectangle().fill(Theme.line).frame(height: 1)
                PRReviewBar(model: model)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.surface)
        .overlay(alignment: .top) {
            if let n = model.notice {
                PRNotice(text: n, error: model.noticeIsError)
                    .padding(.top, 108)
                    .motionTransition(Motion.overlay)
            }
        }
        .motion(Motion.standard, value: model.notice)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Pull request: \(model.detail?.title ?? "#\(model.ref.number)")")
        .task { model.setDark(scheme == .dark); await model.load() }
        .onChange(of: scheme) { model.setDark(scheme == .dark) }
        .onDisappear { model.diff.tearDown() }
        .confirmationDialog(confirmTitle, isPresented: Binding(get: { confirmMerge != nil }, set: { if !$0 { confirmMerge = nil } }), titleVisibility: .visible, presenting: confirmMerge) { method in
            Button(Self.mergeLabel(method)) { merge(method, deleteBranch: true) }
            Button("\(Self.mergeLabel(method)), keep the branch") { merge(method, deleteBranch: false) }
            Button("Cancel", role: .cancel) {}
        } message: { _ in
            Text("\(model.detail?.headRef ?? "The branch") goes into \(model.detail?.baseRef ?? "the base") on GitHub.")
        }
        .confirmationDialog(unsentTitle, isPresented: $confirmClose, titleVisibility: .visible) {
            Button("Keep it for later") { onClose() }
            Button("Discard", role: .destructive) { model.discardDraft(); onClose() }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Nothing of it is on GitHub yet. Kept, it is here when you open this PR again.")
        }
    }

    private func merge(_ method: String, deleteBranch: Bool) {
        Task { await model.merge(method: method, deleteBranch: deleteBranch) }
    }

    private var unsentTitle: String {
        let n = model.pending.count
        return n > 0 ? "Close with \(n) pending comment\(n == 1 ? "" : "s") not sent?" : "Close with an unsent review or comment?"
    }

    private var confirmTitle: String { "Merge #\(model.ref.number) into \(model.detail?.baseRef ?? "the base")?" }
    static func mergeLabel(_ method: String) -> String {
        switch method {
        case "merge": return "Create a merge commit"
        case "rebase": return "Rebase and merge"
        default: return "Squash and merge"
        }
    }

    @ViewBuilder private func page(_ d: PullRequestDetail) -> some View {
        switch model.tab {
        case .conversation: PRConversationView(model: model, detail: d)
        case .files:
            ZStack {
                PRDiffWebView(webView: model.diff.webView)
                if let f = model.diff.failure { failure(f, retry: { model.diff.reload() }) }
            }
        case .checks: PRChecksView(detail: d)
        }
    }

    private func failure(_ text: String, retry: (() -> Void)? = nil) -> some View {
        VStack(spacing: 10) {
            Image(systemName: "exclamationmark.triangle").font(.system(size: 22)).foregroundStyle(Theme.warning)
            Text("Couldn't load this pull request").font(Theme.font(14, .semibold)).foregroundStyle(Theme.textStrong)
            Text(text).font(Theme.font(12.5)).foregroundStyle(Theme.text).multilineTextAlignment(.center).frame(maxWidth: 420)
            HStack(spacing: 8) {
                Button("Try again") { if let retry { retry() } else { Task { await model.load(fresh: true) } } }
                    .buttonStyle(OutlineCapsuleButtonStyle())
                Button("Open on GitHub") { openOnGitHub() }.buttonStyle(OutlineCapsuleButtonStyle())
            }
        }
        .padding(28)
        .background(Theme.sheet, in: RoundedRectangle(cornerRadius: Theme.radiusCard, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusCard, style: .continuous).strokeBorder(Theme.line))
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: Toolbar

    private var toolbar: some View {
        HStack(spacing: 8) {
            // Back shares the title's baseline, so it reads as part of the title row, not the two-line block.
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                ViewerBackButton { close() }
                PRViewerStateBadge(state: model.detail?.state ?? "open", draft: model.detail?.draft ?? false)
                VStack(alignment: .leading, spacing: 2) {
                    Text(model.detail?.title ?? "Pull request #\(model.ref.number)")
                        .font(Theme.font(15, .bold)).tracking(-0.3).foregroundStyle(Theme.textStrong).lineLimit(1).truncationMode(.tail)
                    subtitle.font(Theme.font(11.5)).foregroundStyle(Theme.text).lineLimit(1).truncationMode(.middle)
                }
                .frame(minWidth: 170, alignment: .leading)
                .layoutPriority(1)
            }
            .layoutPriority(1)
            Spacer(minLength: 12)
            sessionChip
            if model.loading { ProgressView().controlSize(.small).scaleEffect(0.7).frame(width: 18) }
            mergeButton.fixedSize()
            Button { openOnGitHub() } label: { Label("GitHub", systemImage: "arrow.up.right.square") }
                .buttonStyle(OutlineCapsuleButtonStyle())
                .help("Open on GitHub")
                .fixedSize()
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .background { shortcuts }
    }

    private var subtitle: Text {
        var parts: [Text] = [Text("#\(model.ref.number)").monospacedDigit(), Text(model.ref.repo)]
        if let d = model.detail {
            if let c = PRChecksSummary.word(d) { parts.append(Text(c.text).foregroundColor(c.color)) }
            if let a = d.author { parts.append(Text(a)) }
            parts.append(Text("\(d.headRef) → \(d.baseRef)"))
            parts.append(Text("+\(d.additions)").foregroundColor(Theme.ok) + Text(" −\(d.deletions)").foregroundColor(Theme.destructive))
        }
        return parts.dropFirst().reduce(parts[0]) { $0 + Text("  ·  ").foregroundColor(Theme.textFaint) + $1 }
    }

    /// The Session that raised the PR: a chip that goes to its tab (live) or its transcript (closed).
    @ViewBuilder private var sessionChip: some View {
        let link = model.detail?.session
        let liveId = link?.orchestratorId ?? model.ref.orchestratorId
        let name = link?.name ?? liveId.flatMap { store.orchestrator($0)?.name }
        if let name, !name.isEmpty {
            Button {
                if let liveId, store.orchestrator(liveId) != nil { store.jump(to: liveId) }
                else if let c = link?.closedId.flatMap(store.closedSession) { store.openClosed(c) }
                else { store.toast = "That Session isn't open any more" }
            } label: {
                HStack(spacing: 5) {
                    Circle().fill(link?.live == false ? Theme.textFaint : Theme.ok).frame(width: 6, height: 6)
                    Text(name).lineLimit(1).truncationMode(.tail)
                    Image(systemName: "arrow.right").font(.system(size: 9, weight: .semibold)).foregroundStyle(Theme.textFaint)
                }
                .frame(maxWidth: 200)
            }
            .buttonStyle(OutlineCapsuleButtonStyle())
            .help(link?.live == false ? "Raised by \(name) (closed). Writing here reopens it." : "Raised by \(name). Go to the Session")
        }
    }

    /// Merge steps back to an outline capsule while a review is being written, so Submit review is the one ink button.
    @ViewBuilder private var mergeButton: some View {
        if model.reviewInProgress {
            mergeMenu.buttonStyle(OutlineCapsuleButtonStyle())
        } else {
            mergeMenu.buttonStyle(InkCapsuleButtonStyle())
        }
    }

    private var mergeMenu: some View {
        Menu {
            Button("Squash and merge") { confirmMerge = "squash" }
            Button("Create a merge commit") { confirmMerge = "merge" }
            Button("Rebase and merge") { confirmMerge = "rebase" }
        } label: {
            Text(model.merging ? "Merging…" : "Merge")
        } primaryAction: {
            confirmMerge = "squash"
        }
        .menuStyle(.button)
        .disabled(!model.canMerge)
        .help(mergeHelp)
    }

    private var mergeHelp: String {
        guard let d = model.detail else { return "Merge" }
        if d.state == "merged" { return "Already merged" }
        if d.state != "open" { return "This PR is closed" }
        if d.draft { return "A draft can't be merged" }
        if d.mergeable == false { return "It conflicts with \(d.baseRef)" }
        if d.viewerCanMerge == false { return "\(d.viewer ?? "This login") can't merge here" }
        return "Squash and merge (the arrow has the other methods)"
    }

    private var tabBar: some View {
        HStack(spacing: 4) {
            ForEach(PRViewerModel.Tab.allCases) { t in
                Button { model.tab = t } label: {
                    HStack(spacing: 5) {
                        Text(t.title)
                        if let n = count(t) {
                            Text("\(n)").font(Theme.font(11, .semibold)).monospacedDigit().foregroundStyle(Theme.text)
                                .padding(.horizontal, 6).padding(.vertical, 1)
                                .background(Capsule().fill(Theme.ink2))
                        }
                    }
                    .font(Theme.font(13, model.tab == t ? .semibold : .regular))
                    .foregroundStyle(model.tab == t ? Theme.textStrong : Theme.text)
                    .padding(.horizontal, 10).padding(.vertical, 6)
                    .background(Capsule().fill(model.tab == t ? Theme.ink3 : .clear))
                    .contentShape(Capsule())
                }
                .buttonStyle(.plain)
            }
            Spacer()
        }
        .padding(.horizontal, 14)
        .padding(.bottom, 8)
    }

    private func count(_ t: PRViewerModel.Tab) -> Int? {
        guard let d = model.detail else { return nil }
        switch t {
        case .conversation: return d.comments.count + d.reviews.filter { !$0.body.isEmpty || $0.state != "COMMENTED" }.count + d.threads.count
        case .files: return d.changedFiles
        case .checks: return d.checks.isEmpty ? nil : d.checks.count
        }
    }

    /// ⌘R reloads, ⌘1-3 pick a tab, Esc closes (not while the ⌘K palette has the key).
    private var shortcuts: some View {
        ZStack {
            Button("") { Task { await model.load(fresh: true) } }.keyboardShortcut("r", modifiers: .command)
            Button("") { model.tab = .conversation }.keyboardShortcut("1", modifiers: .command)
            Button("") { model.tab = .files }.keyboardShortcut("2", modifiers: .command)
            Button("") { model.tab = .checks }.keyboardShortcut("3", modifiers: .command)
            Button("") { close() }.keyboardShortcut(.cancelAction).disabled(store.showPalette || confirmClose || confirmMerge != nil)
            Button("") { close() }.keyboardShortcut("[", modifiers: .command).disabled(store.showPalette || confirmClose || confirmMerge != nil)
        }
        .buttonStyle(.plain)
        .frame(width: 0, height: 0)
        .opacity(0)
        .accessibilityHidden(true)
    }

    private func openOnGitHub() {
        if let u = URL(string: model.detail?.url ?? model.ref.url) ?? model.ref.githubURL { NSWorkspace.shared.open(u) }
    }
}

// MARK: - Pieces

/// Open / Draft / Merged / Closed, GitHub's colours in the app's palette.
struct PRViewerStateBadge: View {
    var state: String
    var draft: Bool

    var body: some View {
        let (label, symbol, color): (String, String, Color) = {
            if state == "merged" { return ("Merged", "arrow.triangle.merge", Theme.merged) }
            if state == "closed" { return ("Closed", "xmark.circle", Theme.destructive) }
            if draft || state == "draft" { return ("Draft", "arrow.triangle.pull", Theme.textFaint) }
            return ("Open", "arrow.triangle.pull", Theme.ok)
        }()
        return HStack(spacing: 4) {
            Image(systemName: symbol).font(.system(size: 11, weight: .semibold))
            Text(label).font(Theme.font(12, .semibold))
        }
        .foregroundStyle(color)
        .padding(.horizontal, 9).frame(height: 24)
        .background(Capsule().fill(color.opacity(0.14)))
        .fixedSize()
    }
}

enum PRChecksSummary {
    /// "checks passing" / "2 failing" / "checks running", from the rollup; nil with no checks.
    static func word(_ d: PullRequestDetail) -> (text: String, color: Color)? {
        guard d.checksState != nil || !d.checks.isEmpty else { return nil }
        let failing = d.checks.filter { PRCheckStyle.of($0) == .failing }.count
        if failing > 0 { return ("\(failing) failing", Theme.destructive) }
        switch d.checksState {
        case "success": return ("checks passing", Theme.ok)
        case "failure", "error": return ("checks failing", Theme.destructive)
        default: return ("checks running", Theme.warning)
        }
    }
}

/// The toast-like line under the toolbar after a write.
struct PRNotice: View {
    var text: String
    var error: Bool
    var body: some View {
        HStack(spacing: 7) {
            Image(systemName: error ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                .foregroundStyle(error ? Theme.warning : Theme.ok)
            Text(text).font(Theme.font(12.5, .medium)).foregroundStyle(Theme.textStrong).lineLimit(2)
        }
        .padding(.horizontal, 14).padding(.vertical, 8)
        .background(Capsule().fill(Theme.sheet))
        .overlay(Capsule().strokeBorder(Theme.line))
        .shadow(color: .black.opacity(0.12), radius: 10, y: 3)
        .frame(maxWidth: 560)
    }
}

/// The bottom bar as a composer card: the summary field on top, then a footer with the quiet verdict control, the
/// pending line-comment chip, the "Send to" switch and Submit review, the one ink capsule.
struct PRReviewBar: View {
    @Bindable var model: PRViewerModel
    @Environment(\.renderingSnapshot) private var snapshot
    @FocusState private var focused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            // An AppKit-backed field doesn't draw off screen: the snapshot shows the draft as text.
            Group {
                if snapshot {
                    Text(model.reviewBody.isEmpty ? placeholder : model.reviewBody)
                        .foregroundStyle(model.reviewBody.isEmpty ? Theme.textFaint : Theme.textStrong)
                        .frame(maxWidth: .infinity, alignment: .leading)
                } else {
                    TextField(placeholder, text: $model.reviewBody, axis: .vertical)
                        .textFieldStyle(.plain)
                        .lineLimit(2...6)
                        .focused($focused)
                }
            }
            .font(Theme.font(13))
            .padding(.horizontal, 14).padding(.top, 12).padding(.bottom, 8)
            .frame(minHeight: 52, alignment: .topLeading)
            .disabled(model.submittingReview)
            // One row when it fits; narrower, the verdict and chip on one row, the switch under it and Submit at the trailing edge.
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 10) { verdict; chip; Spacer(minLength: 8); sendTo; divider; submit }
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 10) { verdict; chip; Spacer(minLength: 0) }
                    HStack(spacing: 10) { sendTo; Spacer(minLength: 8); submit }
                }
            }
            .padding(.horizontal, 12).padding(.bottom, 10)
        }
        .background(RoundedRectangle(cornerRadius: Theme.radiusCard, style: .continuous).fill(Theme.ink2))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusCard, style: .continuous)
            .strokeBorder(focused ? Theme.accent : Theme.line, lineWidth: focused ? 1.5 : 1))
        .motion(Motion.quick, value: focused)
        .padding(.horizontal, 16).padding(.vertical, 10)
        .background(Theme.surface)
    }

    private var verdict: some View {
        PRVerdictControl(selection: $model.reviewEvent).disabled(model.submittingReview)
    }

    @ViewBuilder private var chip: some View {
        if !model.pending.isEmpty { pendingChip }
    }

    private var sendTo: some View {
        HStack(spacing: 6) {
            Toggle("Send to Session", isOn: $model.sendToSession)
                .labelsHidden()
                .toggleStyle(MiniSwitchToggleStyle())
            Text("Send to").foregroundStyle(Theme.textFaint).fixedSize()
            // Capped, not framed: a `.frame(maxWidth:)` still reports the whole name as its ideal width, which made
            // `ViewThatFits` fall back to two rows for a long name and left a gap after a short one.
            CappedWidth(max: 220) {
                Text(model.sessionName ?? "Session").foregroundStyle(Theme.textStrong)
                    .lineLimit(1).truncationMode(.middle)
            }
            .help(model.sessionName ?? "Session")
        }
        .font(Theme.font(12))
        .help("Also send what you write here to the Session that raised this PR, so it can make the changes")
        .layoutPriority(-1)
    }

    private var divider: some View { Rectangle().fill(Theme.line).frame(width: 1, height: 16) }

    private var submit: some View {
        Button {
            Task { await model.submitReview() }
        } label: {
            HStack(spacing: 6) {
                if model.submittingReview { Spinner(size: 10, color: Theme.onInk) }
                Text(model.submittingReview ? "Submitting…" : "Submit review")
            }
        }
        .buttonStyle(InkCapsuleButtonStyle())
        .disabled(!model.canSubmitReview)
        .keyboardShortcut(.return, modifiers: [.command, .shift])
        .fixedSize()
        .help(model.canSubmitReview ? "Submit the review (⇧⌘↩)" : "Write a summary or add a line comment first")
    }

    private var pendingChip: some View {
        let older = model.pendingOnOlderHead
        let color = older ? Theme.warning : Theme.accent
        let n = model.pending.count
        let count = n == 1 ? "1 line comment" : "\(n) line comments"
        return Text(older ? "\(count) · older commit" : count)
            .font(Theme.font(12, .semibold)).foregroundStyle(color)
            .lineLimit(1)
            .padding(.horizontal, 8).frame(height: 22)
            .background(Capsule().fill(color.opacity(0.14)))
            .help(older
                  ? "Written before the branch moved on: the review goes to the commit they were written against, so they land on the lines you saw"
                  : "Line comments added to this review; they are sent with it")
    }

    private var placeholder: String {
        switch model.reviewEvent {
        case .approve: return "Approve, optionally with a note"
        case .requestChanges: return "What needs to change"
        case .comment: return model.pending.isEmpty ? "Review summary" : "Review summary (optional)"
        }
    }
}

/// A width cap that also caps the ideal width: it proposes at most `max` to its content and takes the content's size.
struct CappedWidth: Layout {
    var max: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard let child = subviews.first else { return .zero }
        return child.sizeThatFits(ProposedViewSize(width: min(proposal.width ?? max, max), height: proposal.height))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews.first?.place(at: bounds.origin, proposal: ProposedViewSize(width: bounds.width, height: bounds.height))
    }
}

/// A mini switch drawn in SwiftUI: the accent track when on, and it draws off screen (an AppKit switch renders off there).
struct MiniSwitchToggleStyle: ToggleStyle {
    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View {
        let on = configuration.isOn
        Button { configuration.isOn.toggle() } label: {
            Capsule().fill(on ? Theme.accent : Theme.ink4)
                .frame(width: 26, height: 15)
                .overlay(alignment: on ? .trailing : .leading) {
                    Circle().fill(.white).shadow(color: .black.opacity(0.25), radius: 0.5, y: 0.5).padding(2)
                }
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .opacity(enabled ? 1 : 0.5)
        .motion(Motion.quick, value: on)
        .accessibilityRepresentation { Toggle(isOn: configuration.$isOn) { configuration.label } }
    }
}

/// The small verdict control: a quiet 24 pt track, the chosen verdict raised on it.
struct PRVerdictControl: View {
    @Binding var selection: PRViewerModel.ReviewEvent
    @Environment(\.isEnabled) private var enabled

    var body: some View {
        HStack(spacing: 2) {
            ForEach(PRViewerModel.ReviewEvent.allCases) { e in
                let on = selection == e
                let iconColor: Color = (on && e == .approve) ? Theme.ok : Theme.textFaint
                Button { selection = e } label: {
                    HStack(spacing: 5) {
                        if let symbol = e.symbol {
                            Image(systemName: symbol).font(.system(size: 10.5, weight: .semibold))
                                .foregroundStyle(iconColor)
                        }
                        Text(e.title).font(Theme.font(12, on ? .semibold : .medium))
                    }
                    .foregroundStyle(on ? Theme.textStrong : Theme.text)
                    .lineLimit(1)
                    .padding(.horizontal, 10).frame(height: 20)
                    .background(RoundedRectangle(cornerRadius: Theme.radiusSm, style: .continuous).fill(on ? Theme.ink3 : .clear))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(on ? .isSelected : [])
            }
        }
        .padding(2).frame(height: 24)
        .background(RoundedRectangle(cornerRadius: Theme.radiusMd, style: .continuous).fill(Theme.ink1))
        .opacity(enabled ? 1 : 0.5)
        .motion(Motion.quick, value: selection)
        .fixedSize()
    }
}

/// The Checks tab: each check on the head commit.
struct PRChecksView: View {
    var detail: PullRequestDetail

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                if detail.checks.isEmpty {
                    Text("No checks on this commit.").font(Theme.font(13)).foregroundStyle(Theme.textFaint).padding(.vertical, 40).frame(maxWidth: .infinity)
                }
                ForEach(Array(sorted.enumerated()), id: \.offset) { i, c in
                    if i > 0 { Rectangle().fill(Theme.line).frame(height: 1) }
                    row(c)
                }
                if detail.truncated.checks {
                    Text("More checks on GitHub").font(Theme.font(12)).foregroundStyle(Theme.textFaint).padding(.top, 10)
                }
            }
            .padding(.horizontal, 20).padding(.vertical, 14)
            .frame(maxWidth: 900, alignment: .leading)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private var sorted: [PrCheck] {
        detail.checks.sorted { PRCheckStyle.of($0).rank < PRCheckStyle.of($1).rank }
    }

    private func row(_ c: PrCheck) -> some View {
        let s = PRCheckStyle.of(c)
        return HStack(spacing: 10) {
            Image(systemName: s.symbol).foregroundStyle(s.color).frame(width: 16)
            VStack(alignment: .leading, spacing: 1) {
                Text(c.name).font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong).lineLimit(1)
                Text([c.workflow, s.word(c)].compactMap { $0 }.joined(separator: " · ")).font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(1)
            }
            Spacer()
            if let u = c.url.flatMap(URL.init(string:)) {
                Button("Details") { NSWorkspace.shared.open(u) }.buttonStyle(OutlineCapsuleButtonStyle(size: 12, height: 24))
            }
        }
        .padding(.vertical, 9)
    }
}

enum PRCheckStyle: Equatable {
    case failing, running, passing, skipped

    static func of(_ c: PrCheck) -> PRCheckStyle {
        if c.status != "completed" { return .running }
        switch c.conclusion {
        case "success": return .passing
        case "neutral", "skipped", "stale": return .skipped
        case nil: return .running
        default: return .failing
        }
    }

    var rank: Int {
        switch self {
        case .failing: return 0
        case .running: return 1
        case .passing: return 2
        case .skipped: return 3
        }
    }
    var symbol: String {
        switch self {
        case .failing: return "xmark.circle.fill"
        case .running: return "clock"
        case .passing: return "checkmark.circle.fill"
        case .skipped: return "minus.circle"
        }
    }
    var color: Color {
        switch self {
        case .failing: return Theme.destructive
        case .running: return Theme.warning
        case .passing: return Theme.ok
        case .skipped: return Theme.textFaint
        }
    }
    func word(_ c: PrCheck) -> String {
        switch self {
        case .running: return c.status.replacingOccurrences(of: "_", with: " ")
        default: return (c.conclusion ?? c.status).replacingOccurrences(of: "_", with: " ")
        }
    }
}
