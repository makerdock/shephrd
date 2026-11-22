import SwiftUI

/// The heart of voice mode: the orb, the question being asked, answer chips, what you're saying, and the call controls.
/// Owns the `VoiceController` (speech out, recognition in) and keeps it in step with the store's alignment.
struct VoiceStage: View {
    @Environment(AppStore.self) private var store
    /// "WORKSPACE AGENT IS ASKING" vs "AGENT ASKED".
    var askingLabel: String
    var compact = false
    /// Shown between the answer area and the controls (the compact alignment list in a Project tab).
    var below: AnyView? = nil
    @State private var voice = VoiceController()
    @State private var typing = false
    @State private var typed = ""

    private var alignment: Alignment? { store.voiceAlignment }

    var body: some View {
        VStack(spacing: 0) {
            Spacer(minLength: compact ? 8 : 24)
            OrbView(state: voice.orb, level: voice.level, size: compact ? 130 : 170)
            Spacer(minLength: compact ? 16 : 40)

            if let q = alignment?.current {
                Text(askingLabel).font(Theme.font(12, .medium)).tracking(1.6).foregroundStyle(Theme.text)
                Text(q.text)
                    .font(Theme.font(compact ? 18 : 27, .semibold))
                    .foregroundStyle(Theme.textStrong)
                    .multilineTextAlignment(.center)
                    .lineSpacing(compact ? 3 : 5)
                    .frame(maxWidth: compact ? 360 : 640)
                    .padding(.top, compact ? 8 : 12)
                    .fixedSize(horizontal: false, vertical: true)
                answerArea(q)
            } else {
                Text(status).font(Theme.font(14)).foregroundStyle(Theme.text)
            }

            if let below { below.padding(.top, 18) }
            Spacer(minLength: compact ? 16 : 40)
            if typing {
                HStack(spacing: 8) {
                    TextField("Type your answer…", text: $typed)
                        .textFieldStyle(.plain).font(Theme.font(14)).foregroundStyle(Theme.textStrong)
                        .onSubmit(sendTyped)
                    Button("Send", action: sendTyped).buttonStyle(QuietButtonStyle(fill: Theme.ink3))
                }
                .padding(.horizontal, 14).padding(.vertical, 8)
                .background(RoundedRectangle(cornerRadius: Theme.radiusLg).fill(Theme.ink2))
                .frame(maxWidth: 520)
                .padding(.bottom, 14)
            }
            controls
                .padding(.bottom, compact ? 18 : 32)
        }
        .frame(maxWidth: .infinity)
        .onAppear {
            voice.simulated = store.demo
            voice.onAnswer = { text in store.answer(text) }
            sync()
        }
        .onDisappear { voice.stopAll() }
        .onChange(of: alignment?.current?.id) { sync() }
        .onChange(of: alignment?.status) { sync() }
    }

    private var status: String {
        guard let a = alignment else { return "Starting the interview…" }
        switch a.status {
        case .done, .cancelled: return "The interview is over."
        default: return a.questions.isEmpty ? "The agent is getting ready to ask…" : "The agent is thinking about the next question…"
        }
    }

    @ViewBuilder private func answerArea(_ q: AlignmentQuestion) -> some View {
        if !voice.transcript.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                Text("You, speaking").font(Theme.font(12, .medium)).foregroundStyle(Theme.accent)
                Text(voice.transcript).font(Theme.font(14)).foregroundStyle(Theme.textStrong).lineSpacing(4)
            }
            .padding(14)
            .frame(maxWidth: compact ? .infinity : 560, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: Theme.radiusMd).fill(Theme.ink2))
            .padding(.top, 20)
        } else {
            if !q.options.isEmpty {
                FlowRow(spacing: 8) {
                    ForEach(q.options, id: \.self) { opt in
                        Button(opt) { answer(opt) }
                            .buttonStyle(QuietButtonStyle(fill: Theme.ink3, size: compact ? 13 : 14, horizontal: 14, vertical: 7, radius: 999))
                    }
                }
                .padding(.top, compact ? 16 : 30)
            }
            Text(voice.micProblem ?? (q.options.isEmpty ? "Answer out loud" : "Answer out loud, or tap an option"))
                .font(Theme.font(12.5)).foregroundStyle(Theme.textFaint)
                .multilineTextAlignment(.center)
                .padding(.top, compact ? 12 : 26)
        }
    }

    private var controls: some View {
        let paused = alignment?.status == .paused
        return HStack(spacing: 12) {
            CircleButton(system: paused ? "mic" : "mic.slash", help: paused ? "Unmute" : "Mute (pauses the interview)") {
                store.setPaused(!paused)
            }
            CircleButton(system: "forward.end", help: "Skip this question") { answer("(skipped)") }
            Button { voice.stopAll(); store.endVoice() } label: {
                HStack(spacing: 8) {
                    Image(systemName: "phone.down").font(.system(size: 14, weight: .semibold))
                    Text("End and save").font(Theme.font(14.5, .semibold))
                }
                .foregroundStyle(.white)
                .padding(.horizontal, 20)
                .frame(height: 44)
                .background(Capsule().fill(Theme.destructive))
            }
            .buttonStyle(.plain)
            .help(alignment?.outcome ?? "End the call; the agent saves your answers")
            CircleButton(system: "keyboard", help: "Type instead", active: typing) { typing.toggle() }
        }
    }

    private func answer(_ text: String) {
        voice.answered()
        store.answer(text)
    }

    private func sendTyped() {
        let t = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return }
        typed = ""
        answer(t)
    }

    private func sync() {
        voice.update(questionId: alignment?.current?.id, text: alignment?.current?.text, status: alignment?.status)
    }
}

