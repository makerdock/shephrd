import SwiftUI

// "Add a project" → GitHub: the Mac's Add Workspace GitHub tab on the phone (docs/API.md "GitHub"). Pick you or one of
// your orgs, search their repos, and the Mac clones the repo into its code folder and opens it. Owners and repos come
// from the Mac's own `gh` login: the phone sends only an `owner/repo` name (`POST /api/github/clone`), never a URL, a
// folder or a token. Signing in is not here. The wire types are the Mac's `Models/Wire.swift`, compiled in.

/// Where the tab reads from: the Mac over the LAN, or fixed data for the simulator snapshots (`-addProjectFixture`).
struct GitHubFeed: Sendable {
    var owners: @Sendable () async throws -> GithubOwners
    var repos: @Sendable (_ owner: String, _ query: String, _ page: Int) async throws -> GithubRepoPage
    var clone: @Sendable (_ fullName: String) async throws -> GithubCloneJob
    var job: @Sendable (_ id: String) async throws -> GithubCloneJob
}

/// The tab's state. Owned by the sheet, so a clone that is running survives a switch to the other tab.
@MainActor @Observable
final class GitHubBrowser {
    var owners: GithubOwners?
    var owner: String?
    var query = ""
    var page: GithubRepoPage?
    var repos: [GithubRepo] = []
    var loadingRepos = false
    var error: String?
    var job: GithubCloneJob?

    var running: Bool { job?.state == .cloning || job?.state == .opening }
    func info(_ login: String?) -> GithubOwner? { owners?.owners.first { $0.login == login } }

    /// A reusable-for-fixtures seed: the browser already showing `owners` and a first `page`.
    func seed(owners: GithubOwners, page: GithubRepoPage?, query: String = "", job: GithubCloneJob? = nil) {
        self.owners = owners
        owner = page?.owner ?? owners.owners.first?.login
        self.query = query
        self.page = page
        repos = page?.repos ?? []
        self.job = job
    }

    func loadOwners(_ feed: GitHubFeed) async {
        do {
            let o = try await feed.owners()
            guard !Task.isCancelled else { return }
            owners = o
            error = nil
            if owner == nil || !o.owners.contains(where: { $0.login == owner }) { owner = o.owners.first?.login }
        } catch {
            guard !Task.isCancelled else { return }
            self.error = error.localizedDescription
        }
    }

    func loadRepos(_ feed: GitHubFeed, owner: String, page n: Int) async {
        loadingRepos = true
        defer { loadingRepos = false }
        let asked = query
        do {
            let p = try await feed.repos(owner, asked, n)
            // A late answer for an owner or query that changed since is dropped.
            guard !Task.isCancelled, owner == self.owner, asked == query else { return }
            page = p
            // A repo pushed between two pages moves: never list it twice.
            let seen = Set(repos.map(\.id))
            repos = n == 1 ? p.repos : repos + p.repos.filter { !seen.contains($0.id) }
            error = nil
        } catch {
            guard !Task.isCancelled, owner == self.owner else { return }
            if n == 1 { repos = []; page = nil }
            self.error = error.localizedDescription
        }
    }

    func select(_ o: GithubOwner) {
        guard !running, owner != o.login else { return }
        owner = o.login
        repos = []
        page = nil
        error = nil
    }

    /// Starts the clone → the job; `follow` then reads it until it settles.
    func start(_ feed: GitHubFeed, _ repo: GithubRepo) async {
        guard !running else { return }
        error = nil
        do { job = try await feed.clone(repo.fullName) } catch { self.error = error.localizedDescription }
    }

    /// Reads the job until it settles → the new project's id, or nil when it failed (`job` / `error` say why) or the
    /// sheet closed. One dropped poll is not a failed clone.
    func follow(_ feed: GitHubFeed, every delay: Duration = .milliseconds(600)) async -> String? {
        var misses = 0
        while let j = job, running {
            try? await Task.sleep(for: delay)
            guard !Task.isCancelled else { return nil }
            do {
                job = try await feed.job(j.id)
                misses = 0
            } catch {
                guard !Task.isCancelled else { return nil }
                misses += 1
                guard misses >= 5 else { continue }
                job = nil
                self.error = error.localizedDescription
            }
        }
        return job?.state == .done ? job?.workspaceId : nil
    }
}

