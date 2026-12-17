import AppKit
import SwiftUI

// A chat message in one TextKit view, so selection, copy and the chips share a single layout. Each chip is a text
// attachment that draws itself (`ChipCell`: rounded, 1 px border, subtle fill, status dot or PR glyph, hover state),
// never wraps inside, opens its link on click, and copies as its label. SwiftUI's `textSelection` skips custom
// `TextRenderer`s, which is why the live app uses this and only off-screen renders use `ChipTextRenderer`.

/// One chip as an attachment character. `label` is what copy puts on the pasteboard.
final class ChipAttachment: NSTextAttachment {
    let chip: ChatChip
    let chipCell: ChipCell
    var label: String { chip.label }

    init(chip: ChatChip, size: CGFloat, onInk: Bool = false) {
        self.chip = chip
        self.chipCell = ChipCell(chip: chip, size: size, onInk: onInk)
        super.init(data: nil, ofType: nil)
        attachmentCell = chipCell
    }

    required init?(coder: NSCoder) { fatalError("not coded") }
}

final class ChipCell: NSTextAttachmentCell {
    let chip: ChatChip
    let chipFont: NSFont
    var hovered = false
    /// The chip sits in your own bubble (ink, Aqua redesign): it is drawn as a paper chip, since the translucent ink
    /// fills would vanish on the bubble.
    let onInk: Bool

    static let leading: CGFloat = 18
    static let trailing: CGFloat = 7

    init(chip: ChatChip, size: CGFloat, onInk: Bool = false) {
        self.chip = chip
        self.onInk = onInk
        self.chipFont = .systemFont(ofSize: size - 1.5, weight: .medium)
        super.init(textCell: "")
    }

    required init(coder: NSCoder) { fatalError("not coded") }

    private var labelString: NSAttributedString {
        NSAttributedString(string: chip.label, attributes: [.font: chipFont, .foregroundColor: NSColor(Theme.textStrong)])
    }

    override func cellSize() -> NSSize {
        NSSize(width: ceil(Self.leading + labelString.size().width + Self.trailing), height: ceil(chipFont.ascender - chipFont.descender + 5))
    }

    /// Centres the chip on the text's x-height rather than sitting it on the baseline.
    override func cellBaselineOffset() -> NSPoint {
        NSPoint(x: 0, y: chipFont.descender - 2.5)
    }

    override func draw(withFrame cellFrame: NSRect, in controlView: NSView?) {
        let r = cellFrame.insetBy(dx: 1, dy: 0.5)
        let shape = NSBezierPath(roundedRect: r, xRadius: Theme.radiusSm, yRadius: Theme.radiusSm)
        NSColor(onInk ? (hovered ? Theme.raised : Theme.page) : (hovered ? Theme.ink4 : Theme.ink2)).setFill()
        shape.fill()
        NSColor(onInk ? Theme.page : (hovered ? Theme.ink5 : Theme.line)).setStroke()
        shape.lineWidth = 1
        shape.stroke()

        let mid = r.midY
        let x = r.minX + 7
        switch chip.style {
        case .session(let mark):
            let dot = NSRect(x: x, y: mid - 3, width: 6, height: 6)
            let color = NSColor(ChipPalette.color(mark))
            switch mark {
            case .draft?, .handedOff?:
                let p = NSBezierPath(ovalIn: dot.insetBy(dx: 0.6, dy: 0.6))
                p.lineWidth = 1.2
                color.setStroke()
                p.stroke()
            default:
                color.setFill()
                NSBezierPath(ovalIn: dot).fill()
            }
        case .pr(let state):
            let config = NSImage.SymbolConfiguration(pointSize: 9, weight: .semibold)
                .applying(.init(paletteColors: [NSColor(ChipPalette.color(state))]))
            if let img = NSImage(systemSymbolName: state.symbol, accessibilityDescription: nil)?.withSymbolConfiguration(config) {
                let s = img.size
                img.draw(in: NSRect(x: x + 3 - s.width / 2, y: mid - s.height / 2, width: s.width, height: s.height))
            }
        case .artifact:
            let config = NSImage.SymbolConfiguration(pointSize: 9, weight: .semibold)
                .applying(.init(paletteColors: [NSColor(Theme.accent)]))
            if let img = NSImage(systemSymbolName: ArtifactGlyph.symbol, accessibilityDescription: nil)?.withSymbolConfiguration(config) {
                let s = img.size
                img.draw(in: NSRect(x: x + 3 - s.width / 2, y: mid - s.height / 2, width: s.width, height: s.height))
            }
        }
        let label = labelString
        let h = label.size().height
        label.draw(at: NSPoint(x: r.minX + Self.leading - 1, y: mid - h / 2))
    }
}

