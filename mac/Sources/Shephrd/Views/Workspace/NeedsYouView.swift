import AppKit
import SwiftUI

/// "Needs you": the top of the Workspace agent tab's right column. One dark rounded card at a time from
/// `GET /workspaces/:id/attention` (live via `attention` events): header with "1/N", ↑/↓ paging, a ⋯ menu and ×;
/// title, age, summary (click to reply); a nested PR card; footer actions (split Dismiss, Merge / options / Open).
struct NeedsYouView: View {
    @Environment(AppStore.self) private var store
    var workspace: Workspace
    @State private var confirmMerge: AttentionItem?

    var body: some View {
        let items = store.attentionItems(workspace.id)
        if items.isEmpty {
            HStack(spacing: 8) {
                Image(systemName: "checkmark.circle").font(.system(size: 12)).foregroundStyle(Theme.ok.opacity(0.8))
                Text("Nothing needs you").font(Theme.font(13)).foregroundStyle(Theme.text)
                Spacer()
            }
            .padding(.horizontal, 14).padding(.vertical, 12)
            .background(RoundedRectangle(cornerRadius: Theme.radiusWindow).fill(Theme.ink1))
        } else {
            let index = min(store.currentAttentionIndex(workspace.id), items.count - 1)
            NeedsYouCard(item: items[index], index: index, count: items.count, onMerge: { confirmMerge = $0 })
                .id(items[index].id)
                .confirmationDialog(
                    confirmMerge.map { "Squash-merge \(prName($0))?" } ?? "",
                    isPresented: Binding(get: { confirmMerge != nil }, set: { if !$0 { confirmMerge = nil } }),
                    titleVisibility: .visible,
                    presenting: confirmMerge
                ) { item in
                    Button("Squash and merge") { store.merge(item) }
                    Button("Cancel", role: .cancel) {}
                } message: { item in
                    Text(item.pr?.title ?? item.title)
                }
        }
    }

    private func prName(_ item: AttentionItem) -> String {
        guard let pr = item.pr else { return item.title }
        return "\(pr.repo ?? "")#\(pr.number.map(String.init) ?? "")"
    }
}

