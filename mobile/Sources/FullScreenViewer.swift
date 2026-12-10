import SwiftUI

/// Every full-screen image viewer on the phone (`ChatMediaViewer`, for chat images and a Needs-you card's screenshots
/// alike) is built on this, so they all close the same way, as Photos does:
/// - Swipe down: the media follows your finger and shrinks a little, the black behind it fades and the bars fade out.
///   Let go past `SwipeDismiss.distance` (or flick faster than `SwipeDismiss.velocity`) and it closes; otherwise it springs
///   back. Drags that start sideways stay with the pages (swipe between images); an upward drag does nothing.
/// - Not while zoomed in: then a drag pans the image.
/// - A tap on the black around the media closes it the same way (the media itself and the caption bar take their own taps).
/// - Done in the top bar still closes it, and so does Esc on a hardware keyboard.
/// Present it with `.fullScreenCover`; the cover's own background is cleared so the fade shows what is underneath.
/// It stays dark in both appearances (black behind the media, white chrome), like Photos: the Aqua redesign kept its
/// `.preferredColorScheme(.dark)`. It opens with the system's cover transition; the swipe-down's finish uses `Motion`.
///
/// SwiftUI content is dragged by this view's own gesture. A UIKit view that has gestures of its own (the zoomable
/// image's `UIScrollView`: a SwiftUI drag over it took its pinch and double-tap) sets `drivesOwnDrag` and feeds
/// `ViewerDismissal` (in the environment) from a pan recognizer that only begins when it isn't zoomed in.
struct FullScreenViewer<Content: View, Bottom: View>: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let title: String
    var subtitle: String? = nil
    /// The content feeds `ViewerDismissal` itself (a UIKit view with its own gestures); no SwiftUI drag over it.
    var drivesOwnDrag = false
    @ViewBuilder var content: Content
    @ViewBuilder var bottom: Bottom

    @State private var dismissal = ViewerDismissal()
    @State private var bottomHeight: CGFloat = 0


    var body: some View {
        let progress = dismissal.drag.progress(height: dismissal.size.height)
        let scale: CGFloat = reduceMotion ? 1 : 1 - 0.15 * progress
        let chrome: Double = 1 - min(Double(progress) * 3, 1)
        ZStack(alignment: .top) {
            // A tap on the black closes it (content with its own touches, the zoomable image, handles taps itself).
            Color.black.opacity(1 - 0.9 * Double(progress)).ignoresSafeArea()
                .onTapGesture { dismissal.tapOut() }
            content
                // Above the bottom bar, which is an overlay (see below).
                .padding(.bottom, bottomHeight)
                .scaleEffect(scale)
                .offset(y: dismissal.drag.offset)
            bar.opacity(chrome)
        }
        // The bottom bar as an overlay measured for the content's padding, not a `safeAreaInset`: with that on the
        // viewer, the UIKit views in it (the pages, the zoomable image's scroll view) got no touches at all, so no
        // paging, pinch or double-tap.
        .overlay(alignment: .bottom) {
            bottom
                // Its own height, never the overlay's: an empty bottom (`ChatMediaViewer`) measured as nearly the whole
                // viewer, the content was padded by it, the viewer grew, and it measured again without end (the viewer
                // never showed and the app spun at 100% CPU).
                .fixedSize(horizontal: false, vertical: true)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { bottomHeight = $0 }
                .opacity(chrome)
        }
        // A down-only pan (DirectionalPan.swift), so sideways drags still page. None over content that drives its own
        // (the zoomable image), whose pinch and double-tap a drag over it would take.
        .directionalPan(.down, enabled: !drivesOwnDrag, DirectionalDrag(
            changed: { dismissal.changed($0) },
            ended: { _, predicted in dismissal.ended(predictedEnd: predicted.height) }))
        .onGeometryChange(for: CGSize.self) { $0.size } action: { dismissal.size = $0 }
        .environment(\.viewerDismissal, dismissal)
        .opacity(dismissal.closing ? 0 : 1)
        .onAppear {
            dismissal.reduceMotion = reduceMotion
            // Already off the bottom of the screen: close without the cover's own slide.
            dismissal.close = {
                var t = Transaction()
                t.disablesAnimations = true
                withTransaction(t) { dismiss() }
            }
        }
        .presentationBackground(.clear)
        .preferredColorScheme(.dark)
        .accessibilityAction(.escape) { dismiss() }
    }

    private var bar: some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.subheadline.weight(.semibold)).lineLimit(1).truncationMode(.middle)
                if let subtitle { Text(subtitle).font(.caption).foregroundStyle(.white.opacity(0.6)) }
            }
            Spacer()
            // Esc on a hardware keyboard (iPad keyboard, Mac-style keyboards) closes it too, back to the chat as it was.
            Button("Done") { dismiss() }.font(.body.weight(.semibold)).keyboardShortcut(.cancelAction)
        }
        .foregroundStyle(.white)
        .padding(.horizontal, 18).padding(.vertical, 10)
        .background(.black.opacity(0.4))
    }
}

