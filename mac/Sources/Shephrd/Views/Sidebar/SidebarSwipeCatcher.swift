import AppKit
import SwiftUI

/// Catches two-finger horizontal trackpad swipes over the view it backs (`.background(SidebarSwipeCatcher(...))`) with
/// a local `NSEvent` monitor, so the sidebar's buttons and scroll views keep every click and vertical scroll. Only
/// precise (trackpad) scroll events inside the view's bounds in its own window are looked at; `SidebarSwipeTracker`
/// decides which ones are a swipe. The monitor is installed while the view is in a window and removed when it leaves.
struct SidebarSwipeCatcher: NSViewRepresentable {
    var onBegin: (CGFloat) -> Void
    var onMove: (CGFloat) -> Void
    var onEnd: (CGFloat) -> Void

    func makeNSView(context: Context) -> CatcherView {
        let v = CatcherView()
        v.handlers = (onBegin, onMove, onEnd)
        return v
    }

    func updateNSView(_ nsView: CatcherView, context: Context) {
        nsView.handlers = (onBegin, onMove, onEnd)
    }

    static func dismantleNSView(_ nsView: CatcherView, coordinator: ()) { nsView.removeMonitor() }

    final class CatcherView: NSView {
        var handlers: ((CGFloat) -> Void, (CGFloat) -> Void, (CGFloat) -> Void)?
        private var tracker = SidebarSwipeTracker()
        private var monitor: Any?

        // Never a hit-test target: clicks and hovers go to the SwiftUI views on top.
        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            removeMonitor()
            guard window != nil else { return }
            // Local monitors run on the main thread; the box carries the event across the isolation check.
            monitor = NSEvent.addLocalMonitorForEvents(matching: .scrollWheel) { [weak self] event in
                guard let self else { return event }
                let box = EventBox(event: event)
                return MainActor.assumeIsolated { EventBox(event: self.handle(box.event!)) }.event
            }
        }

        func removeMonitor() {
            if let monitor { NSEvent.removeMonitor(monitor) }
            monitor = nil
        }

        private func handle(_ event: NSEvent) -> NSEvent? {
            guard event.hasPreciseScrollingDeltas, let window, event.window === window else { return event }
            let momentum = !event.momentumPhase.isEmpty
            // Fingers resting before a scroll: nothing to decide yet.
            if event.phase == .mayBegin { return event }
            // A new gesture must start over this view; the rest of a claimed one is followed wherever it goes. One
            // that starts elsewhere forgets ours, so its momentum is never swallowed here.
            if !momentum, event.phase.contains(.began) {
                guard bounds.contains(convert(event.locationInWindow, from: nil)) else {
                    tracker = SidebarSwipeTracker()
                    return event
                }
            } else if tracker.phase == .idle, !momentum {
                return event
            }
            // Fingers' movement: natural scrolling reports content movement, which follows the fingers already.
            let sign: CGFloat = event.isDirectionInvertedFromDevice ? 1 : -1
            let action = tracker.feed(dx: event.scrollingDeltaX * sign, dy: event.scrollingDeltaY * sign,
                                      began: event.phase.contains(.began),
                                      ended: event.phase.contains(.ended) || event.phase.contains(.cancelled),
                                      momentum: momentum)
            switch action {
            case .pass: return event
            case .swallow: return nil
            case .begin(let dx): handlers?.0(dx); return nil
            case .move(let dx): handlers?.1(dx); return nil
            case .end(let v): handlers?.2(v); return nil
            }
        }
    }
}

/// An `NSEvent` handed across `MainActor.assumeIsolated` (the monitor's closure is already on the main thread).
private struct EventBox: @unchecked Sendable { var event: NSEvent? }
