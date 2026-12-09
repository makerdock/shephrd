import SwiftUI

/// A Project's status as the header's pill ("Ready for review", "Running" with a spinner, …).
/// Aqua redesign: a 20 pt tag (the mock's `.tag`). "Needs you" is the aqua fill, the only coloured one; every other
/// status is a quiet tag, with its status colour kept small (a dot before the word).
struct ProjectStatusPill: View {
    var mark: ProjectMark

    var body: some View {
        // The outer stack keeps the old and the new tag in one place while the status cross-fades
        // (running → needs you → done).
        ZStack {
            Group {
                switch mark {
                case .running: tag("Running") { Spinner(size: 9, color: Theme.text) }
                case .needsYou: PageTag(text: "Needs you", kind: .need)
                case .done: tag("Done") { dot(Theme.ok) }
                case .draft:
                    Text("Draft").font(Theme.font(11, .semibold)).foregroundStyle(Theme.text)
                        .padding(.horizontal, 8).frame(height: 20)
                        .overlay(Capsule().strokeBorder(Theme.ink5, style: StrokeStyle(lineWidth: 1, dash: [3, 2])))
                case .idle: tag("Idle") { EmptyView() }
                case .handedOff: tag("Handed off") { dot(Theme.text) }
                case .review: tag("Ready for review") { dot(Theme.ok) }
                }
            }
            .motionTransition(.opacity)
            .id(mark)
        }
        .motion(Motion.standard, value: mark)
    }

    private func dot(_ color: Color) -> some View { Circle().fill(color).frame(width: 6, height: 6) }

    private func tag<L: View>(_ text: String, @ViewBuilder leading: () -> L) -> some View {
        HStack(spacing: 5) {
            leading()
            Text(text).font(Theme.font(11, .semibold)).foregroundStyle(Theme.textStrong).lineLimit(1)
        }
        .padding(.horizontal, 8)
        .frame(height: 20)
        .background(Capsule().fill(Theme.raised))
    }
}
