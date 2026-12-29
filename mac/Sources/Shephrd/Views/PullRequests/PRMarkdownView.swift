import AppKit
import SwiftUI

/// A GitHub comment, drawn from `PRMarkdown.parse` (so nothing in it is raw HTML): paragraphs, headings, lists, quotes,
/// code, tables (scroll sideways), `<details>` as a collapsible block, and `https` images. A very long one is cut
/// short with a fade and "Show more" so a bot's report doesn't push the conversation off the screen.
struct PRMarkdownView: View {
    let blocks: [PRMdBlock]
    private let long: Bool
    @State private var expanded = false

    static let collapsedHeight: CGFloat = 360

    init(text: String) {
        let b = PRMarkdown.parse(text)
        blocks = b
        long = text.count > 2_500 || b.count > 24
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            PRMdBlocks(blocks: blocks, depth: 0)
                .frame(maxHeight: long && !expanded ? Self.collapsedHeight : nil, alignment: .top)
                .clipped()
                .mask(alignment: .top) {
                    if long && !expanded {
                        LinearGradient(stops: [.init(color: .black, location: 0.78), .init(color: .clear, location: 1)], startPoint: .top, endPoint: .bottom)
                    } else {
                        Color.black
                    }
                }
            if long {
                Button(expanded ? "Show less" : "Show more") { expanded.toggle() }
                    .buttonStyle(.plain)
                    .font(Theme.font(12.5, .medium)).foregroundStyle(Theme.accent)
                    .accessibilityHint("Shows the whole comment")
            }
        }
        .motion(Motion.standard, value: expanded)
    }
}

/// A list of blocks; `depth` is how many `<details>` and quotes it sits in.
private struct PRMdBlocks: View {
    let blocks: [PRMdBlock]
    let depth: Int

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
                PRMdBlockView(block: block, depth: depth)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct PRMdBlockView: View {
    let block: PRMdBlock
    let depth: Int

    var body: some View {
        switch block {
        case .heading(let level, let s):
            PRMdInlineText(s, line: level <= 1 ? 22 : 18)
                .font(Theme.font(level <= 1 ? 20 : level == 2 ? 16 : 14, .semibold)).foregroundStyle(Theme.textStrong)
                .padding(.top, level <= 2 ? 6 : 2)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
        case .paragraph(let s):
            PRMdInlineText(s, line: 16)
                .font(Theme.font(13.5)).foregroundStyle(Theme.textStrong).lineSpacing(3).tint(Theme.accent)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .textSelection(.enabled)
        case .code(let s):
            ScrollView(.horizontal, showsIndicators: false) {
                Text(s).font(Theme.mono(12)).foregroundStyle(Theme.textStrong).textSelection(.enabled)
                    .fixedSize(horizontal: true, vertical: true)
                    .padding(10)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: Theme.radiusSm).fill(Theme.ink2))
        case .list(let items):
            VStack(alignment: .leading, spacing: 4) {
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(item.marker).font(Theme.font(13.5)).foregroundStyle(Theme.textFaint)
                            .frame(minWidth: 14, alignment: .trailing)
                        PRMdInlineText(item.text, line: 16)
                            .font(Theme.font(13.5)).foregroundStyle(Theme.textStrong).tint(Theme.accent)
                            .fixedSize(horizontal: false, vertical: true)
                            .textSelection(.enabled)
                    }
                    .padding(.leading, CGFloat(item.level) * 16)
                }
            }
        case .quote(let inner):
            HStack(alignment: .top, spacing: 10) {
                Rectangle().fill(Theme.line).frame(width: 3)
                PRMdBlocks(blocks: inner, depth: depth + 1).foregroundStyle(Theme.text)
            }
            .fixedSize(horizontal: false, vertical: true)
        case .table(let header, let rows):
            PRMdTable(header: header, rows: rows)
        case .details(let summary, let body):
            PRMdDetails(summary: summary, content: body, depth: depth)
        case .image(let alt, let url):
            PRMdBlockImage(alt: alt, url: url)
        case .linkedImage(let alt, let url, let href):
            Link(destination: href) { PRMdBlockImage(alt: alt, url: url) }
                .buttonStyle(.plain)
                .help(alt.isEmpty ? href.absoluteString : alt)
        case .rule:
            Rectangle().fill(Theme.line).frame(height: 1)
        }
    }
}

/// A table: columns as wide as their text (up to a limit), the whole table scrolls sideways when it is wider than the card.
private struct PRMdTable: View {
    let header: [String]
    let rows: [[String]]