/// The NSTextView: read-only, selectable, transparent; chips hover, click and copy as text.
final class ChatNSTextView: NSTextView {
    var onOpen: (URL) -> Void = { _ in }
    var popoverContent: ((String) -> AnyView)?
    /// Reply on the message (ReplyViews.swift): added to the top of the right-click menu when set.
    var onReply: (() -> Void)?
    private var hoveredCell: ChipCell?
    private var hoveredRange = NSRange(location: NSNotFound, length: 0)
    private var popover: NSPopover?
    private var popoverWork: DispatchWorkItem?
    private var tracking: NSTrackingArea?

    /// The chip under a point (view coordinates), with its character range and frame.
    func chip(at point: NSPoint) -> (ChipAttachment, NSRange, NSRect)? {
        guard let lm = layoutManager, let tc = textContainer, let storage = textStorage, storage.length > 0 else { return nil }
        let p = NSPoint(x: point.x - textContainerOrigin.x, y: point.y - textContainerOrigin.y)
        let glyph = lm.glyphIndex(for: p, in: tc, fractionOfDistanceThroughGlyph: nil)
        let rect = lm.boundingRect(forGlyphRange: NSRange(location: glyph, length: 1), in: tc)
        guard rect.contains(p) else { return nil }
        let char = lm.characterIndexForGlyph(at: glyph)
        guard char < storage.length, let a = storage.attribute(.attachment, at: char, effectiveRange: nil) as? ChipAttachment else { return nil }
        return (a, NSRange(location: char, length: 1), rect.offsetBy(dx: textContainerOrigin.x, dy: textContainerOrigin.y))
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let tracking { removeTrackingArea(tracking) }
        let t = NSTrackingArea(rect: bounds, options: [.mouseMoved, .mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self)
        addTrackingArea(t)
        tracking = t
    }

    override func mouseMoved(with event: NSEvent) {
        let p = convert(event.locationInWindow, from: nil)
        let hit = chip(at: p)
        setHover(hit)
        if hit != nil { NSCursor.pointingHand.set() } else { super.mouseMoved(with: event) }
    }

    override func mouseExited(with event: NSEvent) {
        super.mouseExited(with: event)
        setHover(nil)
    }

    private func setHover(_ hit: (ChipAttachment, NSRange, NSRect)?) {
        guard hit?.0.chipCell !== hoveredCell else { return }
        hoveredCell?.hovered = false
        if hoveredRange.location != NSNotFound { layoutManager?.invalidateDisplay(forCharacterRange: hoveredRange) }
        hoveredCell = hit?.0.chipCell
        hoveredRange = hit?.1 ?? NSRange(location: NSNotFound, length: 0)
        hoveredCell?.hovered = true
        if let r = hit?.1 { layoutManager?.invalidateDisplay(forCharacterRange: r) }

        popoverWork?.cancel()
        popover?.close()
        popover = nil
        // A PR chip hovered for a moment shows the PR's details (the same model as the PR card).
        if let (a, _, rect) = hit, let url = a.chip.prURL, let content = popoverContent {
            let work = DispatchWorkItem { [weak self] in
                guard let self, self.hoveredCell === a.chipCell else { return }
                let pop = NSPopover()
                pop.behavior = .semitransient
                pop.animates = false
                let host = NSHostingController(rootView: content(url))
                host.sizingOptions = .preferredContentSize
                pop.contentViewController = host
                pop.show(relativeTo: rect, of: self, preferredEdge: .maxY)
                self.popover = pop
            }
            popoverWork = work
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.45, execute: work)
        }
    }

