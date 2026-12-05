import SwiftUI

/// Where a Session/Project and its Workers run, beside the harness mark: "☁︎ ×2" (two Workers in Instabox boxes),
/// "local ×1", "NoMac" while a cloud Mac is up. Hover and VoiceOver give the box and machine ids and the reason for
/// any local fallback (`ExecutionInfo.detail`). Empty when there is nothing to say. Pure SwiftUI (no AppKit, no Theme),
/// because the iOS app compiles this file too (`mobile/project.yml`).
struct ExecutionMark: View {
    var execution: ExecutionInfo?
    var size: CGFloat = 11

    var body: some View {
        if let e = execution, !e.compact.isEmpty {
            Text(e.compact)
                .font(.system(size: size, weight: .medium))
                .foregroundStyle(.secondary)
                .lineLimit(1).fixedSize()
                .help(e.detail)
                .accessibilityElement()
                .accessibilityLabel("Workers: \(e.detail)")
        }
    }
}

/// The header chip: "[☁︎ Instabox · Workers ☁︎ ×2 · NoMac]", with the detail on hover.
struct ExecutionChip: View {
    var execution: ExecutionInfo?
    var font: Font = .system(size: 12)
    @State private var showWhy = false

    var body: some View {
        if let e = execution {
            let label = Text(e.summary).font(font)
            if e.whyLine != nil {
                // Click for the reason popover; hover still shows the full detail.
                Button { showWhy.toggle() } label: { label.underline(pattern: .dot).lineLimit(1).fixedSize() }
                    .buttonStyle(.plain)
                    .help(e.detail)
                    .popover(isPresented: $showWhy) { ExecutionReasonView(execution: e) }
                    .accessibilityLabel(e.detail)
            } else {
                label.lineLimit(1).fixedSize().help(e.detail).accessibilityElement().accessibilityLabel(e.detail)
            }
        }
    }
}

/// The popover behind the chip: where it runs, why, and who chose it. Pure SwiftUI (the iPhone compiles it too).
struct ExecutionReasonView: View {
    var execution: ExecutionInfo

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(execution.summary).font(.system(size: 13, weight: .semibold))
            if let reason = execution.reason, !reason.isEmpty {
                (Text("Why: ").foregroundColor(.secondary) + Text(reason))
            }
            if let by = execution.chosenByLabel {
                (Text("Chosen by: ").foregroundColor(.secondary) + Text(by))
            }
            if let local = execution.localReason {
                (Text("Workers local because: ").foregroundColor(.secondary) + Text(local))
            }
        }
        .font(.system(size: 12))
        .fixedSize(horizontal: false, vertical: true)
        .frame(width: 300, alignment: .leading)
        .padding(12)
    }
}
