import SwiftUI

/// The right side panel's content: a picker at the top (the Supervisor, the Workspace agent, each Session/Project and its Workers in
/// the selected Workspace) and the mounted chat under it, drawn by `ChatView` in its `compact` style. Which chat is
/// mounted is kept per Workspace (`SideChat.swift`). The panel's container and its open/closed state are not this view's.
struct SideChatPanel: View {
    @Environment(AppStore.self) private var store
    @State private var pickerOpen: Bool

    /// `pickerOpen` is for off-screen renders: open with the picker showing.
    init(pickerOpen: Bool = false) {
        _pickerOpen = State(initialValue: pickerOpen)
    }

    var body: some View {
        if let ws = store.selectedWorkspace {
            let target = store.sideChatTarget(for: ws)
            VStack(spacing: 0) {
                SideChatHeader(target: target, open: $pickerOpen)
                Rectangle().fill(Theme.line).frame(height: 1)
                SideChatChat(workspace: ws, target: target)
                    // A new chat is a new scroll position and composer, as on the main page.
                    .id(target.paneId)
                    // Aqua redesign: the newly mounted chat fades in over the one it replaces (opacity only, so the
                    // transcript is laid out once, at its final size).
                    .transition(.opacity)
            }
            .motion(value: target.paneId)
            .overlay(alignment: .top) {
                if pickerOpen {
                    SideChatPicker(targets: store.sideChatTargets(in: ws), selected: target.paneId) { picked in
                        store.setSideChatMount(paneId: picked.paneId, workspaceId: ws.id)
                        store.sideChat.wantsFocus = true
                        pickerOpen = false
                    } onClose: {
                        pickerOpen = false
                    }
                    .padding(.top, SideChatHeader.height + 1)
                    .motionTransition(Motion.overlay)
                }
            }
            .motion(Motion.quick, value: pickerOpen)
            .background(Theme.surface)
        } else {
            Text("No Workspace open").font(Theme.font(13)).foregroundStyle(Theme.text)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(Theme.surface)
        }
    }
}

/// The mounted chat: `ChatView` compact, addressed the way its own page addresses it.
private struct SideChatChat: View {
    @Environment(AppStore.self) private var store
    var workspace: Workspace
    var target: SideChatTarget

    var body: some View {
        let orchestrator = target.orchestratorId.flatMap(store.orchestrator)
        ChatView(
            paneId: target.paneId,
            orchestrator: orchestrator,
            placeholder: placeholder(orchestrator),
            // The hint ("@ a session to point the agent at it") was removed in the Aqua redesign at the user's request:
            // every target passes an empty hint, and the composer keeps no line for it. The @-mention itself stays.
            hint: "",
            mentionables: target.kind == .workspaceAgent ? store.projects(in: workspace).map {
                Mentionable(id: $0.id, label: $0.displayName,
                            detail: ProjectSummary.subtitle($0, plan: store.plan(for: $0), prompt: store.prompts[$0.leadPaneId]),
                            paneId: target.paneId)
            } : [],
            maxWidth: .infinity,
            horizontalPadding: 14,
            style: .compact,
            composerFocusRequest: Binding(get: { store.sideChat.wantsFocus }, set: { store.sideChat.wantsFocus = $0 })
        )
        // The Supervisor's transcript is read by `GET /supervisor`, which the Supervisor page does on open; do the same here.
        .task(id: target.paneId) { if target.kind == .supervisor { await store.loadSupervisor() } }
    }

    /// The main page's wording, short enough for the narrow box.
    private func placeholder(_ o: Orchestrator?) -> String {
        switch target.kind {
        case .supervisor: return "Ask the Supervisor about any Workspace…"
        case .workspaceAgent: return "Ask for anything in \(workspace.displayName)…"
        case .project:
            guard let o, target.paneId == o.leadPaneId else { return "Message this agent…" }
            return "Message the \(AgentHeader.agentTitle(o, plan: store.plan(for: o)))…"
        case .worker: return "Message this Worker…"
        }
    }
}

// MARK: - Header

/// The picker button: the mounted chat's icon, name and second line, and a chevron.
private struct SideChatHeader: View {
    static let height: CGFloat = 52
    var target: SideChatTarget
    @Binding var open: Bool
    /// Local to the header, so hovering never re-renders the chat under it.
    @State private var hovering = false

