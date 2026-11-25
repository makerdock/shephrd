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
    }

    static let chatWidth: CGFloat = 440

    /// The left column: title, checklist, branding, mockups, estimate.
    private var details: some View {
        VStack(alignment: .leading, spacing: 28) {
            IdeaTitleBlock(idea: idea)
            // This idea's open approval cards (#90), answered in place: above the checklist they gate.
            IdeaCardsBlock(idea: idea)
            IdeaChecklist(idea: idea, open: open, openPreview: { viewingFile = IdeaFileRef(ideaId: idea.id, url: $0) })
            if !idea.brandOptions.isEmpty { IdeaBrandOptions(idea: idea) }
            // The landing page's screenshots (desktop and phone), from its Landing page step.
            let shots = idea.items.first { $0.id == .landing }?.media ?? []
            if !shots.isEmpty { IdeaLandingShots(urls: shots, open: { viewingFile = IdeaFileRef(ideaId: idea.id, url: $0) }) }
            let mockups = idea.items.first { $0.id == .screens }?.media ?? []
            if !mockups.isEmpty { IdeaMockups(urls: mockups, open: { viewingFile = IdeaFileRef(ideaId: idea.id, url: $0) }) }
            if let e = idea.estimate { IdeaEstimateView(estimate: e) }
        }
        .padding(.horizontal, 32)
        .padding(.vertical, 26)
        .frame(maxWidth: 820, alignment: .leading)
        .frame(maxWidth: .infinity, alignment: .leading)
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
            HStack(spacing: 6) {
                Text("Ideas").font(Theme.font(13)).foregroundStyle(Theme.text)
                Image(systemName: "chevron.right").font(.system(size: 9, weight: .semibold)).foregroundStyle(Theme.iconFaint)
                Text(idea.name).font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong).lineLimit(1)
            }
            .padding(.bottom, 12)
            if snapshot { Spacer() } else { WindowDragArea().frame(maxWidth: .infinity, maxHeight: .infinity) }
        }
        .padding(.leading, 16)
        .padding(.trailing, 12)
        .frame(height: Theme.tabStripHeight, alignment: .bottom)
        .background(Theme.canvas)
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

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            // The name and, on the right, progress and Graduate: the same title line as the Session and Workspace
            // headers (`ProjectHeaderTitleLine`). Graduate folds to an icon before the name is squeezed: the name on one
            // line, else at least `ProjectHeader.titleMinWidth` for a long name, else the icon. Regression: a plain
            // HStack broke the name mid-word ("Strea/mer") and wrapped "Graduate" one letter per line in a narrow window.
            ViewThatFits(in: .horizontal) {
                titleLine(titleMinWidth: nil, compact: false)
                titleLine(titleMinWidth: ProjectHeader.titleMinWidth, compact: false)
                titleLine(titleMinWidth: 0, compact: true)
            }
            if !idea.pitch.isEmpty {
                Text(idea.pitch).font(Theme.font(14.5)).foregroundStyle(Theme.text).lineSpacing(4)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            }
            // The folder and state, then the actions; on a narrow page the actions get their own line rather than
            // wrapping a word per line.
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 10) {
                    metaLine
                    Text("·").foregroundStyle(Theme.textFaint)
                    actions
                }
                VStack(alignment: .leading, spacing: 6) {
                    metaLine
                    actions
                }
            }
            .buttonStyle(.plain)
            .font(Theme.font(12, .medium))
            .foregroundStyle(Theme.text)
        }
        .sheet(item: $renaming) { start in RenameIdeaSheet(idea: idea, suggestOnAppear: start == .suggest) }
    }

    /// The idea's folder, "Graduated → Workspace", and why it is archived.
    private var metaLine: some View {
        HStack(spacing: 10) {
            if let root = idea.root { FileLink(path: root, size: 11.5) }
            if let g = idea.graduatedTo {
                Text("·").foregroundStyle(Theme.textFaint)
                Button {
                    if let ws = g.workspaceId { store.select(workspace: ws) }
                } label: {
                    Text("Graduated → Workspace").font(Theme.font(12, .medium)).foregroundStyle(Theme.ok)
                }
                .buttonStyle(.plain)
                .disabled(g.workspaceId == nil)
                .help(g.root)
            }
            if let detail = idea.archiveDetail {
                Text("·").foregroundStyle(Theme.textFaint)
                Text(detail).font(Theme.font(12, .medium)).foregroundStyle(Theme.textFaint)
            }
        }
    }

    /// Rename and "Suggest a name" (not once it graduated: it is a Workspace then), and Archive.
    private var actions: some View {
        HStack(spacing: 10) {
            if idea.graduatedTo == nil {
                Button("Rename") { renaming = .rename }
                    .help("Change the idea's name. Its folder stays as it is.")
                Button("Suggest a name", systemImage: "sparkles") { renaming = .suggest }
                    .labelStyle(.titleAndIcon)
                    .help("Ask AI for a short name from the idea's description, then keep or edit it")
                Text("·").foregroundStyle(Theme.textFaint)
            }
            IdeaArchiveButton(idea: idea)
                .labelStyle(.titleOnly)
        }
        .lineLimit(1)
        .fixedSize()
    }

    private func titleLine(titleMinWidth: CGFloat?, compact: Bool) -> some View {
        ProjectHeaderTitleLine(title: idea.name, help: idea.name, titleMinWidth: titleMinWidth) {
            HStack(spacing: 10) {
                IdeaProgressRing(idea: idea, size: 14)
                Text("\(IdeaProgressSummary.label(idea)) ready").font(Theme.font(12.5)).foregroundStyle(Theme.text).monospacedDigit()
                // MARK: Graduate slot (#82)
                // #82 puts the "Graduate" button here (it turns the idea into a Workspace once every item is done).
                IdeaGraduateSlot(idea: idea, compact: compact)
            }
            .frame(minHeight: 30)
            .fixedSize()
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
            Button { confirming = true } label: {
                Label(idea.graduatedTo == nil ? "Graduate" : "Finish graduating", systemImage: "graduationcap")
            }
            .labelStyle(ActionLabelStyle(compact: compact))
            .buttonStyle(PrimaryButtonStyle())
            .disabled(!ready)
            .opacity(ready ? 1 : 0.45)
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
                Text("Graduate \(idea.name)").font(Theme.font(17, .semibold)).foregroundStyle(Theme.textStrong)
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
                Button("Cancel") { dismiss() }.buttonStyle(QuietButtonStyle()).keyboardShortcut(.cancelAction)
                Button { graduate() } label: {
                    HStack(spacing: 6) {
                        if busy { ProgressView().controlSize(.mini) }
                        Text(busy ? "Graduating…" : "Graduate")
                    }
                }
                .buttonStyle(PrimaryButtonStyle())
                .keyboardShortcut(.defaultAction)
                .disabled(busy || preview?.ready != true)
            }
        }
        .padding(24)
        .frame(width: 480)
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

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Checklist").font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
            VStack(spacing: 0) {
                ForEach(Array(idea.items.enumerated()), id: \.offset) { i, item in
                    if i > 0 { Rectangle().fill(Theme.line).frame(height: 1) }
                    IdeaChecklistRow(item: item, ideaId: idea.id, derivedBrand: idea.items.contains { $0.id == .landing }, mockupsRunning: idea.items.contains { $0.id == .screens && $0.progress != nil && ($0.progress?.done ?? 0) < ($0.progress?.total ?? 0) }, open: { open(item, $0) }, openPreview: openPreview)
                }
            }
            .background(RoundedRectangle(cornerRadius: Theme.radiusLg).fill(Theme.canvas))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusLg).strokeBorder(Theme.line))
        }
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
    @State private var busy = false

    /// The server sets `needsYou` only while the item's agent is stuck, including an approved Screens item whose
    /// mockups' Codex tab is stuck, so it is not gated on `.working`.
    private var stuck: Bool { item.needsYou == true }

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            IdeaItemStatusIcon(status: item.status, needsYou: stuck).padding(.top, 1)
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 8) {
                    Text(item.label).font(Theme.font(13.5, .medium)).foregroundStyle(Theme.textStrong)
                    // Its agent is stuck on a terminal prompt: "Needs you", not "Working" (the card above answers it).
                    Text(stuck ? "Needs you" : Self.statusLabel(item.status)).font(Theme.font(11.5))
                        .foregroundStyle(stuck ? Theme.warning : Self.statusColor(item.status))
                }
                if stuck {
                    Text("Its agent is stuck on a prompt in its terminal. Answer it on the card above.")
                        .font(Theme.font(12.5)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
                } else if let detail = item.detail, !detail.isEmpty {
                    Text(detail).font(Theme.font(12.5)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
                }
                if let p = item.progress {
                    HStack(spacing: 8) {
                        ThinProgress(value: p.total > 0 ? Double(p.done) / Double(p.total) : 0, fill: Theme.accent, width: 120)
                        Text(IdeaProgressSummary.itemProgress(item) ?? "").font(Theme.font(11.5)).foregroundStyle(Theme.text).monospacedDigit()
                    }
                }
                let docs = item.files.filter(Self.isViewable)
                let canRerun = ideaId != nil && (item.status == .done || item.status == .failed)
                if !docs.isEmpty || item.artifactId != nil || canRerun {
                    FlowRow(spacing: 6) {
                        if item.artifactId != nil {
                            Button { open(nil) } label: { Label("Open", systemImage: "macwindow") }
                                .buttonStyle(QuietButtonStyle(size: 11.5, horizontal: 8, vertical: 3))
                        }
                        ForEach(docs, id: \.self) { f in
                            Button { open(f) } label: { Label((f as NSString).lastPathComponent, systemImage: Self.icon(f)) }
                                .buttonStyle(QuietButtonStyle(size: 11.5, horizontal: 8, vertical: 3))
                                .help(f)
                        }
                        // Review is optional: every step ran on its own, and any of them can run again.
                        if canRerun {
                            Button { act(item.status == .failed ? "retry" : "rerun", done: "Re-running \(item.label)") } label: {
                                Label(item.status == .failed ? "Retry" : "Re-run", systemImage: "arrow.clockwise")
                            }
                            .buttonStyle(QuietButtonStyle(size: 11.5, horizontal: 8, vertical: 3))
                            .disabled(busy)
                            .help(Self.rerunHelp(item, derivedBrand: derivedBrand))
                        }
                        if ideaId != nil, item.id == .screens, item.status == .done, !mockupsRunning {
                            Button { act("mockups", done: "Drawing the screen mockups") } label: { Label("Draw mockups", systemImage: "photo.on.rectangle") }
                                .buttonStyle(QuietButtonStyle(size: 11.5, horizontal: 8, vertical: 3))
                                .disabled(busy)
                                .help("Codex draws one mockup per screen")
                        }
                    }
                }
            }
            Spacer(minLength: 0)
            // The step's visual proof: its diagram, summary card, screenshot or logo.
            if let url = item.preview {
                IdeaPreviewThumb(url: url, label: item.label) { openPreview(url) }
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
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
    var body: some View {
        Group {
            if needsYou {
                Image(systemName: "exclamationmark.bubble.fill").foregroundStyle(Theme.warning)
                    .accessibilityLabel("Needs you")
            } else {
            switch status {
            case .done: Image(systemName: "checkmark.circle.fill").foregroundStyle(Theme.ok)
            case .working: Spinner(size: 13)
            case .review: Image(systemName: "eye.circle.fill").foregroundStyle(Theme.warning)
            case .failed: Image(systemName: "exclamationmark.circle.fill").foregroundStyle(Theme.destructive)
            case .todo, .unknown: Image(systemName: "circle").foregroundStyle(Theme.iconFaint)
            }
            }
        }
        .font(.system(size: 14))
        .frame(width: 16, height: 16)
    }
}

// MARK: - Brand, mockups, estimate

struct IdeaBrandOptions: View {
    var idea: Idea

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Logo & branding").font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 170, maximum: 240), spacing: 12, alignment: .top)], alignment: .leading, spacing: 12) {
                ForEach(idea.brandOptions) { option in
                    IdeaBrandCard(option: option, chosen: idea.brandChoice == option.n,
                                  ideaId: idea.items.contains { $0.id == .brand && $0.status == .done } ? idea.id : nil)
                }
            }
        }
    }
}