struct NeedsYouCard: View {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var snapshot
    var item: AttentionItem
    var index: Int
    var count: Int
    var onMerge: (AttentionItem) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            Rectangle().fill(Theme.lineFaint).frame(height: 1)
            VStack(alignment: .leading, spacing: 10) {
                Text(displayTitle).font(Theme.font(14.5, .semibold)).foregroundStyle(Theme.textStrong)
                    .fixedSize(horizontal: false, vertical: true)
                Text(Fmt.agoLong(item.at)).font(Theme.font(12)).foregroundStyle(Theme.textFaint)
                if !summary.isEmpty {
                    Button { store.replyTo[item.workspaceId] = item } label: {
                        Text(summary).font(Theme.font(13)).foregroundStyle(Theme.text).lineSpacing(3)
                            .multilineTextAlignment(.leading)
                            .lineLimit(snapshot ? 6 : 8)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .buttonStyle(.plain)
                    .help("Reply to this in the Workspace agent's chat")
                }
                if let pr = item.pr { PRMiniCard(pr: pr) }
                if !item.options.isEmpty && (item.kind == .approval || item.kind == .blocked) {
                    options
                }
            }
            .padding(14)
            footer
        }
        .background(RoundedRectangle(cornerRadius: Theme.radiusWindow).fill(Color(hex: 0x1E1E21)))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusWindow).strokeBorder(Theme.line))
        .shadow(color: .black.opacity(0.25), radius: 10, y: 4)
    }

    /// A `blocked` item's title is "<tab name>: <question>": show the question, the tab goes in the header.
    private var displayTitle: String {
        item.kind == .blocked ? store.question(of: item) : item.title
    }

    private var summary: String { item.summary.trimmingCharacters(in: .whitespacesAndNewlines) }

    private var kindLabel: String {
        switch item.kind {
        case .approval: return "Workspace agent asks"
        case .blocked:
            let name = item.orchestratorId.flatMap(store.orchestrator).map(\.displayName)
            return name.map { "\($0) asks" } ?? "Blocked"
        case .pr: return "Pull request"
        case .done: return "Done"
        case .unknown: return "Needs you"
        }
    }

    private var header: some View {
        HStack(spacing: 8) {
            Text("Needs you").font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
            Text("\(index + 1)/\(count)").font(Theme.font(12)).foregroundStyle(Theme.textFaint).monospacedDigit()
            Spacer(minLength: 4)
            iconButton("chevron.up", "Previous") { store.pageAttention(item.workspaceId, by: -1) }.disabled(count < 2)
            iconButton("chevron.down", "Next") { store.pageAttention(item.workspaceId, by: 1) }.disabled(count < 2)
            if snapshot {
                Image(systemName: "ellipsis").font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.text)
                    .frame(width: 22, height: 22)
            } else {
            Menu {
                Button("Reply") { store.replyTo[item.workspaceId] = item }
                if item.orchestratorId != nil { Button("Open its tab") { store.openAttention(item) } }
                if let url = item.pr?.url, let u = URL(string: url) { Button("Open the pull request") { NSWorkspace.shared.open(u) } }
                Divider()
                Button("Dismiss") { store.dismiss(item) }
            } label: {
                Image(systemName: "ellipsis").font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.text)
                    .frame(width: 22, height: 22)
            }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .fixedSize()
            }
            iconButton("xmark", "Dismiss") { store.dismiss(item) }
        }
        .padding(.horizontal, 14).padding(.vertical, 10)
    }

    private var kindColor: Color {
        switch item.kind {
        case .approval, .blocked: return Theme.warning
        case .pr: return Theme.accent
        case .done: return Theme.ok
        case .unknown: return Theme.text
        }
    }

    private func iconButton(_ system: String, _ help: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: system).font(.system(size: 10.5, weight: .semibold)).foregroundStyle(Theme.text)
                .frame(width: 22, height: 22).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(help)
    }

    /// `approval` / `blocked`: one button per option (its description as a tooltip and second line).
    private var options: some View {
        let sending = item.paneId.map { store.answering.contains($0) } ?? false
        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Circle().fill(Theme.warning).frame(width: 6, height: 6)
                Text(kindLabel).font(Theme.font(11.5, .medium)).foregroundStyle(Theme.warning).lineLimit(1)
                Spacer()
                if sending { Spinner(size: 10, color: Theme.text) }
            }
            ForEach(Array(item.options.enumerated()), id: \.offset) { i, opt in
                Button { store.answer(item, optionIndex: i) } label: {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(opt.label).font(Theme.font(12.5, .medium)).foregroundStyle(Theme.textStrong)
                        if let d = opt.description {
                            Text(d).font(Theme.font(11.5)).foregroundStyle(Theme.text).lineLimit(2)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    .padding(.horizontal, 10).padding(.vertical, 7)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(RoundedRectangle(cornerRadius: Theme.radiusSm).fill(Theme.ink2))
                    .contentShape(Rectangle())
                }
                .buttonStyle(RowButtonStyle())
                .disabled(sending)
                .help(opt.description ?? opt.label)
            }
        }
    }

    private var footer: some View {
        HStack(spacing: 8) {
            if item.orchestratorId != nil, item.kind != .done {
                Button { store.openAttention(item) } label: {
                    Image(systemName: "arrow.up.forward.square").font(.system(size: 12)).foregroundStyle(Theme.text)
                }
                .buttonStyle(.plain)
                .help("Open its tab")
            }
            Spacer()
            DismissSplitButton(item: item)
            if item.kind == .pr, item.actions.contains("merge") {
                Button { onMerge(item) } label: {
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
            } else if item.kind == .done || (item.kind == .pr && item.actions.contains("open")) {
                Button { store.openAttention(item) } label: {
                    Text("Open").font(Theme.font(13, .semibold)).foregroundStyle(Theme.page)
                        .padding(.horizontal, 16).padding(.vertical, 7)
                        .background(Capsule().fill(Theme.textStrong))
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 14).padding(.bottom, 14)
    }
}

/// "Dismiss ▾": the button dismisses; the chevron holds Dismiss, Open session and Close session.
struct DismissSplitButton: View {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var snapshot
    var item: AttentionItem

    var body: some View {
        let isSession = item.orchestratorId.flatMap(store.orchestrator)?.session != nil
        HStack(spacing: 0) {
            Button { store.dismiss(item) } label: {
                Text("Dismiss").font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong)
                    .padding(.leading, 13).padding(.trailing, 9).padding(.vertical, 7)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            Rectangle().fill(Theme.line).frame(width: 1, height: 16)
            if snapshot {
                Image(systemName: "chevron.down").font(.system(size: 9, weight: .semibold)).foregroundStyle(Theme.text)
                    .padding(.horizontal, 8).padding(.vertical, 9)
            } else {
            Menu {
                Button("Dismiss") { store.dismiss(item) }
                if item.orchestratorId != nil { Button(isSession ? "Open session" : "Open its tab") { store.openAttention(item) } }
                if isSession || item.actions.contains("close") { Button("Close session") { store.closeSession(item) } }
            } label: {
                Image(systemName: "chevron.down").font(.system(size: 9, weight: .semibold)).foregroundStyle(Theme.text)
                    .padding(.horizontal, 8).padding(.vertical, 9)
            }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .fixedSize()
            }
        }
        .background(Capsule().fill(Theme.ink3))
    }
}

/// The PR inside a card: title, then `owner/repo#n · +a −d · author`, checks and draft badges.
struct PRMiniCard: View {
    var pr: AttentionPr

    var body: some View {
        Button { if let u = URL(string: pr.url) { NSWorkspace.shared.open(u) } } label: {
            VStack(alignment: .leading, spacing: 7) {
                Text(pr.title).font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
                    .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 6) {
                    Image(systemName: pr.state == "merged" ? "arrow.triangle.merge" : "arrow.triangle.pull")
                        .font(.system(size: 10.5)).foregroundStyle(pr.state == "draft" ? Theme.textFaint : Theme.ok)
                    Text(repoRef).font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(1).layoutPriority(2)
                    if let a = pr.additions { Text("+\(a)").font(Theme.font(12, .medium)).foregroundStyle(Theme.ok).fixedSize() }
                    if let d = pr.deletions { Text("−\(d)").font(Theme.font(12, .medium)).foregroundStyle(Theme.destructive).fixedSize() }
                    if let author = pr.author { Text(author).font(Theme.font(12)).foregroundStyle(Theme.textFaint).lineLimit(1).truncationMode(.tail) }
                    Spacer(minLength: 0)
                }
                HStack(spacing: 6) {
                    if let checks = pr.checks { ChecksBadge(checks: checks) }
                    if pr.state == "draft" { Pill(text: "Draft", fill: .clear, color: Theme.text, size: 10.5, dashed: true) }
                    if pr.state == "merged" { Pill(text: "Merged", fill: Theme.accent.opacity(0.15), color: Theme.accent, size: 10.5) }
                    if pr.mergeable == false { Pill(text: "Conflicts", fill: Theme.destructive.opacity(0.14), color: Theme.destructive, size: 10.5) }
                }
            }
            .padding(.horizontal, 11).padding(.vertical, 10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: Theme.radiusMd).fill(Theme.ink1))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusMd).strokeBorder(Theme.lineFaint))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(pr.url)
    }

    private var repoRef: String {
        let repo = pr.repo.map { $0.split(separator: "/").last.map(String.init) ?? $0 } ?? "PR"
        return "\(repo)#\(pr.number.map(String.init) ?? "")"
    }
}

