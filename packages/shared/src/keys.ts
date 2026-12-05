import type { LanDevice } from './lan.ts';

/**
 * Settings → Keys & secrets (docs/API.md "Keys & secrets"): every credential the server reads, from one registry
 * (`server/src/secrets/registry.ts`). Metadata only: no response carries a value. At most the last 4 characters of a
 * long value come back as `hint` (never on the phone's view).
 */

/**
 * Where a value lives:
 * - `server-env`: the server process's own environment (set where it was started; the app can't change it).
 * - `env-file`: Shephrd's env file (`SHEPHRD_ENV_FILE`, else `~/.shephrd/.env`), read on every use.
 * - `host-env-file`: `~/.config/shephrd/env`, the `EnvironmentFile` of a hosted server's systemd units.
 * - `app-file`: a JSON settings file in the data dir (`composio.json`, `orchestrator-model.json`), mode 600.
 * - `cli-login`: a CLI's own sign-in file (Instabox, NoMac, gh).
 * - `instabox-secret`: an Instabox Secret (held by Instabox; boxes get a placeholder).
 * - `project-env`: an env file a `request_secret` card wrote into (a worktree, a Workspace checkout, the data dir).
 * - `key-file`: a key file named by the server's environment (the APNs `.p8`).
 */
export type KeyStore = 'server-env' | 'env-file' | 'host-env-file' | 'app-file' | 'cli-login' | 'instabox-secret' | 'project-env' | 'key-file';

export interface KeyLocation {
  kind: KeyStore;
  /** "Shephrd env file", "Server environment", "Instabox Secrets"… */
  label: string;
  /** The file, `~`-abbreviated; null for the server's environment and Instabox. */
  path: string | null;
}

/** What can be done to a key from the Mac (each a full-scope route; the phone gets none). */
export interface KeyActions {
  /** `PUT /api/keys/:id`: set or replace the value (write-only). */
  set: boolean;
  /** `DELETE /api/keys/:id`: remove it here (the line, the field, the sign-in file). */
  remove: boolean;
  /** `POST /api/keys/:id/revoke`: revoke it at the provider (Instabox logout, an Instabox Secret deleted). */
  revoke: boolean;
}

export interface KeyEntry {
  /** Stable id: `eve`, `openai`, `composio`, `orchestrator-token`, `claude-token`, `instabox-api-key`, `instabox-login`,
   * `instabox-secret-claude`, `instabox-secret-github`, `nomac`, `github-cli`, `apns`, or `file-<hash>` for a key a
   * `request_secret` card saved. */
  id: string;
  /** "SubQ API key". */
  title: string;
  /** The variable or Secret name (`SUBQ_API_KEY`), or null for a sign-in. */
  name: string | null;
  /** What uses it: "Workspace agent (eve)", "Instabox", "NoMac"… */
  usedBy: string[];
  /** Set where it is read from; null when it couldn't be told (a CLI that isn't installed or didn't answer). */
  set: boolean | null;
  /** The last 4 characters of a value 16 characters or longer, as `…abcd`; else null. Never on the phone. */
  hint: string | null;
  /** Where the value in effect comes from; null while it isn't set. */
  location: KeyLocation | null;
  /** Every place it is looked for, in order (the first that has it wins). */
  sources: KeyLocation[];
  /** When it was last set or removed through Shephrd, else the file's modification time, in ms; null if unknown. */
  changedAt: number | null;
  /** What stops working without it. */
  breaks: string;
  actions: KeyActions;
  /** What Revoke does at the provider, when it can ("Signs this server out of Instabox: instabox logout"). */
  revokeNote: string | null;
  /** Anything else to know ("Set in the server's environment: change it where the server is started"). */
  note: string | null;
}

/** `GET /api/keys` (Mac) and `GET /api/keys/phone` (read-only, no hints). */
export interface KeysStatus {
  keys: KeyEntry[];
  /** Paired phones and Macs (`/api/lan`): revoke them with `POST /api/lan/devices/:id/revoke`. */
  devices: LanDevice[];
}

/** `PUT /api/keys/:id`. The value is written and never sent back. */
export interface KeySetRequest {
  value: string;
}

/** `POST /api/keys/:id/revoke`. `confirm` must be true: the app asks first. */
export interface KeyRevokeRequest {
  confirm: true;
}
