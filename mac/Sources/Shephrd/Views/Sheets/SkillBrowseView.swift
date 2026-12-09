import AppKit
import SwiftUI

/// Settings → Skills → Browse skills.sh: search (debounced 300 ms) with install counts, a details fold per result
/// (stars, first seen, the three audits), and "Import from owner/repo". Import fetches into the store pinned to a commit and
/// hands the skill to the Review sheet (`onImported`); nothing is enabled here. Hidden controls: every write, for a remote
/// device or a read-only render.
struct SkillBrowseView: View {
    @Environment(AppStore.self) private var store
    @State private var query = ""
    @State private var result: CatalogResult?
    @State private var searching = false
    @State private var paste = ""
    @State private var open: String?
    @State private var details: [String: CatalogDetail]
    @State private var importing: String?
    @State private var error: String?
    private let onImported: (InstalledSkill) -> Void
    private let snapshot: Bool
    private var api: APIClient { store.api }

    init(onImported: @escaping (InstalledSkill) -> Void = { _ in }) {
        self.onImported = onImported
        snapshot = false
        _details = State(initialValue: [:])
    }

    /// A fixed result for `--render-skills`.
    init(query: String, result: CatalogResult, open: String?, details: [String: CatalogDetail]) {
        onImported = { _ in }
        snapshot = true
        _query = State(initialValue: query)
        _result = State(initialValue: result)
        _open = State(initialValue: open)
        _details = State(initialValue: details)
    }

    private var canWrite: Bool { SkillsLogic.canWrite(remote: api.isRemote) }

    var body: some View {
        VStack(alignment: .leading, spacing: SettingsMetrics.sectionGap) {
            SettingsSection(title: "skills.sh", detail: result.map { "\($0.skills.count)" }, footer: "Audits are third-party signals, not a guarantee. Read what a skill does before you enable it.", trailing: {
                HStack(spacing: 8) {
                    if searching { ProgressView().controlSize(.small).transition(.opacity) }
                    TextField("Search skills.sh", text: $query).textFieldStyle(.settingsTextField).frame(width: 240)
                }
            }) {
                if let r = result {
                    if r.stale == true {
                        SettingsRow(title: "skills.sh could not be reached", subtitle: "Showing the last results.", tone: Theme.warning)
                            .motionTransition(Motion.item)
                    }
                    if r.skills.isEmpty {
                        SettingsRow(dot: .off, title: query.isEmpty ? "Type to search." : "Nothing found", subtitle: query.isEmpty ? nil : "You can still paste an owner/repo below.", tone: Theme.text)
                    } else {
                        ForEach(r.skills) { s in resultRow(s).motionTransition(Motion.item) }
                    }
                } else {
                    SettingsRow(dot: .off, title: "Type to search.", tone: Theme.text)
                }
            }

            if canWrite {
                SettingsSection(title: "Import") {
                    SettingsRowFrame {
                        HStack(spacing: 6) {
                            TextField("Import from owner/repo (or owner/repo/skill)", text: $paste)
                                .onSubmit { Task { await importPasted() } }
                            Button(importing == "paste" ? "Importing…" : "Import") { Task { await importPasted() } }
                                .buttonStyle(.settingsPrimary)
                                .disabled(SkillsLogic.parseImport(paste) == nil || importing != nil)
                        }
                    }
                }
            }
            if let error { SettingsNotice(text: error) }
        }
        .buttonStyle(.settings)
        .textFieldStyle(.settingsField)
        // Results arriving, a result's details unfolding, an import running, an error.
        .motion(value: result?.skills.map(\.id))
        .motion(value: open)
        .motion(value: details.count)
        .motion(Motion.quick, value: importing)
        .motion(Motion.quick, value: searching)
        .motion(value: error)
        .task(id: query) {
            guard !snapshot else { return }
            // Debounce: a new keystroke cancels this task before the search starts.
            try? await Task.sleep(for: .milliseconds(300))
            guard !Task.isCancelled else { return }
            await search()
        }
    }