// MARK: - Sections

/// The GitHub tab's list sections. `open` takes a repo that is already a project (go to it, or reopen it).
struct GitHubSections: View {
    @Bindable var browser: GitHubBrowser
    let feed: GitHubFeed
    let home: String?
    let reopening: String?
    let onAdd: (GithubRepo) -> Void
    let onOpen: (GithubRepoWorkspace) -> Void

    var body: some View {
        Group {
            if let owners = browser.owners {
                switch owners.status {
                case .signedIn: signedIn(owners)
                case .noGh: plain("GitHub CLI isn’t installed on your Mac.", "Install gh there, then pull down to check again.", icon: "terminal")
                default: plain("GitHub isn’t signed in on your Mac.", "Run gh auth login there, then pull down to check again.", icon: "person.crop.circle.badge.exclamationmark")
                }
            } else if let error = browser.error {
                Section { Label(error, systemImage: "wifi.exclamationmark").foregroundStyle(HomeTone.warning).font(Theme.text(.footnote)).listRowBackground(Theme.surface1) }
                Section { Button("Try again") { Task { await browser.loadOwners(feed) } }.listRowBackground(Theme.surface1) }
            } else {
                Section { HStack(spacing: 10) { ProgressView(); Text("Checking GitHub…").foregroundStyle(Theme.text2) }.listRowBackground(Theme.surface1) }
            }
        }
        .task { if browser.owners == nil { await browser.loadOwners(feed) } }
        // `canList` too: an org that let the login in ("Check again") loads its repos.
        .task(id: "\(browser.owner ?? "")|\(browser.info(browser.owner)?.canList == true)|\(browser.query)") {
            guard browser.owners?.status == .signedIn, let owner = browser.owner, browser.info(owner)?.canList == true else { return }
            if browser.page != nil && browser.page?.owner == owner && browser.page?.query == browser.query { return }
            // Debounce typing.
            if !browser.query.isEmpty { try? await Task.sleep(for: .milliseconds(300)) }
            guard !Task.isCancelled else { return }
            await browser.loadRepos(feed, owner: owner, page: 1)
        }
    }

    private func plain(_ title: String, _ detail: String, icon: String) -> some View {
        Section {
            VStack(alignment: .leading, spacing: 6) {
                Label(title, systemImage: icon).font(Theme.text(.callout, .semibold)).foregroundStyle(Theme.text)
                Text(detail).font(Theme.text(.footnote)).foregroundStyle(Theme.text2)
                Text("You can still clone any repo by its URL on the other tab.").font(Theme.text(.footnote)).foregroundStyle(Theme.text3)
            }
            .padding(.vertical, 6)
            .listRowBackground(Theme.surface1)
        }
    }

