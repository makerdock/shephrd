import Foundation

/// What a piece of a shell command is, for colouring (`ShellPalette`).
enum ShellTokenKind: UInt8, Hashable, Sendable {
    case space, plain, command, subcommand, flag, string, op, path, variable, comment
}

struct ShellToken: Hashable, Sendable {
    var kind: ShellTokenKind
    var text: String
}

/// One line of the formatted command: a segment between top-level `&&`, `||`, `;` and `|`.
struct ShellRow: Hashable, Sendable {
    /// The operator that led into this segment (`&&`, `|`, …). Nil on the first row, and on a row that began at a newline.
    var op: ShellToken?
    /// The segment's tokens, with no leading or trailing space.
    var tokens: [ShellToken]
    /// False only for the first row.
    var continuation: Bool
}

/// A Bash command split into rows and tokens by a small tokenizer (not a full parser: it knows quotes, `$(…)`, backticks,
/// `${…}`, heredocs, comments, redirects and the top-level operators). Anything it can't close (an open quote, `$(`, a
/// heredoc with no terminator) or that is huge comes back `isPlain`, to be drawn as one plain monospace string.
/// Every character of `original` is in `rows` in order; only the white space beside a split operator becomes a row break.
struct ShellCommand: Hashable, Sendable {
    var original: String
    var rows: [ShellRow]
    var isPlain: Bool

    static func plain(_ s: String) -> ShellCommand { ShellCommand(original: s, rows: [], isPlain: true) }

    /// The command from its rows, rows joined by newlines. For tests: no character is dropped or reordered.
    var flattened: String {
        rows.map { r in
            (r.op.map { $0.text + " " } ?? "") + r.tokens.map(\.text).joined()
        }.joined(separator: "\n")
    }

    /// Commands past this many bytes aren't tokenized: they draw as plain text (they are a pasted blob, not a command line).
    static let maxBytes = 20_000

    static func parse(_ command: String) -> ShellCommand {
        guard !command.isEmpty, command.utf8.count <= maxBytes, !command.utf8.contains(13) else { return .plain(command) }
        var p = ShellParser(Array(command))
        guard p.run(), !p.rows.isEmpty else { return .plain(command) }
        return ShellCommand(original: command, rows: p.rows, isPlain: false)
    }
}

/// Tokenize once per command, cache the result: the step list re-evaluates its rows often.
enum ShellCommandCache {
    private final class Box: @unchecked Sendable {
        let value: ShellCommand
        init(_ v: ShellCommand) { value = v }
    }

    private static let cache: NSCache<NSString, Box> = {
        let c = NSCache<NSString, Box>()
        c.countLimit = 512
        return c
    }()

    static func parse(_ command: String) -> ShellCommand {
        let key = command as NSString
        if let hit = cache.object(forKey: key) { return hit.value }
        let parsed = ShellCommand.parse(command)
        if command.utf8.count <= ShellCommand.maxBytes { cache.setObject(Box(parsed), forKey: key) }
        return parsed
    }
}

private struct ShellParser {
    let c: [Character]
    var i = 0
    var rows: [ShellRow] = []
    var cur: [ShellToken] = []
    var lead: ShellToken?
    /// Group depth of `( … )`: nothing splits inside one.
    var depth = 0
    /// The segment's command (first word, after env assignments), and whether its subcommand has been seen.
    var command: String?
    var sawSub = false
    var heredocs: [(delim: String, stripTabs: Bool)] = []
    /// The kind a redirect's target word takes (`2>/dev/null` is one operator-coloured piece).
    var forced: ShellTokenKind?

    init(_ chars: [Character]) { c = chars }

    /// Tools whose first plain word is a subcommand.
    static let subcommandTools: Set<String> = [
        "git", "npm", "npx", "pnpm", "yarn", "bun", "docker", "podman", "kubectl", "helm", "cargo", "swift", "xcrun", "gh",
        "brew", "go", "pip", "pip3", "uv", "systemctl", "journalctl", "nomac", "herdr", "instabox", "terraform", "make",
        "apt", "apt-get", "dnf", "nix", "deno", "mix", "bundle", "rake", "gcloud", "aws", "az", "vercel", "railway", "fly",
    ]
    /// Words after which the next word is a command again.
    static let prefixes: Set<String> = [
        "if", "then", "else", "elif", "do", "while", "until", "time", "sudo", "env", "exec", "nohup", "command", "nice",
        "xargs", "!", "{", "watch", "timeout",
    ]
    /// Words that end a command without starting one.
    static let keywords: Set<String> = ["fi", "done", "esac", "}", "for", "case", "in", "select", "function"]

    // MARK: Driver

