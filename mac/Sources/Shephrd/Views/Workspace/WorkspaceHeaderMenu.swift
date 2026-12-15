import SwiftUI

/// What the Workspace header's ⋯ menu and the Agent tools chip open.
enum AgentInfoPage: String, Identifiable, Hashable {
    case rules, skills
    var id: String { rawValue }
}

/// The ⋯ button in the Workspace header, after the drawer chip: Rules and instructions, Automations, Skills. Automations opens
/// the side drawer on its Automations card (the same view the "N automations" chip opens); the other two open `AgentInfoSheet`.
struct WorkspaceHeaderMenu: View {
    @Binding var page: AgentInfoPage?
    @Binding var drawerOpen: Bool
    @AppStorage(DrawerSection.storageKey) private var drawerOpenRaw = DrawerSection.defaultOpen

    var body: some View {
        Menu {
            Button { page = .rules } label: { Label("Rules and instructions", systemImage: "text.book.closed") }
            Button(action: openAutomations) { Label("Automations", systemImage: "clock") }
            Button { page = .skills } label: { Label("Skills", systemImage: "sparkles") }
        } label: {
            Image(systemName: "ellipsis").font(.system(size: 13, weight: .semibold))
                .foregroundStyle(Theme.textStrong)
                .frame(width: 30, height: 30)
                .background(Circle().strokeBorder(Theme.line))
                .contentShape(Circle())
        }
        .menuStyle(.borderlessButton).menuIndicator(.hidden)
        .fixedSize()
        .help("Rules and instructions, Automations, Skills")
        .accessibilityLabel("Workspace menu")
    }

    /// ⋯ → Automations: the drawer on its Automations card, the view the "N automations" chip opens.
    private func openAutomations() {
        var open = DrawerSection.parse(drawerOpenRaw)
        open.insert(DrawerSection.scheduled.rawValue)
        drawerOpenRaw = DrawerSection.raw(open)
        withAnimation(DrawerMotion.slide) { drawerOpen = true }
    }
}

/// A read-only viewer for what a Workspace's agents are told and can use: "Rules and instructions" (the repo's
/// AGENTS.md / CLAUDE.md, the playbooks, the fixed Session brief) and "Skills" (everything the Agent tools chip counts, and the ones taught in chat).
struct AgentInfoSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    var workspace: Workspace
    @State var page: AgentInfoPage
    @State private var instructions: AgentInstructions?
    @State private var skills: AgentSkillList?
    @State private var error: String?

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 12) {
                Picker("", selection: $page) {
                    Text("Rules and instructions").tag(AgentInfoPage.rules)
                    Text("Skills").tag(AgentInfoPage.skills)
                }
                .pickerStyle(.segmented).labelsHidden().fixedSize()
                Text(workspace.displayName).font(Theme.font(13)).foregroundStyle(Theme.text).lineLimit(1)
                Spacer(minLength: 8)
                Button { dismiss() } label: { Image(systemName: "xmark").font(.system(size: 11, weight: .semibold)).frame(width: 26, height: 26) }
                    .buttonStyle(CardIconButtonStyle()).keyboardShortcut(.cancelAction).help("Close (Esc)")
            }
            .padding(.horizontal, 18).padding(.vertical, 12)
            Rectangle().fill(Theme.line).frame(height: 1)
            Group {
                if let error {
                    Text(error).font(Theme.font(13)).foregroundStyle(Theme.text).frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if page == .rules {
                    if let instructions { InstructionsViewer(info: instructions) } else { loading }
                } else {
                    if let skills { SkillsViewer(workspaceId: workspace.id, list: skills) } else { loading }
                }
            }
            .motion(Motion.quick, value: page)
        }
        .frame(width: 780, height: 560)
        .background(Theme.sheet)
        .task(id: page) { await load() }
    }

    private var loading: some View {
        ProgressView().controlSize(.small).frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func load() async {
        error = nil
        do {
            if page == .rules, instructions == nil { instructions = try await store.api.agentInstructions(workspaceId: workspace.id) }
            if page == .skills, skills == nil { skills = try await store.api.agentSkills(workspaceId: workspace.id) }
        } catch {
            // Switching pages cancels the first read; that is not the new page's error.
            if Task.isCancelled || (error as? URLError)?.code == .cancelled { return }
            self.error = "Could not read this Workspace's \(page == .rules ? "instructions" : "skills"): \(error.localizedDescription)"
        }
    }
}

