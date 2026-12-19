import SwiftUI

/// Where a Session/Project and its Workers run, beside the harness mark: "☁︎ ×2" (two Workers in Instabox boxes),
/// "local ×1", "NoMac" while a cloud Mac is up. Hover and VoiceOver give the box and machine ids and the reason for
/// any local fallback (`ExecutionInfo.detail`). Empty when there is nothing to say. Pure SwiftUI (no AppKit, no Theme),
/// because the iOS app compiles this file too (`mobile/project.yml`).
struct ExecutionMark: View {
    var execution: ExecutionInfo?
    var size: CGFloat = 11

    var body: some View {
        if let e = execution, !e.compact.isEmpty {
            Text(e.compact)
                .font(.system(size: size, weight: .medium))
                .foregroundStyle(.secondary)
                .lineLimit(1).fixedSize()
                .help(e.detail)
                .accessibilityElement()
                .accessibilityLabel("Workers: \(e.detail)")
        }
    }
}

/// The header chip: "[☁︎ Instabox · Workers ☁︎ ×2 · NoMac]", with the detail on hover.
struct ExecutionChip: View {
    var execution: ExecutionInfo?
    var font: Font = .system(size: 12)
    @State private var showWhy = false

    var body: some View {
        if let e = execution {
            let label = Text(e.summary).font(font)
            if e.whyLine != nil {
                // Click for the reason popover; hover still shows the full detail.
                Button { showWhy.toggle() } label: { label.underline(pattern: .dot).lineLimit(1).fixedSize() }
                    .buttonStyle(.plain)
                    .help(e.detail)
                    .popover(isPresented: $showWhy) { ExecutionReasonView(execution: e) }
                    .accessibilityLabel(e.detail)
            } else {
                label.lineLimit(1).fixedSize().help(e.detail).accessibilityElement().accessibilityLabel(e.detail)
            }
        }
    }
}

/// The popover behind the chip: where it runs, why, and who chose it. Pure SwiftUI (the iPhone compiles it too).
struct ExecutionReasonView: View {
    var execution: ExecutionInfo

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(execution.summary).font(.system(size: 13, weight: .semibold))
            if let reason = execution.reason, !reason.isEmpty {
                (Text("Why: ").foregroundColor(.secondary) + Text(reason))
            }
            if let by = execution.chosenByLabel {
                (Text("Chosen by: ").foregroundColor(.secondary) + Text(by))
            }
            if let local = execution.localReason {
                (Text("Workers local because: ").foregroundColor(.secondary) + Text(local))
            }
        }
        .font(.system(size: 12))
        .fixedSize(horizontal: false, vertical: true)
        .frame(width: 300, alignment: .leading)
        .padding(12)
    }
}

/// The second line of a Session row: where it runs, the fixed code's label and the reason, one line, with the whole text on
/// hover and for VoiceOver. "☁︎ Instabox · Instabox first — no local state needed". Draws nothing when the server sent no
/// runner, code or reason (an older server, a closed Session): never a guess. A reason too long for the row is cut at the
/// end, never the runner or the code. Pure SwiftUI (the iPhone compiles it too).
struct RunnerLine: View {
    var runner: String?
    var code: String?
    var reason: String?
    var lines = 1

    /// The parts, trimmed; an unknown code (a newer server) and an empty reason are dropped.
    static func parts(runner: String?, code: String?, reason: String?) -> (place: String?, label: String?, reason: String?) {
        let place: String? = switch runner { case "cloud": "☁︎ Instabox"; case "local": "This Mac"; default: nil }
        var label = code.flatMap { RunnerCodes.labels[$0] }
        var why = reason?.trimmingCharacters(in: .whitespacesAndNewlines)
        if why?.isEmpty == true { why = nil }
        // The reason only shows when it says more than the label: "Instabox at capacity — Instabox at capacity" is one phrase,
        // and "Instabox unavailable — Instabox unavailable (turned off in Settings)" is the longer one.
        if let l = label?.lowercased(), let w = why?.lowercased() {
            if l.hasPrefix(w) { why = nil } else if w.hasPrefix(l) { label = nil }
        }
        return (place, label, why)
    }

    /// The whole text, for hover and VoiceOver.
    static func full(runner: String?, code: String?, reason: String?) -> String? {
        let p = parts(runner: runner, code: code, reason: reason)
        let head = [p.place, p.label].compactMap { $0 }.joined(separator: " · ")
        let all = [head.isEmpty ? nil : head, p.reason].compactMap { $0 }.joined(separator: " — ")
        return all.isEmpty ? nil : all
    }

    /// One Text so the end of a long reason is what gets cut, never the runner or the code.
    static func text(runner: String?, code: String?, reason: String?) -> Text {
        let p = parts(runner: runner, code: code, reason: reason)
        var t = Text(p.place ?? "").fontWeight(.medium)
        if let label = p.label { t = t + Text((p.place == nil ? "" : " · ") + label) }
        if let why = p.reason { t = t + Text((p.place == nil && p.label == nil ? "" : " — ") + why) }
        return t
    }

    var body: some View {
        if let full = Self.full(runner: runner, code: code, reason: reason) {
            Self.text(runner: runner, code: code, reason: reason)
                .font(.system(size: 11)).foregroundStyle(.secondary)
                .lineLimit(lines).truncationMode(.tail).multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)
                .help(full)
                .accessibilityElement().accessibilityLabel("Runs on: \(full)")
        }
    }
}
