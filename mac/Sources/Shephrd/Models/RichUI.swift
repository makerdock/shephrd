import Foundation

// Swift mirrors of packages/shared/src/rich-ui.ts: the rich agent UI catalog carried on `ChatMessage.rich`.
// The server validates and sanitizes every ```ui block (server/src/rich-ui/), so these types trust its shape, but
// decoding still never throws for content: an unknown node `type`, or props that don't decode, become
// `UiNode.unknown(type:raw:)`; an unknown segment `kind` becomes `RichSegment.unknown`; string unions are
// `LenientEnum`s; lists are `@DefaultEmpty`. Swift names carry a `Ui` prefix (`UiCell`, `UiTone`, …) so generic
// names like `Cell` or `Status` don't leak into the app module.

// MARK: - Shared unions

enum UiTone: String, LenientEnum {
    case neutral, info, success, warning, error
    static let unknownCase = UiTone.neutral
}

/// How a column's or key-value item's cells render. See `ColumnKind` in rich-ui.ts.
enum UiColumnKind: String, LenientEnum {
    case text, mono, id, bool, tags, number, date, status
    static let unknownCase = UiColumnKind.text
}

enum UiRowMark: String, LenientEnum {
    case added, removed, changed, unknown
    static let unknownCase = UiRowMark.unknown
}

/// A `StatusList` item's state. pending / unconfirmed = amber, warning = amber/red, error = red, done = green.
enum UiStatus: String, LenientEnum {
    case done, todo, running, pending, unconfirmed, warning, error, info, skipped
    static let unknownCase = UiStatus.info
}

enum UiAlign: String, LenientEnum {
    case leading, trailing
    static let unknownCase = UiAlign.leading
}

enum UiPRState: String, LenientEnum {
    case open, draft, merged, closed, unknown
    static let unknownCase = UiPRState.unknown
}

/// One table / key-value cell: string, number (JSON Int or Double), bool, null, or a string list (chips).
/// Decoding never throws: any other JSON value becomes `.null`.
enum UiCell: Decodable, Hashable, Sendable {
    case string(String)
    case number(Double)
    case bool(Bool)
    case null
    case tags([String])

    init(from decoder: Decoder) throws {
        guard let c = try? decoder.singleValueContainer(), !c.decodeNil() else { self = .null; return }
        if let b = try? c.decode(Bool.self) { self = .bool(b) }
        else if let n = try? c.decode(Double.self) { self = .number(n) }
        else if let s = try? c.decode(String.self) { self = .string(s) }
        else if let a = try? c.decode([String].self) { self = .tags(a) }
        else { self = .null }
    }

    /// Plain text for display and copy: integers without a decimal point, tags comma-joined, null empty.
    var text: String {
        switch self {
        case .string(let s): return s
        case .number(let n):
            return n.rounded() == n && abs(n) < 1e15 ? String(Int64(n)) : String(n)
        case .bool(let b): return b ? "true" : "false"
        case .null: return ""
        case .tags(let a): return a.joined(separator: ", ")
        }
    }
}

// MARK: - Props

struct UiTableColumn: Decodable, Hashable, Sendable {
    var key: String
    var label: String?
    var kind: UiColumnKind?
    var align: UiAlign?
}

struct UiTableRow: Decodable, Hashable, Sendable {
    var cells: [String: UiCell]
    var mark: UiRowMark?
    /// Column keys highlighted in this row.
    @DefaultEmpty var changed: [String]
}

struct UiTableProps: Decodable, Hashable, Sendable {
    var title: String?
    @DefaultEmpty var columns: [UiTableColumn]
    @DefaultEmpty var rows: [UiTableRow]
    var note: String?
}

struct UiKeyValueItem: Decodable, Hashable, Sendable {
    var key: String
    /// nil when the wire value is null.
    var value: UiCell?
    var kind: UiColumnKind?
    var tone: UiTone?
}

