import AppKit
import SwiftUI

/// The main area for one idea (the sidebar's Ideas section): on the left its title and pitch, the four-item checklist
/// (status, files that open in the in-app viewer, a run's progress), the logo and branding options with the chosen one
/// marked, the screen mockups, and the estimate; on the right the chat with its planning agent — the same `ChatView`
/// every pane uses (`/agents/:paneId/content`, prompt) — or "Start agent" when none is running.
struct IdeaView: View {
    @Environment(AppStore.self) private var store
    var idea: Idea
    /// An idea file open in the in-app viewer (a Markdown doc or an image).
    @State private var viewingFile: IdeaFileRef?
    /// A stage's agent chat in a sheet (a Codex tab, or the planning agent before it was restarted).
    @State private var stageChat: IdeaStageChatRef?
    /// Off-screen renders (`--render-ideas`): `ImageRenderer` draws no `ScrollView` content, so the column is laid out flat.
    @Environment(\.renderingSnapshot) private var snapshot

    var body: some View {
        if idea.isNote {
            // A note idea (#96): no checklist or agent yet.
            IdeaNoteView(idea: idea)
        } else {
            page
        }
    }

    private var page: some View {
        HStack(spacing: 0) {
            Group {
                if snapshot {
                    details.frame(maxHeight: .infinity, alignment: .top)
                } else {
                    ScrollView { details }.scrollIndicators(.automatic)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)

            Rectangle().fill(Theme.line).frame(width: 1)

            IdeaAgentColumn(idea: idea)
                .frame(width: Self.chatWidth)
                .frame(maxHeight: .infinity)
        }
        .sheet(item: $viewingFile) { ref in IdeaFileSheet(ref: ref).environment(store) }
        .sheet(item: $stageChat) { ref in IdeaStageChatSheet(ref: ref).environment(store) }
    }

    static let chatWidth: CGFloat = 440

    /// The left column: title, checklist, branding, mockups, estimate.
    /// (Aqua redesign, mock `app-idea.html`: the huge title and its status sentence, the pitch, then the checklist as
    /// hairline rows; the step that needs you is an aqua block that answers in place. Sections below it open under a
    /// bold head with an ink rule, `IdeaSectionHead`.)
    private var details: some View {
        VStack(alignment: .leading, spacing: 0) {
            IdeaTitleBlock(idea: idea)
            // This idea's open approval cards (#90), answered in place: above the checklist they gate.
            // (Aqua redesign: a card for a checklist step is answered in that step's aqua block; only the others,
            // like a stuck agent's prompt, still show here.)
            IdeaCardsBlock(idea: idea, inChecklist: false).padding(.top, 20)
            IdeaChecklist(idea: idea, open: open, openPreview: { viewingFile = IdeaFileRef(ideaId: idea.id, url: $0) }, openStage: openStage)
                .padding(.top, 14)
            if !idea.brandOptions.isEmpty { IdeaBrandOptions(idea: idea).motionTransition(Motion.item) }
            // The landing page's screenshots (desktop and phone), from its Landing page step.
            let shots = idea.items.first { $0.id == .landing }?.media ?? []
            if !shots.isEmpty {
                IdeaLandingShots(urls: shots, open: { viewingFile = IdeaFileRef(ideaId: idea.id, url: $0) }).motionTransition(Motion.item)
            }
            let mockups = idea.items.first { $0.id == .screens }?.media ?? []
            if !mockups.isEmpty {
                IdeaMockups(urls: mockups, open: { viewingFile = IdeaFileRef(ideaId: idea.id, url: $0) }).motionTransition(Motion.item)
            }
            if let e = idea.estimate { IdeaEstimateView(estimate: e).motionTransition(Motion.item) }
        }
        .padding(.horizontal, IdeaView.margin)
        .padding(.top, 34)
        .padding(.bottom, 28)
        .frame(maxWidth: 820, alignment: .leading)
        .frame(maxWidth: .infinity, alignment: .leading)
        // A section arriving (the first logos, the first mockup, the estimate) settles in rather than jumping.
        .motion(Motion.standard, value: [idea.brandOptions.isEmpty, idea.items.allSatisfy { $0.media.isEmpty }, idea.estimate == nil])
    }

    /// The idea page's side margin (the mock's 40 px).
    static let margin: CGFloat = 40

    /// A stage row: the agent that worked on it, where the stage began. The idea's own planning chat (the right column)
    /// scrolls in place; any other pane opens its chat in a sheet.
    private func openStage(_ item: IdeaItem) {
        guard let target = IdeaStageLink.target(item, agentPaneId: idea.agentPaneId) else { return }
        store.focusIdeaStage(target)
        if case .sheet = target { stageChat = IdeaStageChatRef(paneId: target.pane, title: item.label, agent: item.agent) }
    }

    /// A checklist file link: the item's artifact in the artifact viewer, else the file itself (Markdown or image).
    private func open(_ item: IdeaItem, _ file: String?) {
        if let file {
            viewingFile = IdeaFileRef(ideaId: idea.id, url: APIClient.ideaFilePath(ideaId: idea.id, file: file), name: file)
        } else if let id = item.artifactId {
            store.openArtifact(id)
        }
    }
}

/// The idea page's chrome, in place of the tab strip: "Ideas" and the idea's name, draggable like the strip.
struct IdeaHeader: View {
    var idea: Idea
    @Environment(\.renderingSnapshot) private var snapshot
    var body: some View {
        HStack(spacing: 8) {
            // Aqua redesign (the mock's `.crumb`): "Ideas / Name", the name in ink, on paper.
            HStack(spacing: 8) {
                Text("Ideas").font(Theme.font(13)).foregroundStyle(Theme.text)
                Text("/").font(Theme.font(13)).foregroundStyle(Theme.text).accessibilityHidden(true)
                Text(idea.name).font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong).lineLimit(1)
                    .contentTransition(.opacity)
            }
            .padding(.bottom, 12)
            .motion(Motion.standard, value: idea.name)
            if snapshot { Spacer() } else { WindowDragArea().frame(maxWidth: .infinity, maxHeight: .infinity) }
        }
        .padding(.leading, 28)
        .padding(.trailing, 12)
        .frame(height: Theme.tabStripHeight, alignment: .bottom)
        .background(Theme.page)
        .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
    }
}

// MARK: - Title

