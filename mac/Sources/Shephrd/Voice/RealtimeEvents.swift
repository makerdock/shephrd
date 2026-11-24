import Foundation

/// The OpenAI Realtime (GA) events the call engine sends and reads, as plain JSON dictionaries.
/// Kept free of app types so the file compiles into the Mac and the iPhone app alike.
///
/// Client → server: `input_audio_buffer.append`, `input_audio_buffer.clear`, `conversation.item.create`,
/// `conversation.item.truncate`, `response.create`, `response.cancel`.
/// Server → client (read by `RealtimeCall`): `session.created`, `session.updated`, `input_audio_buffer.speech_started`,
/// `input_audio_buffer.speech_stopped`, `conversation.item.input_audio_transcription.delta` / `.completed`,
/// `response.created`, `response.output_audio.delta`, `response.output_audio_transcript.delta` / `.done`,
/// `response.function_call_arguments.done`, `response.done`, `error`. Anything else is ignored.
enum RealtimeEvents {
    static func appendAudio(_ pcm16: Data) -> [String: Any] {
        ["type": "input_audio_buffer.append", "audio": pcm16.base64EncodedString()]
    }

    static func clearInput() -> [String: Any] {
        ["type": "input_audio_buffer.clear"]
    }

    /// Trims an agent audio item to what the user actually heard (barge-in).
    static func truncate(itemId: String, audioEndMs: Int) -> [String: Any] {
        ["type": "conversation.item.truncate", "item_id": itemId, "content_index": 0, "audio_end_ms": max(0, audioEndMs)]
    }

    static func functionOutput(callId: String, output: String) -> [String: Any] {
        ["type": "conversation.item.create",
         "item": ["type": "function_call_output", "call_id": callId, "output": output] as [String: Any]]
    }

    /// A typed user turn (the call screen's keyboard button).
    static func userText(_ text: String) -> [String: Any] {
        ["type": "conversation.item.create",
         "item": ["type": "message", "role": "user",
                  "content": [["type": "input_text", "text": text]]] as [String: Any]]
    }

    static func responseCreate() -> [String: Any] { ["type": "response.create"] }
    static func responseCancel() -> [String: Any] { ["type": "response.cancel"] }

    /// JSON text for the socket; nil only if the dictionary holds something JSON can't carry.
    static func encode(_ event: [String: Any]) -> String? {
        guard JSONSerialization.isValidJSONObject(event),
              let data = try? JSONSerialization.data(withJSONObject: event, options: [.sortedKeys]) else { return nil }
        return String(data: data, encoding: .utf8)
    }

    /// One server event; nil for anything that isn't a JSON object with a `type`.
    static func decode(_ text: String) -> (type: String, body: [String: Any])? {
        guard let data = text.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = obj["type"] as? String else { return nil }
        return (type, obj)
    }
}
