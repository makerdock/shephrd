import AppKit
import SwiftUI

/// `--render-reply-commands <dir>`: an agent reply with shell commands in it, off screen with `ImageRenderer`, then exits.
/// No server, no window. Fixtures only.
/// - `reply-commands-before.png`: the reply as `MarkdownText` alone (what the chat drew before: one wrapped blob).
/// - `reply-commands-after.png`: the same reply through `ReplyText` (dark), the first block with its copy button shown.
/// - `reply-commands-light.png`: the same in light mode.
/// - `reply-commands-break.png`: worst cases: a 2000-character command, quotes and URLs, a multi-line script, a
///   console session, unicode, an unterminated quote, a fence still arriving, prose that must not become a block.
@MainActor
enum ReplyCommandSnapshot {
    static let reply = """
    Pushed. On your Mac, run:

    ```sh cd ~/formpilot && git pull && cd app && swift build && swift test```

    That builds the app and runs the tests. Or just the one suite:

    ```bash
    swift test --filter ShellSyntaxTests 2>&1 | tail -20
    ```

    A single step is `git status`, and `npm run lint` in a sentence stays in the sentence. Alone on a line it is a command:

    `$ cd ~/formpilot/app && ./scripts/bundle.sh | tee /tmp/bundle.log`
    """

    static let worst = """
    The long one:

    ```bash
    echo \(String(repeating: "lorem ipsum dolor sit amet ", count: 74))| wc -c
    ```

    Quotes, URLs and unicode:

    ```zsh
    curl -s "https://example.com/api?q=a%20b&token=\(String(repeating: "x", count: 120))" -H 'Accept: application/json' | jq '.items[] | select(.name == "héllo — 日本語")'
    ```

    A script:

    ```bash
    set -euo pipefail
    for f in docs/screens/*/*.png; do
      sips -Z 1200 "$f" --out "/tmp/$(basename "$f")" || echo "skip $f"
    done
    cat <<'EOF2' > /tmp/note.md
    # not | a pipe && nothing
    EOF2
    git add -A && git commit -qm "docs: screens"
    ```

    A console session mixes output in, so it stays as it was:

    ```console
    $ git status
    On branch main
    ```

    ```bash
    echo "never closed && git status
    ```

    Not commands: `git` alone, run `git pull && git push` in a sentence, `foo && bar`, and

    ```swift
    let x = "a && b"
    ```

    ```bash
    swift test --filter Reply
    """

    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        var ok = true
        ok = write(MarkdownText(text: reply), store: store, dark: true, to: url.appendingPathComponent("reply-commands-before.png")) && ok
        ok = write(ReplyText(text: reply).environment(\.shellHoverPreview, true), store: store, dark: true,
                   to: url.appendingPathComponent("reply-commands-after.png")) && ok
        ok = write(ReplyText(text: reply), store: store, dark: false, to: url.appendingPathComponent("reply-commands-light.png")) && ok
        ok = write(ReplyText(text: worst), store: store, dark: true, to: url.appendingPathComponent("reply-commands-break.png")) && ok
        exit(ok ? 0 : 1)
    }

    private static func write(_ content: some View, store: AppStore, dark: Bool, to file: URL) -> Bool {
        let view = content
            .frame(maxWidth: 620, alignment: .leading)
            .padding(20)
            .frame(width: 660, alignment: .leading)
            .background(dark ? Theme.canvas : Color.white)
            .environment(store)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, dark ? .dark : .light)
        let r = ImageRenderer(content: view)
        r.scale = 2
        guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else {
            FileHandle.standardError.write(Data("render-reply-commands: could not render \(file.lastPathComponent)\n".utf8))
            return false
        }
        try? png.write(to: file)
        print(file.path)
        return true
    }
}