struct ChecksBadge: View {
    var checks: String
    var body: some View {
        let (icon, color, label): (String, Color, String) = {
            switch checks {
            case "passing": return ("checkmark.circle.fill", Theme.ok, "Checks passing")
            case "failing": return ("xmark.circle.fill", Theme.destructive, "Checks failing")
            default: return ("clock.fill", Theme.warning, "Checks pending")
            }
        }()
        HStack(spacing: 4) {
            Image(systemName: icon).font(.system(size: 9.5))
            Text(label).font(Theme.font(10.5, .medium))
        }
        .foregroundStyle(color)
        .padding(.horizontal, 7).padding(.vertical, 2.5)
        .background(Capsule().fill(color.opacity(0.13)))
    }
}

/// The request ledger (`GET /workspaces/:id/requests`): each request's status, text, its Sessions (links to their tabs)
/// and PRs (chips). Re-read on `workspace-agent` events while it has been opened.
struct RequestsPopover: View {
    @Environment(AppStore.self) private var store
    var workspace: Workspace

    var body: some View {
        let list = store.requests[workspace.id] ?? []
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text("Requests").font(Theme.font(14, .semibold)).foregroundStyle(Theme.textStrong)
                Text("\(list.count)").font(Theme.font(12.5)).foregroundStyle(Theme.textFaint)
                Spacer()
            }
            .padding(14)
            Rectangle().fill(Theme.line).frame(height: 1)
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    if list.isEmpty {
                        Text(store.requests[workspace.id] == nil ? "Loading…" : "No requests yet. Ask the Workspace agent for something.")
                            .font(Theme.font(12.5)).foregroundStyle(Theme.textFaint).padding(14)
                    }
                    ForEach(list) { r in
                        RequestRow(request: r)
                        Rectangle().fill(Theme.lineFaint).frame(height: 1)
                    }
                }
            }
            .frame(maxHeight: 420)
        }
        .frame(width: 440)
        .background(Theme.surface)
        .task { await store.loadRequests(workspaceId: workspace.id) }
    }
}