    override func mouseDown(with event: NSEvent) {
        let p = convert(event.locationInWindow, from: nil)
        if let (a, _, _) = chip(at: p), event.clickCount == 1 {
            popoverWork?.cancel()
            popover?.close()
            onOpen(a.chip.url)
            return
        }
        super.mouseDown(with: event)
    }


    override func resetCursorRects() {
        super.resetCursorRects()
        guard let lm = layoutManager, let tc = textContainer, let storage = textStorage else { return }
        storage.enumerateAttribute(.attachment, in: NSRange(location: 0, length: storage.length)) { value, range, _ in
            guard value is ChipAttachment else { return }
            let g = lm.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
            let r = lm.boundingRect(forGlyphRange: g, in: tc).offsetBy(dx: textContainerOrigin.x, dy: textContainerOrigin.y)
            addCursorRect(r, cursor: .pointingHand)
        }
    }

    /// The text view's own menu (Copy, Look Up…) with Reply first, since a SwiftUI context menu can't reach in here.
    override func menu(for event: NSEvent) -> NSMenu? {
        let menu = super.menu(for: event) ?? NSMenu()
        guard onReply != nil else { return menu }
        let item = NSMenuItem(title: "Reply", action: #selector(replyFromMenu), keyEquivalent: "")
        item.target = self
        item.image = NSImage(systemSymbolName: "arrowshape.turn.up.left", accessibilityDescription: nil)
        menu.insertItem(item, at: 0)
        menu.insertItem(.separator(), at: 1)
        return menu
    }

    @objc private func replyFromMenu() { onReply?() }

    /// Copy gives readable text: each chip becomes its label.
    override func copy(_ sender: Any?) {
        guard let storage = textStorage else { return }
        let ranges = selectedRanges.map(\.rangeValue).filter { $0.length > 0 }
        guard !ranges.isEmpty else { return }
        let text = ranges.map { Self.plain(storage.attributedSubstring(from: $0)) }.joined(separator: "\n")
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
    }

    /// The text with every chip replaced by its label and no-break spaces made plain.
    static func plain(_ s: NSAttributedString) -> String {
        let out = NSMutableString(string: s.string)
        var replacements: [(NSRange, String)] = []
        s.enumerateAttribute(.attachment, in: NSRange(location: 0, length: s.length)) { value, range, _ in
            if let a = value as? ChipAttachment { replacements.append((range, a.label)) }
        }
        for (r, label) in replacements.reversed() { out.replaceCharacters(in: r, with: label) }
        return (out as String).replacingOccurrences(of: "\u{00A0}", with: " ")
    }
}

/// SwiftUI wrapper: builds the attributed text from `ChatSegment`s and sizes itself to the proposed width.
struct ChatTextView: NSViewRepresentable {
    var segments: [ChatSegment]
    var size: CGFloat
    var color: Color
    var lineSpacing: CGFloat = 5
    var popoverContent: ((String) -> AnyView)?
    /// Your own bubble (ink fill): links take the text's colour, underlined, and chips are paper (`ChipCell.onInk`).
    var onInk = false
    @Environment(\.openURL) private var openURL
    @Environment(\.replyAction) private var replyAction

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeNSView(context: Context) -> ChatNSTextView {
        let v = ChatNSTextView(usingTextLayoutManager: false)
        v.isEditable = false
        v.isSelectable = true
        v.drawsBackground = false
        v.isRichText = true
        v.textContainerInset = .zero
        v.textContainer?.lineFragmentPadding = 0
        v.textContainer?.widthTracksTextView = true
        v.isVerticallyResizable = false
        v.isHorizontallyResizable = false
        v.delegate = context.coordinator
        v.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        return v
    }

