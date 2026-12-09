// A small virtual DOM for the "JavaScript in the browser" chapters.
//
// Learner code never touches the real page. `document` inside the interpreter is a VDocument:
// plain JS objects with the familiar DOM API (querySelector, textContent, classList, addEventListener…).
// The UI renders this tree into a sandboxed preview and forwards clicks/typing back in as events,
// which run as tasks on the interpreter's event loop (so they are stepped and highlighted too).
import { INSPECT } from './symbols.js';

const S = new WeakMap(); // node -> internal record
const rec = (n) => S.get(n);

const VOID = new Set(['area', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const RAW = new Set(['style', 'script', 'textarea', 'title']);
const BOOL_ATTRS = ['disabled', 'checked', 'hidden', 'selected', 'readonly', 'required'];
const REFLECT = ['id', 'title', 'type', 'name', 'placeholder', 'href', 'src', 'alt', 'for', 'min', 'max', 'step', 'width', 'height', 'role'];

// ───────────────────────────── HTML parsing ─────────────────────────────

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', copy: '©', hellip: '…', middot: '·', times: '×' };
export function decodeEntities(s) {
  return s.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENT[e.toLowerCase()] ?? m;
  });
}
const escText = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escAttr = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;');

/** Parse an HTML fragment into child nodes of `parent`. Forgiving, like a browser. */
function parseInto(doc, parent, html) {
  const stack = [parent];
  const top = () => stack[stack.length - 1];
  const re = /<!--[\s\S]*?(?:-->|$)|<!doctype[^>]*>|<\/\s*([a-zA-Z][\w-]*)\s*>|<([a-zA-Z][\w-]*)((?:\s+[^\s=/>]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>/gi;
  let last = 0;
  let m;
  const text = (t) => {
    if (t) appendRaw(top(), doc.createTextNode(decodeEntities(t)));
  };
  while ((m = re.exec(html))) {
    text(html.slice(last, m.index));
    last = re.lastIndex;
    if (m[1]) {
      const tag = m[1].toLowerCase();
      const i = stack.map((n) => rec(n).tag).lastIndexOf(tag);
      if (i > 0) stack.length = i;
      continue;
    }
    if (!m[2]) continue; // comment / doctype
    const tag = m[2].toLowerCase();
    if (tag === 'html' || tag === 'head' || tag === 'body') continue;
    const el = doc.createElement(tag);
    const attrRe = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
    let a;
    while ((a = attrRe.exec(m[3] || ''))) el.setAttribute(a[1].toLowerCase(), decodeEntities(a[2] ?? a[3] ?? a[4] ?? ''));
    appendRaw(top(), el);
    if (RAW.has(tag)) {
      const close = new RegExp(`</${tag}\\s*>`, 'i');
      const rest = html.slice(last);
      const end = rest.search(close);
      const inner = end < 0 ? rest : rest.slice(0, end);
      if (inner) appendRaw(el, doc.createTextNode(tag === 'style' || tag === 'script' ? inner : decodeEntities(inner)));
      last += end < 0 ? rest.length : end + rest.slice(end).match(close)[0].length;
      re.lastIndex = last;
      if (tag === 'textarea') rec(el).value = el.textContent;
      continue;
    }
    if (!VOID.has(tag) && !m[4]) stack.push(el);
  }
  text(html.slice(last));
}

function serialize(node) {
  const r = rec(node);
  if (r.kind === 'text') {
    const p = r.parent && rec(r.parent);
    return p && (p.tag === 'style' || p.tag === 'script') ? r.text : escText(r.text);
  }
  const attrs = [...r.attrs].map(([k, v]) => (v === '' && BOOL_ATTRS.includes(k) ? ` ${k}` : ` ${k}="${escAttr(v)}"`)).join('');
  if (VOID.has(r.tag)) return `<${r.tag}${attrs}>`;
  return `<${r.tag}${attrs}>${r.children.map(serialize).join('')}</${r.tag}>`;
}

// ───────────────────────────── selectors ─────────────────────────────

function parseSelector(sel) {
  const groups = [];
  for (const part of String(sel).split(',')) {
    const src = part.trim();
    if (!src) throw new SyntaxError(`'${sel}' is not a valid selector`);
    const steps = [];
    const re = /\s*(>|\+|~)?\s*([^\s>+~]+)/g;
    let m;
    while ((m = re.exec(src))) {
      const comp = m[2];
      const c = { comb: m[1] || (steps.length ? ' ' : null), tag: null, id: null, classes: [], attrs: [], pseudo: [] };
      const cre = /^(\*|[a-zA-Z][\w-]*)|#([\w-]+)|\.([\w-]+)|\[\s*([\w-]+)\s*(?:([*^$~|]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\]\s]+)))?\s*\]|:([\w-]+)(?:\(([^)]*)\))?/g;
      let pos = 0;
      let x;
      while ((x = cre.exec(comp)) && x.index === pos) {
        pos = cre.lastIndex;
        if (x[1]) c.tag = x[1] === '*' ? null : x[1].toLowerCase();
        else if (x[2]) c.id = x[2];
        else if (x[3]) c.classes.push(x[3]);
        else if (x[4]) c.attrs.push({ name: x[4].toLowerCase(), op: x[5], value: x[6] ?? x[7] ?? x[8] });
        else if (x[9]) c.pseudo.push({ name: x[9], arg: x[10] });
      }
      if (pos !== comp.length) throw new SyntaxError(`'${sel}' is not a valid selector`);
      steps.push(c);
    }
    groups.push(steps);
  }
  return groups;
}

function matchCompound(el, c) {
  const r = rec(el);
  if (!r || r.kind !== 'el') return false;
  if (c.tag && r.tag !== c.tag) return false;
  if (c.id && r.attrs.get('id') !== c.id) return false;
  if (c.classes.length) {
    const cls = (r.attrs.get('class') || '').split(/\s+/);
    if (!c.classes.every((k) => cls.includes(k))) return false;
  }
  for (const a of c.attrs) {
    if (!r.attrs.has(a.name)) return false;
    const v = r.attrs.get(a.name);
    if (a.op === '=' && v !== a.value) return false;
    if (a.op === '*=' && !v.includes(a.value)) return false;
    if (a.op === '^=' && !v.startsWith(a.value)) return false;
    if (a.op === '$=' && !v.endsWith(a.value)) return false;
    if (a.op === '~=' && !v.split(/\s+/).includes(a.value)) return false;
  }
  for (const p of c.pseudo) {
    const sibs = r.parent ? rec(r.parent).children.filter((n) => rec(n).kind === 'el') : [el];
    const i = sibs.indexOf(el);
    if (p.name === 'first-child' && i !== 0) return false;
    if (p.name === 'last-child' && i !== sibs.length - 1) return false;
    if (p.name === 'nth-child' && i + 1 !== Number(p.arg)) return false;
    if (p.name === 'checked' && !el.checked) return false;
    if (p.name === 'not' && matches(el, p.arg)) return false;
    if (!['first-child', 'last-child', 'nth-child', 'checked', 'not'].includes(p.name)) {
      throw new SyntaxError(`The selector :${p.name} isn't supported here`);
    }
  }
  return true;
}

function matchSteps(el, steps, i) {
  if (!matchCompound(el, steps[i])) return false;
  if (i === 0) return true;
  const comb = steps[i].comb;
  if (comb === '>') {
    const p = rec(el).parent;
    return !!p && rec(p).kind === 'el' && matchSteps(p, steps, i - 1);
  }
  if (comb === ' ') {
    for (let p = rec(el).parent; p && rec(p).kind === 'el'; p = rec(p).parent) if (matchSteps(p, steps, i - 1)) return true;
    return false;
  }
  const parent = rec(el).parent;
  if (!parent) return false;
  const sibs = rec(parent).children.filter((n) => rec(n).kind === 'el');
  const idx = sibs.indexOf(el);
  if (comb === '+') return idx > 0 && matchSteps(sibs[idx - 1], steps, i - 1);
  for (let k = idx - 1; k >= 0; k--) if (matchSteps(sibs[k], steps, i - 1)) return true;
  return false;
}

function matches(el, sel) {
  return parseSelector(sel).some((steps) => matchSteps(el, steps, steps.length - 1));
}

function descendants(node, out = []) {
  for (const c of rec(node).children) {
    if (rec(c).kind === 'el') {
      out.push(c);
      descendants(c, out);
    }
  }
  return out;
}

function queryAll(root, sel) {
  const groups = parseSelector(sel);
  return descendants(root).filter((el) => groups.some((steps) => matchSteps(el, steps, steps.length - 1)));
}

// ───────────────────────────── tree helpers ─────────────────────────────

function touch(node) {
  const r = rec(node);
  rec(r.doc).version++;
}

function detach(node) {
  const r = rec(node);
  if (r.parent) {
    const pc = rec(r.parent).children;
    const i = pc.indexOf(node);
    if (i >= 0) pc.splice(i, 1);
    r.parent = null;
  }
}

function appendRaw(parent, node) {
  detach(node);
  rec(parent).children.push(node);
  rec(node).parent = parent;
}

function toNode(doc, x) {
  if (x instanceof VNode) return x;
  return doc.createTextNode(String(x));
}

function assertNode(x, method) {
  if (!(x instanceof VNode)) throw new TypeError(`Failed to execute '${method}': parameter 1 is not of type 'Node'.`);
  return x;
}

function insert(parent, node, index) {
  if (node === parent || (rec(node).kind === 'el' && descendants(node).includes(parent))) {
    throw new Error("Failed to insert: the new child element contains the parent.");
  }
  detach(node);
  const pc = rec(parent).children;
  pc.splice(index < 0 || index > pc.length ? pc.length : index, 0, node);
  rec(node).parent = parent;
  touch(parent);
}

function textOf(node) {
  const r = rec(node);
  if (r.kind === 'text') return r.text;
  return r.children.map(textOf).join('');
}

function setChildrenText(node, value) {
  const r = rec(node);
  for (const c of r.children) rec(c).parent = null;
  r.children = [];
  const s = value === null || value === undefined ? '' : String(value);
  if (s) appendRaw(node, r.doc.createTextNode(s));
  touch(node);
}

const camelToKebab = (k) => k.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
const kebabToCamel = (k) => k.replace(/-([a-z])/g, (_, c) => c.toUpperCase());

function parseStyle(s) {
  const map = new Map();
  for (const decl of (s || '').split(';')) {
    const i = decl.indexOf(':');
    if (i > 0) map.set(decl.slice(0, i).trim().toLowerCase(), decl.slice(i + 1).trim());
  }
  return map;
}
const styleText = (map) => [...map].map(([k, v]) => `${k}: ${v}`).join('; ');

// ───────────────────────────── node classes ─────────────────────────────

export class VNode {
  get parentNode() {
    return rec(this).parent;
  }
  get parentElement() {
    const p = rec(this).parent;
    return p && rec(p).kind === 'el' ? p : null;
  }
  get textContent() {
    return textOf(this);
  }
  get nextSibling() {
    const p = rec(this).parent;
    if (!p) return null;
    const c = rec(p).children;
    return c[c.indexOf(this) + 1] ?? null;
  }
  get previousSibling() {
    const p = rec(this).parent;
    if (!p) return null;
    const c = rec(p).children;
    return c[c.indexOf(this) - 1] ?? null;
  }
  remove() {
    const p = rec(this).parent;
    if (p) {
      detach(this);
      touch(p);
    }
  }
}

export class VText extends VNode {
  get nodeName() {
    return '#text';
  }
  get nodeType() {
    return 3;
  }
  get textContent() {
    return rec(this).text;
  }
  set textContent(v) {
    rec(this).text = String(v ?? '');
    touch(this);
  }
  get data() {
    return rec(this).text;
  }
  set data(v) {
    this.textContent = v;
  }
  [INSPECT]() {
    return JSON.stringify(rec(this).text);
  }
}

class ClassList {
  constructor(el) {
    S.set(this, { el });
  }
  #list() {
    return (rec(rec(this).el).attrs.get('class') || '').split(/\s+/).filter(Boolean);
  }
  #write(list) {
    rec(this).el.setAttribute('class', list.join(' '));
  }
  get length() {
    return this.#list().length;
  }
  get value() {
    return this.#list().join(' ');
  }
  contains(c) {
    return this.#list().includes(String(c));
  }
  add(...cs) {
    const l = this.#list();
    for (const c of cs) if (!l.includes(String(c))) l.push(String(c));
    this.#write(l);
  }
  remove(...cs) {
    this.#write(this.#list().filter((c) => !cs.map(String).includes(c)));
  }
  toggle(c, force) {
    const has = this.contains(c);
    const want = force === undefined ? !has : !!force;
    if (want && !has) this.add(c);
    if (!want && has) this.remove(c);
    return want;
  }
  replace(a, b) {
    if (!this.contains(a)) return false;
    this.#write(this.#list().map((c) => (c === String(a) ? String(b) : c)));
    return true;
  }
  forEach(fn) {
    this.#list().forEach((c, i) => fn(c, i));
  }
  [INSPECT]() {
    return `DOMTokenList [${this.#list().map((c) => `'${c}'`).join(', ')}]`;
  }
}