struct IdeaTitleBlock: View {
    @Environment(AppStore.self) private var store
    var idea: Idea
    /// The Rename sheet, and whether it opened asking for a suggestion ("Suggest a name").
    @State private var renaming: RenameStart?

    enum RenameStart: String, Identifiable {
        case rename, suggest
        var id: String { rawValue }
    }

    /// The idea title's size at each step of the fold (the mock's `h1` is 72 px): huge, then large for a narrower
    /// page, then the old 23 pt when even the icon-only Graduate leaves little room.
    static let titleSizes: (huge: CGFloat, large: CGFloat, small: CGFloat) = (64, 40, 23)

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            // The name and, on the right, progress and Graduate: the same title line as the Session and Workspace
            // headers (`ProjectHeaderTitleLine`). Graduate folds to an icon before the name is squeezed: the name on one
            // line, else at least `ProjectHeader.titleMinWidth` for a long name, else the icon. Regression: a plain
            // HStack broke the name mid-word ("Strea/mer") and wrapped "Graduate" one letter per line in a narrow window.
            // (Aqua redesign: the name is huge and steps down in size as the page narrows; progress moved into the
            // status sentence under it.)
            ViewThatFits(in: .horizontal) {
                titleLine(titleMinWidth: nil, compact: false, size: Self.titleSizes.huge)
                titleLine(titleMinWidth: ProjectHeader.titleMinWidth, compact: false, size: Self.titleSizes.huge)
                titleLine(titleMinWidth: nil, compact: false, size: Self.titleSizes.large)
                titleLine(titleMinWidth: ProjectHeader.titleMinWidth, compact: false, size: Self.titleSizes.large)
                titleLine(titleMinWidth: 0, compact: true, size: Self.titleSizes.small)
            }
            // The status sentence (the mock's `.head p`): "2 of 6 ready." in semibold, what needs you in the accent
            // colour, then the folder and state, quietly.
            // The folder and state, then the actions; on a narrow page the actions get their own line rather than
            // wrapping a word per line.
            FlowRow(spacing: 10, lineSpacing: 4) {
                Text("\(idea.done) of \(IdeaProgressSummary.total(idea)) ready.")
                    .font(Theme.font(15, .semibold)).foregroundStyle(Theme.textStrong).monospacedDigit()
                    .contentTransition(.numericText())
                if let needs = Self.needsYouSentence(idea) {
                    Text(needs).font(Theme.font(15, .semibold)).foregroundStyle(Theme.accent)
                        .motionTransition(.opacity)
                }
                metaLine
            }
            .lineLimit(1)
            .motion(Motion.standard, value: idea.done)
            .motion(Motion.standard, value: Self.needsYouSentence(idea))
            if !idea.pitch.isEmpty {
                Text(idea.pitch).font(Theme.font(16)).foregroundStyle(Theme.textStrong).lineSpacing(5)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: 660, alignment: .leading)
                    .textSelection(.enabled)
                    .padding(.top, 6)
            }
            actions
                .buttonStyle(PageCapsuleStyle(kind: .quiet, height: 26, horizontal: 10, size: 12))
                .padding(.leading, -10)
        }
        .sheet(item: $renaming) { start in RenameIdeaSheet(idea: idea, suggestOnAppear: start == .suggest) }
    }

    /// "Brand needs you." / "Screens and Brand need you.": the steps waiting on you (in review, or their agent stuck
    /// on a prompt); a stuck planning agent with no step to name says "Its agent needs you.". Nil when nothing waits.
    static func needsYouSentence(_ idea: Idea) -> String? {
        let waiting = idea.items.filter { $0.needsYou == true || $0.status == .review }.map(\.label)
        if waiting.isEmpty { return idea.needsYou != nil ? "Its agent needs you." : nil }
        return "\(Fmt.list(waiting)) need\(waiting.count == 1 ? "s" : "") you."
    }

    /// The idea's folder, "Graduated → Workspace", and why it is archived.
    private var metaLine: some View {
        HStack(spacing: 10) {
            if let root = idea.root { FileLink(path: root, size: 13) }
            if let g = idea.graduatedTo {
                Text("·").foregroundStyle(Theme.textFaint)
                Button {
                    if let ws = g.workspaceId { store.select(workspace: ws) }
                } label: {
                    Text("Graduated → Workspace").font(Theme.font(13, .medium)).foregroundStyle(Theme.ok)
                }
                .buttonStyle(.plain)
                .disabled(g.workspaceId == nil)
                .help(g.root)
            }
            if let detail = idea.archiveDetail {
                Text("·").foregroundStyle(Theme.textFaint)
                Text(detail).font(Theme.font(13, .medium)).foregroundStyle(Theme.text)
            }
        }
        .font(Theme.font(13))
        .foregroundStyle(Theme.text)
    }

    /// Rename and "Suggest a name" (not once it graduated: it is a Workspace then), and Archive.
    private var actions: some View {
        HStack(spacing: 2) {
            if idea.graduatedTo == nil {
                Button("Rename") { renaming = .rename }
                    .help("Change the idea's name. Its folder stays as it is.")
                Button("Suggest a name", systemImage: "sparkles") { renaming = .suggest }
                    .labelStyle(.titleAndIcon)
                    .help("Ask AI for a short name from the idea's description, then keep or edit it")
            }
            IdeaArchiveButton(idea: idea)
                .labelStyle(.titleOnly)
        }
        .lineLimit(1)
        .fixedSize()
    }

    private func titleLine(titleMinWidth: CGFloat?, compact: Bool, size: CGFloat = 23) -> some View {
        ProjectHeaderTitleLine(title: idea.name, help: idea.name, titleMinWidth: titleMinWidth, titleSize: size) {
            HStack(spacing: 10) {
                // (Aqua redesign: the ring and "2/6 ready" that sat here are now the status sentence under the title.)
                // MARK: Graduate slot (#82)
                // #82 puts the "Graduate" button here (it turns the idea into a Workspace once every item is done).
                IdeaGraduateSlot(idea: idea, compact: compact)
            }
            .frame(minHeight: 30)
            .fixedSize()
            .padding(.top, size >= 30 ? 6 : 0)
        }
    }
}

