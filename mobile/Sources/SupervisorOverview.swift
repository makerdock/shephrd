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
            Divider().overlay(Theme.line)
            ChatView(workspaceId: Supervisor.id, target: .supervisor, agentName: "the Supervisor", placeholder: "Message the Supervisor")
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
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

    @ViewBuilder private func deck(_ items: [AttentionItem]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Button {
                    withAnimation(.snappy) { deckShown.toggle() }
                } label: {
                    HStack(spacing: 6) {
                        SectionHeader(title: "Needs you", count: items.count)
                        if !items.isEmpty {
                            Image(systemName: deckShown ? "chevron.down" : "chevron.right")
                                .font(.caption2.weight(.bold)).foregroundStyle(Theme.text3)
                        }
                    }
                }
                .buttonStyle(.plain)
                .disabled(items.isEmpty)
                Spacer()
                if !items.isEmpty {
                    NavigationLink(value: OverviewRoute.needsYou) {
                        Text("See all").font(.subheadline.weight(.semibold)).foregroundStyle(Theme.accent)
                    }
                }
            }
            if items.isEmpty {
                HStack(spacing: 10) {
                    Image(systemName: "checkmark.circle").foregroundStyle(Theme.done)
                    Text("Nothing needs you right now.").font(.subheadline).foregroundStyle(Theme.text2)
                    Spacer()
                }
                .padding(12)
                .card(radius: Theme.Radius.group)
            } else if deckShown {
                NeedsYouDeck(items: items, showsProject: true, focusId: focus?.cardId)
            }
        }
        .padding(.horizontal, Theme.Space.margin)
    }
}

/// Supervisor | Standup, drawn like the project page's Chat / Todo switch (`ModeSwitch`).
struct OverviewSwitch: View {
    @Binding var segment: OverviewSegment
    @Namespace private var thumb

    var body: some View {
        HStack(spacing: 0) {
            ForEach(OverviewSegment.allCases) { s in
                let selected = segment == s
                Button {
                    withAnimation(.snappy) { segment = s }
                } label: {
                    Text(s.rawValue)
                        .font(.subheadline.weight(selected ? .semibold : .medium))
                        .foregroundStyle(selected ? Theme.text : Theme.text2)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background {
                            if selected {
                                RoundedRectangle(cornerRadius: Theme.Radius.segmentThumb, style: .continuous)
                                    .fill(Theme.surface3)
                                    .matchedGeometryEffect(id: "thumb", in: thumb)
                            }
                        }
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(s.rawValue)
                .accessibilityAddTraits(selected ? .isSelected : [])
            }
        }
        .padding(2)
        .frame(height: 34)
        .background(Theme.surface1, in: RoundedRectangle(cornerRadius: Theme.Radius.segmentTrack, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: Theme.Radius.segmentTrack, style: .continuous).strokeBorder(Theme.line, lineWidth: Theme.hairline))
        .padding(.horizontal, Theme.Space.margin)
    }
}
