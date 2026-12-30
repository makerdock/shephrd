// The page's one-line note (an edit refused, a stale undo, a lost connection, an edit that was not kept). No DOM: `render(text, {retry, sticky})`
// draws it (an empty text hides it). A *sticky* note (an edit the page could not keep) stays until the user clicks it, whatever state
// follows; a retry note shown over it goes away when it is cleared and the sticky one is shown again.
export const NOTE_MS = 6000;

export function makeNote(render, { ms = NOTE_MS } = {}) {
  let pinned = null;   // the sticky text, until clicked
  let current = null;  // { text, retry } of what is drawn now
  let timer = null;
  const draw = (text, flags = {}) => { current = text ? { text, ...flags } : null; render(text, flags); };
  return {
    /** `text` empty clears the note (a sticky one comes back). */
    show(text, { retry = false, sticky = false } = {}) {
      clearTimeout(timer);
      if (sticky && text) { pinned = text; return draw(text, { sticky: true }); }
      if (!text) return pinned ? draw(pinned, { sticky: true }) : draw('');
      draw(text, { retry });
      if (!retry) timer = setTimeout(() => (pinned ? draw(pinned, { sticky: true }) : draw('')), ms);
    },
    /** A click on the note: dismisses a sticky one, otherwise asks for a retry. Returns 'dismissed', 'retry' or null. */
    click() {
      if (current?.sticky) { pinned = null; clearTimeout(timer); draw(''); return 'dismissed'; }
      return current?.retry ? 'retry' : null;
    },
  };
}