/// Reserved for #82 ("Ideas 5/5: Graduate"): the Graduate button on the idea page's title row. Enabled once every item is done (6/6, an older idea's 4/4); it opens
/// `IdeaGraduateSheet`, which shows where the folder moves and graduates it. Hidden once the idea graduated (the title
/// block's "Graduated → Workspace" takes over).
struct IdeaGraduateSlot: View {
    var idea: Idea
    /// The icon alone (a narrow page); the label stays the tooltip's and VoiceOver's (`ActionLabelStyle`).
    var compact = false
    @State private var confirming = false

    var body: some View {
        if idea.graduatedTo?.workspaceId == nil {
            let ready = idea.isFinished
            let total = IdeaProgressSummary.total(idea)
            // Aqua redesign: a disabled outlined capsule that says when it opens ("Graduate at 6 of 6"), and the
            // primary ink button once every item is done. The change animates (`Motion.standard`).
            Button { confirming = true } label: {
                Label(idea.graduatedTo != nil ? "Finish graduating" : (ready ? "Graduate" : "Graduate at \(total) of \(total)"),
                      systemImage: "graduationcap")
            }
            .labelStyle(ActionLabelStyle(compact: compact))
            .buttonStyle(PageCapsuleStyle(kind: ready ? .ink : .outline, horizontal: compact ? 8 : 13))
            .disabled(!ready)
            .motion(Motion.standard, value: ready)
            .accessibilityLabel(idea.graduatedTo == nil ? "Graduate" : "Finish graduating")
            .help(ready ? "Make it a Workspace: its folder moves to its own repo folder" : "Graduates once every item is done (\(idea.done)/\(IdeaProgressSummary.total(idea)))")
            .sheet(isPresented: $confirming) { IdeaGraduateSheet(idea: idea) }
        }
    }
}

/// Confirm graduating an idea: where its folder moves (from `GET /ideas/:id/graduate`), what happens, then
/// `POST /ideas/:id/graduate`. On success the new Workspace is selected; the server's `{error}` shows inline.
struct IdeaGraduateSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    var idea: Idea
    @State private var preview: GraduateIdeaPreview?
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            VStack(alignment: .leading, spacing: 4) {
                Text("Graduate \(idea.name)").font(Theme.font(22, .bold)).tracking(-0.6).foregroundStyle(Theme.textStrong)
                Text("It becomes a Workspace of its own. The folder moves out of your ideas folder (one copy, the repo, from now on), everything is committed on main, and its Workspace agent is briefed with what the idea produced: research, PRD, flows, screens, landing page and brand.")
                    .font(Theme.font(12)).foregroundStyle(Theme.textFaint)
                    .fixedSize(horizontal: false, vertical: true)
            }
            VStack(alignment: .leading, spacing: 6) {
                Text("Moves to").font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
                if let p = preview {
                    Text(p.destination).font(Theme.mono(12)).foregroundStyle(Theme.text).textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                    if let reason = p.reason {
                        Label(reason, systemImage: "exclamationmark.triangle").font(Theme.font(12)).foregroundStyle(Theme.warning)
                    }
                } else if error == nil {
                    ProgressView().controlSize(.small)
                }
            }
            Text("You'll get a card asking whether to create a private GitHub repo for it; nothing is created until you pick.")
                .font(Theme.font(12)).foregroundStyle(Theme.text)
                .fixedSize(horizontal: false, vertical: true)
            if let error {
                Label(error, systemImage: "exclamationmark.triangle").font(Theme.font(12)).foregroundStyle(Theme.warning)
                    .fixedSize(horizontal: false, vertical: true)
            }
            HStack {
                Spacer()
                Button("Cancel") { dismiss() }.buttonStyle(PageCapsuleStyle()).keyboardShortcut(.cancelAction)
                Button { graduate() } label: {
                    HStack(spacing: 6) {
                        if busy { Spinner(size: 10, color: Theme.onInk) }
                        Text(busy ? "Graduating…" : "Graduate")
                    }
                }
                .buttonStyle(PageCapsuleStyle(kind: .ink))
                .keyboardShortcut(.defaultAction)
                .disabled(busy || preview?.ready != true)
            }
        }
        .padding(24)
        .frame(width: 480)
        .background(Theme.sheet)
        .appAppearance()
        // The destination arriving, an error appearing, the button going busy.
        .motion(Motion.standard, value: preview != nil)
        .motion(Motion.standard, value: error)
        .motion(Motion.standard, value: busy)
        .task {
            guard !store.demo else {
                preview = GraduateIdeaPreview(destination: NSHomeDirectory() + "/Documents/code/\(idea.id)", ready: idea.isFinished, reason: nil)
                return
            }
            do { preview = try await store.api.graduatePreview(id: idea.id) } catch { self.error = AddWorkspaceSheet.message(error) }
        }
    }

    private func graduate() {
        guard !busy else { return }
        busy = true
        error = nil
        Task {
            let note = await store.graduateIdea(idea)
            busy = false
            // Graduated (the Workspace is selected): a later step's note goes out as a toast; a refusal stays here.
            if store.ideas.first(where: { $0.id == idea.id })?.graduatedTo != nil {
                if let note { store.toast = note }
                dismiss()
            } else {
                error = note
            }
        }
    }
}

// MARK: - Checklist

struct IdeaChecklist: View {
    var idea: Idea
    var open: (IdeaItem, String?) -> Void
    /// A step's preview image (`IdeaItem.preview`) to open in the file viewer.
    var openPreview: (String) -> Void = { _ in }
    /// A started stage's row was pressed: open the agent that worked on it (`IdeaStageLink`).
    var openStage: (IdeaItem) -> Void = { _ in }

    @Environment(AppStore.self) private var store

