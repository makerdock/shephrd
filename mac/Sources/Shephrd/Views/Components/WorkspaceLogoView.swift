import SwiftUI

/// A Workspace's mark wherever the Workspace is shown (sidebar row, Workspace header, Workspace agent tab): its logo
/// (`Workspace.logo`, loaded once through `AppStore.logoImage`), else its monogram tile.
struct WorkspaceLogoView: View {
    @Environment(AppStore.self) private var store
    var workspace: Workspace
    var size: CGFloat

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: size * 0.24, style: .continuous)
        Group {
            if let image = store.logoImage(for: workspace) {
                // Logos come in every shape; fit them on a square whose ground the server picked, so a white glyph
                // never sits on white and a black one never on the dark sidebar.
                Image(nsImage: image).resizable().interpolation(.high).aspectRatio(contentMode: .fit)
                    .frame(width: size, height: size)
                    .background(Self.ground(workspace.logo?.ground))
            } else {
                MonogramTile(monogram: workspace.monogram, size: size)
            }
        }
        .frame(width: size, height: size)
        .clipShape(shape)
        .overlay(shape.strokeBorder(Color.white.opacity(0.08), lineWidth: 0.5))
        .accessibilityLabel(Text("\(workspace.displayName) logo"))
    }

    /// `WorkspaceLogo.ground` as a colour: light marks get a dark tile, dark marks a light one, the rest the app's ink.
    static func ground(_ ground: String?) -> Color {
        switch ground {
        case "dark": Color(white: 0.13)
        case "light": Color(white: 0.94)
        default: Theme.ink3
        }
    }
}

/// Initials on a colour picked from the repo name (`Monogram`): the fallback when a Workspace has no logo.
struct MonogramTile: View {
    var monogram: Monogram
    var size: CGFloat

    var body: some View {
        ZStack {
            Color(hue: monogram.hue, saturation: 0.42, brightness: 0.52)
            Text(monogram.initials)
                .font(.system(size: size * (monogram.initials.count > 1 ? 0.4 : 0.5), weight: .semibold, design: .rounded))
                .foregroundStyle(.white)
                .minimumScaleFactor(0.5)
        }
        .frame(width: size, height: size)
    }
}
