import SwiftUI

/// The body of a Needs-you card for an agent stuck on a terminal prompt (`AttentionItem.screenPrompt`): who is asking,
/// the exact thing at stake (a command, a folder, a package) in a monospaced box, then one button per option in screen
/// order. A destructive prompt (deleting, force, credentials, permission to run commands or trust a folder) says why on
/// an amber line, and no option looks like the default: every button is the same plain row, and only a tap answers.
/// An `unknown` screen shows its last lines and a reply box (text, then Enter). After an answer the server re-reads the
/// screen: the card goes when the agent moved on, or says the prompt is still there.
struct ScreenPromptView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var snapshot
    var item: AttentionItem
    var prompt: ScreenPrompt

    @State private var typed: String
    @State private var sending = false
    @State private var problem: String?

    /// `reply`: text already typed into an `unknown` card's box (`--render-card-fixtures`).
    init(item: AttentionItem, prompt: ScreenPrompt, reply: String = "") {
        self.item = item
        self.prompt = prompt
        _typed = State(initialValue: reply)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            asker
            if let detail = prompt.detail, !detail.isEmpty { monoBox(detail, lines: 6) }
            if prompt.destructive { careful }
            if prompt.kind == .unknown {
                monoBox(prompt.screen, lines: 12)
            }
            if !prompt.options.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(Array(prompt.options.enumerated()), id: \.offset) { i, opt in
                        Button { answer(ScreenPromptAnswer(option: i)) } label: { NeedsYouOptionLabel(option: opt) }
                            .buttonStyle(RowButtonStyle(radius: Theme.radiusLg))
                            .help(opt.description ?? opt.label)
                            .accessibilityHint(prompt.destructive ? "Careful: \(prompt.reason ?? "this may be destructive")" : "")
                    }
                }
            }
            if prompt.freeText { replyRow }
            if let problem {
                Label(problem, systemImage: "exclamationmark.circle")
                    .font(Theme.font(12)).foregroundStyle(Theme.warning)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .disabled(sending)
        .opacity(sending ? 0.7 : 1)
    }

    /// "Planning agent · Tide clock is stuck on its terminal", with a spinner while an answer is going in.
    private var asker: some View {
        HStack(spacing: 8) {
            Image(systemName: "terminal").font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.warning)
                .accessibilityHidden(true)
            Text("\(prompt.agent ?? "An agent") is stuck on its terminal")
                .font(Theme.font(12.5, .medium)).foregroundStyle(Theme.warning)
                .lineLimit(2)
            Spacer(minLength: 4)
            if sending { Spinner(size: 11, color: Theme.text) }
        }
    }

    private var careful: some View {
        Label("Careful: \(prompt.reason ?? "this may not be undoable"). Nothing is picked for you.", systemImage: "exclamationmark.triangle.fill")
            .font(Theme.font(12, .medium)).foregroundStyle(Theme.warning)
            .fixedSize(horizontal: false, vertical: true)
    }

    private func monoBox(_ text: String, lines: Int) -> some View {
        Text(text).font(Theme.mono(12)).foregroundStyle(Theme.textStrong).textSelection(.enabled)
            .lineLimit(snapshot ? lines : lines * 2)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 10).padding(.vertical, 8)
            .frame(maxWidth: .infinity, alignment: .leading)
            // On the paper card the screen is a tinted well, so it still reads as a box.
            .background(RoundedRectangle(cornerRadius: Theme.radiusLg).fill(Theme.ink1))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusLg).strokeBorder(Theme.line))
    }

    private var replyRow: some View {
        HStack(spacing: 8) {
            if snapshot {
                Text(typed.isEmpty ? "Type a reply…" : typed).font(Theme.font(13))
                    .foregroundStyle(typed.isEmpty ? Theme.textFaint : Theme.textStrong)
                    .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                TextField("Type a reply…", text: $typed)
                    .textFieldStyle(.plain).font(Theme.font(13)).foregroundStyle(Theme.textStrong)
                    .onSubmit(sendReply)
            }
            Button("Send", action: sendReply)
                // Aqua: sending the reply answers the card, so it is the aqua capsule.
                .buttonStyle(QuietButtonStyle(fill: Theme.field, foreground: Theme.onField, size: 12, horizontal: 14, radius: 99))
                .disabled(typed.trimmingCharacters(in: .whitespaces).isEmpty)
        }
        .padding(.leading, 14).padding(.trailing, 6).padding(.vertical, 6)
        .background(Capsule().strokeBorder(Theme.line))
    }

    private func sendReply() {
        let t = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return }
        answer(ScreenPromptAnswer(text: t))
    }

    private func answer(_ a: ScreenPromptAnswer) {
        guard !sending else { return }
        sending = true
        problem = nil
        Task {
            problem = await store.answerScreenPrompt(item, a)
            if problem == nil { typed = "" }
            sending = false
        }
    }
}