    mutating func run() -> Bool {
        let n = c.count
        while i < n {
            let ch = c[i]
            switch ch {
            case " ", "\t":
                var j = i
                while j < n, c[j] == " " || c[j] == "\t" { j += 1 }
                if !cur.isEmpty { cur.append(ShellToken(kind: .space, text: String(c[i..<j]))) }
                i = j
            case "\n":
                i += 1
                if !readHeredocBodies() { return false }
                if depth == 0 { endRow(next: nil, keepLead: true) } else if !cur.isEmpty { cur.append(ShellToken(kind: .space, text: " ")) }
                resetSegment()
            case "\\":
                if i + 1 < n, c[i + 1] == "\n" {
                    cur.append(ShellToken(kind: .plain, text: "\\"))
                    cur.append(ShellToken(kind: .space, text: " "))
                    i += 2
                } else if !word() { return false }
            case "#":
                var j = i
                while j < n, c[j] != "\n" { j += 1 }
                cur.append(ShellToken(kind: .comment, text: String(c[i..<j])))
                i = j
            case "&", "|", ";":
                if !separator() { return false }
            case "(", ")":
                if ch == "(" { depth += 1 } else { depth -= 1 }
                if depth < 0 { return false }
                cur.append(ShellToken(kind: .op, text: String(ch)))
                i += 1
                resetSegment()
            case "<", ">":
                if !redirect() { return false }
            default:
                if ch.isASCII, ch.isNumber, redirectAfterDigits() { if !redirect() { return false } } else if !word() { return false }
            }
        }
        guard depth == 0, heredocs.isEmpty else { return false }
        endRow(next: nil, keepLead: false)
        return true
    }

    mutating func resetSegment() { command = nil; sawSub = false; forced = nil }

    /// Ends the current row; `next` is the operator that leads the following one. An empty row is dropped, unless an
    /// operator led into it (a trailing `;`) and `keepLead` is off: at a newline that operator stays for the next line.
    mutating func endRow(next: ShellToken?, keepLead: Bool) {
        while cur.last?.kind == .space { cur.removeLast() }
        if cur.isEmpty, keepLead, lead != nil, next == nil { return }
        if !cur.isEmpty || lead != nil {
            rows.append(ShellRow(op: lead, tokens: cur, continuation: !rows.isEmpty))
        }
        cur = []
        lead = next
    }

    // MARK: Operators

    mutating func separator() -> Bool {
        let n = c.count
        let ch = c[i]
        // `&>` and `&>>` are redirects.
        if ch == "&", i + 1 < n, c[i + 1] == ">" { return redirect() }
        var len = 1
        if i + 1 < n {
            let d = c[i + 1]
            if (ch == "&" && d == "&") || (ch == "|" && (d == "|" || d == "&")) || (ch == ";" && d == ";") { len = 2 }
        }
        let tok = ShellToken(kind: .op, text: String(c[i..<(i + len)]))
        i += len
        if depth == 0 { endRow(next: tok, keepLead: false) } else { cur.append(tok) }
        resetSegment()
        return true
    }

    /// True when the digits at `i` are a file descriptor for a redirect (`2>`, `3<`).
    func redirectAfterDigits() -> Bool {
        var j = i
        while j < c.count, c[j].isASCII, c[j].isNumber { j += 1 }
        return j < c.count && (c[j] == ">" || c[j] == "<")
    }

    /// `>`, `>>`, `2>`, `2>&1`, `&>`, `<`, `<<`, `<<-`, `<<<`, `<(…)`. A heredoc registers its delimiter.
    mutating func redirect() -> Bool {
        let n = c.count
        var j = i
        if c[j] == "&" { j += 1 }
        while j < n, c[j].isASCII, c[j].isNumber { j += 1 }
        guard j < n, c[j] == ">" || c[j] == "<" else { return false }
        let dir = c[j]
        // `<(cmd)` and `>(cmd)`: process substitution.
        if j == i, j + 1 < n, c[j + 1] == "(" {
            guard let end = skipParens(from: j + 1) else { return false }
            cur.append(ShellToken(kind: .variable, text: String(c[i..<end])))
            i = end
            return true
        }
        j += 1
        var heredoc = false, strip = false, dup = false
        if dir == ">" {
            if j < n, c[j] == ">" || c[j] == "|" { j += 1 }
        } else if j < n, c[j] == "<" {
            j += 1
            if j < n, c[j] == "<" {
                j += 1
            } else {
                heredoc = true
                if j < n, c[j] == "-" { strip = true; j += 1 }
            }
        } else if j < n, c[j] == ">" {
            j += 1
        }
        if !heredoc, j < n, c[j] == "&" {
            dup = true
            j += 1
            while j < n, c[j].isASCII, c[j].isNumber || c[j] == "-" { j += 1 }
        }
        cur.append(ShellToken(kind: .op, text: String(c[i..<j])))
        i = j
        if heredoc {
            var k = j
            while k < n, c[k] == " " || c[k] == "\t" { k += 1 }
            guard let w = simpleWord(from: k), !w.1.isEmpty else { return false }
            heredocs.append((w.1, strip))
            forced = .string
        } else if dup {
            forced = nil
        } else if j < n, c[j] != " ", c[j] != "\t", c[j] != "\n", !";&|()<>".contains(c[j]) {
            forced = .op
        } else {
            forced = .path
        }
        return true
    }

