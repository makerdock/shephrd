import SwiftUI

/// The body of a Needs-you card for an agent stuck on a terminal prompt (`AttentionItem.screenPrompt`), like the Mac's
/// `ScreenPromptView`: who is asking, the exact thing at stake in a monospaced box, then one full-width button per option
/// in screen order. A destructive prompt says why on an amber line and no option looks like the default: every button
/// is the same plain row, and only a tap answers. An `unknown` screen shows its last lines and a reply field.
/// Answered with `POST /api/screen-prompts/:id/answer` (on the LAN allowlist, by the card's prompt id).
///
/// Aqua redesign: the body is the aqua "ask" block (`askBlock`, ChatCards.swift). The "Careful" line is bold `onNeeds`
/// text (no amber), and every option is still the same hairline row: nothing looks like the default.
struct ScreenPromptCard: View {
    @Environment(MobileStore.self) private var store
    let item: AttentionItem
    let prompt: ScreenPrompt
    @State private var typed = ""
    @State private var sending = false
    @State private var problem: String?
    @State private var tapped = 0

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(prompt.agent ?? "An agent")
                .font(Theme.text(.footnote, .semibold)).foregroundStyle(Theme.onNeedsMuted)
                .fixedSize(horizontal: false, vertical: true)
            if let detail = prompt.detail, !detail.isEmpty { mono(detail, lines: 8) }
            if prompt.destructive {
                Label("Careful: \(prompt.reason ?? "this may not be undoable"). Nothing is picked for you.", systemImage: "exclamationmark.triangle.fill")
                    .font(Theme.text(.footnote, .semibold)).foregroundStyle(Theme.onNeeds)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if prompt.kind == .unknown { mono(prompt.screen, lines: 14) }
            ForEach(Array(prompt.options.enumerated()), id: \.offset) { i, opt in
                Button { answer(ScreenPromptAnswer(option: i)) } label: {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(opt.label).font(Theme.text(.subheadline, .semibold)).fixedSize(horizontal: false, vertical: true)
                        if let d = opt.description {
                            Text(d).font(Theme.text(.caption)).foregroundStyle(Theme.onNeedsMuted).fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    .multilineTextAlignment(.leading)
                    .foregroundStyle(Theme.onNeeds)
                    .padding(.horizontal, 14).padding(.vertical, 10)
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(Theme.onNeedsLine, lineWidth: 1))
                    .contentShape(RoundedRectangle(cornerRadius: 14))
                }
                .buttonStyle(.plain)
                .accessibilityHint(prompt.destructive ? "Careful: \(prompt.reason ?? "this may be destructive")" : "")
            }
            if prompt.freeText { replyRow }
            if sending {
                HStack(spacing: 8) {
                    ProgressView()
                    Text("Typing it into the terminal…").font(Theme.text(.footnote)).foregroundStyle(Theme.onNeedsMuted)
                }
                .motionTransition(Motion.item)
            }
            if let problem {
                Label(problem, systemImage: "exclamationmark.circle").font(Theme.text(.footnote, .semibold)).foregroundStyle(Theme.onNeeds)
                    .fixedSize(horizontal: false, vertical: true)
                    .motionTransition(Motion.item)
            }
        }
        .disabled(sending)
        .askBlock()
        .motion(value: sending)
        .motion(value: problem)
        .sensoryFeedback(.impact(weight: .light), trigger: tapped)
    }

    private func mono(_ text: String, lines: Int) -> some View {
        Text(text).font(.footnote.monospaced()).foregroundStyle(Theme.onNeeds).textSelection(.enabled)
            .lineLimit(lines)
            .fixedSize(horizontal: false, vertical: true)
            .padding(10).frame(maxWidth: .infinity, alignment: .leading)
            .background(Theme.onNeeds.opacity(0.08), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    private var replyRow: some View {
        HStack(spacing: 8) {
            TextField("", text: $typed, prompt: Text("Type a reply…").foregroundStyle(Theme.onNeedsMuted))
                .font(Theme.text(.subheadline))
                .foregroundStyle(Theme.onNeeds)
                .submitLabel(.send)
                .onSubmit(sendReply)
            Button("Send", action: sendReply)
                .buttonStyle(AskButtonStyle(primary: true, height: 32))
                .disabled(typed.trimmingCharacters(in: .whitespaces).isEmpty)
        }
        .padding(.leading, 14).padding(.trailing, 6).frame(minHeight: 44)
        // Aqua: an ink-bordered capsule on the aqua block, like the composer.
        .overlay(Capsule().strokeBorder(Theme.onNeeds, lineWidth: 1.5))
    }

    private func sendReply() {
        let t = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return }
        answer(ScreenPromptAnswer(text: t))
    }

    private func answer(_ a: ScreenPromptAnswer) {
        guard !sending else { return }
        tapped += 1
        sending = true
        problem = nil
        Task {
            problem = await store.answerScreenPrompt(item, a)
            if problem == nil { typed = "" }
            sending = false
        }
    }
}
