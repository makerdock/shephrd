import SwiftUI

// The sidebar's rows in the Aqua set (the mock's `.row`): radius 10, a tint under the pointer, and the selected row
// ink with paper text. There is one selection in the sidebar, so its ink shape is one matched shape that slides from
// the row you left to the row you opened (`SidebarSelectionMotion`).

private struct SidebarSelectionNamespaceKey: EnvironmentKey { static let defaultValue: Namespace.ID? = nil }

extension EnvironmentValues {
    /// The namespace the sidebar's selection shape is matched in; nil off the sidebar (a row drawn on its own in a
    /// snapshot), where the selected row is just filled.
    var sidebarSelectionNamespace: Namespace.ID? {
        get { self[SidebarSelectionNamespaceKey.self] }
        set { self[SidebarSelectionNamespaceKey.self] = newValue }
    }
}

/// A sidebar row's ground: hover tint, press feedback, and the ink selection. The label colours its own text
/// (`SidebarRowInk`), since it knows which lines are muted.
struct SidebarRowStyle: ButtonStyle {
    var selected = false

    func makeBody(configuration: Configuration) -> some View {
        SidebarRowBody(configuration: configuration, selected: selected)
    }
}

private struct SidebarRowBody: View {
    let configuration: ButtonStyleConfiguration
    var selected: Bool
    @Environment(\.sidebarSelectionNamespace) private var namespace
    @State private var hovering = false

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: Theme.radiusLg, style: .continuous)
        configuration.label
            .contentShape(Rectangle())
            .background {
                ZStack {
                    shape.fill(hovering && !selected ? Theme.raised : .clear)
                    if selected {
                        if let namespace {
                            shape.fill(Theme.ink).matchedGeometryEffect(id: "selection", in: namespace)
                        } else {
                            shape.fill(Theme.ink)
                        }
                    }
                }
            }
            .opacity(configuration.isPressed ? 0.8 : 1)
            .onHover { hovering = $0 }
            .motion(Motion.quick, value: hovering)
            .motion(Motion.quick, value: configuration.isPressed)
    }
}

/// Text colours for a sidebar row's label: ink and muted, or paper and its muted step on the selected (ink) row
/// (the mock: `color-mix(paper 72%, ink)`).
enum SidebarRowInk {
    static func title(_ selected: Bool) -> Color { selected ? Theme.onInk : Theme.textStrong }
    static func detail(_ selected: Bool) -> Color { selected ? Theme.onInk.opacity(0.72) : Theme.text }
}

/// On the sidebar's root: makes the selection namespace, and animates a change of the selected row (`Motion.standard`)
/// so the ink shape slides and the rows' text colours cross over. It reads the selection in its own body; the sidebar
/// is opaque `content` to it, so selecting re-evaluates this modifier and the two rows that changed, nothing else.
struct SidebarSelectionMotion: ViewModifier {
    @Environment(AppStore.self) private var store
    @Namespace private var namespace

    func body(content: Content) -> some View {
        content
            .environment(\.sidebarSelectionNamespace, namespace)
            .motion(Motion.standard, value: ShellRoute.sidebarSelection(store))
    }
}
