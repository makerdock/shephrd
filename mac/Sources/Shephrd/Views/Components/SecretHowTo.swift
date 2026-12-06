import Foundation
import SwiftUI

/// The words on a `request_secret` card that carry links (`SecretRequest.why`, `.howTo`). Pure SwiftUI + Foundation: the
/// Mac app and the iPhone app both compile this file (mobile/project.yml), so a link looks and opens the same on both.
/// Only `http(s)` links survive: an agent's text can't point the card at `shephrd://` routes, `file:` or `mailto:`.
enum SecretLinks {
    /// `text` as one `AttributedString`: inline markdown (`[label](https://…)`, `**bold**`, `` `code` ``) when `markdown`,
    /// and every bare URL (`https://…`, `www.…`) a link too. Non-http(s) links are dropped to plain text.
    static func attributed(_ text: String, markdown: Bool) -> AttributedString {
        let base: AttributedString
        if markdown, let parsed = try? AttributedString(markdown: text, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)) {
            base = parsed
        } else {
            base = AttributedString(text)
        }
        var out = AttributedString()
        for run in base.runs {
            let piece = String(base[run.range].characters)
            if let url = run.link {
                if isWeb(url) {
                    var a = AttributedString(piece)
                    a.mergeAttributes(run.attributes)
                    out.append(a)
                } else {
                    var a = AttributedString(piece)
                    var attrs = run.attributes
                    attrs.link = nil
                    a.mergeAttributes(attrs)
                    out.append(a)
                }
                continue
            }
            out.append(linkifyBare(piece, attributes: run.attributes))
        }
        return out
    }

    private static func isWeb(_ url: URL) -> Bool {
        guard let s = url.scheme?.lowercased() else { return false }
        return (s == "http" || s == "https") && url.host != nil
    }

    private static let detector = try? NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue)

    /// `piece` with each bare web URL as a link run, the rest as it was.
    private static func linkifyBare(_ piece: String, attributes: AttributeContainer) -> AttributedString {
        var out = AttributedString()
        func plain(_ s: String) {
            guard !s.isEmpty else { return }
            var a = AttributedString(s)
            a.mergeAttributes(attributes)
            out.append(a)
        }
        let ns = piece as NSString
        var cursor = 0
        for m in detector?.matches(in: piece, range: NSRange(location: 0, length: ns.length)) ?? [] {
            guard let url = m.url, isWeb(url), m.range.location >= cursor else { continue }
            plain(ns.substring(with: NSRange(location: cursor, length: m.range.location - cursor)))
            var a = AttributedString(ns.substring(with: m.range))
            a.mergeAttributes(attributes)
            a.link = url
            out.append(a)
            cursor = m.range.location + m.range.length
        }
        plain(ns.substring(from: cursor))
        return out
    }
}

/// One line of a card's `howTo`: a numbered step, a bullet, or a paragraph.
struct SecretHowToRow: Equatable {
    enum Kind: Equatable { case step(String), bullet, paragraph }
    var kind: Kind
    var text: String

    /// `markdown` split by line: `1. …` / `2) …` steps (numbers kept as written), `- …` / `* …` bullets, anything else a
    /// paragraph; blank lines and ``` fences are dropped.
    static func parse(_ markdown: String) -> [SecretHowToRow] {
        var rows: [SecretHowToRow] = []
        for raw in markdown.components(separatedBy: "\n") {
            let line = raw.trimmingCharacters(in: .whitespaces)
            if line.isEmpty || line.hasPrefix("```") { continue }
            if let r = line.range(of: #"^\d{1,2}[.)]\s+"#, options: .regularExpression) {
                let n = line[line.startIndex..<r.upperBound].trimmingCharacters(in: CharacterSet(charactersIn: ".) \t"))
                rows.append(SecretHowToRow(kind: .step(n), text: String(line[r.upperBound...])))
            } else if line.hasPrefix("- ") || line.hasPrefix("* ") {
                rows.append(SecretHowToRow(kind: .bullet, text: String(line.dropFirst(2))))
            } else {
                rows.append(SecretHowToRow(kind: .paragraph, text: line))
            }
        }
        return rows
    }
}

/// A card's `howTo` as steps: a number column and the step text with clickable links, a long URL wrapping inside the card.
struct SecretHowToView: View {
    var markdown: String
    var size: CGFloat
    var color: Color
    var faint: Color
    var accent: Color

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(Array(SecretHowToRow.parse(markdown).enumerated()), id: \.offset) { _, row in
                switch row.kind {
                case .step(let n): line(marker: n, row.text)
                case .bullet: line(marker: "•", row.text)
                case .paragraph: text(row.text)
                }
            }
        }
        .tint(accent)
    }

    private func line(marker: String, _ s: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 7) {
            Text(marker)
                .font(.system(size: size - 1, weight: .semibold, design: .rounded).monospacedDigit())
                .foregroundStyle(faint)
                .frame(width: 16, alignment: .trailing)
            text(s)
        }
    }

    private func text(_ s: String) -> some View {
        Text(SecretLinks.attributed(s, markdown: true))
            .font(.system(size: size))
            .foregroundStyle(color)
            .lineSpacing(3)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}
