import XCTest
@testable import Shephrd

/// Hold, resume, a fresh audio engine and reconnect (#115), against the fake socket and fake audio.
///
/// Hold: no mic, no playback, nothing sent; the socket stays open and the timer and the cap keep counting. Reconnect:
/// a socket that drops after the session was up asks `reconnectHandler` for a new config and reopens with it, keeping
/// the transcript and the actions; one try, one retry, then the call fails with a plain line.
@MainActor
final class RealtimeHoldReconnectTests: XCTestCase {
    private var transport: FakeRealtimeTransport!
    private var audio: FakeRealtimeAudio!
    private var now = Date(timeIntervalSince1970: 1_000_000)
    private var ended: [RealtimeCall.EndReason] = []
    private var sessionsStarted = 0
    private var reconnected = 0

    private static let firstURL = URL(string: "wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1")!
    private static let resumedURL = URL(string: "wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1&resumed=1")!

    private func makeCall(maxDuration: TimeInterval = 1800, activation: RealtimeAudioActivation = .immediate) -> RealtimeCall {
        transport = FakeRealtimeTransport()
        audio = FakeRealtimeAudio()
        ended = []
        sessionsStarted = 0
        reconnected = 0
        let call = RealtimeCall(
            config: RealtimeCallConfig(url: Self.firstURL, clientSecret: "ek_first", maxDuration: maxDuration),
            transport: transport, audio: audio, clock: { [unowned self] in self.now })
        call.audioActivation = activation
        call.onEnded = { [unowned self] in self.ended.append($0) }
        call.onSessionStarted = { [unowned self] in self.sessionsStarted += 1 }
        call.onReconnected = { [unowned self] in self.reconnected += 1 }
        call.reconnectBackoff = 0
        return call
    }

    private func liveCall(maxDuration: TimeInterval = 1800) -> RealtimeCall {
        let call = makeCall(maxDuration: maxDuration)
        call.start()
        transport.receive(["type": "session.created"])
        return call
    }

    private func agentAudio(_ item: String = "item_a") {
        transport.receive(["type": "response.output_audio.delta", "item_id": item,
                           "delta": Data(repeating: 1, count: 960).base64EncodedString()])
    }

    private func waitUntil(_ condition: () -> Bool, file: StaticString = #filePath, line: UInt = #line) async {
        for _ in 0..<400 {
            if condition() { return }
            await Task.yield()
        }
        XCTFail("condition never became true", file: file, line: line)
    }

    private var appendCount: Int { transport.sentTypes.filter { $0 == "input_audio_buffer.append" }.count }

    // MARK: Hold

    func testHoldStopsMicAndPlaybackAndSendsNothing() {
        let call = liveCall()
        agentAudio()
        XCTAssertEqual(call.phase, .agentSpeaking)
        let sentBefore = transport.sentText.count
        call.hold()
        XCTAssertTrue(call.isHeld)
        XCTAssertEqual(audio.stopCount, 1, "the mic and the speaker stop")
        XCTAssertFalse(audio.isRunning)
        XCTAssertFalse(audio.isPlaying, "queued agent audio is dropped")
        XCTAssertEqual(call.phase, .listening)
        // Nothing is sent while held: no truncate, no cancel, no mic audio.
        audio.emitMic(Data([1, 2, 3, 4]))
        agentAudio("item_b")
        transport.receive(["type": "input_audio_buffer.speech_started"])
        XCTAssertEqual(transport.sentText.count, sentBefore)
        XCTAssertEqual(audio.played.count, 1, "agent audio that arrives on hold isn't played")
        XCTAssertNotEqual(call.phase, .userSpeaking)
        XCTAssertFalse(transport.closed, "hold keeps the session")
        XCTAssertEqual(call.phase == .ended, false)
    }

    func testHoldKeepsTheAgentsTranscriptAndTheTimer() {
        let call = liveCall()
        call.hold()
        transport.receive(["type": "response.output_audio_transcript.delta", "item_id": "item_a", "delta": "Back in a sec"])
        transport.receive(["type": "response.output_audio_transcript.done", "item_id": "item_a", "transcript": "Back in a sec."])
        XCTAssertEqual(call.transcript.last?.text, "Back in a sec.")
        now += 125
        call.tick()
        XCTAssertEqual(call.elapsed, 125, accuracy: 0.01, "the timer counts on hold")
    }

    func testTheCapEndsAHeldCall() {
        let call = liveCall(maxDuration: 60)
        call.hold()
        now += 61
        call.tick()
        XCTAssertEqual(call.phase, .ended)
        XCTAssertEqual(ended, [.timeout])
    }

