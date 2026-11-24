import SwiftUI

/// The body of a Needs-you card for an agent stuck on a terminal prompt (`AttentionItem.screenPrompt`), like the Mac's
/// `ScreenPromptView`: who is asking, the exact thing at stake in a monospaced box, then one full-width button per option
/// in screen order. A destructive prompt says why on an amber line and no option looks like the default: every button
/// is the same plain row, and only a tap answers. An `unknown` screen shows its last lines and a reply field.
/// Answered with `POST /api/screen-prompts/:id/answer` (on the LAN allowlist, by the card's prompt id).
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
                .font(.footnote.weight(.semibold)).foregroundStyle(Theme.needs)
                .fixedSize(horizontal: false, vertical: true)
            if let detail = prompt.detail, !detail.isEmpty { mono(detail, lines: 8) }
            if prompt.destructive {
                Label("Careful: \(prompt.reason ?? "this may not be undoable"). Nothing is picked for you.", systemImage: "exclamationmark.triangle.fill")
                    .font(.footnote.weight(.medium)).foregroundStyle(Theme.needs)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if prompt.kind == .unknown { mono(prompt.screen, lines: 14) }
            ForEach(Array(prompt.options.enumerated()), id: \.offset) { i, opt in
                Button { answer(ScreenPromptAnswer(option: i)) } label: {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(opt.label).font(.subheadline.weight(.semibold)).fixedSize(horizontal: false, vertical: true)
                        if let d = opt.description {
                            Text(d).font(.caption).foregroundStyle(Theme.text2).fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    .multilineTextAlignment(.leading)
                    .foregroundStyle(Theme.text)
                    .padding(.horizontal, 14).padding(.vertical, 10)
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .background(Theme.surface2, in: RoundedRectangle(cornerRadius: 14))
                    .contentShape(RoundedRectangle(cornerRadius: 14))
                }
                .buttonStyle(.plain)
                .accessibilityHint(prompt.destructive ? "Careful: \(prompt.reason ?? "this may be destructive")" : "")
            }
            if prompt.freeText { replyRow }
            if sending {
                HStack(spacing: 8) {
                    ProgressView()
                    Text("Typing it into the terminal…").font(.footnote).foregroundStyle(Theme.text2)
                }
            }
            if let problem {
                Label(problem, systemImage: "exclamationmark.circle").font(.footnote).foregroundStyle(Theme.needs)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .disabled(sending)
        .sensoryFeedback(.impact(weight: .light), trigger: tapped)
    }

    private func mono(_ text: String, lines: Int) -> some View {
        Text(text).font(.footnote.monospaced()).foregroundStyle(Theme.text).textSelection(.enabled)
            .lineLimit(lines)
            .fixedSize(horizontal: false, vertical: true)
            .padding(10).frame(maxWidth: .infinity, alignment: .leading)
            .background(Theme.surface2, in: RoundedRectangle(cornerRadius: 10))
    }

    private var replyRow: some View {
        HStack(spacing: 8) {
            TextField("Type a reply…", text: $typed)
                .font(.subheadline)
                .submitLabel(.send)
                .onSubmit(sendReply)
            Button("Send", action: sendReply)
                .font(.subheadline.weight(.semibold))
                .disabled(typed.trimmingCharacters(in: .whitespaces).isEmpty)
        }
        .padding(.horizontal, 12).frame(minHeight: 44)
        .background(Theme.surface2, in: RoundedRectangle(cornerRadius: 14))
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
