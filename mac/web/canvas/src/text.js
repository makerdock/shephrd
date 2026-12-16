// Text wrapping and measuring. `measure(str)` returns a width in px for the font the caller has set, so this runs under
// Node tests with a stub and in the page with canvas measureText.
export const FONT_STACK = '-apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif';

export function fontOf(props) {
  const size = typeof props.fontSize === 'number' && props.fontSize > 0 ? props.fontSize : 16;
  const weight = typeof props.fontWeight === 'number' || typeof props.fontWeight === 'string' ? props.fontWeight : 400;
  return `${weight} ${size}px ${FONT_STACK}`;
}
export const lineHeightOf = (props) => (typeof props.fontSize === 'number' && props.fontSize > 0 ? props.fontSize : 16) * (typeof props.lineHeight === 'number' && props.lineHeight > 0 ? props.lineHeight : 1.3);

/** Wraps `text` to `width` (0 or less: no wrapping). Hard newlines are kept; a word wider than the line is split by character. */
export function wrapText(text, width, measure) {
  const out = [];
  for (const para of String(text).split('\n')) {
    if (width <= 0 || measure(para) <= width) { out.push(para); continue; }
    let line = '';
    for (const word of para.split(/(?<= )/)) {
      if (measure((line + word).trimEnd()) <= width || (!line && measure(word.trimEnd()) <= width)) { line += word; continue; }
      if (line) { out.push(line.trimEnd()); line = ''; }
      if (measure(word.trimEnd()) <= width) { line = word; continue; }
      for (const ch of word) { // one overlong word: break it by character
        if (line && measure(line + ch) > width) { out.push(line); line = ''; }
        line += ch;
      }
    }
    out.push(line.trimEnd());
  }
  return out;
}
