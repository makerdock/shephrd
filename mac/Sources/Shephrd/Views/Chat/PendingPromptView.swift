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
    /// Aqua redesign: on an aqua block in a chat (`PendingPromptBlock`), on paper inside a Needs-you card.
    @Environment(\.onField) private var onField
    private var ink: AskPalette { AskPalette(onField: onField) }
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
                    Text(prompt.kind == .permission ? "\(agentName) needs your permission" : "\(agentName) is asking you")
                        .font(Theme.font(12, .semibold)).foregroundStyle(ink.muted)
                    Spacer()
                    if sending { Spinner(size: 11, color: ink.strong).motionTransition(Motion.overlay) }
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
        .motion(Motion.quick, value: sending)
        .motion(Motion.quick, value: picks)
    }

    // MARK: Question

    private func question(_ i: Int, _ q: PendingPromptQuestion) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if let header = q.header { PromptChip(text: header) }
            Text(q.question).font(Theme.font(onField ? 18 : 14, onField ? .bold : .medium)).tracking(onField ? -0.36 : 0)
                .foregroundStyle(ink.strong)
                .fixedSize(horizontal: false, vertical: true)
            if q.multiSelect {
                Text(pickedLine(i)).font(Theme.font(11.5)).foregroundStyle(ink.muted).contentTransition(.numericText())
            }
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
                Text(prompt.title).font(Theme.font(onField ? 18 : 14, onField ? .bold : .medium)).tracking(onField ? -0.36 : 0)
                    .foregroundStyle(ink.strong)
            }
            if !prompt.body.isEmpty {
                Text(prompt.body).font(Theme.font(13)).foregroundStyle(ink.strong).fixedSize(horizontal: false, vertical: true)
            }
            if let command = prompt.command {
                Text(command).font(Theme.mono(12)).foregroundStyle(ink.strong).textSelection(.enabled)
                    .lineLimit(snapshot ? 6 : 12)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 12).padding(.vertical, 9)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(RoundedRectangle(cornerRadius: 12).fill(ink.well))
                    .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(ink.line))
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
                    .foregroundStyle(!texts[i].isEmpty ? ink.strong : ink.muted)
                    .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                TextField("", text: $texts[i], prompt: Text(placeholder).foregroundStyle(ink.muted))
                    .textFieldStyle(.plain).font(Theme.font(13)).foregroundStyle(ink.strong)
                    .onSubmit { if oneTap || prompt.questions.count == 1 { sendText(i) } }
                    .onChange(of: texts[i]) { _, typed in if !typed.isEmpty { picks[i] = nil } }
            }
            if oneTap || prompt.questions.count == 1 {
                Button("Send") { sendText(i) }
                    .buttonStyle(ChatButtonStyle(kind: ink.primaryButton, size: 12, horizontal: 12, vertical: 5))
                    .disabled(texts[i].trimmingCharacters(in: .whitespaces).isEmpty)
            }
        }
        .padding(.leading, 14).padding(.trailing, 5).padding(.vertical, 5)
        .frame(minHeight: 36)
        .background(Capsule().strokeBorder(ink.line))
    }

    private var footer: some View {
        HStack(spacing: 10) {
            Button { send(.init(cancel: true)) } label: {
                HStack(spacing: 4) {
                    Text("Cancel")
                    Text("esc").font(Theme.mono(10)).opacity(0.7)
                }
            }
            .buttonStyle(ChatButtonStyle(kind: ink.quietButton, size: 12, horizontal: 10, vertical: 4))
            .help(prompt.kind == .permission ? "Deny it and stop the turn (Esc)" : "Dismiss the question without answering (Esc)")
            Spacer()
            if !oneTap, prompt.questions.count > 0 {
                Button(prompt.questions.count > 1 ? "Submit answers" : "Submit") { submit() }
                    .buttonStyle(ChatButtonStyle(kind: ink.primaryButton, size: 13))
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
        // Aqua redesign: it waits on you, so it is an aqua block (the mocks' `.ask`); it was a grey card with an amber edge.
        PendingPromptView(prompt: prompt, agentName: agentName, picks: picks)
            .frame(maxWidth: 620, alignment: .leading)
            .askBlock()
            .id(prompt.id)
    }
}

/// The small chip over a question (its `header`) or a permission (the tool).
struct PromptChip: View {
    var text: String
    var system: String? = nil
    @Environment(\.onField) private var onField
    var body: some View {
        let ink = AskPalette(onField: onField)
        HStack(spacing: 4) {
            if let system { Image(systemName: system).font(.system(size: 9.5, weight: .semibold)) }
            Text(text).font(Theme.mono(11, .medium)).lineLimit(1).truncationMode(.middle)
        }
        .foregroundStyle(ink.muted)
        .padding(.horizontal, 8).padding(.vertical, 2)
        .overlay(Capsule().strokeBorder(ink.line))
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
    @Environment(\.onField) private var onField

    private var recommended: Bool { option.label.localizedCaseInsensitiveContains("(recommended)") }

    var body: some View {
        let ink = AskPalette(onField: onField)
        let strong = selected ? ink.onPrimary : ink.strong
        let muted = selected ? ink.onPrimary.opacity(0.8) : ink.muted
        Button(action: action) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                if multi {
                    Image(systemName: selected ? "checkmark.square.fill" : "square").font(.system(size: 11))
                        .foregroundStyle(muted)
                } else {
                    Text("\(option.n)").font(Theme.mono(11, .medium)).foregroundStyle(muted).frame(width: 12)
                }
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 5) {
                        if recommended { Image(systemName: "star.fill").font(.system(size: 9)).foregroundStyle(strong) }
                        Text(option.label).font(Theme.font(13, recommended ? .semibold : .medium)).foregroundStyle(strong)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if let d = option.description {
                        Text(d).font(Theme.font(11.5)).foregroundStyle(muted)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 14).padding(.vertical, 9)
            // Picked: a faint accent tint over the same surface and an accent border, never a solid fill.
            // Aqua redesign: that rule was for the dark-only theme. Now a picked option is the block's ink fill with the
            // block's colour as its text (the mocks' `.go`), the recommended one has a full-strength 1.5 pt edge and a
            // star, the rest a hairline; nothing is tinted in the accent.
            .background(RoundedRectangle(cornerRadius: 12).fill(selected ? ink.primaryFill : (hover ? ink.hover : .clear)))
            .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(selected ? Color.clear : (recommended ? ink.strong : ink.line), lineWidth: recommended ? 1.5 : 1))
            .contentShape(RoundedRectangle(cornerRadius: 12))
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .motion(Motion.quick, value: hover)
        .motion(Motion.quick, value: selected)
        .accessibilityAddTraits(selected ? .isSelected : [])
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
    @Environment(\.onField) private var onField

    private var recommended: Bool { option.label.localizedCaseInsensitiveContains("(recommended)") }

    var body: some View {
        let ink = AskPalette(onField: onField)
        let strong = selected ? ink.onPrimary : ink.strong
        Button(action: action) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text("\(option.n)").font(Theme.mono(10.5, .medium)).foregroundStyle(selected ? ink.onPrimary.opacity(0.8) : ink.muted)
                if recommended { Image(systemName: "star.fill").font(.system(size: 9)).foregroundStyle(strong) }
                Text(option.label).font(Theme.font(12.5, recommended ? .semibold : .medium)).foregroundStyle(strong)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, 14).padding(.vertical, 7)
            // Picked: a faint accent tint over the same surface and an accent border, never a solid fill.
            // Aqua redesign: as `PromptOptionButton`: picked is the block's ink fill, recommended a 1.5 pt edge and a star.
            // Radius 16 rather than a capsule, because a long label wraps inside the button.
            .background(RoundedRectangle(cornerRadius: 16).fill(selected ? ink.primaryFill : (hover ? ink.hover : .clear)))
            .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(selected ? Color.clear : (recommended ? ink.strong : ink.line), lineWidth: recommended ? 1.5 : 1))
            .contentShape(RoundedRectangle(cornerRadius: 16))
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .motion(Motion.quick, value: hover)
        .motion(Motion.quick, value: selected)
        .accessibilityAddTraits(selected ? .isSelected : [])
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
    /// Aqua redesign: on an aqua block Yes is `onField` with aqua text, the lasting grant a dashed `onField` edge (amber
    /// has no contrast on aqua), No a hairline. On paper Yes is ink, the lasting grant keeps its amber, No a hairline.
    @Environment(\.onField) private var onField
    private var ink: AskPalette { AskPalette(onField: onField) }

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
            .padding(.horizontal, 14).padding(.vertical, 9)
            .background(RoundedRectangle(cornerRadius: 12).fill(fill(effect)))
            .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(stroke(effect), style: StrokeStyle(lineWidth: effect == .allowAlways ? 1.5 : 1, dash: effect == .allowAlways ? [5, 3] : [])))
            .contentShape(RoundedRectangle(cornerRadius: 12))
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .motion(Motion.quick, value: hover)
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
        case .allow: return ink.onPrimary
        case .allowAlways: return onField ? Theme.onField : Theme.warning
        default: return ink.strong
        }
    }

    private func fill(_ e: PendingPromptOption.Effect) -> Color {
        switch e {
        case .allow: return ink.primaryFill.opacity(hover ? 0.88 : 1)
        case .allowAlways: return onField ? (hover ? Theme.onFieldLine : .clear) : Theme.warning.opacity(hover ? 0.16 : 0.08)
        default: return hover ? ink.hover : .clear
        }
    }

    private func stroke(_ e: PendingPromptOption.Effect) -> Color {
        switch e {
        case .allow: return .clear
        case .allowAlways: return onField ? Theme.onField : Theme.warning.opacity(0.7)
        default: return ink.line
        }
    }
}
