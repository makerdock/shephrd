import AppKit
import SwiftUI

/// The widths of the chat-first two-column layout (Project tab, Workspace agent tab): the chat takes what the detail
/// column leaves. Pure, so `ChatDetailLayoutTests` pins it.
enum ChatDetailLayout {
    /// The detail column never gets narrower or wider than this, dragged or not.
    static let minDetail: CGFloat = 320
    static let maxDetail: CGFloat = 460
    /// The chat column (with its padding) keeps at least this much; below it the detail column collapses.
    static let minChat: CGFloat = 640
    /// Default detail width: this share of the split's width, clamped to `defaultRange`.
    static let defaultFraction: CGFloat = 0.28
    static let defaultRange: ClosedRange<CGFloat> = 360...420

    static func defaultDetailWidth(total: CGFloat) -> CGFloat {
        min(max(total * defaultFraction, defaultRange.lowerBound), defaultRange.upperBound)
    }

    /// Too narrow for both columns: the detail column is hidden and opens over the chat from the header toggle.
    static func isNarrow(total: CGFloat) -> Bool { total - minDetail < minChat }

    /// The detail column's width. `stored` is the dragged width (≤ 0 means "not dragged": use the default). Clamped to
    /// `minDetail…maxDetail`, and so the chat keeps `minChat` (never below `minDetail`; `isNarrow` covers that case).
    static func detailWidth(stored: CGFloat, total: CGFloat) -> CGFloat {
        let want = stored > 0 ? stored : defaultDetailWidth(total: total)
        let upper = max(minDetail, min(maxDetail, total - minChat))
        return min(max(want, minDetail), upper)
    }

    /// The divider between the columns (`SplitDivider`).
    static let dividerWidth: CGFloat = 1

    /// The chat column's width: `total` less the divider and the detail column when it sits beside the chat (wide and
    /// not hidden); all of `total` otherwise (narrow, the column opens over the chat).
    static func chatWidth(total: CGFloat, detail: CGFloat, besideChat: Bool) -> CGFloat {
        besideChat ? max(0, total - dividerWidth - detail) : total
    }
}

/// One split's persisted state: the dragged detail width (0 = default) and whether the user hid the column, both in
/// `UserDefaults` under `layout.<id>.*`, plus whether the column is open over the chat in a narrow window (not kept).
struct DetailColumnPrefs: DynamicProperty {
    @AppStorage private var width: Double
    @AppStorage private var hidden: Bool
    @State private var narrowOpen = false

    init(_ id: String) {
        _width = AppStorage(wrappedValue: 0, "layout.\(id).detailWidth")
        _hidden = AppStorage(wrappedValue: false, "layout.\(id).detailHidden")
    }

    /// Bindings for the split, its divider and the header toggle.
    var column: DetailColumn { DetailColumn(width: $width, hidden: $hidden, narrowOpen: $narrowOpen) }
}

struct DetailColumn {
    var width: Binding<Double>
    var hidden: Binding<Bool>
    var narrowOpen: Binding<Bool>

    func isShown(total: CGFloat) -> Bool {
        ChatDetailLayout.isNarrow(total: total) ? narrowOpen.wrappedValue : !hidden.wrappedValue
    }

    /// Wide: hide or show the column (kept). Narrow: open or close it over the chat.
    func toggle(total: CGFloat) {
        withAnimation(.easeOut(duration: 0.16)) {
            if ChatDetailLayout.isNarrow(total: total) { narrowOpen.wrappedValue.toggle() } else { hidden.wrappedValue.toggle() }
        }
    }
}

/// Chat on the left taking the rest, a draggable 1 pt divider (double-click resets), the detail column on the right.
/// In a narrow window the detail column is hidden and, when toggled open, slides over the chat's trailing edge.
struct ChatDetailSplit<Chat: View, Detail: View>: View {
    var column: DetailColumn
    /// The split's own width (from the caller's `GeometryReader`, which also feeds the header toggle).
    var total: CGFloat
    var dividerTopInset: CGFloat = 0
    @ViewBuilder var chat: Chat
    @ViewBuilder var detail: Detail

