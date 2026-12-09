import AppKit
import SwiftUI

/// Live renders of the Ideas UI for screenshots (#96), from the running server (`SHEPHRD_URL`, else 4848). Read-only:
/// every request is a GET (`/ideas`, `/attention/ideas`, the idea agent's `/agents/:paneId/content`, and the logos and
/// mockups under `/ideas/:id/files/`), so pointing it at the live server changes nothing.
/// - `--render-ideas-live <dir>`: the real sidebar Ideas section (`ideas-live-sidebar.png`) and every idea's page
///   (`idea-<id>.png`); with archived ideas also the section with its "N archived" footer open
///   (`ideas-live-sidebar-archived.png`) and ⌘K listing them (`ideas-live-palette.png`, and `ideas-live-palette-query.png`
///   with the first archived idea's name typed).
/// - `--render-idea <id> <dir>`: that idea's page alone (`idea-<id>.png`).
@MainActor
enum IdeaLiveSnapshot {
    static func renderAndExit(ideaId: String?, to dir: String) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let loaded = load(ideaId: ideaId)
        if let e = loaded.error {
            FileHandle.standardError.write(Data("render-ideas: \(e)\n".utf8))
            exit(1)
        }
        // A demo store: nothing it draws reaches the server; the live data is put in by hand.
        let store = AppStore(demo: true)
        store.connection = .online
        store.ideas = loaded.ideas
        store.attention[IdeaCards.scope] = loaded.cards
        for (url, image) in loaded.images { store.logoImages[url] = image }
        for m in loaded.cards.flatMap({ $0.media ?? [] }) {
            if let image = loaded.images[m.url] { ChatMediaCache.shared.seed(image, for: ChatMedia(attention: m)) }
        }
        for (pane, messages) in loaded.chats { store.merge(messages, into: pane) }

        var ok = true
        if ideaId == nil {
            let sidebar = VStack(alignment: .leading, spacing: 0) { IdeasSection() }
                .padding(.vertical, 14)
                .background(Theme.canvas)
            ok = write(sidebar, store: store, width: Theme.sidebarWidth, height: nil, to: out, "ideas-live-sidebar.png")
            // Archived ideas: the section with its "N archived" footer open, and ⌘K listing them, tagged Archived.
            if let archived = store.archivedIdeas.first {
                let open = VStack(alignment: .leading, spacing: 0) { IdeasSection(showArchived: true) }
                    .padding(.vertical, 14)
                    .background(Theme.canvas)
                ok = write(open, store: store, width: Theme.sidebarWidth, height: nil, to: out, "ideas-live-sidebar-archived.png") && ok
                ok = write(CommandPalette(query: "").background(Theme.surface), store: store, width: 760, height: 560, to: out, "ideas-live-palette.png") && ok
                let query = String(archived.name.prefix(5))
                ok = write(CommandPalette(query: query).background(Theme.surface), store: store, width: 760, height: 360, to: out, "ideas-live-palette-query.png") && ok
            }
        }
        let ids = ideaId.map { [$0] } ?? loaded.ideas.map(\.id)
        for id in ids {
            guard loaded.ideas.contains(where: { $0.id == id }) else {
                FileHandle.standardError.write(Data("render-idea: no idea \(id)\n".utf8))
                ok = false
                continue
            }
            store.openIdea(id)
            let page = VStack(spacing: 0) {
                if let idea = store.selectedIdea { IdeaHeader(idea: idea); IdeaView(idea: idea) }
            }
            .background(Theme.surface)
            let safe = id.replacingOccurrences(of: "/", with: "-")
            ok = write(page, store: store, width: 1240, height: store.selectedIdea?.isNote == true ? 560 : 1600, to: out, "idea-\(safe).png") && ok
        }
        exit(ok ? 0 : 1)
    }

    private struct Loaded: @unchecked Sendable {
        var ideas: [Idea] = []
        var cards: [AttentionItem] = []
        var images: [String: NSImage] = [:]
        var chats: [String: [ChatMessage]] = [:]
        var error: String?
    }

    /// GETs only.
    private static func load(ideaId: String?) -> Loaded {
        let done = DispatchSemaphore(value: 0)
        var out = Loaded()
        Task.detached {
            let api = APIClient()
            do {
                out.ideas = try await api.ideas()
                out.cards = (try? await api.ideaAttention()) ?? []
                let shown = out.ideas.filter { ideaId == nil || $0.id == ideaId }
                var urls = Set<String>()
                for idea in shown {
                    for item in idea.items { urls.formUnion(item.media); if let p = item.preview { urls.insert(p) } }
                    for o in idea.brandOptions { if let u = o.logoUrl { urls.insert(u) } }
                }
                for card in out.cards { for m in card.media ?? [] where m.url.hasPrefix("/api/") { urls.insert(m.url) } }
                for url in urls {
                    if let data = try? await api.logo(url), let image = NSImage(data: data) { out.images[url] = image }
                }
                for idea in shown {
                    guard let pane = idea.agentPaneId, case .transcript(_, let messages)? = try? await api.content(paneId: pane) else { continue }
                    out.chats[pane] = messages
                }
            } catch {
                out.error = error.localizedDescription
            }
            done.signal()
        }
        done.wait()
        return out
    }

    private static func write<V: View>(_ view: V, store: AppStore, width: CGFloat, height: CGFloat?, to dir: URL, _ name: String) -> Bool {
        let r = ImageRenderer(content: view.frame(width: width, height: height)
            .environment(store)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, SnapshotScheme.current))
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
