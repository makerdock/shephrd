import AppKit
import SwiftUI

/// "Open board" on a PR card: a quiet icon that opens the PR's whiteboard.build board in the default browser. Nothing
/// at all when the PR has no repo and number to build the link from. Whiteboard signs in with GitHub, which an
/// embedded web view handles badly (popups, no shared session), so the browser is the one place it opens.
struct OpenBoardButton: View {
    var repo: String?
    var number: Int?
    var url: String

    var body: some View {
        if let board = WhiteboardLink.board(repo: repo, number: number, prURL: url) {
            Button { NSWorkspace.shared.open(board) } label: {
                Image(systemName: "rectangle.on.rectangle.angled").font(.system(size: 11.5, weight: .medium))
                    .frame(width: 24, height: 24)
            }
            .buttonStyle(CardIconButtonStyle())
            .fixedSize()
            .help(WhiteboardLink.help)
            .accessibilityLabel("Open board")
        }
    }
}
