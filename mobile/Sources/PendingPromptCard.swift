import SwiftUI

/// A Session's Claude Code prompt held open by the shephrd plugin's hooks (`PendingPrompt`: AskUserQuestion or a tool
/// permission), answered from the phone through `MobileStore.answerPrompt` (`POST /api/prompts/:id/answer`, the one
/// prompt route on the LAN; no keys are sent). Shown in the inbox row and on the Session's page. Mirrors the Mac's
/// `PendingPromptView`: options as stacked buttons with their descriptions (the decision buttons' look), "Type
/// something", Cancel; a permission shows the exact command, and "Yes, and don't ask again" is amber and dashed.
/// Every option shows, whatever the count. `PendingPromptQuestion.layout` (the server's call) picks compact buttons
/// that wrap onto the next line (`FlowRow`) for short bare labels, else a full-width box per option with its label and
/// description, checkboxes and Submit for a multi-select question.
struct PendingPromptCard: View {
    @Environment(MobileStore.self) private var store
    let prompt: PendingPrompt
    @State private var picks: [Int: Set<Int>] = [:]
    /// Typed answers by question; AskUserQuestion asks at most 4 at once.
    @State private var texts = Array(repeating: "", count: 4)
    @State private var failure: String?

    private var sending: Bool { store.answeringPrompts.contains(prompt.id) }
    private var oneTap: Bool { prompt.kind == .permission || (prompt.questions.count == 1 && prompt.questions.first?.multiSelect != true) }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if prompt.kind == .permission {
                permission
            } else {
                ForEach(Array(prompt.questions.prefix(4).enumerated()), id: \.offset) { i, q in question(i, q) }
            }
            if let failure {
                Label(failure, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(Theme.destructive)
            }
            HStack(spacing: 8) {
                Button("Cancel") { send(.init(cancel: true)) }
                    .buttonStyle(CapsuleButtonStyle(filled: false, height: 34))
                    .accessibilityHint(prompt.kind == .permission ? "Denies it and stops the turn" : "Dismisses the question")
                Spacer()
                if sending { ProgressView() }
                if !oneTap {
                    Button(prompt.questions.count > 1 ? "Submit answers" : "Submit") { submit() }
                        .buttonStyle(CapsuleButtonStyle(filled: true, height: 34))
                        .disabled(!complete)
                }
            }
        }
        .disabled(sending)
        .opacity(sending ? 0.7 : 1)
    }

    private func question(_ i: Int, _ q: PendingPromptQuestion) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if let h = q.header { Pill(text: h, color: Theme.needs) }
            Text(q.question).font(.callout.weight(.semibold)).foregroundStyle(Theme.text)
                .fixedSize(horizontal: false, vertical: true)
            if q.multiSelect {
                let n = picks[i]?.count ?? 0
                Text(n == 0 ? "Pick one or more" : "\(n) picked").font(.caption).foregroundStyle(Theme.text3)
            }
            if q.layout == .buttons {
                FlowRow(spacing: 8) {
                    ForEach(q.options, id: \.n) { opt in compactButton(i, q, opt) }
                }
            } else {
                ForEach(q.options, id: \.n) { opt in box(i, q, opt) }
            }
            if prompt.freeText { textRow(i, placeholder: "Type something…") }
        }
    }

    /// A full-width box: number (or checkbox), label and description; once picked, an accent border, tint and checkbox.
    private func box(_ i: Int, _ q: PendingPromptQuestion, _ opt: PendingPromptOption) -> some View {
        let selected = picks[i]?.contains(opt.n) == true
        return Button { tap(i, q, opt) } label: {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                if q.multiSelect {
                    Image(systemName: selected ? "checkmark.square.fill" : "square")
                        .foregroundStyle(selected ? Theme.accent : Theme.text3)
                } else {
                    Text("\(opt.n)").font(.caption.monospacedDigit().weight(.semibold)).frame(width: 14)
                        .foregroundStyle(selected ? Theme.accent : Theme.text3)
                }
                VStack(alignment: .leading, spacing: 2) {
                    Text(opt.label).font(.subheadline.weight(.semibold)).fixedSize(horizontal: false, vertical: true)
                    if let d = opt.description {
                        Text(d).font(.footnote).opacity(0.8).fixedSize(horizontal: false, vertical: true)
                    }
                }
                Spacer(minLength: 0)
            }
            .multilineTextAlignment(.leading)
            .foregroundStyle(Theme.text)
            .padding(.horizontal, 14).padding(.vertical, 10)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .background(Theme.accentSoft, in: RoundedRectangle(cornerRadius: 14))
            // Picked: a faint accent tint and an accent border on the same surface, never a solid lime fill.
            .overlay {
                RoundedRectangle(cornerRadius: 14).fill(Theme.accent.opacity(selected ? 0.10 : 0)).allowsHitTesting(false)
                RoundedRectangle(cornerRadius: 14).strokeBorder(Theme.accent, lineWidth: 1.5).opacity(selected ? 1 : 0)
            }
            .contentShape(RoundedRectangle(cornerRadius: 14))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    /// A short bare option as a compact button in the wrapping row; a label wider than the row wraps inside it.
    private func compactButton(_ i: Int, _ q: PendingPromptQuestion, _ opt: PendingPromptOption) -> some View {
        let selected = picks[i]?.contains(opt.n) == true
        return Button { tap(i, q, opt) } label: {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text("\(opt.n)").font(.caption.monospacedDigit().weight(.semibold))
                    .foregroundStyle(selected ? Theme.accent : Theme.text3)
                Text(opt.label).font(.subheadline.weight(.semibold)).fixedSize(horizontal: false, vertical: true)
            }
            .multilineTextAlignment(.leading)
            .foregroundStyle(Theme.text)
            .padding(.horizontal, 14).padding(.vertical, 8)
            .frame(minHeight: 40)
            .background(Theme.accentSoft, in: RoundedRectangle(cornerRadius: 14))
            // Picked: a faint accent tint and an accent border on the same surface, never a solid lime fill.
            .overlay {
                RoundedRectangle(cornerRadius: 14).fill(Theme.accent.opacity(selected ? 0.10 : 0)).allowsHitTesting(false)
                RoundedRectangle(cornerRadius: 14).strokeBorder(Theme.accent, lineWidth: 1.5).opacity(selected ? 1 : 0)
            }
            .contentShape(RoundedRectangle(cornerRadius: 14))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private var permission: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                if let tool = prompt.tool { Pill(text: tool, color: Theme.needs, systemImage: "lock.shield") }
                Text(prompt.title).font(.callout.weight(.semibold)).foregroundStyle(Theme.text)
            }
            if !prompt.body.isEmpty { Text(prompt.body).font(.footnote).foregroundStyle(Theme.text2) }
            if let c = prompt.command {
                Text(c).font(.footnote.monospaced()).foregroundStyle(Theme.text).textSelection(.enabled)
                    .lineLimit(10)
                    .padding(10).frame(maxWidth: .infinity, alignment: .leading)
                    .background(Theme.surface2, in: RoundedRectangle(cornerRadius: 10))
            }
            ForEach(prompt.options, id: \.n) { opt in
                let effect = opt.effect ?? .unknown
                Button { send(.init(answers: [.init(choices: [opt.n])])) } label: {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Image(systemName: effect == .allow ? "checkmark" : effect == .allowAlways ? "infinity" : "xmark")
                        VStack(alignment: .leading, spacing: 2) {
                            Text(opt.label).font(.subheadline.weight(.semibold))
                            if effect == .allowAlways, let rule = prompt.alwaysRule {
                                Text("Always allows \(rule)").font(.caption.monospaced()).fixedSize(horizontal: false, vertical: true)
                            }
                        }
                        Spacer(minLength: 0)
                    }
                    .foregroundStyle(effect == .allow ? Theme.onAccent : effect == .allowAlways ? Theme.needs : Theme.text)
                    .padding(.horizontal, 14).padding(.vertical, 10)
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .background(effect == .allow ? Theme.accent : effect == .allowAlways ? Theme.needs.opacity(0.1) : Theme.surface2,
                                in: RoundedRectangle(cornerRadius: 14))
                    .overlay {
                        if effect == .allowAlways {
                            RoundedRectangle(cornerRadius: 14).strokeBorder(Theme.needs, style: StrokeStyle(lineWidth: 1.5, dash: [5, 3]))
                        }
                    }
                    .contentShape(RoundedRectangle(cornerRadius: 14))
                }
                .buttonStyle(.plain)
                .accessibilityHint(effect == .allowAlways ? "Allows it now and from now on" : "")
            }
            textRow(0, placeholder: "No, and tell Claude what to do instead…")
        }
    }

    private func textRow(_ i: Int, placeholder: String) -> some View {
        let single = oneTap || prompt.questions.count == 1
        return HStack(spacing: 8) {
            TextField(placeholder, text: $texts[i], axis: .vertical)
                .font(.subheadline).lineLimit(1...4)
                .submitLabel(single ? .send : .done)
                .onSubmit { if single { sendText(i) } }
                .onChange(of: texts[i]) { old, typed in
                    // A multi-line field types a newline on Return and never calls `onSubmit`: Return at the end sends.
                    if single, ComposerSend.returnSends(old: old, new: typed) {
                        texts[i] = old
                        return sendText(i)
                    }
                    if !typed.isEmpty { picks[i] = nil }
                }
            if single {
                Button { sendText(i) } label: { Image(systemName: "arrow.up.circle.fill").font(.title2) }
                    .disabled(texts[i].trimmingCharacters(in: .whitespaces).isEmpty)
                    .accessibilityLabel("Send")
            }
        }
        .padding(.horizontal, 14).padding(.vertical, 8)
        .background(Theme.surface2, in: Capsule())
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

    private var complete: Bool {
        prompt.questions.prefix(4).indices.allSatisfy { i in
            !(picks[i] ?? []).isEmpty || !texts[i].trimmingCharacters(in: .whitespaces).isEmpty
        }
    }

    private func submit() {
        send(.init(answers: prompt.questions.prefix(4).indices.map { i in
            let t = texts[i].trimmingCharacters(in: .whitespacesAndNewlines)
            return t.isEmpty ? .init(choices: (picks[i] ?? []).sorted()) : .init(text: t)
        }))
    }

    private func sendText(_ i: Int) {
        let t = texts[i].trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return }
        send(.init(answers: [.init(text: t)]))
    }

    private func send(_ answer: PendingPromptAnswer) {
        failure = nil
        Task { failure = await store.answerPrompt(prompt, answer) }
    }
}