    @ViewBuilder
    private func signedIn(_ owners: GithubOwners) -> some View {
        if let job = browser.job {
            Section { CloneCard(job: job, home: home) { browser.job = nil }.listRowBackground(Theme.surface1) }
        } else {
            Section {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(owners.owners) { o in
                            OwnerChip(owner: o, selected: browser.owner == o.login) { browser.select(o) }
                        }
                    }
                    .padding(.horizontal, 16).padding(.vertical, 4)
                }
                .listRowInsets(EdgeInsets())
                .listRowBackground(Color.clear)
            } header: {
                Text("Account")
            }
            if let o = browser.info(browser.owner) {
                if o.canList { repoList(o) } else { needsAccess(o) }
            }
        }
        if let error = browser.error, browser.owners != nil {
            Section { Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(HomeTone.warning).font(Theme.text(.footnote)).listRowBackground(Theme.surface1) }
        }
    }

    @ViewBuilder
    private func repoList(_ o: GithubOwner) -> some View {
        Section {
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass").foregroundStyle(Theme.text3)
                TextField("Search \(o.login)’s repos", text: $browser.query)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.search)
                if !browser.query.isEmpty {
                    Button { browser.query = "" } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(Theme.text3) }
                        .buttonStyle(.plain).accessibilityLabel("Clear search")
                }
            }
            .frame(minHeight: 44)
            .listRowBackground(Theme.surface1)
            if browser.repos.isEmpty {
                Group {
                    if browser.error != nil && !browser.loadingRepos {
                        Text("Nothing to show.")
                    } else if browser.loadingRepos || browser.page == nil {
                        HStack(spacing: 8) { ProgressView(); Text("Loading \(o.login)’s repos…") }
                    } else {
                        Text(browser.query.isEmpty ? "\(o.login) has no repos your Mac’s login can see." : "No repos match “\(browser.query)”.")
                    }
                }
                .font(Theme.text(.footnote)).foregroundStyle(Theme.text2)
                .frame(maxWidth: .infinity, minHeight: 60)
                .listRowBackground(Theme.surface1)
            }
            ForEach(browser.repos) { r in
                RepoRow(repo: r, busy: reopening != nil && reopening == r.workspace?.root,
                        disabled: reopening != nil || browser.running,
                        add: { onAdd(r) }, open: { if let ws = r.workspace { onOpen(ws) } })
                    .listRowBackground(Theme.surface1)
            }
            if browser.page?.hasMore == true {
                Button {
                    Task { await browser.loadRepos(feed, owner: o.login, page: (browser.page?.page ?? 1) + 1) }
                } label: {
                    HStack { Spacer(); if browser.loadingRepos { ProgressView() } else { Text("Show more") }; Spacer() }
                }
                .disabled(browser.loadingRepos)
                .frame(minHeight: 44)
                .listRowBackground(Theme.surface1)
            }
        } header: {
            Text("Repositories")
        } footer: {
            VStack(alignment: .leading, spacing: 4) {
                if let page = browser.page, !browser.repos.isEmpty { Text(Self.count(page)) }
                Text(Self.footnote(browser.owners, home: home))
            }
        }
    }

    static func count(_ page: GithubRepoPage) -> String {
        let what = page.query.isEmpty ? (page.total == 1 ? "1 repo" : "\(page.total) repos") : (page.total == 1 ? "1 repo matches" : "\(page.total) repos match")
        return "\(what) · most recently pushed first" + (page.truncated ? " · older repos aren’t listed; add those by URL" : "")
    }

    static func footnote(_ owners: GithubOwners?, home: String?) -> String {
        let dir = owners?.codeDir.map { AddProjectSheet.tilde($0, home: home ?? "") } ?? "its code folder"
        return "Your Mac clones the repo into \(dir) and opens it as a project. A folder that already holds it is reused."
    }

    private func needsAccess(_ o: GithubOwner) -> some View {
        Section {
            VStack(alignment: .leading, spacing: 10) {
                Label("Needs access", systemImage: "lock.trianglebadge.exclamationmark").font(Theme.text(.callout, .semibold)).foregroundStyle(HomeTone.warning)
                Text(o.accessHint ?? "Your Mac’s GitHub login can’t list \(o.login)’s repos.").font(Theme.text(.footnote)).foregroundStyle(Theme.text2)
                HStack(spacing: 10) {
                    if let s = o.accessUrl, let u = URL(string: s), u.scheme == "https" {
                        Link(destination: u) { Text("Open GitHub").font(Theme.text(.subheadline, .semibold)).padding(.horizontal, 12).frame(minHeight: 36).background(Theme.accentSoft, in: Capsule()) }
                            .foregroundStyle(Theme.accent)
                    }
                    Button { Task { await browser.loadOwners(feed) } } label: {
                        Text("Check again").font(Theme.text(.subheadline, .semibold)).padding(.horizontal, 12).frame(minHeight: 36).background(Theme.accentSoft, in: Capsule())
                    }
                    .buttonStyle(.plain).foregroundStyle(Theme.accent)
                }
            }
            .padding(.vertical, 6)
            .listRowBackground(Theme.surface1)
        } header: {
            Text("Repositories")
        }
    }
}

