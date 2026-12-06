import SwiftUI

/// A Claude Code prompt captured by the shephrd plugin's hooks (`PendingPrompt`: an AskUserQuestion call or a tool
/// permission request), answered from the app with `POST /api/prompts/:id/answer`. The hook hands the answer straight
/// back to Claude Code, so no key is typed into the pane. Used inline at the end of that Session's chat and inside its
/// Needs-you card.
///
/// - A question: one button per option with its description (the decision buttons' look, PR #41). A single
///   single-select question answers on tap; several questions or a multi-select one collect picks, then Submit.
///   "Type something" answers in your own words. Every option shows, whatever the count. The server picks the layout
///   (`PendingPromptQuestion.layout`): short bare labels are compact buttons that wrap onto the next line (`FlowRow`);
///   anything with a description or a long label, and every multi-select question, is a full-width box per option
///   (checkboxes for multi-select).
/// - A permission: the exact command or file, then Yes, **Yes, and don't ask again** (outlined in amber with the rule it
///   adds, so it never reads as plain Yes), and No; typed text is "No, and tell Claude what to do instead".
/// - Cancel is Esc: a question is dismissed, a permission denied and the turn stopped. Nothing is ever answered for you.
struct PendingPromptView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var snapshot
    var prompt: PendingPrompt
    /// The chat's "X is asking" header row; the Needs-you card has its own header.
    var agentName: String? = nil
    /// Picks per question (option numbers), for multi-question or multi-select prompts.
    @State private var picks: [Int: Set<Int>]
    /// Typed answers by question; AskUserQuestion asks at most 4 at once.
    @State private var texts = Array(repeating: "", count: 4)

    /// `picks` starts empty; `--render-prompts` (PromptSnapshot) passes some to show the picked state.
    init(prompt: PendingPrompt, agentName: String? = nil, picks: [Int: Set<Int>] = [:]) {
        self.prompt = prompt
        self.agentName = agentName
        _picks = State(initialValue: picks)
    }

    private var sending: Bool { store.answeringPrompts.contains(prompt.id) }
    /// One tap answers it: one question, one pick.
    private var oneTap: Bool { prompt.kind == .permission || (prompt.questions.count == 1 && !prompt.questions[0].multiSelect) }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let agentName {
                HStack(spacing: 8) {
                    Circle().fill(Theme.warning).frame(width: 7, height: 7)
                    Text(prompt.kind == .permission ? "\(agentName) needs your permission" : "\(agentName) is asking you")
                        .font(Theme.font(12.5, .medium)).foregroundStyle(Theme.warning)
                    Spacer()
                    if sending { Spinner(size: 11, color: Theme.text) }
                }
            }
            if prompt.kind == .permission {
                permission
            } else {
                ForEach(Array(prompt.questions.prefix(4).enumerated()), id: \.offset) { i, q in question(i, q) }
            }
            footer
        }
        .disabled(sending)
        .opacity(sending ? 0.7 : 1)
    }

    // MARK: Question

    private func question(_ i: Int, _ q: PendingPromptQuestion) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if let header = q.header { PromptChip(text: header) }
            Text(q.question).font(Theme.font(14, .medium)).foregroundStyle(Theme.textStrong)
                .fixedSize(horizontal: false, vertical: true)
            if q.multiSelect { Text(pickedLine(i)).font(Theme.font(11.5)).foregroundStyle(Theme.textFaint) }
            if q.layout == .buttons {
                FlowRow(spacing: 6) {
                    ForEach(q.options, id: \.n) { opt in
                        PromptCompactButton(option: opt, selected: picks[i]?.contains(opt.n) == true) { tap(i, q, opt) }
                    }
                }
            } else {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(q.options, id: \.n) { opt in
                        PromptOptionButton(option: opt, selected: picks[i]?.contains(opt.n) == true, multi: q.multiSelect) {
                            tap(i, q, opt)
                        }
                    }
                }
            }
            if prompt.freeText { textRow(i, placeholder: "Type something…") }
        }
    }

    /// "Pick one or more", then how many are picked.
    private func pickedLine(_ i: Int) -> String {
        let n = picks[i]?.count ?? 0
        return n == 0 ? "Pick one or more" : "\(n) picked"
    }

    private func tap(_ i: Int, _ q: PendingPromptQuestion, _ opt: PendingPromptOption) {
        if oneTap { return send(.init(answers: [.init(choices: [opt.n])])) }
        var set = picks[i] ?? []
        if q.multiSelect {
            if set.contains(opt.n) { set.remove(opt.n) } else { set.insert(opt.n) }
        } else {
            set = [opt.n]
        }
        picks[i] = set
        texts[i] = ""
    }

    // MARK: Permission

    private var permission: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                if let tool = prompt.tool { PromptChip(text: tool, system: "lock.shield") }
                Text(prompt.title).font(Theme.font(14, .medium)).foregroundStyle(Theme.textStrong)
            }
            if !prompt.body.isEmpty {
                Text(prompt.body).font(Theme.font(12.5)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
            }
            if let command = prompt.command {
                Text(command).font(Theme.mono(12)).foregroundStyle(Theme.textStrong).textSelection(.enabled)
                    .lineLimit(snapshot ? 6 : 12)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 10).padding(.vertical, 8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(RoundedRectangle(cornerRadius: Theme.radiusMd).fill(Theme.page))
                    .overlay(RoundedRectangle(cornerRadius: Theme.radiusMd).strokeBorder(Theme.line))
            }
            VStack(alignment: .leading, spacing: 6) {
                ForEach(prompt.options, id: \.n) { opt in
                    PermissionOptionButton(option: opt, rule: prompt.alwaysRule) { send(.init(answers: [.init(choices: [opt.n])])) }
                }
            }
            textRow(0, placeholder: "No, and tell Claude what to do instead…")
        }
    }

    // MARK: Shared

    private func textRow(_ i: Int, placeholder: String) -> some View {
        return HStack(spacing: 8) {
            if snapshot {
                Text(texts[i].isEmpty ? placeholder : texts[i]).font(Theme.font(13))
                    .foregroundStyle(!texts[i].isEmpty ? Theme.textStrong : Theme.textFaint)
                    .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                TextField(placeholder, text: $texts[i])
                    .textFieldStyle(.plain).font(Theme.font(13)).foregroundStyle(Theme.textStrong)
                    .onSubmit { if oneTap || prompt.questions.count == 1 { sendText(i) } }
                    .onChange(of: texts[i]) { _, typed in if !typed.isEmpty { picks[i] = nil } }
            }
            if oneTap || prompt.questions.count == 1 {
                Button("Send") { sendText(i) }
                    .buttonStyle(QuietButtonStyle(fill: Theme.ink3, size: 12))
                    .disabled(texts[i].trimmingCharacters(in: .whitespaces).isEmpty)
            }
        }
        .padding(.horizontal, 12).padding(.vertical, 6)
        .background(RoundedRectangle(cornerRadius: Theme.radiusSm).strokeBorder(Theme.line))
    }

    private var footer: some View {
        HStack(spacing: 10) {
            Button { send(.init(cancel: true)) } label: {
                HStack(spacing: 4) {
                    Text("Cancel")
                    Text("esc").font(Theme.mono(10)).foregroundStyle(Theme.textFaint)
                }
            }
            .buttonStyle(QuietButtonStyle(fill: .clear, foreground: Theme.text, size: 12, horizontal: 8, vertical: 3))
            .help(prompt.kind == .permission ? "Deny it and stop the turn (Esc)" : "Dismiss the question without answering (Esc)")
            Spacer()
            if !oneTap, prompt.questions.count > 0 {
                Button(prompt.questions.count > 1 ? "Submit answers" : "Submit") { submit() }
                    .buttonStyle(QuietButtonStyle(fill: Theme.accent, foreground: .white, size: 12.5))
                    .disabled(!complete)
            }
        }
    }

    /// Every question has a pick or text.
    private var complete: Bool {
        prompt.questions.prefix(4).indices.allSatisfy { i in
            !(picks[i] ?? []).isEmpty || !texts[i].trimmingCharacters(in: .whitespaces).isEmpty
        }
    }

    private func submit() {
        let answers = prompt.questions.prefix(4).indices.map { i -> PendingPromptAnswer.One in
            let t = texts[i].trimmingCharacters(in: .whitespacesAndNewlines)
            return t.isEmpty ? .init(choices: (picks[i] ?? []).sorted()) : .init(text: t)
        }
        send(.init(answers: answers))
    }

    private func sendText(_ i: Int) {
        let t = texts[i].trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return }
        send(.init(answers: [.init(text: t)]))
    }

    private func send(_ answer: PendingPromptAnswer) {
        store.answerPendingPrompt(prompt, answer)
    }
}