function makeStyle(el) {
  const read = () => parseStyle(rec(el).attrs.get('style'));
  const target = Object.create(null);
  return new Proxy(target, {
    get(_, k) {
      if (k === INSPECT) return () => `CSSStyleDeclaration { ${styleText(read())} }`;
      if (typeof k !== 'string') return undefined;
      if (k === 'cssText') return styleText(read());
      if (k === 'setProperty') return (name, v) => this.set(_, kebabToCamel(String(name)), v);
      if (k === 'removeProperty') return (name) => this.set(_, kebabToCamel(String(name)), '');
      if (k === 'getPropertyValue') return (name) => read().get(String(name)) ?? '';
      return read().get(camelToKebab(k)) ?? '';
    },
    set(_, k, v) {
      if (typeof k !== 'string') return true;
      if (k === 'cssText') {
        el.setAttribute('style', String(v));
        return true;
      }
      const map = read();
      const key = k.startsWith('--') ? k : camelToKebab(k);
      const val = v === null || v === undefined ? '' : String(v);
      if (val === '') map.delete(key);
      else map.set(key, val);
      if (map.size) el.setAttribute('style', styleText(map));
      else el.removeAttribute('style');
      return true;
    },
    ownKeys() {
      return [];
    },
    getOwnPropertyDescriptor() {
      return undefined;
    },
  });
}

