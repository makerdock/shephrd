import SwiftUI

/// "· 3 queued ›": quiet text with a chevron that opens `QueuedInputsList`. Plain count when there is no list to open.
struct QueuedToggle: View {
    var count: Int
    var expandable: Bool
    var open: Bool
    var action: () -> Void

    var body: some View {
        if expandable {
            Button(action: action) {
                HoverWrap { hovering in
                    HStack(spacing: 3) {
                        Text("· \(count) queued").font(Theme.font(12.5))
                        Image(systemName: "chevron.right").font(.system(size: 8, weight: .semibold))
                            .rotationEffect(.degrees(open ? 90 : 0))
                    }
                    .foregroundStyle(hovering || open ? Theme.text : Theme.textFaint)
                    .contentShape(Rectangle())
                }
            }
            .buttonStyle(.plain)
            .help(open ? "Hide the queue" : "Show what is queued")
            .accessibilityLabel("\(count) queued")
            .accessibilityValue(open ? "expanded" : "collapsed")
        } else {
            Text("· \(count) queued").font(Theme.font(12.5)).foregroundStyle(Theme.textFaint)
        }
    }
}

/// What the Workspace agent has queued, in the server's order: who sent it and a one-line preview. Click a row for its full text
/// (hover shows it too). Read-only: the agent's inbox has no way to take an input back, so there is no remove.
/// Long queues scroll; the server lists at most `QUEUE_LIST_MAX`, so `total` can be larger than `queue`.
/// The order is the server's best guess at the run order (on the Claude and eve harnesses your message goes ahead of
/// waiting reports) and the harness can batch inputs, so rows are numbered only: no row is marked as the one in flight.
/// A message eve took into the running turn says "In this turn" (`QueuedInput.joined`): it isn't waiting for its own.
struct QueuedInputsList: View {
    static let visibleRows = 6
    static let rowHeight: CGFloat = 26

    var queue: [QueuedInput]
    var total: Int
    @State private var expanded: Set<String> = []

    var body: some View {
        let rows = VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(queue.enumerated()), id: \.element.id) { i, item in
                row(item, number: i + 1)
            }
            if total > queue.count {
                Text("+\(total - queue.count) more not shown").font(Theme.font(11.5)).foregroundStyle(Theme.textFaint)
                    .padding(.horizontal, 10).padding(.vertical, 5)
            }
        }
        Group {
            if queue.count > Self.visibleRows {
                ScrollView { rows }.frame(height: Self.rowHeight * CGFloat(Self.visibleRows))
            } else {
                rows
            }
        }
        .padding(.vertical, 4)
        .frame(maxWidth: 520, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: Theme.radiusSm).fill(Theme.ink2))
        // Items leave as turns end: forget the ones that are gone.
        .onChange(of: queue.map(\.id)) { _, ids in expanded.formIntersection(ids) }
    }

    private func row(_ item: QueuedInput, number: Int) -> some View {
        let isOpen = expanded.contains(item.id)
        return Button {
            if isOpen { expanded.remove(item.id) } else { expanded.insert(item.id) }
        } label: {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text("\(number)")
                    .font(Theme.mono(10.5)).foregroundStyle(Theme.textFaint).frame(width: 24, alignment: .trailing)
                Text(item.kind.label).font(Theme.font(11.5, .medium)).foregroundStyle(Theme.textFaint)
                    .lineLimit(1).fixedSize()
                Text(item.text.isEmpty ? "(empty)" : item.text)
                    .font(Theme.font(12.5)).foregroundStyle(Theme.text)
                    .lineLimit(isOpen ? nil : 1).truncationMode(.tail)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .fixedSize(horizontal: false, vertical: isOpen)
                if item.joined == true {
                    Text("In this turn").font(Theme.font(11.5)).foregroundStyle(Theme.textFaint)
                        .lineLimit(1).fixedSize()
                }
            }
            .padding(.horizontal, 10).padding(.vertical, 5)
            .frame(minHeight: Self.rowHeight, alignment: .top)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(item.text)
        .accessibilityLabel(item.joined == true ? "\(item.kind.label), in this turn: \(item.text)" : "\(item.kind.label): \(item.text)")
    }
}
