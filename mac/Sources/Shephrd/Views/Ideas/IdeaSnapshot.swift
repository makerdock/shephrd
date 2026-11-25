import AppKit
import SwiftUI

/// Fixture ideas for `--demo` and the off-screen renders: one mid-way (PRD done, flows running, screens in review,
/// brand options with a choice), one just made with no agent running, and one graduated.
@MainActor
enum IdeaFixtures {
    static let reactionId = "streamer-reaction-extension"
    static let reactionPane = "wI:p2"

    static func logoURL(_ n: Int) -> String { APIClient.ideaFilePath(ideaId: reactionId, file: "design/brand/option-\(n)/logo.png") }
    static func screenURL(_ n: Int) -> String { APIClient.ideaFilePath(ideaId: reactionId, file: "design/screens/screen-\(n).png") }

    static var ideas: [Idea] {
        let home = NSHomeDirectory() + "/Documents/code/ideas"
        return [
            idea( reactionId, name: "Streamer Reaction",
                 pitch: "A Chrome extension that drops an AI streamer facecam onto any page and reacts to what you're reading, live.",
                 root: "\(home)/\(reactionId)",
                 items: [
                    item( .prd, label: "PRD", status: .done, files: ["docs/PLAN.md"]),
                    item( .flows, label: "User flows", status: .working, files: ["docs/FLOWS.md"], detail: "Drafting the onboarding and the first reaction",
                             progress: IdeaProgress(done: 2, total: 5, current: "Onboarding"), paneId: "wI:p3"),
                    item( .screens, label: "Screens", status: .review, files: ["docs/SCREENS.md"],
                             media: (1...3).map(screenURL)),
                    item( .brand, label: "Logo & branding", status: .review, files: ["design/brand/BRAND.md"],
                             detail: "Three directions; pick one", media: (1...3).map(logoURL)),
                 ],
                 done: 1, agentPaneId: reactionPane,
                 brandOptions: [
                    brand( 1, name: "Facecam", tagline: "React to anything", logoUrl: logoURL(1),
                                    palette: [IdeaPaletteColor(name: "Ink", hex: "#111113"), IdeaPaletteColor(name: "Signal", hex: "#3B82F6"),
                                              IdeaPaletteColor(name: "Paper", hex: "#F4F4F5")]),
                    brand( 2, name: "Side Eye", tagline: "Your browser has opinions", logoUrl: logoURL(2),
                                    palette: [IdeaPaletteColor(name: "Plum", hex: "#A371F7"), IdeaPaletteColor(name: "Peach", hex: "#FDBA74")]),
                    brand( 3, name: "Hot Take", tagline: "A co-host for every tab", logoUrl: logoURL(3),
                                    palette: [IdeaPaletteColor(name: "Ember", hex: "#F59E0B"), IdeaPaletteColor(name: "Coal", hex: "#26262A")]),
                 ],
                 brandChoice: 2,
                 estimate: IdeaEstimate(logos: 3, screens: 8, images: 11, secondsPerImage: 43, usdPerImageApi: 0.04, billing: "chatgpt-plan"),
                 createdAt: "2026-11-20T10:00:00.000Z", updatedAt: "2026-11-24T09:30:00.000Z"),
            idea( "tiny-ledger", name: "Tiny Ledger",
                 pitch: "Shared expenses for a flat, settled once a month in one tap.",
                 root: "\(home)/tiny-ledger",
                 items: [
                    item( .prd, label: "PRD", status: .todo),
                    item( .flows, label: "User flows", status: .todo),
                    item( .screens, label: "Screens", status: .todo),
                    item( .brand, label: "Logo & branding", status: .todo),
                 ],
                 done: 0, createdAt: "2026-11-24T08:00:00.000Z", updatedAt: "2026-11-24T08:00:00.000Z"),
            idea( "plant-pal", name: "Plant Pal",
                 pitch: "Photo a plant, get a watering schedule that adapts to the weather.",
                 root: "\(home)/plant-pal",
                 items: [IdeaItemId.prd, .flows, .screens, .brand].map { item( $0, label: label($0), status: .done) },
                 done: 4,
                 graduatedTo: IdeaGraduation(workspaceId: "wC", root: NSHomeDirectory() + "/code/plant-pal", at: "2026-11-18T12:00:00.000Z"),
                 createdAt: "2026-11-02T10:00:00.000Z", updatedAt: "2026-11-18T12:00:00.000Z"),
        ]
    }

