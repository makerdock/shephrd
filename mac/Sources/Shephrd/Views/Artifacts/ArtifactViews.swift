import SwiftUI

// Plan artifacts on the Mac: the "Plans" section of the Workspace agent tab's right column (between Needs you and the
// Projects todo list, so a plan waiting on you sits next to the other things waiting on you), the reader sheet with
// approve / request changes, and the status badge both use. Data and actions: `Store/ArtifactStore.swift`.

/// A status as a small coloured pill.
struct ArtifactStatusBadge: View {
    var status: ArtifactStatus
    var size: CGFloat = 11.5

    var body: some View {
        Pill(text: status.label, fill: color.opacity(0.16), color: color, size: size) {
            Image(systemName: symbol).font(.system(size: size - 2, weight: .bold)).foregroundStyle(color)
        }
    }

    var color: Color { Self.color(status) }
    var symbol: String { Self.symbol(status) }

    static func color(_ s: ArtifactStatus) -> Color {
        switch s {
        case .awaitingApproval: Theme.warning
        case .approved: Theme.ok
        case .changesRequested: Theme.accent
        case .rejected: Theme.destructive
        case .superseded, .draft, .unknown: Theme.text
        }
    }

    static func symbol(_ s: ArtifactStatus) -> String {
        switch s {
        case .awaitingApproval: "hourglass"
        case .approved: "checkmark"
        case .changesRequested: "arrow.uturn.backward"
        case .rejected: "xmark"
        case .superseded: "arrow.triangle.swap"
        case .draft, .unknown: "pencil"
        }
    }
}

extension ArtifactKind {
    var symbol: String {
        switch self {
        case .plan: "list.bullet.rectangle"
        case .prd: "doc.text"
        case .designNote: "pencil.and.ruler"
        case .brief: "text.alignleft"
        case .unknown: "doc"
        }
    }
}

/// "Plans N · K to review": the Workspace's artifacts. Open ones first; approved/rejected/superseded below them,
/// archived ones only under "Show archived". A row opens the reader.
struct ArtifactsSection: View {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var snapshot
    var workspace: Workspace
    @AppStorage("artifactsCollapsed") private var collapsed = false
    @State private var showArchived = false
    /// Done ones beyond this are folded under "N more".
    @State private var showAllDone = false