struct UiKeyValueProps: Decodable, Hashable, Sendable {
    var title: String?
    @DefaultEmpty var items: [UiKeyValueItem]
}

/// One side of a `BeforeAfter`: any mix of a table, key-value items and text.
struct UiSide: Decodable, Hashable, Sendable {
    var label: String?
    var note: String?
    var table: UiTableProps?
    var items: [UiKeyValueItem]?
    var text: String?
}

/// The server has already filled `mark` / `changed` on `after.table.rows` and appended before-only rows as `removed`.
struct UiBeforeAfterProps: Decodable, Hashable, Sendable {
    var title: String?
    var rowKey: String?
    var before: UiSide
    var after: UiSide
}

struct UiStatProps: Decodable, Hashable, Sendable {
    var label: String
    /// A string or a number on the wire.
    var value: UiCell
    var unit: String?
    var detail: String?
    var delta: String?
    var tone: UiTone?
}

struct UiStatusItem: Decodable, Hashable, Sendable {
    var text: String
    var status: UiStatus
    var detail: String?
}

struct UiStatusListProps: Decodable, Hashable, Sendable {
    var title: String?
    @DefaultEmpty var items: [UiStatusItem]
}

struct UiCalloutProps: Decodable, Hashable, Sendable {
    var tone: UiTone
    var title: String?
    /// Markdown.
    var text: String
}

struct UiCardProps: Decodable, Hashable, Sendable {
    var title: String?
    var subtitle: String?
    var tone: UiTone?
}

struct UiCodeProps: Decodable, Hashable, Sendable {
    var code: String
    /// `diff` colours +/- lines.
    var language: String?
    var title: String?
    var path: String?
}

struct UiPRRefProps: Decodable, Hashable, Sendable {
    var url: String
    var title: String?
    var state: UiPRState?
    var additions: Int?
    var deletions: Int?
}

struct UiSessionRefProps: Decodable, Hashable, Sendable {
    var name: String
    var branch: String?
    var tabId: String?
    var status: String?
}

// MARK: - Nodes

/// One catalog node, discriminated by `type`. `.unknown` holds a type this build doesn't know (or props that didn't
/// decode) with its node JSON in `raw`, shown as monospace text.
enum UiNode: Decodable, Hashable, Sendable {
    case table(UiTableProps)
    case beforeAfter(UiBeforeAfterProps)
    case keyValue(UiKeyValueProps)
    case stat(UiStatProps)
    case statusList(UiStatusListProps)
    case callout(UiCalloutProps)
    case card(UiCardProps, children: [UiNode])
    case row(children: [UiNode])
    case code(UiCodeProps)
    case markdown(text: String)
    case prRef(UiPRRefProps)
    case sessionRef(UiSessionRefProps)
    case unknown(type: String, raw: String)

    private enum Keys: String, CodingKey { case type, props, children }
    private struct MarkdownProps: Decodable { var text: String }

    init(from decoder: Decoder) throws {
        guard let c = try? decoder.container(keyedBy: Keys.self) else {
            self = .unknown(type: "", raw: UiJSON.text(from: decoder))
            return
        }
        let type = (try? c.decode(String.self, forKey: .type)) ?? ""
        func props<P: Decodable>(_: P.Type) -> P? { try? c.decode(P.self, forKey: .props) }
        func children() -> [UiNode] { ((try? c.decodeIfPresent([UiNode].self, forKey: .children)) ?? nil) ?? [] }

        let node: UiNode?
        switch type {
        case "Table": node = props(UiTableProps.self).map(UiNode.table)
        case "BeforeAfter": node = props(UiBeforeAfterProps.self).map(UiNode.beforeAfter)
        case "KeyValue": node = props(UiKeyValueProps.self).map(UiNode.keyValue)
        case "Stat": node = props(UiStatProps.self).map(UiNode.stat)
        // `Checklist` is an input alias the server normalizes; accepted here too.
        case "StatusList", "Checklist": node = props(UiStatusListProps.self).map(UiNode.statusList)
        case "Callout": node = props(UiCalloutProps.self).map(UiNode.callout)
        case "Card": node = .card(props(UiCardProps.self) ?? UiCardProps(), children: children())
        case "Row": node = .row(children: children())
        case "Code": node = props(UiCodeProps.self).map(UiNode.code)
        case "Markdown": node = props(MarkdownProps.self).map { .markdown(text: $0.text) }
        case "PRRef": node = props(UiPRRefProps.self).map(UiNode.prRef)
        case "SessionRef": node = props(UiSessionRefProps.self).map(UiNode.sessionRef)
        default: node = nil
        }
        self = node ?? .unknown(type: type, raw: UiJSON.text(from: decoder))
    }
}

