import Foundation

// Session and PR references in chat text, found so the chat can draw them as chips.
// Pure Foundation (no store, no SwiftUI) so the rules are unit-tested in `Tests/ShephrdTests/ChatRefsTests.swift`.

/// What a reference in the text points at.
enum ChatRef: Hashable {
    /// A herdr tab or pane id the agent cites, `wH:tCC` / `w12Y:p15T`.
    case session(id: String)
    /// A Session's name written out, "Watcher Guru hourly feed source", as it was matched (the caller resolves it).
    case sessionName(String)
    /// A PR number: `#2532`, `PR #32`, `#2,508`. `explicit` when "PR" or "pull request" came before it.
    case pr(number: Int, explicit: Bool)
    /// An HTML artifact id, `art-1a2b3c4d5e6f` (opens the in-app viewer).
    case artifact(id: String)
}

struct ChatRefMatch: Hashable {
    var ref: ChatRef
    /// The whole range the chip replaces, including brackets it absorbed: `(wH:tCC)` → all 9 characters.
    var range: NSRange
    /// The reference itself, without brackets.
    var inner: NSRange
}

/// What the text is checked against. Only references that resolve become chips; everything else stays plain text.
struct ChatRefContext {
    /// A tab or pane id that is in the fleet.
    var isSession: (String) -> Bool = { _ in false }
    /// Session names to look for. Names of one word, or under 4 characters, match only inside brackets.
    var sessionNames: [String] = []
    /// A PR number that resolves (`explicit`: written as "PR #n", so a repo from context is enough).
    var isPR: (_ number: Int, _ explicit: Bool) -> Bool = { _, _ in false }
    /// An artifact id the app knows (`art-…`).
    var isArtifact: (String) -> Bool = { _ in false }
}