// MARK: - Parts

/// One account in the picker: avatar, login ("you" for the user), and a lock when the login can't list its repos.
struct OwnerChip: View {
    let owner: GithubOwner
    let selected: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                RepoAvatar(url: owner.avatarUrl, name: owner.login, round: owner.kind == .user)
                Text(owner.kind == .user ? "\(owner.login) (you)" : owner.login)
                    .font(Theme.text(.subheadline, selected ? .semibold : .regular)).lineLimit(1)
                if !owner.canList { Image(systemName: "lock.trianglebadge.exclamationmark").font(Theme.text(.caption)).foregroundStyle(HomeTone.warning) }
            }
            .foregroundStyle(selected ? Theme.onAccent : Theme.text)
            .padding(.leading, 6).padding(.trailing, 12)
            .frame(minHeight: 40)
            .frame(maxWidth: 240)
            .background(selected ? Theme.accent : Theme.surface1, in: Capsule())
            .overlay(Capsule().strokeBorder(Theme.line))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(owner.canList ? owner.login : "\(owner.login), needs access")
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

/// A repo: name, Private / Fork / Archived badges, description, last push, and Add (or Open when it's already a project).
struct RepoRow: View {
    let repo: GithubRepo
    let busy: Bool
    let disabled: Bool
    let add: () -> Void
    let open: () -> Void

    var body: some View {
        HStack(alignment: .center, spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
                Text(repo.name).font(Theme.text(.callout, .medium)).foregroundStyle(Theme.text).lineLimit(1).truncationMode(.middle)
                if repo.private || repo.fork || repo.archived {
                    HStack(spacing: 4) {
                        if repo.private { RepoBadge(text: "Private", icon: "lock.fill") }
                        if repo.fork { RepoBadge(text: "Fork", icon: "tuningfork") }
                        if repo.archived { RepoBadge(text: "Archived", icon: "archivebox", tint: HomeTone.warning) }
                    }
                }
                if let d = repo.description, !d.isEmpty { Text(d).font(Theme.text(.footnote)).foregroundStyle(Theme.text2).lineLimit(2) }
                Text(Self.pushed(repo.pushedAt)).font(Theme.text(.caption)).foregroundStyle(Theme.text3)
            }
            Spacer(minLength: 8)
            Button(action: repo.workspace == nil ? add : open) {
                if busy {
                    ProgressView()
                } else {
                    Text(repo.workspace == nil ? "Add" : "Open").font(Theme.text(.subheadline, .semibold))
                }
            }
            .buttonStyle(.plain)
            .padding(.horizontal, 14).frame(minWidth: 62, minHeight: 36)
            .foregroundStyle(repo.workspace == nil ? Theme.onAccent : Theme.accent)
            .background(repo.workspace == nil ? Theme.accent : Theme.accentSoft, in: Capsule())
            .disabled(disabled)
            .opacity(disabled && !busy ? 0.5 : 1)
            .accessibilityLabel("\(repo.workspace == nil ? "Add" : "Open") \(repo.fullName)")
        }
        .frame(minHeight: 56)
        .padding(.vertical, 4)
    }

    private static let relative: RelativeDateTimeFormatter = {
        let f = RelativeDateTimeFormatter()
        f.unitsStyle = .full
        return f
    }()

    static func pushed(_ ms: Double?, now: Date = Date()) -> String {
        guard let ms else { return "Empty repo" }
        return "Pushed " + relative.localizedString(for: Date(timeIntervalSince1970: ms / 1000), relativeTo: now)
    }
}

struct RepoBadge: View {
    var text: String
    var icon: String
    var tint: Color = Theme.text2

