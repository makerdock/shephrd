import SwiftUI

// Ideas (#77) on the phone: an "Ideas" row on the Overview (the Mac has Ideas below Overview in its sidebar) pushes
// `IdeasList`, every idea with its 0/6…6/6 progress (an older idea's 0/4…4/4); a row pushes `IdeaPage` (IdeaPage.swift); "+" opens
// `NewIdeaSheet` (NewIdeaSheet.swift). Everything comes from the allowlisted `/api/ideas*` routes and the SSE `ideas`
// list (`MobileStore.ideas`).

/// The Overview's entry to the ideas: "Ideas", how many, how many are under way. Pushes `OverviewRoute.ideas`.
struct IdeasEntryRow: View {
    @Environment(MobileStore.self) private var store

    var body: some View {
        let list = store.ideas ?? []
        NavigationLink(value: OverviewRoute.ideas) {
            HStack(spacing: Theme.Space.m) {
                Image(systemName: "lightbulb")
                    .font(Theme.font(15, .semibold))
                    .foregroundStyle(Theme.accent)
                    .frame(width: 28, height: 28)
                    .background(Theme.accentSoft, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                VStack(alignment: .leading, spacing: 2) {
                    Text("Ideas").font(Theme.text(.body, .semibold)).foregroundStyle(Theme.text)
                    Text(Self.subtitle(list)).font(Theme.text(.footnote)).foregroundStyle(Theme.text2).lineLimit(1)
                }
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").font(Theme.text(.footnote, .semibold)).foregroundStyle(Theme.text3)
            }
            .padding(.horizontal, Theme.Space.l)
            .padding(.vertical, Theme.Space.m)
            .contentShape(Rectangle())
            .card(radius: Theme.Radius.card)
        }
        .buttonStyle(.plain)
        .padding(.horizontal, Theme.Space.margin)
        .accessibilityLabel("Ideas, \(Self.subtitle(list))")
    }

    static func subtitle(_ all: [Idea]) -> String {
        // Archived ideas are out of the list (its "N archived" footer has them).
        let list = all.filter { !$0.isArchived }
        guard !list.isEmpty else { return "Start one from a description" }
        let ready = list.filter(\.isFinished).count
        let graduated = list.filter { $0.graduatedTo != nil }.count
        var parts = ["\(list.count) \(list.count == 1 ? "idea" : "ideas")"]
        if ready > 0 { parts.append("\(ready) ready") }
        if graduated > 0 { parts.append("\(graduated) graduated") }
        return parts.joined(separator: " · ")
    }
}

/// Every idea, newest change first, with its progress. Pull to refresh; "+" starts one. Archived ideas (graduated, 5
/// days quiet, or archived by hand) are left out; an "N archived" footer shows them. Long-press a row to rename it
/// (with "Suggest a name"), or to archive or unarchive it.
struct IdeasList: View {
    @Environment(MobileStore.self) private var store
    @State private var creating = false
    /// The idea whose Rename sheet is open (a row's long-press).
    @State private var renaming: IdeaRenameStart?
    @State private var showArchived = false
    @State private var archiveError: String?
    /// A just-made idea: its page is pushed once the sheet has gone.
    @State private var created: String?
    @State private var opened: IdeaLink?