    var body: some View {
        Button { open.toggle() } label: {
            HStack(spacing: 10) {
                SideChatIcon(kind: target.kind, size: 26)
                VStack(alignment: .leading, spacing: 1) {
                    Text(target.label).font(Theme.font(14, .semibold)).tracking(-0.14).foregroundStyle(Theme.textStrong)
                        .lineLimit(1).truncationMode(.tail)
                    if let detail = target.detail {
                        Text(detail).font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(1).truncationMode(.tail)
                    }
                }
                Spacer(minLength: 6)
                SideChatStatus(status: target.status)
                Image(systemName: "chevron.down").font(.system(size: 9.5, weight: .semibold)).foregroundStyle(Theme.text)
                    .rotationEffect(.degrees(open ? 180 : 0))
            }
            .padding(.horizontal, 10).padding(.vertical, 6)
            .background(RoundedRectangle(cornerRadius: Theme.radiusLg).fill(hovering || open ? Theme.raised : .clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
        .motion(Motion.quick, value: hovering)
        .motion(Motion.quick, value: open)
        .accessibilityLabel("Chat in this panel: \(target.label)")
        .help("Switch the chat in this panel")
        .padding(.horizontal, 6)
        .frame(height: Self.height)
    }
}

// MARK: - Picker

/// The list under the header: the Workspace agent, then each Session/Project with its Workers indented under it.
/// Clicking outside it or Escape closes it.
private struct SideChatPicker: View {
    var targets: [SideChatTarget]
    var selected: String
    var onPick: (SideChatTarget) -> Void
    var onClose: () -> Void

    var body: some View {
        VStack(spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 1) {
                    ForEach(Array(targets.enumerated()), id: \.element.id) { i, t in
                        if i > 0, t.kind != .worker {
                            Rectangle().fill(Theme.lineFaint).frame(height: 1).padding(.vertical, 4).padding(.horizontal, 6)
                        }
                        SideChatPickerRow(target: t, selected: t.paneId == selected) { onPick(t) }
                    }
                }
                .padding(6)
            }
            .scrollBounceBehavior(.basedOnSize)
            .frame(maxHeight: 420)
            .fixedSize(horizontal: false, vertical: true)
            .background(RoundedRectangle(cornerRadius: Theme.radiusCard).fill(Theme.sheet))
            .clipShape(RoundedRectangle(cornerRadius: Theme.radiusCard))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusCard).strokeBorder(Theme.line))
            // A floating list keeps a soft shadow, as the mocks' palette does.
            .shadow(color: Color(hex: 0x000000, opacity: 0.2), radius: 18, y: 10)
            .padding(.horizontal, 8)
            .padding(.top, 2)
            // Clicks below the list close it.
            Color.clear
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .contentShape(Rectangle())
                .onTapGesture(perform: onClose)
        }
        .background(alignment: .top) {
            Button("Close", action: onClose).keyboardShortcut(.cancelAction).opacity(0).allowsHitTesting(false)
        }
    }
}

private struct SideChatPickerRow: View {
    var target: SideChatTarget
    var selected: Bool
    var action: () -> Void
    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 9) {
                if target.kind == .worker {
                    Image(systemName: "arrow.turn.down.right").font(.system(size: 9.5)).foregroundStyle(Theme.iconFaint)
                        .frame(width: 12)
                }
                SideChatIcon(kind: target.kind, size: target.kind == .worker ? 18 : 22, onInk: selected)
                VStack(alignment: .leading, spacing: 1) {
                    Text(target.label).font(Theme.font(target.kind == .worker ? 12.5 : 13, .medium))
                        .foregroundStyle(selected ? Theme.onInk : Theme.textStrong).lineLimit(1).truncationMode(.tail)
                    if target.kind != .worker, let detail = target.detail {
                        Text(detail).font(Theme.font(11.5)).foregroundStyle(selected ? Theme.onInk.opacity(0.72) : Theme.text).lineLimit(1)
                    }
                }
                Spacer(minLength: 6)
                SideChatStatus(status: target.status)
                Image(systemName: "checkmark").font(.system(size: 10, weight: .semibold)).foregroundStyle(selected ? Theme.onInk : Theme.textStrong)
                    .opacity(selected ? 1 : 0)
            }
            .padding(.leading, target.kind == .worker ? 12 : 8).padding(.trailing, 10).padding(.vertical, 7)
            // Aqua redesign: the selected row is ink with paper text, as the sidebar's.
            .background(RoundedRectangle(cornerRadius: Theme.radiusLg).fill(selected ? Theme.ink : (hovering ? Theme.raised : .clear)))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
        .motion(Motion.quick, value: hovering)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

// MARK: - Pieces

/// The Workspace agent's bot, a Session/Project's stack, a Worker's hammer, on a small tile.
private struct SideChatIcon: View {
    var kind: SideChatTarget.Kind
    var size: CGFloat
    /// On the picker's selected row (ink fill): paper glyph, no tile.
    var onInk = false

    var body: some View {
        Group {
            switch kind {
            case .supervisor: Image(systemName: "binoculars").font(.system(size: size * 0.46)).foregroundStyle(onInk ? Theme.onInk : Theme.textStrong)
            case .workspaceAgent: BotIcon(size: size * 0.52, color: onInk ? Theme.onInk : Theme.textStrong)
            case .project: Image(systemName: "square.stack").font(.system(size: size * 0.46)).foregroundStyle(onInk ? Theme.onInk : Theme.icon)
            case .worker: Image(systemName: "hammer").font(.system(size: size * 0.46)).foregroundStyle(onInk ? Theme.onInk : Theme.icon)
            }
        }
        .frame(width: size, height: size)
        .background(RoundedRectangle(cornerRadius: size * 0.28).fill(onInk ? Color.clear : Theme.canvas))
    }
}

/// Working (blue), waiting on you (amber), else nothing.
private struct SideChatStatus: View {
    var status: AgentStatus?

    var body: some View {
        switch status {
        // Aqua redesign: working is an ink dot, waiting on you the one colour (they were blue and amber).
        case .working?: Circle().fill(Theme.textStrong).frame(width: 7, height: 7).help("Working").accessibilityLabel("Working")
        case .blocked?: Circle().fill(Theme.field).frame(width: 7, height: 7).help("Waiting on you").accessibilityLabel("Waiting on you")
        default: EmptyView()
        }
    }
}