/// `PendingPromptView` as a block at the end of a chat thread (`ChatView`, `ChatSnapshot`), like `PromptCard`.
struct PendingPromptBlock: View {
    var prompt: PendingPrompt
    var agentName: String
    /// Starting picks, for `--render-prompts` only.
    var picks: [Int: Set<Int>] = [:]

    var body: some View {
        PendingPromptView(prompt: prompt, agentName: agentName, picks: picks)
            .padding(14)
            .frame(maxWidth: 620, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: Theme.radiusLg).fill(Theme.ink1))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusLg).strokeBorder(Theme.warning.opacity(0.35)))
            .id(prompt.id)
    }
}

/// The small chip over a question (its `header`) or a permission (the tool).
struct PromptChip: View {
    var text: String
    var system: String? = nil
    var body: some View {
        HStack(spacing: 4) {
            if let system { Image(systemName: system).font(.system(size: 9.5, weight: .semibold)) }
            Text(text).font(Theme.font(11, .medium)).lineLimit(1).truncationMode(.middle)
        }
        .foregroundStyle(Theme.text)
        .padding(.horizontal, 8).padding(.vertical, 2)
        .background(Capsule().fill(Theme.ink2))
        .overlay(Capsule().strokeBorder(Theme.line))
    }
}

/// A question's option: the decision buttons' outline (PR #41), with its number, label and description. A
/// "(Recommended)" option is tinted in the accent. A selected one stays on the dark surface with a faint accent tint, an
/// accent border and an accent checkbox or number; its text keeps its normal colour.
struct PromptOptionButton: View {
    var option: PendingPromptOption
    var selected = false
    var multi = false
    var action: () -> Void
    @State private var hover = false

