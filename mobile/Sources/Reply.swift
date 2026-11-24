import SwiftUI

// Replies on the phone (docs/API.md "Replies"): swipe a message right, or long-press → Reply, to quote it above the
// composer; the sent message carries a `[reply to <id>] "<quote>"` header (`ReplyDraft` / `ReplyRef` in the Mac's
// Wire.swift, compiled in), and its bubble shows the quote, which scrolls to the original when tapped.

/// Swipe a message to the right to reply, as in Messages: it follows your finger, an arrow fades in behind it, and
/// letting go past `trigger` replies (with a tick of haptics when it arms). Drags that start vertical stay with the
/// chat's scroll view, and the project pager holds still while you swipe (`MobileStore.swipingMessage`).
struct SwipeToReply: ViewModifier {
    @Environment(MobileStore.self) private var store
    var enabled: Bool
    var action: () -> Void
    @State private var dx: CGFloat = 0
    /// Decided on the drag's first move: true when it is a swipe to the right, false for anything else.
    @State private var horizontal: Bool?
    private let trigger: CGFloat = 52
    private let travel: CGFloat = 72

    func body(content: Content) -> some View {
        let progress = min(dx / trigger, 1)
        content
            .offset(x: dx)
            .background(alignment: .leading) {
                Image(systemName: "arrowshape.turn.up.left.fill")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(dx >= trigger ? Theme.onAccent : Theme.text2)
                    .frame(width: 32, height: 32)
                    .background(dx >= trigger ? Theme.accent : Theme.surface2, in: Circle())
                    .scaleEffect(0.6 + 0.4 * progress)
                    .opacity(Double(progress))
                    .accessibilityHidden(true)
            }
            .sensoryFeedback(.impact(weight: .light), trigger: dx >= trigger) { _, armed in armed }
            .simultaneousGesture(drag, including: enabled ? .all : .subviews)
    }

    private var drag: some Gesture {
        DragGesture(minimumDistance: 12, coordinateSpace: .local)
            .onChanged { v in
                if horizontal == nil {
                    horizontal = v.translation.width > 0 && abs(v.translation.width) > abs(v.translation.height) * 1.5
                    if horizontal == true { store.swipingMessage = true }
                }
                guard horizontal == true else { return }
                let w = max(0, v.translation.width)
                // Past `travel` it rubber-bands.
                dx = w > travel ? travel + (w - travel) * 0.15 : w
            }
            .onEnded { _ in
                if horizontal == true && dx >= trigger { action() }
                withAnimation(.spring(duration: 0.28)) { dx = 0 }
                horizontal = nil
                store.swipingMessage = false
            }
    }
}

extension View {
    /// Swipe right and long-press → Reply (and Copy) on a chat message.
    func replyable(_ enabled: Bool, text: String, reply: @escaping () -> Void) -> some View {
        modifier(SwipeToReply(enabled: enabled, action: reply))
            .contextMenu {
                if enabled {
                    Button { reply() } label: { Label("Reply", systemImage: "arrowshape.turn.up.left") }
                    Button { UIPasteboard.general.string = text } label: { Label("Copy", systemImage: "doc.on.doc") }
                }
            }
    }
}

/// The quote above a reply bubble: ↩ and one line of the original. Tap scrolls to it.
struct ReplyQuote: View {
    let ref: ReplyRef
    var onTap: ((ReplyRef) -> Void)?

    var body: some View {
        Button { onTap?(ref) } label: {
            HStack(spacing: 6) {
                Image(systemName: "arrowshape.turn.up.left.fill").font(.system(size: 10, weight: .semibold)).foregroundStyle(Theme.accent)
                Text(ref.quote).font(.footnote).foregroundStyle(Theme.text2).lineLimit(1).truncationMode(.tail)
            }
            .padding(.leading, 10).padding(.trailing, 12).padding(.vertical, 6)
            .background(alignment: .leading) {
                ZStack(alignment: .leading) {
                    Theme.surface1
                    Theme.accent.frame(width: 2.5)
                }
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            }
        }
        .buttonStyle(.plain)
        .disabled(onTap == nil)
        .accessibilityLabel("Replying to: \(ref.quote)")
        .accessibilityHint("Shows the original message")
    }
}

/// "Replying to <author>" over the quote, above the composer, with × to cancel.
struct PhoneReplyBar: View {
    let draft: ReplyDraft
    var cancel: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            Theme.accent.frame(width: 3).clipShape(Capsule())
            VStack(alignment: .leading, spacing: 2) {
                Text("Replying to \(draft.author)").font(.caption.weight(.semibold)).foregroundStyle(Theme.accent)
                Text(draft.ref.quote).font(.footnote).foregroundStyle(Theme.text2).lineLimit(1).truncationMode(.tail)
            }
            Spacer(minLength: 4)
            Button(action: cancel) {
                Image(systemName: "xmark").font(.system(size: 12, weight: .bold)).foregroundStyle(Theme.text2)
                    .frame(width: 30, height: 30).background(Theme.surface2, in: Circle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Cancel reply")
        }
        .padding(.leading, 12).padding(.trailing, 6).padding(.vertical, 8)
        .frame(minHeight: 44)
        .background(Theme.surface1, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(Theme.line, lineWidth: Theme.hairline))
    }
}
