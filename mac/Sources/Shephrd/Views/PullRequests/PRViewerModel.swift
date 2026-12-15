import AppKit
import Foundation

/// The PR viewer's state for one PR (`PullRequestViewer`): the detail read, the tab, the pending review, the composers,
/// and every write (docs/API.md "PR viewer"). Each comment, reply and review also goes to the Session that owns the PR
/// while `sendToSession` is on (the server's `PrDelivery` says where it went; `notice` puts that in words).
@MainActor
@Observable
final class PRViewerModel {
    enum Tab: String, CaseIterable, Identifiable {
        case conversation, files, checks
        var id: String { rawValue }
        var title: String {
            switch self {
            case .conversation: return "Conversation"
            case .files: return "Files changed"
            case .checks: return "Checks"
            }
        }
    }

    enum ReviewEvent: String, CaseIterable, Identifiable {
        case comment = "COMMENT", approve = "APPROVE", requestChanges = "REQUEST_CHANGES"
        var id: String { rawValue }
        var title: String {
            switch self {
            case .comment: return "Comment"
            case .approve: return "Approve"
            case .requestChanges: return "Request changes"
            }
        }
    }

    let ref: PRRef
    @ObservationIgnored private let api: APIClient
    @ObservationIgnored private let demo: Bool
    var detail: PullRequestDetail?
    var loading = false
    var loadError: String?
    var tab: Tab = .conversation
    /// Sends what you write here to the PR's Session too (`sendToSession`). On by default.
    var sendToSession = true
    /// Line comments added to the review, not yet sent (`POST …/reviews` sends them with the summary).
    var pending: [PrLineComment] = []
    var reviewEvent: ReviewEvent = .comment
    var reviewBody = ""
    var submittingReview = false
    var comment = ""
    var postingComment = false
    var merging = false
    /// The last write's outcome, in words ("Sent to Price alerts", "Reopened Billing and sent"). Clears itself.
    var notice: String?
    var noticeIsError = false
    /// `split` or `unified`, remembered across viewers.
    var diffStyle: String
    /// Replies typed in the Conversation tab's threads, by thread id.
    var replies: [String: String] = [:]
    var busyThreads: Set<String> = []
    /// The Files changed page, made on first use (SwiftUI may build this model more than once; only the kept one gets a web view).
    var diff: PRDiffBrowser {
        if let d = diffBrowser { return d }
        let d = PRDiffBrowser()
        d.onMessage = { [weak self] m in self?.handle(m) }
        diffBrowser = d
        return d
    }
    @ObservationIgnored private var diffBrowser: PRDiffBrowser?
    @ObservationIgnored private var rawDiff: String?
    @ObservationIgnored private var renderedKey: String?
    @ObservationIgnored private var dark = false
    @ObservationIgnored private var noticeTask: Task<Void, Never>?

    static let diffStyleKey = "prViewer.diffStyle"

    init(ref: PRRef, api: APIClient, demo: Bool = false, detail: PullRequestDetail? = nil) {
        self.ref = ref
        self.api = api
        self.demo = demo
        self.detail = detail
        diffStyle = UserDefaults.standard.string(forKey: Self.diffStyleKey) == "unified" ? "unified" : "split"
    }

    // MARK: Reading

    func load(fresh: Bool = false) async {
        guard !demo else { pushToDiff(); return }
        loading = true
        defer { loading = false }
        do {
            let d = try await api.prDetail(ref, fresh: fresh)
            detail = d
            loadError = nil
            if d.truncated.files, rawDiff == nil { rawDiff = try? await api.prDiff(ref) }
            pushToDiff()
        } catch {
            if detail == nil { loadError = error.localizedDescription } else { flash(error.localizedDescription, error: true) }
        }
    }

    /// Hands the files and threads to the page: a full render when the files changed (a new head), else only the threads
    /// and pending comments (keeps the scroll and open boxes).
    func pushToDiff() {
        guard let d = detail else { return }
        let key = "\(d.headSha)|\(d.files.count)|\(diffStyle)"
        if key != renderedKey {
            renderedKey = key
            diff.render(PRDiffPayload(detail: d, pending: pending, rawDiff: rawDiff, diffStyle: diffStyle, dark: dark))
        } else {
            diff.update(threads: d.threads, pending: pending)
        }
    }

    func setDark(_ dark: Bool) {
        let changed = self.dark != dark
        self.dark = dark
        if changed { diff.setTheme(dark: dark) }
    }

    // MARK: The page's requests

    func handle(_ m: PRDiffMessage) {
        switch m {
        case .ready:
            renderedKey = nil
            pushToDiff()
        case .comment(let key, let c, let mode):
            if mode == "review" {
                pending.append(c)
                diff.call("draftDone", [key])
                pushToDiff()
            } else {
                Task { await postInline(key: key, c) }
            }
        case .reply(let threadId, let commentId, let body):
            Task {
                let error = await reply(threadId: threadId, commentId: commentId, body: body)
                diff.call("replyDone", [threadId, error])
            }
        case .resolve(let threadId, let resolve):
            Task {
                let error = await setResolved(threadId: threadId, resolve)
                diff.call("resolveDone", [threadId, error])
            }
        case .removePending(let index):
            if pending.indices.contains(index) { pending.remove(at: index) }
            pushToDiff()
        case .open(let url):
            NSWorkspace.shared.open(url)
        case .diffStyle(let s):
            diffStyle = s
            UserDefaults.standard.set(s, forKey: Self.diffStyleKey)
            renderedKey = detail.map { "\($0.headSha)|\($0.files.count)|\(s)" }
        case .error(let message):
            NSLog("[shephrd] PR diff page: %@", message)
        }
    }

