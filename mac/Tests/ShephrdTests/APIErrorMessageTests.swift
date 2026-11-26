import XCTest
@testable import Shephrd

/// A failed request shows a sentence, never "HTTP 404: {json}": the server's own `{error}` text when it sent one,
/// else a plain line for the status.
final class APIErrorMessageTests: XCTestCase {
    private func text(_ status: Int, _ body: String) -> String {
        APIClient.APIError.http(status: status, body: body).localizedDescription
    }

    func testTheServersOwnMessageWins() {
        XCTAssertEqual(text(409, #"{"error":"that card was already answered"}"#), "That card was already answered")
    }

    func testNoRawStatusOrJSON() {
        for (status, body) in [(404, "<pre>Cannot GET /api/x</pre>"), (404, "{}"), (500, ""), (502, "Bad Gateway"),
                               (401, #"{"error":""}"#), (418, "teapot")] {
            let t = text(status, body)
            XCTAssertFalse(t.contains("HTTP"), t)
            XCTAssertFalse(t.contains("{") || t.contains("<"), t)
            XCTAssertFalse(t.isEmpty)
        }
        XCTAssertEqual(text(404, ""), "The server doesn't have that. It may be on an older version than this app.")
        XCTAssertEqual(text(503, ""), "The server ran into a problem. Try again in a moment.")
    }
}
