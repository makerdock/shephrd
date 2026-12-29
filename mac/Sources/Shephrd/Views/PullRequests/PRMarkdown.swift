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
    /// A paragraph that is only `[![alt](src)](href)` with no size hint (a linked screenshot): the image is the click target.
    case linkedImage(alt: String, url: URL, href: URL)
    case rule
}

struct PRMdListItem: Hashable, Sendable {
    var level: Int
    /// "1." for an ordered list, "•" for a bullet, "☐" / "☑" for a task.
    var marker: String
    var text: String
}

/// An inline image, already vetted: `url` is `https`, `href` (the link around it) is `http` / `https` / `mailto`.
/// The image is decorative: the text next to it (or, for a lone linked image, the alt text added as a link) is what is clicked.
struct PRMdImage: Hashable, Sendable {
    var alt: String
    var url: URL
    var href: URL?
    /// The `width=` / `height=` the author gave, in points (0 never; nil when absent).
    var width: Int?
    var height: Int?
    /// The text right after the image already says the alt ("Ready" icon, then "Ready"): do not show the alt as a fallback.
    var altRepeated: Bool = false
}

/// A piece of inline content: markdown text (bold, code, safe links) or an image.
enum PRMdSpan: Hashable, Sendable {
    case text(String)
    case image(PRMdImage)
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
    static let maxLinkDepth = 4
    static let maxInlineImages = 60
    static let maxImageHeight = 240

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
        for i in 1...3 where m.range(at: i).location != NSNotFound { return decode((attrs as NSString).substring(with: m.range(at: i))) }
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
            if case .image(let im)? = rawSpans(text).first, rawSpans(text).count == 1, let href = im.href, im.width == nil, im.height == nil {
                out.append(.linkedImage(alt: im.alt, url: im.url, href: href))
                return
            }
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

    /// Inline HTML and links made safe: the result is canonical markdown (bold, italic, code, strike, `[text](url)` with a
    /// safe URL, `![alt](https-url "=WxH")` for an image, `[![alt](src)](href)` for a linked one) and text, never a tag.
    /// `spans(_:)` reads it back as text and images.
    static func inline(_ s: String) -> String {
        var t = s
        t = autolink.stringByReplacingMatches(in: t, range: NSRange(t.startIndex..., in: t), withTemplate: "$1")
        t = brTag.stringByReplacingMatches(in: t, range: NSRange(t.startIndex..., in: t), withTemplate: "\n")
        t = replace(relTime, in: t) { m, ns in
            let inner = ns.substring(with: m.range(at: 2)).trimmingCharacters(in: .whitespacesAndNewlines)
            return inner.isEmpty ? (attr("datetime", in: ns.substring(with: m.range(at: 1))) ?? "") : inner
        }
        // Images first, so an `<a>` around one (or around a `<picture>`) reads as a markdown link around a markdown image.
        t = replace(imgTag, in: t) { m, ns in
            let a = ns.substring(with: m.range(at: 1))
            let alt = plainAlt(attr("alt", in: a) ?? "")
            guard let src = attr("src", in: a), !src.isEmpty else { return alt }
            return "![\(alt)](\(destText(src))\(sizeTitle(width: attr("width", in: a), height: attr("height", in: a))))"
        }
        t = replace(anchor, in: t) { m, ns in
            let text = ns.substring(with: m.range(at: 2))
            guard let href = attr("href", in: ns.substring(with: m.range(at: 1))), safeLink(href) != nil else { return text }
            let label = text.contains("![") ? text : escapeLabel(text)
            return "[\(label)](\(destText(href)))"
        }
        for (open, close, mark) in [("b", "b", "**"), ("strong", "strong", "**"), ("i", "i", "*"), ("em", "em", "*"), ("code", "code", "`"), ("tt", "tt", "`"), ("kbd", "kbd", "`"), ("del", "del", "~~"), ("s", "s", "~~"), ("strike", "strike", "~~")] {
            let r = rx("<\(open)(?:\\s[^>]*)?>(.*?)</\(close)\\s*>", [.caseInsensitive, .dotMatchesLineSeparators])
            t = r.stringByReplacingMatches(in: t, range: NSRange(t.startIndex..., in: t), withTemplate: "\(mark)$1\(mark)")
        }
        t = anyTag.stringByReplacingMatches(in: t, range: NSRange(t.startIndex..., in: t), withTemplate: "")
        // Links and images: only a safe URL stays; a bare https URL becomes a link (as on GitHub).
        return decode(sanitize(t, linkify: true, depth: 0))
    }

