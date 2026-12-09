import SwiftUI

/// Reopen / Restore on a row: an icon in a quiet rounded square (an outlined circle since the Aqua redesign), named for VoiceOver, what it does in its tooltip.
struct ClosedRowAction: View {
    var symbol: String
    var label: String
    var help: String
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: symbol).font(.system(size: 11, weight: .medium)).foregroundStyle(Theme.textStrong)
                .frame(width: 26, height: 26)
                .background(Circle().strokeBorder(Theme.line))
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .help(help)
        .accessibilityLabel(label)
        .padding(.trailing, 4)
    }
}