    private var recommended: Bool { option.label.localizedCaseInsensitiveContains("(recommended)") }

    var body: some View {
        Button(action: action) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                if multi {
                    Image(systemName: selected ? "checkmark.square.fill" : "square").font(.system(size: 11))
                        .foregroundStyle(selected ? Theme.accent : Theme.textFaint)
                } else {
                    Text("\(option.n)").font(Theme.mono(11, .medium)).foregroundStyle(selected ? Theme.accent : Theme.textFaint).frame(width: 12)
                }
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 5) {
                        if recommended { Image(systemName: "star.fill").font(.system(size: 9)).foregroundStyle(Theme.accent) }
                        Text(option.label).font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if let d = option.description {
                        Text(d).font(Theme.font(11.5)).foregroundStyle(Theme.text)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 12).padding(.vertical, 8)
            .background(RoundedRectangle(cornerRadius: Theme.radiusLg).fill(hover ? Theme.ink4 : Theme.ink2))
            // Picked: a faint accent tint over the same surface and an accent border, never a solid fill.
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusLg).fill(selected ? Theme.accent.opacity(0.10) : .clear).allowsHitTesting(false))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusLg).strokeBorder(selected ? Theme.accent : (recommended ? Theme.accent.opacity(0.6) : Theme.line), lineWidth: selected ? 1.5 : 1))
            .contentShape(RoundedRectangle(cornerRadius: Theme.radiusLg))
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .help(option.description ?? option.label)
    }
}

