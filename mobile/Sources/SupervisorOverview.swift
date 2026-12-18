import SwiftUI

/// The Overview's segments: the Supervisor (the Needs-you deck above a chat with it) and Standup (today's page), and
/// Inbox, which is not a page but the full-screen card sheet (InboxModal.swift) over whichever page was showing.
enum OverviewSegment: String, CaseIterable, Identifiable {
    case supervisor = "Supervisor"
    case standup = "Standup"
    case inbox = "Inbox"

    var id: String { rawValue }

    /// The segment the Overview opens on: the Supervisor, or `-overviewSegment standup` (simulator screenshots).
    static var launch: OverviewSegment {
        #if DEBUG
        let args = ProcessInfo.processInfo.arguments
        if let i = args.firstIndex(of: "-overviewSegment"), i + 1 < args.count,
           let s = OverviewSegment.allCases.first(where: { $0.rawValue.lowercased() == args[i + 1].lowercased() }) { return s }
        #endif
        return .supervisor
    }
}

/// The Supervisor segment: a status line, the Needs-you swipe deck (the same cards as Standup's, folded away with a tap
/// on its header to leave the chat more room), and below them the chat with the Supervisor (`ChatView` on
/// `ChatTarget.supervisor`: send, attachments through `POST /api/supervisor/uploads`, streamed replies).
struct SupervisorSegment: View {
    @Environment(MobileStore.self) private var store
    /// A tapped notification's card: the deck swipes to it, as on the Standup segment.
    var focus: CardFocus? = nil
    @State private var deckShown = true
    /// The deck's card, shared with the pager on the field's header line.
    @State private var position = DeckPosition()

    /// The deck's share of the segment: this page doesn't scroll, so a taller card scrolls inside the deck and the chat
    /// always keeps the rest: at least 230 pt for the status line, the field's header and the composer with a few lines
    /// over it. With the keyboard up there is little to share, so the deck shrinks to 120.
    static func deckHeight(in height: CGFloat) -> CGFloat { max(120, min(height * 0.55, height - 230)) }

    var body: some View {
        let items = store.overviewNeedsYou
        // A GeometryReader, not a measured height: it is the space the page gives, whatever the cards want.
        GeometryReader { geo in
            VStack(alignment: .leading, spacing: 10) {
                statusLine
                deck(items, maxHeight: Self.deckHeight(in: geo.size.height))
                // On the aqua field's own edge no rule is needed; with nothing waiting the hairline parts the chat.
                if items.isEmpty { Divider().overlay(Theme.line) }
                ChatView(workspaceId: Supervisor.id, target: .supervisor, agentName: "the Supervisor", placeholder: "Message the Supervisor")
            }
            .frame(width: geo.size.width, height: geo.size.height, alignment: .top)
        }
        // The field folds, appears with the first card and leaves with the last.
        .motion(value: items.isEmpty)
        .motion(value: deckShown)
    }

    /// "Idle · 12 of 60 turns today", with a note when the settings hold it back (read-only or off).
    private var statusLine: some View {
        let status = store.agents[Supervisor.id]?.status ?? .off
        return HStack(spacing: 6) {
            Image(systemName: "sparkles").font(.caption.weight(.semibold)).foregroundStyle(Theme.accent)
            AgentStatusText(status: status).font(.caption)
            if let line = Self.usage(store.supervisorState, store.supervisorSettings) {
                Text("·").foregroundStyle(Theme.text3)
                Text(line).font(.caption).foregroundStyle(Theme.text2).lineLimit(1)
            }
            Spacer()
        }
        .padding(.horizontal, Theme.Space.margin)
        .accessibilityElement(children: .combine)
    }

    static func usage(_ state: SupervisorState?, _ settings: SupervisorSettings?) -> String? {
        guard let settings else { return nil }
        switch settings.mode {
        case .off: return "Off"
        case .readOnly: return "Read-only"
        default:
            guard let state else { return nil }
            return "\(state.turnsToday) of \(settings.caps.turnsPerDay) turns today"
        }
    }

