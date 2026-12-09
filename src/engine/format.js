// Turns runtime values into readable text, roughly like the browser / Node console.
import { CLOSURE, promiseSlots, INSPECT } from './symbols.js';

const MAX_WIDTH = 72;
const MAX_ITEMS = 100;
const MAX_DEPTH = 3;
const IDENT = /^[A-Za-z_$][\w$]*$/;

/** Format one console.log argument (top-level strings are printed raw). */
export function formatValue(v) {
  if (typeof v === 'string') return v;
  if (v instanceof Error) return errorText(v);
  return inspect(v, 0, new Set(), 0);
}

/** Short single-line preview, used for value bubbles and the variables panel. */
export function shortValue(v, max = 40) {
  let s;
  try {
    s = inspect(v, 1, new Set(), 0, true);
  } catch {
    s = '…';
  }
  s = s.replace(/\s*\n\s*/g, ' ');
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

export function errorText(e) {
  let name = 'Error';
  let message = '';
  try {
    name = e.name || 'Error';
    message = e.message;
  } catch {
    /* ignore */
  }
  return message ? `${name}: ${message}` : name;
}

function quote(s) {
  return "'" + s.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n').replace(/\t/g, '\\t') + "'";
}

function fnLabel(f) {
  const c = f[CLOSURE];
  const name = f.name;
  if (c && c.isClass) {
    const parent = Object.getPrototypeOf(f);
    const ext = parent && parent !== Function.prototype && parent.name ? ` extends ${parent.name}` : '';
    return `[class ${name || '(anonymous)'}${ext}]`;
  }
  const kind = c && c.isAsync ? 'AsyncFunction' : 'Function';
  return name ? `[${kind}: ${name}]` : `[${kind} (anonymous)]`;
}

function keyText(k) {
  if (typeof k === 'symbol') return `[${k.toString()}]`;
  return IDENT.test(k) ? k : quote(k);
}

function wrap(open, close, items, indent, forceMulti = false) {
  if (items.length === 0) return open.trimEnd() + close.trimStart();
  const single = open + items.join(', ') + close;
  if (!forceMulti && single.length <= MAX_WIDTH && !single.includes('\n')) return single;
  const pad = '  '.repeat(indent + 1);
  return open.trimEnd() + '\n' + items.map((i) => pad + i).join(',\n') + '\n' + '  '.repeat(indent) + close.trimStart();
}

function inspect(v, depth, seen, indent, compact = false) {
  switch (typeof v) {
    case 'string':
      return quote(v);
    case 'number':
      return Object.is(v, -0) ? '-0' : String(v);
    case 'bigint':
      return `${v}n`;
    case 'boolean':
    case 'undefined':
      return String(v);
    case 'symbol':
      return v.toString();
    case 'function':
      return fnLabel(v);
  }
  if (v === null) return 'null';
  if (seen.has(v)) return '[Circular]';
  if (typeof v[INSPECT] === 'function') return v[INSPECT](compact || depth > 0);

  if (v instanceof Error) return depth === 0 ? errorText(v) : `[${errorText(v)}]`;
  if (v instanceof Date) return isNaN(v) ? 'Invalid Date' : v.toISOString();
  if (v instanceof RegExp) return String(v);

  const tooDeep = depth > MAX_DEPTH || (compact && depth > 1);
  seen.add(v);
  try {
    if (promiseSlots.has(v)) {
      const s = promiseSlots.get(v);
      if (s.state === 'pending') return 'Promise { <pending> }';
      const inner = inspect(s.value, depth + 1, seen, indent, compact);
      return s.state === 'fulfilled' ? `Promise { ${inner} }` : `Promise { <rejected> ${inner} }`;
    }
    if (Array.isArray(v)) {
      if (tooDeep) return '[Array]';
      const items = [];
      let holes = 0;
      const n = Math.min(v.length, MAX_ITEMS);
      for (let i = 0; i < n; i++) {
        if (!(i in v)) {
          holes++;
          continue;
        }
        if (holes) {
          items.push(`<${holes} empty item${holes > 1 ? 's' : ''}>`);
          holes = 0;
        }
        items.push(inspect(v[i], depth + 1, seen, indent + 1, compact));
      }
      if (holes) items.push(`<${holes} empty item${holes > 1 ? 's' : ''}>`);
      if (v.length > MAX_ITEMS) items.push(`... ${v.length - MAX_ITEMS} more items`);
      const nested = items.some((i) => i.startsWith('{') || i.startsWith('['));
      return wrap('[', ']', items, indent, !compact && nested && items.join(', ').length > MAX_WIDTH);
    }
    if (v instanceof Map) {
      if (tooDeep) return '[Map]';
      const items = [...v].map(
        ([k, val]) => `${inspect(k, depth + 1, seen, indent + 1, compact)} => ${inspect(val, depth + 1, seen, indent + 1, compact)}`
      );
      return wrap(`Map(${v.size}) { `, ' }', items, indent);
    }
    if (v instanceof Set) {
      if (tooDeep) return '[Set]';
      const items = [...v].map((x) => inspect(x, depth + 1, seen, indent + 1, compact));
      return wrap(`Set(${v.size}) { `, ' }', items, indent);
    }
    if (v instanceof WeakMap) return 'WeakMap { <items unknown> }';
    if (v instanceof WeakSet) return 'WeakSet { <items unknown> }';

    const proto = Object.getPrototypeOf(v);
    let prefix = '';
    if (proto === null) prefix = '[Object: null prototype] ';
    else if (proto !== Object.prototype) {
      const ctor = Object.getOwnPropertyDescriptor(proto, 'constructor')?.value;
      const name = typeof ctor === 'function' ? ctor.name : '';
      if (name && name !== 'Object') prefix = name + ' ';
    }
    if (tooDeep) return `[${prefix.trim() || 'Object'}]`;
    const items = [];
    for (const k of Reflect.ownKeys(v)) {
      const d = Object.getOwnPropertyDescriptor(v, k);
      if (!d || !d.enumerable) continue;
      let val;
      if (d.get || d.set) val = d.get && d.set ? '[Getter/Setter]' : d.get ? '[Getter]' : '[Setter]';
      else val = inspect(d.value, depth + 1, seen, indent + 1, compact);
      items.push(`${keyText(k)}: ${val}`);
    }
    return wrap(`${prefix}{ `, ' }', items, indent);
  } finally {
    seen.delete(v);
  }
}