struct CircleButton: View {
    var system: String
    var help: String
    var active = false
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: system).font(.system(size: 14)).foregroundStyle(Theme.textStrong)
                .frame(width: 44, height: 44)
                .background(Circle().fill(active ? Theme.ink5 : Theme.ink2))
        }
        .buttonStyle(.plain)
        .help(help)
    }
}

/// "Question 3 of 6" with one pip per question.
struct QuestionProgress: View {
    var alignment: Alignment?
    var pipWidth: CGFloat = 24

    var body: some View {
        let total = max(alignment?.total ?? 0, 1)
        let answered = alignment?.answeredCount ?? 0
        let current = min(answered + 1, total)
        HStack(spacing: 12) {
            Text("Question \(current) of \(total)").font(Theme.font(12.5)).foregroundStyle(Theme.text).fixedSize()
            HStack(spacing: 4) {
                ForEach(0..<total, id: \.self) { i in
                    Capsule().fill(i < answered ? Theme.textStrong : (i == answered ? Theme.accent : Theme.ink4))
                        .frame(width: pipWidth, height: 3)
                }
            }
        }
    }
}

/// "Alignment so far": answered (check, question small, answer), current (blue ring, "Asking now"), pending (empty ring).
struct AlignmentList: View {
    var alignment: Alignment?
    var compact = false

    var body: some View {
        let questions = alignment?.questions ?? []
        let currentId = alignment?.current?.id
        VStack(alignment: .leading, spacing: 0) {
            ForEach(questions) { q in
                let isCurrent = q.id == currentId
                HStack(alignment: .top, spacing: 12) {
                    mark(answered: q.answer != nil, current: isCurrent).padding(.top, q.answer != nil && !compact ? 2 : 1)
                    VStack(alignment: .leading, spacing: 3) {
                        if let answer = q.answer {
                            if compact {
                                Text(q.text).font(Theme.font(12.5)).foregroundStyle(Theme.text).lineLimit(1)
                            } else {
                                Text(q.text).font(Theme.font(12.5)).foregroundStyle(Theme.text).lineLimit(2)
                                Text(answer).font(Theme.font(13.5)).foregroundStyle(Theme.textStrong)
                            }
                        } else {
                            Text(q.text).font(Theme.font(compact ? 12.5 : 13.5)).foregroundStyle(isCurrent ? Theme.textStrong : (compact ? Theme.textFaint : Theme.text)).lineLimit(2)
                            if isCurrent && !compact {
                                Text("Asking now").font(Theme.font(12.5)).foregroundStyle(Theme.accent)
                            }
                        }
                    }
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, compact ? 0 : 12)
                .padding(.vertical, compact ? 7 : 12)
                .background(RoundedRectangle(cornerRadius: Theme.radiusMd).fill(isCurrent && !compact ? Theme.ink2 : .clear))
                .overlay(alignment: .bottom) {
                    if !isCurrent { Rectangle().fill(Theme.lineFaint).frame(height: 1).padding(.horizontal, compact ? 0 : 12) }
                }
            }
            if let a = alignment, a.total > questions.count {
                Text("\(Fmt.plural(a.total - questions.count, "more question")) to come")
                    .font(Theme.font(12.5)).foregroundStyle(Theme.textFaint)
                    .padding(.horizontal, compact ? 0 : 12).padding(.vertical, 10)
            }
        }
    }

    @ViewBuilder private func mark(answered: Bool, current: Bool) -> some View {
        if answered {
            ZStack {
                Circle().fill(Theme.ink4)
                Image(systemName: "checkmark").font(.system(size: 7, weight: .bold)).foregroundStyle(Theme.textStrong)
            }
            .frame(width: 15, height: 15)
        } else if current {
            Circle().strokeBorder(Theme.accent, lineWidth: 2).frame(width: 15, height: 15)
        } else {
            Circle().strokeBorder(Theme.iconFaint, lineWidth: 1.3).frame(width: 15, height: 15)
        }
    }
}

/// The Workspace agent's right column in voice mode.
struct AlignmentPanel: View {
    var alignment: Alignment?

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text("Alignment so far").font(Theme.font(15, .semibold)).foregroundStyle(Theme.textStrong)
                Spacer()
                if let a = alignment {
                    Text("\(a.answeredCount) of \(a.total) answered").font(Theme.font(12.5)).foregroundStyle(Theme.text)
                }
            }
            .padding(.horizontal, 24)
            .padding(.bottom, 14)
            Rectangle().fill(Theme.lineFaint).frame(height: 1).padding(.horizontal, 24)
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    AlignmentList(alignment: alignment)
                    if let outcome = alignment?.outcome {
                        Text(outcome).font(Theme.font(12)).foregroundStyle(Theme.textFaint).lineSpacing(4)
                            .padding(.horizontal, 12).padding(.top, 16)
                    }
                }
                .padding(.horizontal, 12)
            }
        }
        .padding(.top, 28)
    }
}
