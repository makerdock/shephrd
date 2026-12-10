import SwiftUI

// How the Workspace agent acknowledged a message you sent (`ChatMessage.ack`, decided on the server): a reaction badge
// on your bubble (… while its turn runs, 👍 once done, ! on error), "Seen" / the error in the footer, and, when the turn
// wrote no text, one compact line saying what it did: "Sent to <Session>", "Started <Session>", "Noted" (the badge already carries the 👍).

/// The reaction badge on the bubble's corner.
struct AckBadge: View {
    var ack: MessageAck

    var body: some View {
        Group {
            switch ack.state {
            case .working:
                Text("…").font(Theme.font(12, .semibold)).foregroundStyle(Theme.text)
            case .error:
                Image(systemName: "exclamationmark").font(.system(size: 10, weight: .bold)).foregroundStyle(Theme.destructive)
            default:
                Text("👍").font(.system(size: 12))
            }
        }
        .frame(minWidth: 24, minHeight: 22)
        .padding(.horizontal, 2)
        // Paper with a hairline, so it reads on the ink bubble's corner in both appearances.
        .background(Capsule().fill(Theme.page))
        .overlay(Capsule().strokeBorder(ack.state == .error ? Theme.destructive.opacity(0.6) : Theme.line))
        .motion(Motion.quick, value: ack.state)
        .help(help)
        .accessibilityLabel(help)
    }

    private var help: String {
        switch ack.state {
        case .working: return "Seen: the Workspace agent is on it"
        case .error: return "Didn't finish: \(ack.error ?? "the turn failed")"
        default: return "Handled"
        }
    }
}

/// The footer's ack words after "You · 11m ago": " · Seen" while working, " · Didn't finish" on error.
struct AckFooter: View {
    var ack: MessageAck

    var body: some View {
        switch ack.state {
        case .working:
            HStack(spacing: 5) {
                Text("·")
                Spinner(size: 9, color: Theme.text)
                Text("Seen")
            }
        case .error:
            Text("· Didn't finish").foregroundStyle(Theme.destructive).help(ack.error ?? "")
        default:
            EmptyView()
        }
    }
}

/// "Sent to <Session chip>" under your message, for a turn that answered with tool calls only.
struct AckLine: View {
    @Environment(AppStore.self) private var store
    var ack: MessageAck
    var workspaceId: String?

    var body: some View {
        if let text = Self.text(ack, isSession: { store.chipContext().orchestratorIds.contains($0) }) {
            MarkdownText(text: text, size: 12.5, color: Theme.text, workspaceId: workspaceId)
                .frame(maxWidth: 460, alignment: .trailing)
        }
    }

    /// The line's text. A target whose tab is still open is written as its herdr id, which `MarkdownText` draws as a
    /// chip; otherwise by name (a name the fleet knows still becomes a chip, `ChatRefs`). Pure, for tests.
    static func text(_ ack: MessageAck, isSession: (String) -> Bool) -> String? {
        guard let verb = ack.lineVerb else { return nil }
        let names = ack.targets.map { t -> String in
            if let r = t.ref, isSession(r),
               ChatRefs.sessionIdPattern.firstMatch(in: r, range: NSRange(location: 0, length: (r as NSString).length)) != nil {
                return r
            }
            return t.label
        }
        return names.isEmpty ? verb : "\(verb) \(names.joined(separator: ", "))"
    }
}
