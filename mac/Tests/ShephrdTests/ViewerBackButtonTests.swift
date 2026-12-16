import AppKit
import SwiftUI
import XCTest
@testable import Shephrd

/// The PR and artifact viewers' header: a leading Back button (shown by the renders), ⌘[ stepping through page history before it closes.
@MainActor
final class ViewerBackButtonTests: XCTestCase {
    private let suite = "ViewerBackButtonTests"
    override func tearDown() { TestWindow.closeAll(); UserDefaults().removePersistentDomain(forName: suite) }

    private func store() -> AppStore {
        let p = UserDefaults(suiteName: suite)!
        p.removePersistentDomain(forName: suite)
        let s = AppStore(demo: true, prefs: p)
        DemoData.load(into: s)
        s.connection = .demo
        return s
    }

    private func artifact() -> Artifact {
        Artifact(id: "art-a1b2c3d4e5f6", workspaceId: "wA", orchestratorId: nil, ownerName: "Workspace agent",
                 title: "Plan: full-size reader", kind: .plan, format: .html, summary: nil, files: 1, bytes: 1000, version: 1,
                 createdAt: 0, updatedAt: 0, path: "/api/artifacts/art-a1b2c3d4e5f6/")
    }

    private func prViewer(_ s: AppStore, onClose: @escaping () -> Void = {}) -> some View {
        let ref = PRRef(url: "https://github.com/acme/app/pull/412", repo: "acme/app", number: 412, workspaceId: "wA", orchestratorId: "wA:t1")
        PRViewerFixtures.startTab = .conversation
        return PullRequestViewer(model: PRViewerModel(ref: ref, api: s.api, demo: true, detail: PRViewerFixtures.detail()), onClose: onClose)
            .environment(s)
    }

    /// `SNAPSHOT_DIR=… SNAPSHOT_TAG=before|after swift test --filter ViewerBackButtonTests/testRenders`
    func testRenders() throws {
        guard let dir = ProcessInfo.processInfo.environment["SNAPSHOT_DIR"] else { throw XCTSkip("no SNAPSHOT_DIR") }
        let tag = ProcessInfo.processInfo.environment["SNAPSHOT_TAG"] ?? "after"
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        for (name, size) in [("wide", NSSize(width: 1180, height: 520)), ("narrow", NSSize(width: 760, height: 520))] {
            for dark in [false, true] {
                let s = store()
                let views: [(String, AnyView)] = [
                    ("pr", AnyView(prViewer(s))),
                    ("artifact", AnyView(ArtifactViewer(artifact: artifact(), api: s.api, onClose: {}).environment(s))),
                ]
                for (kind, v) in views {
                    let root = v.environment(\.colorScheme, dark ? .dark : .light).environment(\.renderingSnapshot, true).frame(width: size.width, height: size.height)
                    let w = TestWindow.make(root, size: size, styleMask: [.borderless])
                    w.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
                    RunLoop.main.run(until: Date().addingTimeInterval(2.5))
                    let host = try XCTUnwrap(w.contentView)
                    host.layoutSubtreeIfNeeded()
                    let rep = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
                    host.cacheDisplay(in: host.bounds, to: rep)
                    try XCTUnwrap(rep.representation(using: .png, properties: [:]))
                        .write(to: out.appending(path: "\(kind)-\(name)-\(dark ? "dark" : "light")-\(tag).png"))
                    w.close()
                }
            }
        }
    }

    func testBackStepsThroughHistoryThenCloses() {
        XCTAssertEqual(ViewerBackAction.forCommandBracket(canGoBack: true), .pageBack)
        XCTAssertEqual(ViewerBackAction.forCommandBracket(canGoBack: false), .close)
    }
}