    func testResumeRestartsTheAudioAndTheMicReachesTheSocket() {
        let call = liveCall()
        call.hold()
        XCTAssertTrue(call.resume())
        XCTAssertFalse(call.isHeld)
        XCTAssertEqual(audio.startCount, 2)
        audio.emitMic(Data([1, 2, 3, 4]))
        XCTAssertEqual(appendCount, 1)
        // Idempotent both ways.
        XCTAssertFalse(call.resume())
        call.hold(); call.hold()
        XCTAssertEqual(audio.stopCount, 2)
    }

    func testResumeThatCantStartTheAudioStaysHeld() {
        let call = liveCall()
        call.hold()
        audio.startError = RealtimeAudioError.noMicrophone
        XCTAssertFalse(call.resume())
        XCTAssertTrue(call.isHeld, "the screen offers tap to resume")
        XCTAssertNotEqual(call.phase, .failed("The microphone isn't available."), "a failed resume doesn't end the call")
        XCTAssertTrue(ended.isEmpty)
        audio.startError = nil
        XCTAssertTrue(call.resume())
        XCTAssertFalse(call.isHeld)
    }

    func testExternalHoldWaitsForTheSystemToActivateOnResume() {
        let call = makeCall(activation: .external)
        call.start()
        transport.receive(["type": "session.created"])
        call.audioSessionActivated()
        XCTAssertEqual(audio.startCount, 1)
        // CallKit: CXSetHeldCallAction(true), then didDeactivate.
        call.hold()
        call.audioSessionDeactivated()
        // Un-hold, then didActivate: the audio starts once, on the activation.
        XCTAssertTrue(call.resume())
        XCTAssertEqual(audio.startCount, 1, "no audio before the system hands the session back")
        call.audioSessionActivated()
        XCTAssertEqual(audio.startCount, 2)
    }

    func testActivationOnHoldDoesntStartTheAudio() {
        let call = makeCall(activation: .external)
        call.start()
        transport.receive(["type": "session.created"])
        call.hold()
        call.audioSessionActivated()
        XCTAssertEqual(audio.startCount, 0)
        call.resume()
        XCTAssertEqual(audio.startCount, 1)
    }

    func testHeldBeforeTheSessionIsUpStartsNoAudio() {
        let call = makeCall()
        call.start()
        call.hold()
        transport.receive(["type": "session.created"])
        XCTAssertEqual(call.phase, .listening)
        XCTAssertEqual(audio.startCount, 0)
        call.resume()
        XCTAssertEqual(audio.startCount, 1)
    }

    // MARK: A fresh audio engine (media services reset)

    func testReplaceAudioStartsTheNewEngine() {
        let call = liveCall()
        let old = audio!
        let fresh = FakeRealtimeAudio()
        call.replaceAudio(fresh)
        XCTAssertEqual(old.stopCount, 1)
        XCTAssertEqual(fresh.startCount, 1)
        fresh.emitMic(Data([9, 9]))
        old.emitMic(Data([1, 1]))
        XCTAssertEqual(appendCount, 1)
        XCTAssertFalse(transport.closed, "the session goes on")
    }

    func testReplaceAudioOnHoldWaitsForResume() {
        let call = liveCall()
        call.hold()
        let fresh = FakeRealtimeAudio()
        call.replaceAudio(fresh)
        XCTAssertEqual(fresh.startCount, 0)
        call.resume()
        XCTAssertEqual(fresh.startCount, 1)
    }

    // MARK: Reconnect

    func testADropReconnectsWithAFreshConfigAndKeepsTheCall() async {
        let call = liveCall()
        var asked = 0
        call.reconnectHandler = {
            asked += 1
            return RealtimeCallConfig(url: Self.resumedURL, clientSecret: "ek_second", maxDuration: 1800)
        }
        transport.receive(["type": "conversation.item.input_audio_transcription.completed", "transcript": "What's blocked?"])
        transport.receive(["type": "response.output_audio_transcript.delta", "item_id": "a1", "delta": "Billing fix is"])
        agentAudio("a1")
        call.toolHandler = { _, _, _ in RealtimeToolOutcome(output: "ok", actionLabel: "Sent", ok: true) }
        now += 30
        transport.drop()
        XCTAssertTrue(call.isReconnecting)
        XCTAssertEqual(call.phase, .connecting)
        XCTAssertFalse(audio.isPlaying, "the agent's audio stops")
        XCTAssertEqual(call.transcript.map(\.text), ["What's blocked?", "Billing fix is"], "half-said lines are kept")
        XCTAssertTrue(ended.isEmpty)
        await waitUntil { transport.connectCount == 2 }
        XCTAssertEqual(asked, 1)
        XCTAssertEqual(transport.connectedURL, Self.resumedURL)
        XCTAssertEqual(call.config.clientSecret, "ek_second")
        // While reconnecting, the mic is dropped (nothing goes to the new socket before its session is up).
        audio.emitMic(Data([1, 2]))
        XCTAssertEqual(appendCount, 0)
        transport.receive(["type": "session.created"])
        XCTAssertFalse(call.isReconnecting)
        XCTAssertEqual(call.phase, .listening)
        XCTAssertEqual(reconnected, 1)
        XCTAssertEqual(sessionsStarted, 1, "CallKit's connectedAt is reported once")
        XCTAssertEqual(audio.startCount, 1, "the audio kept running across the reconnect")
        audio.emitMic(Data([1, 2]))
        XCTAssertEqual(appendCount, 1)
        // The timer kept counting from the first start.
        call.tick()
        XCTAssertEqual(call.elapsed, 30, accuracy: 0.01)
        XCTAssertEqual(call.transcript.count, 2)
    }

