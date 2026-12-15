import AppKit
import SwiftUI

/// `--render-streaming <dir>`: a reply that is still arriving and the agent's live tool steps, off screen with
/// `ImageRenderer`, then exits. No server, no window. Fixtures only.
/// - `streaming-mac-before.png` / `streaming-mac-after.png`: the Mac chat's tail (live work block, then the growing reply).
/// - `streaming-phone-before.png` / `streaming-phone-after.png`: the iPhone chat's tail (the phone showed no tool steps).
/// - `streaming-phone-break.png`: worst cases: a long unbreakable hint, 40 steps, a failure, an empty hint.
/// - `streaming-reasoning.png`: a "Thinking…" fold at one line, then far past its limit (long prose, one unbroken token, CJK
///   lines), each as tall as the next, and the same prose whole and closed. `-phone`: the same at the iPhone's width.
@MainActor
enum StreamingSnapshot {
    static let partial = "Here's what I found in the build for orbit-web.\n\n1. The `lint` job fails on a stale import in `src/routes/home.ts`; it was rem"

    static let reasoningText = "The build failed on lint. Check the log for the failing job, then find the import that was removed upstream."

    static func steps(running: Bool) -> [ToolCall] {
        [
            ToolCall(name: "mcp__shephrd__hierarchy", hint: nil, state: .ok),
            ToolCall(name: "Bash", hint: "gh run view --log-failed", state: .ok, detail: .shell(command: "gh run view --log-failed", description: nil, output: nil)),
            ToolCall(name: "mcp__shephrd__spawn_session", hint: "fix stale import", state: running ? .pending : .ok),
        ]
    }

    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        var ok = true
        // First: on some Macs the spinner in `ToolStepsRow` traps under `ImageRenderer`, which ends the run at the phone sheets.
        ok = write(reasoning(), width: 640, to: url.appendingPathComponent("streaming-reasoning.png")) && ok
        ok = write(reasoning(), width: 390, to: url.appendingPathComponent("streaming-reasoning-phone.png")) && ok
        ok = write(mac(live: false), width: 640, to: url.appendingPathComponent("streaming-mac-before.png")) && ok
        ok = write(mac(live: true), width: 640, to: url.appendingPathComponent("streaming-mac-after.png")) && ok
        ok = write(phone(live: false), width: 390, to: url.appendingPathComponent("streaming-phone-before.png")) && ok
        ok = write(phone(live: true), width: 390, to: url.appendingPathComponent("streaming-phone-after.png")) && ok
        ok = write(worst(), width: 390, to: url.appendingPathComponent("streaming-phone-break.png")) && ok
        exit(ok ? 0 : 1)
    }

    private static func mac(live: Bool) -> some View {
        let now = Date().timeIntervalSince1970 * 1000
        return VStack(alignment: .leading, spacing: 12) {
            if live { ReasoningFold(text: reasoningText, streaming: false) }
            WorkBlockView(block: WorkBlock(id: "w", steps: steps(running: true), start: now, end: now), live: false, defaultOpen: false)
            MediaText(text: partial, workspaceId: nil)
            if live { StreamingCaret() }
        }
    }

    /// Before, the phone dropped the tool turn: only the prose showed.
    private static func phone(live: Bool) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            if live { ReasoningFold(text: reasoningText, streaming: false) }
            if live { ToolStepsRow(tools: steps(running: true)) }
            MediaText(text: partial, workspaceId: nil)
            if live { StreamingCaret() }
        }
    }

    private static func worst() -> some View {
        var many = (1...40).map { ToolCall(name: "Bash", hint: "step \($0)", state: .ok) }
        many.append(ToolCall(name: "mcp__shephrd__run_command", hint: String(repeating: "x", count: 300), state: .error))
        many.append(ToolCall(name: "tool", hint: "", state: .ok))
        return VStack(alignment: .leading, spacing: 18) {
            ReasoningFold(text: "Let me check the build log first", streaming: true)
            ToolStepsRow(tools: many, startsOpen: true)
            ToolStepsRow(tools: [ToolCall(name: "Bash", hint: "日本語のテキスト 🚀 " + String(repeating: "あ", count: 80), state: .pending)])
            ToolStepsRow(tools: [ToolCall(name: "Bash", hint: nil, state: nil)])
            ReasoningFold(text: String(repeating: "unbroken_reasoning_token_", count: 12) + "\n日本語 🚀", streaming: false)
        }
    }

    static let longReasoning = (1...400).map { "Step \($0): \(reasoningText)" }.joined(separator: "\n") + "\nNEWEST LINE"

    private static func reasoning() -> some View {
        VStack(alignment: .leading, spacing: 18) {
            ReasoningFold(text: "Let me check the build log first", streaming: true)
            ReasoningFold(text: longReasoning, streaming: true)
            ReasoningFold(text: String(repeating: "unbroken_reasoning_token_", count: 2000) + "NEWEST", streaming: true)
            ReasoningFold(text: String(repeating: "日本語のテキスト 🚀\n", count: 400) + "最新", streaming: true)
            ReasoningFold(text: longReasoning, streaming: false)
        }
    }

    private static func write(_ content: some View, width: CGFloat, to file: URL) -> Bool {
        let view = content
            .padding(20)
            .frame(width: width, alignment: .leading)
            .background(Theme.canvas)
            .environment(AppStore(demo: true))
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, ChatRenderAppearance.scheme)
        let r = ImageRenderer(content: view)
        r.scale = 2
        guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else {
            FileHandle.standardError.write(Data("render-streaming: could not render \(file.lastPathComponent)\n".utf8))
            return false
        }
        do { try png.write(to: file) } catch { return false }
        print("wrote \(file.path)")
        return true
    }
}
