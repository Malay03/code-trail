// Autocomplete suggestions for the code editor.

const KEYWORDS = ['const', 'let', 'function', 'return', 'if', 'else', 'for', 'while', 'break', 'continue', 'switch', 'case', 'default', 'class', 'extends', 'constructor', 'new', 'this', 'super', 'true', 'false', 'null', 'undefined', 'typeof', 'instanceof', 'async', 'await', 'try', 'catch', 'finally', 'throw', 'static', 'delete', 'of', 'in'];

const GLOBALS = {
  console: 'obj', Math: 'obj', JSON: 'obj', Object: 'obj', Array: 'obj', Number: 'obj', String: 'obj', Boolean: 'obj',
  Promise: 'obj', Map: 'obj', Set: 'obj', Date: 'obj', Error: 'obj', TypeError: 'obj', RangeError: 'obj', document: 'obj',
  setTimeout: 'fn', setInterval: 'fn', clearTimeout: 'fn', clearInterval: 'fn', parseInt: 'fn', parseFloat: 'fn',
  isNaN: 'fn', structuredClone: 'fn', queueMicrotask: 'fn',
};

const fn = (label, detail) => ({ label, kind: 'fn', insert: label + '()', caret: label.length + 1, detail });
const prop = (label, detail) => ({ label, kind: 'prop', detail });

const MEMBERS = {
  console: [fn('log', 'print values'), fn('error'), fn('warn'), fn('info'), fn('table', 'print a table'), fn('group'), fn('groupEnd'), fn('count'), fn('time'), fn('timeEnd')],
  Math: [fn('floor', 'round down'), fn('ceil', 'round up'), fn('round'), fn('random', '0 ≤ n < 1'), fn('max'), fn('min'), fn('abs'), fn('pow'), fn('sqrt'), fn('trunc'), fn('sign'), prop('PI', '3.14159…')],
  JSON: [fn('stringify', 'value → text'), fn('parse', 'text → value')],
  Object: [fn('keys'), fn('values'), fn('entries'), fn('assign'), fn('freeze'), fn('fromEntries'), fn('create'), fn('getPrototypeOf')],
  Array: [fn('isArray'), fn('from'), fn('of')],
  Number: [fn('isInteger'), fn('parseFloat'), fn('parseInt'), fn('isNaN'), fn('isFinite'), prop('MAX_SAFE_INTEGER')],
  String: [fn('fromCharCode')],
  Promise: [fn('all'), fn('resolve'), fn('reject'), fn('race'), fn('allSettled'), fn('any')],
  document: [fn('querySelector', 'first match'), fn('querySelectorAll', 'all matches'), fn('getElementById'), fn('createElement'), fn('createTextNode'), fn('addEventListener'), prop('body'), prop('title')],
};

// After any other "." we don't know the type, so offer the most common members of arrays, strings,
// numbers, objects, Map/Set, promises and DOM elements.
const COMMON = [
  prop('length'), fn('push', 'add to end'), fn('pop', 'remove last'), fn('shift', 'remove first'), fn('unshift', 'add to start'),
  fn('slice'), fn('splice'), fn('map', 'transform each'), fn('filter', 'keep some'), fn('reduce', 'combine into one'), fn('forEach', 'do for each'),
  fn('find'), fn('findIndex'), fn('includes'), fn('indexOf'), fn('join'), fn('sort'), fn('reverse'), fn('some'), fn('every'), fn('flat'), fn('flatMap'), fn('at'), fn('concat'), fn('fill'),
  fn('toUpperCase'), fn('toLowerCase'), fn('trim'), fn('split'), fn('replace'), fn('replaceAll'), fn('startsWith'), fn('endsWith'), fn('padStart'), fn('padEnd'), fn('repeat'), fn('charAt'),
  fn('toFixed', 'decimals'), fn('toString'),
  fn('has'), fn('get'), fn('set'), fn('add'), fn('delete'), fn('clear'), prop('size'), fn('keys'), fn('values'), fn('entries'),
  fn('then'), fn('catch'), fn('finally'),
  prop('textContent'), prop('innerHTML'), prop('classList'), prop('style'), prop('value'), prop('checked'), prop('dataset'), prop('children'), prop('parentElement'),
  fn('addEventListener'), fn('removeEventListener'), fn('appendChild'), fn('append'), fn('prepend'), fn('remove'), fn('querySelector'), fn('querySelectorAll'), fn('closest'),
  fn('setAttribute'), fn('getAttribute'), fn('toggle'), fn('contains'), fn('preventDefault'), prop('target'), prop('key'),
  fn('call'), fn('apply'), fn('bind'),
];

const SNIPPETS = [
  { label: 'log', kind: 'snip', insert: 'console.log()', caret: 12, detail: 'console.log(…)' },
  { label: 'fori', kind: 'snip', insert: 'for (let i = 0; i < ; i++) {\n  \n}', caret: 20, detail: 'for loop' },
  { label: 'forof', kind: 'snip', insert: 'for (const item of ) {\n  \n}', caret: 19, detail: 'for...of loop' },
];

const RESERVED = new Set(KEYWORDS);

function identifiersIn(code) {
  const out = new Set();
  const stripped = code.replace(/\/\/.*$/gm, '').replace(/(["'`])(?:\\.|(?!\1)[^\\\n])*\1/g, '""');
  for (const m of stripped.matchAll(/[A-Za-z_$][\w$]*/g)) if (!RESERVED.has(m[0]) && m[0].length > 1) out.add(m[0]);
  return out;
}

export function suggest({ word, dot, object, code }) {
  const w = word.toLowerCase();
  const starts = (label) => label.toLowerCase().startsWith(w) && label !== word;
  if (dot) {
    const list = (MEMBERS[object] || COMMON).filter((it) => !w || it.label.toLowerCase().startsWith(w));
    return list.slice(0, 9);
  }
  // counting how many times the current word appears tells us whether it's only being typed now
  const ids = [...identifiersIn(code)].filter((id) => id !== word && starts(id) && !(id in GLOBALS));
  const items = [
    ...SNIPPETS.filter((s) => starts(s.label)),
    ...ids.map((label) => ({ label, kind: 'var' })),
    ...Object.entries(GLOBALS)
      .filter(([g]) => starts(g))
      .map(([label, kind]) => (kind === 'fn' ? fn(label) : { label, kind: 'obj' })),
    ...KEYWORDS.filter(starts).map((label) => ({ label, kind: 'kw' })),
  ];
  const seen = new Set();
  return items.filter((it) => !seen.has(it.label) && seen.add(it.label)).slice(0, 9);
}
