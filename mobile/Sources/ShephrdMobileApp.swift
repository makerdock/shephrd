import SwiftUI

@main
struct ShephrdMobileApp: App {
    @State private var store = MobileStore()

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(store)
                .preferredColorScheme(.dark)
                .tint(Palette.accent)
                .onOpenURL { store.open($0) }
        }
    }
}

struct RootView: View {
    @Environment(MobileStore.self) private var store

    var body: some View {
        if store.connection == nil || store.pendingLink != nil {
            PairView()
        } else {
            NavigationStack {
                WorkspacesView()
            }
        }
    }
}

enum Palette {
    static let accent = Color(red: 0x3B / 255, green: 0x82 / 255, blue: 0xF6 / 255)
    static let ok = Color(red: 0x34 / 255, green: 0xD3 / 255, blue: 0x99 / 255)
    static let warning = Color(red: 0xF5 / 255, green: 0x9E / 255, blue: 0x0B / 255)
    static let destructive = Color(red: 1, green: 0x64 / 255, blue: 0x67 / 255)
    static let merged = Color(red: 0xA3 / 255, green: 0x71 / 255, blue: 0xF7 / 255)
}
