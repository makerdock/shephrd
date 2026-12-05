import SwiftUI

#if DEBUG
/// `-chatStreamFixture`: the real home on `HomeFixtures`' projects (open it on the first one's chat with
/// `-selectedWorkspace fx0`), then the Workspace agent's chat plays back what a reply does to it, with no server:
/// your message, a reply streaming in (`stream:msg_…:0` growing, as #248 sends it), a tool call splitting it into a second
/// segment, the finished copies replacing both under the same ids, and a stream reconnect reading the chat again
/// (`reloadOpenChats`, #251: the whole page replaced). For recordings of the chat staying pinned to its newest message.
struct ChatStreamFixtureScreen: View {
    @Environment(MobileStore.self) private var store

    var body: some View {
        // Seeded before the home is built, so it restores `-selectedWorkspace` instead of opening on the Overview.
        if store.state == nil {
            Color.clear.onAppear {
                var chats = HomeFixtures.chats
                chats[ChatStreamFixture.key] = ChatStreamFixture.history
                store.seedFixture(HomeFixtures.state, chats: chats)
            }
        } else {
            ProjectsHome().task { await ChatStreamFixture.play(store) }
        }
    }
}

enum ChatStreamFixture {
    static let key = "fx0"
    static let start = 1_764_000_000.0 + 61 * 60

    /// 60 messages of very different heights (one-liners, long replies with lists and code), like a real Workspace agent
    /// chat: the lazy stack's estimate of rows it hasn't built is far off, which is what strands the scroll offset.
    static var history: [ChatMessage] {
        (1...60).map { n in
            let user = n.isMultiple(of: 2)
            let text: String
            if user {
                text = n.isMultiple(of: 3) ? "Message \(n): ok" : "Message \(n): can you check the build for orbit-web and tell me what failed?"
            } else if n.isMultiple(of: 5) {
                text = "Message \(n): here's the full rundown.\n\n" + (1...8).map { "\($0). Step \($0) of the plan: read the logs, rerun the job, compare against main and note anything new." }.joined(separator: "\n")
                    + "\n\n```\nnpm run lint\n> eslint src --max-warnings 0\nsrc/routes/home.ts:3:1 error 'legacy' is defined but never used\n```\n\nThat's all for now."
            } else {
                text = "Message \(n): done."
            }
            return ChatMessage(id: "fx0-\(n)", role: user ? .user : .assistant, text: text, ts: 1_764_000_000.0 + Double(n) * 60)
        }
    }

    /// The reply's words, revealed a few at a time like text deltas.
    static let reply = """
    Here's what I found in the build for orbit-web.

    1. The `lint` job fails on a stale import in `src/routes/home.ts`; it was removed upstream yesterday.
    2. The e2e suite is green apart from the quarantined checkout test, which still flakes about one run in five.
    3. The bundle grew 14 kB since Monday, almost all of it the new chart library.

    I'll open a Session to drop the stale import and pin the chart library to the slimmer build. Nothing else needs you \
    right now; I'll report back when the PR is up.
    """

    static let followUp = """
    The Session is up and working on it. It has the failing lint output and the bundle report, and it'll put the PR \
    against main with a before/after of the bundle size. I'll ping you on the Needs-you card when it's ready to merge.
    """

    @MainActor
    static func play(_ store: MobileStore) async {
        func wait(_ s: Double) async { try? await Task.sleep(for: .milliseconds(Int(s * 1000))) }
        await wait(3)
        // Your message comes back.
        store.fixtureReceive(key, [ChatMessage(id: "fx-user", role: .user, text: "Why is the orbit-web build red?", ts: start)])
        await wait(1.5)
        // The reply streams in, a few words at a time.
        let words = reply.split(separator: " ", omittingEmptySubsequences: false)
        var n = 0
        while n < words.count {
            n = min(words.count, n + 3)
            store.fixtureReceive(key, [ChatMessage(id: "stream:msg_fx:0", role: .assistant, text: words[..<n].joined(separator: " "), ts: start + 2)])
            await wait(0.12)
        }
        await wait(1)
        // A tool call ends the first segment; the second streams in.
        let more = followUp.split(separator: " ", omittingEmptySubsequences: false)
        n = 0
        while n < more.count {
            n = min(more.count, n + 3)
            store.fixtureReceive(key, [ChatMessage(id: "stream:msg_fx:1", role: .assistant, text: more[..<n].joined(separator: " "), ts: start + 20)])
            await wait(0.12)
        }
        await wait(1.5)
        // The finished copies replace the streamed ones under the same ids (their text the same).
        store.fixtureReceive(key, [
            ChatMessage(id: "stream:msg_fx:0", role: .assistant, text: reply, ts: start + 2),
            ChatMessage(id: "stream:msg_fx:1", role: .assistant, text: followUp, ts: start + 20),
        ])
        await wait(3)
        // The event stream drops and reconnects: the open chat is read again and replaced whole.
        store.fixtureReload(key)
    }
}
#endif
