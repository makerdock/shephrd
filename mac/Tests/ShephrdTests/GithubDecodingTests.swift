import XCTest
@testable import Shephrd

/// "Add a Workspace from GitHub" on the wire (packages/shared `github.ts`): owners with an org that needs access, a repo
/// page with an already-added repo, a clone job, and leniency for values a newer server might send.
final class GithubDecodingTests: XCTestCase {
    func testOwnersDecode() throws {
        let json = """
        {"status": "signed-in", "viewer": "octo", "codeDir": "/Users/o/Documents/code", "owners": [
          {"login": "octo", "name": "Octo", "avatarUrl": "https://a/o", "kind": "user", "access": "ok", "accessHint": null, "accessUrl": null},
          {"login": "acme", "name": null, "avatarUrl": null, "kind": "org", "access": "sso",
           "accessHint": "acme uses single sign-on.", "accessUrl": "https://github.com/orgs/acme/sso"},
          {"login": "next", "name": null, "avatarUrl": null, "kind": "team", "access": "future", "accessHint": null, "accessUrl": null}]}
        """
        let o = try JSONDecoder().decode(GithubOwners.self, from: Data(json.utf8))
        XCTAssertEqual(o.status, .signedIn)
        XCTAssertEqual(o.owners.map(\.canList), [true, false, false])
        XCTAssertEqual(o.owners[2].kind, .unknown)
        XCTAssertEqual(o.owners[2].access, .unknown)
        let out = try JSONDecoder().decode(GithubOwners.self, from: Data(#"{"status": "signed-out", "viewer": null}"#.utf8))
        XCTAssertEqual(out.status, .signedOut)
        XCTAssertTrue(out.owners.isEmpty)
        XCTAssertNil(out.codeDir)
    }

    @MainActor func testCloneOutlivesTheTabAndKeepsItsFailure() async {
        let clone = GithubCloneFlow()
        clone.job = GithubFixtures.job(.cloning, phase: "Downloading", percent: 10)
        var reads = 0
        let id = await clone.follow(every: .milliseconds(1)) { _ in
            reads += 1
            // One dropped poll on the way is not a failure.
            if reads == 1 { throw URLError(.timedOut) }
            return GithubFixtures.job(reads < 4 ? .cloning : .failed, error: reads < 4 ? nil : "The disk is full.")
        }
        XCTAssertNil(id)
        XCTAssertEqual(clone.job?.error, "The disk is full.")
        XCTAssertFalse(clone.running)

        clone.job = GithubFixtures.job(.cloning)
        let lost = await clone.follow(every: .milliseconds(1)) { _ in throw URLError(.timedOut) }
        XCTAssertNil(lost)
        XCTAssertNil(clone.job)
        XCTAssertNotNil(clone.error)
    }

    func testRepoPageAndJobDecode() throws {
        let page = """
        {"owner": "octo", "query": "", "page": 1, "perPage": 30, "total": 2, "hasMore": false, "truncated": true, "repos": [
          {"fullName": "octo/web", "owner": "octo", "name": "web", "description": "Site", "private": true, "fork": false,
           "archived": false, "pushedAt": 1790000000000, "defaultBranch": "main",
           "workspace": {"state": "open", "workspaceId": "w1", "root": "/Users/o/code/web"}},
          {"fullName": "octo/empty", "owner": "octo", "name": "empty", "description": null, "private": false, "fork": true,
           "archived": true, "pushedAt": null, "defaultBranch": null, "workspace": null}]}
        """
        let p = try JSONDecoder().decode(GithubRepoPage.self, from: Data(page.utf8))
        XCTAssertEqual(p.repos.first?.workspace?.state, .open)
        XCTAssertEqual(p.repos.last?.fork, true)
        XCTAssertEqual(AddWorkspaceGitHub.pushed(nil), "Empty repo")
        XCTAssertEqual(AddWorkspaceGitHub.count(p), "2 repos · most recently pushed first · older repos aren’t listed; add those by URL")

        let job = """
        {"id": "j1", "fullName": "octo/web", "state": "cloning", "phase": "Downloading", "percent": 42, "dest": "/Users/o/code/web",
         "reused": false, "workspaceId": null, "error": null, "startedAt": 1}
        """
        let j = try JSONDecoder().decode(GithubCloneJob.self, from: Data(job.utf8))
        XCTAssertEqual(AddWorkspaceGitHub.title(j), "Cloning octo/web…")
        XCTAssertEqual(AddWorkspaceGitHub.detail(j, home: "/Users/o"), "Downloading · 42% · into ~/code/web")
    }
}
