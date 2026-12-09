import Foundation

/// A reply cut into prose and shell commands, in reading order.
enum ReplyPart: Hashable, Sendable {
    case text(String)
    /// The command exactly as it should be copied: no fence, no language tag, no `$ ` prompt.
    case command(String)
}

/// Finds the shell commands in an agent's ordinary reply text (Foundation only, shared with the iPhone app).
///
/// Conservative on purpose: a command is
/// - a fenced block tagged bash / sh / zsh / shell / console (the tag is dropped; a command written on the fence line
///   itself, ```` ```sh cd x && y ````, is the command), or
/// - an inline code span that is the whole line and clearly a command: it starts with `$ `, or starts with a known
///   command word and has a top-level `&&` `||` `;` `|`, or is a known command with arguments.
/// A span inside a sentence, an unknown first word, a fence with another language or none: all stay as they were.
enum ReplyCommands {
    static let shellLanguages: Set<String> = ["bash", "sh", "zsh", "shell", "console", "shell-session", "shellsession", "shellscript"]

    /// First words that make a bare `cmd args` line a command. Not the English-looking ones (`open`, `find`, `test`).
    static let knownCommands: Set<String> = [
        "git", "npm", "npx", "pnpm", "yarn", "bun", "node", "deno", "docker", "podman", "kubectl", "helm", "cargo", "rustc",
        "swift", "swiftc", "xcodebuild", "xcrun", "gh", "brew", "go", "pip", "pip3", "python", "python3", "uv", "make",
        "cd", "ls", "cat", "echo", "grep", "rg", "sed", "awk", "curl", "wget", "ssh", "scp", "rsync", "mkdir", "rm", "cp",
        "mv", "chmod", "chown", "export", "source", "sudo", "kill", "pkill", "tail", "head", "tar", "unzip", "jq", "touch",
        "systemctl", "journalctl", "nomac", "herdr", "instabox", "terraform", "vercel", "railway", "fly", "gcloud", "aws",
        "tmux", "launchctl", "defaults", "codesign", "xattr", "pbcopy", "sh", "bash", "zsh",
    ]

    // MARK: Collapsing

    /// Rows a collapsed command block shows before "… n more".
    static let collapsedRows = 8
    /// A command longer than this collapses whatever its row count.
    static let collapsedBytes = 600

    /// Whether a reply's command block opens collapsed, with its "Show all" / "Show less" toggle.
    ///
    /// This is the only thing that may clip a command: a block that answers false must be drawn whole (no row limit, no
    /// line limit on a wrapped row or on the plain fallback), because the reader has to be able to read all of what the
    /// copy button gives them. So the views clip only when this is true, and then the toggle is there.
    static func collapses(_ command: String, parsed: ShellCommand) -> Bool {
        let rows = parsed.isPlain ? command.components(separatedBy: "\n").count : parsed.rows.count
        return rows > collapsedRows || command.utf8.count > collapsedBytes
    }

    /// Cheap pre-check: most replies have no backtick.
    static func mightContainCommand(_ text: String) -> Bool { text.contains("`") || text.contains("~~~") }

    static func split(_ text: String) -> [ReplyPart] {
        guard mightContainCommand(text) else { return [.text(text)] }
        var out: [ReplyPart] = []
        var lines: [String] = []

        func flush() {
            let t = lines.joined(separator: "\n")
            lines = []
            if !t.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { out.append(.text(t)) }
        }

        let all = text.components(separatedBy: "\n")
        var i = 0
        while i < all.count {
            let line = all[i]
            if let open = fenceOpening(line) {
                // The block runs to the closing fence (or the end of the reply while it is still arriving).
                var body: [String] = open.rest.isEmpty ? [] : [open.rest]
                var j = i + 1
                var closed = open.closedOnSameLine
                while !closed && j < all.count {
                    if isClosing(all[j], marker: open.marker) { closed = true } else { body.append(dropIndent(all[j], open.indent)) }
                    j += 1
                }
                if shellLanguages.contains(open.language), let command = fencedCommand(body, language: open.language) {
                    flush()
                    out.append(.command(command))
                } else {
                    lines.append(contentsOf: all[i..<min(j, all.count)])
                }
                i = j
                continue
            }
            if let command = inlineCommand(line) {
                flush()
                out.append(.command(command))
            } else {
                lines.append(line)
            }
            i += 1
        }
        flush()
        return out
    }

    // MARK: Fences

    private struct Fence {
        var marker: String
        var language: String
        var rest: String
        var closedOnSameLine: Bool
        /// Whitespace before the opening fence: a fence inside a list item is indented, and so is its body.
        var indent: Int
    }

    /// `line` without up to `indent` leading spaces or tabs (the opening fence's own indentation).
    private static func dropIndent(_ line: String, _ indent: Int) -> String {
        guard indent > 0 else { return line }
        var rest = Substring(line)
        var left = indent
        while left > 0, let c = rest.first, c == " " || c == "\t" { rest = rest.dropFirst(); left -= 1 }
        return String(rest)
    }