    /// Aqua redesign (the mock's `.check`): no box and no "Checklist" label, just hairline rows. The step that needs
    /// you is an aqua block (`IdeaChecklistRow`), which appears and collapses with `Motion.standard` as the step goes
    /// from waiting to needs-you to done.
    var body: some View {
        // The open card of each step (#90), answered inside that step's aqua block.
        let cards = store.ideaCards(for: idea.id)
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(idea.items.enumerated()), id: \.offset) { i, item in
                let card = cards.first { $0.ideaItem == item.id.rawValue }
                let needs = IdeaChecklistRow.needsUser(item, card: card)
                IdeaChecklistRow(item: item, ideaId: idea.id, derivedBrand: idea.items.contains { $0.id == .landing }, mockupsRunning: idea.items.contains { $0.id == .screens && $0.progress != nil && ($0.progress?.done ?? 0) < ($0.progress?.total ?? 0) }, open: { open(item, $0) }, openPreview: openPreview,
                                 stage: IdeaStageLink.target(item, agentPaneId: idea.agentPaneId), openStage: { openStage(item) },
                                 card: card, brandOptions: item.id == .brand ? idea.brandOptions : [], brandChoice: idea.brandChoice,
                                 waitingOn: Self.waitingOn(idea.items, at: i))
                // A hairline under every row but the aqua block, which is its own shape.
                if !needs { Hairline() }
            }
        }
        .frame(maxWidth: 700, alignment: .leading)
        .motion(Motion.standard, value: idea.items)
        .motion(Motion.standard, value: cards.map(\.id))
    }

    /// What a step that has not started waits on: the nearest earlier step that is not done ("Waiting on Brand").
    /// The steps run back to back, in order. Nil for the first step, or when everything before it is done.
    static func waitingOn(_ items: [IdeaItem], at index: Int) -> String? {
        guard items.indices.contains(index), items[index].status == .todo else { return nil }
        return items[..<index].last { $0.status != .done }?.label
    }
}

/// A stage's name as the button that opens its agent: a hover wash and a `›` that slides in (nothing at all for a stage
/// that has not started, which opens nothing), and a quick press.
struct IdeaStageTitle: View {
    var item: IdeaItem
    var stage: IdeaStageLink.Target?
    var onField: Bool
    var action: () -> Void
    @State private var hovering = false
    private var enabled: Bool { stage != nil }

    var body: some View {
        Button(action: action) {
            HStack(spacing: 4) {
                Text(item.label).font(Theme.font(16, .semibold)).tracking(-0.24).lineLimit(2)
                    .foregroundStyle(onField ? Theme.onField : Theme.textStrong)
                if enabled {
                    Image(systemName: "chevron.right").font(.system(size: 10, weight: .bold))
                        .foregroundStyle(onField ? Theme.onField : Theme.icon)
                        .opacity(hovering ? 1 : 0).offset(x: hovering ? 0 : -3)
                        .motion(Motion.standard, value: hovering)
                }
            }
            .padding(.horizontal, 6).padding(.vertical, 2)
            .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(hovering && enabled ? (onField ? Theme.onFieldLine : Theme.raised) : .clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(IdeaStagePressStyle())
        .disabled(!enabled)
        .padding(.leading, -6)
        .onHover { hovering = $0 }
        .help(IdeaStageLink.help(item, target: stage))
        .accessibilityHint(enabled ? "Opens the agent's chat where this stage began" : "")
    }
}

/// Emil's press: a button answers the finger at once, with a 0.97 scale that eases back.
struct IdeaStagePressStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.97 : 1, anchor: .leading)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

struct IdeaChecklistRow: View {
    @Environment(AppStore.self) private var store
    var item: IdeaItem
    /// The idea, for its Re-run / Draw mockups actions (`POST /ideas/:id/answer`); nil hides them.
    var ideaId: String? = nil
    /// The brand step derives a design system from the landing page (an idea with a Landing page step), rather than
    /// an older idea's three logo directions.
    var derivedBrand = false
    /// Screens' mockups are being drawn: no second "Draw mockups".
    var mockupsRunning = false
    /// A file (idea-relative) to open, or nil for the item's artifact.
    var open: (String?) -> Void
    /// Its preview image (`item.preview`) to open in the file viewer.
    var openPreview: (String) -> Void = { _ in }
    /// What the row opens (`IdeaStageLink.target`); nil for a stage that has not started, or whose agent is gone.
    var stage: IdeaStageLink.Target? = nil
    var openStage: () -> Void = {}
    /// This step's open card (#90), answered in the aqua block (`IdeaStepAsk`); nil when it has none.
    var card: AttentionItem? = nil
    /// The logo directions, for the brand step's option tiles.
    var brandOptions: [IdeaBrandOption] = []
    /// The direction already applied (the recommended one): the tile selected at first.
    var brandChoice: Int? = nil
    /// The earlier step a step that has not started waits on ("Waiting on Brand"); nil: none.
    var waitingOn: String? = nil
    @State private var busy = false

    /// The server sets `needsYou` only while the item's agent is stuck, including an approved Screens item whose
    /// mockups' Codex tab is stuck, so it is not gated on `.working`.
    private var stuck: Bool { item.needsYou == true }

    /// The step waits on you: its agent is stuck, it is ready for review, or it has an open card. It is drawn as
    /// the aqua block.
    static func needsUser(_ item: IdeaItem, card: AttentionItem?) -> Bool {
        item.needsYou == true || item.status == .review || (card != nil && item.status != .done)
    }

    private var needs: Bool { Self.needsUser(item, card: card) }