    private func resultRow(_ s: CatalogSkill) -> some View {
        SettingsRowFrame {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(s.name).font(Theme.font(14, .semibold)).tracking(-0.14).foregroundStyle(Theme.textStrong).lineLimit(1)
                    Text("\(s.source) · \(s.skillId)").font(Theme.mono(11.5)).foregroundStyle(Theme.text).lineLimit(1).truncationMode(.middle)
                }
                Spacer(minLength: 8)
                Text("\(Self.count(s.installs)) installs").font(Theme.mono(11.5)).foregroundStyle(Theme.text)
                    .help("\(s.installs) installs")
                Button { toggle(s) } label: {
                    Image(systemName: "chevron.down").font(.system(size: 10, weight: .semibold)).foregroundStyle(Theme.text)
                        .rotationEffect(.degrees(open == s.id ? 180 : 0))
                        .frame(width: 28, height: 28).contentShape(Circle())
                }
                    .buttonStyle(.plain).help("Stars, first seen and audits")
                    .accessibilityLabel(open == s.id ? "Hide details" : "Show details")
                if canWrite {
                    Button(importing == s.id ? "Importing…" : "Import") { Task { await importSkill(.repo(repo: s.source, skillId: s.skillId, path: nil, ref: nil), key: s.id) } }
                        .disabled(importing != nil)
                }
            }
            if open == s.id { detail(s).motionTransition(Motion.item) }
        }
        }
    }

    @ViewBuilder private func detail(_ s: CatalogSkill) -> some View {
        if let d = details[s.id] {
            HStack(spacing: 12) {
                if let stars = d.stars { Label("\(stars)", systemImage: "star") }
                if let first = d.firstSeen { Text("First seen \(first)") }
                SkillAuditChips(audits: d.audits)
            }
            .font(Theme.font(12)).foregroundStyle(Theme.text)
        } else {
            ProgressView().controlSize(.small)
        }
    }

    static func count(_ n: Int) -> String {
        n >= 1_000_000 ? String(format: "%.1fM", Double(n) / 1_000_000) : (n >= 1000 ? String(format: "%.1fK", Double(n) / 1000) : "\(n)")
    }

    // MARK: Actions

    private func toggle(_ s: CatalogSkill) {
        open = open == s.id ? nil : s.id
        guard open == s.id, details[s.id] == nil, !snapshot else { return }
        Task {
            if let d = try? await api.skillCatalogDetail(source: s.source, skillId: s.skillId) { details[s.id] = d }
        }
    }

    private func search() async {
        guard !query.trimmingCharacters(in: .whitespaces).isEmpty else { result = nil; return }
        searching = true
        defer { searching = false }
        do { result = try await api.skillsCatalog(query: query); error = nil } catch {
            if !Task.isCancelled { self.error = error.localizedDescription }
        }
    }

    private func importPasted() async {
        guard let source = SkillsLogic.parseImport(paste) else { return }
        await importSkill(source, key: "paste")
    }

    private func importSkill(_ source: SkillImportSource, key: String) async {
        importing = key
        defer { importing = nil }
        do {
            let skill = try await api.importSkill(source)
            store.applySkill(skill)
            error = nil
            onImported(skill)
        } catch { self.error = SkillsLogic.message(for: error) }
    }
}

/// The three skills.sh audits as chips: Gen, Socket, Snyk. A missing one reads "—".
struct SkillAuditChips: View {
    var audits: SkillAudits?

    var body: some View {
        HStack(spacing: 6) {
            chip("Gen", audits?.genTrust)
            chip("Socket", audits?.socket)
            chip("Snyk", audits?.snyk)
        }
    }

    private func chip(_ name: String, _ v: SkillAuditVerdict?) -> some View {
        let verdict = v?.verdict ?? "—"
        let bad = (v?.alerts ?? 0) > 0 || ["fail", "high", "critical", "malicious"].contains(verdict.lowercased())
        // Aqua redesign: a quiet tag; the verdict's status colour is the word, never the fill.
        let color: Color = v == nil ? Theme.text : (bad ? Theme.warning : Theme.ok)
        let alerts = (v?.alerts ?? 0) > 0 ? " (\(v?.alerts ?? 0))" : ""
        return SettingsTag(text: "\(name) \(verdict)\(alerts)", tone: color)
    }
}
