import AppKit
import SwiftUI

/// "Reopen or add a Workspace" → GitHub: pick any repo the server's `gh` login can reach (you and every org you belong
/// to), and Shephrd clones it into the code folder and opens it as a Workspace (docs/API.md "GitHub"). An org that
/// enforces SSO or restricts third-party apps stays in the picker with what to do about it. Signing in is not here: with
/// no login (or no `gh`) it is one plain line. Errors are the server's plain-English `{error}`.
struct AddWorkspaceGitHub: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.renderingSnapshot) private var renderingSnapshot

    @State private var owners: GithubOwners?
    @State private var owner: String?
    @State private var query = ""
    @State private var page: GithubRepoPage?
    @State private var repos: [GithubRepo] = []
    @State private var loadingRepos = false
    @State private var job: GithubCloneJob?
    @State private var error: String?
    /// The sheet's own flow: a reopened repo opens through it, as on the other tab.
    private let flow: WorkspaceOpenFlow
    /// The server's home, for `~/…` paths (from `GET /workspaces/known`).
    let home: String?
    /// Preloaded avatars (off-screen renders, where `AsyncImage` has no time to load).
    var avatars: [String: NSImage] = [:]
    private let snapshot: Bool
    private var api: APIClient { store.api }

    init(home: String?, flow: WorkspaceOpenFlow, owners: GithubOwners? = nil, owner: String? = nil, query: String = "", page: GithubRepoPage? = nil,
         job: GithubCloneJob? = nil, avatars: [String: NSImage] = [:]) {
        self.home = home
        self.flow = flow
        self.avatars = avatars
        _owners = State(initialValue: owners)
        _owner = State(initialValue: owner ?? owners?.owners.first?.login)
        _query = State(initialValue: query)
        _page = State(initialValue: page)
        _repos = State(initialValue: page?.repos ?? [])
        _job = State(initialValue: job)
        snapshot = owners != nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let owners {
                switch owners.status {
                case .signedIn: signedIn(owners)
                case .noGh: plainLine("GitHub CLI isn’t installed on \(place). Install gh, then reopen this tab.")
                default: plainLine("GitHub isn’t signed in on \(place). Run gh auth login there, then reopen this tab.")
                }
            } else if error == nil {
                HStack(spacing: 8) {
                    Spinner(size: 14)
                    Text("Checking GitHub…").font(Theme.font(12)).foregroundStyle(Theme.textFaint)
                }
            }
            if let error {
                Label(error, systemImage: "exclamationmark.triangle").font(Theme.font(12)).foregroundStyle(Theme.warning)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .task {
            guard !snapshot else { return }
            await loadOwners()
        }
        // `canList` too: an org that let the login in ("Check again") loads its repos.
        .task(id: "\(owner ?? "")|\(owner.flatMap(ownerInfo)?.canList == true)|\(query)") {
            guard !snapshot, owners?.status == .signedIn, let owner, ownerInfo(owner)?.canList == true else { return }
            // Debounce typing.
            if !query.isEmpty { try? await Task.sleep(for: .milliseconds(250)) }
            guard !Task.isCancelled else { return }
            await loadRepos(owner: owner, page: 1)
        }
        .task(id: job?.id) { await pollJob() }
    }

    // MARK: Signed in

    @ViewBuilder
    private func signedIn(_ owners: GithubOwners) -> some View {
        FlowRow(spacing: 6) {
            ForEach(owners.owners) { o in
                GithubOwnerChip(owner: o, selected: owner == o.login, avatar: o.avatarUrl.flatMap { avatars[$0] }) { select(o) }
            }
        }
        if let job {
            progress(job)
        } else if let o = owner.flatMap(ownerInfo) {
            if o.canList {
                searchField
                list(o)
            } else {
                needsAccess(o)
            }
        }
        Text(footnote(owners)).font(Theme.font(11.5)).foregroundStyle(Theme.textFaint).fixedSize(horizontal: false, vertical: true)
    }

    private func footnote(_ owners: GithubOwners) -> String {
        let dir = owners.codeDir.map { AddWorkspaceSheet.tilde($0, home: home ?? "") } ?? "your code folder"
        let whereTo = store.isRemote ? "on \(store.serverName), into \(dir)" : "into \(dir)"
        return "Shephrd clones the repo \(whereTo) and opens it as a Workspace. A folder that already holds it is reused."
    }

    private func select(_ o: GithubOwner) {
        guard job == nil, owner != o.login else { return }
        owner = o.login
        repos = []
        page = nil
        error = nil
    }

    @ViewBuilder
    private var searchField: some View {
        if renderingSnapshot {
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass").font(.system(size: 11)).foregroundStyle(Theme.textFaint)
                SnapshotField(text: query, placeholder: "Search repos", minHeight: 24)
            }
        } else {
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass").font(.system(size: 11)).foregroundStyle(Theme.textFaint)
                TextField("Search repos", text: $query).textFieldStyle(.roundedBorder)
            }
        }
    }

    @ViewBuilder
    private func list(_ o: GithubOwner) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            if repos.isEmpty {
                Group {
                    if error != nil && !loadingRepos {
                        Text("Nothing to show.")
                    } else if loadingRepos || page == nil {
                        HStack(spacing: 8) {
                            Spinner(size: 14)
                            Text("Loading \(o.login)’s repos…")
                        }
                    } else {
                        Text(query.isEmpty ? "\(o.login) has no repos this login can see." : "No repos match “\(query)”.")
                    }
                }
                .font(Theme.font(12)).foregroundStyle(Theme.textFaint)
                .frame(maxWidth: .infinity, minHeight: 80)
            } else if renderingSnapshot {
                // A scroll view renders blank off screen: draw the first rows plainly.
                VStack(spacing: 0) { ForEach(repos.prefix(7)) { repoRow($0) } }
            } else {
                ScrollView {
                    LazyVStack(spacing: 0) {
                        ForEach(repos) { repoRow($0) }
                        if page?.hasMore == true {
                            Button(loadingRepos ? "Loading…" : "Show more") { Task { await loadRepos(owner: o.login, page: (page?.page ?? 1) + 1) } }
                                .disabled(loadingRepos).padding(.vertical, 8)
                        }
                    }
                }
                .frame(height: 320)
            }
        }
        .background(RoundedRectangle(cornerRadius: Theme.radiusMd).fill(Theme.surface))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusMd).strokeBorder(Theme.line))
        if let page, !repos.isEmpty {
            Text(Self.count(page))
                .font(Theme.font(11)).foregroundStyle(Theme.textFaint)
        }
    }

    static func count(_ page: GithubRepoPage) -> String {
        let what = page.query.isEmpty ? (page.total == 1 ? "1 repo" : "\(page.total) repos") : (page.total == 1 ? "1 repo matches" : "\(page.total) repos match")
        return "\(what) · most recently pushed first" + (page.truncated ? " · older repos aren’t listed; add those by URL" : "")
    }

    private func repoRow(_ r: GithubRepo) -> GithubRepoRow {
        GithubRepoRow(repo: r, opening: flow.busy != nil && flow.busy == r.workspace?.root, disabled: flow.busy != nil || job != nil,
                      add: { add(r) }, open: { if let ws = r.workspace { open(ws) } })
    }

    /// One formatter for every row (made once, not per row per render).
    private static let relative: RelativeDateTimeFormatter = {
        let f = RelativeDateTimeFormatter()
        f.unitsStyle = .full
        return f
    }()

    static func pushed(_ ms: Double?, now: Date = Date()) -> String {
        guard let ms else { return "Empty repo" }
        return "Pushed " + relative.localizedString(for: Date(timeIntervalSince1970: ms / 1000), relativeTo: now)
    }

    private func needsAccess(_ o: GithubOwner) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Label("Needs access", systemImage: "lock.trianglebadge.exclamationmark").font(Theme.font(13, .semibold)).foregroundStyle(Theme.warning)
            Text(o.accessHint ?? "This login can’t list \(o.login)’s repos.").font(Theme.font(12)).foregroundStyle(Theme.text)
                .fixedSize(horizontal: false, vertical: true)
            HStack {
                if let s = o.accessUrl, let u = URL(string: s), u.scheme == "https" {
                    Button("Open GitHub") { NSWorkspace.shared.open(u) }
                }
                Button("Check again") { Task { await loadOwners() } }
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: Theme.radiusMd).fill(Theme.surface))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusMd).strokeBorder(Theme.line))
    }

    // MARK: Clone progress

    private func progress(_ job: GithubCloneJob) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                if job.state == .failed {
                    Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(Theme.warning)
                } else if job.state == .done {
                    Image(systemName: "checkmark.circle.fill").foregroundStyle(Theme.ok)
                } else {
                    Spinner(size: 14)
                }
                Text(Self.title(job)).font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
            }
            if job.state == .cloning || job.state == .opening {
                CloneBar(fraction: min(max((job.percent ?? 0) / 100, 0), 1))
                Text(Self.detail(job, home: home)).font(Theme.font(11.5)).foregroundStyle(Theme.textFaint)
                Text("You can close this: the Workspace opens when it’s done.").font(Theme.font(11.5)).foregroundStyle(Theme.textFaint)
            }
            if job.state == .failed {
                Text(job.error ?? "The clone didn’t finish.").font(Theme.font(12)).foregroundStyle(Theme.text)
                    .fixedSize(horizontal: false, vertical: true)
                Button("Back to repos") { self.job = nil }
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: Theme.radiusMd).fill(Theme.surface))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusMd).strokeBorder(Theme.line))
    }

    static func title(_ job: GithubCloneJob) -> String {
        switch job.state {
        case .cloning: "Cloning \(job.fullName)…"
        case .opening: job.reused ? "Opening \(job.fullName)…" : "Cloned. Opening the Workspace…"
        case .done: "\(job.fullName) is open"
        case .failed: "Couldn’t add \(job.fullName)"
        case .unknown: job.fullName
        }
    }

    static func detail(_ job: GithubCloneJob, home: String?) -> String {
        let dest = AddWorkspaceSheet.tilde(job.dest, home: home ?? "")
        if job.state == .opening { return job.reused ? "\(dest) already holds this repo, so nothing was cloned." : "In \(dest)" }
        let pct = job.percent.map { " · \(Int($0.rounded()))%" } ?? ""
        return "\(job.phase ?? "Starting")\(pct) · into \(dest)"
    }

    private var place: String { store.isRemote ? store.serverName : "this Mac" }

    /// No login, or no `gh`: one line, and nothing to click.
    private func plainLine(_ text: String) -> some View {
        Text(text).font(Theme.font(12)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
    }

    // MARK: Actions

    private func ownerInfo(_ login: String) -> GithubOwner? { owners?.owners.first { $0.login == login } }

    private func loadOwners() async {
        do {
            let o = store.demo ? GithubFixtures.owners : try await api.githubOwners()
            guard !Task.isCancelled else { return }
            owners = o
            error = nil
            if owner == nil || !o.owners.contains(where: { $0.login == owner }) { owner = o.owners.first?.login }
        } catch {
            guard !Task.isCancelled else { return }
            self.error = AddWorkspaceSheet.message(error)
        }
    }

    private func loadRepos(owner: String, page n: Int) async {
        loadingRepos = true
        defer { loadingRepos = false }
        do {
            let asked = query
            let p = store.demo ? GithubFixtures.page(owner: owner, query: asked) : try await api.githubRepos(owner: owner, query: asked, page: n)
            // A late answer for an owner or query that changed since is dropped.
            guard !Task.isCancelled, owner == self.owner, asked == query else { return }
            page = p
            // A repo pushed between two pages moves: never list it twice.
            let seen = Set(repos.map(\.id))
            repos = n == 1 ? p.repos : repos + p.repos.filter { !seen.contains($0.id) }
            error = nil
        } catch {
            // The next search cancelled this one, or another owner was picked.
            guard !Task.isCancelled, owner == self.owner else { return }
            if n == 1 { repos = []; page = nil }
            self.error = AddWorkspaceSheet.message(error)
        }
    }

    private func add(_ r: GithubRepo) {
        guard job == nil, flow.busy == nil else { return }
        error = nil
        Task {
            if store.demo {
                if await flow.open("https://github.com/\(r.fullName)", store: store) != nil { dismiss() }
                return
            }
            do { job = try await api.githubClone(fullName: r.fullName) } catch { self.error = AddWorkspaceSheet.message(error) }
        }
    }

    private func pollJob() async {
        guard !snapshot else { return }
        var misses = 0
        while let j = job, j.state == .cloning || j.state == .opening {
            try? await Task.sleep(for: .milliseconds(400))
            guard !Task.isCancelled else { return }
            do {
                job = try await api.githubCloneJob(id: j.id)
                misses = 0
            } catch {
                guard !Task.isCancelled else { return }
                // One dropped poll is not a failed clone.
                misses += 1
                guard misses >= 5 else { continue }
                job = nil
                self.error = AddWorkspaceSheet.message(error)
                return
            }
        }
        if let j = job, j.state == .done, let id = j.workspaceId {
            await store.loadState()
            store.select(workspace: id)
            store.tabByWorkspace[id] = .workspaceAgent
            dismiss()
        }
    }

    private func open(_ ws: GithubRepoWorkspace) {
        if ws.state == .open, let id = ws.workspaceId {
            store.select(workspace: id)
            dismiss()
            return
        }
        Task {
            if await flow.open(ws.root, store: store) != nil { dismiss() }
        }
    }
}
