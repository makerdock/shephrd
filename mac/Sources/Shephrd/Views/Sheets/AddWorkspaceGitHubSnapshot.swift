import AppKit
import SwiftUI

/// Made-up owners and repos for the GitHub tab: off-screen renders and the demo. Nothing here is a real account.
enum GithubFixtures {
    static let home = "/Users/octo"

    static let owners = GithubOwners(status: .signedIn, viewer: "octo-demo", owners: [
        owner("octo-demo", kind: .user),
        owner("acme-labs"),
        owner("initech", access: .sso, hint: "initech uses single sign-on. Authorize the GitHub CLI for initech on GitHub, then check again.",
              url: "https://github.com/orgs/initech/sso"),
        owner("umbrella", access: .restricted,
              hint: "umbrella restricts third-party apps. Request access for the GitHub CLI on GitHub, or ask an owner of umbrella to approve it.",
              url: "https://github.com/settings/connections/applications/178c6fc778ccc68e1d6a"),
    ], codeDir: home + "/Documents/code")

    private static func owner(_ login: String, kind: GithubOwnerKind = .org, access: GithubOwnerAccess = .ok, hint: String? = nil, url: String? = nil) -> GithubOwner {
        GithubOwner(login: login, name: nil, avatarUrl: nil, kind: kind, access: access, accessHint: hint, accessUrl: url)
    }

    private static func repo(_ owner: String, _ name: String, _ description: String?, hours: Double?, isPrivate: Bool = false, fork: Bool = false,
                             archived: Bool = false, workspace: GithubRepoWorkspace? = nil) -> GithubRepo {
        GithubRepo(fullName: "\(owner)/\(name)", owner: owner, name: name, description: description, private: isPrivate, fork: fork, archived: archived,
                   pushedAt: hours.map { (Date().timeIntervalSince1970 - $0 * 3600) * 1000 }, defaultBranch: "main", workspace: workspace)
    }

    static func repos(of owner: String) -> [GithubRepo] {
        [
            repo(owner, "storefront", "The customer storefront", hours: 2, isPrivate: true,
                 workspace: GithubRepoWorkspace(state: .open, workspaceId: "w1", root: home + "/Documents/code/storefront")),
            repo(owner, "dashboard", "Ops dashboard for the support team", hours: 26, isPrivate: true),
            repo(owner, "design-tokens", "Shared colours, type and spacing", hours: 80),
            repo(owner, "dash-charts", "Small charts for dashboards", hours: 24 * 12, fork: true),
            repo(owner, "legacy-api", "The old API, replaced in 2024", hours: 24 * 400, isPrivate: true, archived: true),
            repo(owner, "scratch", nil, hours: nil),
        ]
    }

    static func page(owner: String, query: String = "", more: Int = 0) -> GithubRepoPage {
        let q = query.trimmingCharacters(in: .whitespaces).lowercased()
        let hits = repos(of: owner).filter { q.isEmpty || "\($0.name) \($0.description ?? "")".lowercased().contains(q) }
        return GithubRepoPage(owner: owner, query: q, page: 1, perPage: 30, total: hits.count + more, hasMore: more > 0, truncated: false, repos: hits)
    }

    static func job(_ state: GithubCloneState, phase: String? = nil, percent: Double? = nil, error: String? = nil) -> GithubCloneJob {
        GithubCloneJob(id: "j1", fullName: "acme-labs/dashboard", state: state, phase: phase, percent: percent, dest: home + "/Documents/code/dashboard",
                       reused: false, workspaceId: nil, error: error, startedAt: 0)
    }
}

/// `--render-add-workspace-github <dir>`: the sheet's GitHub tab from fixtures (no server, no GitHub), drawn in a never-shown
/// window with `cacheDisplay`, plus the Folder or URL tab. Then exits.
@MainActor
enum AddWorkspaceGitHubSnapshot {
    static func renderAndExit(to dir: String) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let f = GithubFixtures.self
        func clone(_ job: GithubCloneJob?) -> GithubCloneFlow {
            let c = GithubCloneFlow()
            c.job = job
            return c
        }
        func tab(_ owner: String, owners: GithubOwners = f.owners, query: String = "", job: GithubCloneJob? = nil) -> AddWorkspaceGitHub {
            AddWorkspaceGitHub(home: f.home, flow: WorkspaceOpenFlow(), clone: clone(job), owners: owners, owner: owner, query: query,
                               page: f.page(owner: owner, query: query, more: query.isEmpty ? 58 : 0))
        }
        let signedOut = GithubOwners(status: .signedOut, viewer: nil, owners: [], codeDir: nil)
        let failed = f.job(.failed, error: "GitHub wouldn’t let this login clone acme-labs/dashboard. Check that your GitHub account can see it.")
        let known = KnownWorkspaces(known: [KnownWorkspace(root: f.home + "/Documents/code/api", name: "api", lastSeenAt: 0)], home: f.home)
        let shots: [(String, AddWorkspaceSheet)] = [
            ("1-owners-and-repos", AddWorkspaceSheet(initial: known, source: .github, github: tab("acme-labs"))),
            ("2-search", AddWorkspaceSheet(initial: known, source: .github, github: tab("acme-labs", query: "dash"))),
            ("3-needs-access", AddWorkspaceSheet(initial: known, source: .github, github: tab("initech"))),
            ("4-clone-progress", AddWorkspaceSheet(initial: known, source: .github, github: tab("acme-labs", job: f.job(.cloning, phase: "Downloading", percent: 42)))),
            ("5-clone-error", AddWorkspaceSheet(initial: known, source: .github, github: tab("acme-labs", job: failed))),
            ("6-signed-out", AddWorkspaceSheet(initial: known, source: .github, github: tab("", owners: signedOut))),
            ("7-folder-or-url", AddWorkspaceSheet(initial: known)),
            ("8-other-tab-cloning", AddWorkspaceSheet(initial: known, clone: clone(f.job(.cloning, phase: "Downloading", percent: 42)))),
            ("9-other-tab-failed", AddWorkspaceSheet(initial: known, clone: clone(failed))),
        ]
        var ok = true
        for (name, sheet) in shots {
            let host = NSHostingView(rootView: sheet
                .environment(AppStore(demo: true))
                .environment(\.renderingSnapshot, true)
                .environment(\.colorScheme, SnapshotLook.scheme))
            host.appearance = SnapshotLook.appearance
            let size = host.fittingSize
            let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless], backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            window.appearance = SnapshotLook.appearance
            window.contentView = host
            host.frame = NSRect(origin: .zero, size: size)
            host.layoutSubtreeIfNeeded()
            RunLoop.main.run(until: Date().addingTimeInterval(0.1))
            let file = out.appendingPathComponent("\(name).png")
            guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { ok = false; continue }
            host.cacheDisplay(in: host.bounds, to: rep)
            do {
                guard let png = rep.representation(using: .png, properties: [:]) else { ok = false; continue }
                try png.write(to: file)
                print(file.path)
            } catch { ok = false }
            window.close()
        }
        exit(ok ? 0 : 1)
    }
}
