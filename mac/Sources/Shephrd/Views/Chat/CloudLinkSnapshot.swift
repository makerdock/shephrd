import AppKit
import SwiftUI

/// `--render-cloud-link <dir>`: a cloud Session's chat off screen with `ImageRenderer`, on its own fixtures, then exits.
/// No window, no server. Renders:
/// - `cloud-before.png`: today's chat for a dropped tab: "Waiting for its first message", nothing else.
/// - `cloud-after.png`: the same tab with the last screen kept and the small icon (detached).
/// - `cloud-reconnecting.png`, `cloud-paused.png`: the other link states over the same cache.
/// - `cloud-worst-none.png`, `cloud-worst-old.png`, `cloud-worst-huge.png`: break-ui data: nothing cached, a cache from
///   3 days ago, and a screen of 5,000 very long lines.
@MainActor
enum CloudLinkSnapshot {
    static let screen = """
    ● I pushed the branch and opened the PR.

      ⎿  https://github.com/acme/shop/pull/412

    ● Waiting on CI. Test results so far:
      ✔ server  1,204 passed
      ✔ shared  88 passed
      … mac     running

    ✻ Churned for 4m 12s

    ╭──────────────────────────────────────────────╮
    │ > Try "fix lint errors"                      │
    ╰──────────────────────────────────────────────╯
      ⏵⏵ bypass permissions on (shift+tab to cycle)
    """

    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let now = Date()
        let ms = now.timeIntervalSince1970 * 1000
        let pane = "w1:p9"
        func link(_ state: String, ago: Double = 12 * 60, can: Bool = false) -> CloudLink {
            CloudLink(state: state, detail: "The tab lost its connection to the cloud box.", canReconnect: can, since: ms - ago * 1000)
        }
        let huge = (0..<5000).map { "line \($0) " + String(repeating: "wide ", count: 60) }.joined(separator: "\n")
        let cases: [(String, CloudLink?, String?)] = [
            ("cloud-before", nil, nil),
            ("cloud-after", link("detached", can: true), screen),
            ("cloud-reconnecting", link("reconnecting"), screen),
            ("cloud-paused", link("paused", ago: 2 * 3600), screen),
            ("cloud-worst-none", link("detached", can: true), nil),
            ("cloud-worst-old", link("deleted", ago: 3 * 86_400 + 600), screen),
            ("cloud-worst-huge", link("detached", can: true), huge),
        ]
        var ok = true
        for (name, link, text) in cases {
            let store = AppStore(demo: true)
            store.connection = .demo
            if let text { store.terminals[pane] = text }
            let agent = try? JSONDecoder().decode(Agent.self, from: Data(#"{"paneId":"w1:p9","kind":"claude","name":"Claude Code","status":"idle"}"#.utf8))
            let view = VStack(alignment: .leading, spacing: 22) {
                HStack(spacing: 10) {
                    BotIcon(size: 14, color: Theme.textStrong)
                    Text("Fix flaky checkout test").font(Theme.font(15, .semibold)).foregroundStyle(Theme.textStrong)
                }
                Rectangle().fill(Theme.line).frame(height: 1)
                NoTranscriptView(paneId: pane, agent: agent, cloudLink: link)
            }
            .padding(24).frame(width: 760, alignment: .leading).background(Theme.page)
            ok = write(view, store: store, to: url.appendingPathComponent("\(name).png")) && ok
        }
        ok = renderChatStates(to: url, now: now) && ok
        exit(ok ? 0 : 1)
    }

    /// The new empty states of a cloud Session's chat (`CloudChatNotice`), and the strip over live messages. The clock is
    /// fixed so the countdowns read the same every run. `chat-*` are the six reasons; `chat-worst-*` break-ui cases.
    private static func renderChatStates(to url: URL, now: Date) -> Bool {
        NoTranscriptView.renderNow = now
        let ms = now.timeIntervalSince1970 * 1000
        let pane = "w1:p9"
        func link(_ state: String, attempt: Int, nextIn: Double?, can: Bool = false) -> CloudLink {
            CloudLink(state: state, detail: "", canReconnect: can, since: ms - 12 * 60_000, attempt: attempt, nextAt: nextIn.map { ms + $0 * 1000 })
        }
        func chat(_ reason: String?, source: String = "none", readAgo: Double? = nil, screenAgo: Double? = nil, failures: Int? = nil, nextIn: Double? = nil) -> CloudChatState {
            CloudChatState(source: source, reason: reason, readAt: readAgo.map { ms - $0 * 1000 }, screenAt: screenAgo.map { ms - $0 * 1000 }, failures: failures, nextReadAt: nextIn.map { ms + $0 * 1000 })
        }
        let messages: [ChatMessage] = [
            #"{"id":"u1","role":"user","text":"Fix the flaky checkout test and open a PR.","ts":\#(Int(ms) - 600_000)}"#,
            #"{"id":"a1","role":"assistant","text":"I found the race in `checkout.test.ts`: the cart is read before the mock settles. I am adding an await and re-running the suite.","ts":\#(Int(ms) - 540_000)}"#,
        ].compactMap { try? JSONDecoder().decode(ChatMessage.self, from: Data($0.utf8)) }
        // (file, link, chat, cached screen, show messages)
        let cases: [(String, CloudLink?, CloudChatState, String?, Bool)] = [
            ("chat-mirror-down", link("reconnecting", attempt: 3, nextIn: 30), chat("mirror-down", screenAgo: 12 * 60), screen, false),
            ("chat-reading-failed", nil, chat("reading-failed", readAgo: 90, failures: 3, nextIn: 8), nil, false),
            ("chat-no-transcript", nil, chat("no-transcript"), nil, false),
            ("chat-box-paused", link("paused", attempt: 0, nextIn: nil), chat("box-paused", screenAgo: 2 * 3600), screen, false),
            ("chat-box-deleted", link("deleted", attempt: 0, nextIn: nil), chat("box-deleted"), nil, false),
            ("chat-idle-empty", nil, chat("idle-empty"), nil, false),
            ("chat-strip-mirror-down", link("reconnecting", attempt: 2, nextIn: 15), chat("mirror-down", source: "transcript"), nil, true),
            ("chat-strip-reading-failed", nil, chat("reading-failed", source: "transcript", readAgo: 120, failures: 2, nextIn: 8), nil, true),
            ("chat-worst-attempt-40", link("reconnecting", attempt: 40, nextIn: 120), chat("mirror-down", screenAgo: 3 * 86_400), screen, false),
            ("chat-worst-zero-wait", link("reconnecting", attempt: 1, nextIn: 0), chat("mirror-down"), nil, false),
        ]
        var ok = true
        for (name, link, chat, text, withMessages) in cases {
            let store = AppStore(demo: true)
            store.connection = .demo
            if let text { store.terminals[pane] = text }
            let agent = try? JSONDecoder().decode(Agent.self, from: Data(#"{"paneId":"w1:p9","kind":"claude","name":"Claude Code","status":"idle"}"#.utf8))
            let view = VStack(alignment: .leading, spacing: 22) {
                HStack(spacing: 10) {
                    BotIcon(size: 14, color: Theme.textStrong)
                    Text("Fix flaky checkout test").font(Theme.font(15, .semibold)).foregroundStyle(Theme.textStrong)
                }
                Rectangle().fill(Theme.line).frame(height: 1)
                if withMessages {
                    TranscriptView(messages: messages, orchestrator: nil, working: false)
                    CloudChatStrip(chat: chat, link: link)
                } else {
                    NoTranscriptView(paneId: pane, agent: agent, cloudLink: link, cloudChat: chat)
                }
            }
            .padding(24).frame(width: 760, alignment: .leading).background(Theme.page)
            ok = write(view, store: store, to: url.appendingPathComponent("\(name).png")) && ok
        }
        return ok
    }

    private static func write<V: View>(_ view: V, store: AppStore, to file: URL) -> Bool {
        let r = ImageRenderer(content: view.environment(store).environment(\.renderingSnapshot, true).environment(\.colorScheme, ChatRenderAppearance.scheme))
        r.scale = 2
        r.proposedSize = ProposedViewSize(width: 760, height: nil)
        guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else {
            FileHandle.standardError.write(Data("render-cloud-link: could not render \(file.lastPathComponent)\n".utf8))
            return false
        }
        try? png.write(to: file)
        print("\(file.path)  \(Int(img.size.width))×\(Int(img.size.height)) pt")
        return true
    }
}