    var body: some View {
        ScrollView(.horizontal, showsIndicators: true) {
            Grid(alignment: .topLeading, horizontalSpacing: 0, verticalSpacing: 0) {
                GridRow {
                    ForEach(Array(header.enumerated()), id: \.offset) { _, h in cell(h, head: true) }
                }
                ForEach(Array(rows.enumerated()), id: \.offset) { _, r in
                    Rectangle().fill(Theme.line).frame(height: 1).gridCellColumns(max(header.count, 1))
                    GridRow {
                        ForEach(Array(r.enumerated()), id: \.offset) { _, c in cell(c, head: false) }
                    }
                }
            }
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusSm).strokeBorder(Theme.line))
            .clipShape(RoundedRectangle(cornerRadius: Theme.radiusSm))
        }
        .padding(.bottom, 2)
    }

    private func cell(_ s: String, head: Bool) -> some View {
        PRMdInlineText(s, line: 15)
            .font(Theme.font(12.5, head ? .semibold : .regular)).foregroundStyle(Theme.textStrong).tint(Theme.accent)
            .frame(minWidth: 60, maxWidth: 320, alignment: .leading)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 10).padding(.vertical, 6)
            .background(head ? Theme.ink2 : Color.clear)
            .textSelection(.enabled)
    }
}

/// `<details>`: the summary is the button, the body opens under it, indented with a rule. Closed to begin with, like GitHub.
private struct PRMdDetails: View {
    let summary: String
    let content: [PRMdBlock]
    let depth: Int
    @State private var open = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button { open.toggle() } label: {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Image(systemName: "chevron.right").font(.system(size: 10, weight: .semibold))
                        .rotationEffect(.degrees(open ? 90 : 0)).foregroundStyle(Theme.textFaint)
                    PRMdInlineText(summary, line: 16).font(Theme.font(13.5, .medium)).foregroundStyle(Theme.textStrong)
                        .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(open ? "Expanded" : "Collapsed")
            if open {
                HStack(alignment: .top, spacing: 10) {
                    Rectangle().fill(Theme.line).frame(width: 2)
                    PRMdBlocks(blocks: content, depth: depth + 1)
                }
                .padding(.leading, 4)
                .fixedSize(horizontal: false, vertical: true)
            }
        }
        .motion(Motion.quick, value: open)
    }
}

/// A picture that stands alone in a comment (a screenshot): up to 480 × 320 pt, its alt text where it can't load.
private struct PRMdBlockImage: View {
    let alt: String
    let url: URL

    var body: some View {
        AsyncImage(url: url) { phase in
            switch phase {
            case .success(let img): img.resizable().scaledToFit()
            case .failure: Text(alt.isEmpty ? "Image" : alt).font(Theme.font(12)).foregroundStyle(Theme.textFaint)
            default: ProgressView().controlSize(.small)
            }
        }
        .frame(maxWidth: 480, maxHeight: 320, alignment: .leading)
        .accessibilityLabel(alt.isEmpty ? "Image" : alt)
    }
}

/// Inline markdown with its images: one `Text` (so it wraps, selects and keeps its links like any text), with each image
/// an inline attachment the height of the line (or the size the author gave, up to a cap). The image is decoration: the
/// link is the text beside it. Until an image loads its place is held by a blank of the same height; when it can't load,
/// its alt text stands there (as a link when the image was one), unless the text after it already says the same.
struct PRMdInlineText: View {
    private let spans: [PRMdSpan]
    private let line: CGFloat
    private let urls: [URL]
    @State private var loaded: [URL: NSImage] = [:]
    @State private var failed: Set<URL> = []

    init(_ text: String, line: CGFloat = 16) {
        let sp = PRMarkdown.spans(text)
        spans = sp
        self.line = line
        var seen = Set<URL>()
        urls = sp.compactMap { span -> URL? in
            guard case .image(let im) = span, seen.insert(im.url).inserted else { return nil }
            return im.url
        }
    }

    var body: some View {
        if urls.isEmpty {
            composed(loaded: [:], failed: [])
        } else {
            composed(loaded: loaded, failed: failed)
                .accessibilityLabel(PRMarkdown.plainText(spans))
                .task(id: urls) { await load() }
        }
    }

    private func composed(loaded: [URL: NSImage], failed: Set<URL>) -> Text {
        var result = Text("")
        for sp in spans {
            switch sp {
            case .text(let s):
                result = result + Text(PRMarkdown.attributed(s))
            case .image(let im):
                result = result + imageText(im, loaded: loaded, failed: failed)
            }
        }
        return result
    }

    private func imageText(_ im: PRMdImage, loaded: [URL: NSImage], failed: Set<URL>) -> Text {
        if failed.contains(im.url) {
            if im.altRepeated { return Text("") }
            var a = AttributedString(im.alt.isEmpty ? "image" : im.alt)
            if let h = im.href { a.link = h }
            return Text(a)
        }
        let natural = loaded[im.url]?.size
        let size = PRMarkdown.imageSize(im, natural: natural, line: line)
        let img: NSImage
        if let l = loaded[im.url], let copy = l.copy() as? NSImage {
            copy.size = size
            img = copy
        } else {
            img = NSImage(size: size)   // blank: holds the place so the line doesn't jump
        }
        return Text(Image(nsImage: img)).baselineOffset(-size.height * 0.2)
    }

    private func load() async {
        for u in urls where loaded[u] == nil && !failed.contains(u) {
            if let d = await PRInlineImageStore.shared.data(for: u), let img = PRInlineImageStore.decode(d) {
                loaded[u] = img
            } else {
                failed.insert(u)
            }
        }
    }
}
