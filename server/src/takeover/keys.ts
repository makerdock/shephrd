/** What to do in a local pane for a run of the user's bytes: herdr key names, or literal text. */
export type PaneAction = { keys: string[] } | { text: string };

const CSI_KEYS: Record<string, string> = { A: 'up', B: 'down', C: 'right', D: 'left', Z: 'shift+tab' };
const PASTE_START = '\u001b[200~';
const PASTE_END = '\u001b[201~';

/**
 * The user's bytes as herdr calls: the keys herdr names (arrows, Enter, Esc, Tab, Ctrl+letter, Alt+letter, Backspace as
 * `ctrl+h`) as `pane.send_keys`, and everything else as `pane.send_text`, in the same order, nothing dropped: a sequence
 * herdr has no name for (Home, Page Up, a function key) goes through as text exactly as it came. A bracketed paste is
 * one text, markers included, so its newlines are not Enter. Pure.
 */
export function paneActions(bytes: Buffer): PaneAction[] {
  const s = bytes.toString('utf8');
  const out: PaneAction[] = [];
  let text = '';
  const flush = () => {
    if (text) out.push({ text });
    text = '';
  };
  const key = (k: string) => {
    flush();
    const last = out[out.length - 1];
    if (last && 'keys' in last) last.keys.push(k);
    else out.push({ keys: [k] });
  };
  for (let i = 0; i < s.length; ) {
    const c = s[i]!;
    if (s.startsWith(PASTE_START, i)) {
      const end = s.indexOf(PASTE_END, i + PASTE_START.length);
      const stop = end < 0 ? s.length : end + PASTE_END.length;
      text += s.slice(i, stop);
      i = stop;
      continue;
    }
    if (c === '\u001b') {
      const n = s[i + 1];
      const m = n === '[' || n === 'O' ? /^\u001b[[O]([A-D]|Z)/.exec(s.slice(i, i + 4)) : null;
      if (m) {
        key(CSI_KEYS[m[1]!]!);
        i += m[0].length;
      } else if (n === undefined) {
        key('esc');
        i += 1;
      } else if (n !== '[' && n !== 'O' && /^[a-z0-9]$/.test(n)) {
        key(`alt+${n}`);
        i += 2;
      } else {
        // An unnamed sequence: its bytes go through as they are.
        text += c;
        i += 1;
      }
      continue;
    }
    const code = c.charCodeAt(0);
    if (c === '\r' || c === '\n') key(c === '\r' ? 'enter' : 'ctrl+j');
    else if (c === '\t') key('tab');
    else if (code === 0x7f) key('ctrl+h');
    else if (code >= 1 && code <= 26) key(`ctrl+${String.fromCharCode(code + 96)}`);
    else text += c;
    i += c.length;
  }
  flush();
  return out;
}

/** Hex of the bytes, for `tmux send-keys -H`: byte-exact, and nothing but `[0-9a-f ]` ever reaches a shell. */
export const hexBytes = (bytes: Buffer): string[] => [...bytes].map((b) => b.toString(16).padStart(2, '0'));
