import SwiftUI

/// The "Files" tab: paste a Figma link to add a file, the Recent files as cards, and what is wrong with the connection (no token,
/// a refused token, Figma's rate limit). All text from Figma is plain, truncated text.
struct FigmaFilesGrid: View {
    @Bindable var model: FigmaDesignModel
    var openSettings: () -> Void
    @FocusState private var linkFocused: Bool

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                connectionNotice
                linkField
                if let e = model.loadError { notice("exclamationmark.triangle.fill", "Couldn't read your Figma files", e, tint: Theme.warning, action: ("Try again", { Task { await model.load() } })) }
                recent
            }
            .padding(22)
            .frame(maxWidth: 980, alignment: .leading)
            .frame(maxWidth: .infinity, alignment: .center)
        }
        .scrollIndicators(.automatic)
    }

    // MARK: Connection

    @ViewBuilder private var connectionNotice: some View {
        if let s = model.status {
            switch s.state {
            case .unconfigured:
                notice("key.fill", "Connect Figma", "Add a Figma personal access token in Settings → Keys & secrets. It stays on this server; the app and the agents never see it.", tint: Theme.accent, action: ("Open Keys & secrets", openSettings))
            case .invalid:
                notice("exclamationmark.triangle.fill", "Figma refused the token", s.lastError.map { Self.short($0, 200) } ?? "It may have expired or been revoked. Make a new one and replace it in Keys & secrets.", tint: Theme.warning, action: ("Open Keys & secrets", openSettings))
            case .limited:
                TimelineView(.periodic(from: .now, by: 1)) { ctx in
                    let until = model.limitedUntil
                    notice("clock.fill", "Figma is rate limiting this server", until.map { "Files you have already opened still work. Linking and updating resume in \(FigmaDesignModel.duration(max(1, Int($0.timeIntervalSince(ctx.date).rounded(.up)))))." } ?? "Linking and updating resume shortly.", tint: Theme.warning, action: nil)
                }
            case .ok, .unknown, .other:
                EmptyView()
            }
        }
    }

    private func notice(_ icon: String, _ title: String, _ text: String, tint: Color, action: (String, () -> Void)?) -> some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: icon).font(.system(size: 15, weight: .semibold)).foregroundStyle(tint).frame(width: 20).padding(.top, 1)
            VStack(alignment: .leading, spacing: 3) {
                Text(title).font(Theme.font(13.5, .semibold)).foregroundStyle(Theme.textStrong)
                Text(text).font(Theme.font(12.5)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 12)
            if let action { Button(action.0, action: action.1).buttonStyle(OutlineCapsuleButtonStyle()) }
        }
        .padding(14)
        .background(tint.opacity(0.08), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(tint.opacity(0.25)))
        .accessibilityElement(children: .combine)
    }

    // MARK: Link

    private var linkField: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Image(systemName: "link").font(.system(size: 12, weight: .medium)).foregroundStyle(Theme.textFaint)
                TextField("Paste a link to a Figma file or frame", text: $model.linkText)
                    .textFieldStyle(.plain).font(Theme.font(13.5)).focused($linkFocused)
                    .onSubmit { Task { await model.link() } }
                    .disabled(model.needsToken || model.linking)
                if model.linking { ProgressView().controlSize(.small).scaleEffect(0.7).frame(width: 14, height: 14) }
                Button("Add") { Task { await model.link() } }
                    .buttonStyle(InkCapsuleButtonStyle(size: 12, horizontal: 12, height: 24)).disabled(!model.canLink)
            }
            .padding(.horizontal, 12).frame(height: 38)
            .background(Theme.sheet, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(linkFocused ? Theme.accent : Theme.line, lineWidth: linkFocused ? 1.5 : 1))
            .opacity(model.needsToken ? 0.55 : 1)
            if let problem = model.linkError ?? FigmaDesignModel.linkProblem(model.linkText) {
                Text(problem).font(Theme.font(12)).foregroundStyle(Theme.warning).fixedSize(horizontal: false, vertical: true)
                    .motionTransition(Motion.item)
            }
        }
        .motion(Motion.standard, value: model.linkError)
    }

    // MARK: Recent

    @ViewBuilder private var recent: some View {
        if !model.loaded {
            ProgressView().controlSize(.small).frame(maxWidth: .infinity).padding(.top, 40)
        } else if model.files.isEmpty {
            VStack(spacing: 6) {
                Image(systemName: "square.on.square.dashed").font(.system(size: 26, weight: .light)).foregroundStyle(Theme.iconFaint)
                Text("No Figma files yet").font(Theme.font(14, .semibold)).foregroundStyle(Theme.textStrong)
                Text("Paste a link above. Its pages open here as canvases the agents can read.").font(Theme.font(12.5)).foregroundStyle(Theme.textFaint).multilineTextAlignment(.center)
            }
            .frame(maxWidth: .infinity).padding(.vertical, 48)
        } else {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 6) {
                    Text("Recent").font(Theme.font(16, .bold)).tracking(-0.4).foregroundStyle(Theme.textStrong)
                    Text("\(model.files.count)").font(Theme.font(12.5, .medium)).foregroundStyle(Theme.text).monospacedDigit()
                }
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 230, maximum: 320), spacing: 12, alignment: .top)], alignment: .leading, spacing: 12) {
                    ForEach(model.files) { f in FigmaFileCard(file: f) { Task { await model.open(key: f.key) } } }
                }
            }
        }
    }

    static func short(_ s: String, _ n: Int) -> String { s.count > n ? String(s.prefix(n)) + "…" : s }
}

/// One file: name, owner, pages and when it changed in Figma. Long names wrap to two lines, then truncate.
struct FigmaFileCard: View {
    var file: FigmaFile
    var open: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: open) {
            VStack(alignment: .leading, spacing: 10) {
                ZStack {
                    RoundedRectangle(cornerRadius: 10, style: .continuous).fill(Theme.ink2)
                    Image(systemName: "square.on.square").font(.system(size: 22, weight: .light)).foregroundStyle(Theme.iconFaint)
                }
                .frame(height: 84)
                VStack(alignment: .leading, spacing: 3) {
                    Text(file.name).font(Theme.font(13.5, .semibold)).foregroundStyle(Theme.textStrong)
                        .lineLimit(2).truncationMode(.tail).multilineTextAlignment(.leading).frame(maxWidth: .infinity, alignment: .leading)
                    Text(Self.subtitle(file)).font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(1).truncationMode(.tail)
                }
            }
            .padding(10)
            .background(hover ? Theme.ink1 : Theme.sheet, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(hover ? Theme.ink5 : Theme.line))
            .scaleEffect(hover ? 1.0 : 1.0)
            .contentShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .motion(Motion.quick, value: hover)
        .accessibilityLabel("\(file.name), \(Self.subtitle(file))")
    }

    /// "12 pages · by someone · 3 days ago", with what is missing left out.
    static func subtitle(_ f: FigmaFile, now: Date = Date()) -> String {
        var parts = ["\(f.livePages.count) page\(f.livePages.count == 1 ? "" : "s")"]
        if let o = f.owner, !o.isEmpty { parts.append(o) }
        if let d = f.lastModifiedDate { parts.append(Self.ago(d, now: now)) }
        return parts.joined(separator: " · ")
    }

    static func ago(_ d: Date, now: Date) -> String {
        let f = RelativeDateTimeFormatter()
        f.unitsStyle = .abbreviated
        return f.localizedString(for: d, relativeTo: now)
    }
}
