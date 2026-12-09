// A lightweight code editor: a transparent <textarea> on top of a syntax-highlighted <pre>.
// The <pre> layer is also where the "currently executing" highlight and value bubble are drawn.
// Extras: auto-closing brackets/quotes, autocomplete, adjustable font size.
import { highlightHtml, escapeHtml } from './tokenize.js';
import { suggest } from './complete.js';

const PAD = 14;
const PAIRS = { '(': ')', '[': ']', '{': '}', '"': '"', "'": "'", '`': '`' };
const CLOSERS = new Set([')', ']', '}', '"', "'", '`']);

export class CodeEditor {
  constructor(host, { value = '', onChange, onRun, readOnly = false, minLines = 8, fontSize = 14, complete = true } = {}) {
    this.onChange = onChange;
    this.onRun = onRun;
    this.mark = null;
    this.lineMark = null;
    this.chip = null;
    this.completeOn = complete;
    this.menu = null;
    host.innerHTML = `
      <div class="ed" style="--pad:${PAD}px;--min-lines:${minLines}">
        <div class="ed-gutter"><div class="ed-gutter-inner"></div></div>
        <div class="ed-main">
          <div class="ed-layer">
            <div class="ed-lineband" hidden></div>
            <pre class="ed-pre" aria-hidden="true"><code></code></pre>
            <div class="ed-chip" hidden></div>
          </div>
          <textarea class="ed-ta" spellcheck="false" autocapitalize="off" autocomplete="off" autocorrect="off" wrap="off" aria-label="Code editor"></textarea>
          <div class="ed-complete" role="listbox" hidden></div>
          <span class="ed-measure" aria-hidden="true">MMMMMMMMMM</span>
        </div>
      </div>`;
    this.root = host.querySelector('.ed');
    this.ta = host.querySelector('.ed-ta');
    this.code = host.querySelector('.ed-pre code');
    this.layer = host.querySelector('.ed-layer');
    this.gutter = host.querySelector('.ed-gutter-inner');
    this.band = host.querySelector('.ed-lineband');
    this.chipEl = host.querySelector('.ed-chip');
    this.menuEl = host.querySelector('.ed-complete');
    this.measureEl = host.querySelector('.ed-measure');
    this.ta.value = value;
    this.setFontSize(fontSize, false);
    this.setReadOnly(readOnly);

    this.ta.addEventListener('input', (e) => {
      this.clearMarks(false);
      this.render();
      this.onChange && this.onChange(this.ta.value);
      if (e.inputType === 'insertText' || e.inputType === 'deleteContentBackward') this.updateCompletion();
      else this.closeMenu();
    });
    this.ta.addEventListener('scroll', () => {
      this.syncScroll();
      this.closeMenu();
    });
    this.ta.addEventListener('keydown', (e) => this.onKey(e));
    this.ta.addEventListener('blur', () => setTimeout(() => this.closeMenu(), 150));
    this.ta.addEventListener('click', () => this.closeMenu());
    this.menuEl.addEventListener('mousedown', (e) => {
      const item = e.target.closest('[data-i]');
      if (!item) return;
      e.preventDefault();
      this.menu.index = Number(item.dataset.i);
      this.acceptCompletion();
    });
    this.render();
  }

  get value() {
    return this.ta.value;
  }
  set value(v) {
    this.ta.value = v;
    this.clearMarks(false);
    this.closeMenu();
    this.render();
  }

  focus() {
    this.ta.focus();
  }

  setReadOnly(ro) {
    this.ta.readOnly = ro;
    this.root.classList.toggle('is-readonly', ro);
    if (ro) this.closeMenu();
  }

  setFontSize(px, rerender = true) {
    this.fontSize = px;
    this.lh = Math.round(px * 1.57);
    this.root.style.setProperty('--lh', `${this.lh}px`);
    this.root.style.fontSize = `${px}px`;
    this.charW = 0;
    if (rerender) this.render();
  }

  charWidth() {
    if (!this.charW) this.charW = this.measureEl.getBoundingClientRect().width / 10 || this.fontSize * 0.6;
    return this.charW;
  }