    /// The raw end index and the unquoted text of the plain word at `k` (a heredoc delimiter).
    func simpleWord(from k: Int) -> (Int, String)? {
        var j = k
        var out = ""
        while j < c.count {
            let ch = c[j]
            if ch == " " || ch == "\t" || ch == "\n" || ";&|()<>".contains(ch) { break }
            if ch == "'" || ch == "\"" || ch == "\\" { j += 1; continue }
            out.append(ch)
            j += 1
        }
        return j > k ? (j, out) : nil
    }

    /// Reads each pending heredoc's body (after a newline) up to its delimiter line.
    mutating func readHeredocBodies() -> Bool {
        let n = c.count
        while !heredocs.isEmpty {
            let h = heredocs.removeFirst()
            let start = i
            var lineStart = i
            var found = false
            while lineStart <= n {
                var e = lineStart
                while e < n, c[e] != "\n" { e += 1 }
                var line = String(c[lineStart..<e])
                if h.stripTabs { while line.first == "\t" { line.removeFirst() } }
                if line == h.delim { found = true; i = e; break }
                if e >= n { break }
                lineStart = e + 1
            }
            guard found else { return false }
            endRow(next: nil, keepLead: false)
            cur.append(ShellToken(kind: .string, text: String(c[start..<i])))
            endRow(next: nil, keepLead: false)
            if i < n, c[i] == "\n" { i += 1 }
        }
        return true
    }

    // MARK: Words

    private enum Piece { case run(String), string(String), variable(String) }

    mutating func word() -> Bool {
        let n = c.count
        var pieces: [Piece] = []
        var run = ""
        func endRun() { if !run.isEmpty { pieces.append(.run(run)); run = "" } }
        loop: while i < n {
            let ch = c[i]
            switch ch {
            case " ", "\t", "\n", ";", "&", "|", "(", ")", "<", ">":
                break loop
            case "\\":
                run.append(ch)
                if i + 1 < n { run.append(c[i + 1]); i += 2 } else { i += 1 }
            case "'":
                guard let end = (i + 1..<n).first(where: { c[$0] == "'" }) else { return false }
                endRun()
                pieces.append(.string(String(c[i...end])))
                i = end + 1
            case "\"":
                guard let end = skipDouble(from: i) else { return false }
                endRun()
                pieces.append(.string(String(c[i..<end])))
                i = end
            case "`":
                guard let end = skipBacktick(from: i) else { return false }
                endRun()
                pieces.append(.variable(String(c[i..<end])))
                i = end
            case "$":
                guard let end = skipDollar(from: i) else { return false }
                if end == i + 1 { run.append(ch); i += 1; continue }
                endRun()
                let text = String(c[i..<end])
                pieces.append(text.hasPrefix("$'") ? .string(text) : .variable(text))
                i = end
            default:
                run.append(ch)
                i += 1
            }
        }
        endRun()
        guard !pieces.isEmpty else { return false }
        classify(pieces)
        return true
    }

    private mutating func classify(_ pieces: [Piece]) {
        let forcedKind = forced
        forced = nil
        var first = true
        for piece in pieces {
            switch piece {
            case .string(let s): cur.append(ShellToken(kind: .string, text: s))
            case .variable(let s): cur.append(ShellToken(kind: .variable, text: s))
            case .run(var s):
                if first, forcedKind == nil, command == nil, let eq = assignmentEnd(s) {
                    // FOO=bar git …: the assignment isn't the command.
                    cur.append(ShellToken(kind: .variable, text: String(s[..<eq])))
                    s = String(s[eq...])
                    if s.isEmpty { break }
                    cur.append(ShellToken(kind: .plain, text: s))
                    break
                }
                let k = kind(ofRun: s, first: first, forced: forcedKind)
                cur.append(ShellToken(kind: k, text: s))
            }
            first = false
        }
    }

