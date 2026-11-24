import Foundation

/// The iPhone composer's send rules (Foundation only; compiled into the iPhone app through `mobile/project.yml` and
/// tested in the Mac's test target, `ComposerSendTests`).
///
/// A send is optimistic: the field is cleared the moment you submit (the message shows as a pending bubble) and the
/// keyboard goes down. If the send fails, the words come back into the field, ahead of anything typed since, with an
/// inline Retry, so a message is never lost and the composer is never left frozen waiting on the network.
enum ComposerSend {
    /// What a submit takes out of the field: the text to send, or nil when there is nothing to send (blank and no images).
    static func take(_ draft: String, hasAttachments: Bool = false) -> String? {
        let blank = draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return blank && !hasAttachments ? nil : draft
    }

    /// Return on the software keyboard sends, as plain Return does in the Mac's composer (`Composer.returnAction`).
    /// A multi-line `TextField` has no submit of its own: Return types a newline. So a single newline typed at the very
    /// end (`new == old + "\n"`) is a send; a newline typed mid-text, or a pasted or dictated block, stays as typed.
    static func returnSends(old: String, new: String) -> Bool {
        new.count == old.count + 1 && new.hasSuffix("\n") && new.hasPrefix(old)
    }

    /// The field after a failed send: the unsent words back, ahead of whatever was typed since (on its own line), so
    /// neither is lost. Nothing typed since: just the unsent words.
    static func restored(_ unsent: String, into draft: String) -> String {
        if draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return unsent }
        if draft == unsent || draft.hasPrefix(unsent) { return draft }
        return unsent + "\n" + draft
    }
}
