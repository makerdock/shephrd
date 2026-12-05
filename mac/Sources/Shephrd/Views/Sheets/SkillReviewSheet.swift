import AppKit
import SwiftUI

/// The Review sheet every skill passes before it is enabled or updated (D7: no bypass for audited or "official" ones).
/// It shows where the skill comes from (repo, the full pinned commit SHA, the content hash), what skills.sh knows about it
/// (stars, first seen, installs, the three audits as third-party signals), the file tree with sizes and the flagged files
/// called out, and SKILL.md as plain text, never rendered as markdown or HTML.
///
/// **Enable for all harnesses** stays disabled until the review has loaded and sends the hash that was reviewed
/// (`reviewedHash`); a 409 says the skill changed and reloads the review. An update review (`update: true`) fetches the new
/// commit with `?toRef=`, lists what changed and keeps "the current version stays enabled until you approve".
struct SkillReviewSheet: View {
    @Environment(AppStore.self) private var store
    @State private var review: SkillReview?
    @State private var detail: CatalogDetail?
    @State private var cloud: Bool
    @State private var working = false
    @State private var error: String?
    private let skill: InstalledSkill
    private let update: Bool
    private let done: () -> Void
    /// Off-screen renders pass the review in (`--render-skills`), since `.task` doesn't run there.
    private let snapshot: Bool
    private var api: APIClient { store.api }

    init(skill: InstalledSkill, update: Bool, done: @escaping () -> Void) {
        self.skill = skill
        self.update = update
        self.done = done
        snapshot = false
        _cloud = State(initialValue: skill.cloud)
    }

    init(review: SkillReview, detail: CatalogDetail?, update: Bool) {
        skill = review.skill
        self.update = update
        done = {}
        snapshot = true
        _review = State(initialValue: review)
        _detail = State(initialValue: detail)
        _cloud = State(initialValue: review.skill.cloud)
    }