    // `@DefaultEmpty` lists take the wrapper in the memberwise inits: these build fixtures from plain arrays.
    private static func item(_ id: IdeaItemId, label: String, status: IdeaItemStatus, files: [String] = [], detail: String? = nil,
                             progress: IdeaProgress? = nil, paneId: String? = nil, media: [String] = []) -> IdeaItem {
        IdeaItem(id: id, label: label, status: status, files: DefaultEmpty(wrappedValue: files), detail: detail, progress: progress,
                 paneId: paneId, media: DefaultEmpty(wrappedValue: media))
    }

    private static func brand(_ n: Int, name: String, tagline: String, logoUrl: String?, palette: [IdeaPaletteColor]) -> IdeaBrandOption {
        IdeaBrandOption(n: n, name: name, tagline: tagline, logoUrl: logoUrl, palette: DefaultEmpty(wrappedValue: palette))
    }

    private static func idea(_ id: String, name: String, pitch: String, root: String, items: [IdeaItem], done: Int,
                             agentPaneId: String? = nil, brandOptions: [IdeaBrandOption] = [], brandChoice: Int? = nil,
                             estimate: IdeaEstimate? = nil, graduatedTo: IdeaGraduation? = nil,
                             createdAt: String, updatedAt: String) -> Idea {
        Idea(id: id, name: name, pitch: pitch, root: root, stage: nil, items: DefaultEmpty(wrappedValue: items), done: done, agentPaneId: agentPaneId,
             brandOptions: DefaultEmpty(wrappedValue: brandOptions), brandChoice: brandChoice, estimate: estimate,
             graduatedTo: graduatedTo, createdAt: createdAt, updatedAt: updatedAt)
    }

    static func label(_ id: IdeaItemId) -> String {
        switch id {
        case .prd: return "PRD"
        case .flows: return "User flows"
        case .screens: return "Screens"
        case .brand: return "Logo & branding"
        case .unknown: return "?"
        }
    }

    /// The fixture idea's open cards (#90): the logo pick (3 logos as media, 4 choices + Request changes) and Screens
    /// in review (Approve / Approve + generate mockups / Redirect), as the server's `ideas/pipeline.ts` makes them.
    static func cards() -> [AttentionItem] {
        let now = Date().timeIntervalSince1970 * 1000
        let names = ["Facecam", "Side Eye", "Hot Take"]
        let taglines = ["React to anything", "Your browser has opinions", "A co-host for every tab"]
        var brand = AttentionItem(
            id: "idea:\(reactionId):brand", workspaceId: IdeaCards.scope, kind: .approval, title: "Pick a logo · Streamer Reaction",
            summary: (1...3).map { "\($0). \(names[$0 - 1]) — \(taglines[$0 - 1])" }.joined(separator: "\n"), at: now - 3 * 60_000,
            orchestratorId: nil, paneId: nil, requestId: nil, pr: nil,
            options: (1...3).map { PromptOption(key: String($0), label: "\($0): \(names[$0 - 1])", description: taglines[$0 - 1]) }
                + [PromptOption(key: "reroll", label: "Re-roll", description: "Draw 3 new directions: 3 images · ~3 min · ChatGPT plan quota")],
            actions: ["request-changes"])
        brand.media = (1...3).map { AttentionMedia(kind: "image", url: logoURL($0), caption: "\($0): \(names[$0 - 1])", source: "artifact") }
        brand.ideaId = reactionId
        var screens = AttentionItem(
            id: "idea:\(reactionId):screens", workspaceId: IdeaCards.scope, kind: .approval, title: "Screens ready · Streamer Reaction",
            summary: "8 screens in docs/SCREENS.md: onboarding, the facecam overlay, reactions, settings.", at: now - 12 * 60_000,
            orchestratorId: nil, paneId: nil, requestId: nil, pr: nil,
            options: [PromptOption(key: "approve", label: "Approve", description: "Recommended — checks Screens off"),
                      PromptOption(key: "approve-mockups", label: "Approve + generate mockups", description: "One mockup per screen: 8 images · ~6 min · ChatGPT plan quota"),
                      PromptOption(key: "redirect", label: "Redirect", description: "Send a note back; the agent revises it")],
            actions: ["approve", "request-changes"])
        screens.ideaId = reactionId
        return [brand, screens]
    }