    var body: some View {
        let all = store.artifactList(workspace.id)
        let live = all.filter { $0.archivedAt == nil }
        let open = live.filter { $0.status.isOpen }
        let done = live.filter { !$0.status.isOpen }
        let archived = all.filter { $0.archivedAt != nil }
        let toReview = open.filter { $0.status == .awaitingApproval }.count
        VStack(alignment: .leading, spacing: 0) {
            Button { collapsed.toggle() } label: {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Image(systemName: collapsed && !snapshot ? "chevron.right" : "chevron.down").font(.system(size: 9, weight: .semibold))
                        .foregroundStyle(Theme.textFaint).frame(width: 10)
                    Text("Plans").font(Theme.font(15, .semibold)).foregroundStyle(Theme.textStrong)
                    Text("\(live.count)").font(Theme.font(13)).foregroundStyle(Theme.text)
                    Spacer()
                    if toReview > 0 {
                        Text("\(toReview) to review").font(Theme.font(12.5, .medium)).foregroundStyle(Theme.warning)
                    } else {
                        Text("Plans, PRDs and notes").font(Theme.font(12.5)).foregroundStyle(Theme.text)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .padding(.bottom, 12)
            if snapshot || !collapsed {
                Rectangle().fill(Theme.lineFaint).frame(height: 1)
                ForEach(open) { a in ArtifactRow(artifact: a); Rectangle().fill(Theme.lineFaint).frame(height: 1) }
                let shownDone = showAllDone || snapshot ? done : Array(done.prefix(3))
                ForEach(shownDone) { a in ArtifactRow(artifact: a); Rectangle().fill(Theme.lineFaint).frame(height: 1) }
                if live.isEmpty {
                    Text("No plans yet. Sessions publish them with publish_artifact, and anything under docs/plans/ shows up here.")
                        .font(Theme.font(12.5)).foregroundStyle(Theme.textFaint).padding(.vertical, 14)
                        .fixedSize(horizontal: false, vertical: true)
                }
                HStack(spacing: 14) {
                    if done.count > shownDone.count {
                        Button("\(done.count - shownDone.count) more") { showAllDone = true }.buttonStyle(.plain)
                    }
                    if !archived.isEmpty {
                        Button(showArchived ? "Hide archived" : "Archived \(archived.count)") { showArchived.toggle() }.buttonStyle(.plain)
                    }
                }
                .font(Theme.font(12.5)).foregroundStyle(Theme.text)
                .padding(.top, 8)
                if showArchived {
                    ForEach(archived) { a in ArtifactRow(artifact: a).opacity(0.7) }
                }
            }
        }
        .task(id: workspace.id) { await store.loadArtifacts(workspaceId: workspace.id) }
    }
}

/// One artifact: kind icon, title, "owner · path · 12m ago", status on the right.
struct ArtifactRow: View {
    @Environment(AppStore.self) private var store
    var artifact: Artifact

    var body: some View {
        let a = artifact
        HoverWrap { hovering in
            Button { store.openArtifact(a.id) } label: {
                HStack(alignment: .top, spacing: 10) {
                    Image(systemName: a.kind.symbol).font(.system(size: 11)).foregroundStyle(Theme.icon).frame(width: 14).padding(.top, 2)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(a.title).font(Theme.font(13.5, .medium)).foregroundStyle(Theme.textStrong).lineLimit(1)
                        Text([a.kind == .plan ? nil : a.kind.label, a.ownerName, Fmt.ago(a.updatedAt)].compactMap { $0 }.joined(separator: " · "))
                            .font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(1)
                    }
                    Spacer(minLength: 6)
                    ArtifactStatusBadge(status: a.status, size: 11)
                }
                .padding(.vertical, 9)
                .padding(.horizontal, 2)
                .contentShape(Rectangle())
                .background(RoundedRectangle(cornerRadius: Theme.radiusSm).fill(hovering ? Theme.ink1 : .clear))
            }
            .buttonStyle(.plain)
        }
        .help([a.summary, "\(a.path)\(a.branch.map { " on \($0)" } ?? "")"].compactMap { $0 }.joined(separator: "\n"))
    }
}

/// The reader: header (kind, status, owner, branch, path @ commit), the last review comment, the document rendered as
/// the chat renders a message, and the review bar (Approve, Request changes with a comment, More).
struct ArtifactReader: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.renderingSnapshot) private var snapshot
    var id: String
    @State private var comment = ""
    @State private var requesting = false

    var body: some View {
        let content = store.artifactContent[id]
        let a = content?.artifact ?? store.knownArtifact(id)
        VStack(spacing: 0) {
            if let a { header(a, from: content?.from) } else { Spacer().frame(height: 20) }
            Rectangle().fill(Theme.line).frame(height: 1)
            Group {
                // ImageRenderer can't draw a ScrollView: the snapshot shows the whole document instead.
                // Capped, like a window: a long plan is taller than ImageRenderer can draw.
                if snapshot { document(a, content).frame(maxHeight: 1500, alignment: .top).clipped() } else { ScrollView { document(a, content) } }
            }
            .background(Theme.canvas)
            if let a {
                Rectangle().fill(Theme.line).frame(height: 1)
                reviewBar(a)
            }
        }
        .frame(minWidth: 760, idealWidth: 860, minHeight: snapshot ? nil : 560, idealHeight: snapshot ? nil : 760)
        .background(Theme.surface)
    }

    private func document(_ a: Artifact?, _ content: ArtifactContent?) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            if let last = a?.lastComment, let text = last.comment {
                ArtifactCommentNote(event: last, text: text)
            }
            if let content {
                // The chat's rich renderer per segment, with markdown drawn as a document (MarkdownDocument.swift).
                VStack(alignment: .leading, spacing: 14) {
                    ForEach(Array((content.rich ?? [.markdown(content.markdown)]).enumerated()), id: \.offset) { _, segment in
                        if case .markdown(let text) = segment {
                            MarkdownDocument(text: text, workspaceId: content.artifact.workspaceId)
                        } else {
                            RichSegmentView(segment: segment)
                        }
                    }
                }
                .frame(maxWidth: 760, alignment: .leading)
                .textSelection(.enabled)
            } else if let err = store.artifactError {
                Text(err).font(Theme.font(13)).foregroundStyle(Theme.destructive)
            } else {
                HStack(spacing: 8) { Spinner(); Text("Reading from git…").font(Theme.font(13)).foregroundStyle(Theme.text) }
            }
        }
        .padding(.horizontal, 32)
        .padding(.vertical, 22)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func header(_ a: Artifact, from: String?) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: a.kind.symbol).font(.system(size: 12)).foregroundStyle(Theme.icon)
                Text(a.kind.label.uppercased()).font(Theme.font(11, .semibold)).foregroundStyle(Theme.text).tracking(0.6)
                ArtifactStatusBadge(status: a.status)
                if a.archivedAt != nil { Pill(text: "Archived", size: 11) }
                Spacer()
                Text(a.id).font(Theme.mono(11)).foregroundStyle(Theme.textFaint).textSelection(.enabled)
                Button { dismiss() } label: { Image(systemName: "xmark").font(.system(size: 11, weight: .semibold)) }
                    .buttonStyle(QuietButtonStyle(horizontal: 7, vertical: 5)).keyboardShortcut(.cancelAction).help("Close")
            }
            Text(a.title).font(Theme.font(20, .semibold)).foregroundStyle(Theme.textStrong).lineLimit(2)
            HStack(spacing: 6) {
                if let owner = a.ownerName {
                    Button {
                        if let o = a.orchestratorId, store.orchestrator(o) != nil { dismiss(); store.jump(to: o) }
                    } label: { Text(owner).underline(a.orchestratorId.flatMap { store.orchestrator($0) } != nil) }
                        .buttonStyle(.plain).help("Open its tab")
                    Text("·")
                }
                if let b = a.branch { Image(systemName: "arrow.triangle.branch").font(.system(size: 10)); Text(b).font(Theme.mono(12)); Text("·") }
                Text("\(a.path) @ \(a.shortCommit ?? "uncommitted")").font(Theme.mono(12)).textSelection(.enabled)
                Text("·")
                Text("updated \(Fmt.ago(a.updatedAt))")
                if let from, from != "commit" { Text("· read from \(from)").foregroundStyle(Theme.warning) }
            }
            .font(Theme.font(12.5)).foregroundStyle(Theme.text).lineLimit(1)
        }
        .padding(.horizontal, 24)
        .padding(.top, 20)
        .padding(.bottom, 14)
    }

    @ViewBuilder private func reviewBar(_ a: Artifact) -> some View {
        let busy = store.reviewingArtifact == a.id
        VStack(alignment: .leading, spacing: 10) {
            if requesting {
                TextField("What should change? This goes to \(a.ownerName ?? "the session").", text: $comment, axis: .vertical)
                    .textFieldStyle(.plain).font(Theme.font(13.5)).foregroundStyle(Theme.textStrong)
                    .lineLimit(2...6)
                    .padding(10)
                    .background(RoundedRectangle(cornerRadius: Theme.radiusMd).fill(Theme.ink2))
                    .overlay(RoundedRectangle(cornerRadius: Theme.radiusMd).strokeBorder(Theme.line))
            }
            HStack(spacing: 8) {
                Text(hint(a)).font(Theme.font(12.5)).foregroundStyle(Theme.text).lineLimit(2)
                Spacer()
                if busy { Spinner() }
                moreMenu(a)
                if requesting {
                    Button("Cancel") { requesting = false; comment = "" }.buttonStyle(QuietButtonStyle())
                    Button("Send changes") {
                        Task { await store.reviewArtifact(a.id, action: .requestChanges, comment: comment); requesting = false; comment = "" }
                    }
                    .buttonStyle(PrimaryButtonStyle())
                    .disabled(comment.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || busy)
                } else if a.status.isReviewable {
                    Button("Request changes") { requesting = true }.buttonStyle(QuietButtonStyle()).disabled(busy)
                    if a.status != .approved {
                        Button("Approve") { Task { await store.reviewArtifact(a.id, action: .approve) } }
                            .buttonStyle(PrimaryButtonStyle()).disabled(busy)
                    }
                }
            }
        }
        .padding(.horizontal, 24)
        .padding(.vertical, 14)
    }

    private func hint(_ a: Artifact) -> String {
        switch a.status {
        case .awaitingApproval, .draft, .changesRequested:
            return a.kind == .plan || a.kind == .prd
                ? "Approving tells \(a.ownerName ?? "its session") to build it. Request changes sends your comment back."
                : "Approve, or send a comment back to \(a.ownerName ?? "its session")."
        case .approved: return "Approved. A new version goes back for approval."
        case .rejected: return "Rejected. Reopen it from More if that was a mistake."
        case .superseded: return a.supersededBy.map { "Superseded by \($0)." } ?? "Superseded."
        case .unknown: return ""
        }
    }

    @ViewBuilder private func moreMenu(_ a: Artifact) -> some View {
        if snapshot {
            Text("More").font(Theme.font(13)).foregroundStyle(Theme.textStrong)
        } else {
            moreMenuLive(a)
        }
    }

    private func moreMenuLive(_ a: Artifact) -> some View {
        Menu {
            if a.status.isReviewable { Button("Reject") { Task { await store.reviewArtifact(a.id, action: .reject) } } }
            if a.status != .superseded { Button("Mark superseded") { Task { await store.reviewArtifact(a.id, action: .supersede) } } }
            if a.status == .rejected || a.status == .superseded { Button("Reopen as draft") { Task { await store.reviewArtifact(a.id, action: .reopen) } } }
            Divider()
            if a.archivedAt == nil {
                Button("Archive") { Task { await store.reviewArtifact(a.id, action: .archive) } }
            } else {
                Button("Unarchive") { Task { await store.reviewArtifact(a.id, action: .unarchive) } }
            }
            Button("Copy id") {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(a.id, forType: .string)
            }
        } label: { Text("More") }
            .menuStyle(.borderlessButton).fixedSize()
    }
}