    var body: some View {
        let all = (store.ideas ?? []).sorted { $0.updatedAt > $1.updatedAt }
        let list = all.filter { !$0.isArchived }
        let archived = Idea.archivedOnly(all)
        Group {
            if store.ideas == nil {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity).motionTransition(Motion.pageSwap)
            } else if all.isEmpty {
                ContentUnavailableView {
                    Label("No ideas yet", systemImage: "lightbulb")
                } description: {
                    Text("Jot one down as a note, or describe a product idea and a planning agent writes its PRD, user flows, screens and branding.")
                } actions: {
                    IdeaQuickAddField().frame(maxWidth: 320)
                    Button("New idea") { creating = true }.buttonStyle(CapsuleButtonStyle())
                }
                .motionTransition(Motion.pageSwap)
            } else {
                ScrollView {
                    IdeaQuickAddField()
                        .padding(.horizontal, Theme.Space.margin)
                        .padding(.top, Theme.Space.s)
                    if !list.isEmpty { rows(list) }
                    if let archiveError {
                        Text(archiveError).font(Theme.text(.footnote)).foregroundStyle(Theme.destructive)
                            .padding(.horizontal, Theme.Space.margin)
                            .motionTransition(Motion.item)
                    }
                    if !archived.isEmpty {
                        Button {
                            withAnimation(Motion.standard) { showArchived.toggle() }
                        } label: {
                            HStack(spacing: 6) {
                                Text("\(archived.count) archived")
                                Image(systemName: "chevron.down").rotationEffect(.degrees(showArchived ? 0 : -90))
                                    .accessibilityHidden(true)
                            }
                            .font(Theme.text(.footnote, .semibold))
                            .foregroundStyle(Theme.text2)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, Theme.Space.s)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(showArchived ? "Hide \(archived.count) archived ideas" : "Show \(archived.count) archived ideas")
                        if showArchived {
                            rows(archived).opacity(0.75).motionTransition(Motion.item)
                        }
                    }
                }
                .motionTransition(Motion.pageSwap)
            }
        }
        // Loading → the list (or "No ideas yet"); ideas added, archived and reordered by `updatedAt` move through `Motion`.
        .motion(value: store.ideas == nil)
        .motion(value: all.map(\.id))
        .motion(value: archiveError)
        .background(Theme.bg)
        .navigationTitle("Ideas")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.visible, for: .navigationBar)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button { creating = true } label: { Image(systemName: "plus") }
                    .accessibilityLabel("New idea")
            }
        }
        .refreshable { await store.loadIdeas() }
        .task { if store.ideas == nil { await store.loadIdeas() } }
        .sheet(isPresented: $creating, onDismiss: {
            if let id = created { created = nil; opened = IdeaLink(id: id) }
        }) {
            NewIdeaSheet { idea in created = idea.id }
        }
        .navigationDestination(item: $opened) { link in IdeaPage(ideaId: link.id) }
        .sheet(item: $renaming) { start in RenameIdeaSheet(idea: start.idea, suggestOnAppear: start.suggest) }
    }

    private func rows(_ ideas: [Idea]) -> some View {
        LazyVStack(spacing: 0) {
            ForEach(ideas) { idea in
                NavigationLink(value: OverviewRoute.idea(idea.id)) { IdeaRow(idea: idea) }
                    .buttonStyle(.plain)
                    .contextMenu {
                        if idea.graduatedTo == nil {
                            Button("Rename…", systemImage: "pencil") { renaming = IdeaRenameStart(idea: idea) }
                            Button("Suggest a name", systemImage: "sparkles") { renaming = IdeaRenameStart(idea: idea, suggest: true) }
                        }
                        IdeaArchiveButton(idea: idea) { archiveError = $0 }
                    }
                if idea.id != ideas.last?.id { Rectangle().fill(Theme.line).frame(height: Theme.hairline).padding(.leading, Theme.Space.l) }
            }
        }
        .card()
        .padding(.horizontal, Theme.Space.margin)
        .padding(.vertical, Theme.Space.s)
    }
}

/// "Archive" / "Unarchive" for one idea (a row's long-press, the idea page's ⋯ menu). Archiving only hides it on the
/// Mac's list and stops its idle agents; its folder and files are never touched. `failed` gets the error, or nil.
struct IdeaArchiveButton: View {
    @Environment(MobileStore.self) private var store
    let idea: Idea
    var failed: (String?) -> Void = { _ in }

    var body: some View {
        Button(idea.isArchived ? "Unarchive" : "Archive", systemImage: idea.isArchived ? "tray.and.arrow.up" : "archivebox") {
            Task { failed(await store.setIdeaArchived(idea.id, !idea.isArchived)) }
        }
    }
}

/// The Rename sheet for one idea, and whether it opens asking for a suggestion (a row's long-press, the page's ⋯).
struct IdeaRenameStart: Identifiable {
    var idea: Idea
    var suggest = false
    var id: String { "\(idea.id):\(suggest)" }
}

/// A just-made idea to push (`IdeasList`).
struct IdeaLink: Identifiable, Hashable {
    var id: String
}

/// "Jot an idea…" (#96): Return saves what was typed as a note idea (first line the title, the rest the note).
/// Optimistic, like the chat composer (`ComposerSend`): the field clears at once and stays usable while the note saves;
/// a failed save puts the words back (ahead of anything typed since) with the reason and Retry.
struct IdeaQuickAddField: View {
    @Environment(MobileStore.self) private var store
    @State private var text = ""
    @State private var saving = 0
    @State private var error: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
                Image(systemName: "square.and.pencil").foregroundStyle(Theme.text3)
                TextField("Jot an idea…", text: $text)
                    .submitLabel(.done)
                    .onSubmit(save)
                if saving > 0 { ProgressView().controlSize(.small).motionTransition(Motion.overlay) }
            }
            .padding(.horizontal, Theme.Space.l)
            .padding(.vertical, Theme.Space.m)
            .card()
            if let error {
                SendFailureRow(message: error, retry: save) { self.error = nil }
                    .padding(.horizontal, Theme.Space.s)
                    .motionTransition(Motion.item)
            }
        }
        .motion(Motion.quick, value: saving > 0)
        .motion(value: error)
    }

    private func save() {
        guard IdeaQuickAdd.request(text) != nil, let typed = ComposerSend.take(text) else { return }
        text = ""
        error = nil
        saving += 1
        Task {
            if let failure = await store.jotIdea(typed) {
                text = ComposerSend.restored(typed, into: text)
                error = failure
            }
            saving -= 1
        }
    }
}

/// One idea in the list: name, pitch, progress (0/6…6/6, an older idea's 0/4…4/4) and what is under way; a note idea (#96) shows a note glyph
/// and no progress.
struct IdeaRow: View {
    let idea: Idea

