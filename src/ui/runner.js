// Connects the interpreter to the editor, the console panel and the variables panel.
import { Interpreter } from '../engine/interpreter.js';
import { explainError } from '../engine/errors.js';
import { shortValue } from '../engine/format.js';
import { escapeHtml } from './tokenize.js';

export const SPEEDS = [
  { label: 'Very slow', ms: 1400 },
  { label: 'Slow', ms: 850 },
  { label: 'Normal', ms: 500 },
  { label: 'Fast', ms: 220 },
  { label: 'Very fast', ms: 70 },
];

export class Runner {
  constructor({ editor, consoleEl, varsEl, explainEl, onState, preview }) {
    this.editor = editor;
    this.preview = preview || null;
    this.consoleEl = consoleEl;
    this.varsEl = varsEl;
    this.explainEl = explainEl;
    this.onState = onState || (() => {});
    this.speed = 2;
    this.state = 'idle';
    this.prevVars = new Map();
  }

  setState(s) {
    this.state = s;
    this.onState(s);
  }

  // ───────── console panel ─────────
  clearConsole() {
    if (this.consoleEl) this.consoleEl.innerHTML = '';
  }
  print(kind, text) {
    if (!this.consoleEl) return;
    if (kind === 'clear') {
      this.clearConsole();
      return;
    }
    const div = document.createElement('div');
    div.className = `con-line con-${kind}`;
    div.textContent = text === '' ? ' ' : text;
    this.consoleEl.appendChild(div);
    div.classList.add('fresh');
    setTimeout(() => div.classList.remove('fresh'), 600);
    this.consoleEl.scrollTop = this.consoleEl.scrollHeight;
  }
  printSystem(html, cls = '') {
    if (!this.consoleEl) return;
    const div = document.createElement('div');
    div.className = `con-sys ${cls}`;
    div.innerHTML = html;
    this.consoleEl.appendChild(div);
    this.consoleEl.scrollTop = this.consoleEl.scrollHeight;
  }

  explain(text, cls = '') {
    if (!this.explainEl) return;
    this.explainEl.className = `explain ${cls}`;
    this.explainEl.textContent = text;
  }

  // ───────── variables panel ─────────
  renderVars(scope) {
    if (!this.varsEl) return;
    if (!scope) {
      this.varsEl.innerHTML = '<div class="vars-empty">Variables will appear here while your code runs.</div>';
      return;
    }
    const groups = [];
    const seen = new Set();
    for (let s = scope; s && s.kind !== 'builtins'; s = s.parent) {
      if (s.hidden) continue;
      const rows = [];
      for (const [name, b] of s.vars) {
        if (b.kind === 'hidden' || b.kind === 'builtin' || seen.has(name)) continue;
        seen.add(name);
        rows.push([name, b]);
      }
      if (rows.length) groups.push({ label: s.label || 'Block', rows });
    }
    if (!groups.length) {
      this.varsEl.innerHTML = '<div class="vars-empty">No variables yet.</div>';
      return;
    }
    const next = new Map();
    let html = '';
    for (const g of groups) {
      html += `<div class="vars-group"><div class="vars-label">${escapeHtml(g.label)}</div>`;
      for (const [name, b] of g.rows) {
        const text = b.init ? shortValue(b.value, 60) : 'not created yet';
        const changed = this.prevVars.has(b) && this.prevVars.get(b) !== text;
        const isNew = !this.prevVars.has(b);
        next.set(b, text);
        const type = !b.init ? 'tdz' : b.value === null ? 'null' : Array.isArray(b.value) ? 'array' : typeof b.value;
        html += `<div class="var-row ${changed ? 'changed' : ''} ${isNew ? 'new' : ''}">
          <span class="var-kind">${{ function: 'fn', fname: 'fn' }[b.kind] || b.kind}</span>
          <span class="var-name">${escapeHtml(name)}</span>
          <span class="var-val type-${type}">${escapeHtml(text)}</span></div>`;
      }
      html += '</div>';
    }
    this.prevVars = next;
    this.varsEl.innerHTML = html;
  }

