import SwiftUI

// One idea on the phone (pushed from `IdeasList`, `OverviewRoute.idea`): its pitch and progress, the planning agent
// (its chat in a sheet: the same `ChatView` as a Session's, `ChatTarget.idea`), the checklist (Research → PRD → flows → screens → Landing page → Brand & design system; an older idea's four) with status,
// the files each item made (Markdown opens in `IdeaFileView`, an artifact in the in-app viewer), mockups and logos as
// thumbnails that open the full-screen viewer (`CardMediaView` / `ChatMediaViewer`, the chat's own image views), the branding directions and the estimate.
// Live: the page reads `MobileStore.ideas`, which the SSE `ideas` event replaces.

struct IdeaPage: View {
    @Environment(MobileStore.self) private var store
    let ideaId: String
    @State private var chatting = false
    @State private var starting = false
    @State private var startError: String?
    @State private var file: IdeaFileLink?
    @State private var graduation: GraduateIdeaPreview?
    @State private var confirmingGraduation = false
    @State private var graduating = false
    @State private var graduateNote: String?
    @State private var renaming: IdeaRenameStart?

    var body: some View {
        Group {
            if let idea = store.idea(ideaId), idea.isNote {
                // A note idea (#96): no folder, checklist or agent yet.
                IdeaNotePage(idea: idea)
            } else if let idea = store.idea(ideaId) {
                ScrollView {
                    VStack(alignment: .leading, spacing: 22) {
                        header(idea)
                        cards(idea)
                        agent(idea)
                        checklist(idea)
                        if !idea.brandOptions.isEmpty { branding(idea) }
                        if let e = idea.estimate { estimate(e) }
                        graduateSlot(idea)
                    }
                    .padding(.horizontal, Theme.Space.margin)
                    .padding(.vertical, 12)
                    // The checklist ticking over, a card arriving or being answered, the logos landing, the
                    // estimate and the Graduate slot changing: all through `Motion`.
                    .motion(value: idea.items.map { "\($0.id):\($0.status)" })
                    .motion(value: store.ideaCards(for: idea.id).map(\.id))
                    .motion(value: idea.brandOptions.count)
                    .motion(value: idea.agentPaneId != nil)
                    .motion(value: idea.graduatedTo != nil)
                    .motion(value: startError)
                    .motion(value: graduateNote)
                }
                .refreshable { await store.loadIdeas() }
                .motionTransition(Motion.pageSwap)
            } else if store.ideas == nil {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity).motionTransition(Motion.pageSwap)
            } else {
                ContentUnavailableView("Idea gone", systemImage: "questionmark.circle",
                                       description: Text("Its folder or IDEA.md is no longer in the ideas folder on your Mac."))
            }
        }
        .motion(value: store.ideas == nil)
        .background(Theme.bg)
        .navigationTitle(store.idea(ideaId)?.name ?? "Idea")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.visible, for: .navigationBar)
        .toolbar {
            if let idea = store.idea(ideaId) {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu("More", systemImage: "ellipsis.circle") {
                        if idea.graduatedTo == nil {
                            Button("Rename…", systemImage: "pencil") { renaming = IdeaRenameStart(idea: idea) }
                            Button("Suggest a name", systemImage: "sparkles") { renaming = IdeaRenameStart(idea: idea, suggest: true) }
                        }
                        IdeaArchiveButton(idea: idea)
                    }
                }
            }
        }
        .navigationDestination(item: $file) { f in IdeaFileView(link: f) }
        .sheet(item: $renaming) { start in RenameIdeaSheet(idea: start.idea, suggestOnAppear: start.suggest) }
        // The chat in a sheet: it gets the keyboard's own avoidance there (the pager's pages don't, ProjectsView.swift).
        .sheet(isPresented: $chatting) {
            NavigationStack {
                ChatView(workspaceId: ChatTarget.ideaUploads(ideaId), target: .idea(ideaId),
                         agentName: "the planning agent", placeholder: "Message the planning agent")
                    .navigationTitle(store.idea(ideaId)?.name ?? "Planning agent")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .topBarTrailing) { Button("Done") { chatting = false } }
                    }
            }
            .presentationDragIndicator(.visible)
        }
    }

    // MARK: Header

    private func header(_ idea: Idea) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            // Aqua: the idea's name set large and tight, as on the Mac's idea page.
            PageTitle(idea.name, size: 34)
            HStack(spacing: 8) {
                ProgressMeter(done: idea.done, total: idea.checklistTotal)
                if idea.graduatedTo != nil {
                    Text("Graduated").font(Theme.text(.caption, .semibold)).foregroundStyle(Theme.done)
                        .padding(.horizontal, 8).padding(.vertical, 3)
                        .background(Theme.done.opacity(0.15), in: Capsule())
                }
                Spacer()
            }
            if !idea.pitch.isEmpty {
                Text(idea.pitch).font(Theme.text(.body)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
            }
            if let root = idea.root {
                Text(root).font(.caption.monospaced()).foregroundStyle(Theme.text3).lineLimit(1).truncationMode(.head)
            }
        }
    }

    // MARK: Idea cards (#90)

    /// This idea's open approval cards, answered right here (the Needs-you card, `AttentionCard`, without Open idea).
    @ViewBuilder private func cards(_ idea: Idea) -> some View {
        let cards = store.ideaCards(for: idea.id)
        if !cards.isEmpty {
            // Aqua: they wait on you, so they sit on the aqua field (`NeedsField`, Inbox.swift), edge to edge.
            NeedsField(count: cards.count, compact: true) {
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(Array(cards.enumerated()), id: \.element.id) { i, card in
                        AttentionCard(item: card, index: i, count: cards.count, onOpen: {}, onReply: {}, onIdeaPage: true)
                            .motionTransition(Motion.item)
                    }
                }
            }
            .padding(.horizontal, -Theme.Space.margin)
            .motionTransition(Motion.item)
        }
    }

    // MARK: Planning agent

    @ViewBuilder private func agent(_ idea: Idea) -> some View {
        let error = startError ?? store.ideaAgentErrors[idea.id]
        VStack(alignment: .leading, spacing: 10) {
            SectionHeader(title: "Planning agent")
            VStack(alignment: .leading, spacing: 10) {
                if idea.agentPaneId != nil {
                    Button { chatting = true } label: {
                        Label("Chat with the planning agent", systemImage: "bubble.left.and.bubble.right")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(PrimaryButtonStyle())
                    Button { start(idea, restart: true) } label: {
                        Label(starting ? "Restarting…" : "Restart it", systemImage: "arrow.clockwise")
                            .font(Theme.text(.footnote, .semibold))
                    }
                    .tint(Theme.text2)
                    .disabled(starting)
                } else {
                    Text("Not running. Start it to pick the idea up from its files.")
                        .font(Theme.text(.subheadline)).foregroundStyle(Theme.text2)
                    Button { start(idea, restart: false) } label: {
                        HStack(spacing: 8) {
                            if starting { ProgressView().controlSize(.small) }
                            Text(starting ? "Starting…" : "Start the planning agent")
                        }
                        .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(PrimaryButtonStyle())
                    .disabled(starting)
                }
                if let error {
                    Label(error, systemImage: "exclamationmark.triangle").font(Theme.text(.footnote)).foregroundStyle(Theme.destructive)
                        .motionTransition(Motion.item)
                }
            }
            .padding(14)
            .card(radius: Theme.Radius.card)
            .motion(Motion.quick, value: starting)
        }
    }

    private func start(_ idea: Idea, restart: Bool) {
        starting = true
        startError = nil
        Task {
            startError = await store.startIdeaAgent(idea.id, restart: restart)
            starting = false
            if startError == nil, !restart { chatting = true }
        }
    }

    // MARK: Checklist

    private func checklist(_ idea: Idea) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            SectionHeader(title: "Checklist", count: nil)
            VStack(spacing: 0) {
                ForEach(idea.items) { item in
                    IdeaItemRow(idea: idea, item: item) { file = $0 }
                    if item.id != idea.items.last?.id { Rectangle().fill(Theme.line).frame(height: Theme.hairline).padding(.leading, 44) }
                }
            }
            .card(radius: Theme.Radius.card)
        }
    }

    // MARK: Branding

    private func branding(_ idea: Idea) -> some View {
        let logos = idea.brandOptions.compactMap { o in o.logoUrl.map { AttentionMedia(kind: "image", url: $0, caption: "\(o.n). \(o.name)") } }
        return VStack(alignment: .leading, spacing: 10) {
            SectionHeader(title: "Logo & branding", count: idea.brandOptions.count)
            VStack(spacing: 10) {
                ForEach(idea.brandOptions) { o in
                    IdeaBrandRow(option: o, chosen: idea.brandChoice == o.n, logos: logos)
                }
            }
        }
    }

    // MARK: Estimate

    private func estimate(_ e: IdeaEstimate) -> some View {
        let minutes = Int((Double(e.images) * e.secondsPerImage / 60).rounded(.up))
        let cost = e.billing == "api-key"
            ? "about $\(String(format: "%.2f", Double(e.images) * e.usdPerImageApi)) on the API key"
            : "on your ChatGPT plan"
        return VStack(alignment: .leading, spacing: 10) {
            SectionHeader(title: "Estimate")
            VStack(alignment: .leading, spacing: 4) {
                Text("\(e.logos) \(e.logos == 1 ? "logo" : "logos") · \(e.screens) \(e.screens == 1 ? "screen" : "screens") · \(e.images) \(e.images == 1 ? "image" : "images")")
                    .font(Theme.text(.subheadline, .semibold)).foregroundStyle(Theme.text)
                Text("About \(minutes) min of image generation, \(cost).")
                    .font(Theme.text(.footnote)).foregroundStyle(Theme.text2)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(14)
            .card(radius: Theme.Radius.card)
        }
        .motionTransition(Motion.item)
    }

    // MARK: Graduate slot (#82)

    /// GRADUATE SLOT (#82): Ideas 5/5 puts the Graduate action (turn a finished idea, every item done, into a repo and a Workspace) here, below
    /// the estimate. Enabled once every item is done: it asks the Mac where the folder would move (`GET /api/ideas/:id/graduate`), confirms
    /// with that path, then graduates. Once graduated it says where it went (the Workspace is in the Projects list).
    @ViewBuilder private func graduateSlot(_ idea: Idea) -> some View {
        let ready = idea.isFinished
        VStack(alignment: .leading, spacing: 10) {
            SectionHeader(title: "Graduate")
            VStack(alignment: .leading, spacing: 10) {
                if let g = idea.graduatedTo, g.workspaceId != nil {
                    Label("Now a Workspace", systemImage: "checkmark.seal.fill").font(Theme.text(.subheadline, .semibold)).foregroundStyle(Theme.done)
                    Text(g.root).font(.caption.monospaced()).foregroundStyle(Theme.text3).lineLimit(2).truncationMode(.head)
                } else {
                    Text(ready
                         ? "Make it a Workspace: its folder moves out of the ideas folder into its own repo folder, everything is committed, and its Workspace agent gets its research, PRD, flows, screens, landing page and brand. A GitHub repo waits on your OK."
                         : "Graduates once every item is done (\(idea.done)/\(idea.checklistTotal)).")
                        .font(Theme.text(.subheadline)).foregroundStyle(Theme.text2).fixedSize(horizontal: false, vertical: true)
                    Button { askToGraduate(idea) } label: {
                        HStack(spacing: 8) {
                            if graduating { ProgressView().controlSize(.small) }
                            Text(graduating ? "Graduating…" : idea.graduatedTo == nil ? "Graduate to a Workspace" : "Finish graduating")
                        }
                        .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(PrimaryButtonStyle())
                    .disabled(!ready || graduating)
                    .opacity(ready ? 1 : 0.5)
                }
                if let graduateNote {
                    Label(graduateNote, systemImage: "exclamationmark.triangle").font(Theme.text(.footnote)).foregroundStyle(Theme.destructive)
                        .fixedSize(horizontal: false, vertical: true)
                        .motionTransition(Motion.item)
                }
            }
            .padding(14)
            .card(radius: Theme.Radius.card)
            .motion(Motion.quick, value: graduating)
        }
        .confirmationDialog("Graduate \(idea.name)?", isPresented: $confirmingGraduation, titleVisibility: .visible, presenting: graduation) { _ in
            Button("Graduate") { graduate(idea) }
            Button("Cancel", role: .cancel) {}
        } message: { p in
            Text("Moves to \(p.destination)")
        }
    }

    private func askToGraduate(_ idea: Idea) {
        graduateNote = nil
        graduating = true
        Task {
            let r = await store.graduatePreview(idea.id)
            if let p = r.preview, p.ready {
                graduation = p
                confirmingGraduation = true
            } else {
                graduateNote = r.error ?? r.preview?.reason ?? "It can't graduate yet."
            }
            graduating = false
        }
    }

    private func graduate(_ idea: Idea) {
        graduating = true
        Task {
            graduateNote = await store.graduateIdea(idea.id)
            graduating = false
        }
    }
}

/// One checklist item: status, label, what it's doing, its files and artifact, and its images.
struct IdeaItemRow: View {
    @Environment(MobileStore.self) private var store
    let idea: Idea
    let item: IdeaItem
    var openFile: (IdeaFileLink) -> Void

    var body: some View {
        HStack(alignment: .top, spacing: Theme.Space.m) {
            Image(systemName: item.symbol)
                .font(Theme.font(18, .semibold))
                .foregroundStyle(item.color)
                .frame(width: 20)
            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    Text(item.label).font(Theme.text(.body, .semibold)).foregroundStyle(Theme.text)
                    Spacer()
                    Text(item.phrase).font(Theme.text(.caption, .semibold)).foregroundStyle(item.color)
                }
                if item.stuck {
                    Text("Its agent is stuck on a prompt in its terminal. Answer it on the card above.")
                        .font(Theme.text(.footnote)).foregroundStyle(Theme.text2).fixedSize(horizontal: false, vertical: true)
                } else if let detail = item.detail, !detail.isEmpty {
                    Text(detail).font(Theme.text(.footnote)).foregroundStyle(Theme.text2).fixedSize(horizontal: false, vertical: true)
                }
                if let p = item.progress {
                    HStack(spacing: 6) {
                        ProgressMeter(done: p.done, total: p.total)
                        if let c = p.current { Text(c).font(Theme.text(.caption)).foregroundStyle(Theme.text2).lineLimit(1) }
                    }
                }
                if let art = item.artifactId {
                    Button { store.openIdeaArtifact(art, title: "\(idea.name): \(item.label)") } label: {
                        Label("Open \(item.label)", systemImage: "doc.richtext")
                    }
                    .buttonStyle(CapsuleButtonStyle())
                }
                ForEach(documents, id: \.self) { f in
                    Button { openFile(IdeaFileLink(ideaId: idea.id, path: f)) } label: {
                        Label(f, systemImage: "doc.text").font(Theme.text(.footnote)).lineLimit(1).truncationMode(.middle)
                    }
                    .tint(Theme.accent)
                }
                if !item.media.isEmpty {
                    CardMediaView(media: item.media.map { AttentionMedia(kind: "image", url: $0, caption: Self.fileName($0)) })
                }
            }
        }
        .padding(.horizontal, Theme.Space.l)
        .padding(.vertical, Theme.Space.m)
    }

    /// The Markdown files it made (images are in `media`); other kinds aren't served (`/ideas/:id/files` 404s them).
    private var documents: [String] {
        item.files.filter { $0.lowercased().hasSuffix(".md") }
    }

    static func fileName(_ url: String) -> String {
        (url.split(separator: "/").last.map(String.init)?.removingPercentEncoding) ?? url
    }
}

