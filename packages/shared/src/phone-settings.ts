/**
 * The iPhone's Settings page (docs/API.md "Phone settings"): `GET /api/settings/phone` → `PhoneSettings`,
 * `PUT /api/settings/phone` with a `PhoneSettingsUpdate` → the new `PhoneSettings`. Both are on the phone's LAN
 * allowlist; the Mac keeps its own, wider routes (`/api/settings`, `/api/orchestrator/*`, `/api/instabox*`).
 *
 * A projection, not a copy: it carries no secret (API keys, endpoint tokens, Instabox Secrets are only ever "set / not
 * set"), no endpoint URL can be written, and no Instabox sign-in code or account e-mail is sent. Swift mirror:
 * `mac/…/Models/PhoneSettings.swift` (compiled into the phone too).
 */
import type { HarnessSettings, TabAgentKind } from './index.ts';
import type { OrchestratorDriver, OrchestratorHarness } from './orchestrator-harness.ts';

export interface PhoneSettings {
  /** The primary harness per level (`HarnessSettings`): what new agents and new Workers start on. */
  agents: HarnessSettings;
  /** Every value `agents.orchestrator` / `agents.worker` may take. */
  agentKinds: TabAgentKind[];
  orchestrator: PhoneOrchestratorSettings;
  /** Instabox (cloud boxes for Sessions); null when the server couldn't read it at all. */
  sandbox: PhoneSandboxSettings | null;
  /** The Supervisor may send instructions and open Workspaces (default true); false makes it read-only. Absent from an older server = true. */
  supervisorWrites: boolean;
}

/** The Workspace agent (orchestrator): its harness and model. */
export interface PhoneOrchestratorSettings {
  /** The harness in effect (`OrchestratorHarnessStatus.harness`); the driver follows from it. */
  harness: OrchestratorHarness;
  driver: OrchestratorDriver;
  /** Every value `harness` may take. */
  harnesses: OrchestratorHarness[];
  /** Codex / Devin `--model` or eve's model override; null = the harness default. Claude: set from the Mac (Settings → General), not the phone. */
  model: string | null;
  /** Claude only: the Anthropic-compatible endpoint (Settings → Orchestrator on the Mac). Read-only on the phone except `model`. */
  endpoint: {
    /** "Anthropic" (no endpoint set) or the endpoint's host, e.g. "api.z.ai". Never a path or query. */
    provider: string;
    /** The model id the SDK runs; null = Claude Code's default. */
    model: string | null;
    /** Whether an endpoint token is saved (the token itself never leaves the Mac). */
    tokenSet: boolean;
    /** The model comes from `SHEPHRD_ORCHESTRATOR_MODEL` on the server and can't change from an app. */
    modelPinned: boolean;
  };
  /** eve (OpenAI-compatible): what it would run on. */
  eve: {
    /** The model eve runs when `model` is null. */
    defaultModel: string;
    /** The OpenAI-compatible endpoint's host, e.g. "api.subq.ai". */
    provider: string;
    /** Whether `SHEPHRD_EVE_API_KEY` / `SUBQ_API_KEY` is set. */
    keySet: boolean;
  };
}

/** Instabox, as the phone may see it: no account, sign-in code or Secret value. */
export interface PhoneSandboxSettings {
  /** The `instabox` CLI is installed on the server's machine. */
  installed: boolean;
  /** Signed in to Instabox. */
  signedIn: boolean;
  /** The GitHub and Claude Secrets a box needs. */
  githubSet: boolean;
  claudeSet: boolean;
  /** Signed in with both Secrets: `enabled` can be turned on. */
  ready: boolean;
  /** Run every Session the orchestrator starts in a box. */
  enabled: boolean;
  maxBoxes: number;
  dailyUsd: number;
  /** The inclusive caps the server accepts: `maxBoxes` 1…maxBoxesLimit (whole), `dailyUsd` above 0 up to dailyUsdLimit. */
  maxBoxesLimit: number;
  dailyUsdLimit: number;
  /** Shephrd's boxes alive now; null when unknown. */
  boxes: number | null;
  /** Why the last read failed (redacted), if it did. */
  error: string | null;
}

/**
 * Every field optional; an unknown field, a wrong type or an out-of-range value is a 400 and nothing is written.
 * Turning `sandbox.enabled` on while Instabox isn't `ready` is a 409, also before anything is written.
 */
export interface PhoneSettingsUpdate {
  agents?: Partial<HarnessSettings>;
  orchestrator?: {
    /** Switching harness clears `model` unless one is sent with it. */
    harness?: OrchestratorHarness;
    /** Codex / Devin / eve only (400 on Claude); null clears it. */
    model?: string | null;
    /** Claude's endpoint model; null clears it. 409 when the server env pins it. */
    endpointModel?: string | null;
  };
  sandbox?: {
    enabled?: boolean;
    maxBoxes?: number;
    dailyUsd?: number;
  };
}
