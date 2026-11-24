import AVFoundation
import CallKit
import SwiftUI
import UIKit

/// CallKit for outgoing calls with a Workspace's agent: the green pill and Dynamic Island, the lock-screen call UI, an
/// entry in Phone → Recents. One `CXProvider` and one `CXCallController` for the app (`shared`), at most one call.
///
/// Every control goes through a `CXTransaction`, from the app's buttons as from the system's UI, so the two never
/// disagree: `requestStart` → `CXStartCallAction`, `requestMute` → `CXSetMutedCallAction`, `requestEnd` →
/// `CXEndCallAction`. The provider's delegate performs each action by calling the owner's closures (`CallController`),
/// then fulfils it. A call that ends on its own (the server, the 30-min cap, an error) is reported with `reportEnded`,
/// never as a `CXEndCallAction`, so the end can't fire twice.
///
/// Audio: CallKit activates the `AVAudioSession`. Configure the category before the start action
/// (`EngineRealtimeAudio.configureSession()`), never `setActive` yourself; `onActivate` / `onDeactivate` start and stop
/// the engine (`RealtimeCall.audioSessionActivated()` / `audioSessionDeactivated()`).
///
/// Holding (`CXSetHeldCallAction`) is forwarded to `onSetHeld`; with no handler the action fails and the call isn't
/// holdable (`supportsHolding` follows whether a handler is set). Since #115 `CallController` sets one: "Hold & accept"
/// for a phone call holds ours (the system then deactivates the audio session), and un-holding resumes it (the audio
/// comes back on `didActivate`). `requestHeld` asks for the same action from the app ("tap to resume").
@MainActor
final class CallKitBridge: NSObject {
    static let shared = CallKitBridge()

    /// The call's CallKit UUID while one is up.
    private(set) var callUUID: UUID?

    // The owner's handlers (`CallController.attach(to:)`); cleared when the call is over.
    /// `CXStartCallAction` performed: return false to fail the action (the call can't start).
    var onStart: (() -> Bool)?
    /// `CXSetMutedCallAction`: from the app's mute button or the lock screen's.
    var onSetMuted: ((Bool) -> Void)?
    /// `CXEndCallAction`: from the app's End button, the lock screen, the Dynamic Island, or "End & accept".
    var onEnd: (() -> Void)?
    /// `CXSetHeldCallAction`: return false to fail the action. Nil → holding isn't offered.
    var onSetHeld: ((Bool) -> Bool)?
    /// `provider(_:didActivate:)`: the system turned the audio session on; start the engine now.
    var onActivate: (() -> Void)?
    /// `provider(_:didDeactivate:)`: the system took the audio session back; stop the engine.
    var onDeactivate: (() -> Void)?
    /// `providerDidReset`: CallKit dropped every call (the daemon restarted): end ours.
    var onReset: (() -> Void)?

    private let provider: CXProvider
    private let controller = CXCallController()

    override private init() {
        let config = CXProviderConfiguration()
        config.maximumCallGroups = 1
        config.maximumCallsPerCallGroup = 1
        config.supportsVideo = false
        config.supportedHandleTypes = [.generic]
        config.includesCallsInRecents = true
        config.iconTemplateImageData = Self.iconTemplate()
        provider = CXProvider(configuration: config)
        super.init()
        provider.setDelegate(self, queue: .main)
    }

    /// The app's mark as CallKit's template image: a 40 pt monochrome mask (only its alpha is used).
    private static func iconTemplate() -> Data? {
        let renderer = ImageRenderer(content: ShephrdMark().fill(Color.white).frame(width: 40, height: 40))
        renderer.scale = 3
        return renderer.uiImage?.pngData()
    }

    /// What the system call UI and Recents show: "Shephrd · capacitr-app".
    static func handleName(_ workspaceName: String) -> String { "Shephrd · \(workspaceName)" }

    // MARK: Requests (the app's buttons)

    /// Asks CallKit for an outgoing call. Throws when the system refuses (another call is up, CallKit unavailable);
    /// on success the provider has performed the start action (`onStart`).
    func requestStart(workspaceId: String, workspaceName: String) async throws {
        let uuid = UUID()
        let name = Self.handleName(workspaceName)
        let action = CXStartCallAction(call: uuid, handle: CXHandle(type: .generic, value: name))
        action.contactIdentifier = name
        action.isVideo = false
        callUUID = uuid
        do {
            try await controller.request(CXTransaction(action: action))
        } catch {
            if callUUID == uuid { callUUID = nil }
            throw error
        }
        // Name it, and say whether it can be held, now that the system knows the call (unless it already ended).
        guard callUUID == uuid else { return }
        let update = CXCallUpdate()
        update.remoteHandle = CXHandle(type: .generic, value: name)
        update.localizedCallerName = name
        update.hasVideo = false
        update.supportsHolding = onSetHeld != nil
        update.supportsGrouping = false
        update.supportsUngrouping = false
        update.supportsDTMF = false
        provider.reportCall(with: uuid, updated: update)
    }