/// One branding direction: its logo (tap for full screen, with the others), name, tagline and palette.
struct IdeaBrandRow: View {
    let option: IdeaBrandOption
    let chosen: Bool
    /// Every direction's logo, for the viewer.
    let logos: [AttentionMedia]
    @State private var viewing: ChatMedia?

    var body: some View {
        HStack(alignment: .top, spacing: Theme.Space.m) {
            if let url = option.logoUrl {
                Button { viewing = ChatMedia.card(logos).first { $0.src == url } ?? ChatMedia(src: url, alt: option.name, kind: .image) } label: {
                    IdeaImage(url: url).frame(width: 72, height: 72)
                        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                }
                .buttonStyle(.plain)
                .accessibilityLabel("\(option.name) logo")
            }
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Text("\(option.n). \(option.name)").font(Theme.text(.subheadline, .semibold)).foregroundStyle(Theme.text)
                    if chosen {
                        Label("Chosen", systemImage: "checkmark").font(Theme.text(.caption2, .semibold)).foregroundStyle(Theme.done)
                    }
                }
                if !option.tagline.isEmpty {
                    Text(option.tagline).font(Theme.text(.footnote)).foregroundStyle(Theme.text2).fixedSize(horizontal: false, vertical: true)
                }
                if !option.palette.isEmpty {
                    HStack(spacing: 4) {
                        ForEach(option.palette, id: \.self) { c in
                            RoundedRectangle(cornerRadius: 4, style: .continuous)
                                .fill(Color(hex: c.hex) ?? Theme.surface3)
                                .overlay(RoundedRectangle(cornerRadius: 4, style: .continuous).strokeBorder(Theme.line, lineWidth: Theme.hairline))
                                .frame(width: 20, height: 20)
                                .accessibilityLabel(c.name)
                        }
                    }
                }
            }
            Spacer(minLength: 0)
        }
        .padding(12)
        .card(radius: Theme.Radius.card)
        .overlay {
            if chosen { RoundedRectangle(cornerRadius: Theme.Radius.group, style: .continuous).strokeBorder(Theme.done, lineWidth: 1.5) }
        }
        .fullScreenCover(item: $viewing) { m in
            let all = ChatMedia.card(logos)
            ChatMediaViewer(items: all.contains(m) ? all : [m], selection: m.src)
        }
    }
}

