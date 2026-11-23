import Foundation

// Plan artifacts (docs/API.md "Plan artifacts"): the plans, PRDs, design notes and briefs Sessions wrote, listed per
// Workspace in the right column ("Plans"), read in `ArtifactReader`, approved or sent back from there. A chat chip for
// `art-…` opens the same reader (`shephrd://artifact/<id>`).

extension APIClient {
    /// `archived: true` lists archived ones too.
    func artifacts(_ workspaceId: String, archived: Bool = false) async throws -> [Artifact] {
        try await send(DefaultEmpty<Artifact>.self, "GET", "workspaces/\(workspaceId)/artifacts",
                       query: archived ? [URLQueryItem(name: "archived", value: "1")] : []).wrappedValue
    }

    func artifact(_ id: String) async throws -> ArtifactContent {
        try await send(ArtifactContent.self, "GET", "artifacts/\(id)")
    }

    /// `approve` and `request-changes` have their own routes (the phone may use those two); the rest go to `/action`.
    func reviewArtifact(_ id: String, action: ArtifactAction, comment: String?) async throws -> ArtifactReviewResult {
        let body = ArtifactReviewRequest(comment: comment, action: action.rawValue)
        switch action {
        case .approve: return try await send(ArtifactReviewResult.self, "POST", "artifacts/\(id)/approve", body: body)
        case .requestChanges: return try await send(ArtifactReviewResult.self, "POST", "artifacts/\(id)/request-changes", body: body)
        default: return try await send(ArtifactReviewResult.self, "POST", "artifacts/\(id)/action", body: body)
        }
    }
}

extension Links {
    static func artifact(_ id: String) -> URL { URL(string: "shephrd://artifact/\(id)")! }
}

extension AppStore {
    /// A Workspace's artifacts, open ones first (awaiting approval, changes requested, draft), then the rest, newest first.
    func artifactList(_ workspaceId: String) -> [Artifact] {
        let order: [ArtifactStatus] = [.awaitingApproval, .changesRequested, .draft, .approved, .rejected, .superseded, .unknown]
        return (artifacts[workspaceId] ?? []).sorted {
            let a = order.firstIndex(of: $0.status) ?? 9, b = order.firstIndex(of: $1.status) ?? 9
            return a != b ? a < b : $0.updatedAt > $1.updatedAt
        }
    }

    /// An artifact by id from any Workspace already loaded.
    func knownArtifact(_ id: String) -> Artifact? {
        artifacts.values.lazy.flatMap { $0 }.first { $0.id == id }
    }

    func loadArtifacts(workspaceId: String) async {
        if demo {
            if artifacts[workspaceId] == nil { artifacts[workspaceId] = DemoArtifacts.list(workspaceId) }
            return
        }
        do { artifacts[workspaceId] = try await api.artifacts(workspaceId, archived: true) } catch { /* an older server has no route */ }
    }

    /// An `artifact` event: upsert it in its Workspace's list, and refresh the reader if it's open on it.
    func applyArtifact(_ a: Artifact) {
        var list = artifacts[a.workspaceId] ?? []
        if let i = list.firstIndex(where: { $0.id == a.id }) { list[i] = a } else { list.insert(a, at: 0) }
        artifacts[a.workspaceId] = list
        if openArtifactId == a.id {
            if let c = artifactContent[a.id], c.artifact.commit == a.commit {
                artifactContent[a.id]?.artifact = a
            } else {
                Task { await loadArtifactContent(a.id) }
            }
        }
    }

    /// Opens the reader on an artifact (the right column's row, a chat chip, `shephrd://artifact/<id>`).
    func openArtifact(_ id: String) {
        artifactError = nil
        openArtifactId = id
        Task { await loadArtifactContent(id) }
    }

    func loadArtifactContent(_ id: String) async {
        if demo {
            if let c = DemoArtifacts.content(id, list: artifacts.values.flatMap { $0 }) { artifactContent[id] = c } else { artifactError = "No artifact \(id)" }
            return
        }
        do {
            let c = try await api.artifact(id)
            artifactContent[id] = c
            applyArtifactQuietly(c.artifact)
        } catch {
            artifactError = error.localizedDescription
        }
    }

    private func applyArtifactQuietly(_ a: Artifact) {
        var list = artifacts[a.workspaceId] ?? []
        if let i = list.firstIndex(where: { $0.id == a.id }) { list[i] = a } else { list.insert(a, at: 0) }
        artifacts[a.workspaceId] = list
    }

