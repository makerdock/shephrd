import SwiftUI

#if DEBUG
/// `-ideaStepsFixture [page|older]`: the idea page's checklist on fixture ideas, no Mac needed (screenshots). `page`:
/// Tide Clock on the six-step checklist (Research → PRD → flows → screens → Landing page → Brand & design system), its
/// landing page built (the two screenshots as the step's thumbnails) and its design system being extracted; `older`:
/// an idea made before Research and Landing page, with its four steps and "Logo & branding".
struct IdeaStepsFixtureScreen: View {
    @Environment(MobileStore.self) private var store

    private var pick: String {
        let args = ProcessInfo.processInfo.arguments
        return args.firstIndex(of: "-ideaStepsFixture").flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } ?? "page"
    }

    var body: some View {
        NavigationStack {
            IdeaPage(ideaId: pick == "older" ? IdeaStepsFixtures.olderId : IdeaStepsFixtures.tideId)
        }
        .onAppear {
            IdeaStepsFixtures.seedShots()
            store.setFixtureIdeas(IdeaStepsFixtures.ideas)
        }
    }
}

enum IdeaStepsFixtures {
    static let tideId = "tide-clock"
    static let olderId = "plant-pal"
    static func shotURL(_ name: String) -> String { "/api/ideas/\(tideId)/files/landing/shots/\(name).png" }

    static var ideas: [Idea] {
        [
            idea(tideId, "Tide Clock", "A home-screen widget that shows the next high and low tide for your beach, with the swell and wind.", items: [
                item("research", "Research", "done", files: ["research/RESEARCH.md"]),
                item("prd", "PRD", "done", files: ["docs/PRD.md"]),
                item("flows", "User flows", "done", files: ["docs/FLOWS.md"]),
                item("screens", "Screens", "done", files: ["docs/SCREENS.md"]),
                item("landing", "Landing page", "done", files: ["landing/LANDING.md", "landing/shots/desktop.png", "landing/shots/index.html", "landing/shots/mobile.png"],
                     media: [shotURL("desktop"), shotURL("mobile")]),
                item("brand", "Brand & design system", "working", detail: "The planning agent is extracting the brand and design system from landing/"),
            ], done: 5, agent: "wI:p5"),
            idea(olderId, "Plant Pal", "Photo a plant, get a watering schedule that adapts to the weather.", items: [
                item("prd", "PRD", "done", files: ["docs/PRD.md"]),
                item("flows", "User flows", "done", files: ["docs/FLOWS.md"]),
                item("screens", "Screens", "working", detail: "The planning agent is writing docs/SCREENS.md"),
                item("brand", "Logo & branding", "done"),
            ], done: 3, agent: "wI:p6"),
        ]
    }

    /// Drawn stand-ins for the landing page's two screenshots, put in the image cache the row's thumbnails read.
    @MainActor static func seedShots() {
        for (name, size) in [("desktop", CGSize(width: 1440, height: 3200)), ("mobile", CGSize(width: 390, height: 2200))] {
            let url = shotURL(name)
            let m = AttentionMedia(kind: "image", url: url, caption: IdeaItemRow.fileName(url))
            ChatMediaCache.shared.seed(draw(size), for: ChatMedia(attention: m))
        }
    }

    /// A full-page landing screenshot stand-in: a dark hero with a headline and a call to action, then sections.
    private static func draw(_ size: CGSize) -> UIImage {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        return UIGraphicsImageRenderer(size: size, format: format).image { ctx in
            let narrow = size.width < 600
            let pad = size.width * 0.08
            let hero: CGFloat = narrow ? 640 : 820
            UIColor(red: 0.04, green: 0.11, blue: 0.16, alpha: 1).setFill()
            ctx.fill(CGRect(origin: .zero, size: size))
            UIColor(red: 0.12, green: 0.31, blue: 0.42, alpha: 1).setFill()
            UIBezierPath(ovalIn: CGRect(x: size.width * 0.45, y: hero * 0.15, width: size.width * 0.7, height: hero * 0.9)).fill()
            UIColor(red: 0.95, green: 0.93, blue: 0.89, alpha: 1).setFill()
            UIBezierPath(roundedRect: CGRect(x: pad, y: hero * 0.32, width: size.width * 0.62, height: narrow ? 64 : 96), cornerRadius: 10).fill()
            UIColor(red: 1, green: 0.48, blue: 0.27, alpha: 1).setFill()
            UIBezierPath(roundedRect: CGRect(x: pad, y: hero * 0.62, width: narrow ? 160 : 220, height: 56), cornerRadius: 28).fill()
            var y = hero
            var i = 0
            while y < size.height {
                (i % 2 == 0 ? UIColor(red: 0.95, green: 0.93, blue: 0.89, alpha: 1) : UIColor(red: 0.06, green: 0.16, blue: 0.23, alpha: 1)).setFill()
                ctx.fill(CGRect(x: 0, y: y, width: size.width, height: 560))
                UIColor(red: 0.12, green: 0.31, blue: 0.42, alpha: 0.6).setFill()
                UIBezierPath(roundedRect: CGRect(x: pad, y: y + 170, width: size.width - pad * 2, height: 300), cornerRadius: 18).fill()
                y += 560
                i += 1
            }
        }
    }

    private static func item(_ id: String, _ label: String, _ status: String, files: [String] = [], detail: String? = nil, media: [String] = []) -> String {
        let enc = { (v: [String]) in v.map { "\"\($0)\"" }.joined(separator: ",") }
        return #"{"id": "\#(id)", "label": "\#(label)", "status": "\#(status)", "files": [\#(enc(files))], "media": [\#(enc(media))], "detail": \#(detail.map { "\"\($0)\"" } ?? "null")}"#
    }

    private static func idea(_ id: String, _ name: String, _ pitch: String, items: [String], done: Int, agent: String) -> Idea {
        let json = """
        {"id": "\(id)", "name": "\(name)", "pitch": "\(pitch)", "root": "/Users/you/Documents/code/expeiremnts/\(id)",
         "items": [\(items.joined(separator: ","))], "done": \(done), "agentPaneId": "\(agent)", "brandChoice": null, "estimate": null,
         "graduatedTo": null, "createdAt": "2026-11-25T08:00:00.000Z", "updatedAt": "2026-11-25T11:40:00.000Z"}
        """
        return try! JSONDecoder().decode(Idea.self, from: Data(json.utf8))
    }
}
#endif
