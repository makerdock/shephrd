import AppKit
import SwiftUI

/// The buttons under an expanded PR row (`SessionPr.ctas` / `RepoPr.ctas`, picked by the server from the PR's state and
/// your pins and hides; docs/API.md "PR actions"). The primary one is filled, the rest bordered, then `…` with Open on
/// GitHub, Copy link and Customize actions. Merge and Close ask first in a small popover with the server's line ("Merge
/// #519 into main?"). A pinned button the state forbids is greyed with the reason as its help. While one runs, it shows
/// a spinner and the others wait.
struct PrActionBar: View {
    @Environment(AppStore.self) private var store
    var url: String
    var number: Int?
    var repo: String?
    var headSha: String?
    var ctas: [PrCta]
    var workspaceId: String
    var orchestratorId: String?
    /// Snapshots only: draw this button's confirm popover content inline, as if it were open.
    var showsConfirmFor: PrCtaId? = nil
    @State private var confirming: PrCtaId?

    /// Open on GitHub lives in `…`; every other known button is drawn.
    private var shown: [PrCta] { ctas.filter { $0.id != .unknown && $0.id != .openGithub } }
    private var running: PrCtaId? { store.prActionsRunning[url] }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            FlowRow(spacing: 6) {
                ForEach(shown, id: \.id) { cta in button(cta) }
                more
            }
            if let id = showsConfirmFor, let cta = ctas.first(where: { $0.id == id }), let line = cta.confirm {
                confirmBox(cta, line)
            }
        }
    }

    @ViewBuilder private func button(_ cta: PrCta) -> some View {
        let busy = running == cta.id
        let disabled = cta.disabled != nil || (running != nil && !busy && !cta.id.isLocal)
        Button {
            if cta.confirm != nil { confirming = cta.id } else { run(cta.id) }
        } label: {
            HStack(spacing: 5) {
                if busy { ProgressView().controlSize(.mini) }
                Text(cta.label).lineLimit(1)
            }
            .font(Theme.font(12, .semibold))
            .padding(.horizontal, 10).frame(height: 26)
            .foregroundStyle(cta.primary == true ? Theme.onAccent : (cta.id == .close ? Theme.destructive : Theme.textStrong))
            .background(RoundedRectangle(cornerRadius: Theme.radiusSm).fill(cta.primary == true ? Theme.accent : Color.clear))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusSm).strokeBorder(cta.primary == true ? Color.clear : Theme.line))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .opacity(disabled ? 0.45 : 1)
        .disabled(disabled || busy)
        .help(cta.disabled ?? cta.confirm ?? cta.label)
        .accessibilityLabel(cta.label)
        .accessibilityHint(cta.disabled ?? "")
        .popover(isPresented: Binding(get: { confirming == cta.id }, set: { if !$0 { confirming = nil } }), arrowEdge: .bottom) {
            confirmBox(cta, cta.confirm ?? cta.label).padding(4)
        }
    }

    private func confirmBox(_ cta: PrCta, _ line: String) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(line).font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong).fixedSize(horizontal: false, vertical: true)
            Text(cta.id == .merge ? "Squash-merges it now. Shephrd checks it is still ready first." : "Closes it on GitHub with a comment saying why.")
                .font(Theme.font(12)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 8) {
                Spacer(minLength: 0)
                Button("Cancel") { confirming = nil }.keyboardShortcut(.cancelAction)
                Button(cta.id == .merge ? "Merge" : "Close PR") { confirming = nil; run(cta.id) }
                    .keyboardShortcut(.defaultAction)
            }
            .controlSize(.small)
        }
        .padding(12)
        .frame(width: 260, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: Theme.radiusMd).fill(Theme.sheet))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusMd).strokeBorder(Theme.line))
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
            Image(systemName: "ellipsis").font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.text)
                .frame(width: 28, height: 26)
                .overlay(RoundedRectangle(cornerRadius: Theme.radiusSm).strokeBorder(Theme.line))
                .contentShape(Rectangle())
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
                if busy { ProgressView().controlSize(.small).scaleEffect(0.8) } else { Image(systemName: "arrow.clockwise").font(.system(size: 12, weight: .medium)) }
            }
            .foregroundStyle(tint).frame(width: 28, height: 24).contentShape(Rectangle())
        }
        .buttonStyle(.plain).focusEffectDisabled()
        .disabled(busy)
        .help(busy ? "Refreshing…" : "Refresh PRs: read GitHub again and run the PR-ready check")
        .accessibilityLabel(busy ? "Refreshing pull requests" : "Refresh pull requests")
    }
}
