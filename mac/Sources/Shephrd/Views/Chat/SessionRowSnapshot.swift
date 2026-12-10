import AppKit
import SwiftUI

/// `--render-session-rows <dir>`: the Workspace agent's Session rows off screen with `ImageRenderer` on the demo store,
/// then exits. No window, no server. Renders:
/// - `session-rows.png`: starting (spinner, not clickable), started, started under the pointer, queued, closed, and the
///   failed rows (a short refusal, a long one clamped to two lines).
/// - `session-rows-error-open.png`: the long refusal expanded.
@MainActor
enum SessionRowSnapshot {
    static let spawnInput = #"{"title":"Prompt-enrichment step","kind":"feature","branch":"feat/prompt-enrichment"}"#
    static let longError = "10 cloud boxes are already running, the most Shephrd starts at once. Close one that is finished, or pass runner: local to start this Session on this Mac instead; Sessions that are idle can be closed from the sidebar."

    static func call(_ tool: String, _ input: String, state: ToolState, result: String?) -> ToolCall {
        ToolCall(name: "mcp__shephrd__\(tool)", hint: "", id: nil, state: state, detail: .mcp(server: "shephrd", tool: tool, input: input), result: result)
    }

    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        store.connection = .demo
        DemoData.load(into: store)
        let tab = store.workspaces.flatMap(\.orchestrators).first { $0.session != nil }?.id ?? store.workspaces.flatMap(\.orchestrators)[0].id
        let started = call("spawn_session", spawnInput, state: .ok, result: #"{"orchestratorId":"\#(tab)","branch":"feat/prompt-enrichment"}"#)
        func label(_ s: String) -> some View { Text(s).font(Theme.mono(11)).foregroundStyle(Theme.textFaint) }
        let rows = VStack(alignment: .leading, spacing: 14) {
            label("starting: no result yet, not clickable")
            SessionChip(call: call("spawn_session", spawnInput, state: .pending, result: nil))
            label("started: opens its tab")
            SessionChip(call: started)
            label("started, pointer over it")
            SessionChip(call: started, hovering: true)
            label("queued: opens the queue")
            SessionChip(call: call("spawn_session", spawnInput, state: .ok, result: #"{"queued":true,"id":"q1","position":2,"reason":"The local-agent limit is full."}"#))
            label("failed: short refusal")
            SessionChip(call: call("close_session", #"{"session":"Share links","reason":"done"}"#, state: .ok,
                                   result: #"{"closed":false,"reason":"\"Share links\" is working right now; closing would cut it off."}"#))
            label("failed: long, clamped to two lines")
            SessionChip(call: call("spawn_session", spawnInput, state: .error, result: longError))
        }
        var ok = write(rows, store: store, to: url.appendingPathComponent("session-rows.png"))
        ok = write(SessionChip(call: call("spawn_session", spawnInput, state: .error, result: longError), errorOpen: true), store: store,
                   to: url.appendingPathComponent("session-rows-error-open.png")) && ok
        exit(ok ? 0 : 1)
    }

    private static func write<V: View>(_ view: V, store: AppStore, to file: URL) -> Bool {
        let r = ImageRenderer(content: view.padding(20).background(Theme.page)
            .environment(store)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, ChatRenderAppearance.scheme))
        r.scale = 2
        r.proposedSize = ProposedViewSize(width: 740, height: nil)
        guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else {
            FileHandle.standardError.write(Data("render-session-rows: could not render \(file.lastPathComponent)\n".utf8))
            return false
        }
        try? png.write(to: file)
        print("\(file.path)  \(Int(img.size.width))×\(Int(img.size.height)) pt")
        return true
    }
}
