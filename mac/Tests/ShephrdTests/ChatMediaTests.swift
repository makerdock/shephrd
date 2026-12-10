import XCTest
@testable import Shephrd

final class ChatMediaTests: XCTestCase {
    private func media(_ segs: [ChatMediaSegment]) -> [ChatMedia] {
        segs.flatMap { s -> [ChatMedia] in if case .media(let m) = s { return m } else { return [] } }
    }
    private func texts(_ segs: [ChatMediaSegment]) -> [String] {
        segs.compactMap { s in if case .text(let t) = s { return t } else { return nil } }
    }

    func testMarkdownImagesOnTheirOwnLinesBecomeOneGroup() {
        let text = """
        Two directions for the Overview:

        ![Overview redesign, option A (Mac)](/Users/me/.shephrd/worktrees/x/direction-a.png)
        ![(iPhone)](/Users/me/.shephrd/worktrees/x/direction-a-phone.png)

        Which one?
        """
        let segs = ChatMediaParser.segments(text)
        XCTAssertEqual(segs.count, 3)
        XCTAssertEqual(texts(segs), ["Two directions for the Overview:\n", "Which one?"])
        let m = media(segs)
        XCTAssertEqual(m.map(\.alt), ["Overview redesign, option A (Mac)", "(iPhone)"])
        XCTAssertEqual(m.map(\.kind), [.image, .image])
        XCTAssertEqual(m[0].localPath, "/Users/me/.shephrd/worktrees/x/direction-a.png")
    }

    func testBarePathsAndURLs() {
        let segs = ChatMediaParser.segments("""
        - /tmp/claude-1/shot one@2x.png
        - ~/Desktop/clip.mov
        https://example.com/a/b.webp?x=1
        """)
        let m = media(segs)
        XCTAssertEqual(m.map(\.src), ["/tmp/claude-1/shot one@2x.png", "~/Desktop/clip.mov", "https://example.com/a/b.webp?x=1"])
        XCTAssertEqual(m.map(\.kind), [.image, .video, .image])
        XCTAssertTrue(m[2].isRemote)
        XCTAssertEqual(texts(segs), [])
    }

    func testPathInProseStaysInTheTextAndShowsAfterIt() {
        let segs = ChatMediaParser.segments("I saved it to /tmp/claude-1/a.png and opened the PR.")
        XCTAssertEqual(segs, [.text("I saved it to /tmp/claude-1/a.png and opened the PR."),
                              .media([ChatMedia(src: "/tmp/claude-1/a.png", alt: "", kind: .image)])])
    }

    func testMarkdownImageInProseLeavesTheWords() {
        let segs = ChatMediaParser.segments("Option A: ![a](https://x.dev/a.jpg) looks best")
        XCTAssertEqual(texts(segs), ["Option A: looks best"])
        XCTAssertEqual(media(segs).map(\.alt), ["a"])
    }

    func testNotInCodeOrPlainLinks() {
        let text = """
        Run `open /tmp/claude-1/a.png` or see [the shot](/tmp/claude-1/b.png).
        ```
        /tmp/claude-1/c.png
        ![x](/tmp/claude-1/d.png)
        ```
        """
        XCTAssertEqual(media(ChatMediaParser.segments(text)), [])
        XCTAssertEqual(ChatMediaParser.segments("no media here"), [.text("no media here")])
        XCTAssertEqual(media(ChatMediaParser.segments("version 1.png is not a path; a/b.png neither")), [])
    }

    func testExistsFiltersBarePathsOnly() {
        let segs = ChatMediaParser.segments("/nope/a.png\n![b](/nope/b.png)", exists: { _ in false })
        XCTAssertEqual(media(segs).map(\.src), ["/nope/b.png"])
    }

    func testDuplicatesAndServerURLs() {
        let segs = ChatMediaParser.segments("![a](/api/media?path=%2Ftmp%2Fclaude-1%2Fv.mp4)\n/tmp/claude-1/x.png\n/tmp/claude-1/x.png")
        let m = media(segs)
        XCTAssertEqual(m.count, 2)
        XCTAssertEqual(m[0].kind, .video)
        XCTAssertEqual(m[0].localPath, "/tmp/claude-1/v.mp4")
        XCTAssertEqual(m[1].caption, "/tmp/claude-1/x.png")
    }