function makeDataset(el) {
  return new Proxy(Object.create(null), {
    get(_, k) {
      if (typeof k !== 'string') return undefined;
      const v = rec(el).attrs.get('data-' + camelToKebab(k));
      return v ?? undefined;
    },
    set(_, k, v) {
      if (typeof k === 'string') el.setAttribute('data-' + camelToKebab(k), String(v));
      return true;
    },
    deleteProperty(_, k) {
      if (typeof k === 'string') el.removeAttribute('data-' + camelToKebab(k));
      return true;
    },
    ownKeys() {
      return [...rec(el).attrs.keys()].filter((k) => k.startsWith('data-')).map((k) => kebabToCamel(k.slice(5)));
    },
    getOwnPropertyDescriptor(_, k) {
      const v = typeof k === 'string' ? rec(el).attrs.get('data-' + camelToKebab(k)) : undefined;
      return v === undefined ? undefined : { value: v, enumerable: true, configurable: true, writable: true };
    },
  });
}

export class VElement extends VNode {
  get nodeType() {
    return 1;
  }
  get tagName() {
    return rec(this).tag.toUpperCase();
  }
  get nodeName() {
    return this.tagName;
  }
  get localName() {
    return rec(this).tag;
  }
  get className() {
    return rec(this).attrs.get('class') || '';
  }
  set className(v) {
    this.setAttribute('class', String(v));
  }
  get classList() {
    const r = rec(this);
    return (r.classList ||= new ClassList(this));
  }
  get style() {
    const r = rec(this);
    return (r.style ||= makeStyle(this));
  }
  set style(v) {
    this.setAttribute('style', String(v));
  }
  get dataset() {
    const r = rec(this);
    return (r.dataset ||= makeDataset(this));
  }
  get textContent() {
    return textOf(this);
  }
  set textContent(v) {
    setChildrenText(this, v);
  }
  get innerText() {
    return textOf(this);
  }
  set innerText(v) {
    setChildrenText(this, v);
  }
  get innerHTML() {
    return rec(this).children.map(serialize).join('');
  }
  set innerHTML(v) {
    const r = rec(this);
    for (const c of r.children) rec(c).parent = null;
    r.children = [];
    parseInto(r.doc, this, String(v ?? ''));
    touch(this);
  }
  get outerHTML() {
    return serialize(this);
  }
  get value() {
    const r = rec(this);
    if (r.tag === 'select') {
      const opts = queryAll(this, 'option');
      const sel = opts.find((o) => rec(o).selected) || opts.find((o) => rec(o).attrs.has('selected')) || opts[0];
      return sel ? sel.value : '';
    }
    if (r.tag === 'option') return r.attrs.get('value') ?? textOf(this);
    if (r.value === undefined) return r.attrs.get('value') ?? (r.tag === 'input' && this.type === 'checkbox' ? 'on' : '');
    return r.value;
  }
  set value(v) {
    const r = rec(this);
    const s = v === null || v === undefined ? '' : String(v);
    if (r.tag === 'select') {
      for (const o of queryAll(this, 'option')) rec(o).selected = o.value === s;
    } else if (r.tag === 'option') this.setAttribute('value', s);
    else r.value = s;
    touch(this);
  }
  get checked() {
    const r = rec(this);
    return r.checked === undefined ? r.attrs.has('checked') : r.checked;
  }
  set checked(v) {
    rec(this).checked = !!v;
    touch(this);
  }
  get disabled() {
    return rec(this).attrs.has('disabled');
  }
  set disabled(v) {
    this.toggleAttribute('disabled', !!v);
  }
  get hidden() {
    return rec(this).attrs.has('hidden');
  }
  set hidden(v) {
    this.toggleAttribute('hidden', !!v);
  }
  get type() {
    const r = rec(this);
    return r.attrs.get('type') || (r.tag === 'button' ? 'submit' : r.tag === 'input' ? 'text' : '');
  }
  set type(v) {
    this.setAttribute('type', String(v));
  }