    /// Aqua redesign (the mock's `.check li`): the round check, the step's name, a tag and Open at the right, its
    /// one-line note under the name. A running step shows a thin ink bar and "2 of 5 · Onboarding" as its tag; a step
    /// that has not started says what it waits on. The step that needs you is an aqua block: its text is `onField`,
    /// its tag ink, and its card's options are paper tiles with a primary ink button (`IdeaStepAsk`).
    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            IdeaItemStatusIcon(status: item.status, needsYou: needs, onField: needs).padding(.top, 3)
            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    IdeaStageTitle(item: item, stage: stage, onField: needs, action: openStage)
                    Spacer(minLength: 8)
                    // Its agent is stuck on a terminal prompt: "Needs you", not "Working" (the card above answers it).
                    tag
                    if item.artifactId != nil {
                        Button("Open") { open(nil) }
                            .buttonStyle(PageCapsuleStyle(kind: needs ? .quietOnField : .outline))
                            .help("Open it in the artifact viewer")
                    }
                }
                if item.status == .todo, let waitingOn {
                    // The row says "Not started"; what it is waiting on is the quiet line under it.
                    Text("Waiting on \(waitingOn)").font(Theme.font(13)).foregroundStyle(Theme.text)
                } else if stuck {
                    Text("Its agent is stuck on a prompt in its terminal. Answer it on the card above.")
                        .font(Theme.font(13)).foregroundStyle(needs ? Theme.onField : Theme.text).fixedSize(horizontal: false, vertical: true)
                } else if let detail = item.detail, !detail.isEmpty {
                    Text(detail).font(Theme.font(13)).foregroundStyle(needs ? Theme.onField : Theme.text).lineSpacing(2)
                        .fixedSize(horizontal: false, vertical: true)
                        .contentTransition(.opacity)
                }
                if let p = item.progress {
                    // The mock's `.thin`: the run's progress as a thin ink bar that fills as it goes.
                    InkProgress(value: p.total > 0 ? Double(p.done) / Double(p.total) : 0, height: 4,
                                fill: needs ? Theme.onField : Theme.ink, track: needs ? Theme.onFieldLine : Theme.line)
                        .padding(.top, 2)
                        .motionTransition(.opacity)
                }
                // The stage's own file first (RESEARCH.md, LANDING.md…), then the rest of what it wrote.
                let output = IdeaStageLink.outputFile(item)
                let docs = item.files.filter(Self.isViewable).sorted { ($0 == output ? 0 : 1) < ($1 == output ? 0 : 1) }
                let canRerun = ideaId != nil && (item.status == .done || item.status == .failed)
                if !docs.isEmpty || canRerun || (ideaId != nil && item.id == .screens && item.status == .done && !mockupsRunning) {
                    FlowRow(spacing: 2) {
                        // ("Open", the artifact, is now the capsule beside the tag above.)
                        ForEach(docs, id: \.self) { f in
                            Button { open(f) } label: { Label((f as NSString).lastPathComponent, systemImage: Self.icon(f)) }
                                .help(f)
                        }
                        // Review is optional: every step ran on its own, and any of them can run again.
                        if canRerun {
                            Button { act(item.status == .failed ? "retry" : "rerun", done: "Re-running \(item.label)") } label: {
                                Label(item.status == .failed ? "Retry" : "Re-run", systemImage: "arrow.clockwise")
                            }
                            .disabled(busy)
                            .help(Self.rerunHelp(item, derivedBrand: derivedBrand))
                        }
                        // Stuck (no progress, files in another layout): use what is there instead of drawing again.
                        if ideaId != nil, item.stuck != nil || (item.id == .brand && item.status == .failed) {
                            Button { act("recheck", done: "Re-checking \(item.label)") } label: { Label("Re-check", systemImage: "checkmark.arrow.trianglehead.counterclockwise") }
                                .disabled(busy)
                                .help("Normalise the logo files already under design/brand/ into option-1…3 and finish, without redrawing")
                        }
                        if ideaId != nil, item.id == .screens, item.status == .done, !mockupsRunning {
                            Button { act("mockups", done: "Drawing the screen mockups") } label: { Label("Draw mockups", systemImage: "photo.on.rectangle") }
                                .disabled(busy)
                                .help("Codex draws one mockup per screen")
                        }
                    }
                    .buttonStyle(PageCapsuleStyle(kind: needs ? .quietOnField : .quiet, height: 24, horizontal: 9, size: 11.5))
                    .padding(.leading, -9)
                }
                if let note = IdeaStageLink.missingOutputNote(item) {
                    Label(note, systemImage: "doc.badge.ellipsis").font(Theme.font(12)).foregroundStyle(Theme.text)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if needs, let card {
                    IdeaStepAsk(card: card, brandOptions: brandOptions, brandChoice: brandChoice)
                        .padding(.top, 6)
                        .motionTransition(Motion.item)
                }
            }
            // The step's visual proof: its diagram, summary card, screenshot or logo.
            if let url = item.preview {
                IdeaPreviewThumb(url: url, label: item.label) { openPreview(url) }
                    .motionTransition(.opacity)
            }
        }
        .padding(.horizontal, needs ? 18 : 2)
        .padding(.vertical, needs ? 18 : 15)
        .background(RoundedRectangle(cornerRadius: Theme.radiusCard).fill(needs ? Theme.field : .clear))
        // The block is wider than the rows by its own padding, so its text lines up with theirs (`margin: 10px -16px`).
        .padding(.horizontal, needs ? -16 : 0)
        .padding(.vertical, needs ? 10 : 0)
        .motion(Motion.standard, value: needs)
        .motion(Motion.standard, value: item.status)
        .motion(Motion.standard, value: item.progress)
        .motion(Motion.standard, value: card?.id)
    }

    /// The tag at the row's right: "Needs you" (ink, on the aqua block), "Done", a run's "2 of 5 · Onboarding",
    /// "Not started" for a step that has not started (what it waits on is the line under its name), "Failed" in the destructive colour.
    @ViewBuilder private var tag: some View {
        if needs {
            PageTag(text: "Needs you", kind: .ink)
        } else if item.status == .failed {
            Text(item.stuck != nil ? "Stuck" : "Failed").font(Theme.font(11, .semibold)).foregroundStyle(Theme.destructive)
                .padding(.horizontal, 8).frame(height: 20).background(Capsule().fill(Theme.raised)).fixedSize()
        } else {
            let text = Self.tagText(item, waitingOn: waitingOn)
            if !text.isEmpty { PageTag(text: text) }
        }
    }

    /// The quiet tag's words for a step that does not need you.
    static func tagText(_ item: IdeaItem, waitingOn: String?) -> String {
        switch item.status {
        case .working:
            guard let p = item.progress else { return "Working" }
            return "\(p.done) of \(p.total)" + (p.current.map { " · \($0)" } ?? "")
        case .todo: return "Not started"
        default: return statusLabel(item.status)
        }
    }

    private func act(_ choice: String, done: String) {
        guard let ideaId, !busy else { return }
        busy = true
        Task {
            await store.ideaStep(ideaId, item: item.id, choice: choice, done: done)
            busy = false
        }
    }

    /// What Re-run does for this step.
    static func rerunHelp(_ item: IdeaItem, derivedBrand: Bool) -> String {
        switch item.id {
        case .brand where !derivedBrand: return "Draw 3 new logo options"
        case .brand: return "Extract the design system from the landing page again, then draw new logos"
        case .landing: return "Ask the planning agent to build the landing page again with /awwwards"
        default: return "Ask the planning agent to write it again"
        }
    }

    /// What `GET /ideas/:id/files/<path>` serves: Markdown and images.
    static func isViewable(_ file: String) -> Bool {
        ["md", "markdown", "png", "jpg", "jpeg", "gif", "webp", "svg"].contains((file as NSString).pathExtension.lowercased())
    }

    static func icon(_ file: String) -> String {
        ["md", "markdown"].contains((file as NSString).pathExtension.lowercased()) ? "doc.text" : "photo"
    }

    static func statusLabel(_ s: IdeaItemStatus) -> String {
        switch s {
        case .todo: return "To do"
        case .working: return "Working"
        case .review: return "Ready for review"
        case .done: return "Done"
        case .failed: return "Failed"
        case .unknown: return ""
        }
    }

    static func statusColor(_ s: IdeaItemStatus) -> Color {
        switch s {
        case .done: return Theme.ok
        case .review: return Theme.warning
        case .failed: return Theme.destructive
        case .working: return Theme.accent
        case .todo, .unknown: return Theme.textFaint
        }
    }
}

