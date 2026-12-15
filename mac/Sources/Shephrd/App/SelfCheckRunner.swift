import Foundation

/// `Shephrd --self-check [--listen <seconds>]`: no window. Loads `GET /state`, runs the client-side coverage check,
/// reads `GET /audit`, listens to `/events` for a few seconds decoding every payload, prints one JSON summary to stdout
/// and exits 0 when nothing failed to decode and nothing is missing, 1 otherwise.
enum SelfCheckRunner {
    struct Summary: Encodable {
        var ok: Bool
        var server: String
        var selfCheck: SelfCheck?
        var audit: AuditSummary?
        var auditProblem: String?
        var events: [String: EventTally]
        /// `GET /agents/:paneId/content` for every agent and Worker, by `mode` (or `failed`).
        var contents: [String: Int] = [:]
        /// `GET /orchestrators/:id/workers` for every Orchestrator with Workers.
        var workers: EventTally = EventTally()
        /// `GET /workspaces/:id/agent` per Workspace (decoded / failed), with each agent's status.
        var workspaceAgents: EventTally = EventTally()
        var agentStatus: [String: String] = [:]
        /// `GET /workspaces/:id/attention` per Workspace, and the items by kind.
        var attention: EventTally = EventTally()
        var attentionItems: [String: Int] = [:]
        var decodeFailures: [String]
    }

    struct AuditSummary: Encodable {
        var ok: Bool?
        var herdr: AuditCounts?
        var shown: AuditCounts?
        var missing: Int
        var notes: [String]
    }

    struct EventTally: Encodable {
        var decoded = 0
        var failed = 0
    }

    static func runAndExit() -> Never {
        let done = DispatchSemaphore(value: 0)
        var code: Int32 = 1
        Task.detached {
            code = await run()
            done.signal()
        }
        done.wait()
        exit(code)
    }

    private static func listenSeconds() -> Double {
        let args = ProcessInfo.processInfo.arguments
        if let i = args.firstIndex(of: "--listen"), i + 1 < args.count, let n = Double(args[i + 1]) { return n }
        return 6
    }