    var body: some View {
        HStack(spacing: 3) {
            Image(systemName: icon).font(Theme.font(9))
            Text(text).font(Theme.text(.caption2, .medium))
        }
        .foregroundStyle(tint)
        .padding(.horizontal, 6).padding(.vertical, 2)
        .background(Theme.surface2, in: Capsule())
    }
}

/// A GitHub avatar: round for a person, rounded square for an org (as GitHub draws them), initials until it loads.
struct RepoAvatar: View {
    let url: String?
    let name: String
    var round: Bool
    private let size: CGFloat = 28

    var body: some View {
        Group {
            if let url, let u = URL(string: url), u.scheme == "https" {
                AsyncImage(url: u) { phase in
                    if let img = phase.image { img.resizable().scaledToFill() } else { monogram }
                }
            } else {
                monogram
            }
        }
        .frame(width: size, height: size)
        .clipShape(RoundedRectangle(cornerRadius: round ? size / 2 : 7, style: .continuous))
        .accessibilityHidden(true)
    }

    private var monogram: some View {
        Text(String(name.prefix(1)).uppercased()).font(Theme.text(.caption, .semibold)).foregroundStyle(Theme.text)
            .frame(width: size, height: size).background(Theme.surface3)
    }
}

/// The clone's progress (or why it failed), in place of the list while it runs.
struct CloneCard: View {
    let job: GithubCloneJob
    let home: String?
    let back: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                switch job.state {
                case .failed: Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(HomeTone.warning)
                case .done: Image(systemName: "checkmark.circle.fill").foregroundStyle(Theme.done)
                default: ProgressView()
                }
                Text(Self.title(job)).font(Theme.text(.callout, .semibold)).foregroundStyle(Theme.text).lineLimit(2)
            }
            if job.state == .cloning || job.state == .opening {
                ProgressBar(fraction: min(max((job.percent ?? 0) / 100, 0), 1))
                Text(Self.detail(job, home: home)).font(Theme.text(.footnote)).foregroundStyle(Theme.text2)
                Text("The project opens here when it’s done.").font(Theme.text(.footnote)).foregroundStyle(Theme.text3)
            }
            if job.state == .failed {
                Text(job.error ?? "The clone didn’t finish.").font(Theme.text(.footnote)).foregroundStyle(Theme.text2)
                Button("Back to repos", action: back).font(Theme.text(.subheadline, .semibold)).tint(Theme.accent)
            }
        }
        .padding(.vertical, 6)
        .accessibilityElement(children: .combine)
    }

    static func title(_ job: GithubCloneJob) -> String {
        switch job.state {
        case .cloning: "Cloning \(job.fullName)…"
        case .opening: job.reused ? "Opening \(job.fullName)…" : "Cloned. Opening the project…"
        case .done: "\(job.fullName) is open"
        case .failed: "Couldn’t add \(job.fullName)"
        case .unknown: job.fullName
        }
    }

    static func detail(_ job: GithubCloneJob, home: String?) -> String {
        let dest = AddProjectSheet.tilde(job.dest, home: home ?? "")
        if job.state == .opening { return job.reused ? "\(dest) already holds this repo, so nothing was cloned." : "In \(dest)" }
        let pct = job.percent.map { " · \(Int($0.rounded()))%" } ?? ""
        return "\(job.phase ?? "Starting")\(pct) · into \(dest)"
    }
}

/// A plain drawn bar (a linear `ProgressView` draws nothing off screen), with a sliver at 0%.
struct ProgressBar: View {
    var fraction: Double

    var body: some View {
        Capsule().fill(Theme.surface3).frame(height: 6)
            .overlay(alignment: .leading) {
                GeometryReader { g in Capsule().fill(Theme.accent).frame(width: max(6, g.size.width * fraction)) }
            }
            // The bar grows smoothly between the clone's progress reports.
            .motion(value: fraction)
            .accessibilityElement()
            .accessibilityLabel("Clone progress")
            .accessibilityValue("\(Int((fraction * 100).rounded())) percent")
    }
}