    func testAngleBracketSourceWithSpaces() {
        let m = ChatMediaParser.media(in: "![shot](</Users/me/Library/Application Support/CleanShot/a b.png>)")
        XCTAssertEqual(m.first?.localPath, "/Users/me/Library/Application Support/CleanShot/a b.png")
    }
}

final class ChatMediaLayoutTests: XCTestCase {
    func testRemovingBarePathsFromYourMessage() {
        let text = "The Overview shows images as text, see /tmp/claude-1/CleanShot at 1@2x.png"
        let m = ChatMediaParser.media(in: text)
        XCTAssertEqual(ChatMediaParser.removingBare(text, m), "The Overview shows images as text, see")
    }

    func testThumbnailSizeKeepsAspectWithinBounds() {
        XCTAssertEqual(MediaLayout.size(pixels: CGSize(width: 2880, height: 1800)), CGSize(width: 480, height: 300))
        XCTAssertEqual(MediaLayout.size(pixels: CGSize(width: 1179, height: 2556)), CGSize(width: 166, height: 360))
        XCTAssertEqual(MediaLayout.size(pixels: CGSize(width: 200, height: 100)), CGSize(width: 100, height: 50))
        XCTAssertEqual(MediaLayout.size(pixels: nil), CGSize(width: 480, height: 270))
    }
}

final class ChatMediaAttentionTests: XCTestCase {
    func testLocalFilesGoThroughTheMediaRouteEncoded() {
        let m = ChatMedia(src: "/tmp/claude-1/a+b & c.png", alt: "", kind: .image)
        XCTAssertEqual(m.attention?.url, "/api/media?path=%2Ftmp%2Fclaude-1%2Fa%2Bb%20%26%20c.png")
        XCTAssertEqual(m.attention?.isLocal, true)
        XCTAssertEqual(ChatMedia(src: "/api/media?path=%2Ftmp%2Fclaude-1%2Fv.mp4", alt: "", kind: .video).attention?.url,
                       "/api/media?path=%2Ftmp%2Fclaude-1%2Fv.mp4")
    }

    func testRemoteIsHttpsOnly() {
        XCTAssertEqual(ChatMedia(src: "https://x.dev/a.png", alt: "", kind: .image).attention?.url, "https://x.dev/a.png")
        XCTAssertNil(ChatMedia(src: "http://x.dev/a.png", alt: "", kind: .image).attention)
    }

    /// A message with attachments as the server sends it (`withAttachments`, server/src/uploads/uploads.ts): the text,
    /// a blank line, then each upload's path on its own line. The chats draw the images and keep only the words.
    func testUploadedAttachmentsDrawInline() {
        let text = "what's wrong with this screen?\n\n/Users/me/.shephrd/uploads/w13P/0a1b2c3d4e5f6789.jpg\n/Users/me/.shephrd/uploads/w13P/9f8e7d6c5b4a3210.png"
        let segs = ChatMediaParser.segments(text)
        let media = { (segs: [ChatMediaSegment]) in segs.flatMap { s -> [ChatMedia] in if case .media(let m) = s { return m } else { return [] } } }
        let texts = { (segs: [ChatMediaSegment]) in segs.compactMap { s -> String? in if case .text(let t) = s { return t } else { return nil } } }
        XCTAssertEqual(media(segs).map(\.localPath), ["/Users/me/.shephrd/uploads/w13P/0a1b2c3d4e5f6789.jpg", "/Users/me/.shephrd/uploads/w13P/9f8e7d6c5b4a3210.png"])
        XCTAssertEqual(media(segs).map(\.kind), [.image, .image])
        XCTAssertEqual(texts(segs).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }, ["what's wrong with this screen?"])
        XCTAssertEqual(media(segs)[0].attention?.url, "/api/media?path=%2FUsers%2Fme%2F.shephrd%2Fuploads%2Fw13P%2F0a1b2c3d4e5f6789.jpg")
    }

    /// The server swaps a chat image's local path for its stored copy and keeps the original in `from`
    /// (server/src/media/chat-media.ts): drawn from the copy, captioned with what the agent wrote.
    func testStoredChatImageRendersFromTheCopyWithTheOriginalCaption() {
        let src = "/api/media?path=%2FUsers%2Fme%2F.shephrd%2Fmedia%2Fabc123.png&from=%2Ftmp%2Fclaude-502%2Fs%2Fscratchpad%2Fbefore%20shot.png"
        let segs = ChatMediaParser.segments("![](\(src))\n\n![After](\(src))")
        let m = segs.flatMap { s -> [ChatMedia] in if case .media(let m) = s { return m } else { return [] } }
        XCTAssertEqual(m.count, 1, "the same source once")
        XCTAssertEqual(m[0].kind, ChatMediaKind.image)
        XCTAssertEqual(m[0].localPath, "/Users/me/.shephrd/media/abc123.png")
        XCTAssertEqual(m[0].originalPath, "/tmp/claude-502/s/scratchpad/before shot.png")
        XCTAssertEqual(m[0].caption, "/tmp/claude-502/s/scratchpad/before shot.png")
        XCTAssertEqual(m[0].fileName, "before shot.png")
        XCTAssertEqual(m[0].attention?.url, "/api/media?path=%2FUsers%2Fme%2F.shephrd%2Fmedia%2Fabc123.png")
    }

    func testFileNameForThePlaceholder() {
        XCTAssertEqual(ChatMedia(src: "/tmp/pr70-shots/before.png", alt: "Before", kind: .image).fileName, "before.png")
        XCTAssertNil(ChatMedia(src: "/tmp/pr70-shots/before.png", alt: "", kind: .image).originalPath)
        XCTAssertEqual(ChatMedia(src: "https://example.com/a/b.png?x=1", alt: "", kind: .image).fileName, "b.png")
    }
}