/// An image the Mac serves for an idea (`/api/ideas/:id/files/…`), through the pinned connection and the media cache.
struct IdeaImage: View {
    @Environment(MobileStore.self) private var store
    let url: String
    @State private var image: UIImage?
    @State private var missing = false

    var body: some View {
        ZStack {
            Theme.surface2
            if let image = image ?? PhoneMediaCache.shared.cached(url) {
                Image(uiImage: image).resizable().scaledToFit()
            } else {
                Image(systemName: missing ? "photo.badge.exclamationmark" : "photo").foregroundStyle(Theme.text3)
            }
        }
        .task(id: url) {
            image = await PhoneMediaCache.shared.thumbnail(AttentionMedia(kind: "image", url: url), store: store)
            missing = image == nil
        }
    }
}

/// A Markdown file of an idea to show (`IdeaFileView`).
struct IdeaFileLink: Identifiable, Hashable {
    var ideaId: String
    var path: String
    var id: String { "\(ideaId)/\(path)" }
}

/// A Markdown file the idea's agents wrote (the PRD, the user flows), read from `GET /api/ideas/:id/files/<path>`.
struct IdeaFileView: View {
    @Environment(MobileStore.self) private var store
    let link: IdeaFileLink
    @State private var text: String?
    @State private var failed = false