    /// Fence attributes after the language word (`title="install"`, `{1,3}`), which are not a command. An environment
    /// assignment (`FOO=1 npm test`) is one: its name has no lowercase letter.
    private static func looksLikeAttributes(_ rest: String) -> Bool {
        guard let word = rest.split(whereSeparator: \.isWhitespace).first else { return false }
        if word.hasPrefix("{") { return true }
        guard let eq = word.firstIndex(of: "="), eq != word.startIndex else { return false }
        let key = word[..<eq]
        return key.allSatisfy { $0.isLetter || $0 == "-" || $0 == "_" } && key.contains(where: \.isLowercase)
    }

    private static func fenceOpening(_ line: String) -> Fence? {
        let t = line.trimmingCharacters(in: .whitespaces)
        guard let first = t.first, first == "`" || first == "~" else { return nil }
        let run = t.prefix { $0 == first }
        guard run.count >= 3 else { return nil }
        var info = String(t.dropFirst(run.count)).trimmingCharacters(in: .whitespaces)
        var closed = false
        // ```sh cd x && y```: the whole block on one line.
        if info.hasSuffix(String(run)), !info.isEmpty {
            info = String(info.dropLast(run.count)).trimmingCharacters(in: .whitespaces)
            closed = true
        }
        // A backtick fence's info string has no backticks; a line like ```a``` `b` is prose.
        if first == "`", info.contains("`") { return nil }
        let language = info.prefix { !$0.isWhitespace }
        var rest = info.dropFirst(language.count).trimmingCharacters(in: .whitespaces)
        // ```bash title="install": attributes on a fence that goes on below, not the command's first line.
        if !closed, looksLikeAttributes(rest) { rest = "" }
        let indent = line.prefix { $0 == " " || $0 == "\t" }.count
        return Fence(marker: String(run), language: language.lowercased(), rest: rest, closedOnSameLine: closed, indent: indent)
    }

    private static func isClosing(_ line: String, marker: String) -> Bool {
        let t = line.trimmingCharacters(in: .whitespaces)
        guard let c = marker.first, t.count >= marker.count else { return false }
        return t.allSatisfy { $0 == c }
    }

    /// The command a shell fence's body stands for, or nil when it isn't one (empty; a console session mixing output in).
    private static func fencedCommand(_ body: [String], language: String) -> String? {
        var lines = body
        while let l = lines.last, l.trimmingCharacters(in: .whitespaces).isEmpty { lines.removeLast() }
        while let l = lines.first, l.trimmingCharacters(in: .whitespaces).isEmpty { lines.removeFirst() }
        guard !lines.isEmpty else { return nil }
        let filled = lines.filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty }
        let prompted = filled.filter { $0.hasPrefix("$ ") }
        if prompted.count == filled.count {
            lines = lines.map { $0.hasPrefix("$ ") ? String($0.dropFirst(2)) : $0 }
        } else if language == "console" || language == "shell-session" || language == "shellsession" {
            return nil  // a transcript: some lines are the command, some its output
        }
        // `sh cd x`: a language tag typed twice.
        if lines.count == 1, let stripped = strippingShellWord(lines[0]) { lines[0] = stripped }
        return lines.joined(separator: "\n")
    }

    // MARK: Inline

    /// The command in a line that is nothing but one code span, or nil.
    static func inlineCommand(_ line: String) -> String? {
        let t = line.trimmingCharacters(in: .whitespaces)
        guard t.count > 2, t.first == "`", t.last == "`" else { return nil }
        let inner = String(t.dropFirst().dropLast())
        guard !inner.contains("`"), !inner.contains("\n") else { return nil }
        var c = inner.trimmingCharacters(in: .whitespaces)
        var prompted = false
        if c.hasPrefix("$ ") { c = String(c.dropFirst(2)).trimmingCharacters(in: .whitespaces); prompted = true }
        if let stripped = strippingShellWord(c) { c = stripped }
        guard let word = c.split(whereSeparator: \.isWhitespace).first.map(String.init), !word.isEmpty else { return nil }
        if prompted { return c }
        guard knownCommands.contains(word) else { return nil }
        let parsed = ShellCommand.parse(c)
        if !parsed.isPlain, parsed.rows.count > 1 { return c }
        // A known command with arguments (`npm run lint`); a lone word (`git`) is a name, not a command.
        return c.contains(where: \.isWhitespace) ? c : nil
    }

    /// `sh cd x` → `cd x` when what follows `sh`/`bash`/`zsh` is itself a command word (so `sh script.sh` stays).
    static func strippingShellWord(_ c: String) -> String? {
        for shell in ["sh", "bash", "zsh"] where c.hasPrefix(shell + " ") {
            let rest = String(c.dropFirst(shell.count)).trimmingCharacters(in: .whitespaces)
            if let w = rest.split(whereSeparator: \.isWhitespace).first, knownCommands.contains(String(w)),
               !["sh", "bash", "zsh"].contains(String(w)) { return rest }
        }
        return nil
    }
}