    static func run() async -> Int32 {
        let api = APIClient()
        var failures: [String] = []
        var summary = Summary(ok: false, server: api.baseURL.absoluteString, events: [:], decodeFailures: [])

        // 1. State + client-side check.
        var state: FleetState?
        var stateJSON: Data?
        do {
            let data = try await api.raw("GET", "state")
            stateJSON = data
            do {
                state = try JSONDecoder().decode(FleetState.self, from: data)
                failures += DecodeDiagnostics.drainSkipped(type: "GET /state")
            } catch {
                failures.append(DecodeDiagnostics.describe(error, type: "GET /state"))
            }
        } catch {
            summary.decodeFailures = ["server unreachable: \(error.localizedDescription)"]
            print(json(summary))
            return 1
        }

        // 2. Server audit.
        do {
            let data = try await api.raw("GET", "audit")
            do {
                let a = try JSONDecoder().decode(AuditReport.self, from: data)
                summary.audit = AuditSummary(ok: a.ok, herdr: a.herdr, shown: a.shown, missing: a.missing.count, notes: a.notes)
            } catch { failures.append(DecodeDiagnostics.describe(error, type: "GET /audit")) }
        } catch {
            summary.auditProblem = error.localizedDescription
        }

        // 3. Every agent's content and every Project's Workers.
        if let state {
            for ws in state.workspaces {
                for o in ws.orchestrators {
                    for pane in o.agents.map(\.paneId) + o.spawned.map(\.paneId) {
                        do {
                            let content = try await api.content(paneId: pane)
                            failures += DecodeDiagnostics.drainSkipped(type: "GET /agents/\(pane)/content")
                            switch content {
                            case .transcript: summary.contents["transcript", default: 0] += 1
                            case .terminal: summary.contents["terminal", default: 0] += 1
                            case .offline: summary.contents["offline", default: 0] += 1
                            }
                        } catch APIClient.APIError.decoding(let line) {
                            summary.contents["failed", default: 0] += 1
                            failures.append(line)
                        } catch {
                            summary.contents["unavailable", default: 0] += 1
                        }
                    }
                    if !o.spawned.isEmpty {
                        do { _ = try await api.workers(orchestratorId: o.id); summary.workers.decoded += 1 } catch APIClient.APIError.decoding(let line) {
                            summary.workers.failed += 1
                            failures.append(line)
                        } catch { summary.workers.failed += 1 }
                    }
                }
            }
        }

        // 4. Each Workspace's headless agent and Needs-you feed.
        for ws in state?.workspaces ?? [] {
            do {
                let a = try await api.workspaceAgent(ws.id)
                let skipped = DecodeDiagnostics.drainSkipped(type: "GET /workspaces/\(ws.id)/agent")
                failures += skipped
                summary.workspaceAgents.decoded += 1
                summary.agentStatus[ws.id] = a.agent.status.rawValue
            } catch APIClient.APIError.decoding(let line) {
                summary.workspaceAgents.failed += 1
                failures.append(line)
            } catch { summary.workspaceAgents.failed += 1; failures.append("GET /workspaces/\(ws.id)/agent: \(error.localizedDescription)") }
            do {
                let items = try await api.attention(ws.id)
                failures += DecodeDiagnostics.drainSkipped(type: "GET /workspaces/\(ws.id)/attention")
                summary.attention.decoded += 1
                for i in items { summary.attentionItems[i.kind.rawValue, default: 0] += 1 }
            } catch APIClient.APIError.decoding(let line) {
                summary.attention.failed += 1
                failures.append(line)
            } catch { summary.attention.failed += 1; failures.append("GET /workspaces/\(ws.id)/attention: \(error.localizedDescription)") }
        }

        // 5. Every SSE event for a few seconds.
        let tallies = await listen(api: api, seconds: listenSeconds(), failures: &failures)
        summary.events = tallies

        for f in failures { DecodeDiagnostics.log(f) }
        let check = Coverage.check(raw: stateJSON, decoded: state, decodeFailures: failures)
        summary.selfCheck = check
        summary.decodeFailures = failures
        summary.ok = check.ok && (summary.audit?.missing ?? 0) == 0
        print(json(summary))
        return summary.ok ? 0 : 1
    }

    private static func listen(api: APIClient, seconds: Double, failures: inout [String]) async -> [String: EventTally] {
        var tallies: [String: EventTally] = [:]
        var req = api.request("GET", "events")
        req.timeoutInterval = seconds + 5
        let deadline = Date().addingTimeInterval(seconds)
        // Collect lines on a child task, stop it at the deadline.
        let collector = Task { () -> [Data] in
            var out: [Data] = []
            guard let (bytes, _) = try? await URLSession.shared.bytes(for: req) else { return out }
            do {
                for try await line in bytes.lines {
                    if Task.isCancelled || Date() > deadline { break }
                    if line.hasPrefix("data:"), let d = line.dropFirst(5).trimmingCharacters(in: .whitespaces).data(using: .utf8) { out.append(d) }
                }
            } catch {}
            return out
        }
        // `bytes.lines` only yields when a line arrives; cancel after the deadline so a quiet stream ends too.
        Task { try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000)); collector.cancel() }
        let payloads = await collector.value
        for data in payloads {
            let type = DecodeDiagnostics.eventType(data)
            do {
                _ = try JSONDecoder().decode(ServerEvent.self, from: data)
                let skipped = DecodeDiagnostics.drainSkipped(type: type)
                failures += skipped
                tallies[type, default: EventTally()].decoded += 1
                tallies[type, default: EventTally()].failed += skipped.isEmpty ? 0 : 1
            } catch {
                tallies[type, default: EventTally()].failed += 1
                failures.append(DecodeDiagnostics.describe(error, type: type))
            }
        }
        return tallies
    }

    private static func json<T: Encodable>(_ v: T) -> String {
        let enc = JSONEncoder()
        enc.outputFormatting = [.prettyPrinted, .sortedKeys]
        return (try? enc.encode(v)).flatMap { String(data: $0, encoding: .utf8) } ?? "{}"
    }
}