    /// Mute or unmute through CallKit, so the lock screen's button agrees. False when there's no call or the request
    /// failed (the caller then mutes the engine directly).
    @discardableResult
    func requestMute(_ muted: Bool) async -> Bool {
        guard let uuid = callUUID else { return false }
        do {
            try await controller.request(CXTransaction(action: CXSetMutedCallAction(call: uuid, muted: muted)))
            return true
        } catch {
            return false
        }
    }

    /// Hold or un-hold through CallKit (the call screen's "tap to resume" while CallKit holds the call). False when
    /// there's no call or the system refused (another call is still up).
    @discardableResult
    func requestHeld(_ onHold: Bool) async -> Bool {
        guard let uuid = callUUID else { return false }
        do {
            try await controller.request(CXTransaction(action: CXSetHeldCallAction(call: uuid, onHold: onHold)))
            return true
        } catch {
            return false
        }
    }

    /// End through CallKit: the provider performs it and calls `onEnd`. False when there's no call or the request
    /// failed (the caller then ends the engine directly).
    @discardableResult
    func requestEnd() async -> Bool {
        guard let uuid = callUUID else { return false }
        do {
            try await controller.request(CXTransaction(action: CXEndCallAction(call: uuid)))
            return true
        } catch {
            return false
        }
    }

    // MARK: Reports (the call's own progress)

    /// The socket is opening: the system UI shows "Calling…".
    func reportConnecting() {
        guard let uuid = callUUID else { return }
        provider.reportOutgoingCall(with: uuid, startedConnectingAt: Date())
    }

    /// The session is up: the system UI starts its timer.
    func reportConnected() {
        guard let uuid = callUUID else { return }
        provider.reportOutgoingCall(with: uuid, connectedAt: Date())
    }

    /// The call ended on its own (not through `requestEnd`): the server, the duration cap, a dropped socket, a failed
    /// mint. No-op when CallKit already ended it.
    func reportEnded(_ reason: CXCallEndedReason) {
        guard let uuid = callUUID else { return }
        callUUID = nil
        provider.reportCall(with: uuid, endedAt: Date(), reason: reason)
        clearHandlers()
    }

    /// Drops the owner's closures (the call is over).
    func clearHandlers() {
        onStart = nil
        onSetMuted = nil
        onEnd = nil
        onSetHeld = nil
        onActivate = nil
        onDeactivate = nil
        onReset = nil
    }
}

// MARK: - CXProviderDelegate (main queue: `setDelegate(_:queue: .main)`)

extension CallKitBridge: CXProviderDelegate {
    nonisolated func providerDidReset(_ provider: CXProvider) {
        MainActor.assumeIsolated {
            callUUID = nil
            let reset = onReset
            clearHandlers()
            reset?()
        }
    }

    nonisolated func provider(_ provider: CXProvider, perform action: CXStartCallAction) {
        MainActor.assumeIsolated {
            guard action.callUUID == callUUID, onStart?() ?? false else { action.fail(); return }
            action.fulfill()
        }
    }

    nonisolated func provider(_ provider: CXProvider, perform action: CXSetMutedCallAction) {
        MainActor.assumeIsolated {
            guard action.callUUID == callUUID, let onSetMuted else { action.fail(); return }
            onSetMuted(action.isMuted)
            action.fulfill()
        }
    }

    nonisolated func provider(_ provider: CXProvider, perform action: CXSetHeldCallAction) {
        MainActor.assumeIsolated {
            guard action.callUUID == callUUID, onSetHeld?(action.isOnHold) ?? false else { action.fail(); return }
            action.fulfill()
        }
    }

    nonisolated func provider(_ provider: CXProvider, perform action: CXEndCallAction) {
        MainActor.assumeIsolated {
            guard action.callUUID == callUUID else { action.fail(); return }
            // Ended through CallKit: forget the call first, so the engine's own `onEnded` (which runs inside `onEnd`)
            // doesn't report it ended a second time.
            callUUID = nil
            let end = onEnd
            end?()
            action.fulfill()
        }
    }

    nonisolated func provider(_ provider: CXProvider, didActivate audioSession: AVAudioSession) {
        MainActor.assumeIsolated { onActivate?() }
    }

    nonisolated func provider(_ provider: CXProvider, didDeactivate audioSession: AVAudioSession) {
        MainActor.assumeIsolated { onDeactivate?() }
    }
}