/// Full-size viewer: a click outside the image closes it, a click on the image doesn't.
final class ChatMediaViewerTests: XCTestCase {
    /// An 800×600 viewer with a 200×100 image centred at 100%, as the overlay lays it out.
    private func viewer() -> ViewerScrollView {
        let v = ViewerScrollView(frame: NSRect(x: 0, y: 0, width: 800, height: 600))
        v.contentView = CenteringClipView()
        v.allowsMagnification = true
        v.documentView = NSImageView(frame: NSRect(x: 0, y: 0, width: 200, height: 100))
        v.tile()
        v.contentView.scroll(to: v.contentView.constrainBoundsRect(v.contentView.bounds).origin)
        return v
    }

    private func click(_ p: NSPoint) -> NSEvent {
        NSEvent.mouseEvent(with: .leftMouseDown, location: p, modifierFlags: [], timestamp: 0, windowNumber: 0,
                           context: nil, eventNumber: 0, clickCount: 1, pressure: 1)!
    }

    func testViewerClickOnTheBackdropClosesIt() {
        let v = viewer()
        var closed = 0
        v.onClose = { closed += 1 }
        v.mouseDown(with: click(NSPoint(x: 20, y: 20)))
        XCTAssertEqual(closed, 1)
    }

    func testViewerTellsTheImageFromTheBackdrop() {
        let v = viewer()
        XCTAssertFalse(v.isBackground(NSPoint(x: 400, y: 300)), "the image's centre")
        XCTAssertTrue(v.isBackground(NSPoint(x: 20, y: 20)), "a corner of the dark area")
        XCTAssertTrue(v.isBackground(NSPoint(x: 400, y: 580)), "above the image")
        XCTAssertTrue(v.isBackground(NSPoint(x: 780, y: 300)), "beside the image")
    }

    // MARK: Needs-you cards draw their media as chat media

    func testCardMediaBecomesChatMedia() throws {
        let stored = AttentionMedia(kind: "image", url: "/api/media?path=%2Fdata%2Fmedia%2Fab12.png&from=%2Ftmp%2Fclaude-1%2Fs%2Fafter.png",
                                    caption: nil, width: 1200, height: 800, source: "pr")
        let m = ChatMedia(attention: stored)
        XCTAssertEqual(m.kind, .image)
        XCTAssertEqual(m.localPath, "/data/media/ab12.png", "This Mac reads the stored copy from disk")
        XCTAssertEqual(m.originalPath, "/tmp/claude-1/s/after.png")
        XCTAssertEqual(m.fileName, "after.png", "the placeholder names the original")
        XCTAssertEqual(m.caption, "/tmp/claude-1/s/after.png")
        XCTAssertEqual(ChatMediaCache().pixelSize(m), CGSize(width: 1200, height: 800), "the card's size, before any bytes")

        let json = #"{"kind":"image","url":"/api/media?path=unsaved%2Fa.png","source":"report","unavailable":"Image not kept: no such file"}"#
        let unsaved = try JSONDecoder().decode(AttentionMedia.self, from: Data(json.utf8))
        XCTAssertEqual(ChatMedia(attention: unsaved).unavailable, "Image not kept: no such file", "the placeholder says why the server couldn't keep it")
        XCTAssertNil(m.unavailable)

        let captioned = ChatMedia(attention: AttentionMedia(kind: "video", url: "https://github.com/user-attachments/assets/abc", caption: "Flow"))
        XCTAssertEqual(captioned.kind, .video)
        XCTAssertEqual(captioned.caption, "Flow")
        XCTAssertNil(captioned.localPath)
    }

