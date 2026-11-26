import XCTest
@testable import Shephrd

/// The remote-aware UI's pure parts: `AppStore.isRemote` comes from the active connection, and chat media on a remote
/// server is fetched from its `/api/media` route.
final class RemoteUITests: XCTestCase {
    private let remoteAPI = APIClient(baseURL: URL(string: "https://100.64.1.2:4849/api")!, token: "t", fingerprint: "ab", isRemote: true)

    private func defaults() -> UserDefaults {
        let name = "shephrd.tests.\(UUID().uuidString)"
        let d = UserDefaults(suiteName: name)!
        d.removePersistentDomain(forName: name)
        return d
    }

    /// Each store is on its own server (one per window's server, `StoreRegistry`): `isRemote` follows the store's
    /// `serverId`, not the connection used last, so a This Mac window stays This Mac while another window is on a box.
    @MainActor
    func testIsRemoteFollowsTheStoresServer() {
        let connections = ConnectionStore(defaults: defaults(), vault: MemoryVault())
        let local = AppStore(demo: false, connections: connections)
        XCTAssertFalse(local.isRemote)
        XCTAssertNil(local.remoteAPI)
        XCTAssertEqual(local.serverName, "This Mac")

        let box = ServerConnection(id: "uuid-1", name: "vps", baseURL: remoteAPI.baseURL, fingerprint: "ab", deviceId: "d", expiresAt: nil)
        XCTAssertTrue(connections.add(box, token: "t"))
        connections.activate("uuid-1")
        XCTAssertFalse(local.isRemote, "another window using the box doesn't move this store")
        let remote = AppStore(demo: false, connections: connections, serverId: "uuid-1")
        XCTAssertTrue(remote.isRemote)
        XCTAssertNotNil(remote.remoteAPI)
        XCTAssertEqual(remote.serverName, "vps")
        XCTAssertEqual(remote.api.baseURL, remoteAPI.baseURL)
    }

    func testRemoteURLForPathsAndMediaRoutes() {
        let abs = ChatMedia(src: "/tmp/claude-1/shot a+b.png", alt: "", kind: .image)
        XCTAssertEqual(abs.remoteURL(on: remoteAPI)?.absoluteString,
                       "https://100.64.1.2:4849/api/media?path=%2Ftmp%2Fclaude-1%2Fshot%20a%2Bb.png")
        // `~` is sent as written: the server expands it to its own home, not this Mac's.
        let home = ChatMedia(src: "~/x/clip.mp4", alt: "", kind: .video)
        XCTAssertEqual(home.remoteURL(on: remoteAPI)?.absoluteString, "https://100.64.1.2:4849/api/media?path=~%2Fx%2Fclip.mp4")
        let route = ChatMedia(src: "/api/media?path=%2Ftmp%2Fa.png", alt: "", kind: .image)
        XCTAssertEqual(route.remoteURL(on: remoteAPI)?.absoluteString, "https://100.64.1.2:4849/api/media?path=%2Ftmp%2Fa.png")
        // Web media loads as before.
        XCTAssertNil(ChatMedia(src: "https://example.com/a.png", alt: "", kind: .image).remoteURL(on: remoteAPI))
    }

    func testRemoteMediaFileExtension() {
        XCTAssertEqual(RemoteMediaFile.pathExtension(URL(string: "https://h:1/api/media?path=%2Ftmp%2Fa.MOV")!), "mov")
        XCTAssertEqual(RemoteMediaFile.pathExtension(URL(string: "https://h:1/api/files/clip.webm")!), "webm")
        XCTAssertEqual(RemoteMediaFile.pathExtension(URL(string: "https://h:1/api/media")!), "mp4")
    }

    @MainActor
    func testRemoteMediaFileLeavesLocalAndForeignURLs() async {
        let local = URL(string: "http://127.0.0.1:4848/api/media?path=%2Ftmp%2Fa.mp4")!
        let got = await RemoteMediaFile.shared.local(local, api: APIClient())
        XCTAssertEqual(got, local)
        let web = URL(string: "https://example.com/a.mp4")!
        let gotWeb = await RemoteMediaFile.shared.local(web, api: remoteAPI)
        XCTAssertEqual(gotWeb, web)
    }
}
