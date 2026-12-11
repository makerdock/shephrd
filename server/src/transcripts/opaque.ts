/**
 * Some models (eve + SubQ) stream their reasoning as an encrypted, opaque payload: base64-ish text with no words. It is
 * not readable, so it never becomes a "Reasoning" fold.
 */
const MIN_OPAQUE_LEN = 32;
const BASE64_TOKEN = /^[A-Za-z0-9+/_=-]+$/;
// With "." as well: a payload can carry a dotted version prefix ("rt1.0.3OQbhmt…"), and one dot kept the whole blob readable.
const DOTTED_TOKEN = /^[A-Za-z0-9+/_=.-]+$/;
/** The dotted version prefix itself, whole or as far as it has streamed. */
const VERSION_PREFIX = /^[A-Za-z]+\d+\.(?:\d+\.)*(?:\d+[A-Za-z0-9+/_=-]*)?$/;
/** Runs of the payload alphabet inside a token, so a payload glued to markdown or quotes is found too. */
const PAYLOAD_RUN = /[A-Za-z0-9+/_=.-]+/g;
/** The shortest run at the end of a stream worth judging: below this an identifier and a payload look the same. */
const MIN_TAIL_LEN = 12;
/** Average length of the pieces an identifier splits into (words, capitals, numbers). Random base64 is near 1.8, names are over 3. */
const MIN_PIECE_LEN = 3;
/** How much of a run is judged: enough to be sure, and the verdict no longer moves (or costs more) as a payload grows. */
const SAMPLE_LEN = 256;

/** True when `run` is random-looking mixed-case text, not a path, slug, hash or camelCase name (all made of longer pieces, or one case). */
function looksEncoded(run: string): boolean {
  const s = run.slice(0, SAMPLE_LEN);
  if (!/[a-z]/.test(s) || !/[A-Z]/.test(s)) return false;
  const pieces = s.match(/[A-Z]?[a-z]+|[A-Z]+|\d+/g) ?? [];
  return pieces.length > 1 && pieces.join('').length / pieces.length < MIN_PIECE_LEN;
}

/** A token a payload can be made of. A dotted one needs more than its alphabet: paths and "Done." are dotted too. */
function isPayloadToken(tok: string): boolean {
  if (BASE64_TOKEN.test(tok)) return true;
  return DOTTED_TOKEN.test(tok) && (VERSION_PREFIX.test(tok) || (tok.length >= MIN_TAIL_LEN && looksEncoded(tok)));
}

/** True when `text` is an opaque payload: at least one long run of base64-alphabet characters and no readable words. */
export function isOpaqueReasoning(text: string): boolean {
  const t = text.trim();
  if (t.length < MIN_OPAQUE_LEN) return false;
  const tokens = t.split(/\s+/);
  // Words are base64-alphabet too, so tell them apart by length: a wrapped payload is all long lines (the last may be short).
  return tokens.every((tok) => isPayloadToken(tok)) && tokens.some((tok) => tok.length >= MIN_OPAQUE_LEN) && tokens.slice(0, -1).every((tok) => tok.length >= 16);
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
  return tokens.every((tok) => isPayloadToken(tok)) && tokens.slice(0, -1).every((tok) => tok.length >= 16);
}

/**
 * `text` without the payloads in it, for reasoning that has readable words too: what the apps may see. Each run is judged
 * alone, so prose, paths, code and URLs around a payload stay. While `streaming`, the last run is still growing: it is left
 * out as soon as it looks encoded, long before it is certain, and comes back if it ends short. The first few characters
 * of a payload that arrives in tiny chunks cannot be told from a word; they drop out again once the run is recognised.
 */
export function readableReasoning(text: string, streaming = false): string {
  // A wrapped payload's last line may be short, so the line right after a payload is judged at any length.
  let wrapped = false;
  return text.replace(/(\S+)(\s*)/g, (whole: string, token: string, space: string, offset: number) => {
    const growing = streaming && offset + token.length === text.length;
    const kept = token.includes('://') ? token : token.replace(PAYLOAD_RUN, (run: string, at: number) => {
      const min = wrapped ? 1 : growing && at + run.length === token.length ? MIN_TAIL_LEN : MIN_OPAQUE_LEN;
      const payload = run.length >= min && (looksEncoded(run) || (wrapped && run.endsWith('=')));
      return payload ? '' : run;
    });
    wrapped = kept !== token && space.includes('\n');
    return kept ? kept + space : '';
  });
}
