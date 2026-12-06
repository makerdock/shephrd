import AppKit
import SwiftUI

/// `--render-shell-steps <dir>`: the chat's open step list with Bash steps, off screen with `ImageRenderer`, then exits.
/// No server, no window. Fixtures only.
/// - `shell-steps-before.png`: highlighting off, which is the plain monospace path the steps drew with before.
/// - `shell-steps-after.png`: the same steps formatted and coloured (dark).
/// - `shell-steps-light.png`: the same block in light mode, on white.
/// - `shell-steps-break.png`: worst cases: a 2000-character command, unicode, one huge token, an unterminated quote.
@MainActor
enum ShellStepsSnapshot {
    static let screenshot = "git fetch -q origin && git ls-tree -r --name-only origin/main:server/src | head -80; git grep -n -i -E \"guard\\|bypass\\|permission\\|allowlist\" origin/main -- server/src/http 2>/dev/null | head -40"

    static let steps: [String] = [
        screenshot,
        "cd /data/work/shephrd && npm run lint 2>&1 | tail -20 || echo \"lint failed: $(date +%T)\"",
        "FOO=1 swift test --filter ShellSyntaxTests > \"$NOMAC_OUT/test.log\" 2>&1 # run the tokenizer tests",
        "cat <<'EOF' > /tmp/note.md\n# Notes | not a pipe\ngit status && echo done\nEOF\ngit add -A && git commit -qm \"docs: note\"",
        "git log --oneline origin/main..HEAD | while read sha msg; do echo \"$sha: $msg\"; done",
    ]

    static let worst: [String] = [
        "echo " + String(repeating: "lorem ipsum dolor sit amet ", count: 74) + "| wc -c",
        "echo \"héllo wörld — 日本語のテキスト 🚀\" | tr 'a-z' 'A-Z' && printf '%s\\n' \"naïve café ☕\"; ls ~/Documents/日本語/résumé.pdf",
        "curl -s https://example.com/" + String(repeating: "x", count: 400) + " | jq .",
        "echo \"never closed && git status",
        "",
    ]

    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        var ok = true
        ok = write(list(steps, highlight: false), dark: true, to: url.appendingPathComponent("shell-steps-before.png")) && ok
        ok = write(list(steps, highlight: true), dark: true, to: url.appendingPathComponent("shell-steps-after.png")) && ok
        ok = write(list(Array(steps.prefix(3)), highlight: true), dark: false, to: url.appendingPathComponent("shell-steps-light.png")) && ok
        ok = write(list(worst, highlight: true), dark: true, to: url.appendingPathComponent("shell-steps-break.png")) && ok

        // The cache returns the one tokenization for every later call.
        var t0 = Date()
        _ = ShellCommandCache.parse(screenshot)
        let cold = Date().timeIntervalSince(t0)
        t0 = Date()
        for _ in 0..<1000 { _ = ShellCommandCache.parse(screenshot) }
        print(String(format: "shell tokenize: cold %.3f ms, 1000 cached lookups %.3f ms", cold * 1000, Date().timeIntervalSince(t0) * 1000))
        exit(ok ? 0 : 1)
    }

    private static func list(_ commands: [String], highlight: Bool) -> some View {
        let calls = commands.map { ToolCall(name: "Bash", hint: nil, state: .ok, detail: .shell(command: $0, description: nil, output: nil)) }
        let now = Date().timeIntervalSince1970 * 1000
        return WorkBlockView(block: WorkBlock(id: "shell", steps: calls, start: now, end: now), live: true, defaultOpen: true)
            .environment(\.expandAllWork, true)
            .environment(\.shellHighlighting, highlight)
    }

    private static func write(_ content: some View, dark: Bool, to file: URL) -> Bool {
        let view = content
            .padding(20)
            .frame(width: 720, alignment: .leading)
            .background(dark ? Theme.canvas : Color.white)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, dark ? .dark : .light)
        let r = ImageRenderer(content: view)
        r.scale = 2
        guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else {
            FileHandle.standardError.write(Data("render-shell-steps: could not render \(file.lastPathComponent)\n".utf8))
            return false
        }
        try? png.write(to: file)
        print(file.path)
        return true
    }
}