    /// With something waiting: a header on paper ("3 need you", the pager, See all and a fold button) and the deck of cards
    /// under it. Aqua belongs to the Inbox sheet (InboxModal.swift) and the Standup page. With nothing waiting: one quiet line.
    @ViewBuilder private func deck(_ items: [AttentionItem], maxHeight: CGFloat) -> some View {
        if items.isEmpty {
            NothingNeedsYouRow(padding: 12)
                .padding(.horizontal, Theme.Space.margin)
                .motionTransition(Motion.item)
        } else {
            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .lastTextBaseline, spacing: 6) {
                    HStack(alignment: .lastTextBaseline, spacing: 6) {
                        Text("\(items.count)")
                            .font(.system(size: 30, weight: .bold)).tracking(-1.2)
                            .contentTransition(.numericText(value: Double(items.count)))
                        Text(items.count == 1 ? "needs you" : "need you")
                            .font(.headline).tracking(-0.2)
                    }
                    .fixedSize()
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(items.count == 1 ? "1 needs you" : "\(items.count) need you")
                    .accessibilityAddTraits(.isHeader)
                    Spacer(minLength: 8)
                    DeckHeaderControls(items: deckShown ? items : [], position: position, height: 30) {
                        Button {
                            withAnimation(Motion.standard) { deckShown.toggle() }
                        } label: {
                            Image(systemName: "chevron.down")
                                .font(.footnote.weight(.bold)).foregroundStyle(Theme.text)
                                .rotationEffect(.degrees(deckShown ? 0 : -90))
                                .frame(width: 30, height: 30)
                                .overlay(Circle().strokeBorder(Theme.line, lineWidth: 1))
                                .contentShape(Circle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(deckShown ? "Hide the cards" : "Show the cards")
                    }
                }
                .foregroundStyle(Theme.text)
                .padding(.horizontal, Theme.Space.margin)
                .environment(\.needsOnPaper, true)
                if deckShown {
                    NeedsYouDeck(items: items, showsProject: true, focusId: focus?.cardId, position: position, maxHeight: maxHeight)
                        // The deck runs edge to edge (it undoes the field's margin itself): give it that margin back here.
                        .padding(.horizontal, Theme.Space.margin)
                        .motionTransition(Motion.item)
                }
            }
            .motionTransition(Motion.item)
        }
    }
}

/// The Overview's controls on the aqua field's header line: the deck's pager, "See all", then `extra` (the Supervisor
/// segment's fold button). Where the line is too narrow the pager drops its numbers.
struct DeckHeaderControls<Extra: View>: View {
    let items: [AttentionItem]
    let position: DeckPosition
    var height: CGFloat = 32
    @ViewBuilder var extra: () -> Extra

    var body: some View {
        ViewThatFits(in: .horizontal) {
            row(showsCount: true)
            row(showsCount: false)
        }
        // Offered the line's whole rest, not a share of it with the Spacer.
        .layoutPriority(1)
    }

    private func row(showsCount: Bool) -> some View {
        HStack(spacing: 8) {
            if items.count > 1 { DeckPager(items: items, position: position, showsCount: showsCount) }
            NavigationLink(value: OverviewRoute.needsYou) { Text("See all").lineLimit(1).fixedSize() }
                .buttonStyle(OnNeedsButtonStyle(height: height))
            extra()
        }
    }
}

/// Supervisor | Standup, drawn like the project page's Chat / Todo switch (`ModeSwitch`).
/// Aqua: capsule tabs, as on the Mac's Overview: the selected one an ink capsule that slides, the other plain text.
struct OverviewSwitch: View {
    @Binding var segment: OverviewSegment
    @Namespace private var thumb

    var body: some View {
        HStack(spacing: 0) {
            ForEach(OverviewSegment.allCases) { s in
                let selected = segment == s
                Button {
                    withAnimation(Motion.page) { segment = s }
                } label: {
                    Text(s.rawValue)
                        .font(.subheadline.weight(selected ? .semibold : .medium))
                        .foregroundStyle(selected ? Theme.onAccent : Theme.text2)
                        .padding(.horizontal, 14)
                        .frame(maxHeight: .infinity)
                        .background {
                            if selected {
                                Capsule()
                                    .fill(Theme.accent)
                                    .matchedGeometryEffect(id: "thumb", in: thumb)
                            }
                        }
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(s.rawValue)
                .accessibilityAddTraits(selected ? .isSelected : [])
            }
        }
        .frame(height: 36)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, Theme.Space.margin)
    }
}
