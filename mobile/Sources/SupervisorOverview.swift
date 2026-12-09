import SwiftUI

/// The Overview's two segments: the Supervisor (the Needs-you deck above a chat with it) and Standup (today's page).
enum OverviewSegment: String, CaseIterable, Identifiable {
    case supervisor = "Supervisor"
    case standup = "Standup"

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

    var body: some View {
        let items = store.supervisorCards + InboxView.groups(store, only: nil).flatMap(\.items) + store.ideaCards
        VStack(alignment: .leading, spacing: 10) {
            statusLine
            deck(items)
            // On the aqua field's own edge no rule is needed; with nothing waiting the hairline parts the chat.
            if items.isEmpty { Divider().overlay(Theme.line) }
            ChatView(workspaceId: Supervisor.id, target: .supervisor, agentName: "the Supervisor", placeholder: "Message the Supervisor")
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        // The field folds, appears with the first card and leaves with the last.
        .motion(value: items.isEmpty)
        .motion(value: deckShown)
    }

    /// "Idle · 12 of 60 turns today", with a note when the settings hold it back (read-only or off).
    private var statusLine: some View {
        let status = store.agents[Supervisor.id]?.status ?? .off
        return HStack(spacing: 6) {
            Image(systemName: "sparkles").font(Theme.text(.caption, .semibold)).foregroundStyle(Theme.accent)
            AgentStatusText(status: status).font(Theme.text(.caption))
            if let line = Self.usage(store.supervisorState, store.supervisorSettings) {
                Text("·").foregroundStyle(Theme.text3)
                Text(line).font(Theme.text(.caption)).foregroundStyle(Theme.text2).lineLimit(1)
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

    /// Aqua: with something waiting, the compact aqua field (`NeedsField`, Inbox.swift): "3 need you" with a fold
    /// button and See all, and the deck of paper cards on it. With nothing waiting: one quiet line, no aqua.
    @ViewBuilder private func deck(_ items: [AttentionItem]) -> some View {
        if items.isEmpty {
            HStack(spacing: 10) {
                Image(systemName: "checkmark.circle").foregroundStyle(Theme.done)
                Text("Nothing needs you right now.").font(Theme.text(.subheadline)).foregroundStyle(Theme.text2)
                Spacer()
            }
            .padding(12)
            .card(radius: Theme.Radius.card)
            .padding(.horizontal, Theme.Space.margin)
            .motionTransition(Motion.item)
        } else {
            NeedsField(count: items.count, compact: true) {
                HStack(spacing: 8) {
                    NavigationLink(value: OverviewRoute.needsYou) { Text("See all") }
                        .buttonStyle(OnNeedsButtonStyle(height: 30))
                    Button {
                        withAnimation(Motion.standard) { deckShown.toggle() }
                    } label: {
                        Image(systemName: "chevron.down")
                            .font(Theme.text(.footnote, .bold)).foregroundStyle(Theme.onNeeds)
                            .rotationEffect(.degrees(deckShown ? 0 : -90))
                            .frame(width: 30, height: 30)
                            .overlay(Circle().strokeBorder(Theme.onNeedsLine, lineWidth: 1))
                            .contentShape(Circle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(deckShown ? "Hide the cards" : "Show the cards")
                }
            } content: {
                if deckShown {
                    NeedsYouDeck(items: items, showsProject: true, focusId: focus?.cardId)
                        .motionTransition(Motion.item)
                }
            }
            .motionTransition(Motion.item)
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
                        .font(Theme.text(.subheadline, selected ? .semibold : .medium))
                        .foregroundStyle(selected ? Theme.onAccent : Theme.text2)
                        .padding(.horizontal, 16)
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
