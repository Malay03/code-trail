// Live preview of the learner's web page.
//
// The page lives in the interpreter as a virtual DOM. This renders it into a shadow root (so its
// CSS can't leak into the app), keeps the real elements in sync after every step, and forwards
// clicks / typing / key presses back to the interpreter as events.
import { nodeInfo, isVNode } from '../engine/dom.js';

const BLOCKED_TAGS = new Set(['script', 'iframe', 'object', 'embed', 'link', 'meta', 'base', 'frame', 'frameset', 'applet', 'title', 'noscript', 'template', 'portal']);
const URL_ATTRS = new Set(['href', 'src', 'action', 'formaction', 'xlink:href', 'poster', 'background']);
const SAFE_URL = /^\s*(https?:|mailto:|#|\/|\.|[\w-]+\.(png|jpe?g|gif|svg|webp)$|data:image\/(png|jpe?g|gif|webp);)/i;

const BASE_CSS = `
  :host { all: initial; display: block; }
  .page { font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif; color: #1f2430; background: #fff; min-height: 100%; padding: 14px 16px; box-sizing: border-box; font-size: 15px; line-height: 1.45; outline: none; }
  .page *, .page *::before, .page *::after { box-sizing: border-box; }
  .page img { max-width: 100%; }
`;

export class PagePreview {
  constructor(host, { onEvent } = {}) {
    this.host = host;
    this.onEvent = onEvent || (() => {});
    this.shadow = host.shadowRoot || host.attachShadow({ mode: 'open' });
    this.shadow.innerHTML = `<style>${BASE_CSS}</style><div class="page" tabindex="0"></div>`;
    this.page = this.shadow.querySelector('.page');
    this.toReal = new WeakMap();
    this.toVirtual = new WeakMap();
    this.lastValue = new WeakMap();
    this.version = -1;
    this.dom = null;
    this.interactive = false;
    this.bind();
  }

  bind() {
    const p = this.page;
    const virtualOf = (node) => {
      for (let n = node; n && n !== p; n = n.parentNode) {
        const v = this.toVirtual.get(n);
        if (v) return v;
      }
      return null;
    };
    p.addEventListener('click', (e) => {
      const a = e.target.closest && e.target.closest('a');
      if (a) e.preventDefault();
      const v = virtualOf(e.target);
      if (!v || !this.interactive) {
        if (!this.interactive && e.target.matches?.('input[type=checkbox], input[type=radio]')) e.preventDefault();
        return;
      }
      this.onEvent(v, 'click', {});
    });
    p.addEventListener('input', (e) => {
      const v = virtualOf(e.target);
      if (!v) return;
      this.lastValue.set(v, e.target.value);
      if (this.interactive && !['checkbox', 'radio'].includes(e.target.type)) this.onEvent(v, 'input', { value: e.target.value });
    });
    p.addEventListener('change', (e) => {
      const v = virtualOf(e.target);
      if (!v || !this.interactive) return;
      if (['checkbox', 'radio'].includes(e.target.type)) this.onEvent(v, 'change', {});
      else this.onEvent(v, 'change', { value: e.target.value });
    });
    p.addEventListener('submit', (e) => {
      e.preventDefault();
      if (e.submitter) return; // the click on the submit button already triggers a virtual submit
      const v = virtualOf(e.target);
      if (v && this.interactive) this.onEvent(v, 'submit', {});
    });
    for (const type of ['keydown', 'keyup']) {
      p.addEventListener(type, (e) => {
        if (!this.interactive || !this.dom) return;
        const inField = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName);
        if (!inField && [' ', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) e.preventDefault();
        const v = virtualOf(e.target) || this.dom.document.body;
        this.onEvent(v, type, { key: e.key, code: e.code, shiftKey: e.shiftKey, value: inField ? e.target.value : undefined });
      });
    }
  }

  setInteractive(on) {
    this.interactive = on;
    this.host.classList.toggle('is-live', on);
  }

  clear() {
    this.dom = null;
    this.version = -1;
    this.page.replaceChildren();
    this.toReal = new WeakMap();
    this.toVirtual = new WeakMap();
    this.lastValue = new WeakMap();
  }

  /** Bring the real preview up to date with the virtual DOM (cheap when nothing changed). */
  render(dom, force = false) {
    if (!dom) return;
    if (dom !== this.dom) {
      this.clear();
      this.dom = dom;
    }
    if (!force && dom.version === this.version) return;
    this.version = dom.version;
    this.syncChildren(this.page, dom.document.body);
  }

  syncChildren(real, vparent) {
    const want = [];
    for (const vc of nodeInfo(vparent).children) {
      const r = this.realFor(vc);
      if (r) want.push(r);
    }
    for (let i = 0; i < want.length; i++) {
      if (real.childNodes[i] !== want[i]) real.insertBefore(want[i], real.childNodes[i] || null);
    }
    while (real.childNodes.length > want.length) real.removeChild(real.lastChild);
  }

  realFor(v) {
    const info = nodeInfo(v);
    if (!info) return null;
    let r = this.toReal.get(v);
    if (info.kind === 'text') {
      if (!r) {
        r = document.createTextNode('');
        this.toReal.set(v, r);
      }
      if (r.data !== info.text) r.data = info.text;
      return r;
    }
    if (BLOCKED_TAGS.has(info.tag)) return null;
    if (!r || r.localName !== info.tag) {
      r = info.tag === 'svg' || info.tag === 'path' || info.tag === 'circle' || info.tag === 'rect'
        ? document.createElementNS('http://www.w3.org/2000/svg', info.tag)
        : document.createElement(info.tag);
      this.toReal.set(v, r);
      this.toVirtual.set(r, v);
    }
    // attributes
    for (const a of [...r.attributes]) if (!info.attrs.has(a.name)) r.removeAttribute(a.name);
    for (const [k, val] of info.attrs) {
      if (/^on/i.test(k) || k === 'srcdoc' || k === 'formaction') continue;
      if (URL_ATTRS.has(k) && !SAFE_URL.test(val)) continue;
      if (r.getAttribute(k) !== val) {
        try {
          r.setAttribute(k, val);
        } catch {
          /* invalid attribute name for the real DOM */
        }
      }
    }
    if (info.tag === 'a') r.setAttribute('target', '_blank'), r.setAttribute('rel', 'noopener noreferrer');
    if (info.tag !== 'textarea') this.syncChildren(r, v);
    // form state (after the children, so a <select> already has its options)
    if (info.tag === 'input' || info.tag === 'textarea' || info.tag === 'select') {
      const value = v.value;
      if (this.lastValue.get(v) !== value && r.value !== value) r.value = value;
      this.lastValue.set(v, value);
      if (info.tag === 'input' && (r.type === 'checkbox' || r.type === 'radio')) r.checked = v.checked;
    }
    return r;
  }
}

export { isVNode };