/// "You requested changes · 2h ago: <comment>" above the document.
struct ArtifactCommentNote: View {
    var event: ArtifactEvent
    var text: String

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Rectangle().fill(ArtifactStatusBadge.color(event.status)).frame(width: 3)
            VStack(alignment: .leading, spacing: 4) {
                Text("\(event.by == "user" ? "You" : "Agent") · \(verb) · \(Fmt.ago(event.at))")
                    .font(Theme.font(12, .medium)).foregroundStyle(Theme.text)
                Text(text).font(Theme.font(13.5)).foregroundStyle(Theme.textStrong).fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(10)
        .background(RoundedRectangle(cornerRadius: Theme.radiusMd).fill(Theme.ink1))
    }

    private var verb: String {
        switch event.action {
        case .approve: "approved"
        case .requestChanges: "requested changes"
        case .reject: "rejected"
        default: event.action.rawValue
        }
    }
}

/// Presents the reader whenever `openArtifactId` is set (a row, a chat chip, `shephrd://artifact/<id>`).
struct ArtifactSheetPresenter: ViewModifier {
    @Environment(AppStore.self) private var store

    func body(content: Content) -> some View {
        content.sheet(item: Binding(
            get: { store.openArtifactId.map { IdentifiedString(id: $0) } },
            set: { store.openArtifactId = $0?.id }
        )) { item in
            ArtifactReader(id: item.id).environment(store).preferredColorScheme(.dark)
        }
    }
}
