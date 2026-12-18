import Foundation

/// A block of a GitHub comment, already safe to draw: nothing here carries raw HTML, a script or a style.
/// Inline text (`String`) is markdown the renderer reads with `PRMarkdown.attributed`.
indirect enum PRMdBlock: Hashable, Sendable {
    case heading(Int, String)
    case paragraph(String)
    case code(String)
    case list([PRMdListItem])
    case quote([PRMdBlock])
    case table(header: [String], rows: [[String]])
    /// `<details><summary>`: a collapsible block, closed to begin with.
    case details(summary: String, body: [PRMdBlock])
    /// An `https` image (a badge, a screenshot). Nothing else remote is ever fetched.
    case image(alt: String, url: URL)
    case rule
}

struct PRMdListItem: Hashable, Sendable {
    var level: Int
    /// "1." for an ordered list, "•" for a bullet, "☐" / "☑" for a task.
    var marker: String
    var text: String
}

/// GitHub-flavoured markdown with the HTML GitHub allows, made safe to draw (STRUCTURE_MAC: `PRMarkdown.swift`).
///
/// An allowlist, not a blocklist: comments (`<!-- … -->`, the bots' hidden JSON) are dropped; `<script>`, `<style>`,
/// `<iframe>`, `<object>`, `<embed>`, `<svg>` and `<form>` go with their content; `<details>` / `<summary>` become a
/// collapsible block; `<br>`, `<b>`, `<i>`, `<code>`, `<a>`, `<relative-time>` and the like become their markdown
/// (or their text); every other tag is dropped and its text kept. Links keep only `http`, `https` and `mailto`; an
/// image is kept only as an `https` block. Pure (no UI), so it is tested without a window.
enum PRMarkdown {
    static let maxChars = 200_000
    static let maxDepth = 6
    static let maxTableRows = 200
    static let maxBlocks = 2_000
    static let linkSchemes: Set<String> = ["http", "https", "mailto"]

    // MARK: Entry

    static func parse(_ source: String) -> [PRMdBlock] {
        var text = String(source.prefix(maxChars)).replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
        text = outsideFences(text) { strip(dangerous, in: strip(comments, in: $0)) }
        var out = blocks(text, depth: 0)
        if out.count > maxBlocks { out = Array(out.prefix(maxBlocks)) }
        return out
    }

    /// Whether the text has anything to draw.
    static func isBlank(_ blocks: [PRMdBlock]) -> Bool { blocks.isEmpty }

    // MARK: Regexes