struct IdeaItemStatusIcon: View {
    var status: IdeaItemStatus
    /// Its agent is stuck on a terminal prompt: an amber mark in place of the spinner.
    var needsYou = false
    /// Drawn on the aqua block of the step that needs you.
    var onField = false

    /// Aqua redesign: the mock's round check (`RoundCheck`). Done is the ink check, working the dashed ring, a step
    /// that needs you (stuck, or ready for review) the needs-you mark, failed a destructive ✕, to-do an empty ring.
    var body: some View {
        RoundCheck(mark: mark, onField: onField)
            .accessibilityLabel(needsYou ? "Needs you" : IdeaChecklistRow.statusLabel(status))
    }

    private var mark: RoundCheck.Mark {
        if needsYou { return .needsYou }
        switch status {
        case .done: return .done
        case .working: return .running
        case .review: return .needsYou
        case .failed: return .failed
        case .todo, .unknown: return .open
        }
    }
}

// MARK: - Brand, mockups, estimate

struct IdeaBrandOptions: View {
    var idea: Idea

    @Namespace private var ring

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            IdeaSectionHead(title: "Logo & branding", note: Fmt.plural(idea.brandOptions.count, "direction"))
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 170, maximum: 240), spacing: 12, alignment: .top)], alignment: .leading, spacing: 12) {
                ForEach(idea.brandOptions) { option in
                    IdeaBrandCard(option: option, chosen: idea.brandChoice == option.n,
                                  ideaId: idea.items.contains { $0.id == .brand && $0.status == .done } ? idea.id : nil,
                                  ring: ring)
                        .motionTransition(Motion.item)
                }
            }
            // The chosen card's ink ring slides to the new choice; new directions (a re-roll) fade in.
            .motion(Motion.standard, value: idea.brandChoice)
            .motion(Motion.standard, value: idea.brandOptions)
        }
    }
}

/// A section head on the idea page (the mock's `.sec`): the title in bold over a 1.5 pt ink rule, with a quiet note
/// beside it, 34 pt under whatever came before.
struct IdeaSectionHead: View {
    var title: String
    var note: String? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: 11) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(title).font(Theme.font(20, .bold)).tracking(-0.6).foregroundStyle(Theme.textStrong)
                if let note {
                    Text(note).font(Theme.font(13, .medium)).foregroundStyle(Theme.text).contentTransition(.numericText())
                }
            }
            Rectangle().fill(Theme.ink).frame(height: 1.5)
        }
        .padding(.top, 34)
    }
}

struct IdeaBrandCard: View {
    @Environment(AppStore.self) private var store
    var option: IdeaBrandOption
    var chosen: Bool
    /// Set once the brand step is done: a card that isn't the chosen one offers "Use this" (the recommended option was
    /// applied on its own; you can switch).
    var ideaId: String? = nil
    /// The grid's namespace, so the chosen card's ink ring slides from one card to the next (nil: it just appears).
    var ring: Namespace.ID? = nil

    /// Aqua redesign: a paper card with a hairline (radius 18, no shadow). The chosen one carries a clear ink ring
    /// and an ink "Chosen" tag; the others offer "Use this" as an outlined capsule.
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ZStack {
                RoundedRectangle(cornerRadius: Theme.radiusLg).fill(Theme.canvas)
                if let url = option.logoUrl, let image = store.ideaImage(url) {
                    Image(nsImage: image).resizable().aspectRatio(contentMode: .fit).padding(10)
                        .motionTransition(.opacity)
                } else {
                    Text("\(option.n)").font(Theme.font(22, .semibold)).foregroundStyle(Theme.iconFaint)
                }
            }
            .frame(height: 120)
            HStack(spacing: 6) {
                Text(option.name).font(Theme.font(14, .semibold)).foregroundStyle(Theme.textStrong).lineLimit(1)
                Spacer(minLength: 0)
                if chosen {
                    PageTag(text: "Chosen", kind: .ink).motionTransition(.opacity)
                } else if let ideaId {
                    Button("Use this") {
                        Task { await store.ideaStep(ideaId, item: .brand, choice: String(option.n), done: "Switched the brand to \(option.name)") }
                    }
                    .buttonStyle(PageCapsuleStyle(height: 22, horizontal: 9, size: 11.5))
                    .motionTransition(.opacity)
                }
            }
            .frame(minHeight: 22)
            if !option.tagline.isEmpty {
                Text(option.tagline).font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if !option.palette.isEmpty {
                HStack(spacing: 4) {
                    ForEach(option.palette, id: \.self) { c in
                        RoundedRectangle(cornerRadius: 3).fill(Self.color(c.hex) ?? Theme.ink3)
                            .frame(width: 16, height: 16)
                            .overlay(RoundedRectangle(cornerRadius: 3).strokeBorder(Theme.line))
                            .help("\(c.name) \(c.hex)")
                    }
                }
            }
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: Theme.radiusCard).fill(Theme.page))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusCard).strokeBorder(Theme.line, lineWidth: 1))
        .overlay {
            if chosen {
                if let ring {
                    RoundedRectangle(cornerRadius: Theme.radiusCard).strokeBorder(Theme.ink, lineWidth: 2)
                        .matchedGeometryEffect(id: "chosen", in: ring)
                } else {
                    RoundedRectangle(cornerRadius: Theme.radiusCard).strokeBorder(Theme.ink, lineWidth: 2)
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(chosen ? .isSelected : [])
    }
}

extension IdeaBrandCard {
    /// "#1A2B3C" (or "1A2B3C", or "#abc") as a colour; nil for anything else.
    static func color(_ hex: String) -> Color? {
        var h = hex.trimmingCharacters(in: .whitespaces)
        if h.hasPrefix("#") { h.removeFirst() }
        if h.count == 3 { h = h.map { "\($0)\($0)" }.joined() }
        guard h.count == 6, let v = UInt32(h, radix: 16) else { return nil }
        return Color(hex: v)
    }
}

struct IdeaMockups: View {
    @Environment(AppStore.self) private var store
    var urls: [String]
    var open: (String) -> Void

    /// Width over height of a mockup; portrait (2:3, a phone screen) while it loads.
    static func ratio(_ image: NSImage?) -> CGFloat {
        guard let s = image?.size, s.width > 0, s.height > 0 else { return 2.0 / 3.0 }
        return s.width / s.height
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            IdeaSectionHead(title: "Screens", note: "\(urls.count)")
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 150, maximum: 220), spacing: 12, alignment: .top)], alignment: .leading, spacing: 12) {
                ForEach(urls, id: \.self) { url in
                    let image = store.ideaImage(url)
                    Button { open(url) } label: {
                        ZStack {
                            RoundedRectangle(cornerRadius: Theme.radiusLg).fill(Theme.canvas)
                            if let image {
                                Image(nsImage: image).resizable().aspectRatio(contentMode: .fit)
                                    .motionTransition(.opacity)
                            } else {
                                Image(systemName: "photo").font(.system(size: 18)).foregroundStyle(Theme.iconFaint)
                            }
                        }
                        // Each mockup at its own aspect ratio (#96: phone portrait 2:3, desktop landscape 3:2).
                        .aspectRatio(Self.ratio(image), contentMode: .fit)
                        .clipShape(RoundedRectangle(cornerRadius: Theme.radiusLg))
                        .overlay(RoundedRectangle(cornerRadius: Theme.radiusLg).strokeBorder(Theme.line))
                        // Loading → loaded: the image fades in.
                        .motion(Motion.standard, value: image != nil)
                    }
                    .buttonStyle(IdeaThumbButtonStyle())
                    .help((url as NSString).lastPathComponent)
                    .motionTransition(Motion.item)
                }
            }
            // A new mockup arriving as it is drawn.
            .motion(Motion.standard, value: urls)
        }
    }
}