struct IdeaBrandCard: View {
    @Environment(AppStore.self) private var store
    var option: IdeaBrandOption
    var chosen: Bool
    /// Set once the brand step is done: a card that isn't the chosen one offers "Use this" (the recommended option was
    /// applied on its own; you can switch).
    var ideaId: String? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ZStack {
                RoundedRectangle(cornerRadius: Theme.radiusMd).fill(Theme.ink1)
                if let url = option.logoUrl, let image = store.ideaImage(url) {
                    Image(nsImage: image).resizable().aspectRatio(contentMode: .fit).padding(10)
                } else {
                    Text("\(option.n)").font(Theme.font(22, .semibold)).foregroundStyle(Theme.iconFaint)
                }
            }
            .frame(height: 120)
            HStack(spacing: 6) {
                Text(option.name).font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong).lineLimit(1)
                Spacer(minLength: 0)
                if chosen {
                    Label("Chosen", systemImage: "checkmark").font(Theme.font(11, .semibold)).foregroundStyle(Theme.ok)
                } else if let ideaId {
                    Button("Use this") {
                        Task { await store.ideaStep(ideaId, item: .brand, choice: String(option.n), done: "Switched the brand to \(option.name)") }
                    }
                    .buttonStyle(QuietButtonStyle(size: 11, horizontal: 6, vertical: 2))
                }
            }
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
        .padding(10)
        .background(RoundedRectangle(cornerRadius: Theme.radiusLg).fill(Theme.canvas))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusLg).strokeBorder(chosen ? Theme.ok : Theme.line, lineWidth: chosen ? 1.5 : 1))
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
        VStack(alignment: .leading, spacing: 10) {
            Text("Screens").font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 150, maximum: 220), spacing: 12, alignment: .top)], alignment: .leading, spacing: 12) {
                ForEach(urls, id: \.self) { url in
                    let image = store.ideaImage(url)
                    Button { open(url) } label: {
                        ZStack {
                            RoundedRectangle(cornerRadius: Theme.radiusMd).fill(Theme.ink1)
                            if let image {
                                Image(nsImage: image).resizable().aspectRatio(contentMode: .fit)
                            } else {
                                Image(systemName: "photo").font(.system(size: 18)).foregroundStyle(Theme.iconFaint)
                            }
                        }
                        // Each mockup at its own aspect ratio (#96: phone portrait 2:3, desktop landscape 3:2).
                        .aspectRatio(Self.ratio(image), contentMode: .fit)
                        .clipShape(RoundedRectangle(cornerRadius: Theme.radiusMd))
                        .overlay(RoundedRectangle(cornerRadius: Theme.radiusMd).strokeBorder(Theme.line))
                    }
                    .buttonStyle(.plain)
                    .help((url as NSString).lastPathComponent)
                }
            }
        }
    }
}