/// Left: the sources, grouped. Right: the one picked, with its source label and path, rendered as markdown (the brief as plain text).
struct InstructionsViewer: View {
    var info: AgentInstructions
    @State private var selected: String?

    var body: some View {
        let docs = AgentInstructionsLogic.docs(info)
        let current = docs.first { $0.id == selected } ?? docs.first
        HStack(spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    ForEach(InstructionDoc.Group.allCases, id: \.self) { group in
                        let rows = docs.filter { $0.group == group }
                        VStack(alignment: .leading, spacing: 2) {
                            Text(group.rawValue).font(Theme.font(11, .semibold)).foregroundStyle(Theme.textFaint).padding(.horizontal, 10)
                            if group == .repo && rows.isEmpty {
                                Text(info.hasRepo ? "No AGENTS.md or CLAUDE.md in the repo." : "This Workspace has no folder.")
                                    .font(Theme.font(12)).foregroundStyle(Theme.text).padding(.horizontal, 10).padding(.vertical, 4)
                            }
                            ForEach(rows) { doc in
                                Button { selected = doc.id } label: {
                                    Text(doc.title).font(Theme.font(13, doc.id == current?.id ? .semibold : .regular))
                                        .foregroundStyle(Theme.textStrong).lineLimit(1).truncationMode(.middle)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                        .padding(.horizontal, 10).frame(height: 28)
                                        .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(doc.id == current?.id ? Theme.lineFaint : .clear))
                                        .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .accessibilityAddTraits(doc.id == current?.id ? .isSelected : [])
                            }
                            if group == .repo && info.filesCapped {
                                Text("There may be more files than are listed.").font(Theme.font(11.5)).foregroundStyle(Theme.textFaint).padding(.horizontal, 10)
                            }
                        }
                    }
                }
                .padding(10)
            }
            .scrollIndicators(.never)
            .frame(width: 230)
            Rectangle().fill(Theme.line).frame(width: 1)
            if let doc = current { InstructionDocView(doc: doc).id(doc.id) } else { Spacer() }
        }
    }
}

private struct InstructionDocView: View {
    var doc: InstructionDoc

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                VStack(alignment: .leading, spacing: 4) {
                    Text(doc.title).font(Theme.font(20, .bold)).tracking(-0.6).foregroundStyle(Theme.textStrong)
                        .lineLimit(2).truncationMode(.middle)
                    HStack(spacing: 6) {
                        Text(doc.source).font(Theme.font(12, .medium)).foregroundStyle(Theme.textStrong)
                        Text(doc.path).font(.system(size: 11.5, design: .monospaced)).foregroundStyle(Theme.text)
                            .lineLimit(1).truncationMode(.middle).textSelection(.enabled)
                    }
                }
                if doc.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    Text("Empty.").font(Theme.font(13)).foregroundStyle(Theme.text)
                } else if doc.markdown {
                    MarkdownText(text: doc.text, size: 13.5)
                } else {
                    Text(doc.text).font(.system(size: 12, design: .monospaced)).foregroundStyle(Theme.textStrong)
                        .textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                }
                if doc.truncated {
                    Text("Shown up to 64 KB; the file is longer.").font(Theme.font(12)).foregroundStyle(Theme.textFaint)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(20)
        }
    }
}

/// The skills, searchable; a click shows its SKILL.md in place of the list (Back returns).
struct SkillsViewer: View {
    @Environment(AppStore.self) private var store
    var workspaceId: String
    var list: AgentSkillList
    @State private var query = ""
    @State private var open: AgentSkillEntry?
    @State private var content: AgentSkillContent?
    @State private var failed = false

