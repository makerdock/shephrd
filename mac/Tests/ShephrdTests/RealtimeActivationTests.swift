import XCTest
@testable import Shephrd

/// CallKit's activation mode (`RealtimeAudioActivation.external`): the system, not the engine, turns the audio session
/// on (`provider(_:didActivate:)`), so the call must not start its audio until it is told, and must stop it when the
/// system takes the session back. The default (`.immediate`, the Mac) is unchanged.
@MainActor
final class RealtimeActivationTests: XCTestCase {
    private var transport: FakeRealtimeTransport!
    private var audio: FakeRealtimeAudio!
    private var connected = 0

    private func makeCall(_ activation: RealtimeAudioActivation) -> RealtimeCall {
        transport = FakeRealtimeTransport()
        audio = FakeRealtimeAudio()
        connected = 0
        let call = RealtimeCall(
            config: RealtimeCallConfig(url: URL(string: "wss://example.invalid/v1/realtime")!, clientSecret: "ek_test", maxDuration: 1800),
            transport: transport, audio: audio)
        call.audioActivation = activation
        call.onSessionStarted = { [unowned self] in self.connected += 1 }
        return call
    }

    func testImmediateStartsAudioOnSessionCreated() {
        let call = makeCall(.immediate)
        call.start()
        transport.receive(["type": "session.created"])
        XCTAssertTrue(audio.started)
        XCTAssertEqual(connected, 1)
        XCTAssertEqual(call.phase, .listening)
    }

    func testExternalWaitsForActivationAfterSessionIsUp() {
        let call = makeCall(.external)
        call.start()
        transport.receive(["type": "session.created"])
        XCTAssertEqual(call.phase, .listening)
        XCTAssertEqual(connected, 1, "connectedAt is reported when the session is up, activation or not")
        XCTAssertFalse(audio.started, "the engine must not start before the system activates the session")
        call.audioSessionActivated()
        XCTAssertTrue(audio.started)
        // Mic audio now reaches the socket.
        audio.emitMic(Data([1, 2, 3, 4]))
        XCTAssertTrue(transport.sentTypes.contains("input_audio_buffer.append"))
    }

    func testExternalActivationBeforeSessionStartsAudioWhenSessionArrives() {
        let call = makeCall(.external)
        call.start()
        call.audioSessionActivated()
        XCTAssertFalse(audio.started, "no audio while the socket is still connecting")
        transport.receive(["type": "session.created"])
        XCTAssertTrue(audio.started)
        XCTAssertEqual(call.phase, .listening)
    }

    func testExternalDeactivationStopsAudioButKeepsTheCall() {
        let call = makeCall(.external)
        call.start()
        transport.receive(["type": "session.created"])
        call.audioSessionActivated()
        call.audioSessionDeactivated()
        XCTAssertTrue(audio.stopped)
        XCTAssertEqual(call.phase, .listening)
        XCTAssertFalse(transport.closed)
        // A second session.created (session.updated) must not restart audio without the system's say-so.
        transport.receive(["type": "session.updated"])
        XCTAssertFalse(call.audioSessionActive)
    }

    func testExternalEndsCleanlyWithoutActivation() {
        let call = makeCall(.external)
        var reasons: [RealtimeCall.EndReason] = []
        call.onEnded = { reasons.append($0) }
        call.start()
        transport.receive(["type": "session.created"])
        call.end()
        call.end()
        XCTAssertEqual(call.phase, .ended)
        XCTAssertEqual(reasons, [.user], "end fires once")
        XCTAssertTrue(transport.closed)
        // Activation arriving after the end starts nothing.
        call.audioSessionActivated()
        XCTAssertFalse(audio.started)
    }

    func testEngineAudioDefaultsToImmediate() {
        XCTAssertEqual(EngineRealtimeAudio().activation, .immediate)
        XCTAssertEqual(EngineRealtimeAudio(activation: .external).activation, .external)
    }
}
