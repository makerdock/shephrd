import Foundation

/// Chats load in pages: the newest `chatPageSize` messages when a chat opens, older pages as you scroll up
/// (`loadOlder`), and every new message as an SSE `messages` append. Threads stay in `transcripts` when you switch
/// away, so reopening one is instant; the newest page is merged into it on reopen.
extension AppStore {
    static let chatPageSize = 60

    /// A chat's newest page arrived (`loadContent` / `loadAgent`). A different session, or a page that doesn't meet the
    /// cached thread (a gap: more new messages than a page while it was closed), replaces the thread; otherwise it is
    /// merged in and the cursor of older pages already loaded is kept.
    func applyNewestPage(_ messages: [ChatMessage], sessionId: String, page: TranscriptPage?, into paneId: String) {
        let cached = transcripts[paneId] ?? []
        let meets = page?.cursor.map { c in cached.isEmpty || cached.contains { $0.id == c } } ?? true
        if transcriptSessions[paneId] != sessionId || !meets {
            transcripts[paneId] = []
            transcriptPages[paneId] = nil
            transcriptSessions[paneId] = sessionId
        }
        merge(messages, into: paneId)
        if transcriptPages[paneId] == nil || cached.isEmpty || !meets {
            transcriptPages[paneId] = page ?? TranscriptPage(cursor: nil, hasMore: false)
        }
    }

    /// Whether `paneId` has older messages on the server than the ones loaded.
    func hasOlder(_ paneId: String) -> Bool { transcriptPages[paneId]?.hasMore == true }

    /// Loads the page before the oldest loaded message. One request per pane at a time.
    func loadOlder(paneId: String) async {
        guard !demo, let page = transcriptPages[paneId], page.hasMore, let cursor = page.cursor, !loadingOlder.contains(paneId) else { return }
        loadingOlder.insert(paneId)
        defer { loadingOlder.remove(paneId) }
        do {
            var messages: [ChatMessage] = []
            var next: TranscriptPage?
            if let ws = AppStore.workspaceId(ofAgentPane: paneId) {
                let r = try await api.workspaceAgent(ws, limit: Self.chatPageSize, before: cursor)
                if case .transcript(_, let m)? = r.content { messages = m }
                next = r.page
            } else {
                let (content, p, _) = try await api.content(paneId: paneId, limit: Self.chatPageSize, before: cursor)
                if case .transcript(_, let m) = content { messages = m }
                next = p
            }
            merge(messages, into: paneId)
            transcriptPages[paneId] = next ?? TranscriptPage(cursor: nil, hasMore: false)
        } catch {
            report(error)
        }
    }
}
/// `ChatBench`'s older-page step: loads the page before the oldest loaded message. False when there is none.
extension AppStore {
    func benchOlderPage(_ paneId: String) async -> Bool {
        guard hasOlder(paneId) else { return false }
        await loadOlder(paneId: paneId)
        return true
    }
}
