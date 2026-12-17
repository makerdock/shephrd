import AppKit
import Foundation

/// What you were writing in a PR's viewer and haven't sent: kept by the store per PR URL (`AppStore.prDrafts`), so
/// closing the viewer, opening an artifact over it, or a page change it caused (a reopened or closed Session) doesn't
/// throw it away. `commitId` is the head the pending line comments were written against; the review goes to it.
struct PRReviewDraft: Hashable, Sendable {
    var pending: [PrLineComment] = []
    var reviewBody = ""
    var comment = ""
    var replies: [String: String] = [:]
    var commitId: String?

    var isEmpty: Bool {
        pending.isEmpty && reviewBody.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && comment.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !replies.values.contains { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    }
}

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
    var pending: [PrLineComment] = [] {
        didSet {
            if pending.isEmpty { pendingCommit = nil } else if pendingCommit == nil { pendingCommit = detail?.headSha }
            saveDraft()
        }
    }
    /// The head the pending comments were written against (their line numbers are that commit's): the review goes to it.
    private(set) var pendingCommit: String?
    var reviewBody = "" { didSet { saveDraft() } }
    var submittingReview = false
    var comment = "" { didSet { saveDraft() } }
    var postingComment = false
    var merging = false
    /// The last write's outcome, in words ("Sent to Price alerts", "Reopened Billing and sent"). Clears itself.
    var notice: String?
    var noticeIsError = false
    /// `split` or `unified`, remembered across viewers.
    var diffStyle: String
    /// Replies typed in the Conversation tab's threads, by thread id.
    var replies: [String: String] = [:] { didSet { saveDraft() } }
    var busyThreads: Set<String> = []
    /// Threads whose reply is being sent (one at a time: a second click doesn't post it twice).
    var replying: Set<String> = []
    /// Where the unsent review lives between viewers (`AppStore.prDrafts`); nil in renders and tests.
    @ObservationIgnored var onDraftChange: ((PRReviewDraft?) -> Void)?
    @ObservationIgnored private var restoring = false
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
    /// The head `rawDiff` was read at: a new head reads it again.
    @ObservationIgnored private var rawDiffSha: String?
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

    /// Puts back what was being written the last time this PR was open.
    func restore(_ draft: PRReviewDraft?) {
        guard let draft else { return }
        restoring = true
        defer { restoring = false }
        pending = draft.pending
        pendingCommit = draft.pending.isEmpty ? nil : draft.commitId
        reviewBody = draft.reviewBody
        comment = draft.comment
        replies = draft.replies
    }

    var draft: PRReviewDraft {
        PRReviewDraft(pending: pending, reviewBody: reviewBody, comment: comment, replies: replies, commitId: pendingCommit)
    }

    /// Something unsent would be lost if the draft were dropped (Done asks first).
    var hasUnsent: Bool { !draft.isEmpty }

    /// Drop the unsent review, summary, comment and replies.
    func discardDraft() {
        pending = []
        reviewBody = ""
        comment = ""
        replies = [:]
        pushToDiff()
    }

    private func saveDraft() {
        guard !restoring, let onDraftChange else { return }
        let d = draft
        onDraftChange(d.isEmpty ? nil : d)
    }

