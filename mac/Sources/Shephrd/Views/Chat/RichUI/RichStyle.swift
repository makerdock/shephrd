import AppKit
import SwiftUI

// Shared pieces for the rich agent UI renderers (RichUI/*.swift): tone colours, cell value parsing, text measuring,
// copy helpers, and the horizontal scroller that stays renderable off screen.

extension UiTone {
    /// The signal colour for a tone. Neutral is the body text colour.
    var color: Color {
        switch self {
        case .neutral: return Theme.text
        case .info: return Theme.textStrong
        case .success: return Theme.ok
        case .warning: return Theme.warning
        case .error: return Theme.destructive
        }
    }

    var symbol: String {
        switch self {
        case .neutral: return "text.bubble"
        case .info: return "info.circle.fill"
        case .success: return "checkmark.circle.fill"
        case .warning: return "exclamationmark.triangle.fill"
        case .error: return "xmark.octagon.fill"
        }
    }

    var label: String { rawValue.capitalized }
}

/// Reading cell values the way agents actually write them (postgres `t`/`f`, `'{a,b}'` arrays, …).
enum RichCell {
    /// true/false from a bool, `t`/`f`, `true`/`false`, `yes`/`no`, `1`/`0`; nil when it isn't one.
    static func bool(_ c: UiCell) -> Bool? {
        switch c {
        case .bool(let b): return b
        case .number(let n): return n == 1 ? true : (n == 0 ? false : nil)
        case .string(let s):
            switch s.trimmingCharacters(in: .whitespaces).lowercased() {
            case "t", "true", "yes", "y", "1": return true
            case "f", "false", "no", "n", "0": return false
            default: return nil
            }
        case .null, .tags: return nil
        }
    }

    /// Chips from a string list or a postgres-style `{a,b}` string (`{}` is an empty list); nil for anything else.
    static func tags(_ c: UiCell) -> [String]? {
        switch c {
        case .tags(let a): return a
        case .string(let s):
            let t = s.trimmingCharacters(in: .whitespaces)
            guard t.hasPrefix("{"), t.hasSuffix("}") else { return nil }
            return t.dropFirst().dropLast().split(separator: ",")
                .map { $0.trimmingCharacters(in: .whitespaces).trimmingCharacters(in: CharacterSet(charactersIn: "\"")) }
                .filter { !$0.isEmpty }
        default: return nil
        }
    }

    /// `fd5409e8-7c1b-…-1b3c5e7a9f10` → `fd5409e8…9f10`. Short values are kept whole.
    static func middleTruncated(_ s: String, head: Int = 8, tail: Int = 4) -> String {
        guard s.count > head + tail + 2 else { return s }
        return String(s.prefix(head)) + "…" + String(s.suffix(tail))
    }

    /// The colour of a free-form status word in a `status` column.
    static func statusColor(_ s: String) -> Color {
        let v = s.lowercased()
        if let known = UiStatus(rawValue: v) { return RichStatusStyle.color(known) }
        if ["ok", "success", "passed", "pass", "merged", "enabled", "active", "live", "green", "healthy", "up"].contains(v) { return Theme.ok }
        if ["failed", "fail", "failure", "down", "red", "broken", "closed", "disabled"].contains(v) { return Theme.destructive }
        if ["queued", "waiting", "blocked", "stale", "yellow", "degraded", "draft"].contains(v) { return Theme.warning }
        // Aqua redesign: "in flight" is ink; the accent is kept for what waits on you.
        if ["open", "in progress", "in-progress", "working", "review"].contains(v) { return Theme.textStrong }
        return Theme.textFaint
    }
}

/// Text widths for laying out table columns without a Grid, so a table measures the same everywhere (in the lane,
/// inside a horizontal scroller, and in `ImageRenderer`).
enum RichMeasure {
    static func width(_ s: String, size: CGFloat, mono: Bool = false, weight: NSFont.Weight = .regular) -> CGFloat {
        let font: NSFont = mono
            ? (NSFont(name: "JetBrains Mono", size: size) ?? .monospacedSystemFont(ofSize: size, weight: weight))
            : .systemFont(ofSize: size, weight: weight)
        let longest = s.split(separator: "\n", omittingEmptySubsequences: false).map(String.init).max { $0.count < $1.count } ?? s
        return ceil((longest as NSString).size(withAttributes: [.font: font]).width)
    }
}

