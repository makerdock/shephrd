import AppKit
import SwiftUI

/// The buttons under an expanded PR row (`SessionPr.ctas` / `RepoPr.ctas`, picked by the server from the PR's state and
/// your pins and hides; docs/API.md "PR actions"), drawn like a Needs-you card's merge controls: Merge is the cards'
/// aqua pill (`MergePillStyle`, lock icon), another primary an ink capsule, the rest outlined capsules (`ChatButtonStyle`;
/// Close the destructive one; Fix conflicts / Fix checks with the cards' icons), then the card header's quiet `…` (Open
/// on GitHub, Copy link, Customize actions). Merge and Close confirm in place of the row, as a card's merge does (the
/// server's line, Confirm, ✕). A pinned button the state forbids is greyed with the reason as its help; the one running
/// shows the app's `Spinner` and the others wait.
struct PrActionBar: View {
    @Environment(AppStore.self) private var store
    var url: String
    var number: Int?
    var repo: String?
    var headSha: String?
    var ctas: [PrCta]
    var workspaceId: String
    var orchestratorId: String?
    @State private var confirming: PrCtaId?

    init(url: String, number: Int?, repo: String?, headSha: String?, ctas: [PrCta], workspaceId: String, orchestratorId: String?,
         showsConfirmFor: PrCtaId? = nil) {
        self.url = url
        self.number = number
        self.repo = repo
        self.headSha = headSha
        self.ctas = ctas
        self.workspaceId = workspaceId
        self.orchestratorId = orchestratorId
        _confirming = State(initialValue: showsConfirmFor)
    }

    /// Open on GitHub lives in `…`; every other known button is drawn.
    private var shown: [PrCta] { ctas.filter { $0.id != .unknown && $0.id != .openGithub } }
    private var running: PrCtaId? { store.prActionsRunning[url] }

    var body: some View {
        Group {
            // Like a Needs-you card's Merge: the confirm takes the buttons' place in the row, not a popover.
            if let id = confirming, let cta = ctas.first(where: { $0.id == id }) {
                confirmRow(cta)
            } else {
                FlowRow(spacing: 6) {
                    ForEach(shown, id: \.id) { cta in button(cta) }
                    more
                }
            }
        }
        .motionTransition(Motion.item)
        .motion(value: confirming)
    }

    @ViewBuilder private func button(_ cta: PrCta) -> some View {
        let busy = running == cta.id
        let disabled = cta.disabled != nil || (running != nil && !busy && !cta.id.isLocal)
        let tap = { if cta.confirm != nil { confirming = cta.id } else { run(cta.id) } }
        Group {
            if cta.id == .merge {
                // The cards' Merge: a PR ready to merge waits on you, so it is the one aqua pill.
                Button(action: tap) { label(cta, busy: busy, icon: "lock.fill", tint: Theme.onField) }
                    .buttonStyle(MergePillStyle(horizontal: 13))
            } else {
                Button(action: tap) { label(cta, busy: busy, icon: Self.icon(cta.id), tint: cta.primary == true ? Theme.onInk : (cta.id == .close ? Theme.destructive : Theme.textStrong)) }
                    .buttonStyle(ChatButtonStyle(kind: cta.id == .close ? .destructive : (cta.primary == true ? .ink : .outline), size: 12.5, horizontal: 13, vertical: 7))
            }
        }
        .fixedSize()
        .disabled(disabled || busy)
        .opacity(cta.disabled != nil ? 0.45 : 1)
        .help(cta.disabled ?? cta.confirm ?? cta.label)
        .accessibilityLabel(cta.label)
        .accessibilityHint(cta.disabled ?? "")
    }

    private func label(_ cta: PrCta, busy: Bool, icon: String?, tint: Color) -> some View {
        HStack(spacing: 5) {
            if busy { Spinner(size: 10, color: tint) } else if let icon { Image(systemName: icon).font(.system(size: 10.5, weight: .semibold)) }
            Text(cta.label).font(Theme.font(12.5, cta.id == .merge ? .semibold : .medium)).lineLimit(1)
        }
    }

    /// The cards' icons for the same actions (`FixButton`, `MergeButton`); the rest are text only.
    static func icon(_ id: PrCtaId) -> String? {
        switch id {
        case .fixConflicts: return "arrow.triangle.merge"
        case .fixChecks: return "wrench.and.screwdriver"
        default: return nil
        }
    }

