import SwiftUI

/// What a fixture run of the Add project sheet shows (`-addProjectFixture`): the sheet's mode, a seeded GitHub tab and
/// the feed behind it, so nothing reaches a server.
struct AddProjectFixture {
    var mode: AddProjectSheet.Mode = .github
    var known: KnownWorkspaces?
    var seed: (@MainActor (GitHubBrowser) -> Void)?
    var feed: GitHubFeed
}

#if DEBUG

enum AddProjectFixtures {
    private static func decode<T: Decodable>(_ type: T.Type, _ json: String) -> T { try! JSONDecoder().decode(type, from: Data(json.utf8)) }

    static let known = decode(KnownWorkspaces.self, #"{"home":"/Users/dev","known":[{"root":"/Users/dev/code/notes-app","name":"notes-app","lastSeenAt":1764000000000}]}"#)

    private static func owner(_ login: String, _ kind: String = "org", access: String = "ok", hint: String? = nil, url: String? = nil) -> String {
        """
        {"login":"\(login)","kind":"\(kind)","access":"\(access)","accessHint":\(hint.map { "\"\($0)\"" } ?? "null"),"accessUrl":\(url.map { "\"\($0)\"" } ?? "null"),"avatarUrl":null}
        """
    }

    static let owners = decode(GithubOwners.self, """
        {"status":"signed-in","viewer":"maya","codeDir":"/Users/dev/Documents/code","owners":[\(owner("maya", "user")),\(owner("makerdock")),\(owner("acme-corp", access: "sso", hint: "acme-corp enforces SAML single sign-on. Authorize the GitHub CLI for it, then check again.", url: "https://github.com/orgs/acme-corp/sso"))]}
        """)

    private static let day = 86_400_000.0
    private static let now = Date().timeIntervalSince1970 * 1000

    private static func repo(_ owner: String, _ name: String, _ description: String?, private p: Bool = false, fork: Bool = false, archived: Bool = false,
                             daysAgo: Double? = 1, workspace: String? = nil) -> GithubRepo {
        GithubRepo(fullName: "\(owner)/\(name)", owner: owner, name: name, description: description, private: p, fork: fork, archived: archived,
                   pushedAt: daysAgo.map { now - $0 * day }, defaultBranch: "main",
                   workspace: workspace.map { GithubRepoWorkspace(state: .known, workspaceId: nil, root: $0) })
    }

    static let repos: [GithubRepo] = [
        repo("makerdock", "shephrd", "Native Mac and iPhone app over herdr agent fleets", private: true, daysAgo: 0.1, workspace: "/Users/dev/code/shephrd"),
        repo("makerdock", "landing", "Marketing site", daysAgo: 2),
        repo("makerdock", "notes-app", nil, private: true, daysAgo: 6),
        repo("makerdock", "dotfiles", "Shell, git and editor config", fork: true, daysAgo: 40),
        repo("makerdock", "old-prototype", "Replaced by the rewrite", archived: true, daysAgo: 400),
        repo("makerdock", "empty-repo", nil, daysAgo: nil),
    ]

    /// Worst case (break-ui): a 100-char name with no break points, a long description, emoji and non-Latin text.
    static let worst: [GithubRepo] = [
        repo("makerdock", "an-extraordinarily-long-repository-name-that-keeps-going-and-going-with-no-spaces-to-wrap-at-all-ok", String(repeating: "A very long description that goes on. ", count: 8), private: true, fork: true, archived: true),
        repo("makerdock", "日本語のリポジトリ", "説明文もとても長い日本語のテキストです。説明文もとても長い日本語のテキストです。説明文もとても長い日本語のテキストです。", daysAgo: 3),
        repo("makerdock", "🚀-launch-pad", "🔥🔥🔥 emoji everywhere 🔥🔥🔥", daysAgo: 0.01, workspace: "/Users/dev/code/launch"),
        repo("makerdock", "a", "x", daysAgo: 900),
    ] + (1...40).map { repo("makerdock", "service-\($0)", "Microservice number \($0)", daysAgo: Double($0)) }

    private static func page(_ owner: String, _ query: String, _ all: [GithubRepo], hasMore: Bool = false, truncated: Bool = false, total: Int? = nil) -> GithubRepoPage {
        let q = query.lowercased()
        let hits = all.filter { q.isEmpty || $0.name.lowercased().contains(q) || ($0.description ?? "").lowercased().contains(q) }
        return GithubRepoPage(owner: owner, query: query, page: 1, perPage: 30, total: total ?? hits.count, hasMore: hasMore, truncated: truncated, repos: hits)
    }

    static func job(_ state: GithubCloneState, percent: Double? = 42, error: String? = nil) -> GithubCloneJob {
        GithubCloneJob(id: "c1", fullName: "makerdock/landing", state: state, phase: state == .cloning ? "Downloading" : nil, percent: percent,
                       dest: "/Users/dev/Documents/code/landing", reused: false, workspaceId: state == .done ? "w9" : nil, error: error, startedAt: now)
    }

    private static func feed(_ list: [GithubRepo] = repos, ownersResult: GithubOwners = owners, job j: GithubCloneJob? = nil, fail: String? = nil) -> GitHubFeed {
        struct Failure: LocalizedError { var errorDescription: String? }
        return GitHubFeed(
            owners: { if let fail { throw Failure(errorDescription: fail) }; return ownersResult },
            repos: { owner, query, _ in
                if let fail { throw Failure(errorDescription: fail) }
                return page(owner, query, list, hasMore: list.count > 30, truncated: list.count > 30, total: list.count > 30 ? 612 : nil)
            },
            clone: { _ in j ?? job(.cloning) },
            job: { _ in j ?? job(.cloning) })
    }

    /// `-addProjectFixture [list|search|clone|failed|signedout|nogh|access|offline|worst|folder]`.
    static func fixture(_ mode: String) -> AddProjectFixture {
        func seeded(_ o: GithubOwners = owners, list: [GithubRepo] = repos, query: String = "", job: GithubCloneJob? = nil, owner: String? = nil) -> @MainActor (GitHubBrowser) -> Void {
            { b in
                let login = owner ?? o.owners.first?.login ?? ""
                let q = query.lowercased()
                let hits = list.filter { q.isEmpty || $0.name.lowercased().contains(q) || ($0.description ?? "").lowercased().contains(q) }
                b.seed(owners: o, page: page(login, query, hits, hasMore: hits.count > 30, truncated: hits.count > 30, total: hits.count > 30 ? 612 : nil), query: query, job: job)
                if o.owners.first(where: { $0.login == login })?.canList != true { b.page = nil }
                b.owner = login
            }
        }
        switch mode {
        case "search": return .init(known: known, seed: seeded(list: repos.map { var r = $0; r.workspace = nil; return r }, query: "o"), feed: feed())
        case "clone": return .init(known: known, seed: seeded(job: job(.cloning)), feed: feed(job: job(.cloning)))
        case "failed": return .init(known: known, seed: seeded(job: job(.failed, percent: nil, error: "That repo needs a login this Mac doesn’t have. Run gh auth login there, then try again.")), feed: feed(job: job(.failed)))
        case "signedout": return .init(known: known, seed: { $0.seed(owners: decode(GithubOwners.self, #"{"status":"signed-out","viewer":null,"owners":[],"codeDir":null}"#), page: nil) }, feed: feed())
        case "nogh": return .init(known: known, seed: { $0.seed(owners: decode(GithubOwners.self, #"{"status":"no-gh","viewer":null,"owners":[],"codeDir":null}"#), page: nil) }, feed: feed())
        case "access": return .init(known: known, seed: seeded(owner: "acme-corp"), feed: feed())
        case "offline": return .init(known: known, seed: nil, feed: feed(fail: "Couldn’t reach your Mac. Check you’re on the same Wi-Fi."))
        case "worst": return .init(known: known, seed: seeded(list: worst), feed: feed(worst))
        case "folder": return .init(mode: .folder, known: known, seed: nil, feed: feed())
        default: return .init(known: known, seed: seeded(), feed: feed())
        }
    }
}

/// `-addProjectFixture [list|search|clone|failed|signedout|nogh|access|offline|worst|folder]`: the Add project sheet over an
/// empty screen on made-up GitHub data, no server. For simulator screenshots.
struct AddProjectFixtureScreen: View {
    @State private var shown = true
    private var mode: String {
        let args = ProcessInfo.processInfo.arguments
        return args.firstIndex(of: "-addProjectFixture").flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } ?? "list"
    }

    var body: some View {
        Theme.bg.ignoresSafeArea()
            .sheet(isPresented: $shown) { AddProjectSheet(fixture: AddProjectFixtures.fixture(mode)) { _ in } }
    }
}
#endif
