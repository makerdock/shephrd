import SwiftUI

/// The Workspace agent's tool calls between two replies, as one row (the Mac's "Worked for … · N steps" block): a
/// spinner and the step running now while it works, a check when it is done, a red mark for a failed one. Tap to see
/// each step. Without it the phone showed the agent's prose but never what it was doing.
struct ToolStepsRow: View {
    let tools: [ToolCall]
    @State private var open: Bool

    init(tools: [ToolCall], startsOpen: Bool = false) {
        self.tools = tools
        _open = State(initialValue: startsOpen)
    }

    private var running: ToolCall? { tools.last { $0.state == .pending } }
    private var errors: Int { tools.filter { $0.state == .error }.count }

    private var summary: String {
        if let running { return running.label }
        let n = tools.count
        return "\(n) step\(n == 1 ? "" : "s")" + (errors > 0 ? " · \(errors) failed" : "")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button { open.toggle() } label: {
                HStack(spacing: 7) {
                    if running != nil {
                        ProgressView().controlSize(.mini)
                    } else {
                        Image(systemName: errors > 0 ? "exclamationmark.circle" : "checkmark.circle")
                            .font(.system(size: 11)).foregroundStyle(errors > 0 ? Color.red : Color.secondary)
                    }
                    Text(summary).font(.system(size: 13)).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                    Image(systemName: "chevron.right").font(.system(size: 8, weight: .semibold)).foregroundStyle(.tertiary)
                        .rotationEffect(.degrees(open ? 90 : 0))
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Agent steps, \(summary)")
            .accessibilityHint(open ? "Hides the steps" : "Shows the steps")

            if open {
                VStack(alignment: .leading, spacing: 5) {
                    ForEach(Array(tools.enumerated()), id: \.offset) { _, t in
                        HStack(alignment: .firstTextBaseline, spacing: 6) {
                            Image(systemName: t.state == .error ? "xmark" : (t.state == .pending ? "circle.dotted" : "checkmark"))
                                .font(.system(size: 8, weight: .bold)).frame(width: 10)
                                .foregroundStyle(t.state == .error ? Color.red : Color.secondary)
                            Text(t.label).font(.system(size: 12.5)).foregroundStyle(.secondary).lineLimit(2).truncationMode(.middle)
                        }
                    }
                }
                .padding(.leading, 10)
                .overlay(alignment: .leading) { Rectangle().fill(Color.secondary.opacity(0.25)).frame(width: 1) }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private extension ToolCall {
    /// "Bash · git status", the tool's own name without the MCP prefix then its hint.
    var label: String {
        let short = name.replacingOccurrences(of: "mcp__shephrd__", with: "").replacingOccurrences(of: "_", with: " ")
        let h = hint?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return h.isEmpty ? short : "\(short) · \(h)"
    }
}
