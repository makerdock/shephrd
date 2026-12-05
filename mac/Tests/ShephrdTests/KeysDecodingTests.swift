import XCTest
@testable import Shephrd

/// `GET /api/keys` as the server sends it (docs/API.md "Keys & secrets") decodes, including a newer server's store kind
/// and a key the server couldn't tell about (`set: null`).
final class KeysDecodingTests: XCTestCase {
    private let body = #"""
    {"keys":[
      {"id":"eve","title":"SubQ API key","name":"SUBQ_API_KEY","usedBy":["Workspace agent (eve)"],"set":true,"hint":"…SUBQ",
       "location":{"kind":"env-file","label":"Shephrd env file","path":"~/.shephrd/.env"},
       "sources":[{"kind":"server-env","label":"Server environment (SUBQ_API_KEY)","path":null}],
       "changedAt":1764930000000,"breaks":"eve can't start.","actions":{"set":true,"remove":true,"revoke":false},
       "revokeNote":null,"note":null},
      {"id":"instabox-secret-claude","title":"Claude token for boxes","name":"CLAUDE_CODE_OAUTH_TOKEN","usedBy":["Instabox"],
       "set":null,"hint":null,"location":null,"sources":[{"kind":"some-future-store","label":"Elsewhere","path":null}],
       "changedAt":null,"breaks":"x","actions":{"set":false,"remove":false,"revoke":false},"revokeNote":"Deletes it.","note":"Couldn't ask Instabox."},
      {"id":"file-0123456789ab","title":"STRIPE_TEST_KEY","name":"STRIPE_TEST_KEY","usedBy":["An agent (request_secret)"],"set":true,
       "hint":null,"location":{"kind":"project-env","label":"Env file","path":"~/w/.env"},"sources":[],"changedAt":null,"breaks":"x",
       "actions":{"set":true,"remove":true,"revoke":false},"revokeNote":null,"note":null}
    ],
    "devices":[{"id":"d1","name":"iPhone","createdAt":1,"lastSeenAt":null,"expiresAt":9999999999999,"revokedAt":null,"scope":"phone"}]}
    """#

    func testDecodes() throws {
        let s = try JSONDecoder().decode(KeysStatus.self, from: Data(body.utf8))
        XCTAssertEqual(s.keys.count, 3)
        XCTAssertEqual(s.keys[0].location?.display, "Shephrd env file · ~/.shephrd/.env")
        XCTAssertEqual(s.keys[0].hint, "…SUBQ")
        XCTAssertNotNil(s.keys[0].changedDate)
        XCTAssertNil(s.keys[1].set)
        XCTAssertEqual(s.keys[1].sources.first?.kind, "some-future-store")
        XCTAssertTrue(s.keys[2].isFileKey)
        XCTAssertFalse(s.keys[0].isFileKey)
        XCTAssertTrue(s.devices[0].isActive())
    }

    func testRequestsCarryNoMoreThanTheValue() throws {
        let set = try JSONSerialization.jsonObject(with: JSONEncoder().encode(KeySetRequest(value: "v"))) as? [String: Any]
        XCTAssertEqual(set?.keys.sorted(), ["value"])
        let revoke = try JSONSerialization.jsonObject(with: JSONEncoder().encode(KeyRevokeRequest())) as? [String: Any]
        XCTAssertEqual(revoke?["confirm"] as? Bool, true)
    }
}
