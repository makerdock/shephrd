import SwiftUI

// Skills on the phone (docs/API.md "Skills"): a Workspace's project skills and the user skills it sees, read-only.
// Only the two allowlisted GETs are used (`GET /api/skills`, `GET /api/workspaces/:id/skills`); every write (import,
// enable, disable, update, copy, remove) stays on the Mac, so there is no control for one here and no write call in
// this file or in `LanClient`'s skills section (SkillsReadOnlyTests greps for it).
// The wire types are the Mac's `Models/Skills.swift`, compiled in (project.yml).

// MARK: - Rows

/// One line of the page, already joined from the two reads.
struct SkillRow: Identifiable, Hashable {
    let id: String
    let name: String
    let detail: String
    let source: String
    let needsReview: Bool
    let disabled: Bool
    let untracked: Bool
    let hidden: Bool

    func matches(_ query: String) -> Bool {
        let q = query.trimmingCharacters(in: .whitespaces).lowercased()
        return q.isEmpty || name.lowercased().contains(q) || detail.lowercased().contains(q) || source.lowercased().contains(q)
    }
}

enum SkillRows {
    static func sourceLabel(_ s: SkillSource) -> String {
        switch s.kind {
        case .skillsSh, .github: return s.repo ?? "skills.sh"
        case .workspace: return "Copied from a Workspace"
        case .builtin: return "Built in"
        case .unknown: return "Unknown source"
        }
    }

    /// Project skills: untracked when no copy of it is tracked by git (so a cloud box, which clones, won't have it).
    static func project(_ skills: WorkspaceSkills) -> [SkillRow] {
        skills.project.map { p in
            let dirs = p.dirs.map(\.dir.rawValue).joined(separator: ", ")
            return SkillRow(id: "p:" + p.name, name: p.name, detail: p.description,
                            source: dirs.isEmpty ? "This checkout" : dirs,
                            needsReview: false, disabled: false,
                            untracked: !p.dirs.contains { $0.gitState == .tracked }, hidden: false)
        }.sorted { $0.name < $1.name }
    }

    /// User skills the Workspace sees, with the registry's state and source where it knows them.
    static func user(_ skills: WorkspaceSkills, installed: [InstalledSkill]) -> [SkillRow] {
        let byId = Dictionary(installed.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        return skills.user.map { u in
            let i = byId[u.id]
            return SkillRow(id: "u:" + u.id, name: u.name, detail: i?.description ?? "",
                            source: i.map { sourceLabel($0.source) } ?? "Your Mac",
                            needsReview: i?.state == .pendingReview, disabled: i?.state == .disabled,
                            untracked: false, hidden: u.hidden)
        }.sorted { $0.name < $1.name }
    }
}

// MARK: - Store

extension MobileStore {
    /// What a read said: the data, or why there is none ("unavailable" for a 404: an older server, or a route the
    /// phone's token can't reach).
    enum SkillsLoad: Equatable { case loaded(WorkspaceSkills, [InstalledSkill]), unavailable, failed(String) }

    func loadSkills(_ workspaceId: String) async -> SkillsLoad? {
        guard let client else { return nil }
        do {
            let ws = try await client.workspaceSkills(workspaceId)
            // The registry overview only adds state and source; without it the user skills still list.
            let installed = (try? await client.skillsOverview().installed) ?? []
            guard isCurrent(client) else { return nil }
            return .loaded(ws, installed)
        } catch LanClient.Failure.http(404, _) {
            return .unavailable
        } catch {
            return Self.isCancellation(error) ? nil : .failed(error.localizedDescription)
        }
    }
}

// MARK: - View

struct SkillsView: View {
    @Environment(MobileStore.self) private var store
    let workspaceId: String
    /// DEBUG `-skillsFixture`: this result, with no server read.
    var fixture: MobileStore.SkillsLoad? = nil
    @State private var load: MobileStore.SkillsLoad?
    @State private var search: String

    init(workspaceId: String, fixture: MobileStore.SkillsLoad? = nil, initialSearch: String = "") {
        self.workspaceId = workspaceId
        self.fixture = fixture
        _search = State(initialValue: initialSearch)
    }

    static let footer = "Manage skills on your Mac"

    var body: some View {
        List {
            // Aqua: the status sentence under the large title.
            SettingsLede(text: lede, loaded: load != nil)
                .listRowBackground(Color.clear).listRowSeparator(.hidden)
            switch load {
            case .loaded(let ws, let installed):
                section("Project skills", rows: SkillRows.project(ws),
                        empty: "No skills in this Workspace's checkout.")
                section("User skills", rows: SkillRows.user(ws, installed: installed),
                        empty: "No user skills.")
            case .unavailable:
                Text("Skills aren't available from this server.").font(Theme.text(.footnote)).foregroundStyle(Theme.text2)
                    .listRowBackground(Color.clear)
            case .failed(let message):
                Label(message, systemImage: "exclamationmark.triangle").font(Theme.text(.footnote)).foregroundStyle(Theme.destructive)
                    .listRowBackground(Color.clear)
            case nil:
                ProgressView().frame(maxWidth: .infinity).listRowBackground(Color.clear)
            }
            Section {} footer: { Text(Self.footer).frame(maxWidth: .infinity) }
        }
        .settingsList()
        // Rows arriving after the load, and the list narrowing as you search.
        .motion(value: load)
        .motion(value: search)
        .searchable(text: $search, prompt: "Search skills")
        .navigationTitle("Skills")
        .navigationBarTitleDisplayMode(.large)
        .refreshable { await reload() }
        .task { await reload() }
    }