    var body: some View {
        if let open { detail(open) } else { listView }
    }

    private var listView: some View {
        let shown = AgentInstructionsLogic.filter(list.skills, query: query)
        return VStack(spacing: 0) {
            TextField("Search \(Fmt.plural(list.chipCount, "skill"))\(list.skills.count > list.chipCount ? " and \(list.skills.count - list.chipCount) taught" : "")", text: $query)
                .textFieldStyle(.plain).font(Theme.font(13))
                .padding(.horizontal, 12).frame(height: 32)
                .background(RoundedRectangle(cornerRadius: 9, style: .continuous).strokeBorder(Theme.line))
                .padding(14)
            if shown.isEmpty {
                Text(list.skills.isEmpty ? (list.hasRepo ? "No skills in this repo yet, and none taught in chat." : "No folder and no taught skills yet.") : "No skill matches “\(query)”.")
                    .font(Theme.font(13)).foregroundStyle(Theme.text).frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollView {
                    LazyVStack(spacing: 0) {
                        ForEach(shown) { skill in
                            Button { show(skill) } label: { row(skill) }.buttonStyle(.plain)
                            Rectangle().fill(Theme.lineFaint).frame(height: 1).padding(.horizontal, 18)
                        }
                    }
                }
                .scrollIndicators(.never)
            }
        }
    }

    private func row(_ s: AgentSkillEntry) -> some View {
        HStack(alignment: .top, spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(s.name).font(Theme.font(13.5, .semibold)).foregroundStyle(Theme.textStrong).lineLimit(1).truncationMode(.middle)
                Text(s.description.isEmpty ? "No description." : s.description).font(Theme.font(12.5)).foregroundStyle(Theme.text).lineLimit(2)
            }
            Spacer(minLength: 8)
            Text("\(AgentInstructionsLogic.sourceLabel(s.source)) · \(s.location)").font(Theme.font(11.5)).foregroundStyle(Theme.textFaint)
                .lineLimit(1).truncationMode(.middle).frame(maxWidth: 220, alignment: .trailing)
        }
        .padding(.horizontal, 18).padding(.vertical, 9)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }

    private func detail(_ s: AgentSkillEntry) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Button { withAnimation(Motion.quick) { open = nil; content = nil; failed = false } } label: {
                Label("Skills", systemImage: "chevron.left").font(Theme.font(12.5, .medium))
            }
            .buttonStyle(.plain).foregroundStyle(Theme.text).padding(.horizontal, 18).padding(.top, 12)
            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    Text(s.name).font(Theme.font(20, .bold)).tracking(-0.6).foregroundStyle(Theme.textStrong)
                    Text("\(AgentInstructionsLogic.sourceLabel(s.source)) · \(s.location)").font(Theme.font(12)).foregroundStyle(Theme.text)
                    if let content {
                        // As the other skill views: SKILL.md as plain text, never rendered.
                        Text(content.content).font(.system(size: 12, design: .monospaced)).foregroundStyle(Theme.textStrong)
                            .textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                        if content.truncated { Text("Shown up to 64 KB; the file is longer.").font(Theme.font(12)).foregroundStyle(Theme.textFaint) }
                    } else if failed {
                        Text(open?.source == .builtin ? "Built into the agent: there is no SKILL.md to show." : "Could not read this skill (its SKILL.md is outside the repo or the skill's own folder, or it moved).").font(Theme.font(13)).foregroundStyle(Theme.text)
                    } else {
                        ProgressView().controlSize(.small)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading).padding(18)
            }
        }
    }

    private func show(_ s: AgentSkillEntry) {
        withAnimation(Motion.quick) { open = s }
        // A built-in skill has no file Shephrd can read.
        if s.source == .builtin { failed = true; return }
        Task {
            let got = try? await store.api.agentSkillContent(workspaceId: workspaceId, source: s.source, name: s.name)
            // A late answer for a skill that is no longer open is dropped.
            guard open?.id == s.id else { return }
            if let got { content = got } else { failed = true }
        }
    }
}