/// A short option with nothing under it, as a compact button in a wrapping row (`layout == .buttons`): its number and
/// label, the recommended one tinted, a picked one outlined in the accent on a faint accent tint. A label too wide for the row wraps inside the button.
struct PromptCompactButton: View {
    var option: PendingPromptOption
    var selected = false
    var action: () -> Void
    @State private var hover = false

    private var recommended: Bool { option.label.localizedCaseInsensitiveContains("(recommended)") }

    var body: some View {
        Button(action: action) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text("\(option.n)").font(Theme.mono(10.5, .medium)).foregroundStyle(selected ? Theme.accent : Theme.textFaint)
                if recommended { Image(systemName: "star.fill").font(.system(size: 9)).foregroundStyle(Theme.accent) }
                Text(option.label).font(Theme.font(12.5, .medium)).foregroundStyle(Theme.textStrong)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, 12).padding(.vertical, 6)
            .background(RoundedRectangle(cornerRadius: Theme.radiusLg).fill(hover ? Theme.ink4 : Theme.ink2))
            // Picked: a faint accent tint over the same surface and an accent border, never a solid fill.
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusLg).fill(selected ? Theme.accent.opacity(0.10) : .clear).allowsHitTesting(false))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusLg).strokeBorder(selected ? Theme.accent : (recommended ? Theme.accent.opacity(0.6) : Theme.line), lineWidth: selected ? 1.5 : 1))
            .contentShape(RoundedRectangle(cornerRadius: Theme.radiusLg))
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .help(option.label)
    }
}

/// A permission's option. Yes is filled in the accent; "Yes, and don't ask again" is outlined in amber with an ∞ and
/// the rule it adds, so a lasting grant never looks like a one-off; No is a plain outline.
struct PermissionOptionButton: View {
    var option: PendingPromptOption
    var rule: String?
    var action: () -> Void
    @State private var hover = false

    var body: some View {
        let effect = option.effect ?? .unknown
        Button(action: action) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(systemName: symbol(effect)).font(.system(size: 11, weight: .semibold))
                VStack(alignment: .leading, spacing: 2) {
                    Text(option.label).font(Theme.font(13, .medium))
                    if effect == .allowAlways, let rule {
                        Text("Always allows \(rule)").font(Theme.mono(11)).opacity(0.9)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                Spacer(minLength: 0)
                Text("\(option.n)").font(Theme.mono(10.5)).opacity(0.6)
            }
            .foregroundStyle(foreground(effect))
            .padding(.horizontal, 12).padding(.vertical, 8)
            .background(RoundedRectangle(cornerRadius: Theme.radiusLg).fill(fill(effect)))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusLg).strokeBorder(stroke(effect), style: StrokeStyle(lineWidth: effect == .allowAlways ? 1.5 : 1, dash: effect == .allowAlways ? [5, 3] : [])))
            .contentShape(RoundedRectangle(cornerRadius: Theme.radiusLg))
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .help(effect == .allowAlways ? "Allow it now and add \(rule ?? "a rule") so Claude doesn't ask again" : option.description ?? option.label)
    }

    private func symbol(_ e: PendingPromptOption.Effect) -> String {
        switch e {
        case .allow: return "checkmark"
        case .allowAlways: return "infinity"
        case .deny: return "xmark"
        case .unknown: return "circle"
        }
    }

    private func foreground(_ e: PendingPromptOption.Effect) -> Color {
        switch e {
        case .allow: return .white
        case .allowAlways: return Theme.warning
        default: return Theme.textStrong
        }
    }

    private func fill(_ e: PendingPromptOption.Effect) -> Color {
        switch e {
        case .allow: return Theme.accent.opacity(hover ? 0.9 : 1)
        case .allowAlways: return Theme.warning.opacity(hover ? 0.16 : 0.08)
        default: return hover ? Theme.ink4 : Theme.ink2
        }
    }

    private func stroke(_ e: PendingPromptOption.Effect) -> Color {
        switch e {
        case .allow: return .clear
        case .allowAlways: return Theme.warning.opacity(0.7)
        default: return Theme.line
        }
    }
}