  get children() {
    return rec(this).children.filter((n) => rec(n).kind === 'el');
  }
  get childNodes() {
    return [...rec(this).children];
  }
  get childElementCount() {
    return this.children.length;
  }
  get firstChild() {
    return rec(this).children[0] ?? null;
  }
  get lastChild() {
    const c = rec(this).children;
    return c[c.length - 1] ?? null;
  }
  get firstElementChild() {
    return this.children[0] ?? null;
  }
  get lastElementChild() {
    const c = this.children;
    return c[c.length - 1] ?? null;
  }
  get nextElementSibling() {
    const p = rec(this).parent;
    if (!p) return null;
    const c = rec(p).children.filter((n) => rec(n).kind === 'el');
    return c[c.indexOf(this) + 1] ?? null;
  }
  get previousElementSibling() {
    const p = rec(this).parent;
    if (!p) return null;
    const c = rec(p).children.filter((n) => rec(n).kind === 'el');
    return c[c.indexOf(this) - 1] ?? null;
  }

  getAttribute(name) {
    return rec(this).attrs.get(String(name).toLowerCase()) ?? null;
  }
  setAttribute(name, value) {
    const n = String(name).toLowerCase();
    if (!/^[a-z_:][\w:.-]*$/.test(n)) throw new Error(`'${name}' is not a valid attribute name.`);
    rec(this).attrs.set(n, String(value));
    if (n === 'value') delete rec(this).value;
    touch(this);
  }
  removeAttribute(name) {
    rec(this).attrs.delete(String(name).toLowerCase());
    touch(this);
  }
  hasAttribute(name) {
    return rec(this).attrs.has(String(name).toLowerCase());
  }
  toggleAttribute(name, force) {
    const has = this.hasAttribute(name);
    const want = force === undefined ? !has : !!force;
    if (want) this.setAttribute(name, '');
    else this.removeAttribute(name);
    return want;
  }

