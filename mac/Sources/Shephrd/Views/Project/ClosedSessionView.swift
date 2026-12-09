import SwiftUI

/// A closed Session opened from the todo list: its transcript in the same `ChatView` a live tab uses (pane
/// `closed:<id>`, read-only), with a Reopen bar where the composer would be, and its last plan's Todos on the right
/// (the todo it was opened from highlighted). Reopen starts a new tab on the same conversation and goes to it.
/// Aqua redesign: laid out like a live Session page (`ProjectView`): the header sits in the chat column on paper
/// ("Closed Session" and the branch in mono, the title large, then when and why it closed), and the detail column
/// runs the full height on the sidebar's ground.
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
            ChatDetailSplit(column: column, total: geo.size.width) {
                VStack(alignment: .leading, spacing: 0) {
                    header.padding(.horizontal, ProjectHeader.margin).padding(.top, 30)
                    ChatView(
                        paneId: AppStore.closedPane(closed.id),
                        orchestrator: nil,
                        placeholder: "",
                        hint: "",
                        maxWidth: .infinity,
                        horizontalPadding: 0,
                        scrollGutter: ProjectHeader.margin,
                        footer: AnyView(ReopenBar(closed: closed))
                    )
                    .padding(.leading, ProjectHeader.margin)
                    .padding(.top, 18)
                }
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
                    .padding(.horizontal, DetailColumnMetrics.side)
                    .padding(.bottom, 24)
                }
                .scrollIndicators(.never)
                .background(Theme.canvas)
            }
        }
        // (Aqua redesign: the page is paper; `Theme.canvas` is now the sidebar's ground and stays on the detail column.)
        .background(Theme.page)
    }

    private var header: some View {
        ClosedSessionHeader(title: closed.plan?.title ?? closed.name, branch: closed.branch,
                            line: "\(closed.auto ? "Closed automatically" : "Closed") \(Fmt.exact(closed.closedAt)): \(closed.reason)")
    }
}

/// A closed Session's header: the quiet line ("Closed Session", the branch in mono), the title at the Session
/// header's size, then a "Closed" tag and when and why it closed.
struct ClosedSessionHeader: View {
    var title: String
    var branch: String?
    /// "Closed automatically 12 Mar, 14:02: idle for 3 days".
    var line: String

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                Text("Closed Session").font(Theme.font(13)).foregroundStyle(Theme.text).fixedSize()
                if let branch {
                    Text(branch).font(Theme.mono(11)).foregroundStyle(Theme.textStrong)
                        .lineLimit(1).truncationMode(.middle)
                        .padding(.horizontal, 6).padding(.vertical, 2)
                        .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(Theme.line))
                        .frame(maxWidth: 360, alignment: .leading)
                        .accessibilityLabel("Branch \(branch)")
                }
            }
            Text(title)
                .font(Theme.font(ProjectHeader.titleSize, .bold)).tracking(-0.045 * ProjectHeader.titleSize)
                .foregroundStyle(Theme.textStrong)
                .lineLimit(2).fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 10) {
                PageTag(text: "Closed")
                Text(line).font(Theme.font(15)).foregroundStyle(Theme.text).lineLimit(1)
                    .help(line)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// "This Session is closed. Its transcript is read-only." with Reopen, in place of the composer.
/// Aqua redesign: a quiet block on the sidebar's ground (it is a fact, not something waiting on you, so no aqua),
/// with Reopen as the primary ink capsule.
struct ReopenBar: View {
    @Environment(AppStore.self) private var store
    var closed: ClosedSession
    @State private var reopening = false
    @State private var error: String?

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: "lock").font(.system(size: 12)).foregroundStyle(Theme.icon)
            VStack(alignment: .leading, spacing: 2) {
                Text("This Session is closed. Its transcript is read-only.").font(Theme.font(14, .semibold)).foregroundStyle(Theme.textStrong)
                Text(error ?? "Reopen it to keep talking: a new tab, same folder, same conversation.")
                    .font(Theme.font(12.5)).foregroundStyle(error == nil ? Theme.text : Theme.destructive).lineLimit(2)
                    .contentTransition(.opacity)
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
                Text(reopening ? "Reopening…" : "Reopen").contentTransition(.opacity)
            }
            .buttonStyle(PageCapsuleStyle(kind: .ink, height: 34, horizontal: 16))
            .disabled(reopening)
        }
        .padding(.horizontal, 16).padding(.vertical, 14)
        .background(RoundedRectangle(cornerRadius: Theme.radiusCard).fill(Theme.canvas))
        .motion(Motion.standard, value: reopening)
        .motion(Motion.standard, value: error)
    }
}