    var body: some View {
        Group {
            if let text {
                ScrollView {
                    MarkdownText(text: text)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, Theme.Space.margin)
                        .padding(.vertical, 12)
                }
            } else if failed {
                ContentUnavailableView("Couldn't open it", systemImage: "doc.questionmark",
                                       description: Text("It may have been moved or removed on your Mac."))
            } else {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(Theme.bg)
        .navigationTitle(link.path.split(separator: "/").last.map(String.init) ?? link.path)
        .navigationBarTitleDisplayMode(.inline)
        .task(id: link) { await load() }
        .refreshable { await load() }
    }

    private func load() async {
        let url = Idea.fileURL(ideaId: link.ideaId, link.path)
        guard let u = URL(string: url), let data = await store.imageData(u) else { failed = text == nil; return }
        text = String(decoding: data, as: UTF8.self)
        failed = false
    }
}

private extension Color {
    /// `#RRGGBB` (or `RRGGBB`); nil for anything else.
    init?(hex: String) {
        let s = hex.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: "#", with: "")
        guard s.count == 6, let v = UInt32(s, radix: 16) else { return nil }
        self.init(red: Double((v >> 16) & 0xFF) / 255, green: Double((v >> 8) & 0xFF) / 255, blue: Double(v & 0xFF) / 255)
    }
}
