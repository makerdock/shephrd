import SwiftUI

/// The right side panel's content: a picker at the top (the Workspace agent, each Session/Project and its Workers in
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
            }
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
                    .transition(.opacity.combined(with: .offset(y: -4)))
                }
            }
            .animation(.snappy(duration: 0.18), value: pickerOpen)
            .background(Theme.surface)
        } else {
            Text("No Workspace open").font(Theme.font(12.5)).foregroundStyle(Theme.textFaint)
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
            hint: target.kind == .workspaceAgent ? "@ a session to point the agent at it" : "",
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
    }

    /// The main page's wording, short enough for the narrow box.
    private func placeholder(_ o: Orchestrator?) -> String {
        switch target.kind {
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
                    Text(target.label).font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
                        .lineLimit(1).truncationMode(.tail)
                    if let detail = target.detail {
                        Text(detail).font(Theme.font(11.5)).foregroundStyle(Theme.textFaint).lineLimit(1).truncationMode(.tail)
                    }
                }
                Spacer(minLength: 6)
                SideChatStatus(status: target.status)
                Image(systemName: "chevron.down").font(.system(size: 9.5, weight: .semibold)).foregroundStyle(Theme.text)
                    .rotationEffect(.degrees(open ? 180 : 0))
            }
            .padding(.horizontal, 8).padding(.vertical, 6)
            .background(RoundedRectangle(cornerRadius: Theme.radiusMd).fill(hovering || open ? Theme.ink2 : .clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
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
                .padding(5)
            }
            .scrollBounceBehavior(.basedOnSize)
            .frame(maxHeight: 420)
            .fixedSize(horizontal: false, vertical: true)
            .background(RoundedRectangle(cornerRadius: Theme.radiusLg).fill(Theme.raised))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusLg).strokeBorder(Theme.line))
            .shadow(color: .black.opacity(0.45), radius: 18, y: 10)
            .padding(.horizontal, 8)
            .padding(.top, 2)
            // Clicks below the list close it.
            Color.black.opacity(0.001)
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
                SideChatIcon(kind: target.kind, size: target.kind == .worker ? 18 : 22)
                VStack(alignment: .leading, spacing: 1) {
                    Text(target.label).font(Theme.font(target.kind == .worker ? 12.5 : 13, .medium))
                        .foregroundStyle(Theme.textStrong).lineLimit(1).truncationMode(.tail)
                    if target.kind != .worker, let detail = target.detail {
                        Text(detail).font(Theme.font(11)).foregroundStyle(Theme.textFaint).lineLimit(1)
                    }
                }
                Spacer(minLength: 6)
                SideChatStatus(status: target.status)
                Image(systemName: "checkmark").font(.system(size: 10, weight: .semibold)).foregroundStyle(Theme.accent)
                    .opacity(selected ? 1 : 0)
            }
            .padding(.leading, target.kind == .worker ? 12 : 7).padding(.trailing, 9).padding(.vertical, 6)
            .background(RoundedRectangle(cornerRadius: Theme.radiusSm).fill(selected ? Theme.ink3 : (hovering ? Theme.ink2 : .clear)))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
    }
}

// MARK: - Pieces

/// The Workspace agent's bot, a Session/Project's stack, a Worker's hammer, on a small tile.
private struct SideChatIcon: View {
    var kind: SideChatTarget.Kind
    var size: CGFloat

    var body: some View {
        Group {
            switch kind {
            case .workspaceAgent: BotIcon(size: size * 0.52, color: Theme.textStrong)
            case .project: Image(systemName: "square.stack").font(.system(size: size * 0.46)).foregroundStyle(Theme.icon)
            case .worker: Image(systemName: "hammer").font(.system(size: size * 0.46)).foregroundStyle(Theme.icon)
            }
        }
        .frame(width: size, height: size)
        .background(RoundedRectangle(cornerRadius: size * 0.28).fill(Theme.ink2))
    }
}

/// Working (blue), waiting on you (amber), else nothing.
private struct SideChatStatus: View {
    var status: AgentStatus?

    var body: some View {
        switch status {
        case .working?: Circle().fill(Theme.accent).frame(width: 6, height: 6).help("Working")
        case .blocked?: Circle().fill(Theme.warning).frame(width: 6, height: 6).help("Waiting on you")
        default: EmptyView()
        }
    }
}
