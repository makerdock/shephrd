import SwiftUI

/// The PR viewer's Conversation tab: the description, then the timeline (conversation comments, reviews, and review
/// threads with their code, replies and Resolve), oldest first, then a box for a new comment. Markdown through
/// `IdeaMarkdownDoc` (headings, code, paragraphs with inline markdown and the app's chips).
struct PRConversationView: View {
    @Bindable var model: PRViewerModel
    var detail: PullRequestDetail
    @State private var openResolved: Set<String> = []

    enum Item: Identifiable {
        case comment(PrIssueComment)
        case review(PrReview)
        case thread(PrThread)

        var id: String {
            switch self {
            case .comment(let c): return "c:\(c.id)"
            case .review(let r): return "r:\(r.id)"
            case .thread(let t): return "t:\(t.id)"
            }
        }

        var at: Double {
            switch self {
            case .comment(let c): return c.createdAt ?? 0
            case .review(let r): return r.submittedAt ?? 0
            case .thread(let t): return t.comments.first?.createdAt ?? 0
            }
        }
    }

    /// The timeline, oldest first. A plain "commented" review with no summary is only the container of its threads, so it is left out.
    static func items(_ d: PullRequestDetail) -> [Item] {
        var out: [Item] = d.comments.map { .comment($0) }
        out += d.reviews.filter { !($0.state == "COMMENTED" && $0.body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty) && $0.state != "PENDING" }.map { .review($0) }
        out += d.threads.map { .thread($0) }
        return out.enumerated().sorted { a, b in a.element.at == b.element.at ? a.offset < b.offset : a.element.at < b.element.at }.map(\.element)
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                card(author: detail.author, when: detail.createdAt, verb: "opened this pull request") {
                    if detail.body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        Text("No description.").font(Theme.font(13)).foregroundStyle(Theme.textFaint)
                    } else {
                        PRMarkdownView(text: detail.body)
                    }
                }
                ForEach(Self.items(detail)) { item in
                    switch item {
                    case .comment(let c):
                        card(author: c.author, when: c.createdAt, verb: "commented") { PRMarkdownView(text: c.body) }
                    case .review(let r):
                        reviewCard(r)
                    case .thread(let t):
                        threadCard(t)
                    }
                }
                if detail.truncated.comments || detail.truncated.reviews || detail.truncated.threads {
                    Text("Older activity is on GitHub.").font(Theme.font(12)).foregroundStyle(Theme.textFaint)
                }
                composer
            }
            .padding(.horizontal, 24)
            .padding(.vertical, 18)
            .frame(maxWidth: 860, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
    }

    // MARK: Cards

    private func card<Content: View>(author: String?, when: Double?, verb: String, tint: Color? = nil, @ViewBuilder content: () -> Content) -> some View {
        HStack(alignment: .top, spacing: 10) {
            PRAvatar(login: author)
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: 5) {
                    Text(author ?? "unknown").font(Theme.font(12.5, .semibold)).foregroundStyle(Theme.textStrong)
                    Text(verb).font(Theme.font(12.5)).foregroundStyle(tint ?? Theme.text)
                    Text(Fmt.ago(when)).font(Theme.font(12)).foregroundStyle(Theme.textFaint)
                    Spacer(minLength: 0)
                }
                .lineLimit(1)
                .padding(.horizontal, 12).padding(.vertical, 8)
                Rectangle().fill(Theme.line).frame(height: 1)
                content()
                    .textSelection(.enabled)
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .background(RoundedRectangle(cornerRadius: Theme.radiusLg, style: .continuous).fill(Theme.sheet))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusLg, style: .continuous).strokeBorder(tint?.opacity(0.5) ?? Theme.line))
        }
    }

    private static func reviewWords(_ state: String) -> (verb: String, tint: Color?) {
        switch state {
        case "APPROVED": return ("approved these changes", Theme.ok)
        case "CHANGES_REQUESTED": return ("requested changes", Theme.destructive)
        case "DISMISSED": return ("left a review (dismissed)", nil)
        default: return ("reviewed", nil)
        }
    }

    @ViewBuilder private func reviewCard(_ r: PrReview) -> some View {
        let words = Self.reviewWords(r.state)
        let verb = words.verb
        let tint = words.tint
        if r.body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            HStack(spacing: 8) {
                PRAvatar(login: r.author, size: 20)
                Image(systemName: r.state == "APPROVED" ? "checkmark.circle.fill" : r.state == "CHANGES_REQUESTED" ? "exclamationmark.circle.fill" : "eye")
                    .foregroundStyle(tint ?? Theme.text)
                Text(r.author ?? "unknown").font(Theme.font(12.5, .semibold)).foregroundStyle(Theme.textStrong)
                Text(verb).font(Theme.font(12.5)).foregroundStyle(tint ?? Theme.text)
                Text(Fmt.ago(r.submittedAt)).font(Theme.font(12)).foregroundStyle(Theme.textFaint)
            }
            .padding(.leading, 4)
        } else {
            card(author: r.author, when: r.submittedAt, verb: verb, tint: tint) { PRMarkdownView(text: r.body) }
        }
    }

    @ViewBuilder private func threadCard(_ t: PrThread) -> some View {
        let collapsed = t.isResolved && !openResolved.contains(t.id)
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                Image(systemName: "text.bubble").font(.system(size: 11)).foregroundStyle(Theme.text)
                Text(location(t)).font(Theme.mono(12)).foregroundStyle(Theme.textStrong).lineLimit(1).truncationMode(.head)
                if t.isOutdated { tag("Outdated", Theme.warning) }
                if t.isResolved { tag("Resolved", Theme.merged) }
                Spacer(minLength: 6)
                if t.isResolved {
                    Button(collapsed ? "Show" : "Hide") {
                        if collapsed { openResolved.insert(t.id) } else { openResolved.remove(t.id) }
                    }
                    .buttonStyle(.plain).font(Theme.font(12)).foregroundStyle(Theme.accent)
                }
                if t.isResolved ? t.viewerCanUnresolve : t.viewerCanResolve {
                    Button(model.busyThreads.contains(t.id) ? "…" : t.isResolved ? "Unresolve" : "Resolve conversation") {
                        Task {
                            if let e = await model.setResolved(threadId: t.id, !t.isResolved) { model.flash(e, error: true) }
                        }
                    }
                    .buttonStyle(OutlineCapsuleButtonStyle(size: 12, height: 24))
                    .disabled(model.busyThreads.contains(t.id))
                }
            }
            .padding(.horizontal, 12).padding(.vertical, 8)
            if !collapsed {
                if let hunk = t.diffHunk, !hunk.isEmpty { hunkView(hunk) }
                ForEach(t.comments) { c in
                    HStack(alignment: .top, spacing: 9) {
                        PRAvatar(login: c.author, size: 22)
                        VStack(alignment: .leading, spacing: 3) {
                            HStack(spacing: 5) {
                                Text(c.author ?? "unknown").font(Theme.font(12.5, .semibold)).foregroundStyle(Theme.textStrong)
                                Text(Fmt.ago(c.createdAt)).font(Theme.font(12)).foregroundStyle(Theme.textFaint)
                            }
                            PRMarkdownView(text: c.body).textSelection(.enabled)
                        }
                    }
                    .padding(.horizontal, 12).padding(.vertical, 8)
                }
                if t.commentsTruncated {
                    Text("More replies on GitHub").font(Theme.font(12)).foregroundStyle(Theme.textFaint).padding(.horizontal, 12)
                }
                if t.viewerCanReply, let first = t.comments.first?.databaseId { replyBox(t, commentId: first) }
            } else {
                Text("\(t.comments.count) comment\(t.comments.count == 1 ? "" : "s")\(t.resolvedBy.map { " · resolved by \($0)" } ?? "")")
                    .font(Theme.font(12)).foregroundStyle(Theme.textFaint)
                    .padding(.horizontal, 12).padding(.bottom, 8)
            }
        }
        .background(RoundedRectangle(cornerRadius: Theme.radiusLg, style: .continuous).fill(Theme.sheet))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusLg, style: .continuous).strokeBorder(Theme.line))
        .padding(.leading, 38)
    }

    private func location(_ t: PrThread) -> String {
        let line = t.line ?? t.originalLine
        guard let line else { return t.path }
        if let s = t.startLine, s != line { return "\(t.path):\(s)–\(line)" }
        return "\(t.path):\(line)"
    }

    private func tag(_ s: String, _ c: Color) -> some View {
        Text(s).font(Theme.font(10.5, .semibold)).foregroundStyle(c)
            .padding(.horizontal, 7).frame(height: 18)
            .background(Capsule().fill(c.opacity(0.15)))
            .fixedSize()
    }

    /// The last lines of the hunk the thread was written on: the code it is about.
    private func hunkView(_ hunk: String) -> some View {
        let lines = hunk.components(separatedBy: "\n").filter { !$0.hasPrefix("@@") }.suffix(4)
        return VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(lines.enumerated()), id: \.offset) { _, l in
                Text(l.isEmpty ? " " : l)
                    .font(Theme.mono(11.5))
                    .foregroundStyle(Theme.textStrong)
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 8).padding(.vertical, 1)
                    .background(l.hasPrefix("+") ? Theme.ok.opacity(0.12) : l.hasPrefix("-") ? Theme.destructive.opacity(0.12) : Color.clear)
            }
        }
        .padding(.vertical, 4)
        .background(RoundedRectangle(cornerRadius: Theme.radiusSm).fill(Theme.ink1))
        .clipShape(RoundedRectangle(cornerRadius: Theme.radiusSm))
        .padding(.horizontal, 12).padding(.bottom, 4)
    }

    private func replyBox(_ t: PrThread, commentId: Int) -> some View {
        let text = Binding(get: { model.replies[t.id] ?? "" }, set: { model.replies[t.id] = $0 })
        let empty = text.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return HStack(alignment: .bottom, spacing: 8) {
            TextField("Reply…", text: text, axis: .vertical)
                .textFieldStyle(.plain).font(Theme.font(13)).lineLimit(1...6)
                .padding(.horizontal, 10).padding(.vertical, 6)
                .background(RoundedRectangle(cornerRadius: Theme.radiusMd).fill(Theme.ink1))
                .overlay(RoundedRectangle(cornerRadius: Theme.radiusMd).strokeBorder(Theme.line))
            if !empty {
                Button(model.replying.contains(t.id) ? "Sending…" : "Reply") {
                    let body = text.wrappedValue
                    Task {
                        if let e = await model.reply(threadId: t.id, commentId: commentId, body: body) { model.flash(e, error: true) }
                    }
                }
                .buttonStyle(InkCapsuleButtonStyle(size: 12, height: 26))
                .disabled(model.replying.contains(t.id))
            }
        }
        .padding(.horizontal, 12).padding(.top, 2).padding(.bottom, 10)
    }

    // MARK: New comment

    private var composer: some View {
        HStack(alignment: .top, spacing: 10) {
            PRAvatar(login: detail.viewer)
            VStack(alignment: .trailing, spacing: 8) {
                TextField("Add a comment", text: $model.comment, axis: .vertical)
                    .textFieldStyle(.plain).font(Theme.font(13.5)).lineLimit(3...12)
                    .padding(10)
                    .background(RoundedRectangle(cornerRadius: Theme.radiusLg, style: .continuous).fill(Theme.sheet))
                    .overlay(RoundedRectangle(cornerRadius: Theme.radiusLg, style: .continuous).strokeBorder(Theme.line))
                HStack(spacing: 8) {
                    Text(model.sendNote)
                        .font(Theme.font(12)).foregroundStyle(Theme.textFaint)
                        .lineLimit(2).multilineTextAlignment(.trailing).frame(maxWidth: .infinity, alignment: .trailing)
                    if !model.hasSession { PRStartSessionButton(model: model) }
                    Button(model.postingComment ? "Commenting…" : "Comment") { Task { await model.postComment() } }
                        .buttonStyle(InkCapsuleButtonStyle())
                        .disabled(model.postingComment || model.comment.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        .keyboardShortcut(.return, modifiers: .command)
                }
            }
        }
        .padding(.top, 6)
    }
}

/// A login's initial on a stable hue (no image fetch: the viewer reads nothing from GitHub's CDN).
struct PRAvatar: View {
    var login: String?
    var size: CGFloat = 28

    var body: some View {
        let name = login ?? "?"
        let hue = Double(name.unicodeScalars.reduce(0) { ($0 &* 31 &+ Int($1.value)) % 360 }) / 360
        Text(String(name.prefix(1)).uppercased())
            .font(Theme.font(size * 0.45, .bold))
            .foregroundStyle(.white)
            .frame(width: size, height: size)
            .background(Circle().fill(Color(hue: hue, saturation: 0.38, brightness: 0.62)))
            .accessibilityHidden(true)
    }
}
