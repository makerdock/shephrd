import SwiftUI

/// A Project's status as the header's pill ("Ready for review", "Running" with a spinner, …).
struct ProjectStatusPill: View {
    var mark: ProjectMark

    var body: some View {
        switch mark {
        case .running: Pill(text: "Running", fill: Theme.ink3, size: 11.5) { Spinner(size: 9) }
        case .needsYou: Pill(text: "Needs you", fill: Theme.warning.opacity(0.15), color: Theme.warning, size: 11.5)
        case .done: Pill(text: "Done", fill: Theme.ok.opacity(0.14), color: Theme.ok, size: 11.5)
        case .draft: Pill(text: "Draft", fill: .clear, color: Theme.text, size: 11.5, dashed: true)
        case .idle: Pill(text: "Idle", fill: Theme.ink3, color: Theme.text, size: 11.5)
        case .handedOff: Pill(text: "Handed off", fill: Theme.accent.opacity(0.13), color: Theme.accent, size: 11.5)
        case .review: Pill(text: "Ready for review", fill: Theme.ok.opacity(0.14), color: Theme.ok, size: 11.5)
        }
    }
}
