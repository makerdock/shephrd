import SwiftUI

/// The sidebar's "Ideas" section, right below Overview: a one-line quick-add field ("Jot an idea…": Enter saves a note
/// idea, #96), one row per idea (name, checklist progress 0/6 … 6/6 (an older idea's 0/4 … 4/4) as a small ring; a note shows a note glyph and no
/// ring), graduated ones dimmed with "→ Workspace", and a "New idea" row that opens `NewIdeaSheet` (create and start now).
/// Archived ideas (graduated, 5 days quiet, or archived by hand) are left out: a quiet "N archived" footer shows them
/// below, dimmed. Each row's context menu renames it (Rename…, Suggest a name) and archives or unarchives it.
struct IdeasSection: View {
    @Environment(AppStore.self) private var store
    @State private var showNewIdea = false
    /// The "N archived" footer is open (`--render-sidebar-ideas-archived` starts it open).
    @State private var showArchived: Bool
    /// The "Ideas" label and count on top; off in the sidebar's Ideas tab, whose switcher already names it.
    var showsLabel = true

    init(showArchived: Bool = false, showsLabel: Bool = true) {
        _showArchived = State(initialValue: showArchived)
        self.showsLabel = showsLabel
    }

    var body: some View {
        let ideas = store.sidebarIdeas
        VStack(alignment: .leading, spacing: 0) {
            if showsLabel { SectionLabel(title: "Ideas", count: ideas.count) }
            IdeaQuickAddField().padding(.horizontal, 10).padding(.bottom, 4)
            VStack(spacing: 2) {
                ForEach(ideas) { idea in IdeaRow(idea: idea) }
                Button { showNewIdea = true } label: {
                    HStack(spacing: 10) {
                        Image(systemName: "plus").font(.system(size: 11, weight: .medium)).foregroundStyle(Theme.icon).frame(width: 14)
                        Text("New idea").font(Theme.font(12.5)).foregroundStyle(Theme.text)
                        Spacer()
                    }
                    .padding(.horizontal, 8).padding(.vertical, 6)
                }
                .buttonStyle(RowButtonStyle())
                .help("Describe a product idea: Shephrd makes its folder and a planning agent shapes it")
                archivedFooter
            }
            .padding(.horizontal, 10)
            .padding(.bottom, 12)
        }
        .sheet(isPresented: $showNewIdea) { NewIdeaSheet() }
    }

    /// "N archived" (a disclosure): the archived ideas, dimmed, each still opens and unarchives from its menu.
    @ViewBuilder private var archivedFooter: some View {
        let archived = store.archivedIdeas
        if !archived.isEmpty {
            Button { showArchived.toggle() } label: {
                HStack(spacing: 6) {
                    Image(systemName: "chevron.right").font(.system(size: 9, weight: .semibold))
                        .rotationEffect(.degrees(showArchived ? 90 : 0))
                    Text("\(archived.count) archived").font(Theme.font(12))
                    Spacer()
                }
                .foregroundStyle(Theme.textFaint)
                .padding(.horizontal, 8).padding(.vertical, 5)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(showArchived ? "Hide \(archived.count) archived ideas" : "Show \(archived.count) archived ideas")
            .help("Ideas that graduated or had no activity for 5 days. Nothing is deleted; ⌘K finds them too.")
            if showArchived {
                ForEach(archived) { idea in IdeaRow(idea: idea) }
            }
        }
    }
}

/// "Jot an idea…": Enter saves what was typed as a note idea (first line the title, the rest the note).
struct IdeaQuickAddField: View {
    @Environment(AppStore.self) private var store
    @State var text = ""
    @State private var saving = false
    @Environment(\.renderingSnapshot) private var snapshot

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "square.and.pencil").font(.system(size: 11, weight: .medium)).foregroundStyle(Theme.iconFaint).frame(width: 14)
            if snapshot {
                // Off-screen renders draw no text fields (`ImageRenderer`).
                Text(text.isEmpty ? "Jot an idea…" : text).font(Theme.font(12.5)).foregroundStyle(text.isEmpty ? Theme.textFaint : Theme.textStrong)
                Spacer(minLength: 0)
            } else {
                TextField("Jot an idea…", text: $text)
                    .textFieldStyle(.plain)
                    .font(Theme.font(12.5))
                    .disabled(saving)
                    .onSubmit(save)
            }
        }
        .padding(.horizontal, 8).padding(.vertical, 6)
        .background(RoundedRectangle(cornerRadius: Theme.radiusMd).fill(Theme.ink1))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusMd).strokeBorder(Theme.line))
        .help("A quick note: no folder, no agent. Start its checklist from the idea when it's worth it.")
    }

    private func save() {
        guard IdeaQuickAdd.request(text) != nil, !saving else { return }
        saving = true
        Task {
            if let problem = await store.jotIdea(text) { store.toast = problem } else { text = "" }
            saving = false
        }
    }
}