/// An image you can open (a mockup, a landing shot, a step's preview): it lifts a little on hover and dims while
/// pressed (the mocks' `translate` on hover), through `Motion.quick`.
struct IdeaThumbButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        HoverWrap { hovering in
            configuration.label
                .offset(y: hovering ? -2 : 0)
                .opacity(configuration.isPressed ? 0.7 : 1)
                .motion(Motion.quick, value: hovering)
                .motion(Motion.quick, value: configuration.isPressed)
        }
    }
}

struct IdeaEstimateView: View {
    var estimate: IdeaEstimate

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            IdeaSectionHead(title: "Estimate")
            Text(Self.summary(estimate)).font(Theme.font(14)).foregroundStyle(Theme.text)
                .fixedSize(horizontal: false, vertical: true)
                .contentTransition(.numericText())
        }
    }

    /// "4 logos · 8 screens · 12 images · about 9 min · included in your ChatGPT plan".
    static func summary(_ e: IdeaEstimate) -> String {
        let minutes = max(1, Int((Double(e.images) * e.secondsPerImage / 60).rounded()))
        let cost = e.billing == "api-key"
            ? String(format: "about $%.2f on your API key", Double(e.images) * e.usdPerImageApi)
            : "included in your ChatGPT plan"
        return [Fmt.plural(e.logos, "logo"), Fmt.plural(e.screens, "screen"), Fmt.plural(e.images, "image"),
                "about \(minutes) min", cost].joined(separator: " · ")
    }
}

// MARK: - Chat

/// The right column: the planning agent's chat (the shared `ChatView`), or "Start agent" while it isn't running.
struct IdeaAgentColumn: View {
    @Environment(AppStore.self) private var store
    var idea: Idea
    @State private var busy = false
    @State private var error: String?
    @Environment(\.renderingSnapshot) private var snapshot

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            // Aqua redesign (the mock's `.sidechat .tabs`): "Planning agent" in ink and its state beside it, quietly,
            // on a strip as tall as the page's breadcrumb strip would be, over a hairline.
            HStack(spacing: 10) {
                Text("Planning agent").font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
                Text(Self.stateWord(idea, busy: busy)).font(Theme.font(13)).foregroundStyle(Theme.text)
                    .contentTransition(.opacity)
                Spacer()
                if idea.agentPaneId != nil && !snapshot {
                    Menu {
                        Button("Restart agent") { start(restart: true) }
                    } label: {
                        Image(systemName: "ellipsis").font(.system(size: 12)).foregroundStyle(Theme.icon)
                    }
                    .menuStyle(.borderlessButton)
                    .menuIndicator(.hidden)
                    .fixedSize()
                    .disabled(busy)
                }
            }
            .padding(.horizontal, 22)
            .frame(height: 44)
            .overlay(alignment: .bottom) { Hairline() }
            .motion(Motion.standard, value: Self.stateWord(idea, busy: busy))

