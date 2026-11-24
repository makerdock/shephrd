/**
 * The voice provider behind a call: who mints the device's short-lived secret, which model and voice it gets, and the
 * realtime URL the device opens. OpenAI is the only one (`openai.ts`); another provider is one more file behind this
 * interface, with no change to the routes, the tools or the apps.
 *
 * The provider gets the API key per mint and must never put it (or anything that contains it) in a thrown message,
 * a return value or a log line: `scrubKey` is applied to every provider error before it leaves this module family.
 */

/** A function tool as a realtime session declares it (JSON Schema parameters). */
export interface RealtimeToolSchema {
  type: 'function';
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface MintInput {
  /** The provider's API key. Only ever sent to the provider. */
  apiKey: string;
  /** The session's system instructions (the call's context is baked in). */
  instructions: string;
  tools: RealtimeToolSchema[];
}

export interface MintedSecret {
  /** The short-lived client secret the device authenticates with (OpenAI: `ek_…`). */
  clientSecret: string;
  /** When it stops working, ms epoch. */
  expiresAt: number;
}

export interface VoiceProvider {
  id: 'openai';
  model: string;
  voice: string;
  /** The realtime WebSocket the device opens with `Authorization: Bearer <clientSecret>`. */
  url: string;
  mint(input: MintInput): Promise<MintedSecret>;
}

/** The provider refused or could not be reached. The message is safe to show: it never contains the key. */
export class ProviderError extends Error {
  status: number | null;
  constructor(message: string, status: number | null = null) {
    super(message);
    this.status = status;
  }
}

/** `text` with every occurrence of `key` replaced, so a provider echoing the key back can't leak it. */
export function scrubKey(text: string, key: string | null | undefined): string {
  return key && key.length >= 4 ? text.split(key).join('[redacted]') : text;
}
