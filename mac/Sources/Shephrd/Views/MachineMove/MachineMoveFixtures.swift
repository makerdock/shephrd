import Foundation

/// The Move tab without a server: demo mode and `--render-machine-move`. Nothing here sends a request.
@MainActor
enum MachineMoveFixtures {
    static let gb: Int64 = 1_000_000_000
    static let repo = RepoIdentity(key: "github.com/acme/storefront", owner: "acme", repo: "storefront")
    static let estimate = needing(6)

    static func needing(_ required: Int64) -> MigrationEstimate {
        MigrationEstimate(sourceUsageBytes: required * gb * 3 / 2, blobBytes: 420_000_000, stagingBytes: 500_000_000, cloneBytes: required * gb / 3,
                          worktreeBytes: required * gb / 3, headroomBytes: gb, requiredBytes: required * gb)
    }

    static let storage = MigrationStorage(path: "/home/shephrd", freeBytes: 96 * gb, totalBytes: 160 * gb)
    static let tightStorage = MigrationStorage(path: "/home/shephrd", freeBytes: 9 * gb, totalBytes: 160 * gb)

    /// This Mac, a server box, one that needs pairing again and one whose token expired.
    static func connections() -> ConnectionStore {
        let name = "dev.shephrd.machine-move-fixture"
        let defaults = UserDefaults(suiteName: name) ?? .standard
        if defaults != .standard { defaults.removePersistentDomain(forName: name) }
        let store = ConnectionStore(defaults: defaults, vault: MemoryVault())
        func add(_ id: String, _ label: String, _ host: String, expired: Bool = false) {
            let soon = Date().timeIntervalSince1970 * 1000 + (expired ? -1 : 1) * 10 * 86_400_000
            store.add(ServerConnection(id: id, name: label, baseURL: URL(string: "https://\(host):4849/api")!, expiresAt: soon), token: "fixture")
        }
        add("core", "Core box", "100.64.0.12")
        add("studio", "Studio Mac", "100.64.0.31")
        add("old", "Old laptop", "100.64.0.8", expired: true)
        store.setNeedsRepair("studio")
        return store
    }

    static func github(_ owner: String, _ name: String) -> RepoIdentity { RepoIdentity(key: "github.com/\(owner)/\(name)", owner: owner, repo: name) }

    private static func project(_ id: String, _ name: String, _ repo: RepoIdentity?, archived: Bool = false, open: Int = 0, items: Int = 0, pending: Int = 0,
                                blockers: [String] = []) -> MigrationInventoryProject {
        MigrationInventoryProject(workspaceId: id, name: name, root: "/Users/me/code/\(name)", archived: archived, repo: repo, counts: ["requests": items],
                                  openOrchestrators: open, archivedItems: items, pendingDecisions: pending, exclusions: exclusions, blockers: blockers)
    }

    static let exclusions = [
        MigrationExclusion(what: "node_modules", count: 1, reason: "it can be made again"),
        MigrationExclusion(what: ".env.local", count: 1, reason: "git ignores it"),
        MigrationExclusion(what: "Built-in reminders", count: 1, reason: "the new machine has its own"),
    ]

    static let inventory = MigrationInventory(at: 0, projects: [
        project("w1", "storefront", repo, open: 3, items: 41, pending: 2),
        project("w2", "storefront-checkout", repo, open: 1, items: 12),
        project("w3", "billing-api", github("acme", "billing-api"), open: 2, items: 87, pending: 1),
        project("w4", "design-notes", nil, items: 6),
        project("w5", "mobile", github("acme", "mobile"), open: 1, items: 22, blockers: ["Its folder is gone: /Users/me/code/mobile"]),
        project("w6", "landing-2025", github("acme", "landing"), archived: true, items: 133),
        project("w7", "data-pipeline", github("acme", "pipeline"), archived: true, items: 58),
    ])

    static func export(_ id: String, _ name: String, _ repo: RepoIdentity, state: String = "ready", need: Int64 = 6, blockers: [MigrationBlocker] = [],
                       error: String? = nil) -> MigrationExport {
        // Different figures per project, as real ones have.
        let n = Int64(id.dropFirst()) ?? 1
        let at = Date().timeIntervalSince1970 * 1000 - Double(60_000 + n * 70_000)
        var size = needing(need)
        size.blobBytes = 38_000_000 + n * n * 41_300_000
        size.sourceUsageBytes = need * gb + n * 730_000_000
        return MigrationExport(exportId: "exp-\(id)", workspaceId: id, name: name, repo: repo, state: state, blockers: blockers, error: error,
                               manifestSha256: state == "ready" ? String(repeating: "a", count: 64) : nil, manifestBytes: 900_000 + n * 1_370_000, blobCount: Int(7 + n * 12),
                               estimate: state == "ready" ? size : nil, receipt: nil, createdAt: at, updatedAt: at)
    }

    static var movedExport: MigrationExport {
        var e = export("w7", "data-pipeline", github("acme", "pipeline"), state: "moved")
        e.receipt = MigrationReceipt(exportId: e.exportId, manifestSha256: "", destination: .init(serverId: "core", name: "Core box"), workspaceId: "w9",
                                     counts: [:], blobs: 0, heads: [:], verifiedAt: 0)
        return e
    }

    static func job(_ id: String, _ name: String, _ repo: RepoIdentity, state: String, step: String, progress: Double? = nil, problem: MigrationProblem? = nil,
                    assist: MigrationAssist? = nil, renamed: [MigrationJob.RenamedBranch] = []) -> MigrationJob {
        MigrationJob(id: "job-\(id)", exportId: "exp-\(id)", name: name, repo: repo, state: state, step: step, done: [], progress: progress, problem: problem,
                     assist: assist, estimate: estimate, storage: nil, blobsStored: [], workspaceId: nil, root: nil, renamedBranches: renamed, receipt: nil,
                     createdAt: 0, updatedAt: 0)
    }