  // ───────── keyboard ─────────
  onKey(e) {
    if (this.menu && this.handleMenuKey(e)) return;
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      this.onRun && this.onRun();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key === ' ') {
      e.preventDefault();
      this.updateCompletion(true);
      return;
    }
    if (this.ta.readOnly || e.ctrlKey || e.metaKey || e.altKey) return;
    const ta = this.ta;
    const { selectionStart: s, selectionEnd: en, value: v } = ta;
    const prev = v[s - 1];
    const next = v[en];

    if (e.key === 'Tab') {
      e.preventDefault();
      const lineStart = v.lastIndexOf('\n', s - 1) + 1;
      if (e.shiftKey) {
        if (v.slice(lineStart, lineStart + 2) === '  ') this.replace(lineStart, lineStart + 2, '', Math.max(lineStart, s - 2));
      } else if (s !== en && v.slice(s, en).includes('\n')) {
        const block = v.slice(lineStart, en);
        const indented = block.replace(/^/gm, '  ');
        this.replace(lineStart, en, indented, s + 2, en + (indented.length - block.length));
      } else this.replace(s, en, '  ', s + 2);
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      const lineStart = v.lastIndexOf('\n', s - 1) + 1;
      const indent = v.slice(lineStart, s).match(/^\s*/)[0];
      const opens = prev === '{' || prev === '[' || prev === '(';
      if (opens && next === PAIRS[prev]) {
        const ins = '\n' + indent + '  ' + '\n' + indent;
        this.replace(s, en, ins, s + indent.length + 3);
      } else {
        const ins = '\n' + indent + (opens ? '  ' : '');
        this.replace(s, en, ins, s + ins.length);
      }
      return;
    }
    if (e.key === 'Backspace' && s === en && prev && PAIRS[prev] === next && next !== undefined) {
      e.preventDefault();
      this.replace(s - 1, s + 1, '', s - 1);
      return;
    }
    // typing a closer that is already there: just step over it
    if (CLOSERS.has(e.key) && s === en && next === e.key) {
      e.preventDefault();
      ta.setSelectionRange(s + 1, s + 1);
      return;
    }
    if (e.key === '}' && s === en) {
      const lineStart = v.lastIndexOf('\n', s - 1) + 1;
      const before = v.slice(lineStart, s);
      if (/^\s+$/.test(before) && before.length >= 2) {
        e.preventDefault();
        this.replace(s - 2, s, '}', s - 1);
        return;
      }
    }
    if (PAIRS[e.key]) {
      const close = PAIRS[e.key];
      if (s !== en) {
        // wrap the selection
        e.preventDefault();
        const sel = v.slice(s, en);
        this.replace(s, en, e.key + sel + close, s + 1, en + 1);
        return;
      }
      const isQuote = e.key === close;
      if (isQuote && prev && /[\w$]/.test(prev)) return; // don't, it's
      if (next && !/[\s)\]};,]/.test(next)) return; // only auto-close before whitespace / closers
      if (isQuote && this.inString(s)) return;
      e.preventDefault();
      this.replace(s, en, e.key + close, s + 1);
    }
  }

  /** Is position `pos` inside a string or comment on its line? (rough, good enough for auto-close) */
  inString(pos) {
    const v = this.ta.value;
    const lineStart = v.lastIndexOf('\n', pos - 1) + 1;
    const line = v.slice(lineStart, pos);
    let q = null;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (q) {
        if (ch === '\\') i++;
        else if (ch === q) q = null;
      } else if (ch === '"' || ch === "'" || ch === '`') q = ch;
      else if (ch === '/' && line[i + 1] === '/') return true;
    }
    return !!q;
  }

  replace(from, to, text, caret, caretEnd = caret) {
    const ta = this.ta;
    ta.setSelectionRange(from, to);
    // execCommand keeps the browser undo stack working; fall back to manual replacement.
    let ok = false;
    try {
      ok = document.execCommand('insertText', false, text);
    } catch {
      ok = false;
    }
    if (!ok) {
      ta.value = ta.value.slice(0, from) + text + ta.value.slice(to);
      ta.dispatchEvent(new Event('input'));
    }
    ta.setSelectionRange(caret, caretEnd);
  }

  // ───────── autocomplete ─────────
  updateCompletion(force = false) {
    if (!this.completeOn || this.ta.readOnly) return this.closeMenu();
    const { selectionStart: s, selectionEnd: en, value: v } = this.ta;
    if (s !== en) return this.closeMenu();
    if (this.inString(s)) return this.closeMenu();
    const before = v.slice(0, s);
    const m = before.match(/([\w$]+)?\.?([\w$]*)$/);
    const word = before.match(/[\w$]*$/)[0];
    const dot = before.slice(0, s - word.length).endsWith('.');
    const object = dot ? (before.slice(0, s - word.length - 1).match(/([\w$]+)\s*$/) || [])[1] : null;
    if (!m || (!dot && word.length < 2 && !force) || /^\d/.test(word)) return this.closeMenu();
    const items = suggest({ word, dot, object, code: v });
    if (!items.length || (items.length === 1 && items[0].label === word && !items[0].insert)) return this.closeMenu();
    this.menu = { items, index: 0, from: s - word.length, to: s };
    this.renderMenu();
  }

  renderMenu() {
    const { items, index, from } = this.menu;
    this.menuEl.innerHTML = items
      .map(
        (it, i) =>
          `<div class="ed-ci ${i === index ? 'on' : ''}" data-i="${i}" role="option"><span class="ed-ck k-${it.kind}">${{ fn: 'ƒ', kw: 'K', var: 'x', prop: '•', snip: '✦', obj: '◆' }[it.kind] || '•'}</span><span class="ed-cl">${escapeHtml(it.label)}</span>${it.detail ? `<span class="ed-cd">${escapeHtml(it.detail)}</span>` : ''}</div>`
      )
      .join('');
    const v = this.ta.value;
    const line = v.slice(0, from).split('\n').length - 1;
    const col = from - (v.lastIndexOf('\n', from - 1) + 1);
    const top = PAD + (line + 1) * this.lh - this.ta.scrollTop + 2;
    let left = PAD + col * this.charWidth() - this.ta.scrollLeft - 6;
    const maxLeft = this.ta.clientWidth - 230;
    left = Math.max(4, Math.min(left, maxLeft));
    const flip = top + 190 > this.ta.clientHeight && top > 200;
    this.menuEl.style.left = `${left}px`;
    this.menuEl.style.top = flip ? '' : `${top}px`;
    this.menuEl.style.bottom = flip ? `${this.ta.clientHeight - top + this.lh + 4}px` : '';
    this.menuEl.hidden = false;
    this.menuEl.querySelector('.on')?.scrollIntoView({ block: 'nearest' });
  }

  handleMenuKey(e) {
    const m = this.menu;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      m.index = (m.index + (e.key === 'ArrowDown' ? 1 : -1) + m.items.length) % m.items.length;
      this.renderMenu();
      return true;
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      this.acceptCompletion();
      return true;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      this.closeMenu();
      return true;
    }
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') this.closeMenu();
    return false;
  }

  acceptCompletion() {
    const m = this.menu;
    if (!m) return;
    const it = m.items[m.index];
    this.closeMenu();
    const text = it.insert || it.label;
    const caretOffset = it.caret ?? text.length;
    const v = this.ta.value;
    // don't double up brackets if they're already typed
    let to = m.to;
    let ins = text;
    if (ins.endsWith('()') && v[to] === '(') ins = ins.slice(0, -2);
    this.replace(m.from, to, ins, m.from + Math.min(caretOffset, ins.length));
  }

  closeMenu() {
    this.menu = null;
    if (this.menuEl) this.menuEl.hidden = true;
  }

  // ───────── rendering ─────────
  syncScroll() {
    const x = this.ta.scrollLeft;
    const y = this.ta.scrollTop;
    this.layer.style.transform = `translate(${-x}px, ${-y}px)`;
    this.gutter.style.transform = `translateY(${-y}px)`;
  }

  render() {
    const v = this.ta.value;
    let mark = null;
    if (this.mark) {
      mark = { start: this.mark.start, end: this.mark.end, cls: this.mark.cls };
    }
    this.code.innerHTML = highlightHtml(v, mark) + '\n';
    const lines = v.split('\n').length;
    let g = '';
    const activeLine = this.lineMark?.line;
    for (let i = 1; i <= lines; i++) {
      g += `<div class="${i === activeLine ? 'on ' + (this.lineMark.cls || '') : ''}">${i}</div>`;
    }
    this.gutter.innerHTML = g;
    if (this.lineMark) {
      this.band.hidden = false;
      this.band.className = 'ed-lineband ' + (this.lineMark.cls || '');
      this.band.style.top = `${PAD + (this.lineMark.line - 1) * this.lh}px`;
    } else this.band.hidden = true;
    this.placeChip();
  }

  /** Screen rectangle of the character at `offset` in the highlighted layer. */
  charRect(offset) {
    const walker = document.createTreeWalker(this.code, NodeFilter.SHOW_TEXT);
    let pos = 0;
    let n;
    while ((n = walker.nextNode())) {
      const len = n.data.length;
      if (offset < pos + len) {
        const range = document.createRange();
        range.setStart(n, offset - pos);
        range.setEnd(n, offset - pos + 1);
        return range.getBoundingClientRect();
      }
      pos += len;
    }
    return null;
  }

  /** The value bubble sits after the last character of the line, like inline values in an IDE. */
  placeChip() {
    const markEl = this.code.querySelector('mark');
    if (!this.chip || !markEl) {
      this.chipEl.hidden = true;
      return;
    }
    const v = this.ta.value;
    const lastChar = Math.max(this.mark.start, this.mark.end - 1);
    let eol = v.indexOf('\n', lastChar);
    if (eol < 0) eol = v.length;
    const rect = eol > 0 ? this.charRect(eol - 1) : null;
    const rects = markEl.getClientRects();
    const anchor = rect && rect.width ? rect : rects[rects.length - 1];
    if (!anchor) {
      this.chipEl.hidden = true;
      return;
    }
    const base = this.layer.getBoundingClientRect();
    this.chipEl.hidden = false;
    this.chipEl.className = 'ed-chip ' + (this.chip.cls || '');
    this.chipEl.innerHTML = '→ ' + escapeHtml(this.chip.text);
    let left = anchor.right - base.left + 16;
    let top = anchor.top - base.top + (this.lh - 20) / 2 - 2;
    // Not enough room on the right (narrow screens)? Tuck it under the highlighted code instead.
    const visibleRight = this.ta.scrollLeft + this.ta.clientWidth - 8;
    const w = this.chipEl.offsetWidth || 80;
    if (left + w > visibleRight) {
      const markRect = rects[0];
      left = Math.max(this.ta.scrollLeft + 8, Math.min(markRect.left - base.left, visibleRight - w));
      top = anchor.top - base.top + this.lh + 2;
    }
    this.chipEl.style.left = `${left}px`;
    this.chipEl.style.top = `${top}px`;
  }

  lineOf(pos) {
    return this.ta.value.slice(0, pos).split('\n').length;
  }

  /** Highlight the code that is executing right now. */
  showStep(ev, chipText = null) {
    const kind = ev.kind === 'true' ? 'hl-true' : ev.kind === 'false' ? 'hl-false' : ev.kind === 'call' ? 'hl-call' : '';
    this.mark = { start: ev.start, end: ev.end, cls: `hl-step ${kind}` };
    this.lineMark = { line: this.lineOf(ev.start), cls: 'step' };
    this.chip = chipText != null ? { text: chipText, cls: kind } : null;
    this.render();
    this.scrollToLine(this.lineMark.line);
  }

  showError(start, end) {
    const len = this.ta.value.length;
    const s = Math.max(0, Math.min(start, len));
    const e = Math.max(s, Math.min(end || s + 1, len));
    this.mark = { start: s, end: e === s && s < len ? s + 1 : e, cls: 'hl-error' };
    this.lineMark = { line: this.lineOf(s), cls: 'error' };
    this.chip = null;
    this.render();
    this.scrollToLine(this.lineMark.line);
  }

  clearMarks(rerender = true) {
    this.mark = null;
    this.lineMark = null;
    this.chip = null;
    if (rerender) this.render();
  }

  scrollToLine(line) {
    const top = PAD + (line - 1) * this.lh;
    const ta = this.ta;
    if (top < ta.scrollTop + this.lh || top > ta.scrollTop + ta.clientHeight - this.lh * 2) {
      ta.scrollTop = Math.max(0, top - ta.clientHeight / 3);
    }
  }
}