enum RichClipboard {
    static func copy(_ s: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(s, forType: .string)
    }
}

/// A small "Copy" button that turns into "✓ Copied" for a moment.
struct RichCopyButton: View {
    var label = "Copy"
    var text: () -> String
    @State private var copied = false

    var body: some View {
        Button {
            RichClipboard.copy(text())
            copied = true
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { copied = false }
        } label: {
            HStack(spacing: 4) {
                Image(systemName: copied ? "checkmark" : "doc.on.doc").font(.system(size: 10, weight: .medium))
                Text(copied ? "Copied" : label).font(Theme.font(11.5, .medium))
            }
            .foregroundStyle(copied ? Theme.ok : Theme.text)
            .contentTransition(.opacity)
            .padding(.horizontal, 7).padding(.vertical, 3)
            .overlay(Capsule().strokeBorder(Theme.line))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help("Copy to the clipboard")
    }
}

/// Scrolls its content horizontally in the app. Off screen (`renderingSnapshot`) it clips instead, because
/// `ImageRenderer` can't draw an `NSScrollView`.
struct RichHScroll<Content: View>: View {
    @Environment(\.renderingSnapshot) private var snapshot
    @Environment(\.chatStyle) private var chatStyle
    @ViewBuilder var content: Content

    /// The compact side chat: the content fades out at the trailing edge, so a table cut by the narrow panel reads as
    /// "scrolls on" rather than broken. The regular chat is unchanged.
    static var fadeWidth: CGFloat { 28 }

    var body: some View {
        if chatStyle == .compact {
            scroller.mask {
                HStack(spacing: 0) {
                    Color.black
                    LinearGradient(colors: [.black, .black.opacity(0)], startPoint: .leading, endPoint: .trailing)
                        .frame(width: Self.fadeWidth)
                }
            }
        } else {
            scroller
        }
    }

    @ViewBuilder private var scroller: some View {
        if snapshot {
            // `minWidth: 0`: the frame takes the width it is offered, not the content's, so a table wider than the lane is
            // clipped at the lane's edge instead of widening the whole transcript (it did in the 380 pt side chat).
            content.fixedSize(horizontal: true, vertical: false)
                .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
                .clipped()
        } else {
            ScrollView(.horizontal, showsIndicators: true) { content }
        }
    }
}

/// The rounded box every rich block sits in.
struct RichBox: ViewModifier {
    /// Aqua redesign: paper with a hairline at radius 18 (`Theme.radiusCard`); it was a faint grey fill at radius 10.
    var fill: Color = Theme.page
    var stroke: Color = Theme.line

    func body(content: Content) -> some View {
        content
            .background(RoundedRectangle(cornerRadius: Theme.radiusCard).fill(fill))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusCard).strokeBorder(stroke, lineWidth: 1))
            .clipShape(RoundedRectangle(cornerRadius: Theme.radiusCard))
    }
}

extension View {
    func richBox(fill: Color = Theme.page, stroke: Color = Theme.line) -> some View { modifier(RichBox(fill: fill, stroke: stroke)) }
}

/// A block title: 13 pt semibold, with an optional trailing accessory (copy menu, legend).
struct RichHeader<Trailing: View>: View {
    var title: String?
    var subtitle: String? = nil
    @ViewBuilder var trailing: Trailing

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                if let title, !title.isEmpty {
                    Text(title).font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
                }
                if let subtitle, !subtitle.isEmpty {
                    Text(subtitle).font(Theme.font(12)).foregroundStyle(Theme.text)
                }
            }
            Spacer(minLength: 8)
            trailing
        }
    }
}

extension RichHeader where Trailing == EmptyView {
    init(title: String?, subtitle: String? = nil) { self.init(title: title, subtitle: subtitle) { EmptyView() } }
}
