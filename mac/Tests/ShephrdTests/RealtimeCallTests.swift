import XCTest
@testable import Shephrd

/// The shared realtime call engine (Voice/RealtimeCall.swift) against a fake socket and fake audio:
/// phases, the tool round trip, barge-in, transcripts, mute, typed turns, the duration cap and clean ends.
@MainActor
final class RealtimeCallTests: XCTestCase {
    private var transport: FakeRealtimeTransport!
    private var audio: FakeRealtimeAudio!
    private var now = Date(timeIntervalSince1970: 1_000_000)
    private var ended: [RealtimeCall.EndReason] = []

    private func makeCall(maxDuration: TimeInterval = 1800) -> RealtimeCall {
        transport = FakeRealtimeTransport()
        audio = FakeRealtimeAudio()
        ended = []
        let call = RealtimeCall(
            config: RealtimeCallConfig(url: URL(string: "wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1")!,
                                       clientSecret: "ek_test_secret_123", maxDuration: maxDuration),
            transport: transport, audio: audio, clock: { [unowned self] in self.now })
        call.onEnded = { [unowned self] in self.ended.append($0) }
        return call
    }

    /// A started call whose session is up.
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
        for _ in 0..<200 {
            if condition() { return }
            await Task.yield()
        }
        XCTFail("condition never became true", file: file, line: line)
    }

    func testConnectsWithBearerAndStartsMicOnSessionCreated() {
        let call = makeCall()
        XCTAssertEqual(call.phase, .idle)
        call.start()
        XCTAssertEqual(call.phase, .connecting)
        XCTAssertEqual(transport.connectedURL?.absoluteString, "wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1")
        XCTAssertTrue(transport.hadBearer)
        XCTAssertFalse(audio.started)
        transport.receive(["type": "session.created"])
        XCTAssertEqual(call.phase, .listening)
        XCTAssertTrue(audio.started)
    }

    func testPhaseTransitionsThroughATurn() {
        let call = liveCall()
        transport.receive(["type": "input_audio_buffer.speech_started"])
        XCTAssertEqual(call.phase, .userSpeaking)
        transport.receive(["type": "input_audio_buffer.speech_stopped"])
        XCTAssertEqual(call.phase, .thinking)
        transport.receive(["type": "response.created"])
        XCTAssertEqual(call.phase, .thinking)
        agentAudio()
        XCTAssertEqual(call.phase, .agentSpeaking)
        XCTAssertEqual(audio.played.count, 1)
        transport.receive(["type": "response.done"])
        // Still playing what was queued.
        XCTAssertEqual(call.phase, .agentSpeaking)
        audio.finishPlayback()
        XCTAssertEqual(call.phase, .listening)
    }

    func testMicChunksAreSentUnlessMuted() throws {
        let call = liveCall()
        let chunk = Data([1, 2, 3, 4])
        audio.emitMic(chunk)
        XCTAssertEqual(transport.sentTypes, ["input_audio_buffer.append"])
        XCTAssertEqual(transport.sent.last?["audio"] as? String, chunk.base64EncodedString())

        call.setMuted(true)
        XCTAssertTrue(call.isMuted)
        XCTAssertEqual(transport.sentTypes.last, "input_audio_buffer.clear")
        let before = transport.sentText.count
        audio.emitMic(chunk)
        XCTAssertEqual(transport.sentText.count, before, "muted: no audio leaves the device")
        XCTAssertFalse(transport.closed, "muting keeps the socket")

        call.setMuted(false)
        audio.emitMic(chunk)
        XCTAssertEqual(transport.sentTypes.last, "input_audio_buffer.append")
    }

    func testNoMicAudioBeforeTheSessionIsUp() {
        let call = makeCall()
        call.start()
        audio.emitMic(Data([1, 2]))
        XCTAssertTrue(transport.sentText.isEmpty)
    }

    func testToolRoundTripSendsOutputThenResponseCreate() async {
        let call = liveCall()
        var seen: (String, String, String)?
        call.toolHandler = { name, args, callId in
            seen = (name, args, callId)
            return RealtimeToolOutcome(output: "sent", actionLabel: "Sent to Share links: rebase on main", ok: true)
        }
        transport.receive(["type": "response.created"])
        transport.receive(["type": "response.function_call_arguments.done", "call_id": "call_1",
                           "name": "send_to_session", "arguments": #"{"session":"s1","text":"rebase","confirmed":true}"#])
        XCTAssertEqual(call.phase, .runningTool("send_to_session"))
        // The model's response ends while the tool runs.
        transport.receive(["type": "response.done"])
        XCTAssertEqual(call.phase, .runningTool("send_to_session"))

        await waitUntil { self.transport.sentTypes.contains("response.create") }
        XCTAssertEqual(seen?.0, "send_to_session")
        XCTAssertEqual(seen?.1, #"{"session":"s1","text":"rebase","confirmed":true}"#)
        XCTAssertEqual(seen?.2, "call_1")
        XCTAssertEqual(transport.sentTypes, ["conversation.item.create", "response.create"])
        let item = transport.sent[0]["item"] as? [String: Any]
        XCTAssertEqual(item?["type"] as? String, "function_call_output")
        XCTAssertEqual(item?["call_id"] as? String, "call_1")
        XCTAssertEqual(item?["output"] as? String, "sent")
        XCTAssertEqual(call.actions.map(\.label), ["Sent to Share links: rebase on main"])
        XCTAssertEqual(call.actions.first?.id, "call_1")
        XCTAssertEqual(call.actions.first?.ok, true)
        XCTAssertEqual(call.phase, .thinking)
    }

    func testToolFinishingBeforeResponseDoneWaitsToCreate() async {
        let call = liveCall()
        call.toolHandler = { _, _, _ in RealtimeToolOutcome(output: "{}", actionLabel: nil, ok: true) }
        transport.receive(["type": "response.created"])
        transport.receive(["type": "response.function_call_arguments.done", "call_id": "c2", "name": "project_state", "arguments": "{}"])
        await waitUntil { self.transport.sentTypes.contains("conversation.item.create") }
        XCTAssertFalse(transport.sentTypes.contains("response.create"), "no response.create while a response is active")
        XCTAssertTrue(call.actions.isEmpty, "no actionLabel → nothing on the rail")
        transport.receive(["type": "response.done"])
        XCTAssertEqual(transport.sentTypes, ["conversation.item.create", "response.create"])
    }

    func testMissingToolHandlerStillAnswersTheModel() async {
        let call = liveCall()
        transport.receive(["type": "response.function_call_arguments.done", "call_id": "c3", "name": "merge_pr", "arguments": "{}"])
        await waitUntil { self.transport.sentTypes.contains("response.create") }
        XCTAssertEqual(transport.sentTypes, ["conversation.item.create", "response.create"])
        XCTAssertEqual(call.phase, .thinking)
    }

    func testBargeInStopsPlaybackAndTruncates() {
        let call = liveCall()
        audio.heardMs = 1234
        transport.receive(["type": "response.created"])
        agentAudio("item_7")
        transport.receive(["type": "response.output_audio_transcript.delta", "item_id": "item_7", "delta": "Share links is "])
        XCTAssertEqual(call.liveAgentText, "Share links is ")
        transport.receive(["type": "input_audio_buffer.speech_started"])
        XCTAssertEqual(audio.stopPlaybackCount, 1)
        XCTAssertEqual(call.phase, .userSpeaking)
        let truncate = transport.sent.first { $0["type"] as? String == "conversation.item.truncate" }
        XCTAssertEqual(truncate?["item_id"] as? String, "item_7")
        XCTAssertEqual(truncate?["content_index"] as? Int, 0)
        XCTAssertEqual(truncate?["audio_end_ms"] as? Int, 1234)
        // What the agent got out stays as its line; the rest of that item's transcript is dropped.
        XCTAssertEqual(call.transcript.map(\.text), ["Share links is"])
        XCTAssertEqual(call.liveAgentText, "")
        transport.receive(["type": "response.output_audio_transcript.done", "item_id": "item_7", "transcript": "Share links is waiting on you."])
        XCTAssertEqual(call.transcript.map(\.text), ["Share links is"])
    }

    func testSpeechWithNothingPlayingSendsNoTruncate() {
        _ = liveCall()
        transport.receive(["type": "input_audio_buffer.speech_started"])
        XCTAssertFalse(transport.sentTypes.contains("conversation.item.truncate"))
        XCTAssertEqual(audio.stopPlaybackCount, 0)
    }

    func testTranscriptLinesAssembled() {
        let call = liveCall()
        transport.receive(["type": "input_audio_buffer.speech_started"])
        transport.receive(["type": "conversation.item.input_audio_transcription.delta", "item_id": "u1", "delta": "What's "])
        transport.receive(["type": "conversation.item.input_audio_transcription.delta", "item_id": "u1", "delta": "blocked?"])
        XCTAssertEqual(call.liveUserText, "What's blocked?")
        transport.receive(["type": "conversation.item.input_audio_transcription.completed", "item_id": "u1", "transcript": " What's blocked? "])
        XCTAssertEqual(call.liveUserText, "")

        transport.receive(["type": "response.created"])
        agentAudio("a1")
        transport.receive(["type": "response.output_audio_transcript.delta", "item_id": "a1", "delta": "Share links "])
        transport.receive(["type": "response.output_audio_transcript.delta", "item_id": "a1", "delta": "needs you."])
        XCTAssertEqual(call.liveAgentText, "Share links needs you.")
        transport.receive(["type": "response.output_audio_transcript.done", "item_id": "a1", "transcript": "Share links needs you."])
        XCTAssertEqual(call.liveAgentText, "")

        XCTAssertEqual(call.transcript.map(\.who), [.user, .agent])
        XCTAssertEqual(call.transcript.map(\.text), ["What's blocked?", "Share links needs you."])
        XCTAssertEqual(call.transcript.first?.at, now)
    }

    func testTypedTurnInterruptsAndAsksForAResponse() {
        let call = liveCall()
        transport.receive(["type": "response.created"])
        agentAudio("a9")
        call.sendText("  skip that, what's next?  ")
        XCTAssertEqual(transport.sentTypes, ["conversation.item.truncate", "response.cancel", "conversation.item.create", "response.create"])
        let item = transport.sent[2]["item"] as? [String: Any]
        XCTAssertEqual(item?["role"] as? String, "user")
        let content = (item?["content"] as? [[String: Any]])?.first
        XCTAssertEqual(content?["type"] as? String, "input_text")
        XCTAssertEqual(content?["text"] as? String, "skip that, what's next?")
        XCTAssertEqual(call.transcript.last?.who, .user)
        XCTAssertEqual(call.phase, .thinking)

        call.sendText("   ")
        XCTAssertEqual(transport.sentText.count, 4, "blank text sends nothing")
    }

    func testCapEndsTheCall() {
        let call = liveCall(maxDuration: 1800)
        now += 600
        call.tick()
        XCTAssertEqual(call.elapsed, 600)
        XCTAssertNotEqual(call.phase, .ended)
        now += 1200
        call.tick()
        XCTAssertEqual(call.phase, .ended)
        XCTAssertEqual(ended, [.timeout])
        XCTAssertTrue(transport.closed)
        XCTAssertTrue(audio.stopped)
    }

    func testEndIsCleanAndOnce() {
        let call = liveCall()
        transport.receive(["type": "response.output_audio_transcript.delta", "item_id": "a1", "delta": "Half a sent"])
        call.end()
        call.end()
        XCTAssertEqual(call.phase, .ended)
        XCTAssertEqual(ended, [.user])
        XCTAssertTrue(transport.closed)
        XCTAssertTrue(audio.stopped)
        // The unfinished agent sentence is kept for the summary.
        XCTAssertEqual(call.transcript.map(\.text), ["Half a sent"])
        // Nothing after the end moves the call.
        transport.receive(["type": "input_audio_buffer.speech_started"])
        XCTAssertEqual(call.phase, .ended)
    }

    func testDroppedSocketFailsWithError() {
        let call = liveCall()
        transport.drop()
        XCTAssertEqual(call.phase, .failed("The call's connection dropped."))
        XCTAssertEqual(ended, [.error])
        XCTAssertTrue(audio.stopped)
    }

    func testMicFailureFailsTheCall() {
        let call = makeCall()
        audio.startError = RealtimeAudioError.noMicrophone
        call.start()
        transport.receive(["type": "session.created"])
        XCTAssertEqual(call.phase, .failed("The microphone isn't available."))
        XCTAssertEqual(ended, [.error])
        XCTAssertTrue(transport.closed)
    }

    func testErrorBeforeSessionFailsAndNeverShowsTheSecret() {
        let call = makeCall()
        call.start()
        transport.receive(["type": "error", "error": ["message": "Invalid key ek_test_secret_123"]])
        guard case .failed(let message) = call.phase else { return XCTFail("expected failed, got \(call.phase)") }
        XCTAssertFalse(message.contains("ek_test_secret_123"))
        XCTAssertFalse(transport.sentText.joined().contains("ek_test_secret_123"))
    }

    func testErrorDuringTheCallIsNotFatalAndUnknownEventsAreIgnored() {
        let call = liveCall()
        transport.receive(["type": "error", "error": ["message": "Cancellation failed: no active response found"]])
        transport.receive(["type": "rate_limits.updated", "rate_limits": []])
        transport.receive(["no": "type"])
        XCTAssertEqual(call.phase, .listening)
    }

    func testDemoCallIsScripted() async throws {
        let call = RealtimeCall.demo(speed: 50)
        call.start()
        await waitUntilAsync(timeout: 5) { call.transcript.count >= 2 }
        XCTAssertEqual(call.transcript.first?.who, .agent)
        call.end()
        XCTAssertEqual(call.phase, .ended)
    }

    private func waitUntilAsync(timeout: TimeInterval, _ condition: () -> Bool) async {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if condition() { return }
            try? await Task.sleep(nanoseconds: 10_000_000)
        }
        XCTFail("timed out")
    }
}
