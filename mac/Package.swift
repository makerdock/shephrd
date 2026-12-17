// swift-tools-version:6.0
// Shephrd for macOS: a native SwiftUI dashboard over herdr coding-agent fleets.
// Talks to the TypeScript server in ../server over http://127.0.0.1:4848/api (docs/API.md).
import PackageDescription

let package = Package(
    name: "Shephrd",
    platforms: [.macOS(.v14)],
    dependencies: [
        // Thinking Orbs (MIT, github.com/yogesharc/thinking-orbs): the voice orb's dotted-sphere animations.
        .package(url: "https://github.com/yogesharc/thinking-orbs", from: "0.1.2"),
    ],
    targets: [
        .executableTarget(
            name: "Shephrd",
            dependencies: [.product(name: "ThinkingOrbs", package: "thinking-orbs")],
            path: "Sources/Shephrd",
            // The PR viewer's diff page (@pierre/diffs, built offline by web/pr-diff/build.sh; scripts/bundle.sh copies the
            // same folder into Shephrd.app/Contents/Resources/PRDiff).
            // The design canvas page (mac/web/canvas, owned by the page ticket; scripts/bundle.sh copies it to Contents/Resources/Canvas).
            resources: [.copy("Resources/PRDiff"), .copy("Resources/Canvas")],
            // Swift 5 language mode: the app is main-actor UI code plus a few URLSession tasks,
            // and strict Sendable checking adds noise without catching anything real here.
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
        // Unit tests for pure app logic (`swift test`): keyboard navigation, and the pure parsers (ChatRefs) through `@testable import Shephrd`.
        .testTarget(
            name: "ShephrdTests",
            dependencies: ["Shephrd"],
            path: "Tests/ShephrdTests",
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
    ]
)