    /// The planning agent's chat on the fixture idea.
    static func chat() -> [ChatMessage] {
        let now = Date().timeIntervalSince1970 * 1000
        return [
            ChatMessage(id: "i1", role: .user, text: "A Chrome extension: an AI streamer facecam in the corner that reacts to whatever page I'm on.", ts: now - 50 * 60_000),
            ChatMessage(id: "i2", role: .assistant, text: "Got it. I wrote the PRD in `docs/PLAN.md`: the facecam overlay, the reaction loop, and what stays on device. Approve it and I'll move to the user flows.", ts: now - 44 * 60_000),
            ChatMessage(id: "i3", role: .user, text: "Approved. Keep it to one persona for v1.", ts: now - 30 * 60_000),
            ChatMessage(id: "i4", role: .assistant, text: "Three logo directions are ready for review, and the screens are drafted. Flows are 2 of 5: I'm on onboarding now.", ts: now - 4 * 60_000),
        ]
    }

    /// Puts the fixtures in a store: the ideas, the chat, and drawn stand-ins for the logos and mockups (keyed by URL in
    /// the shared image cache, so `ideaImage` finds them without a server).
    static func load(into store: AppStore) {
        store.ideas = ideas
        store.transcripts[reactionPane] = chat()
        let colors: [NSColor] = [NSColor(hex: 0x3B82F6), NSColor(hex: 0xA371F7), NSColor(hex: 0xF59E0B)]
        for n in 1...3 {
            store.logoImages[logoURL(n)] = logo(letter: ["F", "S", "H"][n - 1], color: colors[n - 1])
            store.logoImages[screenURL(n)] = screen(color: colors[n - 1])
        }
    }

    private static func logo(letter: String, color: NSColor) -> NSImage {
        NSImage(size: NSSize(width: 256, height: 256), flipped: false) { r in
            color.setFill()
            NSBezierPath(roundedRect: r.insetBy(dx: 28, dy: 28), xRadius: 48, yRadius: 48).fill()
            let attrs: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: 120, weight: .bold), .foregroundColor: NSColor.white]
            let s = NSAttributedString(string: letter, attributes: attrs)
            let size = s.size()
            s.draw(at: NSPoint(x: r.midX - size.width / 2, y: r.midY - size.height / 2))
            return true
        }
    }

    private static func screen(color: NSColor) -> NSImage {
        NSImage(size: NSSize(width: 390, height: 520), flipped: true) { r in
            NSColor(white: 0.12, alpha: 1).setFill()
            NSBezierPath(roundedRect: r, xRadius: 24, yRadius: 24).fill()
            color.withAlphaComponent(0.85).setFill()
            NSBezierPath(roundedRect: NSRect(x: 24, y: 40, width: r.width - 48, height: 180), xRadius: 14, yRadius: 14).fill()
            NSColor(white: 0.3, alpha: 1).setFill()
            for i in 0..<4 {
                NSBezierPath(roundedRect: NSRect(x: 24, y: 250 + CGFloat(i) * 52, width: r.width - 48 - CGFloat(i % 2) * 80, height: 30),
                             xRadius: 8, yRadius: 8).fill()
            }
            return true
        }
    }
}

private extension NSColor {
    convenience init(hex: UInt32) {
        self.init(srgbRed: CGFloat((hex >> 16) & 0xFF) / 255, green: CGFloat((hex >> 8) & 0xFF) / 255, blue: CGFloat(hex & 0xFF) / 255, alpha: 1)
    }
}

/// `--render-ideas <dir>`: the sidebar with its Ideas section and the fixture idea's page (checklist, logos, mockups,
/// estimate, the planning agent's chat), plus an idea with no agent running, off screen on the demo fixtures, then exits.
/// `--render-new-idea <dir>`: the New idea sheet, empty and filled in (with images and a server error), then exits.
@MainActor
enum IdeaSnapshot {
    static func renderIdeasAndExit(to dir: String) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        store.connection = .demo
        IdeaFixtures.load(into: store)
        store.openIdea(IdeaFixtures.reactionId)