    /// The pending comments were written against an older head than the one shown now.
    var pendingOnOlderHead: Bool {
        guard !pending.isEmpty, let c = pendingCommit, let head = detail?.headSha else { return false }
        return c != head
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
            if d.truncated.files, rawDiffSha != d.headSha {
                // The whole diff, read again for each new head (a stale one would put threads and comments on old lines).
                rawDiff = try? await api.prDiff(ref)
                rawDiffSha = rawDiff == nil ? nil : d.headSha
            } else if !d.truncated.files {
                rawDiff = nil
                rawDiffSha = nil
            }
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

    /// Nil when it went through, else why not. One reply per thread at a time.
    func reply(threadId: String, commentId: Int, body: String) async -> String? {
        guard !replying.contains(threadId) else { return "That reply is still being sent." }
        replying.insert(threadId)
        defer { replying.remove(threadId) }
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

    /// A summary typed or a line comment waiting: the header's Merge steps back while this is true.
    var reviewInProgress: Bool {
        !reviewBody.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !pending.isEmpty
    }

    /// Whether the summary has words in it (whitespace alone doesn't count).
    var hasSummary: Bool { !reviewBody.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    /// The verdict the one review button submits, read from what's written rather than picked: an empty summary
    /// approves, any summary requests changes, and on your own PR (GitHub takes no verdict there) it is a comment.
    /// Pending line comments go with whichever it is.
    var reviewEvent: ReviewEvent {
        if isOwnPR { return .comment }
        return hasSummary ? .requestChanges : .approve
    }

    /// Whether the review button can go: an approval always; a comment (your own PR) needs a summary or a line comment.
    var canSubmitReview: Bool {
        guard !submittingReview else { return false }
        return reviewEvent != .comment || hasSummary || !pending.isEmpty
    }

    /// The PR is the logged-in `gh` user's own: GitHub refuses a verdict on it, so the button posts a comment instead.
    var isOwnPR: Bool {
        guard let d = detail, let a = d.author, let v = d.viewer else { return false }
        return a.caseInsensitiveCompare(v) == .orderedSame
    }

    func submitReview() async {
        guard canSubmitReview else { return }
        submittingReview = true
        defer { submittingReview = false }
        let body = reviewBody.trimmingCharacters(in: .whitespacesAndNewlines)
        let event = reviewEvent   // read before the summary is cleared below
        do {
            let r = try await api.prReview(ref, PrReviewRequest(event: event.rawValue, body: body.isEmpty ? nil : body,
                                                                comments: pending.isEmpty ? nil : pending, commitId: reviewCommit, sendToSession: send))
            pending = []
            reviewBody = ""
            let what: String
            switch event {
            case .approve: what = "Approved"
            case .requestChanges: what = "Changes requested"
            case .comment: what = "Review posted"
            }
            deliveredNotice(r.delivered, posted: r.postedAs == "comment" ? Self.ownPrNotice : what)
            await load(fresh: true)
        } catch {
            // The summary and the pending line comments stay where they are (nothing above cleared them): fix the cause, submit again.
            flash(error.localizedDescription, error: true)
        }
    }

    /// The commit a review goes to: the one its pending comments were written against, else the head shown.
    var reviewCommit: String? { pending.isEmpty ? detail?.headSha : (pendingCommit ?? detail?.headSha) }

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

    static let ownPrNotice = "Posted as a comment: GitHub doesn’t allow a review on your own pull request"

    /// Whether a Session owns the PR: the server's link (`PullRequestDetail.session`), never a guess.
    /// The first message of a Session started from the viewer for a PR no Session owns.
    var startSessionPrompt: String {
        let branch = detail.map { " (branch \($0.headRef))" } ?? ""
        return "Take over this pull request\(branch): \(ref.url). Check out its branch, read the review comments, and make the changes it needs."
    }

    var hasSession: Bool { detail?.session != nil }

    /// What a write also does, under the comment box: from the server's link, not from the toggle alone.
    static func sendNote(sendToSession: Bool, hasSession: Bool, sessionName: String?) -> String {
        guard sendToSession else { return "GitHub only" }
        if hasSession { return "Also sent to \(sessionName ?? "the PR’s Session")" }
        return "No Session owns this PR: also sent to the Workspace agent, who can start one"
    }

    var sendNote: String { Self.sendNote(sendToSession: sendToSession, hasSession: hasSession, sessionName: sessionName) }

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
        guard !error else { return }   // an error stays until it is dismissed: it may be the only copy of why a write failed
        noticeTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(5))
            guard !Task.isCancelled else { return }
            self?.notice = nil
        }
    }

    func dismissNotice() {
        noticeTask?.cancel()
        notice = nil
    }
}