struct RequestRow: View {
    @Environment(AppStore.self) private var store
    var request: RequestRecord

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                RequestStatusPill(status: request.status)
                Text(request.text).font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 4)
                Text(Fmt.ago(request.updatedAt ?? request.createdAt)).font(Theme.font(11)).foregroundStyle(Theme.textFaint)
            }
            if !request.sessions.isEmpty || !request.prs.isEmpty {
                FlowRow(spacing: 6) {
                    ForEach(request.sessions, id: \.orchestratorId) { s in
                        Button { store.jump(to: s.orchestratorId) } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "square.stack").font(.system(size: 9.5))
                                Text(s.label).font(Theme.font(11.5, .medium)).lineLimit(1)
                            }
                            .foregroundStyle(store.orchestrator(s.orchestratorId) == nil ? Theme.textFaint : Theme.textStrong)
                            .padding(.horizontal, 8).padding(.vertical, 3)
                            .background(Capsule().fill(Theme.ink2))
                        }
                        .buttonStyle(.plain)
                        .disabled(store.orchestrator(s.orchestratorId) == nil)
                        .help(store.orchestrator(s.orchestratorId) == nil ? "Closed" : "Open its tab")
                    }
                    ForEach(request.prs, id: \.url) { pr in
                        Button { if let u = URL(string: pr.url) { store.open(u) } } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "arrow.triangle.pull").font(.system(size: 9.5))
                                Text(pr.number.map { "#\($0)" } ?? "PR").font(Theme.font(11.5, .medium))
                                if let t = pr.title { Text(t).font(Theme.font(11.5)).lineLimit(1) }
                            }
                            .foregroundStyle(Theme.textStrong)
                            .padding(.horizontal, 8).padding(.vertical, 3)
                            .background(Capsule().fill(Theme.accent.opacity(0.14)))
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
        .padding(.horizontal, 14).padding(.vertical, 11)
    }
}

struct RequestStatusPill: View {
    var status: RequestStatus
    var body: some View {
        let (label, color): (String, Color) = {
            switch status {
            case .open: return ("Open", Theme.text)
            case .inProgress: return ("In progress", Theme.accent)
            case .review: return ("Review", Theme.warning)
            case .done: return ("Done", Theme.ok)
            case .cancelled: return ("Cancelled", Theme.textFaint)
            case .unknown: return ("?", Theme.textFaint)
            }
        }()
        Text(label).font(Theme.font(10.5, .semibold)).foregroundStyle(color)
            .padding(.horizontal, 6).padding(.vertical, 1.5)
            .background(Capsule().fill(color.opacity(0.14)))
            .fixedSize()
    }
}