extension FullScreenViewer where Bottom == EmptyView {
    init(title: String, subtitle: String? = nil, drivesOwnDrag: Bool = false, @ViewBuilder content: () -> Content) {
        self.init(title: title, subtitle: subtitle, drivesOwnDrag: drivesOwnDrag, content: content, bottom: { EmptyView() })
    }
}

/// A viewer's swipe-down, fed by either drag (SwiftUI's or a UIKit pan) and read by `FullScreenViewer` to move, shrink
/// and fade.
@MainActor @Observable
final class ViewerDismissal {
    var drag = SwipeDismiss()
    /// The viewer's size: where the content sits, and how far "off the bottom" is.
    var size = CGSize(width: 400, height: 800)
    var close: () -> Void = {}
    /// Reduce Motion: a tap outside fades the viewer out instead of sliding it away.
    var reduceMotion = false
    /// Faded out by `tapOut`.
    var closing = false
    private var tappedOut = false

    /// A tap on the backdrop: slides off the bottom as the swipe does (a fade with Reduce Motion), then closes. A second tap
    /// while it goes does nothing; a drag that has started is left to finish.
    func tapOut() {
        guard !tappedOut, drag.offset == 0 else { return }
        tappedOut = true
        let finish = { [close] in close() }
        if reduceMotion {
            withAnimation(Motion.reduced) { closing = true } completion: { finish() }
        } else {
            withAnimation(Motion.quick) { drag.offset = size.height } completion: { finish() }
        }
    }

    func changed(_ translation: CGSize) { drag.changed(translation) }

    func ended(predictedEnd: CGFloat) {
        if drag.shouldDismiss(predictedEnd: predictedEnd) {
            withAnimation(Motion.quick) { drag.offset = size.height } completion: { [close] in close() }
        } else {
            withAnimation(Motion.standard) { drag.reset() }
        }
    }
}

extension EnvironmentValues {
    /// The swipe-down of the `FullScreenViewer` this view is in, for content that drives it from UIKit.
    @Entry var viewerDismissal: ViewerDismissal? = nil
}

/// The swipe-down state and its thresholds, apart from the views so the rule is plain to read.
struct SwipeDismiss: Equatable {
    /// Let go further down than this and the viewer closes.
    static let distance: CGFloat = 120
    /// Or flick: a drag whose predicted end is this far past where it was let go.
    static let velocity: CGFloat = 220

    var offset: CGFloat = 0
    /// Decided on the drag's first move: true for a drag down, false for sideways or up (the pages or nothing).
    var vertical: Bool?

    mutating func changed(_ t: CGSize) {
        if vertical == nil { vertical = DragDirection.down.matches(t) }
        guard vertical == true else { return }
        // Up past where it started it resists, so the image never jumps above its place.
        offset = t.height >= 0 ? t.height : t.height * 0.15
    }

    func shouldDismiss(predictedEnd: CGFloat) -> Bool {
        guard vertical == true else { return false }
        return offset > Self.distance || (offset > 20 && predictedEnd - offset > Self.velocity)
    }

    mutating func reset() { offset = 0; vertical = nil }

    /// 0 at rest, 1 half a screen down: the backdrop's fade and the media's shrink.
    func progress(height: CGFloat) -> CGFloat { min(max(offset, 0) / max(height * 0.5, 1), 1) }
}
