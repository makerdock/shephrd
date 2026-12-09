import SwiftUI

/// A project tile's face in the bottom bar: the icon (ringed when selected, with its "Needs you" count) over its name.
/// The plain bar's `Button`, the reorder mode's tiles and the tile under the finger all draw this.
struct ProjectTileLabel: View {
    let workspace: Workspace
    let selected: Bool
    @Environment(MobileStore.self) private var store

    var body: some View {
        VStack(spacing: 6) {
            ProjectIcon(name: workspace.displayName, imageURL: workspace.logoURL, ground: workspace.logo?.ground, size: 44)
                .overlay {
                    // A 2pt accent ring, 2pt clear of the icon (outer radius 12 + 4).
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .strokeBorder(selected ? Theme.accent : .clear, lineWidth: 2)
                        .padding(-4)
                }
                .overlay(alignment: .topTrailing) {
                    let count = store.needsYou(workspace.id).count
                    if count > 0 {
                        CountBadge(count: count).offset(x: 6, y: -6).motionTransition(Motion.overlay)
                    } else if ProjectBar.needsYou(workspace, agent: store.agents[workspace.id]) {
                        // Not in the feed yet (or the feed couldn't be read): the old dot.
                        Circle().fill(Theme.needs)
                            .frame(width: 12, height: 12)
                            .overlay(Circle().stroke(Theme.chrome, lineWidth: 2))
                            .offset(x: 4, y: -4)
                            .motionTransition(Motion.overlay)
                    }
                }
                // The ring moves to the tile as it is selected, and the badge pops in with the first card.
                .motion(Motion.quick, value: selected)
                .motion(Motion.quick, value: store.needsYou(workspace.id).count)
            Text(workspace.displayName)
                .font(Theme.text(.caption, selected ? .semibold : .regular))
                .foregroundStyle(selected ? Theme.text : Theme.text2)
                .lineLimit(1)
                .truncationMode(.tail)
                .frame(maxWidth: 110)
        }
        .padding(.top, 4)
        .frame(maxWidth: .infinity)
        .contentShape(Rectangle())
    }
}

/// The home screen's jiggle, for a tile in the bar's reorder mode: a small rocking rotation, alternate tiles out of step.
/// Off with Reduce Motion (the Done chip still says which mode you're in).
struct Wiggle: ViewModifier {
    /// Alternate tiles start rocking the other way.
    let flipped: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
        if reduceMotion {
            content
        } else {
            content.phaseAnimator(flipped ? [1.6, -1.6] : [-1.6, 1.6]) { view, degrees in
                view.rotationEffect(.degrees(degrees))
            } animation: { _ in
                .easeInOut(duration: 0.13)
            }
        }
    }
}

/// Stands in for the Overview tile while the bar is in reorder mode: tap it to leave the mode.
struct ReorderDoneChip: View {
    var action: () -> Void

    var body: some View {
        Button("Done", action: action)
            .font(Theme.text(.subheadline, .semibold))
            .foregroundStyle(Theme.onAccent)
            .padding(.horizontal, 14)
            .frame(minHeight: 34)
            .background(Theme.accent, in: Capsule())
            .buttonStyle(.plain)
            .frame(width: 76)
            .frame(maxHeight: .infinity)
            .accessibilityHint("Stops reordering projects")
    }
}
