import Foundation

// Shephrd's own turns in a chat, drawn as small centered chips instead of your bubbles (Foundation only: the iPhone
// compiles this file too, mobile/project.yml). The server tags each one (`ChatMessage.notice`, transcripts/notice.ts):
// - consecutive `[report]` turns collapse into one "📥 3 updates read" chip,
// - a `[reminder]` is "⏰ Reminder: <title>",
// - a context compaction's continuation summary is "Context compacted",
// - a `[shephrd]` prompt (a scheduled run or review, an alignment interview) is its title.
// Tapping a chip opens the text it stands for. The agent's replies stay as they are.

/// One chip: the turns it stands for, oldest first (several only for `updates`).
struct SystemChip: Hashable, Identifiable, Sendable {
    enum Kind: Hashable, Sendable { case updates, reminder, compaction, shephrd }

    var kind: Kind
    var messages: [ChatMessage]

    /// The first turn's id: stable while later reports join the chip, so an open chip stays open.
    var id: String { messages.first?.id ?? "chip" }
    /// When the newest turn in it arrived.
    var ts: Double { messages.last?.ts ?? 0 }

    /// The chip for a turn Shephrd wrote, or nil for anything else (yours, the agent's).
    init?(_ m: ChatMessage) {
        guard let n = m.folded else { return nil }
        switch n.kind {
        case .report: kind = .updates
        case .reminder: kind = .reminder
        case .compaction: kind = .compaction
        // A kind this build doesn't know still never shows as your bubble.
        case .shephrd, .supervisor, .unknown: kind = .shephrd
        }
        messages = [m]
    }

    /// The notices, in order.
    var notices: [ChatNotice] { messages.compactMap(\.folded) }

    /// "📥 3 updates read", "⏰ Reminder: Session health check", "Context compacted", "Scheduled run “Nightly QA”".
    var label: String {
        let first = notices.first
        switch kind {
        case .updates:
            return messages.count == 1 ? "📥 1 update read" : "📥 \(messages.count) updates read"
        case .reminder:
            return "⏰ Reminder: \(first?.title ?? "Reminder")"
        case .compaction:
            return "Context compacted"
        case .shephrd:
            let title = first?.title ?? first?.summary ?? ""
            return title.isEmpty ? "From Shephrd" : title
        }
    }

    /// The text an opened chip shows: each turn's whole text without its tag, oldest first.
    var body: String {
        notices.map(\.body).joined(separator: "\n\n")
    }

    /// `next` folded into this chip: a report after reports joins them. Nil when it starts a chip of its own.
    func merging(_ next: SystemChip) -> SystemChip? {
        guard kind == .updates, next.kind == .updates else { return nil }
        var out = self
        out.messages += next.messages
        return out
    }
}

/// A chat thread with Shephrd's turns folded into chips: the iPhone's list, and what the Mac's `ChatItem.build` does
/// between its work blocks.
enum ChatEntry: Hashable, Identifiable, Sendable {
    case message(ChatMessage)
    case chip(SystemChip)

    var id: String {
        switch self {
        case .message(let m): return m.id
        case .chip(let c): return c.id
        }
    }

    /// The messages in order, each of Shephrd's turns as a chip, consecutive reports in one.
    static func build(_ messages: [ChatMessage]) -> [ChatEntry] {
        var out: [ChatEntry] = []
        for m in messages {
            guard let chip = SystemChip(m) else { out.append(.message(m)); continue }
            if case .chip(let last)? = out.last, let merged = last.merging(chip) {
                out[out.count - 1] = .chip(merged)
            } else {
                out.append(.chip(chip))
            }
        }
        return out
    }
}

extension ReplyRef {
    /// A quick reply: one of a decision's buttons (`MessageDecision.reply`, `AttentionItem.chatReply`), which sends
    /// `Re: <question> (approval ask:<id>) — <choice>`. It is yours, so it stays your bubble, in a compact form:
    /// "↩︎ <choice>".
    var isPick: Bool { id.hasPrefix("ask:") }

    /// What a quick reply answers, for the quiet line above its pill: the card's question (or the message's quote), one
    /// line. Nil when the reference carries no words: the pill then stands alone, as it always did.
    var contextLine: String? {
        let q = quote.trimmingCharacters(in: .whitespacesAndNewlines)
        return q.isEmpty ? nil : q
    }

    /// The words to show as "↩︎ <choice>" for `text` replying with this ref, or nil to show the usual quote and bubble.
    /// Only a pick: one short line (a reply you typed to the same card keeps its quote).
    func pickLabel(_ text: String) -> String? {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isPick, !t.isEmpty, t.count <= 80, !t.contains("\n") else { return nil }
        return "↩︎ \(t)"
    }
}