    /// Approve, request changes (comment required), reject, supersede, reopen, archive, unarchive.
    func reviewArtifact(_ id: String, action: ArtifactAction, comment: String? = nil) async {
        let text = comment?.trimmingCharacters(in: .whitespacesAndNewlines)
        reviewingArtifact = id
        defer { reviewingArtifact = nil }
        if demo {
            guard var a = knownArtifact(id) else { return }
            let next: ArtifactStatus? = switch action {
            case .approve: .approved
            case .requestChanges: .changesRequested
            case .reject: .rejected
            case .supersede: .superseded
            case .reopen: .draft
            default: nil
            }
            if let next { a.status = next }
            if action == .archive { a.archivedAt = Date().timeIntervalSince1970 * 1000 }
            if action == .unarchive { a.archivedAt = nil }
            a.history.append(ArtifactEvent(at: Date().timeIntervalSince1970 * 1000, action: action, by: "user", status: a.status, comment: text, commit: a.commit))
            applyArtifact(a)
            artifactContent[id]?.artifact = a
            toast = Self.reviewToast(action, delivered: action == .approve || action == .requestChanges ? "session" : nil, owner: a.ownerName)
            return
        }
        do {
            let r = try await api.reviewArtifact(id, action: action, comment: text?.isEmpty == false ? text : nil)
            applyArtifact(r.artifact)
            artifactContent[id]?.artifact = r.artifact
            toast = Self.reviewToast(action, delivered: r.delivered, owner: r.artifact.ownerName)
        } catch {
            artifactError = error.localizedDescription
        }
    }

    static func reviewToast(_ action: ArtifactAction, delivered: String?, owner: String?) -> String {
        let done: String = switch action {
        case .approve: "Approved"
        case .requestChanges: "Changes requested"
        case .reject: "Rejected"
        case .supersede: "Marked superseded"
        case .reopen: "Reopened"
        case .archive: "Archived"
        case .unarchive: "Restored"
        default: "Done"
        }
        switch delivered {
        case "session"?: return "\(done) · sent to \(owner ?? "its session")"
        case "workspace-agent"?: return "\(done) · its session is closed, so the Workspace agent was told"
        default: return done
        }
    }
}

/// `--demo` fixtures: two artifacts for the demo Workspace, with real-looking markdown.
enum DemoArtifacts {
    static func list(_ workspaceId: String) -> [Artifact] {
        let now = Date().timeIntervalSince1970 * 1000
        func make(_ id: String, _ title: String, _ kind: ArtifactKind, _ status: ArtifactStatus, _ path: String, _ owner: String, ago: Double) -> Artifact {
            Artifact(id: id, workspaceId: workspaceId, orchestratorId: nil, ownerName: owner, requestId: nil, title: title, kind: kind,
                     status: status, source: "published", summary: summaries[id], branch: "feat/share-links-staging", path: path,
                     commit: "9f2c1e4b7a", supersededBy: nil, archivedAt: nil, createdAt: now - ago, updatedAt: now - ago,
                     history: [ArtifactEvent(at: now - ago, action: .published, by: "agent", status: status, comment: nil, commit: "9f2c1e4b7a")])
        }
        return [
            make("art-5a1c9d20", "Share links on staging", .plan, .awaitingApproval, "docs/plans/share-links.md", "Share links staging", ago: 12 * 60_000),
            make("art-0b7e44f1", "Coinbase onramp PRD", .prd, .approved, "docs/plans/coinbase-onramp.md", "Coinbase onramp", ago: 26 * 3_600_000),
        ]
    }

    static let summaries = [
        "art-5a1c9d20": "Public share links for a project, behind a flag, staged before prod.",
        "art-0b7e44f1": "Buy crypto in-app with Coinbase's hosted onramp.",
    ]

    static func content(_ id: String, list: [Artifact]) -> ArtifactContent? {
        guard let a = list.first(where: { $0.id == id }) else { return nil }
        let md = """
        # \(a.title)

        \(a.summary ?? "")

        ## Waves

        | Wave | What | Owner |
        |---|---|---|
        | 1 | Wire types and the share route | Claude Code |
        | 2 | Mac and iPhone share sheet | Claude Code |
        | 3 | Staging rollout behind `share_links` | You |

        ## Risks

        - Links must expire; default 7 days.
        - The preview image is generated on the server, never on the phone.
        """
        return ArtifactContent(artifact: a, markdown: md, from: "commit", rich: nil)
    }
}
