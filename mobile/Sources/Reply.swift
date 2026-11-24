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
            // A right-only pan (DirectionalPan.swift): a SwiftUI drag here kept the chat from scrolling at all when
            // the drag started on a message.
            .directionalPan(.right, enabled: enabled, DirectionalDrag(changed: changed, ended: { _, _ in ended() }))
    }

    private func changed(_ t: CGSize) {
        // The SwiftUI drag (iOS 17) reports every direction: decide on its first move.
        if horizontal == nil {
            horizontal = DragDirection.right.matches(t)
            if horizontal == true { store.swipingMessage = true }
        }
        guard horizontal == true else { return }
        let w = max(0, t.width)
        // Past `travel` it rubber-bands.
        dx = w > travel ? travel + (w - travel) * 0.15 : w
    }

    private func ended() {
        if horizontal == true && dx >= trigger { action() }
        withAnimation(.spring(duration: 0.28)) { dx = 0 }
        horizontal = nil
        store.swipingMessage = false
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
    /// Takes all the width it is offered (`ReplyStack`, when the quote is cut to the bubble's width), so its leading
    /// edge lines up with the bubble's instead of stopping wherever the truncated text ends.
    var fills = false

    var body: some View {
        Button { onTap?(ref) } label: {
            HStack(spacing: 7) {
                // The accent rule is its own capsule, inset from the strip's corners: clipped to the strip's 12 pt
                // corners, a 2.5 pt rule at its very edge was cut into a curved sliver.
                Capsule().fill(Theme.accent.opacity(0.7)).frame(width: 2.5).padding(.vertical, 1)
                Image(systemName: "arrowshape.turn.up.left.fill").font(.system(size: 10, weight: .semibold)).foregroundStyle(Theme.accent)
                Text(ref.quote).font(.footnote).foregroundStyle(Theme.text2).lineLimit(1).truncationMode(.tail)
            }
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: fills ? .infinity : nil, alignment: .leading)
            .padding(.leading, 7).padding(.trailing, 12).padding(.vertical, 6)
            // The Mac's `ReplyQuoteView`: a quiet strip one step above the background, with the bubble's corner family.
            .background(Theme.surface1, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(onTap == nil)
        .accessibilityLabel("Replying to: \(ref.quote)")
        .accessibilityHint("Shows the original message")
    }
}

/// A reply's quote stacked over its bubble, trailing-aligned, the quote no wider than the bubble: a long quote
/// truncates at the bubble's leading edge instead of sticking out past it. A short bubble ("ok") still leaves the quote
/// `minQuoteWidth` to be readable. Subviews: the quote, then the bubble.
struct ReplyStack: Layout {
    var spacing: CGFloat = 6
    var minQuoteWidth: CGFloat = 160

    private func sizes(_ proposal: ProposedViewSize, _ subviews: Subviews) -> (quote: CGSize, bubble: CGSize) {
        guard subviews.count == 2 else { return (.zero, .zero) }
        let bubble = subviews[1].sizeThatFits(ProposedViewSize(width: proposal.width, height: nil))
        let room = proposal.width ?? .infinity
        let width = min(room, max(bubble.width, minQuoteWidth))
        // The quote's own width when it fits, else exactly the bubble's (it truncates and, with `fills`, spans it).
        let ideal = subviews[0].sizeThatFits(.unspecified)
        let w = min(ideal.width, width)
        let quote = subviews[0].sizeThatFits(ProposedViewSize(width: w, height: nil))
        return (CGSize(width: w, height: quote.height), bubble)
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let s = sizes(proposal, subviews)
        return CGSize(width: max(s.quote.width, s.bubble.width), height: s.quote.height + spacing + s.bubble.height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard subviews.count == 2 else { return }
        let s = sizes(ProposedViewSize(width: bounds.width, height: nil), subviews)
        subviews[0].place(at: CGPoint(x: bounds.maxX, y: bounds.minY), anchor: .topTrailing, proposal: ProposedViewSize(s.quote))
        subviews[1].place(at: CGPoint(x: bounds.maxX, y: bounds.minY + s.quote.height + spacing), anchor: .topTrailing,
                          proposal: ProposedViewSize(s.bubble))
    }
}

/// "Replying to <author>" over the quote, above the composer, with × to cancel.
struct PhoneReplyBar: View {
    let draft: ReplyDraft
    var cancel: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            Capsule().fill(Theme.accent).frame(width: 3)
            VStack(alignment: .leading, spacing: 2) {
                Text("Replying to \(draft.author)").font(.caption.weight(.semibold)).foregroundStyle(Theme.accent)
                    .lineLimit(1).truncationMode(.tail)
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
        // As tall as its two lines, never more. The accent rule is a shape with no height of its own, and the composer
        // sits in the chat's bottom safe-area inset, which offers all the height there is: without this the bar grew to
        // fill the screen over the transcript (a Needs-you card's Reply made it a green-ruled box with no messages).
        .fixedSize(horizontal: false, vertical: true)
        .padding(.leading, 12).padding(.trailing, 6).padding(.vertical, 8)
        .frame(minHeight: 44)
        .background(Theme.surface1, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(Theme.line, lineWidth: Theme.hairline))
    }
}
