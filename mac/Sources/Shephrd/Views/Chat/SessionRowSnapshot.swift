import AppKit
import SwiftUI

/// `--render-session-rows <dir>`: the Workspace agent's Session rows off screen with `ImageRenderer` on the demo store,
/// then exits. No window, no server. Renders:
/// - `session-rows.png`: starting (spinner, not clickable), started, started under the pointer, queued, closed, and the
///   failed rows (a short refusal, a long one clamped to two lines).
/// - `session-rows-expanded.png`: the same rows opened with their chevron.
/// `SHEPHRD_RENDER_APPEARANCE=light` renders the light theme.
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
        // A Session that has left live state: only the server's record names it.
        store.sessionRecords["w1:t64"] = SessionRecord(id: "w1:t64", workspaceId: "w1", title: "Image viewer: caption, Esc, tap-out", shortName: "Image viewer", branch: "feat/image-viewer-3f2a", requestId: "req_9c1e",
                                                       closedId: "cs_iv", closedAt: 1, prs: [.init(url: "https://github.com/makerdock/shephrd/pull/440", number: 440, title: "feat: image viewer")], openedAt: 0)
        store.sessionRecords["w1:t65"] = SessionRecord(id: "w1:t65", workspaceId: "w1", title: "Pager to the top right of the header", shortName: "Pager top right", branch: "feat/pager-top-right", requestId: nil, closedId: nil, closedAt: nil, prs: [], openedAt: 0)
        let started = call("spawn_session", spawnInput, state: .ok, result: #"{"orchestratorId":"\#(tab)","shortName":"Prompt enrichment","branch":"feat/prompt-enrichment","requestId":"req_77ab"}"#)
        let closed = call("close_session", #"{"session":"w1:t64","reason":"PR merged"}"#, state: .ok, result: #"{"closed":true,"closedId":"cs_iv","removedWorktree":true,"kept":[]}"#)
        let sent = call("send_to_session", #"{"session":"w1:t65","prompt":"The user added: if the tool call failed, show the error under the row. Please keep the pager where it is until that lands.","requestId":"req_5d02"}"#, state: .ok, result: #"{"sent":"w1:t65","requestId":"req_5d02"}"#)
        let longName = "Extraordinarily-long-unbroken-session-name-that-would-never-fit-on-one-line-at-all-ever-again"
        let worst = call("spawn_session", #"{"title":"\#(longName)","kind":"bug"}"#, state: .ok, result: #"{"orchestratorId":"w9:t99","branch":"fix/\#(longName)"}"#)
        func label(_ s: String) -> some View { Text(s).font(Theme.mono(11)).foregroundStyle(Theme.textFaint) }
        let rows = VStack(alignment: .leading, spacing: 14) {
            label("starting: no result yet, not clickable")
            SessionChip(call: call("spawn_session", spawnInput, state: .pending, result: nil))
            label("started: opens its tab")
            SessionChip(call: started)
            label("started, pointer over it")
            SessionChip(call: started, hovering: true)
            label("sent to")
            SessionChip(call: sent)
            label("closed: named from the server's record, opens its history when the app has it")
            SessionChip(call: closed)
            label("queued: opens the queue")
            SessionChip(call: call("spawn_session", spawnInput, state: .ok, result: #"{"queued":true,"id":"q1","position":2,"reason":"The local-agent limit is full."}"#))
            label("failed: short refusal")
            SessionChip(call: call("close_session", #"{"session":"Share links","reason":"done"}"#, state: .ok,
                                   result: #"{"closed":false,"reason":"\"Share links\" is working right now; closing would cut it off."}"#))
            label("failed: long, clamped to two lines")
            SessionChip(call: call("spawn_session", spawnInput, state: .error, result: longError))
            label("worst case: a name with no break")
            SessionChip(call: worst)
        }
        let expanded = VStack(alignment: .leading, spacing: 14) {
            label("started, expanded")
            SessionChip(call: call("spawn_session", #"{"title":"Prompt-enrichment step","kind":"feature","request":"Enrich a new Session's prompt","prompt":"Feature: add a prompt-enrichment step to spawn_session that reads the repo read-only and adds a Context block.\n\nAcceptance: the prompt is never altered.","requestId":"req_77ab"}"#, state: .ok,
                                   result: #"{"orchestratorId":"\#(tab)","shortName":"Prompt enrichment","branch":"feat/prompt-enrichment","requestId":"req_77ab"}"#), expanded: true)
            label("sent to, expanded")
            SessionChip(call: sent, expanded: true)
            label("closed, expanded (with its PR)")
            SessionChip(call: closed, expanded: true)
            label("failed, expanded")
            SessionChip(call: call("spawn_session", spawnInput, state: .error, result: longError), expanded: true)
            label("worst case, expanded")
            SessionChip(call: worst, expanded: true)
        }
        var ok = write(rows, store: store, to: url.appendingPathComponent("session-rows.png"))
        ok = write(expanded, store: store, to: url.appendingPathComponent("session-rows-expanded.png")) && ok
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
