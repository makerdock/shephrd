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
        dropStaleDrafts(in: paneId, page: messages)
        if transcriptPages[paneId] == nil || cached.isEmpty || !meets {
            transcriptPages[paneId] = page ?? TranscriptPage(cursor: nil, hasMore: false)
        }
    }

    /// A reply that was streaming when the event stream dropped, whose finished copy has another id: the agent has stopped
    /// and the page just read doesn't have the draft, so it would show as half a reply still being written for good.
    private func dropStaleDrafts(in paneId: String, page: [ChatMessage]) {
        guard let ws = AppStore.workspaceId(ofAgentPane: paneId), let oldest = page.first?.ts else { return }
        let status = agentState(ws).status
        guard status != .working, status != .starting else { return }
        let ids = Set(page.map(\.id))
        let stale: (ChatMessage) -> Bool = { $0.streaming == true && $0.ts >= oldest && !ids.contains($0.id) }
        if transcripts[paneId]?.contains(where: stale) == true { transcripts[paneId]?.removeAll(where: stale) }
    }

    /// Whether an event's messages belong to another conversation than the loaded thread: the pane's agent was cleared or
    /// restarted. Unknown (not loaded, or no session yet) is not another.
    static func isOtherSession(_ incoming: String, than loaded: String?) -> Bool {
        guard let loaded, !loaded.isEmpty, !incoming.isEmpty else { return false }
        return loaded != incoming
    }

    /// A `messages` event for one pane. One from a new session replaces the thread (the server sends a new session's
    /// first messages only to who asks): the chat is read again, and what arrives meanwhile is merged after it.
    func receiveMessages(_ messages: [ChatMessage], sessionId: String, into paneId: String) {
        // Only a live agent's messages are pushed: a pane that was offline is back, so its note goes.
        if offlinePanes.contains(paneId) { offlinePanes.remove(paneId) }
        guard Self.isOtherSession(sessionId, than: transcriptSessions[paneId]) else { return merge(messages, into: paneId) }
        let reading = newSession[paneId] != nil
        newSession[paneId, default: []].append((sessionId, messages))
        guard !reading else { return }
        let generation = serverGeneration
        Task {
            await loadContent(paneId: paneId)
            guard generation == serverGeneration else { return }
            let waited = newSession.removeValue(forKey: paneId) ?? []
            // Still the old session: the read failed (and said so). The next event asks again.
            for (session, late) in waited where session == transcriptSessions[paneId] { merge(late, into: paneId) }
        }
    }

    /// Every chat on screen, and every one with a message still waiting for its echo, read again: the event stream was
    /// down, and what was sent meanwhile is not sent again.
    func reloadOpenChats() async {
        for pane in openChats where pending[pane]?.isEmpty ?? true { await loadContent(paneId: pane) }
        await reloadPendingChats()
    }

    /// Whether `paneId` has older messages on the server than the ones loaded.
    func hasOlder(_ paneId: String) -> Bool { transcriptPages[paneId]?.hasMore == true }

    /// Loads the page before the oldest loaded message. One request per pane at a time.
    func loadOlder(paneId: String) async {
        guard !demo, let page = transcriptPages[paneId], page.hasMore, let cursor = page.cursor, !loadingOlder.contains(paneId) else { return }
        loadingOlder.insert(paneId)
        defer { loadingOlder.remove(paneId) }
        olderFailed.remove(paneId)
        let session = transcriptSessions[paneId]
        let generation = serverGeneration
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
            // The chat moved on to another session (or server) while this one's page was read.
            guard generation == serverGeneration, session == transcriptSessions[paneId] else { return }
            merge(messages, into: paneId)
            transcriptPages[paneId] = next ?? TranscriptPage(cursor: nil, hasMore: false)
        } catch {
            guard generation == serverGeneration else { return }
            olderFailed.insert(paneId)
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
