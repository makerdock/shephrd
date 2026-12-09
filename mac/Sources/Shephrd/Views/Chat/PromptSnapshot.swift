import AppKit
import SwiftUI

/// `--render-prompts <dir>`: a hook-held AskUserQuestion (`PendingPromptView`) off screen with `ImageRenderer`, then
/// exits. No window, no server (its own fixture, the shape of server/src/prompts/fixtures/ask-six-long-options.json).
/// Renders:
/// - `prompt-unchecked.png`: six long multi-select options as boxes, three short single-pick ones as wrapping buttons.
/// - `prompt-checked.png`: the same with options 1, 3 and 4 and "Beta" picked (accent border, tint and checkbox).
@MainActor
enum PromptSnapshot {
    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        store.connection = .demo

        let o = { (n: Int, label: String, d: String?) in PendingPromptOption(n: n, label: label, description: d) }
        let release = PendingPromptQuestion(header: "Release", question: "Which parts of the release checklist should I run before tagging v2.4.0? Pick every step you want, I'll skip the rest.", options: [
            o(1, "Run the full end-to-end suite against the staging database (Recommended)", "Takes about 25 minutes and needs the staging VPN; catches migrations that only break with real data volumes"),
            o(2, "Regenerate the OpenAPI client for the iPhone and Mac apps", "Rebuilds Wire.swift mirrors from packages/shared so both apps decode the new fields"),
            o(3, "Bump every workspace package version and update the changelog", "npm version minor in server, packages/shared and plugins/*, then a CHANGELOG entry per package"),
            o(4, "Notarize and staple the Mac build, then upload it to the release bucket", "Uses the Developer ID certificate from the keychain; fails if the build isn't hardened-runtime"),
            o(5, "Ship a TestFlight build of the iPhone app to the internal testers group", nil),
            o(6, "Post the release notes to the team channel and pin them", "Drafts the post from the merged PR titles since v2.3.0"),
        ], multiSelect: true)
        let channel = PendingPromptQuestion(header: "Channel", question: "Which channel?", options: [o(1, "Stable", nil), o(2, "Beta", nil), o(3, "Nightly", nil)], multiSelect: false)
        let prompt = PendingPrompt(id: "snap", paneId: "snap:lead", kind: .question, title: "Release", body: release.question,
                                   options: release.options, multiSelect: true, questions: [release, channel])

        var ok = write(PendingPromptBlock(prompt: prompt, agentName: "Release v2.4.0"), store: store, to: url.appendingPathComponent("prompt-unchecked.png"))
        ok = write(PendingPromptBlock(prompt: prompt, agentName: "Release v2.4.0", picks: [0: [1, 3, 4], 1: [2]]), store: store,
                   to: url.appendingPathComponent("prompt-checked.png")) && ok
        exit(ok ? 0 : 1)
    }

    private static func write<V: View>(_ view: V, store: AppStore, to file: URL) -> Bool {
        let r = ImageRenderer(content: view
            .padding(20)
            .frame(width: 660, alignment: .topLeading)
            .background(Theme.page)
            .environment(store)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, ChatRenderAppearance.scheme))
        r.scale = 2
        guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else {
            FileHandle.standardError.write(Data("render-prompts: could not render \(file.lastPathComponent)\n".utf8))
            return false
        }
        try? png.write(to: file)
        print("\(file.path)  \(Int(img.size.width))×\(Int(img.size.height)) pt")
        return true
    }
}