    /// The index just past `NAME=` when `s` starts an env assignment.
    private func assignmentEnd(_ s: String) -> String.Index? {
        guard let eq = s.firstIndex(of: "="), eq != s.startIndex else { return nil }
        let name = s[..<eq]
        guard name.first.map({ $0.isLetter || $0 == "_" }) == true,
              name.allSatisfy({ $0.isLetter || $0.isNumber || $0 == "_" }) else { return nil }
        return s.index(after: eq)
    }

    private mutating func kind(ofRun s: String, first: Bool, forced: ShellTokenKind?) -> ShellTokenKind {
        if let forced { return forced }
        if first, s.hasPrefix("-"), s.count > 1 { return .flag }
        guard first else { return Self.looksLikePath(s) ? .path : .plain }
        if command == nil {
            if Self.keywords.contains(s) { command = s; return .command }
            if Self.prefixes.contains(s) { return .command }
            command = s.split(separator: "/").last.map(String.init) ?? s
            return .command
        }
        if Self.looksLikePath(s) { return .path }
        if !sawSub, let cmd = command, Self.subcommandTools.contains(cmd),
           s.first?.isLetter == true, s.allSatisfy({ $0.isLetter || $0.isNumber || $0 == "-" || $0 == "_" || $0 == ":" }) {
            sawSub = true
            return .subcommand
        }
        return .plain
    }

    static func looksLikePath(_ s: String) -> Bool {
        if s.contains("/") || s.hasPrefix("~") { return true }
        // package.json, notes.md, .env: a dotted name with a short extension.
        if let dot = s.lastIndex(of: "."), s.count > 2 {
            let ext = s[s.index(after: dot)...]
            return (1...5).contains(ext.count) && ext.allSatisfy { $0.isLetter || $0.isNumber } && ext.contains { $0.isLetter }
                && s.allSatisfy { $0.isLetter || $0.isNumber || ".-_".contains($0) }
        }
        return false
    }

    // MARK: Skipping balanced constructs (each returns the index just past it, nil when unterminated)

    /// From an opening `"`.
    func skipDouble(from start: Int) -> Int? {
        var j = start + 1
        while j < c.count {
            switch c[j] {
            case "\\": j += 2
            case "\"": return j + 1
            case "$":
                guard let end = skipDollar(from: j) else { return nil }
                j = max(end, j + 1)
            case "`":
                guard let end = skipBacktick(from: j) else { return nil }
                j = end
            default: j += 1
            }
        }
        return nil
    }

    func skipBacktick(from start: Int) -> Int? {
        var j = start + 1
        while j < c.count {
            if c[j] == "\\" { j += 2; continue }
            if c[j] == "`" { return j + 1 }
            j += 1
        }
        return nil
    }

    /// From the `(` of `$(…)`, `$((…))`, `<(…)`: past the matching `)`, ignoring ones in quotes.
    func skipParens(from open: Int) -> Int? {
        var depth = 0
        var j = open
        while j < c.count {
            switch c[j] {
            case "\\": j += 2; continue
            case "'":
                guard let end = (j + 1..<c.count).first(where: { c[$0] == "'" }) else { return nil }
                j = end
            case "\"":
                guard let end = skipDouble(from: j) else { return nil }
                j = end
                continue
            case "`":
                guard let end = skipBacktick(from: j) else { return nil }
                j = end
                continue
            case "(": depth += 1
            case ")":
                depth -= 1
                if depth == 0 { return j + 1 }
            default: break
            }
            j += 1
        }
        return nil
    }

    /// At a `$`: `$(…)`, `${…}`, `$'…'`, `$name`, `$1`, `$?`. A bare `$` returns `start + 1`.
    func skipDollar(from start: Int) -> Int? {
        let n = c.count
        guard start + 1 < n else { return start + 1 }
        let d = c[start + 1]
        if d == "(" { return skipParens(from: start + 1) }
        if d == "{" {
            var depth = 0
            var j = start + 1
            while j < n {
                if c[j] == "\\" { j += 2; continue }
                if c[j] == "{" { depth += 1 } else if c[j] == "}" { depth -= 1; if depth == 0 { return j + 1 } }
                j += 1
            }
            return nil
        }
        if d == "'" {
            var j = start + 2
            while j < n {
                if c[j] == "\\" { j += 2; continue }
                if c[j] == "'" { return j + 1 }
                j += 1
            }
            return nil
        }
        if d.isLetter || d == "_" {
            var j = start + 1
            while j < n, c[j].isLetter || c[j].isNumber || c[j] == "_" { j += 1 }
            return j
        }
        if d.isNumber || "?$!@#*-".contains(d) { return start + 2 }
        return start + 1
    }
}