  // ───────── control ─────────
  wait(ms) {
    return new Promise((resolve) => {
      this.wake = () => {
        clearTimeout(this.timer);
        this.wake = null;
        resolve();
      };
      if (!this.paused) this.timer = setTimeout(this.wake, ms);
    });
  }
  pause() {
    if (this.state !== 'running') return;
    this.paused = true;
    clearTimeout(this.timer);
    this.setState('paused');
  }
  resume() {
    if (this.state !== 'paused') return;
    this.paused = false;
    this.setState('running');
    this.wake && this.wake();
  }
  stepOnce() {
    if (this.state === 'paused' && this.wake) this.wake();
  }
  stop() {
    if (this.state === 'live') {
      this.endLive('■ Stopped. Your page is no longer listening.');
      return;
    }
    this.stopped = true;
    this.paused = false;
    this.wake && this.wake();
  }

  // ───────── web page preview ─────────
  syncPreview(interp, force = false) {
    if (this.preview && interp && interp.dom) this.preview.render(interp.dom, force);
  }

  endLive(msg) {
    this.live = null;
    this.preview && this.preview.setInteractive(false);
    if (msg) {
      this.printSystem(escapeHtml(msg), 'muted');
      this.explain(msg);
    }
    this.setState('idle');
  }

  /** A click / key press / typing in the preview: run the page's event listeners. */
  dispatch(vnode, type, init = {}) {
    const live = this.live;
    if (!live || !live.interp.dom) return;
    const dom = live.interp.dom;
    if (init.value !== undefined) dom.setValue(vnode, init.value);
    dom.queue(vnode, type, init);
    if (this.state === 'live') this.runListeners();
  }

  async runListeners() {
    const { interp, mode, code } = this.live;
    this.stopped = false;
    this.paused = false;
    interp.steps = 0;
    this.setState('running');
    this.editor.setReadOnly(true);
    let result;
    try {
      result = await (mode === 'step' ? this.loopStep(interp) : this.loopFast(interp));
    } catch (e) {
      result = { status: 'error', error: e };
    }
    this.editor.setReadOnly(false);
    this.syncPreview(interp, true);
    if (result.status === 'error') {
      const info = explainError(result.error, code, collectNames(interp));
      if (info.kind !== 'internal' && info.hasLocation !== false) this.editor.showError(info.start, info.end);
      this.printError(info);
      this.explain(`⛔ Your event listener crashed: ${info.title}`, 'bad');
      this.live = null;
      this.preview && this.preview.setInteractive(false);
      this.setState('idle');
      return;
    }
    if (result.status === 'stopped') {
      this.editor.clearMarks();
      this.endLive('■ Stopped by you.');
      return;
    }
    // events that arrived while this batch was finishing are still waiting in the queue
    if (interp.timers.length || interp.microtasks.length) {
      this.setState('live');
      return this.runListeners();
    }
    this.editor.clearMarks();
    this.explain('👆 Done. Your page is still live: keep clicking and typing in the preview.', 'good');
    this.setState('live');
  }