  appendChild(node) {
    insert(this, assertNode(node, 'appendChild'), -1);
    return node;
  }
  append(...nodes) {
    for (const n of nodes) insert(this, toNode(rec(this).doc, n), -1);
  }
  prepend(...nodes) {
    nodes.forEach((n, i) => insert(this, toNode(rec(this).doc, n), i));
  }
  insertBefore(node, ref) {
    assertNode(node, 'insertBefore');
    if (ref === null || ref === undefined) return this.appendChild(node);
    const i = rec(this).children.indexOf(ref);
    if (i < 0) throw new Error("Failed to execute 'insertBefore': The node before which the new node is to be inserted is not a child of this node.");
    insert(this, node, i);
    return node;
  }
  removeChild(node) {
    if (!(node instanceof VNode) || rec(node).parent !== this) {
      throw new Error("Failed to execute 'removeChild': The node to be removed is not a child of this node.");
    }
    node.remove();
    return node;
  }
  replaceChildren(...nodes) {
    const r = rec(this);
    for (const c of r.children) rec(c).parent = null;
    r.children = [];
    for (const n of nodes) appendRaw(this, toNode(r.doc, n));
    touch(this);
  }
  replaceWith(...nodes) {
    const p = rec(this).parent;
    if (!p) return;
    let i = rec(p).children.indexOf(this);
    detach(this);
    for (const n of nodes) insert(p, toNode(rec(this).doc, n), i++);
    touch(p);
  }
  before(...nodes) {
    const p = rec(this).parent;
    if (!p) return;
    for (const n of nodes) insert(p, toNode(rec(this).doc, n), rec(p).children.indexOf(this));
  }
  after(...nodes) {
    const p = rec(this).parent;
    if (!p) return;
    let i = rec(p).children.indexOf(this) + 1;
    for (const n of nodes) insert(p, toNode(rec(this).doc, n), i++);
  }
  cloneNode(deep = false) {
    const r = rec(this);
    const copy = r.doc.createElement(r.tag);
    for (const [k, v] of r.attrs) rec(copy).attrs.set(k, v);
    if (deep) for (const c of r.children) appendRaw(copy, rec(c).kind === 'el' ? c.cloneNode(true) : r.doc.createTextNode(rec(c).text));
    return copy;
  }
  contains(node) {
    return node === this || descendants(this).includes(node);
  }