/// One idea in the sidebar.
struct IdeaRow: View {
    @Environment(AppStore.self) private var store
    var idea: Idea
    /// The Rename sheet, and whether it opened asking for a suggestion.
    @State private var renaming: IdeaTitleBlock.RenameStart?

    var body: some View {
        let graduated = idea.graduatedTo != nil
        let dimmed = graduated || idea.isArchived
        Button { store.openIdea(idea.id) } label: {
            HStack(spacing: 10) {
                if idea.isNote {
                    Image(systemName: "note.text").font(.system(size: 12)).foregroundStyle(Theme.icon).frame(width: 20, height: 20)
                } else {
                    IdeaProgressRing(idea: idea, size: 16).frame(width: 20, height: 20)
                }
                VStack(alignment: .leading, spacing: 2) {
                    Text(idea.name).font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong).lineLimit(1)
                    if let label = idea.archiveLabel {
                        Text(label).font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(1)
                    } else if idea.isNote {
                        Text(idea.pitch.isEmpty ? "Note" : idea.pitch).font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(1)
                    } else if graduated {
                        Text("→ Workspace").font(Theme.font(12)).foregroundStyle(Theme.text)
                    } else {
                        let state = IdeaProgressSummary.rowState(idea)
                        Text(state.label).font(Theme.font(12)).foregroundStyle(state == .review || state == .needsYou ? Theme.warning : Theme.text)
                            .lineLimit(1)
                    }
                }
                Spacer(minLength: 4)
                if !idea.isNote {
                    Text(IdeaProgressSummary.label(idea)).font(Theme.font(12)).foregroundStyle(Theme.text).monospacedDigit()
                }
            }
            .padding(8)
            .opacity(dimmed ? 0.55 : 1)
        }
        .buttonStyle(RowButtonStyle(selected: store.selectedIdeaId == idea.id))
        .help(idea.pitch)
        .contextMenu {
            if idea.graduatedTo == nil {
                Button("Rename…", systemImage: "pencil") { renaming = .rename }
                Button("Suggest a name", systemImage: "sparkles") { renaming = .suggest }
            }
            IdeaArchiveButton(idea: idea)
        }
        .sheet(item: $renaming) { start in RenameIdeaSheet(idea: idea, suggestOnAppear: start == .suggest) }
    }
}

/// "Archive" / "Unarchive" for one idea (its sidebar row's menu and its page's header). Archiving hides it and stops
/// its idle agents; its folder and files are never touched.
struct IdeaArchiveButton: View {
    @Environment(AppStore.self) private var store
    var idea: Idea

    var body: some View {
        Button(idea.isArchived ? "Unarchive" : "Archive", systemImage: idea.isArchived ? "tray.and.arrow.up" : "archivebox") {
            Task {
                if let problem = await store.setIdeaArchived(idea, !idea.isArchived) { store.toast = problem }
            }
        }
        .help(idea.isArchived ? "Back in the Ideas list for at least 5 days" : "Hide it from the Ideas list. Nothing is deleted; idle agents stop.")
    }
}

/// The checklist as a small ring: done over its items (six, or an older idea's four), filled green when all are done.
struct IdeaProgressRing: View {
    var idea: Idea
    var size: CGFloat = 16
    var lineWidth: CGFloat = 2.5

    var body: some View {
        let fraction = IdeaProgressSummary.fraction(idea)
        ZStack {
            Circle().stroke(Theme.ink4, lineWidth: lineWidth)
            Circle().trim(from: 0, to: fraction)
                .stroke(fraction >= 1 ? Theme.ok : Theme.accent, style: StrokeStyle(lineWidth: lineWidth, lineCap: .round))
                .rotationEffect(.degrees(-90))
        }
        .frame(width: size, height: size)
        .accessibilityLabel("\(idea.done) of \(IdeaProgressSummary.total(idea)) done")
    }
}