    // MARK: Writes

    private var send: Bool? { sendToSession ? true : false }

    func postComment() async {
        let body = comment.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !body.isEmpty, !postingComment else { return }
        postingComment = true
        defer { postingComment = false }
        do {
            let r = try await api.prComment(ref, PrCommentRequest(body: body, sendToSession: send))
            comment = ""
            deliveredNotice(r.delivered, posted: "Comment posted")
            await load(fresh: true)
        } catch {
            flash(error.localizedDescription, error: true)
        }
    }

    func postInline(key: String, _ c: PrLineComment) async {
        do {
            let r = try await api.prInlineComment(ref, PrInlineCommentRequest(path: c.path, line: c.line, side: c.side, startLine: c.startLine,
                                                                               startSide: c.startSide, body: c.body, commitId: detail?.headSha,
                                                                               sendToSession: send))
            diff.call("draftDone", [key])
            deliveredNotice(r.delivered, posted: "Comment posted")
            await load(fresh: true)
        } catch {
            diff.call("draftDone", [key, error.localizedDescription])
        }
    }

    /// Nil when it went through, else why not.
    func reply(threadId: String, commentId: Int, body: String) async -> String? {
        do {
            let r = try await api.prReply(ref, commentId: commentId, PrReplyRequest(body: body, sendToSession: send))
            replies[threadId] = nil
            deliveredNotice(r.delivered, posted: "Reply posted")
            await load(fresh: true)
            return nil
        } catch {
            return error.localizedDescription
        }
    }

    func setResolved(threadId: String, _ resolve: Bool) async -> String? {
        busyThreads.insert(threadId)
        defer { busyThreads.remove(threadId) }
        do {
            let r = try await api.prResolve(ref, threadId: threadId, resolve: resolve)
            if var d = detail, let i = d.threads.firstIndex(where: { $0.id == threadId }) {
                d.threads[i].isResolved = r.posted.isResolved
                detail = d
            }
            await load(fresh: true)
            return nil
        } catch {
            return error.localizedDescription
        }
    }

    /// Whether Submit review can go: Approve always; Comment and Request changes need a summary or a pending comment.
    var canSubmitReview: Bool {
        guard !submittingReview else { return false }
        if reviewEvent == .approve { return true }
        return !reviewBody.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !pending.isEmpty
    }

    func submitReview() async {
        guard canSubmitReview else { return }
        submittingReview = true
        defer { submittingReview = false }
        let body = reviewBody.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            let r = try await api.prReview(ref, PrReviewRequest(event: reviewEvent.rawValue, body: body.isEmpty ? nil : body,
                                                                comments: pending.isEmpty ? nil : pending, commitId: detail?.headSha, sendToSession: send))
            pending = []
            reviewBody = ""
            let what: String
            switch reviewEvent {
            case .approve: what = "Approved"
            case .requestChanges: what = "Changes requested"
            case .comment: what = "Review posted"
            }
            reviewEvent = .comment
            deliveredNotice(r.delivered, posted: what)
            await load(fresh: true)
        } catch {
            flash(error.localizedDescription, error: true)
        }
    }

    /// Merge is offered while the PR is open, not a draft, not known to conflict, and the login may merge.
    var canMerge: Bool {
        guard let d = detail, d.state == "open", !d.draft, d.viewerCanMerge != false, d.mergeable != false else { return false }
        return !merging
    }

    func merge(method: String, deleteBranch: Bool) async {
        guard canMerge, let d = detail else { return }
        merging = true
        defer { merging = false }
        do {
            let r = try await api.prMerge(ref, PrMergeRequest(method: method, deleteBranch: deleteBranch, expectedHeadSha: d.headSha))
            if r.posted.merged {
                flash(r.posted.branchError.map { "Merged. The branch wasn't deleted: \($0)" } ?? (r.posted.branchDeleted ? "Merged and the branch deleted" : "Merged"))
            } else {
                flash(r.posted.message.isEmpty ? "GitHub didn't merge it" : r.posted.message, error: true)
            }
            await load(fresh: true)
        } catch {
            flash(error.localizedDescription, error: true)
        }
    }

    // MARK: Notices

    /// The Session the PR belongs to, by name: the detail's link, else nothing.
    var sessionName: String? { detail?.session.flatMap { $0.name.isEmpty ? nil : $0.name } }

    static func deliveryText(_ delivered: PrDelivery?, posted: String, sessionName: String?) -> (String, Bool) {
        guard let delivered else { return (posted, false) }
        let name = sessionName ?? "the Session"
        switch delivered.to {
        case "session": return (delivered.reopened ? "\(posted). Reopened \(name) and sent it" : "\(posted) and sent to \(name)", false)
        case "workspace-agent": return ("\(posted) and sent to the Workspace agent to pick up", false)
        default:
            if let e = delivered.error, !e.isEmpty { return ("\(posted) on GitHub, but not sent to \(name): \(e)", true) }
            return (posted, false)
        }
    }

    private func deliveredNotice(_ delivered: PrDelivery?, posted: String) {
        let (text, bad) = Self.deliveryText(delivered, posted: posted, sessionName: sessionName)
        flash(text, error: bad)
    }

    func flash(_ text: String, error: Bool = false) {
        notice = text
        noticeIsError = error
        noticeTask?.cancel()
        noticeTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(error ? 9 : 5))
            guard !Task.isCancelled else { return }
            self?.notice = nil
        }
    }
}