  /**
   * Run code. mode: 'step' (animated) or 'fast'.
   * Resolves to { status: 'ok' | 'error' | 'stopped', output: string[], interp, error }.
   */
  async run(code, mode = 'step', { html } = {}) {
    if (this.state === 'live') this.endLive();
    if (this.state !== 'idle') return { status: 'busy' };
    this.live = null;
    this.stopped = false;
    this.paused = false;
    this.prevVars = new Map();
    this.clearConsole();
    this.editor.clearMarks();
    this.editor.setReadOnly(true);
    this.setState('running');
    const output = [];
    const interp = new Interpreter({
      html,
      maxSteps: mode === 'fast' ? 2_000_000 : 300_000,
      onOutput: (o) => {
        if (o.kind === 'clear') output.length = 0;
        else output.push(o.text);
        this.print(o.kind, o.text);
      },
    });
    this.renderVars(null);
    if (this.preview) {
      this.preview.setInteractive(false);
      this.preview.clear();
    }
    this.syncPreview(interp, true);
    this.explain(mode === 'step' ? '▶ Starting your program…' : '⚡ Running…');
    let result;
    try {
      interp.load(code);
      result = await (mode === 'step' ? this.loopStep(interp) : this.loopFast(interp));
    } catch (e) {
      result = { status: 'error', error: e };
    }
    this.editor.setReadOnly(false);
    this.syncPreview(interp, true);
    if (result.status === 'error') {
      const names = collectNames(interp);
      const info = explainError(result.error, code, names);
      if (info.kind !== 'internal' && (info.kind === 'syntax' || info.hasLocation !== false)) this.editor.showError(info.start, info.end);
      else this.editor.clearMarks();
      this.printError(info);
      this.explain(`⛔ Stopped: ${info.title}`, 'bad');
      result.info = info;
      if (info.kind === 'internal') console.error(result.error);
    } else if (result.status === 'stopped') {
      this.editor.clearMarks();
      this.printSystem('■ Stopped by you.', 'muted');
      this.explain('■ Stopped.');
    } else {
      this.editor.clearMarks();
      const listening = interp.dom && interp.dom.hasListeners();
      this.printSystem(`✔ Program finished${output.length || interp.dom ? '' : ' (it printed nothing)'}.`, 'ok');
      if (listening) {
        this.live = { interp, mode, code };
        this.preview && this.preview.setInteractive(true);
        this.printSystem('👆 Your page is live. Click and type in the preview to trigger your event listeners.', 'muted');
        this.explain('👆 Your page is live: click and type in the preview to trigger your event listeners.', 'good');
        this.setState('live');
        return { ...result, output, interp };
      }
      this.explain('✔ Your program ran to the end.', 'good');
    }
    this.setState('idle');
    return { ...result, output, interp };
  }

  async loopStep(interp) {
    for (;;) {
      if (this.stopped) return { status: 'stopped' };
      const ev = interp.nextEvent();
      if (!ev) return { status: 'ok' };
      if (ev.type === 'info') {
        this.explain(ev.msg, 'info');
        this.printSystem(escapeHtml(ev.msg), 'muted');
        await this.wait(SPEEDS[this.speed].ms + (ev.timer ? Math.min(ev.timer, 1200) : 300));
        continue;
      }
      this.editor.showStep(ev, ev.hasValue ? shortValue(ev.value, 28) : null);
      this.explain(ev.msg, ev.kind === 'true' ? 'good' : ev.kind === 'false' ? 'warnish' : '');
      this.renderVars(ev.scope);
      this.syncPreview(interp);
      await this.wait(SPEEDS[this.speed].ms);
    }
  }

  async loopFast(interp) {
    let n = 0;
    let last = null;
    for (;;) {
      if (this.stopped) return { status: 'stopped' };
      const ev = interp.nextEvent();
      if (!ev) {
        this.renderVars(last);
        return { status: 'ok' };
      }
      if (ev.scope) last = ev.scope;
      if (++n % 20000 === 0) {
        this.syncPreview(interp);
        await new Promise((r) => setTimeout(r));
      }
    }
  }

  printError(info) {
    const where = info.kind === 'internal' ? '' : ` at line ${info.line}`;
    this.printSystem(
      `<div class="err-card">
        <div class="err-head">⛔ Execution stopped${where}</div>
        <div class="err-msg">${escapeHtml(info.message)}</div>
        ${info.note ? `<div class="err-note">${escapeHtml(info.note)}</div>` : ''}
        <div class="err-hint">💡 ${escapeHtml(info.hint)}</div>
      </div>`
    );
  }
}

function collectNames(interp) {
  const names = [];
  try {
    for (const k of interp.builtins.vars.keys()) names.push(k);
    for (const k of interp.top.vars.keys()) names.push(k);
    if (interp.src) for (const m of interp.src.matchAll(/[A-Za-z_$][\w$]*/g)) names.push(m[0]);
  } catch {
    /* ignore */
  }
  return [...new Set(names)];
}