    func testAFailedAttemptIsRetriedOnceThenTheCallFails() async {
        let call = liveCall()
        var asked = 0
        call.reconnectHandler = { asked += 1; return nil }
        transport.drop()
        await waitUntil { !ended.isEmpty }
        XCTAssertEqual(asked, RealtimeCall.maxReconnectAttempts)
        XCTAssertEqual(asked, 2, "one try and one retry")
        XCTAssertEqual(call.phase, .failed(RealtimeCall.reconnectFailedMessage))
        XCTAssertEqual(ended, [.error])
        XCTAssertFalse(call.isReconnecting)
        XCTAssertEqual(transport.connectCount, 1)
    }

    func testTheRetryCanSucceedAfterTheNewSocketDrops() async {
        let call = liveCall()
        var asked = 0
        call.reconnectHandler = {
            asked += 1
            return RealtimeCallConfig(url: Self.resumedURL, clientSecret: "ek_\(asked)", maxDuration: 1800)
        }
        transport.drop()
        await waitUntil { transport.connectCount == 2 }
        transport.drop()   // the first new socket dies before its session is up
        await waitUntil { transport.connectCount == 3 }
        XCTAssertEqual(asked, 2)
        transport.receive(["type": "session.created"])
        XCTAssertEqual(call.phase, .listening)
        XCTAssertEqual(reconnected, 1)
        XCTAssertTrue(ended.isEmpty)
        // A later drop gets a fresh pair of attempts.
        transport.drop()
        await waitUntil { transport.connectCount == 4 }
        XCTAssertTrue(call.isReconnecting)
    }

    func testAnAttemptThatNeverComesUpTimesOut() async throws {
        let call = liveCall()
        call.reconnectTimeout = 0.05
        call.reconnectHandler = { RealtimeCallConfig(url: Self.resumedURL, clientSecret: "ek_x", maxDuration: 1800) }
        transport.drop()
        let deadline = Date().addingTimeInterval(3)
        while ended.isEmpty, Date() < deadline { try await Task.sleep(nanoseconds: 10_000_000) }
        XCTAssertEqual(transport.connectCount, 3, "the first socket, the try and the retry")
        XCTAssertEqual(call.phase, .failed(RealtimeCall.reconnectFailedMessage))
    }

    func testADropBeforeTheSessionIsUpFailsAsBefore() {
        let call = makeCall()
        var asked = 0
        call.reconnectHandler = { asked += 1; return nil }
        call.start()
        transport.drop("The call's connection dropped.")
        XCTAssertEqual(call.phase, .failed("The call's connection dropped."))
        XCTAssertEqual(asked, 0)
    }

    func testWithoutAHandlerADropFailsTheCall() {
        let call = liveCall()
        transport.drop("The call's connection dropped.")
        XCTAssertEqual(call.phase, .failed("The call's connection dropped."))
        XCTAssertEqual(ended, [.error])
    }

    func testEndingWhileReconnectingStopsTheAttempts() async {
        let call = liveCall()
        var asked = 0
        call.reconnectHandler = { asked += 1; return nil }
        call.reconnectBackoff = 5
        transport.drop()
        await waitUntil { asked == 1 }
        call.end()
        XCTAssertEqual(call.phase, .ended)
        XCTAssertEqual(ended, [.user])
        XCTAssertFalse(call.isReconnecting)
        for _ in 0..<50 { await Task.yield() }
        XCTAssertEqual(asked, 1, "no retry after the end")
    }

    func testHoldAcrossAReconnectStaysSilent() async {
        let call = liveCall()
        call.reconnectHandler = { RealtimeCallConfig(url: Self.resumedURL, clientSecret: "ek_2", maxDuration: 1800) }
        call.hold()
        transport.drop()
        await waitUntil { transport.connectCount == 2 }
        transport.receive(["type": "session.created"])
        XCTAssertTrue(call.isHeld)
        XCTAssertEqual(audio.startCount, 1, "no audio on hold, reconnected or not")
        audio.emitMic(Data([1]))
        XCTAssertEqual(appendCount, 0)
        call.resume()
        XCTAssertEqual(audio.startCount, 2)
    }
}
