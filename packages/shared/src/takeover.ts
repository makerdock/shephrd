// Take over: drive a Session's real terminal (`/api/agents/:paneId/takeover*`, server/src/takeover).
//
// herdr has no raw PTY byte stream, so the stream is the screen: each frame is the whole visible terminal as rows of text
// with SGR styling only (the server strips every other escape sequence, so nothing in a frame can move the cursor, set a
// title, switch modes or draw outside the grid). Input is the opposite: bytes, exactly as typed.

/** The terminal's cursor, 0-based, in the frame's grid. */
export interface TakeoverCursor {
  x: number;
  y: number;
  visible: boolean;
}

/** Who may type. `holder` is a client's own id (a random string the app makes once per window); null = nobody drives. */
export interface TakeoverWriter {
  holder: string | null;
  /** When the lease was taken (ms epoch), for "in control since". */
  since: number | null;
}

export type TakeoverEvent =
  /** First frame of a stream: who is driving, and which kind of Session it is. */
  | { type: 'hello'; paneId: string; runner: 'local' | 'cloud'; writer: TakeoverWriter }
  /** The terminal now. `seq` counts frames; `lines` has `rows` entries of ≤ `cols` cells, SGR escapes only. */
  | { type: 'screen'; seq: number; cols: number; rows: number; cursor: TakeoverCursor; lines: string[] }
  /** The writer changed (taken, released, expired, forced). */
  | { type: 'writer'; writer: TakeoverWriter; reason: 'taken' | 'released' | 'expired' | 'forced' }
  /** The source can't be read (box paused, pane gone). The stream ends. */
  | { type: 'closed'; reason: string };

/** `POST /agents/:paneId/takeover` */
export interface TakeoverClaimRequest {
  clientId: string;
  /** Take the lease from another holder. Without it a held lease answers 409. */
  force?: boolean;
}
export interface TakeoverClaim {
  /** The secret that must come with every input. */
  lease: string;
  writer: TakeoverWriter;
}

/** `POST /agents/:paneId/takeover/input`: `data` is base64 of the bytes, verbatim. */
export interface TakeoverInputRequest {
  lease: string;
  data: string;
}

/** `POST /agents/:paneId/takeover/release` */
export interface TakeoverReleaseRequest {
  lease: string;
}