  querySelector(sel) {
    return queryAll(this, sel)[0] ?? null;
  }
  querySelectorAll(sel) {
    return queryAll(this, sel);
  }
  getElementsByTagName(tag) {
    return queryAll(this, String(tag));
  }
  getElementsByClassName(c) {
    return queryAll(this, String(c).trim().split(/\s+/).map((x) => '.' + x).join(''));
  }
  matches(sel) {
    return matches(this, sel);
  }
  closest(sel) {
    for (let n = this; n && rec(n).kind === 'el'; n = rec(n).parent) if (matches(n, sel)) return n;
    return null;
  }

  addEventListener(type, fn, opts) {
    addListener(this, type, fn, opts);
  }
  removeEventListener(type, fn) {
    removeListener(this, type, fn);
  }
  click() {
    // replaced by a stepper inside the interpreter; this fallback runs listeners without stepping
    rec(rec(this).doc).dispatchSync(this, 'click', {});
  }
  focus() {
    rec(rec(this).doc).focused = this;
  }
  blur() {}

  [INSPECT](short) {
    const r = rec(this);
    const id = r.attrs.get('id');
    const cls = r.attrs.get('class');
    if (short) return `<${r.tag}${id ? '#' + id : ''}${cls ? '.' + cls.trim().split(/\s+/).join('.') : ''}>`;
    const html = serialize(this);
    return html.length > 160 ? html.slice(0, 157) + '…' : html;
  }
}

