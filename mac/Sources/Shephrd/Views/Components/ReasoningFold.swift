import SwiftUI

/// The model's reasoning (`ChatMessage.reasoning`), as eve's own chat folds it: "Thinking…" and open while it streams,
/// "Reasoning" and closed once it is whole. Pure SwiftUI, shared with the iPhone.
/// While it streams, only the newest `streamingLines` lines show (`TailBox`), so a chunk never moves the chat around it.
struct ReasoningFold: View {
    let text: String
    let streaming: Bool
    /// The most lines a streaming fold shows.
    static let streamingLines = 6
    @State private var toggled = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var dim = false

    private var open: Bool { streaming != toggled }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button { toggled.toggle() } label: {
                HStack(spacing: 6) {
                    Text(streaming ? "Thinking…" : "Reasoning").font(.system(size: 13)).foregroundStyle(.secondary)
                        .opacity(streaming && !reduceMotion && dim ? 0.45 : 1)
                    Image(systemName: "chevron.right").font(.system(size: 8, weight: .semibold)).foregroundStyle(.tertiary)
                        .rotationEffect(.degrees(open ? 90 : 0))
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint(open ? "Hides the reasoning" : "Shows the reasoning")
            if open {
                Group {
                    if streaming {
                        let tail = ReasoningTail(text)
                        TailBox(full: tail.cut) {
                            Text(tail.text)
                            // Never drawn: its height is the box's limit, in this font's own line height on each platform.
                            Text(String(repeating: " \n", count: Self.streamingLines - 1) + " ").hidden().accessibilityHidden(true)
                        }
                        .clipped()
                        // Clipping hides the older lines but leaves them clickable, over the toggle and the message above.
                        .allowsHitTesting(false)
                    } else {
                        Text(text).textSelection(.enabled)
                    }
                }
                .font(.system(size: 13)).foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.leading, 10)
                .overlay(alignment: .leading) { Rectangle().fill(Color.secondary.opacity(0.25)).frame(width: 1) }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .animation(reduceMotion || !streaming ? nil : .easeInOut(duration: 0.8).repeatForever(autoreverses: true), value: dim)
        .onAppear { dim = true }
    }
}

/// The end of a growing text: enough to fill a streaming fold, so a long text is never laid out whole for each chunk.
struct ReasoningTail: Equatable {
    /// UTF-8 bytes kept at least, and how far the start moves at a time. The start stays put between moves: a start that
    /// followed every chunk would wrap the lines on screen differently each time.
    static let step = 4000

    let text: String
    /// Older text was left out.
    let cut: Bool

    init(_ full: String) {
        // Blank lines at the end would push the newest words up, out of the box.
        var end = full.endIndex
        while end > full.startIndex, full[full.index(before: end)].isWhitespace { end = full.index(before: end) }
        let body = full[..<end]
        let bytes = body.utf8
        let start = (bytes.count / Self.step - 1) * Self.step
        guard start > 0 else { (text, cut) = (String(body), false); return }
        let from = bytes.index(bytes.startIndex, offsetBy: start)
        // From a line's start when one is near, so the lines on screen wrap as they did before the move.
        let near = bytes[from...].prefix(Self.step / 2)
        let line = near.firstIndex(of: UInt8(ascii: "\n")).map { bytes.index(after: $0) }
        (text, cut) = (String(body[(line ?? from)...]), true)
    }
}

/// Lays out its first view at the width on offer and shows the bottom of it, no taller than its second view. `full` keeps that
/// height whatever the first view needs. Not a `ScrollView`: one under the pointer would take the chat's own scrolling.
private struct TailBox: Layout {
    let full: Bool

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let limit = subviews[1].sizeThatFits(.unspecified).height
        let content = subviews[0].sizeThatFits(ProposedViewSize(width: proposal.width, height: nil))
        return CGSize(width: min(content.width, proposal.width ?? .infinity), height: full ? limit : min(content.height, limit))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews[0].place(at: CGPoint(x: bounds.minX, y: bounds.maxY), anchor: .bottomLeading,
                          proposal: ProposedViewSize(width: bounds.width, height: nil))
        subviews[1].place(at: bounds.origin, proposal: .unspecified)
    }
}