// MARK: - Segments

enum UiSource: String, LenientEnum {
    /// From a fenced ```ui block.
    case block
    /// Upgraded from markdown by the server.
    case auto
    case unknown
    static let unknownCase = UiSource.unknown
}

/// One piece of `ChatMessage.text`, in order. Render `rich` when present, else `text`.
enum RichSegment: Decodable, Hashable, Sendable {
    /// Plain text between blocks.
    case markdown(String)
    /// A validated block.
    case ui(nodes: [UiNode], source: UiSource)
    /// A ```ui block that failed validation: show `text` as a code block with a faint `error` note.
    case invalid(text: String, error: String)
    /// An unterminated ```ui block at the end of a message still arriving.
    case pending(text: String)
    /// A `kind` this build doesn't know. Render nothing; `ChatMessage.text` still has the content.
    case unknown(kind: String)

    private enum Keys: String, CodingKey { case kind, text, nodes, source, error }

    init(from decoder: Decoder) throws {
        guard let c = try? decoder.container(keyedBy: Keys.self) else { self = .unknown(kind: ""); return }
        let kind = (try? c.decode(String.self, forKey: .kind)) ?? ""
        let text = ((try? c.decodeIfPresent(String.self, forKey: .text)) ?? nil) ?? ""
        switch kind {
        case "markdown": self = .markdown(text)
        case "ui":
            self = .ui(
                nodes: ((try? c.decodeIfPresent([UiNode].self, forKey: .nodes)) ?? nil) ?? [],
                source: ((try? c.decodeIfPresent(UiSource.self, forKey: .source)) ?? nil) ?? .block
            )
        case "invalid":
            self = .invalid(text: text, error: ((try? c.decodeIfPresent(String.self, forKey: .error)) ?? nil) ?? "")
        case "pending": self = .pending(text: text)
        default: self = .unknown(kind: kind)
        }
    }
}

// MARK: - Raw JSON (for `.unknown` nodes)

/// Any JSON value, decoded only to re-print an unknown node as text.
private enum UiJSON: Codable {
    case null, bool(Bool), number(Double), string(String), array([UiJSON]), object([String: UiJSON])

    init(from decoder: Decoder) throws {
        if let c = try? decoder.singleValueContainer() {
            if c.decodeNil() { self = .null; return }
            if let b = try? c.decode(Bool.self) { self = .bool(b); return }
            if let n = try? c.decode(Double.self) { self = .number(n); return }
            if let s = try? c.decode(String.self) { self = .string(s); return }
            if let a = try? c.decode([UiJSON].self) { self = .array(a); return }
            if let o = try? c.decode([String: UiJSON].self) { self = .object(o); return }
        }
        self = .null
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .null: try c.encodeNil()
        case .bool(let b): try c.encode(b)
        case .number(let n): try c.encode(n)
        case .string(let s): try c.encode(s)
        case .array(let a): try c.encode(a)
        case .object(let o): try c.encode(o)
        }
    }

    /// The value at `decoder` as compact JSON with sorted keys; empty when it can't be read.
    static func text(from decoder: Decoder) -> String {
        guard let value = try? UiJSON(from: decoder) else { return "" }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        guard let data = try? encoder.encode(value) else { return "" }
        return String(decoding: data, as: UTF8.self)
    }
}
