import SwiftUI

/// "Run new Sessions: Auto / This machine / Instabox": a Workspace's pinned runner (`Workspace.runnerDefault`, server
/// `workspaces/runner-pin.ts`). Auto keeps the default rules (Instabox on: a box when the repo can run in one).
struct RunnerDefaultPicker: View {
    var current: String?
    var onChange: (String) -> Void

    static let options: [(id: String, label: String)] = [("auto", "Auto"), ("local", "This machine"), ("cloud", "Instabox")]
    static func label(_ id: String?) -> String { options.first { $0.id == (id ?? "auto") }?.label ?? "Auto" }

    var body: some View {
        Picker("Run new Sessions", selection: Binding(get: { current ?? "auto" }, set: onChange)) {
            ForEach(Self.options, id: \.0) { Text($0.label).tag($0.id) }
        }
    }
}