            // The chat itself (transcript, composer) belongs to `ChatView`; this column only places it.
            if let pane = idea.agentPaneId, snapshot {
                // Off screen: the same transcript rows, without the scroll view and composer `ImageRenderer` can't draw.
                TranscriptView(messages: store.messages(for: pane))
                    .padding(.horizontal, 20).padding(.top, 20)
                Spacer(minLength: 0)
            } else if let pane = idea.agentPaneId {
                ChatView(
                    paneId: pane,
                    orchestrator: nil,
                    placeholder: "Message \(idea.name)'s planning agent…",
                    hint: "It shapes the research, PRD, flows, screens, landing page and brand, which run back to back",
                    maxWidth: .infinity,
                    horizontalPadding: 20
                )
                .id(pane)
            } else {
                VStack(alignment: .leading, spacing: 12) {
                    Text("No planning agent is running for this idea.")
                        .font(Theme.font(13)).foregroundStyle(Theme.text)
                        .fixedSize(horizontal: false, vertical: true)
                    Button { start(restart: false) } label: {
                        HStack(spacing: 6) {
                            if busy { Spinner(size: 10, color: Theme.onInk) }
                            Text(busy ? "Starting…" : "Start agent")
                        }
                    }
                    .buttonStyle(PageCapsuleStyle(kind: .ink, height: 34, horizontal: 16))
                    .disabled(busy)
                    if let error {
                        Label(error, systemImage: "exclamationmark.triangle").font(Theme.font(12)).foregroundStyle(Theme.warning)
                            .fixedSize(horizontal: false, vertical: true)
                            .motionTransition(Motion.item)
                    }
                }
                .padding(22)
                .motion(Motion.standard, value: busy)
                .motion(Motion.standard, value: error)
                .motionTransition(Motion.pageSwap)
                Spacer()
            }
        }
        .background(Theme.page)
        // The agent starting (or stopping) swaps "Start agent" for its chat.
        .motion(Motion.page, value: idea.agentPaneId)
    }

    /// The word beside "Planning agent": "starting…" while it starts, "needs you" when it is stuck on a prompt,
    /// "working" while a step runs, "idle" when it is up and quiet, "not running" without a pane.
    static func stateWord(_ idea: Idea, busy: Bool) -> String {
        if busy { return "starting…" }
        guard idea.agentPaneId != nil else { return "not running" }
        if idea.needsYou != nil { return "needs you" }
        return IdeaProgressSummary.isWorking(idea) ? "working" : "idle"
    }

    private func start(restart: Bool) {
        guard !busy else { return }
        busy = true
        error = nil
        Task {
            error = await store.startIdeaAgent(idea, restart: restart)
            busy = false
        }
    }
}

// MARK: - File viewer

/// An idea file to show: its same-origin `/api/ideas/:id/files/…` URL.
struct IdeaFileRef: Identifiable, Hashable {
    var ideaId: String
    var url: String
    var name: String?
    var id: String { url }
    var title: String { name ?? (url as NSString).lastPathComponent.removingPercentEncoding ?? url }
    var isMarkdown: Bool { ["md", "markdown"].contains((url as NSString).pathExtension.lowercased()) }
}

/// The in-app viewer for an idea's Markdown doc (PRD, flows) or image (a mockup), fetched through the server.
struct IdeaFileSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    var ref: IdeaFileRef
    @State private var text: String?
    @State private var image: NSImage?
    @State private var error: String?

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text(ref.title).font(Theme.font(16, .bold)).tracking(-0.3).foregroundStyle(Theme.textStrong).lineLimit(1)
                Spacer()
                Button("Done") { dismiss() }.buttonStyle(PageCapsuleStyle(kind: .ink)).keyboardShortcut(.cancelAction)
            }
            .padding(.horizontal, 22).padding(.vertical, 12)
            .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }

            ScrollView {
                Group {
                    if let error {
                        Label(error, systemImage: "exclamationmark.triangle").font(Theme.font(12.5)).foregroundStyle(Theme.warning)
                            .motionTransition(.opacity)
                    } else if let image {
                        Image(nsImage: image).resizable().aspectRatio(contentMode: .fit).frame(maxWidth: .infinity)
                            .motionTransition(.opacity)
                    } else if let text {
                        IdeaMarkdownDoc(text: text).motionTransition(.opacity)
                    } else {
                        Spinner(size: 14, color: Theme.text).frame(maxWidth: .infinity).motionTransition(.opacity)
                    }
                }
                .padding(24)
                .frame(maxWidth: .infinity, alignment: .leading)
                // Loading → loaded (or failed): the content fades in.
                .motion(Motion.standard, value: [text != nil, image != nil, error != nil])
            }
        }
        .frame(minWidth: 680, idealWidth: 860, minHeight: 480, idealHeight: 720)
        .background(Theme.sheet)
        .appAppearance()
        .task(id: ref.url) {
            do {
                let data = try await store.api.logo(ref.url)
                if ref.isMarkdown { text = String(decoding: data, as: UTF8.self) } else if let i = NSImage(data: data) { image = i } else { error = "Not an image." }
            } catch {
                self.error = AddWorkspaceSheet.message(error)
            }
        }
    }
}

/// A Markdown document, block by block: headings, list items and paragraphs, each with inline markdown (`MarkdownText`).
struct IdeaMarkdownDoc: View {
    var text: String

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(Self.blocks(text).enumerated()), id: \.offset) { _, block in
                switch block {
                case .heading(let level, let s):
                    Text(s).font(Theme.font(level <= 1 ? 20 : level == 2 ? 16 : 14, .semibold)).foregroundStyle(Theme.textStrong)
                        .padding(.top, level <= 2 ? 8 : 4)
                case .code(let s):
                    Text(s).font(Theme.mono(12)).foregroundStyle(Theme.textStrong).textSelection(.enabled)
                        .padding(10).frame(maxWidth: .infinity, alignment: .leading)
                        .background(RoundedRectangle(cornerRadius: Theme.radiusSm).fill(Theme.ink2))
                case .paragraph(let s):
                    MarkdownText(text: s, size: 13.5, color: Theme.textStrong)
                }
            }
        }
    }

    enum Block: Hashable {
        case heading(Int, String)
        case paragraph(String)
        case code(String)
    }

    /// Splits Markdown into blocks: `#` headings, fenced code, and paragraphs (a list stays one paragraph, line by line).
    static func blocks(_ text: String) -> [Block] {
        var out: [Block] = []
        var para: [String] = []
        var code: [String]?
        func flush() {
            let s = para.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
            if !s.isEmpty { out.append(.paragraph(s)) }
            para = []
        }
        for line in text.components(separatedBy: "\n") {
            if line.hasPrefix("```") {
                if let c = code { out.append(.code(c.joined(separator: "\n"))); code = nil } else { flush(); code = [] }
                continue
            }
            if code != nil { code?.append(line); continue }
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.isEmpty { flush(); continue }
            if trimmed.hasPrefix("#") {
                let level = trimmed.prefix { $0 == "#" }.count
                let title = trimmed.dropFirst(level).trimmingCharacters(in: .whitespaces)
                if level <= 6, !title.isEmpty { flush(); out.append(.heading(level, title)); continue }
            }
            para.append(line)
        }
        if let c = code { out.append(.code(c.joined(separator: "\n"))) }
        flush()
        return out
    }
}