    var body: some View {
        HStack(alignment: .top, spacing: Theme.Space.m) {
            if idea.isNote {
                Image(systemName: "note.text").font(Theme.text(.body)).foregroundStyle(Theme.text2).padding(.top, 2)
            }
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Text(idea.name).font(Theme.text(.body, .semibold)).foregroundStyle(Theme.text).lineLimit(1)
                    if idea.isArchived {
                        Text("Archived").font(Theme.text(.caption2, .semibold)).foregroundStyle(Theme.text2)
                            .padding(.horizontal, 6).padding(.vertical, 2)
                            .background(Theme.text2.opacity(0.15), in: Capsule())
                    } else if idea.graduatedTo != nil {
                        Text("Graduated").font(Theme.text(.caption2, .semibold)).foregroundStyle(Theme.done)
                            .padding(.horizontal, 6).padding(.vertical, 2)
                            .background(Theme.done.opacity(0.15), in: Capsule())
                    }
                }
                // The tag says Archived; this line says why (graduated, or quiet for 5 days).
                if let why = idea.archiveLabel, idea.archived?.reason == .stale || idea.archived?.reason == .graduated {
                    Text(why).font(Theme.text(.caption)).foregroundStyle(Theme.text2).lineLimit(1)
                }
                if !idea.pitch.isEmpty {
                    Text(idea.pitch).font(Theme.text(.footnote)).foregroundStyle(Theme.text2).lineLimit(2).multilineTextAlignment(.leading)
                }
                if idea.needsYou != nil {
                    // One of its agents is stuck on a terminal prompt: its card answers it.
                    // Aqua: the aqua badge marks the row that waits on you.
                    Pill(text: "Needs you", color: Theme.needs).motionTransition(Motion.item)
                } else if let now = idea.underWay {
                    Label(now, systemImage: "circle.dotted").font(Theme.text(.caption)).foregroundStyle(Theme.working).lineLimit(1)
                }
            }
            Spacer(minLength: 0)
            VStack(alignment: .trailing, spacing: 6) {
                if !idea.isNote { ProgressMeter(done: idea.done, total: idea.checklistTotal) }
                Image(systemName: "chevron.right").font(Theme.text(.footnote, .semibold)).foregroundStyle(Theme.text3)
            }
        }
        .padding(.horizontal, Theme.Space.l)
        .padding(.vertical, Theme.Space.m)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}

extension Idea {
    /// "Screens in review", "PRD in progress": the first item that isn't todo or done, for the list.
    var underWay: String? {
        guard let item = items.first(where: { $0.status == .working || $0.status == .review || $0.status == .failed }) else { return nil }
        return "\(item.label) \(item.status.phrase)"
    }

    /// The Mac's URL for a file inside the idea folder (`GET /api/ideas/:id/files/<path>`, on the LAN allowlist), as the
    /// server writes `IdeaItem.media` (each segment percent-encoded).
    static func fileURL(ideaId: String, _ relative: String) -> String {
        let enc = { (s: String) in s.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))) ?? s }
        return "/api/ideas/\(enc(ideaId))/files/" + relative.split(separator: "/").map { enc(String($0)) }.joined(separator: "/")
    }
}

extension IdeaItem {
    /// Its agent is stuck on a terminal prompt while it runs: "needs you", not "in progress". The server sets it only
    /// then, including on an approved Screens item whose mockups' Codex tab is stuck, so it is not gated on `.working`.
    var stuck: Bool { needsYou == true }
    var phrase: String { stuck ? "needs you" : status.phrase }
    var color: Color { stuck ? Theme.needsText : status.color }
    var symbol: String { stuck ? "exclamationmark.bubble.fill" : status.symbol }
}

extension IdeaItemStatus {
    var phrase: String {
        switch self {
        case .todo: return "to do"
        case .working: return "in progress"
        case .review: return "in review"
        case .done: return "done"
        case .failed: return "failed"
        case .unknown: return ""
        }
    }

    var color: Color {
        switch self {
        case .working: return Theme.working
        case .review: return Theme.review
        case .done: return Theme.done
        case .failed: return Theme.destructive
        case .todo, .unknown: return Theme.idle
        }
    }

    var symbol: String {
        switch self {
        case .done: return "checkmark.circle.fill"
        case .working: return "circle.dotted"
        case .review: return "eye.circle"
        case .failed: return "exclamationmark.circle"
        case .todo, .unknown: return "circle"
        }
    }
}

extension Artifact {
    /// An idea item's artifact for the viewer when no Workspace's list has it (ideas have no Workspace): the page loads
    /// by id (`/api/artifacts/:id/`) all the same. Version 0 matches no quick actions, so the bar shows none.
    static func forIdea(id: String, title: String) -> Artifact {
        Artifact(id: id, workspaceId: "", orchestratorId: nil, ownerName: nil, title: title, kind: .plan, format: .html,
                 summary: nil, files: 0, bytes: 0, version: 0, createdAt: 0, updatedAt: 0, path: "", suggestedActions: nil)
    }
}
