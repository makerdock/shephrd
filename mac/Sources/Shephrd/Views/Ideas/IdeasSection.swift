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
            // Aqua redesign (the mock's `.row`): the selected idea is an ink row, an idea that needs you carries the
            // aqua count, "+ New idea" is a quiet row. Rows arriving and leaving, and the archive opening, move
            // through `Motion`.
            VStack(spacing: 2) {
                ForEach(ideas) { idea in IdeaRow(idea: idea).motionTransition(Motion.item) }
                Button { showNewIdea = true } label: {
                    HStack(spacing: 6) {
                        Text("+ New idea").font(Theme.font(13)).foregroundStyle(Theme.text)
                        Spacer()
                    }
                    .padding(.horizontal, 10).padding(.vertical, 8)
                }
                .buttonStyle(IdeaRowButtonStyle())
                .help("Describe a product idea: Shephrd makes its folder and a planning agent shapes it")
                archivedFooter
            }
            .padding(.horizontal, 10)
            .padding(.bottom, 12)
            .motion(Motion.standard, value: ideas.map(\.id))
            .motion(Motion.standard, value: showArchived)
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
                .foregroundStyle(Theme.text)
                .padding(.horizontal, 10).padding(.vertical, 6)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(showArchived ? "Hide \(archived.count) archived ideas" : "Show \(archived.count) archived ideas")
            .help("Ideas that graduated or had no activity for 5 days. Nothing is deleted; ⌘K finds them too.")
            if showArchived {
                ForEach(archived) { idea in IdeaRow(idea: idea).motionTransition(Motion.item) }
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
            Image(systemName: "square.and.pencil").font(.system(size: 11, weight: .medium)).foregroundStyle(Theme.icon).frame(width: 14)
            if snapshot {
                // Off-screen renders draw no text fields (`ImageRenderer`).
                Text(text.isEmpty ? "Jot an idea…" : text).font(Theme.font(13)).foregroundStyle(text.isEmpty ? Theme.text : Theme.textStrong)
                Spacer(minLength: 0)
            } else {
                TextField("Jot an idea…", text: $text)
                    .textFieldStyle(.plain)
                    .font(Theme.font(13))
                    .disabled(saving)
                    .onSubmit(save)
            }
        }
        // Aqua redesign (the mock's `.inp`): a hairline field, radius 10, no fill; dimmed while it saves.
        .padding(.horizontal, 10).frame(height: 32)
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusLg).strokeBorder(Theme.line))
        .opacity(saving ? 0.6 : 1)
        .motion(Motion.quick, value: saving)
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
        let selected = store.selectedIdeaId == idea.id
        // Aqua redesign (the mock's `.row`): the name in semibold over one quiet line ("2 of 6 ready", with what it is
        // doing), and the aqua count when steps wait on you. The selected row is ink with paper text. The ring and
        // the "2/6" at the right are gone: the line under the name says it.
        let secondary = selected ? Theme.onInk.opacity(0.72) : Theme.text
        let waiting = Self.waiting(idea)
        Button { store.openIdea(idea.id) } label: {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 1) {
                    Text(idea.name).font(Theme.font(14, .semibold)).tracking(-0.14)
                        .foregroundStyle(selected ? Theme.onInk : Theme.textStrong).lineLimit(1)
                    if let label = idea.archiveLabel {
                        Text(label).font(Theme.font(12)).foregroundStyle(secondary).lineLimit(1)
                    } else if idea.isNote {
                        Text(idea.pitch.isEmpty ? "Note · not started" : idea.pitch).font(Theme.font(12)).foregroundStyle(secondary).lineLimit(1)
                    } else if graduated {
                        Text("→ Workspace").font(Theme.font(12)).foregroundStyle(secondary)
                    } else {
                        let state = IdeaProgressSummary.rowState(idea)
                        Text(Self.line(idea, state: state)).font(Theme.font(12)).foregroundStyle(secondary)
                            .lineLimit(1).monospacedDigit()
                            .contentTransition(.numericText())
                    }
                }
                Spacer(minLength: 4)
                if waiting > 0 && !dimmed {
                    // The mock's `.pill`: the aqua count, the same on an ink row.
                    Text("\(waiting)").font(Theme.font(11, .semibold)).foregroundStyle(Theme.onField).monospacedDigit()
                        .contentTransition(.numericText())
                        .padding(.horizontal, 6).frame(minWidth: 22, minHeight: 20)
                        .background(Capsule().fill(Theme.field))
                        .motionTransition(Motion.overlay)
                        .accessibilityLabel("\(waiting) waiting on you")
                }
            }
            .padding(.horizontal, 10).padding(.vertical, 8)
            .opacity(dimmed ? 0.55 : 1)
        }
        .buttonStyle(IdeaRowButtonStyle(selected: selected))
        .accessibilityAddTraits(selected ? .isSelected : [])
        .motion(Motion.standard, value: waiting)
        .motion(Motion.standard, value: idea.done)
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

    /// How many things wait on you in this idea: its steps in review or stuck, else 1 for a stuck planning agent.
    static func waiting(_ idea: Idea) -> Int {
        let steps = idea.items.filter { $0.needsYou == true || $0.status == .review }.count
        return steps > 0 ? steps : (idea.needsYou != nil ? 1 : 0)
    }

    /// The row's second line: "2 of 6 ready", then what it is doing when that is not plain planning.
    static func line(_ idea: Idea, state: IdeaProgressSummary.RowState) -> String {
        let ready = "\(idea.done) of \(IdeaProgressSummary.total(idea)) ready"
        switch state {
        case .needsYou: return "\(ready) · needs you"
        case .review: return "\(ready) · ready for review"
        case .working: return "\(ready) · working"
        case .planning: return ready
        }
    }
}

/// A sidebar idea row's ground (the mock's `.row`): ink when selected, the hover ground under the pointer, radius 10.
struct IdeaRowButtonStyle: ButtonStyle {
    var selected = false

    func makeBody(configuration: Configuration) -> some View {
        HoverWrap { hovering in
            configuration.label
                .contentShape(Rectangle())
                .background(RoundedRectangle(cornerRadius: Theme.radiusLg).fill(selected ? Theme.ink : (hovering ? Theme.raised : .clear)))
                .opacity(configuration.isPressed ? 0.8 : 1)
                .motion(Motion.quick, value: hovering)
                .motion(Motion.standard, value: selected)
        }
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
/// (Aqua redesign: drawn in ink on a hairline track, and no longer in the sidebar row or the idea title, which say
/// "2 of 6 ready" in words. It fills with `Motion.standard`.)
struct IdeaProgressRing: View {
    var idea: Idea
    var size: CGFloat = 16
    var lineWidth: CGFloat = 2.5

    var body: some View {
        let fraction = IdeaProgressSummary.fraction(idea)
        ZStack {
            Circle().stroke(Theme.line, lineWidth: lineWidth)
            Circle().trim(from: 0, to: fraction)
                .stroke(Theme.ink, style: StrokeStyle(lineWidth: lineWidth, lineCap: .round))
                .rotationEffect(.degrees(-90))
        }
        .motion(Motion.standard, value: fraction)
        .frame(width: size, height: size)
        .accessibilityLabel("\(idea.done) of \(IdeaProgressSummary.total(idea)) done")
    }
}
