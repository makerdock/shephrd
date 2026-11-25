#if DEBUG
import UIKit

/// `-cardFixtures -cardFixture media`: the ops fixture card with QA screenshots, for before/after shots of a card's
/// images with no server. Three drawn screenshots stand in for stored copies (put in the image cache by hand), and a
/// fourth names a scratchpad file that is gone, so it shows the "Image no longer available" line.
enum CardMediaFixtures {
    private static let shots: [(file: String, caption: String, hue: CGFloat)] = [
        ("login-before.png", "Login, before", 0.02),
        ("login-after.png", "Login, after", 0.36),
        ("settings.png", "Settings sheet", 0.6),
    ]

    static func media() -> [AttentionMedia] {
        let enc = { (p: String) in p.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? p }
        var out = shots.map { s in
            let original = "/tmp/claude-502/session/scratchpad/\(s.file)"
            return AttentionMedia(kind: "image", url: "/api/media?path=\(enc("/Users/demo/.shephrd/media/\(s.file)"))&from=\(enc(original))",
                                  caption: s.caption, width: 1170, height: 2532, source: "report")
        }
        out.append(AttentionMedia(kind: "image", url: "/api/media?path=\(enc("/tmp/claude-502/closed/scratchpad/old-flow.png"))", caption: nil, source: "pr"))
        return out
    }

    /// Draws the three screenshots into the chat's image cache, which the card's tiles and viewer read.
    @MainActor static func seed() {
        for (m, s) in zip(media(), shots) {
            ChatMediaCache.shared.seed(draw(s.caption, hue: s.hue), for: ChatMedia(attention: m))
        }
    }

    /// `-cardFixture pr-media -cardMediaJSON <file>`: a card's media as the server produced it (an `[AttentionMedia]`
    /// JSON, e.g. a merged private-repo PR's images stored by github-media.ts), each stored copy read from its path on
    /// this disk (the simulator shares the Mac's) into the image cache, as the Mac's `/api/media` would serve it.
    @MainActor static func media(json path: String) -> [AttentionMedia] {
        guard let data = FileManager.default.contents(atPath: path),
              let list = try? JSONDecoder().decode([AttentionMedia].self, from: data) else { return [] }
        for m in list where !m.isVideo {
            guard let stored = URLComponents(string: m.url)?.queryItems?.first(where: { $0.name == "path" })?.value,
                  let image = UIImage(contentsOfFile: stored) else { continue }
            ChatMediaCache.shared.seed(image, for: ChatMedia(attention: m))
        }
        return list
    }

    /// A phone-shaped demo screen: a coloured header, a title and a few placeholder rows.
    static func draw(_ title: String, hue: CGFloat) -> UIImage {
        let size = CGSize(width: 390, height: 844)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 2
        return UIGraphicsImageRenderer(size: size, format: format).image { ctx in
            UIColor(white: 0.08, alpha: 1).setFill()
            ctx.fill(CGRect(origin: .zero, size: size))
            UIColor(hue: hue, saturation: 0.55, brightness: 0.85, alpha: 1).setFill()
            ctx.fill(CGRect(x: 0, y: 0, width: size.width, height: 220))
            let attrs: [NSAttributedString.Key: Any] = [.font: UIFont.systemFont(ofSize: 30, weight: .bold), .foregroundColor: UIColor.white]
            (title as NSString).draw(at: CGPoint(x: 28, y: 150), withAttributes: attrs)
            UIColor(white: 0.2, alpha: 1).setFill()
            for i in 0..<6 {
                UIBezierPath(roundedRect: CGRect(x: 28, y: 260 + CGFloat(i) * 86, width: size.width - 56, height: 64), cornerRadius: 14).fill()
            }
        }
    }
}
#endif
