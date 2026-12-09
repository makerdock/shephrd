import SwiftUI

/// The idea's landing page (its Landing page step, built with `/awwwards`) as screenshots: the desktop shot beside the
/// phone one, each cropped to its top (the hero) at a fixed height, since a full-page shot is many screens tall. A
/// click opens the whole shot in the file viewer.
struct IdeaLandingShots: View {
    @Environment(AppStore.self) private var store
    /// `/api/ideas/:id/files/landing/shots/<name>.png`, desktop first (the server lists them by name).
    var urls: [String]
    var open: (String) -> Void

    static let height: CGFloat = 300

    /// "Desktop" or "Phone", from the file name (`desktop.png`, `mobile.png`); else the file name.
    static func caption(_ url: String) -> String {
        let name = ((url as NSString).lastPathComponent.removingPercentEncoding ?? url) as NSString
        switch name.deletingPathExtension.lowercased() {
        case "desktop": return "Desktop"
        case "mobile", "phone": return "Phone"
        default: return name as String
        }
    }

    var body: some View {
        // Aqua redesign: a section of the idea page (`IdeaSectionHead`); the shots are cards (radius 18, a hairline,
        // no shadow) that lift on hover and fade in once loaded.
        VStack(alignment: .leading, spacing: 14) {
            IdeaSectionHead(title: "Landing page")
            HStack(alignment: .top, spacing: 12) {
                ForEach(urls, id: \.self) { url in
                    let caption = Self.caption(url)
                    shot(url, caption: caption)
                        // The desktop shot takes about three times the phone's width, as the two pages compare.
                        .frame(maxWidth: caption == "Phone" ? 170 : .infinity)
                        .motionTransition(Motion.item)
                }
            }
            .motion(Motion.standard, value: urls)
        }
    }

    private func shot(_ url: String, caption: String) -> some View {
        let image = store.ideaImage(url)
        return Button { open(url) } label: {
            VStack(alignment: .leading, spacing: 6) {
                ZStack(alignment: .top) {
                    RoundedRectangle(cornerRadius: Theme.radiusCard).fill(Theme.canvas)
                    if let image {
                        Image(nsImage: image).resizable().aspectRatio(contentMode: .fill)
                            .frame(maxWidth: .infinity, alignment: .top)
                            .frame(height: Self.height, alignment: .top)
                            .motionTransition(.opacity)
                    } else {
                        Image(systemName: "photo").font(.system(size: 18)).foregroundStyle(Theme.iconFaint)
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                    }
                }
                .frame(height: Self.height)
                .clipShape(RoundedRectangle(cornerRadius: Theme.radiusCard))
                .overlay(RoundedRectangle(cornerRadius: Theme.radiusCard).strokeBorder(Theme.line))
                .motion(Motion.standard, value: image != nil)
                Text(caption).font(Theme.font(12)).foregroundStyle(Theme.text)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(IdeaThumbButtonStyle())
        .accessibilityLabel("Landing page, \(caption) screenshot")
        .help("Open the full \(caption.lowercased()) screenshot")
    }
}