    private var canWrite: Bool { SkillsLogic.canWrite(remote: api.isRemote) }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Group {
                if snapshot { content } else { ScrollView { content } }
            }
            Divider()
            footer
        }
        .frame(width: 600)
        .frame(minHeight: snapshot ? 0 : 520, maxHeight: snapshot ? nil : 720)
        .task { if !snapshot { await load() } }
    }

    private var content: some View {
        VStack(alignment: .leading, spacing: 16) {
            VStack(alignment: .leading, spacing: 4) {
                Text(update ? "Review update: \(skill.name)" : "Review: \(skill.name)").font(.title3.weight(.semibold))
                if !skill.description.isEmpty { Text(skill.description).font(.callout).foregroundStyle(.secondary) }
            }
            if let review {
                if update {
                    Label("The current version stays enabled until you approve this one.", systemImage: "checkmark.shield")
                        .font(.callout).padding(10).frame(maxWidth: .infinity, alignment: .leading)
                        .background(Color.blue.opacity(0.12), in: RoundedRectangle(cornerRadius: 8))
                }
                provenance(review)
                if let diff = review.diffFrom { changes(diff) }
                if !review.flags.isEmpty { flagged(review) }
                tree(review)
                skillMd(review)
            } else if error == nil {
                HStack { ProgressView().controlSize(.small); Text("Loading the review…").foregroundStyle(.secondary) }
            }
            if let error { Text(error).foregroundStyle(.red).font(.callout).textSelection(.enabled) }
        }
        .padding(20)
    }

    // MARK: Sections

    private func heading(_ t: String) -> some View { Text(t).font(.caption.weight(.semibold)).foregroundStyle(.secondary).textCase(.uppercase) }

    /// The version being reviewed: for an update, the new commit and hash the review fetched, else the stored one.
    private func target(_ r: SkillReview) -> (ref: String, hash: String) {
        update ? (SkillsLogic.updateTarget(r) ?? (r.skill.source.ref, r.skill.hash)) : (r.skill.source.ref, r.skill.hash)
    }

    private func provenance(_ r: SkillReview) -> some View {
        let t = target(r)
        let s = r.skill.source
        return VStack(alignment: .leading, spacing: 6) {
            heading("Provenance")
            fact("Source", s.kind == .builtin ? "Built in to Shephrd" : (s.repo ?? s.kind.rawValue))
            if !s.path.isEmpty { fact("Folder", s.path) }
            if let req = s.requestedRef { fact("Asked for", req) }
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text("Pinned commit").font(.caption).foregroundStyle(.secondary).frame(width: 96, alignment: .leading)
                Text(verbatim: t.ref.isEmpty ? "none (a Workspace folder that is not tracked)" : t.ref)
                    .font(.system(.caption, design: .monospaced)).textSelection(.enabled)
                if !t.ref.isEmpty {
                    Button { copy(t.ref) } label: { Image(systemName: "doc.on.doc") }.buttonStyle(.borderless).help("Copy the full commit SHA")
                }
            }
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text("Content hash").font(.caption).foregroundStyle(.secondary).frame(width: 96, alignment: .leading)
                Text(verbatim: t.hash).font(.system(.caption, design: .monospaced)).textSelection(.enabled).lineLimit(2)
                Button { copy(t.hash) } label: { Image(systemName: "doc.on.doc") }.buttonStyle(.borderless).help("Copy the hash")
            }
            if let d = detail {
                HStack(spacing: 14) {
                    if let stars = d.stars { Label("\(stars) stars", systemImage: "star") }
                    if let first = d.firstSeen { Text("First seen \(first)") }
                    Label("\(SkillBrowseView.count(d.installs)) installs", systemImage: "arrow.down.circle")
                }
                .font(.caption).foregroundStyle(.secondary)
            }
            VStack(alignment: .leading, spacing: 3) {
                SkillAuditChips(audits: detail?.audits ?? r.skill.audits)
                Text("Third-party signals, not a guarantee.").font(.caption2).foregroundStyle(.secondary)
            }
        }
    }

    private func fact(_ k: String, _ v: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(k).font(.caption).foregroundStyle(.secondary).frame(width: 96, alignment: .leading)
            Text(verbatim: v).font(.caption).textSelection(.enabled)
        }
    }

    private func changes(_ d: SkillDiffFrom) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            heading("Changes since \(SkillsLogic.shortSha(d.ref))")
            if d.changed.isEmpty { Text("No file changed.").font(.caption).foregroundStyle(.secondary) }
            ForEach(d.changed, id: \.path) { c in
                HStack(spacing: 8) {
                    Text(c.status == .added ? "+" : (c.status == .removed ? "−" : "~"))
                        .font(.system(.caption, design: .monospaced).weight(.bold))
                        .foregroundStyle(c.status == .added ? .green : (c.status == .removed ? .red : .orange)).frame(width: 12)
                    Text(verbatim: c.path).font(.system(.caption, design: .monospaced))
                }
            }
        }
    }

    private func flagged(_ r: SkillReview) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Label("Look at these before you enable it", systemImage: "exclamationmark.triangle.fill")
                .font(.callout.weight(.semibold)).foregroundStyle(.orange)
            ForEach(Array(r.flags.enumerated()), id: \.offset) { _, f in
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(f.kind.rawValue).font(.caption2.weight(.semibold)).padding(.horizontal, 6).padding(.vertical, 1)
                        .background(Color.orange.opacity(0.2), in: Capsule()).foregroundStyle(.orange)
                    if let p = f.path { Text(verbatim: p).font(.system(.caption, design: .monospaced)) }
                    Text(verbatim: f.note).font(.caption).foregroundStyle(.secondary)
                }
            }
        }
        .padding(10).frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.orange.opacity(0.1), in: RoundedRectangle(cornerRadius: 8))
    }

    private func tree(_ r: SkillReview) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            heading("Files · \(r.files.count)")
            ForEach(r.files, id: \.path) { f in
                HStack(spacing: 8) {
                    Image(systemName: f.flag == nil ? "doc.text" : "exclamationmark.triangle.fill")
                        .foregroundStyle(f.flag == nil ? Color.secondary : Color.orange).frame(width: 14)
                    Text(verbatim: f.path).font(.system(.caption, design: .monospaced)).lineLimit(1).truncationMode(.middle)
                    Spacer()
                    if let flag = f.flag { Text(flag.kind.rawValue).font(.caption2).foregroundStyle(.orange) }
                    Text(SkillsLogic.size(f.size)).font(.caption).foregroundStyle(.secondary)
                }
            }
        }
    }

    /// SKILL.md as text: `Text(verbatim:)` never interprets markdown, links or HTML.
    @ViewBuilder private func skillMd(_ r: SkillReview) -> some View {
        if let md = r.skillMd {
            VStack(alignment: .leading, spacing: 4) {
                heading("SKILL.md (plain text)")
                Text(verbatim: md).font(.system(.caption, design: .monospaced)).textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .frame(maxHeight: snapshot ? 150 : nil, alignment: .top).clipped()
                    .padding(10).background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 8))
            }
        }
    }

    // MARK: Footer

    private var footer: some View {
        HStack(spacing: 12) {
            if canWrite {
                Toggle("☁︎ Also install in cloud boxes", isOn: $cloud).toggleStyle(.checkbox).font(.callout)
            }
            Spacer()
            Button("Close") { done() }.keyboardShortcut(.cancelAction)
            if canWrite {
                Button(update ? "Update to this version" : "Enable for all harnesses") { Task { await approve() } }
                    .keyboardShortcut(.defaultAction)
                    .disabled(review == nil || working)
            }
        }
        .padding(14)
    }

    // MARK: Actions

    private func copy(_ text: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
    }

    private func load() async {
        review = nil
        do {
            let toRef = update ? skill.update?.ref : nil
            review = try await api.skillReview(id: skill.id, toRef: toRef)
            error = nil
        } catch { self.error = SkillsLogic.message(for: error) }
        let s = skill.source
        if detail == nil, s.kind == .skillsSh, let repo = s.repo, let id = s.skillId {
            detail = try? await api.skillCatalogDetail(source: repo, skillId: id)
        }
    }

    private func approve() async {
        guard let review else { return }
        let t = target(review)
        working = true
        defer { working = false }
        do {
            let saved = update
                ? try await api.updateSkill(id: skill.id, toRef: t.ref, reviewedHash: t.hash)
                : try await api.enableSkill(id: skill.id, reviewedHash: t.hash, cloud: cloud)
            store.applySkill(saved)
            done()
        } catch {
            self.error = SkillsLogic.message(for: error)
            // The server saw a different hash than the one reviewed: show the new one before anything is enabled.
            if SkillsLogic.isStaleReview(error) { await load(); self.error = SkillsLogic.staleReviewMessage }
        }
    }
}