for (const name of REFLECT) {
  if (Object.getOwnPropertyDescriptor(VElement.prototype, name)) continue;
  const prop = name === 'for' ? 'htmlFor' : name;
  Object.defineProperty(VElement.prototype, prop, {
    get() {
      return rec(this).attrs.get(name) ?? '';
    },
    set(v) {
      this.setAttribute(name, String(v));
    },
    configurable: true,
  });
}

function addListener(node, type, fn, opts) {
  if (typeof fn !== 'function') throw new TypeError("Failed to execute 'addEventListener': The callback provided as parameter 2 is not a function.");
  const r = rec(node);
  const list = r.listeners.get(String(type)) || [];
  r.listeners.set(String(type), list);
  if (list.some((l) => l.fn === fn)) return; // adding the same listener twice does nothing
  list.push({ fn, once: !!(opts && typeof opts === 'object' && opts.once) });
  rec(r.doc === node ? node : r.doc).listenerCount++;
}
function removeListener(node, type, fn) {
  const r = rec(node);
  const list = r.listeners.get(String(type));
  if (!list) return;
  const i = list.findIndex((l) => l.fn === fn);
  if (i >= 0) {
    list.splice(i, 1);
    rec(r.doc === node ? node : r.doc).listenerCount--;
  }
}

export class VEvent {
  constructor(type, init = {}) {
    S.set(this, { stopped: false, immediate: false });
    this.type = type;
    this.target = init.target ?? null;
    this.currentTarget = null;
    this.defaultPrevented = false;
    this.bubbles = init.bubbles !== false;
    if (init.key !== undefined) {
      this.key = init.key;
      this.code = init.code ?? '';
      this.shiftKey = !!init.shiftKey;
    }
  }
  preventDefault() {
    this.defaultPrevented = true;
  }
  stopPropagation() {
    rec(this).stopped = true;
  }
  stopImmediatePropagation() {
    rec(this).stopped = true;
    rec(this).immediate = true;
  }
  [INSPECT]() {
    return `Event { type: '${this.type}', target: ${this.target ? this.target[INSPECT](true) : 'null'} }`;
  }
}

export class VDocument extends VNode {
  constructor() {
    super();
    S.set(this, { kind: 'doc', doc: this, parent: null, children: [], attrs: new Map(), listeners: new Map(), version: 0, listenerCount: 0, title: '' });
    const body = this.createElement('body');
    const head = this.createElement('head');
    rec(this).body = body;
    rec(this).head = head;
  }
  get body() {
    return rec(this).body;
  }
  get head() {
    return rec(this).head;
  }
  get documentElement() {
    return rec(this).body;
  }
  get title() {
    return rec(this).title;
  }
  set title(v) {
    rec(this).title = String(v);
    rec(this).version++;
  }
  get nodeType() {
    return 9;
  }
  createElement(tag) {
    const t = String(tag).toLowerCase();
    if (!/^[a-z][\w-]*$/.test(t)) throw new Error(`Failed to execute 'createElement': The tag name provided ('${tag}') is not a valid name.`);
    const el = new VElement();
    S.set(el, { kind: 'el', doc: this, tag: t, parent: null, children: [], attrs: new Map(), listeners: new Map() });
    return el;
  }
  createTextNode(text) {
    const n = new VText();
    S.set(n, { kind: 'text', doc: this, text: String(text), parent: null });
    return n;
  }
  getElementById(id) {
    return descendants(rec(this).body).find((el) => rec(el).attrs.get('id') === String(id)) ?? null;
  }
  querySelector(sel) {
    return queryAll(rec(this).body, sel)[0] ?? null;
  }
  querySelectorAll(sel) {
    return queryAll(rec(this).body, sel);
  }
  getElementsByTagName(tag) {
    return queryAll(rec(this).body, String(tag));
  }
  getElementsByClassName(c) {
    return rec(this).body.getElementsByClassName(c);
  }
  addEventListener(type, fn, opts) {
    addListener(this, type, fn, opts);
  }
  removeEventListener(type, fn) {
    removeListener(this, type, fn);
  }
  [INSPECT]() {
    return '#document';
  }
}