    func updateNSView(_ v: ChatNSTextView, context: Context) {
        v.onOpen = { url in openURL(url) }
        context.coordinator.onOpen = v.onOpen
        v.popoverContent = popoverContent
        v.onReply = replyAction
        v.linkTextAttributes = onInk
            ? [.foregroundColor: NSColor(color), .underlineStyle: NSUnderlineStyle.single.rawValue, .cursor: NSCursor.pointingHand]
            : [.foregroundColor: NSColor(Theme.accent), .cursor: NSCursor.pointingHand]
        // Compared by what the text is made from: a chip's attachment is a new object in every build, so two builds of the
        // same text were never equal, and a hover or a chip's status anywhere cleared what you had selected here.
        let source = Source(segments: segments, size: size, color: color, lineSpacing: lineSpacing, onInk: onInk)
        if context.coordinator.source != source {
            context.coordinator.source = source
            // `last` is always the newest string (sizing reads it); the live storage catches up at most once per frame.
            context.coordinator.last = attributed
            context.coordinator.scheduleApply(to: v)
        }
    }

    /// Everything `attributed` is built from.
    struct Source: Equatable {
        var segments: [ChatSegment]
        var size: CGFloat
        var color: Color
        var lineSpacing: CGFloat
        var onInk: Bool
    }

    /// Whether a selection still covers the same words: the text up to its end is unchanged (a reply growing at its end).
    nonisolated static func keepsSelection(_ ranges: [NSRange], from old: String, to new: String) -> Bool {
        let end = ranges.filter { $0.length > 0 }.map(NSMaxRange).max() ?? 0
        let a = old as NSString, b = new as NSString
        guard end > 0, end <= a.length, end <= b.length else { return false }
        return a.substring(to: end) == b.substring(to: end)
    }

    /// Where `new` continues `old`: the range of `new` past `old`, when `old` is a prefix of `new` with every
    /// character and attribute in that prefix unchanged (so only the tail needs inserting). Nil when it is not a pure
    /// append (an earlier run changed, the text shrank or was rewritten) or `old` is empty: replace the whole text.
    /// Attachments compare by identity, so a string with chips rebuilt from segments never counts as extended.
    static func appendedRange(from old: NSAttributedString, to new: NSAttributedString) -> NSRange? {
        guard old.length > 0, new.length > old.length else { return nil }
        let head = new.attributedSubstring(from: NSRange(location: 0, length: old.length))
        guard head.isEqual(to: old) else { return nil }
        return NSRange(location: old.length, length: new.length - old.length)
    }

    /// Measured on a scratch TextKit stack, so a sizing pass (SwiftUI asks with several widths) never changes the
    /// live view's container, which tracks the frame SwiftUI finally gives it.
    func sizeThatFits(_ proposal: ProposedViewSize, nsView v: ChatNSTextView, context: Context) -> CGSize? {
        let s = context.coordinator.last ?? attributed
        let width = max(1, proposal.width ?? 620)
        let used = context.coordinator.measure(s, width: width)
        // Hug the text like `Text` does (short messages keep a tight bubble); +1 keeps rounding from re-wrapping it.
        return CGSize(width: min(width, ceil(used.width) + 1), height: ceil(used.height))
    }

    final class Coordinator: NSObject, NSTextViewDelegate {
        /// The newest string SwiftUI asked for (what `sizeThatFits` measures).
        var last: NSAttributedString?
        var source: Source?
        /// What the live text storage was last given: the baseline an append is checked against.
        private var applied: NSAttributedString?
        private weak var view: ChatNSTextView?
        private var lastApply: CFAbsoluteTime = 0
        private var flushScheduled = false
        /// One edit per display frame (60 Hz); streamed tokens arrive faster than that.
        static let frame: CFTimeInterval = 1.0 / 60.0
        var onOpen: (URL) -> Void = { _ in }
        private var cache: [CGFloat: CGSize] = [:]
        private var cacheFor: NSAttributedString?

        /// Puts `last` into the view now if a frame has passed since the previous edit (or nothing was shown yet), else
        /// once the frame is up. The deferred pass reads `last` then, so a burst ends on the exact final text.
        func scheduleApply(to v: ChatNSTextView) {
            view = v
            let wait = Self.frame - (CFAbsoluteTimeGetCurrent() - lastApply)
            if applied == nil || wait <= 0 {
                flush()
            } else if !flushScheduled {
                flushScheduled = true
                DispatchQueue.main.asyncAfter(deadline: .now() + wait) { [weak self] in
                    self?.flushScheduled = false
                    self?.flush()
                }
            }
        }

