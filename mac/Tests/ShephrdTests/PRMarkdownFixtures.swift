import Foundation

/// Comments as bots write them, for `PRMarkdownTests`. The Vercel one is rebuilt from a screenshot of makerdock/waykit
/// PR #2 (an icon link in the Project cell, a status icon next to the "Ready" link, a "Request Review" link below).
enum PRMarkdownFixtures {
    static let vercelComment = """
    [vc]: #abc123
    <!-- vercel-deploy-comment -->
    **The latest updates on your projects**. Learn more about [Vercel for GitHub](https://vercel.link/github-learn-more).

    | Project | Deployment | Actions | Updated (UTC) |
    | :--- | :----- | :------ | :------ |
    | <a href="https://vercel.com/makerdock/rerun-web"><img width="14" height="14" alt="" src="https://vercel.com/api/rerun-web.png"></a> rerun-web | <a href="https://vercel.com/makerdock/rerun-web/abc"><img alt="Ready" src="https://vercel.com/static/status/ready.svg"></a> [Ready](https://vercel.com/makerdock/rerun-web/abc) | [Preview](https://rerun-web-git-fix.vercel.app), [Comments](https://vercel.live/open-feedback/rerun-web-git-fix.vercel.app?via=pr-comment-feedback-link) | Dec 29, 2026 2:31pm |

    [Request Review](https://vercel.com/vercel-agent/request-review?owner=makerdock&repo=waykit&pr=2)
    """

    /// The same cell written as markdown, with a `<picture>` (a dark and a light source) inside the link.
    static let pictureBadge = """
    <a href="https://github.com/o/r/actions"><picture><source media="(prefers-color-scheme: dark)" srcset="https://x.io/dark.png"><img alt="Build passing" width="90" height="20" src="https://x.io/light.png"></picture></a><br>
    <sub>Reviewed by <a href="https://example.com/bot">Bot</a></sub>
    """

    static let codexSummary = """
    <!-- {"commit_sha":"abc"} -->
    ### Codex Review: Didn't find any major issues. :tada:

    <details> <summary>ℹ️ About Codex in GitHub</summary>
    <br/>

    [Your team has set up Codex to review pull requests in this repo](https://developers.openai.com/codex/integrations/github). Reviews are triggered when you
    - Open a pull request for review
    - Mark a draft as ready
    - Comment "@codex review".

    If Codex has suggestions, it will comment; otherwise it will react with 👍.
    </details>
    """
}
