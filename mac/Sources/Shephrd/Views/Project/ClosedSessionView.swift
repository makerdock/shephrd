import SwiftUI

/// A closed Session opened from the todo list: its transcript in the same `ChatView` a live tab uses (pane
/// `closed:<id>`, read-only), with a Reopen bar where the composer would be, and its last plan's Todos on the right
/// (the todo it was opened from highlighted). Reopen starts a new tab on the same conversation and goes to it.
struct ClosedSessionView: View {
    @Environment(AppStore.self) private var store
    var workspace: Workspace
    var closed: ClosedSession
    private var detailPrefs = DetailColumnPrefs("project")

    init(workspace: Workspace, closed: ClosedSession) {
        self.workspace = workspace
        self.closed = closed
    }

    var body: some View {
        let column = detailPrefs.column
        GeometryReader { geo in
            VStack(alignment: .leading, spacing: 0) {
                header.padding(.horizontal, 32).padding(.top, 18)
                ChatDetailSplit(column: column, total: geo.size.width, dividerTopInset: 4) {
                    ChatView(
                        paneId: AppStore.closedPane(closed.id),
                        orchestrator: nil,
                        placeholder: "",
                        hint: "",
                        maxWidth: .infinity,
                        horizontalPadding: 0,
                        scrollGutter: 32,
                        footer: AnyView(ReopenBar(closed: closed))
                    )
                    .padding(.leading, 32)
                } detail: {
                    ScrollView {
                        VStack(alignment: .leading, spacing: 0) {
                            if let plan = closed.plan {
                                TodosSection(plan: plan)
                                PullRequestsSection(plan: plan)
                            } else {
                                NoPlanYet()
                            }
                        }
                        .padding(.horizontal, 24)
                        .padding(.bottom, 24)
                    }
                    .scrollIndicators(.never)
                }
                .padding(.top, 22)
            }
        }
        .background(Theme.canvas)
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Text(closed.plan?.title ?? closed.name).font(Theme.font(17, .semibold)).foregroundStyle(Theme.textStrong).lineLimit(1)
                Text("Closed").font(Theme.font(11.5, .medium)).foregroundStyle(Theme.text)
                    .padding(.horizontal, 7).padding(.vertical, 2)
                    .background(Capsule().fill(Theme.ink2))
                if let branch = closed.branch { BranchBadge(branch: branch, size: 11).frame(maxWidth: 220, alignment: .leading) }
            }
            Text("\(closed.auto ? "Closed automatically" : "Closed") \(Fmt.exact(closed.closedAt)): \(closed.reason)")
                .font(Theme.font(12.5)).foregroundStyle(Theme.text).lineLimit(1)
        }
    }
}

/// "This Session is closed. Its transcript is read-only." with Reopen, in place of the composer.
struct ReopenBar: View {
    @Environment(AppStore.self) private var store
    var closed: ClosedSession
    @State private var reopening = false
    @State private var error: String?

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: "lock").font(.system(size: 12)).foregroundStyle(Theme.icon)
            VStack(alignment: .leading, spacing: 2) {
                Text("This Session is closed. Its transcript is read-only.").font(Theme.font(13)).foregroundStyle(Theme.textStrong)
                Text(error ?? "Reopen it to keep talking: a new tab, same folder, same conversation.")
                    .font(Theme.font(12)).foregroundStyle(error == nil ? Theme.text : Theme.destructive).lineLimit(2)
            }
            Spacer(minLength: 8)
            Button {
                reopening = true
                error = nil
                Task {
                    do { try await store.reopen(closed) } catch { self.error = "Couldn't reopen: \(error.localizedDescription)" }
                    reopening = false
                }
            } label: {
                Text(reopening ? "Reopening…" : "Reopen").font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong)
                    .padding(.horizontal, 14).padding(.vertical, 7)
                    .background(RoundedRectangle(cornerRadius: 8).fill(Theme.raised))
            }
            .buttonStyle(.plain)
            .disabled(reopening)
        }
        .padding(14)
        .background(RoundedRectangle(cornerRadius: Theme.radiusLg).fill(Theme.ink1))
    }
}
