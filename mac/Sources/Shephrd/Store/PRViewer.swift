import AppKit
import Foundation

/// The PR the in-app viewer shows (`AppStore.viewingPR`): a GitHub PR URL, the Workspace whose routes read it, and the
/// Session that raised it when the caller knew (the viewer's detail read names it too, `PullRequestDetail.session`).
struct PRRef: Hashable, Identifiable, Sendable {
    var url: String
    /// `owner/name`, from the URL.
    var repo: String
    var number: Int
    var workspaceId: String
    var orchestratorId: String?
    var id: String { url }

    /// `https://github.com/<owner>/<name>/pull/<n>` (anything after the number, `/files` or `#…`, is ignored) → repo and number.
    static func parse(_ url: String) -> (repo: String, number: Int)? {
        guard let u = URL(string: url), u.scheme == "https" || u.scheme == "http", u.host?.lowercased() == "github.com" else { return nil }
        let parts = u.path.split(separator: "/").map(String.init)
        guard parts.count >= 4, parts[2] == "pull", let n = Int(parts[3]), n > 0, !parts[0].isEmpty, !parts[1].isEmpty else { return nil }
        return ("\(parts[0])/\(parts[1])", n)
    }

    /// The PR's own page (no `/files` or fragment), for "Open on GitHub".
    var githubURL: URL? { URL(string: "https://github.com/\(repo)/pull/\(number)") }
}

/// The one way the app opens a pull request: every PR row and chip (the Session history's chips, the Pull requests
/// section's Session and repo rows, chat chips, the Session page's PR rows, Needs you, the Overview, recovery) calls
/// `showPR`, which opens the in-app viewer over the page (`RootView`, like the artifact reader). Each of those keeps an
/// "Open on GitHub" in its context menu; the viewer's toolbar has one too.
extension AppStore {
    /// Open the PR at `url`. `workspaceId` is the Workspace whose list it came from, `orchestratorId` the Session that
    /// raised it, when known (the viewer sends what you write there to that Session). A link that isn't a GitHub PR, or
    /// one no Workspace can read, opens in the browser instead.
    func showPR(url: String, workspaceId: String?, orchestratorId: String?) {
        guard let u = URL(string: url), u.scheme == "https" || u.scheme == "http" else {
            toast = "No link for that PR"
            return
        }
        guard let parsed = PRRef.parse(url), let ws = prWorkspace(url: url, given: workspaceId, orchestratorId: orchestratorId) else {
            NSWorkspace.shared.open(u)
            return
        }
        let ref = PRRef(url: url, repo: parsed.repo, number: parsed.number, workspaceId: ws, orchestratorId: orchestratorId)
        leavingFigma { [weak self] in
            self?.viewingArtifact = nil
            self?.viewingPR = ref
        }
    }

    /// Which Workspace's routes read a PR: the caller's, else the one whose PR lists hold it, else the Session's, else the
    /// selected one (the server answers 403 when the repo isn't that Workspace's, and the viewer says so).
    func prWorkspace(url: String, given: String?, orchestratorId: String?) -> String? {
        if let given, workspaces.contains(where: { $0.id == given }) { return given }
        if let ws = workspacePrs.first(where: { $0.value.contains { $0.url == url } })?.key { return ws }
        if let ws = workspaceRepoPrs.first(where: { $0.value.contains { $0.url == url } })?.key { return ws }
        if let o = orchestratorId, let ws = workspace(of: o) { return ws.id }
        return given ?? selectedWorkspace?.id
    }

    /// The artifact reader, the PR viewer or the canvas viewer covers the page (and hides the side chat).
    var readerOpen: Bool { viewingArtifact != nil || viewingPR != nil || viewingCanvas != nil }
}

// MARK: - Routes (docs/API.md "PR viewer")

extension APIClient {
    private func prPath(_ ref: PRRef, _ tail: String = "") -> String {
        "workspaces/\(ref.workspaceId)/pull-requests/\(ref.number)" + (tail.isEmpty ? "" : "/\(tail)")
    }

    private func repoQuery(_ ref: PRRef) -> [URLQueryItem] { [URLQueryItem(name: "repo", value: ref.repo)] }

    /// `GET …/pull-requests/:number?repo=` (`fresh` skips the server's short cache, after a write).
    func prDetail(_ ref: PRRef, fresh: Bool = false) async throws -> PullRequestDetail {
        var q = repoQuery(ref)
        if fresh { q.append(URLQueryItem(name: "fresh", value: "1")) }
        return try await send(PullRequestDetail.self, "GET", prPath(ref), query: q, timeout: APIClient.slowTimeout)
    }

    /// `GET …/diff`: the whole unified diff, or nil when GitHub won't produce it (413): render each `PrFile.patch` then.
    func prDiff(_ ref: PRRef) async throws -> String? {
        do {
            let data = try await raw("GET", prPath(ref, "diff"), query: repoQuery(ref), timeout: APIClient.slowTimeout)
            return String(decoding: data, as: UTF8.self)
        } catch APIError.http(let status, _) where status == 413 {
            return nil
        }
    }

    func prComment(_ ref: PRRef, _ body: PrCommentRequest) async throws -> PrWriteResult<PrIssueComment> {
        try await send(PrWriteResult<PrIssueComment>.self, "POST", prPath(ref, "comments"), query: repoQuery(ref), body: body, timeout: APIClient.slowTimeout)
    }

    func prInlineComment(_ ref: PRRef, _ body: PrInlineCommentRequest) async throws -> PrWriteResult<PrThreadComment> {
        try await send(PrWriteResult<PrThreadComment>.self, "POST", prPath(ref, "review-comments"), query: repoQuery(ref), body: body, timeout: APIClient.slowTimeout)
    }

    func prReply(_ ref: PRRef, commentId: Int, _ body: PrReplyRequest) async throws -> PrWriteResult<PrThreadComment> {
        try await send(PrWriteResult<PrThreadComment>.self, "POST", prPath(ref, "review-comments/\(commentId)/replies"), query: repoQuery(ref), body: body,
                       timeout: APIClient.slowTimeout)
    }

    func prReview(_ ref: PRRef, _ body: PrReviewRequest) async throws -> PrWriteResult<PrReview> {
        try await send(PrWriteResult<PrReview>.self, "POST", prPath(ref, "reviews"), query: repoQuery(ref), body: body, timeout: APIClient.slowTimeout)
    }

    func prResolve(_ ref: PRRef, threadId: String, resolve: Bool) async throws -> PrWriteResult<PrThreadState> {
        // GraphQL node ids are URL-safe (`PRRT_kwDO…`); `request` percent-encodes the path as it builds the URL.
        try await send(PrWriteResult<PrThreadState>.self, "POST", prPath(ref, "threads/\(threadId)/\(resolve ? "resolve" : "unresolve")"), query: repoQuery(ref),
                       timeout: APIClient.slowTimeout)
    }

    func prMerge(_ ref: PRRef, _ body: PrMergeRequest) async throws -> PrWriteResult<PrMergeResult> {
        try await send(PrWriteResult<PrMergeResult>.self, "POST", prPath(ref, "merge"), query: repoQuery(ref), body: body, timeout: APIClient.slowTimeout)
    }
}