    static func selection(search: String = "", filter: MoveFilter = .all, select: [String] = []) -> MoveSelection {
        var s = MoveSelection()
        s.update(inventory: inventory, exports: [movedExport])
        select.forEach { s.toggle($0) }
        s.search = search
        s.filter = filter
        return s
    }

    static func review(short: Bool = false) -> [MoveProject] {
        [MoveProject(workspaceId: "w1", name: "storefront", export: export("w1", "storefront", repo, need: short ? 8 : 6), exclusions: exclusions),
         MoveProject(workspaceId: "w2", name: "storefront-checkout", export: export("w2", "storefront-checkout", repo, need: 4)),
         MoveProject(workspaceId: "w3", name: "billing-api", export: export("w3", "billing-api", github("acme", "billing-api"), state: "blocked", blockers: [
             MigrationBlocker(kind: "credential-file", message: "New files look like credentials. Ignore them or move them away.", paths: ["config/stripe.pem", "deploy/.env.production"]),
             MigrationBlocker(kind: "git-operation", message: "A merge is in progress in fix-invoices. Finish or abort it.", paths: ["fix-invoices/src/invoice.ts"]),
         ])),
         MoveProject(workspaceId: "w6", name: "landing-2025", export: export("w6", "landing-2025", github("acme", "landing"), state: "scanning"))]
    }

    static func progress() -> [MoveProject] {
        func p(_ id: String, _ name: String, _ phase: MovePhase, job j: MigrationJob?, sent: Int64 = 0, total: Int64 = 0) -> MoveProject {
            MoveProject(workspaceId: id, name: name, export: export(id, name, github("acme", name)), job: j, phase: phase, sent: sent, total: total)
        }
        let disk = MigrationProblem(code: "disk", message: "Core box has 9 GB free and the project needs about 12 GB. Free some space and go on.", command: nil)
        let auth = MigrationProblem(code: "auth", message: "GitHub isn’t signed in on Core box. Sign in, then go on.", command: "gh auth login")
        let conflict = MigrationProblem(code: "internal", message: "This step failed: a stash could not be restored", command: nil)
        var paused = job("w3", "landing-2025", repo, state: "paused", step: "clone", problem: disk)
        paused.estimate = needing(12)
        return [
            p("w1", "storefront", .sending, job: job("w1", "storefront", repo, state: "waiting", step: "transfer"), sent: 268_000_000, total: 422_400_000),
            p("w3", "landing-2025", .stopped(disk), job: paused),
            p("w4", "billing-api", .stopped(auth), job: job("w4", "billing-api", repo, state: "blocked", step: "clone", problem: auth)),
            p("w5", "mobile", .stopped(conflict), job: job("w5", "mobile", repo, state: "failed", step: "restore", problem: conflict,
                assist: MigrationAssist(state: "working", step: "restore", paneId: "w9:p2", attempts: 1, maxAttempts: 2, note: "Reading the stash's conflicts."))),
            p("w8", "docs-site", .unarchived("This Mac can’t finish the move: this project changed since it was scanned (the branch main has new commits). Nothing was archived on This Mac.", .changed), job: job("w8", "docs-site", repo, state: "done", step: "receipt")),
            p("w10", "search", .unarchived("This Mac can’t finish the move: this project changed since it was scanned (an agent is working (fix-ranking)). Nothing was archived on This Mac.", .agentWorking), job: job("w10", "search", repo, state: "done", step: "receipt")),
            p("w9", "infra", .moved, job: job("w9", "infra", repo, state: "done", step: "receipt", renamed: [.init(from: "feature/vpc", to: "migrated/feature/vpc")])),
        ]
    }

    static func moreProgress() -> [MoveProject] {
        let e = export("w1", "storefront", repo)
        let failed = MigrationProblem(code: "verify", message: "Some of the project isn’t here: branch feature/cart.", command: nil)
        return [
            MoveProject(workspaceId: "w1", name: "storefront", export: e, job: job("w1", "storefront", repo, state: "running", step: "import", progress: 0.6), phase: .working),
            MoveProject(workspaceId: "w2", name: "storefront-checkout", export: e, phase: .queued),
            MoveProject(workspaceId: "w3", name: "billing-api", export: e, job: job("w3", "billing-api", repo, state: "waiting", step: "transfer"),
                        phase: .paused("The connection was lost. What was sent is kept; resume when it's back."), sent: 120_000_000, total: 422_400_000),
            MoveProject(workspaceId: "w5", name: "mobile", export: e, job: job("w5", "mobile", repo, state: "failed", step: "verify", problem: failed), phase: .stopped(failed)),
            MoveProject(workspaceId: "w6", name: "landing-2025", export: e, job: job("w6", "landing-2025", repo, state: "cancelled", step: "transfer"),
                        phase: .changed("The project changed since it was scanned. Scan it again.")),
            MoveProject(workspaceId: "w7", name: "data-pipeline", export: e, job: job("w7", "data-pipeline", repo, state: "cancelled", step: "transfer"), phase: .cancelled),
        ]
    }

    static func done() -> [MoveProject] { progress().filter { $0.phase == .moved } }

    static func showDemo(in store: MachineMoveStore) {
        guard !store.demo else { return }
        store.show(stage: .machines, connections: connections(), source: ServerConnection.localId, destination: "core", selection: selection(), storage: storage)
    }
}
