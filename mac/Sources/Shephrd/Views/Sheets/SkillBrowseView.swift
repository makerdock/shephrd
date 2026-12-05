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
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                TextField("Search skills.sh", text: $query).textFieldStyle(.roundedBorder)
                if searching { ProgressView().controlSize(.small) }
            }
            Text("Audits are third-party signals, not a guarantee. Read what a skill does before you enable it.")
                .font(.caption).foregroundStyle(.secondary)

            if let r = result {
                if r.stale == true {
                    Label("skills.sh could not be reached; showing the last results.", systemImage: "wifi.exclamationmark")
                        .font(.caption).foregroundStyle(.orange)
                }
                if r.skills.isEmpty {
                    Text(query.isEmpty ? "Type to search." : "Nothing found. You can still paste an owner/repo below.").foregroundStyle(.secondary)
                } else {
                    VStack(spacing: 0) {
                        ForEach(r.skills) { s in
                            resultRow(s)
                            if s.id != r.skills.last?.id { Divider() }
                        }
                    }
                    .background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 8))
                }
            }

            if canWrite {
                Divider()
                HStack {
                    TextField("Import from owner/repo (or owner/repo/skill)", text: $paste).textFieldStyle(.roundedBorder)
                        .onSubmit { Task { await importPasted() } }
                    Button("Import") { Task { await importPasted() } }
                        .disabled(SkillsLogic.parseImport(paste) == nil || importing != nil)
                }
            }
            if let error { Text(error).foregroundStyle(.red).font(.caption).textSelection(.enabled) }
        }
        .task(id: query) {
            guard !snapshot else { return }
            // Debounce: a new keystroke cancels this task before the search starts.
            try? await Task.sleep(for: .milliseconds(300))
            guard !Task.isCancelled else { return }
            await search()
        }
    }

    private func resultRow(_ s: CatalogSkill) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(s.name).font(.body.weight(.medium)).lineLimit(1)
                    Text("\(s.source) · \(s.skillId)").font(.caption).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                }
                Spacer(minLength: 8)
                Label(Self.count(s.installs), systemImage: "arrow.down.circle").font(.caption).foregroundStyle(.secondary)
                    .help("\(s.installs) installs")
                Button { toggle(s) } label: { Image(systemName: open == s.id ? "chevron.up" : "chevron.down") }
                    .buttonStyle(.borderless).help("Stars, first seen and audits")
                if canWrite {
                    Button(importing == s.id ? "Importing…" : "Import") { Task { await importSkill(.repo(repo: s.source, skillId: s.skillId, path: nil, ref: nil), key: s.id) } }
                        .controlSize(.small).disabled(importing != nil)
                }
            }
            if open == s.id { detail(s) }
        }
        .padding(10)
    }

    @ViewBuilder private func detail(_ s: CatalogSkill) -> some View {
        if let d = details[s.id] {
            HStack(spacing: 12) {
                if let stars = d.stars { Label("\(stars)", systemImage: "star") }
                if let first = d.firstSeen { Text("First seen \(first)") }
                SkillAuditChips(audits: d.audits)
            }
            .font(.caption).foregroundStyle(.secondary)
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
        let color: Color = v == nil ? .secondary : (bad ? .orange : .green)
        let alerts = (v?.alerts ?? 0) > 0 ? " (\(v?.alerts ?? 0))" : ""
        return Text("\(name) \(verdict)\(alerts)").font(.caption2.weight(.medium))
            .padding(.horizontal, 6).padding(.vertical, 2)
            .background(color.opacity(0.15), in: Capsule()).foregroundStyle(color)
    }
}
