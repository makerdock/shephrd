import Foundation

/// Syntax colours for a shell command, per colour scheme (Foundation only, shared with the iPhone app). Hex so the contrast can be tested (`ShellSyntaxTests`):
/// every kind but comments and the prompt reads at 4.5:1 or better on the chat's page colour.
enum ShellPalette {
    static func hex(_ kind: ShellTokenKind, dark: Bool) -> UInt32 {
        if dark {
            switch kind {
            case .space, .plain: return 0xECECEE  // Theme.textStrong
            case .command: return 0x7CB7FF
            case .subcommand: return 0xB69CFF
            case .flag: return 0xF2B866
            case .string: return 0x8EDCA1
            case .op: return 0xF28BA8
            case .path: return 0x6FD6D0
            case .variable: return 0xE8E08A
            case .comment: return 0x7C7C82
            }
        }
        switch kind {
        case .space, .plain: return 0x1D1D1F
        case .command: return 0x0B57D0
        case .subcommand: return 0x6B3FD1
        case .flag: return 0xA85A00
        case .string: return 0x1B7F3B
        case .op: return 0xC2185B
        case .path: return 0x007A7A
        case .variable: return 0x7A6A00
        case .comment: return 0x7A7A80
        }
    }

    /// The `$` prompt, dimmed.
    static func promptHex(dark: Bool) -> UInt32 { dark ? 0x7C7C82 : 0x7A7A80 }

}
