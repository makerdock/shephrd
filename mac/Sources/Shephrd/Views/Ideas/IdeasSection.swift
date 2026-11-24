import SwiftUI

/// The sidebar's "Ideas" section, right below Overview: one row per idea (name, checklist progress 0/4 … 4/4 as a small
/// ring), graduated ones dimmed with "→ Workspace", and a "New idea" row that opens `NewIdeaSheet`.
struct IdeasSection: View {
    @Environment(AppStore.self) private var store
    @State private var showNewIdea = false

    var body: some View {
        let ideas = store.sidebarIdeas
        VStack(alignment: .leading, spacing: 0) {
            SectionLabel(title: "Ideas", count: ideas.count)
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
            }
            .padding(.horizontal, 10)
            .padding(.bottom, 12)
        }
        .sheet(isPresented: $showNewIdea) { NewIdeaSheet() }
    }
}

/// One idea in the sidebar.
struct IdeaRow: View {
    @Environment(AppStore.self) private var store
    var idea: Idea

    var body: some View {
        let graduated = idea.graduatedTo != nil
        Button { store.openIdea(idea.id) } label: {
            HStack(spacing: 10) {
                IdeaProgressRing(idea: idea, size: 16).frame(width: 20, height: 20)
                VStack(alignment: .leading, spacing: 2) {
                    Text(idea.name).font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong).lineLimit(1)
                    if graduated {
                        Text("→ Workspace").font(Theme.font(12)).foregroundStyle(Theme.text)
                    } else {
                        let state = IdeaProgressSummary.rowState(idea)
                        Text(state.label).font(Theme.font(12)).foregroundStyle(state == .review ? Theme.warning : Theme.text)
                            .lineLimit(1)
                    }
                }
                Spacer(minLength: 4)
                Text(IdeaProgressSummary.label(idea)).font(Theme.font(12)).foregroundStyle(Theme.text).monospacedDigit()
            }
            .padding(8)
            .opacity(graduated ? 0.55 : 1)
        }
        .buttonStyle(RowButtonStyle(selected: store.selectedIdeaId == idea.id))
        .help(idea.pitch)
    }
}

/// The checklist as a small ring: done over four, filled green when all four are done.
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
        .accessibilityLabel("\(idea.done) of 4 done")
    }
}
