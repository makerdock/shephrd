/**
 * A reply's text as it streams (SDK `includePartialMessages`), cut into the same chat messages the transcript tracker
 * (transcripts/claude.ts) makes from the finished JSONL, so each streamed message and its finished copy share an id:
 *
 * - one API message's consecutive text blocks are one chat message, joined with a blank line;
 * - a `tool_use` block ends it: the next text block starts the API message's next segment;
 * - a block that is only whitespace makes nothing (the tracker skips it); thinking blocks change nothing.
 *
 * Pure: `feed` takes one Messages API stream event and returns the segment's whole text when it changed.
 */

/** The text so far of segment `segment` of API message `msgId`. `done` once its current text block has ended. */
export interface LiveTextUpdate {
  msgId: string;
  segment: number;
  text: string;
  done: boolean;
}

/** The parts of a Messages API stream event this reads; everything else is ignored. */
export interface StreamEventLike {
  type: string;
  message?: { id?: unknown };
  content_block?: { type?: unknown };
  delta?: { type?: unknown; text?: unknown };
}

export class LiveText {
  private msgId: string | null = null;
  /** The current segment's index, -1 before the first. */
  private segment = -1;
  /** The current segment's text from its finished blocks. */
  private segmentText = '';
  /** A tool call came since the current segment's last text: the next text starts a new segment. */
  private split = true;
  /** The text block being streamed, null outside one. */
  private block: string | null = null;

  feed(ev: StreamEventLike): LiveTextUpdate | null {
    switch (ev.type) {
      case 'message_start': {
        const id = ev.message?.id;
        this.msgId = typeof id === 'string' && id ? id : null;
        this.segment = -1;
        this.segmentText = '';
        this.split = true;
        this.block = null;
        return null;
      }
      case 'content_block_start': {
        const kind = ev.content_block?.type;
        if (kind === 'text') this.block = '';
        else if (kind === 'tool_use') this.split = true;
        return null;
      }
      case 'content_block_delta': {
        if (this.block === null || ev.delta?.type !== 'text_delta' || typeof ev.delta.text !== 'string') return null;
        const wasBlank = !this.block.trim();
        this.block += ev.delta.text;
        if (!this.block.trim()) return null;
        if (wasBlank && this.split) {
          this.segment += 1;
          this.segmentText = '';
          this.split = false;
        }
        return this.update(false);
      }
      case 'content_block_stop': {
        if (this.block === null) return null;
        const blank = !this.block.trim();
        const out = blank ? null : this.update(true);
        if (out) this.segmentText = out.text;
        this.block = null;
        return out;
      }
      default:
        return null;
    }
  }

  private update(done: boolean): LiveTextUpdate | null {
    if (!this.msgId || this.segment < 0 || this.block === null) return null;
    const text = this.segmentText ? `${this.segmentText}\n\n${this.block}` : this.block;
    return { msgId: this.msgId, segment: this.segment, text, done };
  }
}
