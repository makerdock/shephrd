import SwiftUI

/// A project's "Plans": the plans, PRDs, design notes and briefs its Sessions wrote (docs/API.md "Plan artifacts"),
/// waiting-on-you first. Each opens `ArtifactReaderView`. The phone can approve or request changes; reject, supersede and
/// archive stay on the Mac (the LAN listener doesn't route them).
struct PlansView: View {
    @Environment(MobileStore.self) private var store
    let workspaceId: String

    var body: some View {
        let list = store.artifactList(workspaceId)
        let open = list.filter { $0.status.isOpen }
        let done = list.filter { !$0.status.isOpen }
        List {
            if list.isEmpty {
                Section {
                    Text("No plans yet. When a Session publishes a plan, or writes one under docs/plans/, it shows up here for you to approve.")
                        .foregroundStyle(.secondary)
                }
            }
            if !open.isEmpty {
                Section("To review") {
                    ForEach(open) { a in NavigationLink(value: ProjectRoute.artifact(a.id)) { ArtifactRowView(artifact: a) } }
                }
            }
            if !done.isEmpty {
                Section("Decided") {
                    ForEach(done) { a in NavigationLink(value: ProjectRoute.artifact(a.id)) { ArtifactRowView(artifact: a) } }
                }
            }
        }
        .refreshable { await store.loadArtifacts(workspaceId) }
        .task(id: workspaceId) { await store.loadArtifacts(workspaceId) }
    }
}

struct ArtifactRowView: View {
    let artifact: Artifact

    var body: some View {
        let a = artifact
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: ArtifactStyle.symbol(a.kind)).foregroundStyle(.secondary).frame(width: 20)
            VStack(alignment: .leading, spacing: 3) {
                Text(a.title).font(.body.weight(.medium)).lineLimit(2)
                Text([a.kind == .plan ? nil : a.kind.label, a.ownerName, ArtifactStyle.ago(a.updatedAt)].compactMap { $0 }.joined(separator: " · "))
                    .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                ArtifactBadge(status: a.status)
            }
        }
        .padding(.vertical, 2)
    }
}

struct ArtifactBadge: View {
    let status: ArtifactStatus

    var body: some View {
        Label(status.label, systemImage: ArtifactStyle.symbol(status))
            .font(.caption2.weight(.semibold))
            .foregroundStyle(ArtifactStyle.color(status))
            .padding(.horizontal, 7).padding(.vertical, 3)
            .background(ArtifactStyle.color(status).opacity(0.16), in: Capsule())
    }
}

enum ArtifactStyle {
    static func color(_ s: ArtifactStatus) -> Color {
        switch s {
        case .awaitingApproval: Palette.warning
        case .approved: Palette.ok
        case .changesRequested: Palette.accent
        case .rejected: Palette.destructive
        case .superseded, .draft, .unknown: .secondary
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

    static func symbol(_ k: ArtifactKind) -> String {
        switch k {
        case .plan: "list.bullet.rectangle"
        case .prd: "doc.text"
        case .designNote: "pencil.and.ruler"
        case .brief: "text.alignleft"
        case .unknown: "doc"
        }
    }

    static func ago(_ ms: Double) -> String {
        Date(timeIntervalSince1970: ms / 1000).formatted(.relative(presentation: .named))
    }
}

/// One artifact: where it lives, its last review comment, the document (the chat's renderer: markdown, tables, rich
/// blocks; a mermaid diagram shows as code), and Approve / Request changes at the bottom.
struct ArtifactReaderView: View {
    @Environment(MobileStore.self) private var store
    let id: String
    @State private var composing: Bool? // nil: closed · true: approve with a note · false: request changes
    @State private var comment = ""
    @State private var confirmation: String?

    var body: some View {
        let a = store.artifact(id)
        let content = store.artifactContent[id]
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                if let a { header(a) }
                if let note = a?.lastComment, let text = note.comment {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("\(note.by == "user" ? "You" : "Agent") · \(note.action.rawValue.replacingOccurrences(of: "-", with: " ")) · \(ArtifactStyle.ago(note.at))")
                            .font(.caption).foregroundStyle(.secondary)
                        Text(text).font(.callout)
                    }
                    .padding(10).frame(maxWidth: .infinity, alignment: .leading)
                    .background(ArtifactStyle.color(note.status).opacity(0.12), in: RoundedRectangle(cornerRadius: 10))
                }
                Divider()
                if let content {
                    ForEach(Array((content.rich ?? [.markdown(content.markdown)]).enumerated()), id: \.offset) { _, s in
                        SegmentView(segment: s)
                    }
                } else {
                    ProgressView("Reading from git…").frame(maxWidth: .infinity).padding(.top, 40)
                }
            }
            .padding(16)
        }
        .navigationTitle(a?.kind.label ?? "Plan")
        .navigationBarTitleDisplayMode(.inline)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if let a, a.status.isReviewable { actions(a) }
        }
        .task(id: id) { await store.loadArtifact(id) }
        .refreshable { await store.loadArtifact(id) }
        .sheet(isPresented: Binding(get: { composing != nil }, set: { if !$0 { composing = nil } })) {
            compose(a)
        }
    }

    private func header(_ a: Artifact) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack { ArtifactBadge(status: a.status); Spacer(); Text(a.id).font(.caption2.monospaced()).foregroundStyle(.tertiary) }
            Text(a.title).font(.title3.weight(.semibold))
            if let summary = a.summary { Text(summary).font(.subheadline).foregroundStyle(.secondary) }
            Text([a.ownerName, a.branch].compactMap { $0 }.joined(separator: " · ")).font(.caption).foregroundStyle(.secondary)
            Text("\(a.path) @ \(a.shortCommit ?? "uncommitted")").font(.caption2.monospaced()).foregroundStyle(.tertiary)
            if let confirmation {
                Label(confirmation, systemImage: "paperplane").font(.caption).foregroundStyle(Palette.ok)
            }
        }
    }

    private func actions(_ a: Artifact) -> some View {
        let busy = store.reviewing == a.id
        return HStack(spacing: 10) {
            Button { composing = false } label: { Text("Request changes").frame(maxWidth: .infinity) }
                .buttonStyle(.bordered)
            if a.status != .approved {
                Button {
                    Task { confirmation = await store.review(a.id, approve: true, comment: "") }
                } label: {
                    Group { if busy { ProgressView() } else { Text("Approve") } }.frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .contextMenu { Button("Approve with a note…") { composing = true } }
            }
        }
        .disabled(busy)
        .controlSize(.large)
        .padding(.horizontal, 16).padding(.vertical, 10)
        .background(.bar)
    }

    private func compose(_ a: Artifact?) -> some View {
        let approving = composing == true
        return NavigationStack {
            Form {
                Section {
                    TextField(approving ? "A note for the session (optional)" : "What should change?", text: $comment, axis: .vertical)
                        .lineLimit(4...10)
                } footer: {
                    Text(approving
                         ? "Approving tells \(a?.ownerName ?? "its session") to go ahead."
                         : "Sent to \(a?.ownerName ?? "its session"), which revises the plan and asks again.")
                }
            }
            .navigationTitle(approving ? "Approve" : "Request changes")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { composing = nil } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(approving ? "Approve" : "Send") {
                        let text = comment
                        composing = nil
                        Task {
                            confirmation = await store.review(id, approve: approving, comment: text)
                            if confirmation != nil { comment = "" }
                        }
                    }
                    .disabled(!approving && comment.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
        .presentationDetents([.medium])
    }
}