    private static func escapeLabel(_ s: String) -> String { s.replacingOccurrences(of: "[", with: "\\[").replacingOccurrences(of: "]", with: "\\]") }

    /// Alt text as one plain line: no brackets, no newlines.
    private static func plainAlt(_ s: String) -> String {
        s.replacingOccurrences(of: "\n", with: " ").replacingOccurrences(of: "[", with: "(").replacingOccurrences(of: "]", with: ")")
            .replacingOccurrences(of: "\\", with: "").trimmingCharacters(in: .whitespaces)
    }

    /// A URL written into markdown: spaces, parentheses and angle brackets encoded so the scanner reads it whole.
    private static func destText(_ raw: String) -> String {
        raw.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: " ", with: "%20").replacingOccurrences(of: "(", with: "%28").replacingOccurrences(of: ")", with: "%29")
            .replacingOccurrences(of: "<", with: "%3C").replacingOccurrences(of: ">", with: "%3E").replacingOccurrences(of: "\"", with: "%22")
    }

    private static func canon(_ u: URL) -> String { destText(u.absoluteString) }

    /// ` "=WxH"` from `width=` / `height=` ("20", "20px"), or "".
    private static func sizeTitle(width: String?, height: String?) -> String {
        func n(_ s: String?) -> Int { Int(String((s ?? "").prefix { $0.isNumber }.prefix(4))) ?? 0 }
        let w = n(width), h = n(height)
        return w > 0 || h > 0 ? " \"=\(w)x\(h)\"" : ""
    }

    /// The `(w, h)` back out of a `=WxH` title; nil for a part that is absent.
    static func parseSize(_ title: String) -> (Int?, Int?) {
        guard title.hasPrefix("="), title.count <= 12, title.dropFirst().allSatisfy({ $0.isNumber || $0 == "x" }) else { return (nil, nil) }
        let parts = title.dropFirst().split(separator: "x", omittingEmptySubsequences: false)
        guard parts.count == 2 else { return (nil, nil) }
        let w = Int(parts[0]).flatMap { $0 > 0 ? $0 : nil }
        let h = Int(parts[1]).flatMap { $0 > 0 ? $0 : nil }
        return (w, h)
    }

    // MARK: Link scanner

    private struct LinkTok {
        var image: Bool
        var label: [Character]
        var dest: String
        var title: String
        var end: Int
    }

    /// `[label](dest "title")` or `![alt](src "title")` starting at `start`: balanced brackets in the label, balanced
    /// parentheses (or `<…>`) in the destination. nil when it is not one.
    private static func linkTok(_ c: [Character], _ start: Int) -> LinkTok? {
        var i = start
        var image = false
        if c[i] == "!" {
            guard i + 1 < c.count, c[i + 1] == "[" else { return nil }
            image = true
            i += 1
        }
        guard c[i] == "[" else { return nil }
        var depth = 0
        var j = i
        while j < c.count {
            let ch = c[j]
            if ch == "\\" { j += 2; continue }
            if ch == "[" {
                depth += 1
                if depth > maxLinkDepth { return nil }
            } else if ch == "]" {
                depth -= 1
                if depth == 0 { break }
            }
            j += 1
        }
        guard j + 1 < c.count, c[j] == "]", c[j + 1] == "(" else { return nil }
        let label = Array(c[(i + 1)..<j])
        var k = j + 2
        while k < c.count, c[k] == " " || c[k] == "\n" { k += 1 }
        var dest = ""
        if k < c.count, c[k] == "<" {
            k += 1
            while k < c.count, c[k] != ">", c[k] != "\n" { dest.append(c[k]); k += 1 }
            guard k < c.count, c[k] == ">" else { return nil }
            k += 1
        } else {
            var parens = 0
            while k < c.count {
                let ch = c[k]
                if ch == " " || ch == "\n" || ch == "\t" { break }
                if ch == "(" {
                    parens += 1
                } else if ch == ")" {
                    if parens == 0 { break }
                    parens -= 1
                }
                dest.append(ch)
                k += 1
            }
        }
        while k < c.count, c[k] == " " || c[k] == "\n" { k += 1 }
        var title = ""
        if k < c.count, c[k] == "\"" {
            k += 1
            while k < c.count, c[k] != "\"" { title.append(c[k]); k += 1 }
            guard k < c.count else { return nil }
            k += 1
            while k < c.count, c[k] == " " { k += 1 }
        }
        guard k < c.count, c[k] == ")" else { return nil }
        return LinkTok(image: image, label: label, dest: dest, title: title, end: k + 1)
    }

    /// The index after the code span that starts at `i` (its closing run), or after just the opening run when it never closes.
    private static func codeSpanEnd(_ c: [Character], _ i: Int) -> Int {
        var n = 0
        while i + n < c.count, c[i + n] == "`" { n += 1 }
        var k = i + n
        while k < c.count {
            if c[k] == "`" {
                var m = 0
                while k + m < c.count, c[k + m] == "`" { m += 1 }
                if m == n { return k + m }
                k += m
            } else {
                k += 1
            }
        }
        return i + n
    }

    /// The end of a bare `http(s)://` URL that starts at `i`, without the punctuation that ends a sentence; nil when there is none.
    private static func bareURLEnd(_ c: [Character], _ i: Int) -> Int? {
        let head = String(c[i..<min(i + 8, c.count)]).lowercased()
        let schemeLen = head.hasPrefix("https://") ? 8 : head.hasPrefix("http://") ? 7 : 0
        guard schemeLen > 0 else { return nil }
        var j = i + schemeLen
        while j < c.count, !c[j].isWhitespace, !"<>\"`".contains(c[j]) { j += 1 }
        while j > i + schemeLen {
            let last = c[j - 1]
            if ".,;:!?'*_~".contains(last) { j -= 1; continue }
            if last == ")" {
                let url = c[i..<j]
                if url.filter({ $0 == ")" }).count > url.filter({ $0 == "(" }).count { j -= 1; continue }
            }
            break
        }
        return j > i + schemeLen ? j : nil
    }

    private static func isWordChar(_ ch: Character) -> Bool { ch.isLetter || ch.isNumber || ch == "_" }

    /// Keeps a link or image only with a safe URL (the label or alt stays otherwise), rewrites it in one canonical form,
    /// and turns a bare URL into a link when `linkify`.
    private static func sanitize(_ s: String, linkify: Bool, depth: Int) -> String {
        let c = Array(s)
        var out = ""
        var i = 0
        while i < c.count {
            let ch = c[i]
            if ch == "`" {
                let end = codeSpanEnd(c, i)
                out += String(c[i..<end])
                i = end
                continue
            }
            if ch == "\\", i + 1 < c.count {
                out.append(ch)
                out.append(c[i + 1])
                i += 2
                continue
            }
            if ch == "[" || (ch == "!" && i + 1 < c.count && c[i + 1] == "["), depth < maxLinkDepth, let t = linkTok(c, i) {
                out += renderTok(t, depth: depth)
                i = t.end
                continue
            }
            if linkify, ch == "h" || ch == "H", i == 0 || !isWordChar(c[i - 1]), let end = bareURLEnd(c, i) {
                let raw = String(c[i..<end])
                if let u = safeLink(raw) { out += "[\(escapeLabel(raw))](\(canon(u)))" } else { out += raw }
                i = end
                continue
            }
            out.append(ch)
            i += 1
        }
        return out
    }

    private static func renderTok(_ t: LinkTok, depth: Int) -> String {
        let label = sanitize(String(t.label), linkify: false, depth: depth + 1)
        if t.image {
            let alt = plainAlt(String(t.label))
            guard let u = safeImage(t.dest) else { return alt }
            let (w, h) = parseSize(t.title)
            let hint = w != nil || h != nil ? " \"=\(w ?? 0)x\(h ?? 0)\"" : ""
            return "![\(alt)](\(canon(u))\(hint))"
        }
        guard let u = safeLink(t.dest) else { return label }
        let shown = label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? escapeLabel(u.absoluteString) : label
        return "[\(shown)](\(canon(u)))"
    }

    // MARK: Spans

    /// The canonical inline markdown (`inline(_:)`) as text and images, for drawing. An image whose alt the next text
    /// already says is marked `altRepeated`; a linked image with no text beside it gets its alt as a link right after it.
    static func spans(_ s: String) -> [PRMdSpan] {
        var merged: [PRMdSpan] = []
        for sp in rawSpans(s) {
            if case .text(let a) = sp, case .text(let b)? = merged.last {
                merged[merged.count - 1] = .text(b + a)
            } else {
                merged.append(sp)
            }
        }
        func textOf(_ i: Int) -> String? {
            guard i >= 0, i < merged.count, case .text(let t) = merged[i] else { return nil }
            return t
        }
        func hasText(_ i: Int) -> Bool { (textOf(i) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false }
        var out: [PRMdSpan] = []
        for (i, sp) in merged.enumerated() {
            guard case .image(var im) = sp else { out.append(sp); continue }
            if !im.alt.isEmpty, let next = textOf(i + 1), leadingPlain(next).lowercased().hasPrefix(im.alt.lowercased()) { im.altRepeated = true }
            out.append(.image(im))
            if let href = im.href, !hasText(i - 1), !hasText(i + 1) {
                im.altRepeated = false
                out[out.count - 1] = .image(im)
                out.append(.text(" [\(escapeLabel(im.alt.isEmpty ? "link" : im.alt))](\(canon(href)))"))
            }
        }
        return out
    }

    /// The text with markdown's leading marks (`[`, `*`, `_`, backtick, spaces) skipped: what the reader sees first.
    private static func leadingPlain(_ s: String) -> String { String(s.drop { "[*_` \n".contains($0) }) }

    /// Text and images as they stand, a link around images carried onto them, before the alt and link rules in `spans`.
    static func rawSpans(_ s: String, depth: Int = 0) -> [PRMdSpan] {
        let c = Array(s)
        var out: [PRMdSpan] = []
        var text = ""
        var images = 0
        var i = 0
        func flush() { if !text.isEmpty { out.append(.text(text)); text = "" } }
        while i < c.count {
            let ch = c[i]
            if ch == "`" {
                let end = codeSpanEnd(c, i)
                text += String(c[i..<end])
                i = end
                continue
            }
            if ch == "\\", i + 1 < c.count {
                text.append(ch)
                text.append(c[i + 1])
                i += 2
                continue
            }
            if ch == "[" || (ch == "!" && i + 1 < c.count && c[i + 1] == "["), let t = linkTok(c, i) {
                if t.image {
                    let alt = plainAlt(String(t.label))
                    if images >= maxInlineImages {
                        text += alt
                        i = t.end
                        continue
                    }
                    if let u = safeImage(t.dest) {
                        let (w, h) = parseSize(t.title)
                        flush()
                        out.append(.image(PRMdImage(alt: alt, url: u, href: nil, width: w, height: h)))
                        images += 1
                        i = t.end
                        continue
                    }
                } else if depth < 3, t.label.contains("!"), String(t.label).contains("![") {
                    let href = safeLink(t.dest)
                    flush()
                    for sp in rawSpans(String(t.label), depth: depth + 1) {
                        switch sp {
                        case .image(var im):
                            if im.href == nil { im.href = href }
                            out.append(.image(im))
                            images += 1
                        case .text(let tx):
                            if let href = href, !tx.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                                out.append(.text("[\(tx)](\(canon(href)))"))
                            } else {
                                out.append(.text(tx))
                            }
                        }
                    }
                    i = t.end
                    continue
                }
            }
            text.append(ch)
            i += 1
        }
        flush()
        return out
    }

    /// The words a screen reader says for inline content: text as written, an image as its alt.
    static func plainText(_ spans: [PRMdSpan]) -> String {
        spans.map { sp -> String in
            switch sp {
            case .text(let s): return String(attributed(s).characters)
            case .image(let im): return im.altRepeated ? "" : im.alt
            }
        }.joined()
    }

    /// The size an inline image is drawn at: the text line high (a badge, an icon) unless the author gave a size, and
    /// never taller than `maxImageHeight` or wider than 320 pt. `natural` (the bitmap's size) fixes the aspect once loaded.
    static func imageSize(_ im: PRMdImage, natural: CGSize?, line: CGFloat) -> CGSize {
        let cap = CGFloat(maxImageHeight)
        var h: CGFloat = line
        if let ih = im.height {
            h = min(max(CGFloat(ih), 10), cap)
        } else if let iw = im.width, let n = natural, n.width > 0 {
            h = min(max(CGFloat(iw) * n.height / n.width, 10), cap)
        }
        var w: CGFloat = h
        if let n = natural, n.width > 0, n.height > 0 {
            w = h * n.width / n.height
        } else if let iw = im.width {
            w = CGFloat(iw)
        }
        let width = min(max(w, 1), 320)
        return CGSize(width: width, height: h)
    }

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