        // The sidebar's top, laid out flat (`ImageRenderer` draws no `ScrollView` content): Overview, Ideas, Workspaces.
        let sidebar = VStack(alignment: .leading, spacing: 0) {
            OverviewRow().padding(.horizontal, 10).padding(.bottom, 8)
            IdeasSection()
            Rectangle().fill(Theme.line).frame(height: 1)
            SectionLabel(title: "Workspaces", count: store.activeWorkspaces.count).padding(.top, 6)
            VStack(spacing: 2) { ForEach(store.activeWorkspaces) { WorkspaceRow(workspace: $0) } }.padding(.horizontal, 10)
        }
        .padding(.vertical, 14)
        .background(Theme.canvas)
        var ok = write(sidebar, store: store, width: Theme.sidebarWidth, height: nil, to: out, "ideas-sidebar.png")
        let page = VStack(spacing: 0) {
            if let idea = store.selectedIdea { IdeaHeader(idea: idea); IdeaView(idea: idea) }
        }
        .background(Theme.surface)
        ok = write(page, store: store, width: 1240, height: 1480, to: out, "idea-page.png") && ok
        // The title row alone at the details column's full width (820 − 64), a narrow window and the narrowest:
        // Graduate folds to an icon before the name is squeezed.
        if let idea = store.selectedIdea {
            for w: CGFloat in [756, 420, 260] {
                let title = IdeaTitleBlock(idea: idea).padding(.vertical, 8).background(Theme.surface)
                ok = write(title, store: store, width: w, height: nil, to: out, "idea-title-\(Int(w)).png") && ok
            }
        }
        store.openIdea("tiny-ledger")
        let fresh = VStack(spacing: 0) {
            if let idea = store.selectedIdea { IdeaHeader(idea: idea); IdeaView(idea: idea) }
        }
        .background(Theme.surface)
        ok = write(fresh, store: store, width: 1240, height: 640, to: out, "idea-no-agent.png") && ok
        exit(ok ? 0 : 1)
    }

    /// `--render-idea-stuck <dir>`: the case that started it: a new idea whose planning agent sits on Claude Code's
    /// folder-trust screen while its PRD is running. The sidebar row and the PRD row say "Needs you", not "Working", and
    /// the trust prompt is the card on top of the page (`CardFixtures.stuckTrust`).
    static func renderIdeaStuckAndExit(to dir: String) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        store.connection = .demo
        IdeaFixtures.load(into: store)
        let card = CardFixtures.stuckTrust(Date().timeIntervalSince1970 * 1000 - 40_000)
        var stuck = IdeaFixtures.ideas[1]
        stuck.id = "adhd-cooking-assist"
        stuck.name = "adhd cooking assist"
        stuck.pitch = "Recipes broken down one step at a time, with the heat level for every step, scaling for more people and protein swaps, and an in-app timer."
        stuck.root = NSHomeDirectory() + "/Documents/code/expeiremnts/adhd-cooking-assist"
        stuck.agentPaneId = card.paneId
        stuck.items[0].status = .working
        stuck.items[0].paneId = card.paneId
        stuck.items[0].detail = "The planning agent is writing docs/PRD.md"
        stuck.items[0].needsYou = true
        stuck.needsYou = card.screenPrompt
        store.ideas = [stuck] + store.ideas.filter { $0.id != stuck.id }
        store.attention[IdeaCards.scope] = [card]
        let sidebar = VStack(alignment: .leading, spacing: 0) { IdeasSection() }
            .padding(.vertical, 14)
            .background(Theme.canvas)
        var ok = write(sidebar, store: store, width: Theme.sidebarWidth, height: nil, to: out, "idea-stuck-sidebar.png")
        store.openIdea(stuck.id)
        let page = VStack(spacing: 0) {
            if let idea = store.selectedIdea { IdeaHeader(idea: idea); IdeaView(idea: idea) }
        }
        .background(Theme.surface)
        ok = write(page, store: store, width: 1240, height: 1100, to: out, "idea-stuck-page.png") && ok
        exit(ok ? 0 : 1)
    }

    /// `--render-idea-cards <dir>` (#90): the idea cards on the demo fixtures — the logo pick with its 3 logos and 4
    /// choices alone (and with Request changes' note open), in Overview's Needs-you sidebar, and on top of the idea page.
    static func renderIdeaCardsAndExit(to dir: String) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        store.connection = .demo
        IdeaFixtures.load(into: store)
        let cards = IdeaFixtures.cards()
        store.attention[IdeaCards.scope] = cards
        // The card's thumbnails read the chat's image cache by source (`CardMediaView`): put the drawn logos there.
        for m in cards.flatMap({ $0.media ?? [] }) {
            if let image = store.logoImages[m.url] { ChatMediaCache.shared.seed(image, for: ChatMedia(attention: m)) }
        }
        let brand = cards[0]
        var ok = write(NeedsYouCard(item: brand, index: 0, count: cards.count).padding(18).background(Theme.canvas),
                       store: store, width: 400, height: nil, to: out, "idea-card-brand.png")
        ok = write(NeedsYouCard(item: brand, index: 0, count: cards.count, ideaNote: "Rounder marks, and try a purple for Hot Take.")
                    .padding(18).background(Theme.canvas),
                   store: store, width: 400, height: nil, to: out, "idea-card-brand-note.png") && ok
        store.showOverview = true
        let closed = DetailColumn(width: .constant(0), hidden: .constant(false), narrowOpen: .constant(false))
        ok = write(OverviewView(renderColumn: closed), store: store, width: 1180, height: 960, to: out, "idea-cards-overview.png") && ok
        store.openIdea(IdeaFixtures.reactionId)
        let page = VStack(spacing: 0) {
            if let idea = store.selectedIdea { IdeaHeader(idea: idea); IdeaView(idea: idea) }
        }
        .background(Theme.surface)
        ok = write(page, store: store, width: 1240, height: 1900, to: out, "idea-cards-page.png") && ok
        exit(ok ? 0 : 1)
    }

    static func renderNewIdeaAndExit(to dir: String) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        IdeaFixtures.load(into: store)
        var ok = write(NewIdeaSheet(), store: store, width: 560, height: nil, to: out, "new-idea-empty.png")
        let images = (1...3).map { NewIdeaAttachment(image: store.logoImages[IdeaFixtures.screenURL($0)], path: "/uploads/_ideas/\($0).png") }
            + [NewIdeaAttachment(image: store.logoImages[IdeaFixtures.logoURL(1)])]
        let filled = NewIdeaSheet(
            name: "Streamer Reaction",
            description: """
            A Chrome extension: an AI streamer facecam in the corner of any page that reacts to what you're reading, live.
            For people who watch streams while they browse and want the company.
            One persona for v1; the reactions run on device, nothing leaves the browser.
            Screenshots of the vibe attached.
            """,
            attachments: images,
            error: "over 15 MB")
        ok = write(filled, store: store, width: 560, height: nil, to: out, "new-idea-filled.png") && ok
        exit(ok ? 0 : 1)
    }

    /// `--render-idea-rename <dir>`: an idea stuck with its whole first sentence as its name (started before #165), its
    /// title block with Rename and "Suggest a name", and the Rename sheet as it opens, with an AI suggestion, with the
    /// fallback when the model couldn't answer, and with a failed request. Then exits.
    static func renderIdeaRenameAndExit(to dir: String) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        store.connection = .demo
        IdeaFixtures.load(into: store)
        var idea = IdeaFixtures.ideas[1]
        idea.id = "a-iphone-game-that-leverages-accelerometer"
        idea.name = "a iphone game that leverages accelerometer to tilt a marble through a maze"
        idea.pitch = "Tilt the phone to roll a marble through hand-drawn mazes; every level is one screen and takes under a minute."
        idea.root = NSHomeDirectory() + "/Documents/code/expeiremnts/" + idea.id
        store.upsertIdea(idea)
        store.openIdea(idea.id)
        let title = IdeaTitleBlock(idea: idea).padding(.vertical, 8).padding(.horizontal, 32).background(Theme.surface)
        var ok = write(title, store: store, width: 820, height: nil, to: out, "idea-rename-title.png")
        ok = write(IdeaTitleBlock(idea: idea).padding(.vertical, 8).background(Theme.surface), store: store, width: 420, height: nil, to: out, "idea-rename-title-420.png") && ok
        let sheets: [(String, RenameIdeaSheet)] = [
            ("idea-rename-sheet.png", RenameIdeaSheet(idea: idea)),
            ("idea-rename-suggesting.png", RenameIdeaSheet(idea: idea, suggesting: true)),
            ("idea-rename-suggested.png", RenameIdeaSheet(idea: idea, name: "Tilt Maze", suggestion: IdeaNameSuggestion(name: "Tilt Maze", source: "ai"))),
            ("idea-rename-fallback.png", RenameIdeaSheet(idea: idea, name: "Iphone game", suggestion: IdeaNameSuggestion(name: "Iphone game", source: "heuristic"))),
            ("idea-rename-error.png", RenameIdeaSheet(idea: idea, name: "Tilt Maze", error: "Couldn't suggest a name: The server is offline.")),
        ]
        for (file, sheet) in sheets { ok = write(sheet, store: store, width: 480, height: nil, to: out, file) && ok }
        exit(ok ? 0 : 1)
    }

    private static func write<V: View>(_ view: V, store: AppStore, width: CGFloat, height: CGFloat?, to dir: URL, _ name: String) -> Bool {
        let r = ImageRenderer(content: view.frame(width: width, height: height)
            .environment(store)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, .dark))
        r.scale = 2
        r.proposedSize = ProposedViewSize(width: width, height: height)
        let file = dir.appendingPathComponent(name)
        guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else { return false }
        try? png.write(to: file)
        print("\(file.path)  \(Int(img.size.width))×\(Int(img.size.height)) pt")
        return true
    }
}