    /// "3 project skills, 12 user skills. 1 needs review on your Mac."
    private var lede: String {
        guard case .loaded(let ws, let installed) = load else { return load == nil ? "2 project skills, 12 user skills." : "Read-only on the phone." }
        let p = ws.project.count, u = ws.user.count
        let review = SkillRows.user(ws, installed: installed).filter(\.needsReview).count
        return "\(p) project skill\(p == 1 ? "" : "s"), \(u) user skill\(u == 1 ? "" : "s")." + (review > 0 ? " \(review) need\(review == 1 ? "s" : "") review on your Mac." : "")
    }

    @ViewBuilder
    private func section(_ title: String, rows: [SkillRow], empty: String) -> some View {
        let shown = rows.filter { $0.matches(search) }
        Section {
            if shown.isEmpty { Text(rows.isEmpty ? empty : "No matches.").font(Theme.text(.footnote)).foregroundStyle(Theme.text2) }
            ForEach(shown) { r in row(r) }
        } header: {
            Text(title) + Text("  \(rows.count)").foregroundStyle(Theme.text3)
        }
        .listRowBackground(Color.clear)
    }

    private func row(_ r: SkillRow) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(r.name).fontWeight(.semibold).foregroundStyle(Theme.text).lineLimit(1).truncationMode(.middle)
            if !r.detail.isEmpty { Text(r.detail).font(Theme.text(.caption)).foregroundStyle(Theme.text2).lineLimit(2) }
            Text(r.source).font(.caption.monospaced()).foregroundStyle(Theme.text3).lineLimit(1).truncationMode(.middle)
            HStack(spacing: 6) {
                if r.needsReview { Pill(text: "Needs review on your Mac", color: Theme.needsText, systemImage: "eye") }
                if r.disabled { Pill(text: "Disabled", color: .secondary) }
                if r.hidden { Pill(text: "Hidden here", color: .secondary) }
                if r.untracked { Pill(text: "Untracked: not in cloud boxes", color: .secondary, systemImage: "icloud.slash") }
            }
        }
        .font(Theme.text(.subheadline))
        .accessibilityElement(children: .combine)
    }

    private func reload() async {
        if let fixture { load = fixture; return }
        if let result = await store.loadSkills(workspaceId) { load = result }
    }
}

#if DEBUG
// MARK: - Fixture

/// `-skillsFixture [list|search|unavailable]`: the page on made-up skills, no server. For simulator screenshots.
struct SkillsFixtureScreen: View {
    private static var mode: String {
        let args = ProcessInfo.processInfo.arguments
        return args.firstIndex(of: "-skillsFixture").flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } ?? "list"
    }

    var body: some View {
        NavigationStack {
            SkillsView(workspaceId: "wA", fixture: Self.mode == "unavailable" ? .unavailable : Self.loaded,
                       initialSearch: Self.mode == "search" ? "design" : "")
        }
    }

    private static var loaded: MobileStore.SkillsLoad {
        let sha = String(repeating: "a", count: 40)
        let json = """
        {"project":[
          {"name":"release-notes","description":"Draft release notes from merged PRs","dirs":[{"dir":".claude/skills","harnesses":["claude"],"gitState":"tracked"}],"hash":"h1","flags":[],"collidesWithUser":false},
          {"name":"local-scratch","description":"A skill only on this checkout","dirs":[{"dir":".agents/skills","harnesses":["codex"],"gitState":"untracked"}],"hash":"h2","flags":[],"collidesWithUser":false}],
         "user":[{"id":"find-skills","name":"find-skills","hidden":false},{"id":"vercel-deploy","name":"vercel-deploy","hidden":true},{"id":"web-design","name":"web-design","hidden":false}],
         "collisions":[],"scannedAt":1764000000000}
        """
        func installed(_ id: String, _ state: String, _ repo: String) -> String {
            """
            {"id":"\(id)","name":"\(id)","description":"Skill \(id) from skills.sh","scope":"user","state":"\(state)",
             "source":{"kind":"skills.sh","repo":"\(repo)","skillId":"\(id)","path":"skills/\(id)","ref":"\(sha)"},
             "hash":"h","cloud":true,"flags":[]}
            """
        }
        let ws = (try? JSONDecoder().decode(WorkspaceSkills.self, from: Data(json.utf8)))
        let list = [installed("find-skills", "enabled", "vercel-labs/skills"), installed("vercel-deploy", "disabled", "vercel/skills"),
                    installed("web-design", "pending-review", "acme/design")]
            .compactMap { try? JSONDecoder().decode(InstalledSkill.self, from: Data($0.utf8)) }
        return ws.map { .loaded($0, list) } ?? .failed("fixture")
    }
}
#endif
