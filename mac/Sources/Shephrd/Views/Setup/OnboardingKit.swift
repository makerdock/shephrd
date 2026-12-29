import SwiftUI

/// First run's three stops, in order. The rail (`OnboardingRail`) shows them on every onboarding screen, so the user
/// always knows how far along they are: where agents run (`MacModeView`), the tools they need (`SetupView`), and the
/// first repo (`EmptyFleetView`, in the app itself).
enum OnboardingStep: Int, CaseIterable {
    case place, tools, repo

    var title: String {
        switch self {
        case .place: "Where"
        case .tools: "Tools"
        case .repo: "First repo"
        }
    }
}

/// The step rail: three marks drawn like the flock's dots (ink when done, ringed when it is the current one, hollow
/// when still ahead), joined by hairlines that turn ink as they are passed.
struct OnboardingRail: View {
    var current: OnboardingStep

    var body: some View {
        HStack(spacing: 10) {
            ForEach(OnboardingStep.allCases, id: \.rawValue) { s in
                if s.rawValue > 0 {
                    Rectangle().fill(s.rawValue <= current.rawValue ? Theme.ink : Theme.line).frame(width: 28, height: 1)
                }
                HStack(spacing: 7) {
                    mark(s)
                    Text(s.title).font(Theme.font(12, s == current ? .semibold : .regular))
                        .foregroundStyle(s == current ? Theme.textStrong : Theme.text)
                }
            }
        }
        .fixedSize()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Step \(current.rawValue + 1) of \(OnboardingStep.allCases.count): \(current.title)")
        .motion(Motion.standard, value: current)
    }

    @ViewBuilder private func mark(_ s: OnboardingStep) -> some View {
        if s.rawValue < current.rawValue {
            Circle().fill(Theme.ink).frame(width: 8, height: 8)
        } else if s == current {
            Circle().fill(Theme.ink).frame(width: 8, height: 8)
                .overlay(Circle().strokeBorder(Theme.ink, lineWidth: 1).padding(-3.5))
        } else {
            Circle().strokeBorder(Theme.icon, lineWidth: 1.5).frame(width: 8, height: 8)
        }
    }
}

/// The 52 pt strip over an onboarding screen's right pane: the rail at the content's leading edge, the rest drags the
/// window (the title bar is hidden).
struct OnboardingRailRow: View {
    /// Nil on the welcome screen, which lists the steps itself.
    var current: OnboardingStep?

    var body: some View {
        ZStack(alignment: .bottomLeading) {
            WindowDragArea()
            if let current {
                OnboardingRail(current: current)
                    .frame(maxWidth: 560, alignment: .leading)
                    .padding(.horizontal, 40)
                    .frame(maxWidth: .infinity)
                    .padding(.bottom, 6)
                    .allowsHitTesting(false)
                    .transition(.opacity)
            }
        }
        .frame(height: 52)
        .motion(Motion.page, value: current)
    }
}

/// Every onboarding screen's layout: the picture pane on the tinted ground (460 pt), a hairline, and the working pane
/// on paper. One layout for the welcome, the mode question, the "checking" wait and the tool setup, so moving between
/// them never moves the picture: only the words and the right pane change.
struct OnboardingStage<Picture: View, Content: View>: View {
    @ViewBuilder var picture: Picture
    @ViewBuilder var content: Content

    var body: some View {
        HStack(spacing: 0) {
            picture
                .frame(width: 460)
                .frame(maxHeight: .infinity)
                .background(Theme.canvas)
            Rectangle().fill(Theme.line).frame(width: 1)
            VStack(spacing: 0) { content }
                .frame(minWidth: 0, maxWidth: .infinity, maxHeight: .infinity)
                .background(Theme.surface)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.canvas)
    }
}

/// The picture pane: the mark with its flock (`FoldView`), then the screen's headline and one paragraph. A changed
/// headline fades up in place of the old one (`Motion.pageSwap`), so a step forward reads as one screen moving on.
struct OnboardingPicture<Chrome: View>: View {
    var dots: [FoldDot]
    /// The dot that hops: the row under the pointer.
    var hovered: Int?
    /// Off on the welcome screen, where the three dots under the crook are simply the logo.
    var showLabels = true
    var title: String
    var detail: String
    /// What sits in the top 52 pt: the window's drag area, or the server switcher (`SetupChrome`).
    @ViewBuilder var chrome: Chrome

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            chrome
            Spacer(minLength: 20)
            VStack(alignment: .leading, spacing: 12) {
                Text(title)
                    .font(Theme.font(46, .bold)).tracking(-2.1)
                    .foregroundStyle(Theme.textStrong)
                    .lineLimit(3).minimumScaleFactor(0.7)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityAddTraits(.isHeader)
                    .id(title)
                    .motionTransition(Motion.pageSwap)
                Text(detail)
                    .font(Theme.font(15)).foregroundStyle(Theme.text).lineSpacing(3)
                    .fixedSize(horizontal: false, vertical: true)
                    .id(detail)
                    .motionTransition(Motion.pageSwap)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.bottom, 44)
            .motion(Motion.page, value: title)
            .motion(Motion.page, value: detail)
        }
        .padding(.horizontal, 40)
        // The mark stands at one height on every screen, whatever the headline's length: a step forward changes the
        // words under it and never moves it. (It sat between two spacers, so a longer headline pushed it up.)
        .background(alignment: .leading) {
            FoldView(dots: dots, hovered: hovered, showLabels: showLabels)
                // The mark's artboard has 8 units of air on the left: the crook stands on the headline's edge.
                .padding(.leading, 40 - 12)
                .offset(y: -72)
        }
    }

    /// A server's name set so a headline never breaks inside it: its hyphens become non-breaking ones.
    static func unbroken(_ name: String) -> String { name.replacingOccurrences(of: "-", with: "\u{2011}") }
}

/// The bar under an onboarding screen's right pane: one line that says what is left to do, and the buttons.
struct OnboardingFooter<Actions: View>: View {
    var note: String
    @ViewBuilder var actions: Actions

    var body: some View {
        HStack(spacing: 12) {
            Text(note).font(Theme.font(13)).foregroundStyle(Theme.text)
                .fixedSize(horizontal: false, vertical: true)
                .motion(Motion.standard, value: note)
            Spacer(minLength: 12)
            actions
        }
        .frame(maxWidth: 560)
        .padding(.horizontal, 40)
        .frame(maxWidth: .infinity)
        .padding(.vertical, 16)
        .overlay(alignment: .top) { Rectangle().fill(Theme.line).frame(height: 1) }
    }
}

/// A part of a screen arriving: it fades up 10 pt, each part a beat after the one before (`index`). Off-screen renders
/// and Reduce Motion show it in place.
private struct OnboardingReveal: ViewModifier {
    var index: Int
    @Environment(\.renderingSnapshot) private var rendering
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var shown = false

    func body(content: Content) -> some View {
        let visible = shown || rendering
        content
            .opacity(visible ? 1 : 0)
            .offset(y: visible || reduceMotion ? 0 : 10)
            .onAppear {
                withAnimation(reduceMotion ? Motion.reduced : Motion.ease(0.5).delay(0.1 + Double(index) * 0.07)) { shown = true }
            }
    }
}

extension View {
    /// Fades this part of an onboarding screen up as the screen arrives, `index` beats after the first part.
    func onboardingReveal(_ index: Int) -> some View { modifier(OnboardingReveal(index: index)) }
}
