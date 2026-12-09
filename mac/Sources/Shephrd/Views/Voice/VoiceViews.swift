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

            // Aqua redesign: voice mode follows the window's appearance (paper and ink, the orb in ink) rather than a
            // dark stage: it lives inside the Workspace and Session pages. The question is set like a page title
            // (bold, tight); a new question fades up in place of the last (`Motion.pageSwap`).
            if let q = alignment?.current {
                VStack(spacing: 0) {
                    Text(askingLabel).font(Theme.font(12, .medium)).tracking(1.6).foregroundStyle(Theme.text)
                    Text(q.text)
                        .font(Theme.font(compact ? 20 : 30, .bold))
                        .tracking(compact ? -0.5 : -1)
                        .foregroundStyle(Theme.textStrong)
                        .multilineTextAlignment(.center)
                        .lineSpacing(compact ? 2 : 3)
                        .frame(maxWidth: compact ? 360 : 640)
                        .padding(.top, compact ? 8 : 12)
                        .fixedSize(horizontal: false, vertical: true)
                    answerArea(q)
                }
                .motionTransition(Motion.pageSwap)
                .id(q.id)
            } else {
                Text(status).font(Theme.font(15)).foregroundStyle(Theme.text)
                    .contentTransition(.opacity)
                    .motionTransition(.opacity)
            }

            if let below { below.padding(.top, 18) }
            Spacer(minLength: compact ? 16 : 40)
            if typing {
                // The mock's `.field`: a capsule with an ink border and the round ink send button.
                HStack(spacing: 8) {
                    TextField("Type your answer…", text: $typed)
                        .textFieldStyle(.plain).font(Theme.font(14)).foregroundStyle(Theme.textStrong)
                        .onSubmit(sendTyped)
                    Button(action: sendTyped) {
                        Image(systemName: "arrow.up").font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.onInk)
                            .frame(width: 30, height: 30)
                            .background(Circle().fill(typed.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? Theme.iconFaint : Theme.ink))
                    }
                    .buttonStyle(.plain)
                    .help("Send").accessibilityLabel("Send")
                }
                .padding(.leading, 18).padding(.trailing, 7)
                .frame(height: 44)
                .overlay(Capsule().strokeBorder(Theme.ink, lineWidth: 1.5))
                .frame(maxWidth: 520)
                .padding(.bottom, 14)
                .motionTransition(Motion.item)
            }
            controls
                .padding(.bottom, compact ? 18 : 32)
        }
        .frame(maxWidth: .infinity)
        // A new question, the interview ending, the typed-answer field opening, your words appearing.
        .motion(Motion.standard, value: alignment?.current?.id)
        .motion(Motion.standard, value: alignment?.status)
        .motion(Motion.standard, value: typing)
        .motion(Motion.standard, value: voice.transcript.isEmpty)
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
            // What you are saying is your own words: an ink block with paper text, like your chat bubble.
            VStack(alignment: .leading, spacing: 6) {
                Text("You, speaking").font(Theme.font(12, .semibold)).foregroundStyle(Theme.onInk.opacity(0.72))
                Text(voice.transcript).font(Theme.font(15)).foregroundStyle(Theme.onInk).lineSpacing(4)
            }
            .padding(.horizontal, 16).padding(.vertical, 14)
            .frame(maxWidth: compact ? .infinity : 560, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: Theme.radiusCard).fill(Theme.ink))
            .padding(.top, 20)
            .motionTransition(Motion.item)
        } else {
            if !q.options.isEmpty {
                // The answer chips are outlined capsules (the mock's `.btn`).
                FlowRow(spacing: 6) {
                    ForEach(q.options, id: \.self) { opt in
                        Button(opt) { answer(opt) }
                            .buttonStyle(PageCapsuleStyle(height: compact ? 30 : 34, horizontal: 14, size: compact ? 13 : 14))
                    }
                }
                .padding(.top, compact ? 16 : 30)
                .motionTransition(Motion.item)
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
            // Aqua redesign: the primary ink capsule (ending also saves, so it is the main action here). The red
            // fill with white text is gone: status colours stay small, so only the hang-up glyph is destructive.
            Button { voice.stopAll(); store.endVoice() } label: {
                HStack(spacing: 8) {
                    Image(systemName: "phone.down.fill").font(.system(size: 13, weight: .semibold)).foregroundStyle(Theme.destructive)
                    Text("End and save")
                }
            }
            .buttonStyle(PageCapsuleStyle(kind: .ink, height: 44, horizontal: 20, size: 14.5))
            .help(alignment?.outcome ?? "End the call; the agent saves your answers")
            CircleButton(system: "keyboard", help: "Type instead", active: typing) { typing.toggle() }
        }
        .motion(Motion.standard, value: paused)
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
        // Aqua redesign: an outlined circle (a round `.btn`); ink with a paper glyph while it is on. Hover darkens
        // the border and lifts it a point (`Motion.quick`).
        HoverWrap { hovering in
            Button(action: action) {
                Image(systemName: system).font(.system(size: 14, weight: .medium)).foregroundStyle(active ? Theme.onInk : Theme.textStrong)
                    .contentTransition(.symbolEffect(.replace))
                    .frame(width: 44, height: 44)
                    .background(Circle().fill(active ? Theme.ink : .clear))
                    .overlay(Circle().strokeBorder(active || hovering ? Theme.ink : Theme.line, lineWidth: 1))
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .offset(y: hovering ? -1 : 0)
            .motion(Motion.quick, value: hovering)
            .motion(Motion.standard, value: active)
            .motion(Motion.standard, value: system)
        }
        .help(help)
        .accessibilityLabel(help)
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
            Text("Question \(current) of \(total)").font(Theme.font(12.5, .medium)).foregroundStyle(Theme.text).fixedSize()
                .monospacedDigit().contentTransition(.numericText())
            // The mock's `.meter`: answered in ink, the one being asked in the muted ink, the rest on the hairline.
            HStack(spacing: 3) {
                ForEach(0..<total, id: \.self) { i in
                    Capsule().fill(i < answered ? Theme.ink : (i == answered ? Theme.text : Theme.line))
                        .frame(width: pipWidth, height: 4)
                }
            }
        }
        .motion(Motion.standard, value: answered)
        .motion(Motion.standard, value: total)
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
                .background(RoundedRectangle(cornerRadius: Theme.radiusLg).fill(isCurrent && !compact ? Theme.ink2 : .clear))
                .overlay(alignment: .bottom) {
                    if !isCurrent { Rectangle().fill(Theme.line).frame(height: 1).padding(.horizontal, compact ? 0 : 12) }
                }
                .motionTransition(Motion.item)
            }
            if let a = alignment, a.total > questions.count {
                Text("\(Fmt.plural(a.total - questions.count, "more question")) to come")
                    .font(Theme.font(12.5)).foregroundStyle(Theme.text)
                    .padding(.horizontal, compact ? 0 : 12).padding(.vertical, 10)
                    .contentTransition(.numericText())
            }
        }
        // A question arriving, the one being asked moving on, an answer landing.
        .motion(Motion.standard, value: questions.map(\.id))
        .motion(Motion.standard, value: currentId)
        .motion(Motion.standard, value: questions.map { $0.answer != nil })
    }

    /// Aqua redesign: the mock's round check (`RoundCheck`). Answered is the ink check; the one being asked waits on
    /// you, so it is the aqua mark with an ink border; the rest are empty rings.
    @ViewBuilder private func mark(answered: Bool, current: Bool) -> some View {
        RoundCheck(mark: answered ? .done : (current ? .needsYou : .open), size: 15)
    }
}

/// The Workspace agent's right column in voice mode.
struct AlignmentPanel: View {
    var alignment: Alignment?

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            // Aqua redesign: a detail-column head (`DetailHead`): bold over an ink rule, the count at the right.
            DetailHead(title: "Alignment so far", note: alignment.map { "\($0.answeredCount) of \($0.total) answered" })
                .padding(.horizontal, 24)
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
