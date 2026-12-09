// Tiny, forgiving JavaScript tokenizer for syntax colouring (works on half-written code too).
const KEYWORDS = new Set(
  'break case catch class const continue debugger default delete do else export extends finally for function if import in instanceof let new of return static super switch this throw try typeof var void while with yield async await get set'.split(
    ' '
  )
);
const LITERALS = new Set(['true', 'false', 'null', 'undefined', 'NaN', 'Infinity']);
const BUILTINS = new Set(['console', 'Math', 'JSON', 'Object', 'Array', 'String', 'Number', 'Boolean', 'Promise', 'Map', 'Set', 'Date', 'Error', 'Symbol', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'parseInt', 'parseFloat', 'TypeError', 'RangeError']);

const RE = /(\/\/[^\n]*)|(\/\*[\s\S]*?(?:\*\/|$))|(`(?:\\[\s\S]|[^`\\])*`?)|('(?:\\.|[^'\\\n])*'?|"(?:\\.|[^"\\\n])*"?)|(\b\d[\d_]*(?:\.\d+)?(?:e[+-]?\d+)?n?\b|\b0x[\da-f]+\b)|(#?[A-Za-z_$][\w$]*)|(\s+)|([^\s\w$])/giy;

/** Returns [{start, end, cls}] covering the whole string. */
export function tokenize(src) {
  const out = [];
  RE.lastIndex = 0;
  let m;
  let prevSig = null;
  while (RE.lastIndex < src.length && (m = RE.exec(src))) {
    const start = m.index;
    const end = RE.lastIndex;
    let cls = '';
    if (m[1] || m[2]) cls = 'com';
    else if (m[3] || m[4]) cls = 'str';
    else if (m[5]) cls = 'num';
    else if (m[6]) {
      const w = m[6];
      const isProp = prevSig === '.';
      const next = src.slice(end).match(/^\s*(\()?/);
      if (!isProp && KEYWORDS.has(w)) cls = 'kw';
      else if (!isProp && LITERALS.has(w)) cls = 'lit';
      else if (!isProp && BUILTINS.has(w)) cls = 'bi';
      else if (next && next[1]) cls = 'fn';
      else if (isProp) cls = 'prop';
      else cls = 'id';
    } else if (m[8]) cls = 'pun';
    if (!m[7]) prevSig = m[8] || 'w';
    out.push({ start, end, cls });
  }
  if (RE.lastIndex < src.length) out.push({ start: RE.lastIndex, end: src.length, cls: '' });
  return out;
}

export const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * Render highlighted HTML. `mark` = {start, end, cls, attrs} wraps a range in <mark>.
 * Tokens are split at the mark boundaries so the resulting HTML is always well-nested.
 */
export function highlightHtml(src, mark = null) {
  const tokens = tokenize(src);
  let html = '';
  let opened = false;
  let done = !mark;
  const at = (pos) => {
    if (opened && pos === mark.end) {
      html += '</mark>';
      opened = false;
    }
    if (!done && pos === mark.start) {
      html += `<mark class="${mark.cls || ''}"${mark.attrs || ''}>`;
      opened = mark.end > mark.start;
      if (!opened) html += '</mark>';
      done = true;
    }
  };
  for (const t of tokens) {
    let pos = t.start;
    const cuts = mark ? [mark.start, mark.end].filter((c) => c > t.start && c < t.end).sort((a, b) => a - b) : [];
    for (const p of [...cuts, t.end]) {
      at(pos);
      const text = escapeHtml(src.slice(pos, p));
      html += t.cls ? `<span class="t-${t.cls}">${text}</span>` : text;
      pos = p;
    }
  }
  at(src.length);
  if (opened) html += '</mark>';
  return html;
}
