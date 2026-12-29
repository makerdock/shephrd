/**
 * Some models (eve + SubQ) stream their reasoning as an encrypted, opaque payload: base64-ish text with no words. It is
 * not readable, so it never becomes a "Reasoning" fold.
 */
const MIN_OPAQUE_LEN = 32;
// With "." as well: a payload can carry a dotted version prefix ("rt1.0.3OQbhmt…"), and one dot kept the whole blob readable.
const BASE64_TOKEN = /^[A-Za-z0-9+/_=.-]+$/;

/** True when `text` is an opaque payload: at least one long run of base64-alphabet characters and no readable words. */
export function isOpaqueReasoning(text: string): boolean {
  const t = text.trim();
  if (t.length < MIN_OPAQUE_LEN) return false;
  const tokens = t.split(/\s+/);
  // Words are base64-alphabet too, so tell them apart by length: a wrapped payload is all long lines (the last may be short).
  return tokens.every((tok) => BASE64_TOKEN.test(tok)) && tokens.some((tok) => tok.length >= MIN_OPAQUE_LEN) && tokens.slice(0, -1).every((tok) => tok.length >= 16);
}

/**
 * True while streamed reasoning cannot yet be told from an opaque payload: nothing but base64-alphabet tokens so far, all
 * but the last one long. Prose leaves this state at its second or third word; a payload never does. `EveFold` holds such
 * a part back instead of sending it, so no base64 reaches the apps and no verdict is taken on partial text.
 */
export function mayBeOpaqueReasoning(partial: string): boolean {
  const t = partial.trim();
  if (!t) return true;
  const tokens = t.split(/\s+/);
  return tokens.every((tok) => BASE64_TOKEN.test(tok)) && tokens.slice(0, -1).every((tok) => tok.length >= 16);
}