struct IdeaEstimateView: View {
    var estimate: IdeaEstimate

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Estimate").font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
            Text(Self.summary(estimate)).font(Theme.font(13)).foregroundStyle(Theme.text)
                .fixedSize(horizontal: false, vertical: true)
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
            HStack(spacing: 8) {
                BotIcon(size: 13, color: Theme.icon)
                Text("Planning agent").font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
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
            .padding(.horizontal, 20)
            .padding(.top, 18)
            .padding(.bottom, 4)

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
                            if busy { ProgressView().controlSize(.mini) }
                            Text(busy ? "Starting…" : "Start agent")
                        }
                    }
                    .buttonStyle(PrimaryButtonStyle())
                    .disabled(busy)
                    if let error {
                        Label(error, systemImage: "exclamationmark.triangle").font(Theme.font(12)).foregroundStyle(Theme.warning)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .padding(20)
                Spacer()
            }
        }
        .background(Theme.surface)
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
                Text(ref.title).font(Theme.font(14, .semibold)).foregroundStyle(Theme.textStrong).lineLimit(1)
                Spacer()
                Button("Done") { dismiss() }.keyboardShortcut(.cancelAction)
            }
            .padding(.horizontal, 20).padding(.vertical, 12)
            .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }

            ScrollView {
                Group {
                    if let error {
                        Label(error, systemImage: "exclamationmark.triangle").font(Theme.font(12.5)).foregroundStyle(Theme.warning)
                    } else if let image {
                        Image(nsImage: image).resizable().aspectRatio(contentMode: .fit).frame(maxWidth: .infinity)
                    } else if let text {
                        IdeaMarkdownDoc(text: text)
                    } else {
                        ProgressView().controlSize(.small).frame(maxWidth: .infinity)
                    }
                }
                .padding(24)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .frame(minWidth: 680, idealWidth: 860, minHeight: 480, idealHeight: 720)
        .background(Theme.surface)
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