    func testServedCardMediaIsFetchedFromTheServer() {
        let art = ChatMedia(attention: AttentionMedia(kind: "image", url: "/api/artifacts/art-1/shots/a%20b.png", caption: "a b.png"))
        XCTAssertTrue(art.isServed)
        XCTAssertNil(art.localPath, "not a file on this disk")
        XCTAssertEqual(art.attention?.url, "/api/artifacts/art-1/shots/a%20b.png")
        let api = APIClient(baseURL: URL(string: "http://127.0.0.1:4848/api")!, token: nil, fingerprint: nil, isRemote: false)
        XCTAssertEqual(art.remoteURL(on: api)?.absoluteString, "http://127.0.0.1:4848/api/artifacts/art-1/shots/a%20b.png")
        XCTAssertFalse(ChatMedia(src: "/api/media?path=%2Fx.png", alt: "", kind: .image).isServed)
        XCTAssertFalse(ChatMedia(src: "/Users/me/x.png", alt: "", kind: .image).isServed)
    }

    func testStoredGithubImageIsCaptionedByItsFileName() {
        // A private repo's PR image the server fetched and stored (github-media.ts): `from` is the GitHub URL.
        let from = "https://raw.githubusercontent.com/acme/app/8e2e0e5/docs/screens/calling/mac%20you-speaking.png"
        let url = "/api/media?path=%2FUsers%2Fme%2F.shephrd%2Fmedia%2Fd66e.png&from=" + from.addingPercentEncoding(withAllowedCharacters: .alphanumerics)!
        let m = ChatMedia(attention: AttentionMedia(kind: "image", url: url, caption: nil))
        XCTAssertEqual(m.localPath, "/Users/me/.shephrd/media/d66e.png")
        XCTAssertEqual(m.fileName, "mac you-speaking.png")
        XCTAssertEqual(m.caption, "mac you-speaking.png", "not the URL mangled as a path")
    }

    func testCardMediaListIsDedupedInOrder() {
        let a = AttentionMedia(kind: "image", url: "/api/media?path=%2Fa.png", caption: "A")
        let b = AttentionMedia(kind: "image", url: "https://example.com/b.png", caption: "B")
        XCTAssertEqual(ChatMedia.card([a, b, a]).map(\.alt), ["A", "B"])
    }
}

/// The viewer's first line: where an image came from (`MediaOrigin`).
final class MediaOriginTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_800_000_000)
    private func ms(_ ago: TimeInterval) -> Double { (now.timeIntervalSince1970 - ago) * 1000 }

    func testSessionLineLeadsWithTheSessionAndItsStart() throws {
        let o = MediaOrigin(session: "Fix login", workspace: "shephrd", startedAt: ms(7200), sentAt: ms(30))
        XCTAssertEqual(o.title, "Fix login · shephrd")
        let text = try XCTUnwrap(o.whenText(now: now))
        XCTAssertTrue(text.hasPrefix("Started ") && text.contains("2"), text)
        XCTAssertNotNil(o.whenHelp(now: now))
    }

    func testWorkspaceAgentChatShowsTheWorkspaceAndWhenItWasSent() {
        let o = MediaOrigin(session: nil, workspace: "shephrd", startedAt: nil, sentAt: ms(300))
        XCTAssertEqual(o.title, "shephrd")
        let text = o.whenText(now: now) ?? ""
        XCTAssertTrue(text.hasPrefix("Sent ") && text.contains("5"), text)
    }

    func testJustNowNameRepeatedAndEmpty() {
        XCTAssertEqual(MediaOrigin(session: "x", workspace: nil, startedAt: ms(10)).whenText(now: now), "Started just now")
        XCTAssertEqual(MediaOrigin(session: "shephrd", workspace: "shephrd").title, "shephrd", "a Session named like its Workspace says it once")
        XCTAssertTrue(MediaOrigin(session: nil, workspace: " ").isEmpty)
    }
}
