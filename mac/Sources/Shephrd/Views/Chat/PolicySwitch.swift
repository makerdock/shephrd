import SwiftUI

/// A mini switch over one name in a Workspace's Agent tools policy (`AgentToolsPopover`). `isOn` nil means the policy
/// hasn't loaded: the switch shows on (the default, inherit) and is disabled.
struct PolicySwitch: View {
    var label: String
    var isOn: Bool?
    var disabled: Bool
    var toggle: (Bool) -> Void

    var body: some View {
        Toggle(label, isOn: Binding(get: { isOn ?? true }, set: { toggle($0) }))
            .toggleStyle(.switch).controlSize(.mini).labelsHidden()
            .disabled(disabled || isOn == nil)
    }
}