enum ChatRefs {
    /// A herdr tab or pane id, `wH:tCC` / `w12Y:p15T`.
    static let sessionIdPattern = try! NSRegularExpression(pattern: #"(?<![\w:/@])(w[A-Za-z0-9]{1,8}:[tp][A-Za-z0-9]{1,8})(?![\w:])"#)

    /// `#2532`, `PR #32`, `PR#32`, `pull request #7`, `#2,508`. Not `##2`, `&#123;`, `/#12` (URL anchors), `#0…`, or
    /// `#12ab` / `#fff` (hex colors). Group 1 is the "PR" prefix, group 2 the number.
    static let prPattern = try! NSRegularExpression(
        pattern: #"(?<![\w#&/])(?:((?i:pull request|PR))\s?)?#(?!0)(\d{1,3}(?:,\d{3})+|\d+)(?![\w])(?!,\d)"#)

    /// Every reference in `text` that the context resolves, left to right, never overlapping, none touching `skipping`
    /// (inline code, links markdown already made).
    static func find(in text: String, skipping: [NSRange] = [], context: ChatRefContext) -> [ChatRefMatch] {
        let ns = text as NSString
        let full = NSRange(location: 0, length: ns.length)
        var found: [ChatRefMatch] = []

        for m in sessionIdPattern.matches(in: text, range: full) {
            let id = ns.substring(with: m.range(at: 1))
            guard context.isSession(id) else { continue }
            found.append(absorbingBrackets(.session(id: id), m.range(at: 1), in: ns))
        }

        if let names = namePattern(context.sessionNames) {
            for m in names.matches(in: text, range: full) {
                let inner = m.range
                let match = absorbingBrackets(.sessionName(ns.substring(with: inner)), inner, in: ns)
                let name = ns.substring(with: inner)
                let loose = name.count >= 4 && name.contains(" ")
                if !loose && match.range == inner { continue }
                found.append(match)
            }
        }

        for m in prPattern.matches(in: text, range: full) {
            let digits = ns.substring(with: m.range(at: 2)).replacingOccurrences(of: ",", with: "")
            guard let n = Int(digits) else { continue }
            let explicit = m.range(at: 1).location != NSNotFound
            guard context.isPR(n, explicit) else { continue }
            found.append(absorbingBrackets(.pr(number: n, explicit: explicit), m.range, in: ns))
        }

        for m in Artifact.idPattern.matches(in: text, range: full) {
            let id = ns.substring(with: m.range(at: 1))
            guard context.isArtifact(id) else { continue }
            found.append(absorbingBrackets(.artifact(id: id), m.range(at: 1), in: ns))
        }

        // Left to right, longest first at a position; drop overlaps and anything in a skipped range.
        found.sort { $0.range.location != $1.range.location ? $0.range.location < $1.range.location : $0.range.length > $1.range.length }
        var out: [ChatRefMatch] = []
        var end = 0
        for f in found where f.range.location >= end {
            if skipping.contains(where: { NSIntersectionRange($0, f.inner).length > 0 }) { continue }
            out.append(f)
            end = NSMaxRange(f.range)
        }
        return out
    }

    /// `(x)` or `[x]` around the reference, directly: the chip takes the brackets too.
    static func absorbingBrackets(_ ref: ChatRef, _ inner: NSRange, in ns: NSString) -> ChatRefMatch {
        let start = inner.location, end = NSMaxRange(inner)
        if start > 0, end < ns.length {
            let open = ns.substring(with: NSRange(location: start - 1, length: 1))
            let close = ns.substring(with: NSRange(location: end, length: 1))
            if (open == "(" && close == ")") || (open == "[" && close == "]") {
                return ChatRefMatch(ref: ref, range: NSRange(location: start - 1, length: inner.length + 2), inner: inner)
            }
        }
        return ChatRefMatch(ref: ref, range: inner, inner: inner)
    }

    /// One case-insensitive alternation of the names, longest first, on word boundaries.
    static func namePattern(_ names: [String]) -> NSRegularExpression? {
        let usable = Set(names.map { $0.trimmingCharacters(in: .whitespaces) }.filter { $0.count >= 3 })
        guard !usable.isEmpty else { return nil }
        // Every message of a chat asks for the same names: compile the alternation (one branch per Session, so
        // hundreds) once, not once per message per redraw.
        nameCacheLock.lock(); defer { nameCacheLock.unlock() }
        if let hit = nameCache, hit.names == usable { return hit.pattern }
        let alternation = usable.sorted { $0.count > $1.count }.map(NSRegularExpression.escapedPattern(for:)).joined(separator: "|")
        let pattern = try? NSRegularExpression(pattern: #"(?<![\w])(?:"# + alternation + #")(?![\w])"#, options: [.caseInsensitive])
        nameCache = (usable, pattern)
        return pattern
    }

    private static let nameCacheLock = NSLock()
    nonisolated(unsafe) private static var nameCache: (names: Set<String>, pattern: NSRegularExpression?)?

    /// Ranges of inline code in markdown-parsed text (in `String(attr.characters)` UTF-16 offsets): chips never go there.
    static func codeRanges(in attr: AttributedString) -> [NSRange] {
        var out: [NSRange] = []
        var offset = 0
        for run in attr.runs {
            let len = String(attr[run.range].characters).utf16.count
            if run.inlinePresentationIntent?.contains(.code) == true { out.append(NSRange(location: offset, length: len)) }
            offset += len
        }
        return out
    }

    /// Ranges that are already links (markdown `[x](url)`), same offsets as `codeRanges`.
    static func linkRanges(in attr: AttributedString) -> [NSRange] {
        var out: [NSRange] = []
        var offset = 0
        for run in attr.runs {
            let len = String(attr[run.range].characters).utf16.count
            if run.link != nil { out.append(NSRange(location: offset, length: len)) }
            offset += len
        }
        return out
    }

    /// "2508" → "2,508", the way the app writes PR numbers.
    static func formatted(_ n: Int) -> String {
        let f = NumberFormatter()
        f.numberStyle = .decimal
        f.locale = Locale(identifier: "en_US")
        return f.string(from: NSNumber(value: n)) ?? String(n)
    }
}
