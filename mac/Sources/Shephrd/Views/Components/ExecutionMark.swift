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

    var body: some View {
        if let e = execution {
            Text(e.summary)
                .font(font)
                .lineLimit(1).fixedSize()
                .help(e.detail)
                .accessibilityElement()
                .accessibilityLabel(e.detail)
        }
    }
}
