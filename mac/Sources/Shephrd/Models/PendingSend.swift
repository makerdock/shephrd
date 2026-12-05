import Foundation

/// A chat message you sent that hasn't come back in the transcript yet: the pending bubble under the chat, in both apps
/// (the iPhone's `MobileStore.sending`, the Mac's `AppStore.pending`). Compiled into the iPhone app as-is (project.yml).
///
/// - `id` is its `clientId` on the wire (`WorkspaceAgentMessageRequest`): Retry sends it again under the same id and the
///   server doesn't take it twice (server/src/http/client-ids.ts).
/// - It leaves the list when its echo comes back (`unechoed`), from the event stream or from any page read of the chat,
///   so a missed `messages` event (the stream was down) can't leave it pending forever.
/// - Not echoed within the confirm timeout (and its agent not busy), it shows as `failed`: Retry or Dismiss.
struct PendingSend: Identifiable, Hashable, Sendable {
    let id: String
    /// What goes to the server: your words, with the reply header for a reply.
    let text: String
    /// `UploadedImage.path`s sent with it.
    let attachments: [String]
    /// What the bubble shows and what its echo contains: the words (without a reply header), then each path on its own line.
    let shown: String
    /// The message it replies to (its quote shows over the bubble).
    let replyTo: ReplyRef?
    /// When it was sent (ms epoch, this device's clock).
    let sentAt: Double
    /// Your messages the chat already had when it was sent: none of them is its echo.
    let earlier: Set<String>
    /// Not echoed in time: shows Retry and Dismiss.
    var failed = false

    /// How far an echo's `ts` (the Mac's clock) may be before `sentAt` (this device's clock) and still count: clock skew.
    static let skewMs: Double = 10 * 60_000

    init(text: String, attachments: [String] = [], existing: [ChatMessage], id: String = UUID().uuidString,
         sentAt: Double = Date().timeIntervalSince1970 * 1000) {
        let reply = ReplyRef.parse(text)
        self.id = id
        self.text = text
        self.attachments = attachments
        // As the server's `withAttachments` writes it, so the bubble shows the images and the echo contains it.
        self.shown = [reply?.text ?? text, attachments.joined(separator: "\n")].filter { !$0.isEmpty }.joined(separator: "\n\n")
        self.replyTo = reply?.ref
        self.sentAt = sentAt
        self.earlier = Set(existing.filter { $0.role == .user }.map(\.id))
    }

    /// Whether `m` is this message come back: one of yours, new since it was sent, holding its words.
    func isEcho(_ m: ChatMessage) -> Bool {
        guard m.role == .user, !earlier.contains(m.id), m.ts >= sentAt - Self.skewMs else { return false }
        let mine = shown.trimmingCharacters(in: .whitespacesAndNewlines)
        return mine.isEmpty ? false : m.text.contains(mine)
    }

    /// `pending` without the ones `messages` echo, each echo taken by one pending message only (oldest first).
    static func unechoed(_ pending: [PendingSend], by messages: [ChatMessage]) -> [PendingSend] {
        var left = pending
        var used = Set<String>()
        for m in messages where m.role == .user && !used.contains(m.id) {
            if let i = left.firstIndex(where: { $0.isEcho(m) }) {
                left.remove(at: i)
                used.insert(m.id)
            }
        }
        return left
    }
}