    private static func rx(_ p: String, _ o: NSRegularExpression.Options = [.caseInsensitive, .dotMatchesLineSeparators]) -> NSRegularExpression {
        try! NSRegularExpression(pattern: p, options: o)
    }
    private static let comments = rx(#"<!--.*?(?:-->|\z)"#)
    private static let dangerous = rx(#"<(script|style|iframe|object|embed|svg|form|template|noscript|textarea|title|head)\b[^>]*>.*?(?:</\1\s*>|\z)|<(?:link|meta|base|input|button|select)\b[^>]*>"#)
    private static let detailsTag = rx(#"<(/?)details\b[^>]*>"#)
    private static let summaryTag = rx(#"<summary\b[^>]*>(.*?)</summary\s*>"#)
    private static let anyTag = rx(#"</?[A-Za-z][^>\n]*>"#, [.caseInsensitive])
    private static let blockTag = rx(#"</?(?:p|div|ul|ol|table|tbody|thead|tfoot|tr|blockquote|section|article|center|pre|summary|details)\b[^>]*>"#, [.caseInsensitive])
    private static let heading = rx(#"<h([1-6])\b[^>]*>(.*?)</h\1\s*>"#)
    private static let listItemTag = rx(#"<li\b[^>]*>"#, [.caseInsensitive])
    private static let hrTag = rx(#"<hr\b[^>]*>"#, [.caseInsensitive])
    private static let cellTag = rx(#"</?(?:td|th)\b[^>]*>"#, [.caseInsensitive])
    private static let brTag = rx(#"<br\b[^>]*>"#, [.caseInsensitive])
    private static let relTime = rx(#"<relative-time\b([^>]*)>(.*?)</relative-time\s*>"#)
    private static let anchor = rx(#"<a\b([^>]*)>(.*?)</a\s*>"#)
    private static let imgTag = rx(#"<img\b([^>]*)>"#, [.caseInsensitive])
    private static let autolink = rx(#"<((?:https?://|mailto:)[^>\s]+)>"#, [.caseInsensitive])
    private static let mdLink = rx(#"(!?)\[([^\]\n]*)\]\(\s*<?([^)\s>]*)>?(?:\s+"[^"]*")?\s*\)"#, [.caseInsensitive])
    private static let onlyImage = rx(#"^\s*(?:!\[([^\]\n]*)\]\(\s*<?([^)\s>]*)>?[^)]*\)|<img\b([^>]*)>)\s*$"#, [.caseInsensitive])
    private static let tableSep = rx(#"^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$"#, [])
    private static let listLine = rx(#"^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$"#, [])
    private static let ruleLine = rx(#"^\s{0,3}([-*_])(?:\s*\1){2,}\s*$"#, [])
    private static let headingLine = rx(#"^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$"#, [])

    /// `f` on each stretch of `text` that is not a fenced code block: code is shown as written.
    private static func outsideFences(_ text: String, _ f: (String) -> String) -> String {
        var out: [String] = []
        var chunk: [String] = []
        var fence: String?
        func flush() { if !chunk.isEmpty { out.append(f(chunk.joined(separator: "\n"))); chunk = [] } }
        for line in text.components(separatedBy: "\n") {
            let t = line.trimmingCharacters(in: .whitespaces)
            if let fnc = fence {
                out.append(line)
                if t.hasPrefix(fnc) { fence = nil }
            } else if t.hasPrefix("```") || t.hasPrefix("~~~") {
                flush()
                fence = String(t.prefix(3))
                out.append(line)
            } else {
                chunk.append(line)
            }
        }
        flush()
        return out.joined(separator: "\n")
    }

    private static func strip(_ r: NSRegularExpression, in s: String) -> String {
        r.stringByReplacingMatches(in: s, range: NSRange(s.startIndex..., in: s), withTemplate: "")
    }

    private static func attr(_ name: String, in attrs: String) -> String? {
        let r = rx(#"\b"# + name + #"\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))"#)
        guard let m = r.firstMatch(in: attrs, range: NSRange(attrs.startIndex..., in: attrs)) else { return nil }
        for i in 1...3 where m.range(at: i).location != NSNotFound { return (attrs as NSString).substring(with: m.range(at: i)) }
        return nil
    }

    private static func replace(_ r: NSRegularExpression, in s: String, _ f: (NSTextCheckingResult, NSString) -> String) -> String {
        let ns = s as NSString
        var out = ""
        var last = 0
        for m in r.matches(in: s, range: NSRange(location: 0, length: ns.length)) {
            out += ns.substring(with: NSRange(location: last, length: m.range.location - last))
            out += f(m, ns)
            last = m.range.location + m.range.length
        }
        return out + ns.substring(from: last)
    }

    // MARK: Safe URLs

    /// `http`, `https` or `mailto` only: no `javascript:`, `data:`, `file:`, and no relative link (there is no base to read it against).
    static func safeLink(_ raw: String) -> URL? {
        let s = raw.unicodeScalars.filter { !CharacterSet.controlCharacters.contains($0) && $0 != " " }.map(String.init).joined()
        guard let colon = s.firstIndex(of: ":") else { return nil }
        let scheme = s[..<colon].lowercased()
        guard linkSchemes.contains(scheme), let url = URL(string: s), url.scheme?.lowercased() == scheme else { return nil }
        if scheme != "mailto", url.host?.isEmpty != false { return nil }
        return url
    }

    /// An image: `https` only.
    static func safeImage(_ raw: String) -> URL? {
        guard let u = safeLink(raw), u.scheme?.lowercased() == "https" else { return nil }
        return u
    }

    // MARK: Blocks

    private static func blocks(_ text: String, depth: Int) -> [PRMdBlock] {
        var out: [PRMdBlock] = []
        let ns = text as NSString
        let tags = detailsTag.matches(in: text, range: NSRange(location: 0, length: ns.length))
        var cursor = 0
        var i = 0
        while i < tags.count {
            let open = tags[i]
            if open.range(at: 1).length > 0 { i += 1; continue }   // a stray </details>: its text stays, the tag goes
            var level = 1
            var j = i + 1
            var close: NSTextCheckingResult?
            while j < tags.count {
                level += tags[j].range(at: 1).length > 0 ? -1 : 1
                if level == 0 { close = tags[j]; break }
                j += 1
            }
            let openEnd = open.range.location + open.range.length
            let innerEnd = close?.range.location ?? ns.length
            out += markdown(ns.substring(with: NSRange(location: cursor, length: open.range.location - cursor)))
            let inner = ns.substring(with: NSRange(location: openEnd, length: innerEnd - openEnd))
            let (summary, rest) = splitSummary(inner)
            let body = depth < maxDepth ? blocks(rest, depth: depth + 1) : markdown(strip(detailsTag, in: rest))
            out.append(.details(summary: inline(summary).trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty ?? "Details", body: body))
            cursor = close.map { $0.range.location + $0.range.length } ?? ns.length
            i = (close == nil) ? tags.count : j + 1
        }
        out += markdown(ns.substring(from: cursor))
        return out
    }

    /// The `<summary>` that leads the inside (before any nested `<details>`), and what is left.
    private static func splitSummary(_ inner: String) -> (String, String) {
        let ns = inner as NSString
        guard let m = summaryTag.firstMatch(in: inner, range: NSRange(location: 0, length: ns.length)) else { return ("", inner) }
        if let nested = detailsTag.firstMatch(in: inner, range: NSRange(location: 0, length: ns.length)), nested.range.location < m.range.location { return ("", inner) }
        let summary = ns.substring(with: m.range(at: 1))
        let rest = ns.replacingCharacters(in: m.range, with: "")
        return (summary, rest)
    }

    /// Markdown lines → blocks (no `<details>` left in it).
    private static func markdown(_ text: String) -> [PRMdBlock] {
        // Fenced code is literal; the HTML around it is normalised to markdown first.
        var lines: [String] = []
        var chunk: [String] = []
        var fence: String?
        func flushChunk() {
            if !chunk.isEmpty { lines += normalise(chunk.joined(separator: "\n")).components(separatedBy: "\n"); chunk = [] }
        }
        for line in text.components(separatedBy: "\n") {
            let t = line.trimmingCharacters(in: .whitespaces)
            if let f = fence {
                lines.append(line)
                if t.hasPrefix(f) { fence = nil }
            } else if t.hasPrefix("```") || t.hasPrefix("~~~") {
                flushChunk()
                fence = String(t.prefix(3))
                lines.append(line)
            } else {
                chunk.append(line)
            }
        }
        flushChunk()
        return parseLines(lines)
    }

    /// Block-level HTML → the markdown it stands for; the tags with no meaning of their own are dropped later, in `inline`.
    private static func normalise(_ s: String) -> String {
        var t = replace(heading, in: s) { m, ns in "\n\n" + String(repeating: "#", count: Int(ns.substring(with: m.range(at: 1))) ?? 3) + " " + ns.substring(with: m.range(at: 2)).replacingOccurrences(of: "\n", with: " ") + "\n\n" }
        t = hrTag.stringByReplacingMatches(in: t, range: NSRange(t.startIndex..., in: t), withTemplate: "\n\n---\n\n")
        t = listItemTag.stringByReplacingMatches(in: t, range: NSRange(t.startIndex..., in: t), withTemplate: "\n- ")
        t = blockTag.stringByReplacingMatches(in: t, range: NSRange(t.startIndex..., in: t), withTemplate: "\n\n")
        t = cellTag.stringByReplacingMatches(in: t, range: NSRange(t.startIndex..., in: t), withTemplate: " ")
        return t
    }

    private static func matches(_ r: NSRegularExpression, _ s: String) -> Bool { r.firstMatch(in: s, range: NSRange(s.startIndex..., in: s)) != nil }
    private static func groups(_ r: NSRegularExpression, _ s: String) -> [String]? {
        let ns = s as NSString
        guard let m = r.firstMatch(in: s, range: NSRange(location: 0, length: ns.length)) else { return nil }
        return (0..<m.numberOfRanges).map { m.range(at: $0).location == NSNotFound ? "" : ns.substring(with: m.range(at: $0)) }
    }

    private static func parseLines(_ lines: [String]) -> [PRMdBlock] {
        var out: [PRMdBlock] = []
        var para: [String] = []
        func flush() {
            let s = para.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
            para = []
            guard !s.isEmpty else { return }
            if let g = groups(onlyImage, s) {
                let alt = g[1].isEmpty ? (attr("alt", in: g[3]) ?? "") : g[1]
                let src = g[2].isEmpty ? (attr("src", in: g[3]) ?? "") : g[2]
                if let u = safeImage(src) { out.append(.image(alt: alt, url: u)); return }
            }
            let text = inline(s)
            if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { out.append(.paragraph(text)) }
        }
        var i = 0
        while i < lines.count {
            let line = lines[i]
            let t = line.trimmingCharacters(in: .whitespaces)
            if t.isEmpty { flush(); i += 1; continue }
            if t.hasPrefix("```") || t.hasPrefix("~~~") {
                flush()
                let f = String(t.prefix(3))
                var body: [String] = []
                i += 1
                while i < lines.count, !lines[i].trimmingCharacters(in: .whitespaces).hasPrefix(f) { body.append(lines[i]); i += 1 }
                i += 1
                out.append(.code(body.joined(separator: "\n")))
                continue
            }
            if let g = groups(headingLine, line) { flush(); out.append(.heading(g[1].count, inline(g[2]))); i += 1; continue }
            if matches(ruleLine, line) { flush(); out.append(.rule); i += 1; continue }
            if line.contains("|"), i + 1 < lines.count, lines[i + 1].contains("-"), matches(tableSep, lines[i + 1]), cells(lines[i + 1]).count >= 1, cells(line).count >= 1 {
                flush()
                let header = cells(line)
                var rows: [[String]] = []
                i += 2
                while i < lines.count, lines[i].contains("|"), !lines[i].trimmingCharacters(in: .whitespaces).isEmpty, rows.count < maxTableRows {
                    var r = cells(lines[i])
                    if r.count < header.count { r += Array(repeating: "", count: header.count - r.count) }
                    rows.append(Array(r.prefix(header.count)))
                    i += 1
                }
                out.append(.table(header: header, rows: rows))
                continue
            }
            if t.hasPrefix(">") {
                flush()
                var inner: [String] = []
                while i < lines.count, lines[i].trimmingCharacters(in: .whitespaces).hasPrefix(">") {
                    var l = lines[i].trimmingCharacters(in: .whitespaces).dropFirst()
                    if l.hasPrefix(" ") { l = l.dropFirst() }
                    inner.append(String(l))
                    i += 1
                }
                out.append(.quote(parseLines(inner)))
                continue
            }
            if matches(listLine, line) {
                flush()
                var items: [PRMdListItem] = []
                while i < lines.count {
                    guard let g = groups(listLine, lines[i]) else {
                        // A continuation: indented text under the last item.
                        let l = lines[i]
                        if !items.isEmpty, !l.trimmingCharacters(in: .whitespaces).isEmpty, l.hasPrefix(" ") || l.hasPrefix("\t") {
                            items[items.count - 1].text += "\n" + inline(l.trimmingCharacters(in: .whitespaces))
                            i += 1
                            continue
                        }
                        break
                    }
                    let indent = g[1].replacingOccurrences(of: "\t", with: "    ").count
                    var body = g[3]
                    var marker = g[2].first.map { "-*+".contains($0) } == true ? "•" : g[2]
                    if body.hasPrefix("[ ] ") { marker = "☐"; body = String(body.dropFirst(4)) }
                    else if body.lowercased().hasPrefix("[x] ") { marker = "☑"; body = String(body.dropFirst(4)) }
                    items.append(PRMdListItem(level: min(indent / 2, 4), marker: marker, text: inline(body)))
                    i += 1
                }
                out.append(.list(items))
                continue
            }
            para.append(line)
            i += 1
        }
        flush()
        return out
    }

    /// A table row's cells, split on `|` that isn't escaped (`\|`), edges trimmed.
    static func cells(_ line: String) -> [String] {
        var t = line.trimmingCharacters(in: .whitespaces)
        if t.hasPrefix("|") { t.removeFirst() }
        if t.hasSuffix("|"), !t.hasSuffix("\\|") { t.removeLast() }
        var out: [String] = []
        var cur = ""
        var esc = false
        for ch in t {
            if esc { cur.append(ch == "|" ? "|" : "\\\(ch)"); esc = false }
            else if ch == "\\" { esc = true }
            else if ch == "|" { out.append(cur); cur = "" }
            else { cur.append(ch) }
        }
        if esc { cur.append("\\") }
        out.append(cur)
        return out.map { inline($0.trimmingCharacters(in: .whitespaces)) }
    }

    // MARK: Inline

    /// Inline HTML and links made safe: the result is plain markdown (bold, italic, code, strike, `[text](url)` with a
    /// safe URL) and text, never a tag.
    static func inline(_ s: String) -> String {
        var t = s
        t = autolink.stringByReplacingMatches(in: t, range: NSRange(t.startIndex..., in: t), withTemplate: "$1")
        t = brTag.stringByReplacingMatches(in: t, range: NSRange(t.startIndex..., in: t), withTemplate: "\n")
        t = replace(relTime, in: t) { m, ns in
            let inner = ns.substring(with: m.range(at: 2)).trimmingCharacters(in: .whitespacesAndNewlines)
            return inner.isEmpty ? (attr("datetime", in: ns.substring(with: m.range(at: 1))) ?? "") : inner
        }
        t = replace(anchor, in: t) { m, ns in
            let text = ns.substring(with: m.range(at: 2))
            guard let href = attr("href", in: ns.substring(with: m.range(at: 1))), let u = safeLink(href) else { return text }
            return "[\(escapeLabel(text))](\(u.absoluteString.replacingOccurrences(of: ")", with: "%29")))"
        }
        t = replace(imgTag, in: t) { m, ns in
            let a = ns.substring(with: m.range(at: 1))
            let alt = attr("alt", in: a) ?? ""
            guard let src = attr("src", in: a), let u = safeImage(src) else { return alt }
            return "[\(escapeLabel(alt.isEmpty ? "image" : alt))](\(u.absoluteString.replacingOccurrences(of: ")", with: "%29")))"
        }
        for (open, close, mark) in [("b", "b", "**"), ("strong", "strong", "**"), ("i", "i", "*"), ("em", "em", "*"), ("code", "code", "`"), ("tt", "tt", "`"), ("kbd", "kbd", "`"), ("del", "del", "~~"), ("s", "s", "~~"), ("strike", "strike", "~~")] {
            let r = rx("<\(open)(?:\\s[^>]*)?>(.*?)</\(close)\\s*>", [.caseInsensitive, .dotMatchesLineSeparators])
            t = r.stringByReplacingMatches(in: t, range: NSRange(t.startIndex..., in: t), withTemplate: "\(mark)$1\(mark)")
        }
        t = anyTag.stringByReplacingMatches(in: t, range: NSRange(t.startIndex..., in: t), withTemplate: "")
        // Markdown links and images: only a safe URL stays a link; an image is its alt text (a standalone one is a block).
        t = replace(mdLink, in: t) { m, ns in
            let bang = ns.substring(with: m.range(at: 1)) == "!"
            let label = ns.substring(with: m.range(at: 2))
            let url = ns.substring(with: m.range(at: 3))
            if bang { return safeImage(url) != nil ? "[\(label.isEmpty ? "image" : label)](\(url))" : label }
            guard safeLink(url) != nil else { return label }
            return ns.substring(with: m.range)
        }
        return decode(t)
    }

    private static func escapeLabel(_ s: String) -> String { s.replacingOccurrences(of: "[", with: "\\[").replacingOccurrences(of: "]", with: "\\]") }

    private static func decode(_ s: String) -> String {
        guard s.contains("&") else { return s }
        var t = s
        for (e, c) in [("&lt;", "<"), ("&gt;", ">"), ("&quot;", "\""), ("&#39;", "'"), ("&apos;", "'"), ("&nbsp;", " "), ("&amp;", "&")] { t = t.replacingOccurrences(of: e, with: c) }
        return t
    }

    /// The inline markdown as styled text. A link that isn't `http`, `https` or `mailto` is dropped here too, whatever got this far.
    static func attributed(_ s: String) -> AttributedString {
        let opts = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        var a = (try? AttributedString(markdown: s, options: opts)) ?? AttributedString(s)
        let bad = a.runs.compactMap { run -> Range<AttributedString.Index>? in
            guard let l = run.link, safeLink(l.absoluteString) == nil else { return nil }
            return run.range
        }
        for r in bad { a[r].link = nil }
        return a
    }
}

private extension String {
    var nonEmpty: String? { isEmpty ? nil : self }
}