        private func flush() {
            guard let v = view, let new = last, let storage = v.textStorage else { return }
            if let applied, applied.isEqual(to: new) { return }
            lastApply = CFAbsoluteTimeGetCurrent()
            if let old = applied, let tail = ChatTextView.appendedRange(from: old, to: new) {
                // A pure append: insert the tail only, so the rest keeps its layout and the selection stays put.
                storage.beginEditing()
                storage.replaceCharacters(in: NSRange(location: storage.length, length: 0), with: new.attributedSubstring(from: tail))
                storage.endEditing()
            } else {
                let selected = v.selectedRanges
                let kept = ChatTextView.keepsSelection(selected.map(\.rangeValue), from: applied?.string ?? "", to: new.string)
                storage.setAttributedString(new)
                if kept { v.selectedRanges = selected }
            }
            applied = new
            v.window?.invalidateCursorRects(for: v)
        }

        func measure(_ s: NSAttributedString, width: CGFloat) -> CGSize {
            if cacheFor !== s { cache = [:]; cacheFor = s }
            if let hit = cache[width] { return hit }
            let storage = NSTextStorage(attributedString: s)
            let lm = NSLayoutManager()
            let tc = NSTextContainer(size: NSSize(width: width, height: .greatestFiniteMagnitude))
            tc.lineFragmentPadding = 0
            lm.addTextContainer(tc)
            storage.addLayoutManager(lm)
            lm.ensureLayout(for: tc)
            let size = lm.usedRect(for: tc).size
            cache[width] = size
            return size
        }

        func textView(_ textView: NSTextView, clickedOnLink link: Any, at charIndex: Int) -> Bool {
            if let u = link as? URL { onOpen(u); return true }
            if let s = link as? String, let u = URL(string: s) { onOpen(u); return true }
            return false
        }
    }

    // MARK: Building the text

    private var attributed: NSAttributedString {
        let para = NSMutableParagraphStyle()
        para.lineSpacing = lineSpacing
        let base: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: size), .foregroundColor: NSColor(color), .paragraphStyle: para]
        let out = NSMutableAttributedString()
        for s in segments {
            switch s {
            case .text(let a):
                for run in a.runs {
                    var attrs = base
                    let intent = run.inlinePresentationIntent ?? []
                    attrs[.font] = font(intent)
                    if intent.contains(.strikethrough) { attrs[.strikethroughStyle] = NSUnderlineStyle.single.rawValue }
                    if let link = run.link { attrs[.link] = link }
                    out.append(NSAttributedString(string: String(a[run.range].characters), attributes: attrs))
                }
            case .chip(let c):
                var attrs = base
                attrs[.attachment] = ChipAttachment(chip: c, size: size, onInk: onInk)
                out.append(NSAttributedString(string: "\u{FFFC}", attributes: attrs))
            }
        }
        return out
    }

    private func font(_ intent: InlinePresentationIntent) -> NSFont {
        if intent.contains(.code) {
            return NSFont(name: "JetBrains Mono", size: size - 1) ?? .monospacedSystemFont(ofSize: size - 1, weight: .regular)
        }
        var f = NSFont.systemFont(ofSize: size, weight: intent.contains(.stronglyEmphasized) ? .semibold : .regular)
        if intent.contains(.emphasized) { f = NSFontManager.shared.convert(f, toHaveTrait: .italicFontMask) }
        return f
    }
}

/// A PR chip's popover: the same `PRDetail` as the card, kept live from the store.
struct PRPopoverContent: View {
    @Environment(AppStore.self) private var store
    var url: String

    var body: some View {
        PRDetail(pr: store.prSummary(url: url))
            .padding(14)
            .frame(width: 380)
            .task { await store.refreshPRs([url]) }
    }
}
