import SwiftUI

/// The confirmation before an active tab closes (`AppStore.requestClose`): why it is active, the AI summary of what's
/// left (spinner while it loads, facts only after ~3 s or on failure), the facts from real state, and the buttons.
/// "Close (keep work)" is offered only when nothing would be lost; "Close & discard" only when something would, and it
/// names exactly what goes.
struct CloseTabSheet: View {
    @Environment(AppStore.self) private var store
    var request: TabCloseRequest

    private var p: ClosePreview { request.preview }
    private var f: ClosePreviewFacts { p.facts }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            VStack(alignment: .leading, spacing: 6) {
                Text("Close “\(request.name)”?").font(Theme.font(16, .semibold)).foregroundStyle(Theme.textStrong)
                    .lineLimit(2).fixedSize(horizontal: false, vertical: true)
                if !p.reasons.isEmpty {
                    Text(p.reasons.joined(separator: " · ").capitalizedFirst).font(Theme.font(12.5)).foregroundStyle(Theme.warning)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            summaryBox
            facts
            if let error = request.error {
                Text(error).font(Theme.font(12.5)).foregroundStyle(Theme.destructive).fixedSize(horizontal: false, vertical: true)
            }
            Text(consequence).font(Theme.font(12.5)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
            buttons
        }
        .padding(22)
        .frame(width: 460)
        .background(Theme.sheet)
        .motion(value: request.summaryLoading)
        .motion(value: request.error)
    }

    // MARK: Summary

    @ViewBuilder private var summaryBox: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: "sparkles").font(.system(size: 11)).foregroundStyle(Theme.icon)
                Text("What's left").font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.textFaint)
            }
            if request.summaryLoading {
                HStack(spacing: 8) {
                    Spinner(size: 11)
                    Text("Reading its recent work…").font(Theme.font(13)).foregroundStyle(Theme.textFaint)
                }
            } else if let summary = p.summary, p.summaryStatus == .ready {
                Text(summary).font(Theme.font(13)).foregroundStyle(Theme.textStrong).lineSpacing(3)
                    .fixedSize(horizontal: false, vertical: true)
            } else {
                Text("No summary this time; the facts below are from git and herdr.").font(Theme.font(13)).foregroundStyle(Theme.textFaint)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Theme.canvas))
    }

    // MARK: Facts

    @ViewBuilder private var facts: some View {
        VStack(alignment: .leading, spacing: 7) {
            if let branch = f.branch { factRow("Branch") { BranchBadge(branch: branch, size: 11) } }
            if f.gitRead {
                factRow("Uncommitted") { count(f.uncommitted, "file") }
                factRow("Unpushed") { count(f.unpushed, "commit") }
            }
            if f.workers > 0 { factRow("Workers") { count(f.workers, "live Worker", "live Workers") } }
            if let plan = f.plan { factRow("Plan") { Text(plan).font(Theme.font(12.5)).foregroundStyle(Theme.textStrong).lineLimit(2) } }
            if f.working || f.waiting {
                factRow("Agent") {
                    Text(f.working ? "Mid-turn: closing stops it" : "Waiting on your answer").font(Theme.font(12.5)).foregroundStyle(Theme.textStrong)
                }
            }
        }
    }

    private func factRow<V: View>(_ label: String, @ViewBuilder _ value: () -> V) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Text(label).font(Theme.font(12.5)).foregroundStyle(Theme.textFaint).frame(width: 86, alignment: .leading)
            value()
            Spacer(minLength: 0)
        }
    }

    private func count(_ n: Int, _ one: String, _ many: String? = nil) -> some View {
        Text(Fmt.plural(n, one, many)).font(Theme.font(12.5, n > 0 ? .semibold : .regular))
            .foregroundStyle(n > 0 ? Theme.warning : Theme.text).monospacedDigit()
    }

    // MARK: Buttons

    /// What the offered close does, in words: kept, stopped, dropped.
    private var consequence: String {
        var parts: [String] = []
        if p.lossy {
            var drops: [String] = []
            if f.uncommitted > 0 { drops.append("deletes \(Fmt.plural(f.uncommitted, "uncommitted file"))") }
            if f.unpushed > 0 { drops.append("leaves \(Fmt.plural(f.unpushed, "unpushed commit")) only on \(f.branch.map { "the local branch \($0)" } ?? "the local branch"), not pushed") }
            if drops.isEmpty { drops.append("removes a worktree git couldn't read") }
            parts.append("Close & discard \(drops.joined(separator: " and ")).")
        } else {
            // In its own worktree the branch outlives the close; a tab in the primary checkout leaves the checkout as is.
            if f.gitRead { parts.append("Closing stops the agent\(f.branch.map { "; \($0) and its commits stay" } ?? "").") }
            else { parts.append("Closing stops the agent; its checkout is left as it is.") }
        }
        if f.workers > 0 { parts.append("\(Fmt.plural(f.workers, "live Worker")) will be stopped.") }
        parts.append("You can reopen it from Closed and archived at the bottom of the sidebar.")
        return parts.joined(separator: " ")
    }

    private var buttons: some View {
        HStack(spacing: 8) {
            if request.closing { Spinner(size: 11) }
            Spacer()
            Button("Cancel") { store.cancelClose() }
                .buttonStyle(QuietButtonStyle())
                .keyboardShortcut(.cancelAction)
            if p.lossy {
                Button { store.confirmClose(discard: true) } label: {
                    Text("Close & discard").font(Theme.font(13, .semibold)).foregroundStyle(Theme.destructive)
                        .padding(.horizontal, 14).padding(.vertical, 7)
                        // Aqua redesign: an outlined capsule in the destructive colour (it was a red fill).
                        .overlay(Capsule().strokeBorder(Theme.destructive, lineWidth: 1))
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .disabled(request.closing)
            } else {
                Button("Close (keep work)") { store.confirmClose(discard: false) }
                    .buttonStyle(PrimaryButtonStyle())
                    .keyboardShortcut(.defaultAction)
                    .disabled(request.closing)
            }
        }
    }
}

private extension String {
    var capitalizedFirst: String { prefix(1).uppercased() + dropFirst() }
}
