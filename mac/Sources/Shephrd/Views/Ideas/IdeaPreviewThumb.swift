import SwiftUI

/// A checklist step's preview image (`IdeaItem.preview`): its visual proof — the doc's diagram or summary card, the
/// design-system sheet, the landing page's shot or a logo — as a small thumbnail cropped to its top. A click opens the
/// whole image in the file viewer.
struct IdeaPreviewThumb: View {
    @Environment(AppStore.self) private var store
    /// `/api/ideas/:id/files/<path>`.
    var url: String
    /// The step's label, for VoiceOver and the tooltip.
    var label: String
    var open: () -> Void

    static let size = CGSize(width: 92, height: 72)

    var body: some View {
        Button(action: open) {
            ZStack(alignment: .top) {
                RoundedRectangle(cornerRadius: Theme.radiusMd).fill(Theme.ink1)
                if let image = store.ideaImage(url) {
                    Image(nsImage: image).resizable().aspectRatio(contentMode: .fill)
                        .frame(width: Self.size.width, height: Self.size.height, alignment: .top)
                } else {
                    Image(systemName: "photo").font(.system(size: 15)).foregroundStyle(Theme.iconFaint)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .frame(width: Self.size.width, height: Self.size.height)
            .clipShape(RoundedRectangle(cornerRadius: Theme.radiusMd))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusMd).strokeBorder(Theme.line))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help("Open the \(label) preview")
        .accessibilityLabel("\(label) preview")
        .accessibilityHint("Opens the image")
    }
}