    /// "Merge #412 into main?" then an aqua Confirm and a ✕, as a card's merge confirm. Return confirms, Esc cancels.
    private func confirmRow(_ cta: PrCta) -> some View {
        HStack(spacing: 8) {
            Text(cta.confirm ?? cta.label).font(Theme.font(12.5, .medium)).foregroundStyle(Theme.textStrong)
                .lineLimit(3).fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            Group {
                if cta.id == .merge {
                    Button { confirming = nil; run(cta.id) } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "lock.open.fill").font(.system(size: 10))
                            Text("Confirm").font(Theme.font(13, .semibold))
                        }
                    }
                    .buttonStyle(MergePillStyle(horizontal: 12))
                } else {
                    Button { confirming = nil; run(cta.id) } label: { Text("Close PR").font(Theme.font(12.5, .semibold)) }
                        .buttonStyle(ChatButtonStyle(kind: .destructive, size: 12.5, horizontal: 13, vertical: 7))
                }
            }
            .keyboardShortcut(.defaultAction)
            .fixedSize()
            Button { confirming = nil } label: {
                Image(systemName: "xmark").font(.system(size: 10.5, weight: .semibold)).foregroundStyle(Theme.text)
                    .frame(width: 28, height: 28)
                    .overlay(Circle().strokeBorder(Theme.line))
                    .contentShape(Circle())
            }
            .buttonStyle(CardPressStyle())
            .keyboardShortcut(.cancelAction)
            .help("Cancel")
            .accessibilityLabel("Cancel")
        }
    }

    private var more: some View {
        Menu {
            Button { run(.openGithub) } label: { Label("Open on GitHub", systemImage: "arrow.up.right.square") }
            Button { NSPasteboard.general.clearContents(); NSPasteboard.general.setString(url, forType: .string); store.toast = "Copied PR link" } label: {
                Label("Copy link", systemImage: "link")
            }
            Divider()
            Menu("Customize actions") { customize }
        } label: {
            // The Needs-you card header's quiet `…`.
            Image(systemName: "ellipsis").font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.text)
                .frame(width: 28, height: 28).contentShape(Rectangle())
        }
        .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
        .help("More")
        .accessibilityLabel("More actions")
    }

    /// Pin a button the state doesn't offer now (it stays, greyed while the state forbids it) or hide one; Reset drops both.
    @ViewBuilder private var customize: some View {
        let prefs = store.prCtaPrefs[url] ?? PrCtaPrefs(pinned: [], hidden: [])
        let showing = Set(ctas.map(\.id))
        ForEach(PrActionBar.customizable, id: \.self) { id in
            let on = (showing.contains(id) && !prefs.hidden.contains(id)) || prefs.pinned.contains(id)
            Button {
                var p = prefs
                p.pinned.removeAll { $0 == id }
                p.hidden.removeAll { $0 == id }
                if on { p.hidden.append(id) } else { p.pinned.append(id) }
                save(p)
            } label: {
                if on { Label(PrActionBar.name(id), systemImage: "checkmark") } else { Text(PrActionBar.name(id)) }
            }
        }
        Divider()
        Button("Reset to defaults") { save(PrCtaPrefs(pinned: [], hidden: [])) }
    }

    /// Every button a user can pin or hide (Open on GitHub is always in `…`).
    static let customizable: [PrCtaId] = [.merge, .open, .review, .fixChecks, .fixConflicts, .addressReview, .updateBranch, .rerun, .markReady, .close]

    static func name(_ id: PrCtaId) -> String {
        switch id {
        case .merge: return "Merge"
        case .open: return "Open"
        case .review: return "Review"
        case .fixChecks: return "Fix checks"
        case .fixConflicts: return "Fix conflicts"
        case .addressReview: return "Address review"
        case .updateBranch: return "Update branch"
        case .rerun: return "Re-run checks"
        case .markReady: return "Mark ready"
        case .close: return "Close"
        case .openGithub: return "Open on GitHub"
        case .unknown: return ""
        }
    }

    private func run(_ id: PrCtaId) {
        Task { await store.runPrAction(id, url: url, number: number, repo: repo, headSha: headSha, workspaceId: workspaceId, orchestratorId: orchestratorId) }
    }

    private func save(_ p: PrCtaPrefs) {
        Task { await store.setPrCtaPrefs(p, url: url, number: number, repo: repo, workspaceId: workspaceId) }
    }
}

/// The line under a PR row saying what Shephrd is doing about it ("Fixing: Mirror reattach asked 12m ago").
struct PrSweepLineView: View {
    var line: PrSweepLine

    var body: some View {
        let tint: Color = line.tone == "warning" ? Theme.warning : line.tone == "working" ? Theme.accent : Theme.text
        HStack(spacing: 5) {
            Image(systemName: line.tone == "warning" ? "exclamationmark.triangle" : line.tone == "working" ? "arrow.triangle.2.circlepath" : "checkmark.circle")
                .font(.system(size: 10, weight: .semibold))
            Text(line.text).lineLimit(1).truncationMode(.tail)
        }
        .font(Theme.font(12)).foregroundStyle(tint)
        .accessibilityElement(children: .combine)
    }
}

/// The PRs header's refresh: reads GitHub again and runs the PR-ready pass (`AppStore.refreshPrs`). A spinner while it
/// runs, disabled until the answer lands.
struct PrsRefreshButton: View {
    @Environment(AppStore.self) private var store
    var workspaceId: String
    var tint: Color = Theme.text

    var body: some View {
        let busy = store.prsRefreshing.contains(workspaceId)
        Button { Task { await store.refreshPrs(workspaceId) } } label: {
            ZStack {
                if busy { Spinner(size: 11, color: tint) } else { Image(systemName: "arrow.clockwise").font(.system(size: 12, weight: .medium)) }
            }
            .foregroundStyle(tint).frame(width: 28, height: 24).contentShape(Rectangle())
        }
        .buttonStyle(.plain).focusEffectDisabled()
        .disabled(busy)
        .help(busy ? "Refreshing…" : "Refresh PRs: read GitHub again and run the PR-ready check")
        .accessibilityLabel(busy ? "Refreshing pull requests" : "Refresh pull requests")
    }
}
