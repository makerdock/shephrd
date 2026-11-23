import SwiftUI

// A whole markdown document (a plan artifact) as blocks. The chat's `MarkdownText` is inline-only, which suits a chat
// turn but shows a document's `#` headings and `-` bullets raw. This splits the text into blocks and draws each with
// the chat's own pieces: paragraphs and list items through `MarkdownText` (inline markdown, links, chips), fenced code
// through `RichCodeView` (so a mermaid diagram shows as its code). Tables arrive from the server already upgraded to
// rich `Table` nodes (`ArtifactContent.rich`), so they never reach this view.

enum MarkdownBlock: Hashable {
    case heading(level: Int, text: String)
    case paragraph(String)
    /// One list item; `marker` is "•" or "3.", `depth` counts indent levels.
    case item(marker: String, depth: Int, text: String)
    case code(language: String?, text: String)
    case quote(String)
    case rule
}

enum MarkdownBlocks {
    /// Pure, line-based: good enough for the documents agents write (ATX headings, lists, fences, quotes, rules).
    static func parse(_ markdown: String) -> [MarkdownBlock] {
        var out: [MarkdownBlock] = []
        var para: [String] = []
        var fence: (marker: String, lang: String?, lines: [String])?

        func flush() {
            let text = para.joined(separator: " ").trimmingCharacters(in: .whitespaces)
            if !text.isEmpty { out.append(.paragraph(text)) }
            para = []
        }

        for raw in markdown.components(separatedBy: "\n") {
            let line = raw.replacingOccurrences(of: "\t", with: "    ")
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if var f = fence {
                if trimmed.hasPrefix(f.marker) && trimmed.trimmingCharacters(in: CharacterSet(charactersIn: f.marker.prefix(1) + " ")).isEmpty {
                    out.append(.code(language: f.lang, text: f.lines.joined(separator: "\n")))
                    fence = nil
                } else {
                    f.lines.append(raw)
                    fence = f
                }
                continue
            }
            if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                flush()
                let marker = String(trimmed.prefix(3))
                let lang = trimmed.dropFirst(3).trimmingCharacters(in: .whitespaces)
                fence = (marker, lang.isEmpty ? nil : lang, [])
                continue
            }
            // A table the server didn't upgrade (only happens offline / in the demo): keep its columns lined up as code.
            if trimmed.hasPrefix("|") {
                flush()
                if case .code(let lang, let prev)? = out.last, lang == "table" { out[out.count - 1] = .code(language: "table", text: prev + "\n" + trimmed) } else { out.append(.code(language: "table", text: trimmed)) }
                continue
            }
            if trimmed.isEmpty { flush(); continue }
            if let h = heading(trimmed) { flush(); out.append(h); continue }
            if trimmed.allSatisfy({ $0 == "-" || $0 == "*" || $0 == "_" || $0 == " " }) && trimmed.filter({ $0 != " " }).count >= 3 {
                flush(); out.append(.rule); continue
            }
            if trimmed.hasPrefix(">") {
                flush()
                let text = trimmed.drop(while: { $0 == ">" || $0 == " " })
                if case .quote(let prev)? = out.last { out[out.count - 1] = .quote(prev + " " + text) } else { out.append(.quote(String(text))) }
                continue
            }
            if let item = listItem(line) { flush(); out.append(item); continue }
            // A wrapped line of the previous list item.
            if para.isEmpty, case .item(let m, let d, let t)? = out.last, line.hasPrefix("  ") {
                out[out.count - 1] = .item(marker: m, depth: d, text: t + " " + trimmed)
                continue
            }
            para.append(trimmed)
        }
        if let f = fence { out.append(.code(language: f.lang, text: f.lines.joined(separator: "\n"))) }
        flush()
        return out
    }

    private static func heading(_ t: String) -> MarkdownBlock? {
        let hashes = t.prefix(while: { $0 == "#" }).count
        guard (1...6).contains(hashes), t.count > hashes, t[t.index(t.startIndex, offsetBy: hashes)] == " " else { return nil }
        let text = t.dropFirst(hashes).trimmingCharacters(in: .whitespaces).trimmingCharacters(in: CharacterSet(charactersIn: "# "))
        return .heading(level: hashes, text: text)
    }

    private static func listItem(_ line: String) -> MarkdownBlock? {
        let indent = line.prefix(while: { $0 == " " }).count
        let t = line.dropFirst(indent)
        let depth = indent / 2
        for b in ["- [ ] ", "- [x] ", "* [ ] ", "* [x] "] where t.hasPrefix(b) {
            return .item(marker: b.contains("x") ? "☑" : "☐", depth: depth, text: String(t.dropFirst(b.count)))
        }
        if let c = t.first, "-*+".contains(c), t.dropFirst().first == " " {
            return .item(marker: "•", depth: depth, text: String(t.dropFirst(2)))
        }
        let digits = t.prefix(while: \.isNumber)
        if !digits.isEmpty, digits.count <= 3 {
            let rest = t.dropFirst(digits.count)
            if rest.hasPrefix(". ") || rest.hasPrefix(") ") {
                return .item(marker: "\(digits).", depth: depth, text: String(rest.dropFirst(2)))
            }
        }
        return nil
    }
}

/// The blocks of one markdown segment.
struct MarkdownDocument: View {
    var text: String
    var workspaceId: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(MarkdownBlocks.parse(text).enumerated()), id: \.offset) { _, block in
                view(block)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder private func view(_ block: MarkdownBlock) -> some View {
        switch block {
        case .heading(let level, let text):
            MarkdownText(text: text, size: level == 1 ? 22 : level == 2 ? 18 : level == 3 ? 15.5 : 14.5, workspaceId: workspaceId)
                .fontWeight(.semibold)
                .padding(.top, level <= 2 ? 10 : 4)
        case .paragraph(let text):
            MarkdownText(text: text, size: 14.5, workspaceId: workspaceId)
        case .item(let marker, let depth, let text):
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(marker).font(Theme.font(14.5)).foregroundStyle(Theme.text).frame(minWidth: 14, alignment: .trailing)
                MarkdownText(text: text, size: 14.5, workspaceId: workspaceId)
            }
            .padding(.leading, CGFloat(depth) * 18)
        case .code(let language, let text):
            RichCodeView(props: UiCodeProps(code: text, language: language, title: language == "mermaid" ? "mermaid diagram" : nil, path: nil), foldAfter: 40)
        case .quote(let text):
            HStack(alignment: .top, spacing: 10) {
                Rectangle().fill(Theme.ink5).frame(width: 3)
                MarkdownText(text: text, size: 14, color: Theme.text, workspaceId: workspaceId)
            }
        case .rule:
            Rectangle().fill(Theme.line).frame(height: 1).padding(.vertical, 4)
        }
    }
}