    var body: some View {
        let narrow = ChatDetailLayout.isNarrow(total: total)
        let width = ChatDetailLayout.detailWidth(stored: column.width.wrappedValue, total: total)
        let beside = !narrow && !column.hidden.wrappedValue
        HStack(alignment: .top, spacing: 0) {
            // A width as a number, not `maxWidth: .infinity`: a flexible chat is probed at 0 and infinite width on every
            // layout pass, which rebuilt the header's `ViewThatFits` candidates and re-measured the lazy transcript
            // (the CPU loop `NeedsYouDock` describes).
            chat
                .frame(width: ChatDetailLayout.chatWidth(total: total, detail: width, besideChat: beside), alignment: .topLeading)
                .frame(maxHeight: .infinity, alignment: .topLeading)
            if beside {
                SplitDivider(width: column.width, current: width, total: total)
                    .padding(.top, dividerTopInset)
                detail
                    .frame(width: width)
                    .frame(maxHeight: .infinity, alignment: .top)
                    .transition(.move(edge: .trailing).combined(with: .opacity))
            }
        }
        .overlay(alignment: .topTrailing) {
            if narrow && column.narrowOpen.wrappedValue {
                HStack(spacing: 0) {
                    Rectangle().fill(Theme.line).frame(width: 1)
                    detail.frame(width: ChatDetailLayout.minDetail)
                }
                .frame(maxHeight: .infinity, alignment: .top)
                .background(Theme.surface)
                .shadow(color: .black.opacity(0.35), radius: 18, x: -6)
                .transition(.move(edge: .trailing))
            }
        }
        .clipped()
    }
}

/// The 1 pt line between the columns, with a 9 pt grab area: drag to resize the detail column, double-click to reset
/// it to the default width.
struct SplitDivider: View {
    @Binding var width: Double
    /// The detail column's width now, where a drag starts from.
    var current: CGFloat
    var total: CGFloat
    @State private var dragStart: CGFloat?
    @State private var hovering = false

    var body: some View {
        Rectangle()
            .fill(hovering || dragStart != nil ? Theme.ink5 : Theme.line)
            .frame(width: ChatDetailLayout.dividerWidth)
            .frame(maxHeight: .infinity)
            .overlay {
                Color.clear
                    .frame(width: 9)
                    .contentShape(Rectangle())
                    .onHover { inside in
                        guard inside != hovering else { return }
                        hovering = inside
                        if inside { NSCursor.resizeLeftRight.push() } else if dragStart == nil { NSCursor.pop() }
                    }
                    .gesture(
                        DragGesture(minimumDistance: 1, coordinateSpace: .global)
                            .onChanged { value in
                                let start = dragStart ?? current
                                if dragStart == nil { dragStart = start }
                                // Dragging left widens the detail column.
                                width = Double(ChatDetailLayout.detailWidth(stored: start - value.translation.width, total: total))
                            }
                            .onEnded { _ in
                                dragStart = nil
                                if !hovering { NSCursor.pop() }
                            }
                    )
                    .simultaneousGesture(TapGesture(count: 2).onEnded { width = 0 })
                    .help("Drag to resize · double-click to reset")
            }
    }
}

/// The header button that shows or hides the detail column (opens it over the chat in a narrow window).
struct DetailToggleButton: View {
    var column: DetailColumn
    var total: CGFloat

    var body: some View {
        let shown = column.isShown(total: total)
        Button { column.toggle(total: total) } label: {
            Image(systemName: "sidebar.right").font(.system(size: 13))
        }
        .buttonStyle(QuietButtonStyle(fill: shown ? Theme.ink3 : Theme.ink2, foreground: shown ? Theme.textStrong : Theme.text,
                                      horizontal: 9))
        .help(shown ? "Hide details" : "Show details")
    }
}
