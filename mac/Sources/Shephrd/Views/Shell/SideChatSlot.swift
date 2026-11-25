import SwiftUI

/// What the right panel (`SideChatContainer`) shows until the side chat lands: a quiet placeholder. `RootView` names
/// it in exactly one place, so swapping in the real panel is a one-line change there.
struct SideChatSlot: View {
    var body: some View {
        VStack(spacing: 8) {
            Image(systemName: "text.bubble").font(.system(size: 20)).foregroundStyle(Theme.iconFaint)
            Text("Side chat").font(Theme.font(13, .semibold)).foregroundStyle(Theme.text)
            Text("Coming soon").font(Theme.font(12)).foregroundStyle(Theme.textFaint)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