// ───────────────────────────── public helpers ─────────────────────────────

/** Path an event travels: target, its ancestors, then the document. */
function eventPath(target) {
  const path = [];
  for (let n = target; n; n = rec(n).parent) {
    if (rec(n).kind === 'text') continue;
    path.push(n);
  }
  const doc = rec(target).doc;
  if (path[path.length - 1] !== doc) path.push(doc);
  return path;
}

/** The default action the browser performs after listeners ran (checkbox toggling happens before). */
function prepare(target, type) {
  const r = rec(target);
  if (type === 'click' && r.kind === 'el' && r.tag === 'input' && ['checkbox', 'radio'].includes(target.type)) {
    target.checked = target.type === 'radio' ? true : !target.checked;
  }
}

const describe = (n) => (n && n[INSPECT] ? n[INSPECT](true) : 'the page');

/**
 * Create the DOM for one program run. `interp` must provide callFunction (a generator), runSync and timers.
 */
export function createDom(interp, html = '') {
  const doc = new VDocument();
  parseInto(doc, doc.body, html);
  const dr = rec(doc);

  function* dispatchGen(target, type, init, announce) {
    const ev = new VEvent(type, { ...init, target });
    if (announce) {
      yield {
        type: 'info',
        msg: `🖱️ A "${type}" event happened on ${describe(target)}, so its event listener runs now.`,
        event: type,
      };
    }
    prepare(target, type);
    const path = ev.bubbles ? eventPath(target) : [target];
    for (const node of path) {
      const list = (rec(node).listeners.get(type) || []).slice();
      ev.currentTarget = node;
      for (const l of list) {
        if (l.once) removeListener(node, type, l.fn);
        yield interp.callFunction(l.fn, node, [ev], null);
        if (rec(ev).immediate) break;
      }
      if (rec(ev).stopped) break;
    }
    ev.currentTarget = null;
    if (type === 'click' && !ev.defaultPrevented && rec(target).kind === 'el') {
      const form = target.closest('form');
      const isSubmit = (rec(target).tag === 'button' && target.type === 'submit') || (rec(target).tag === 'input' && target.type === 'submit');
      if (form && isSubmit) yield dispatchGen(form, 'submit', {}, false);
    }
    return !ev.defaultPrevented;
  }

  dr.dispatchSync = (target, type, init) => interp.runSync(dispatchGen(target, type, init, false));

  // el.click() inside learner code steps through the listeners like a normal call
  interp.steppers.set(VElement.prototype.click, function* (el) {
    if (!(el instanceof VElement)) return undefined;
    yield dispatchGen(el, 'click', {}, false);
    return undefined;
  });

  return {
    document: doc,
    get version() {
      return dr.version;
    },
    get listenerCount() {
      return dr.listenerCount;
    },
    hasListeners() {
      return dr.listenerCount > 0;
    },
    /** Queue an event as a task (used by the UI preview). */
    queue(target, type, init = {}) {
      const id = ++interp.timerSeq;
      interp.timers.push({ id, seq: id, time: interp.virtualTime, delay: 0, job: dispatchGen(target, type, init, true) });
    },
    /** Run an event right now to completion (used by task checkers). */
    fire(target, type, init = {}) {
      return interp.runSync(dispatchGen(target, type, init, false));
    },
    setValue(target, v) {
      if (target instanceof VElement) {
        rec(target).value = String(v);
        dr.version++;
      }
    },
  };
}

/** Read-only view of the tree for the preview renderer. */
export function nodeInfo(node) {
  const r = rec(node);
  if (!r) return null;
  if (r.kind === 'text') return { kind: 'text', text: r.text };
  return {
    kind: r.kind,
    tag: r.tag,
    attrs: r.attrs,
    children: r.children,
    value: r.value,
    checked: r.checked,
    selected: r.selected,
  };
}

export function isVNode(x) {
  return x instanceof VNode;
}
