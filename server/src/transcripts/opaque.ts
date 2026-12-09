/**
 * Some models (eve + SubQ) stream their reasoning as an encrypted, opaque payload: base64-ish text with no words. It is
 * not readable, so it never becomes a "Reasoning" fold.
 */
const MIN_OPAQUE_LEN = 32;
const BASE64_TOKEN = /^[A-Za-z0-9+/_=-]+$/;

/** True when `text` is an opaque payload: at least one long run of base64-alphabet characters and no readable words. */
export function isOpaqueReasoning(text: string): boolean {
  const t = text.trim();
  if (t.length < MIN_OPAQUE_LEN) return false;
  const tokens = t.split(/\s+/);
  // Words are base64-alphabet too, so tell them apart by length: a wrapped payload is all long lines (the last may be short).
  return tokens.every((tok) => BASE64_TOKEN.test(tok)) && tokens.some((tok) => tok.length >= MIN_OPAQUE_LEN) && tokens.slice(0, -1).every((tok) => tok.length >= 16);
}
