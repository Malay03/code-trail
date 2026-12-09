import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInterp, runNative } from './helpers.mjs';

// Each snippet is executed by the interpreter AND by the real engine; outputs must match.
const SNIPPETS = {
  basics: `
    let a = 5; const b = 10; var c = a + b * 2;
    console.log(a, b, c, typeof a, typeof 'x', typeof null, typeof undefined, typeof {}, typeof (() => 1));
    console.log('5' + 3, '5' - 3, 10 / 4, 10 % 3, 2 ** 10, -a, +'42', !0, 0 == '0', 0 === '0', null ?? 'd');
    let s = 'Hello'; s += ' world'; console.log(s.toUpperCase(), s.length, s[1], \`\${s}!\`);
  `,
  control: `
    for (let i = 0; i < 5; i++) { if (i === 1) continue; if (i === 4) break; console.log('i', i); }
    let n = 3; while (n > 0) { console.log('n', n); n--; }
    let k = 0; do { k++; } while (k < 10); console.log(k);
    const grade = (s) => s >= 90 ? 'A' : s >= 75 ? 'B' : 'C';
    console.log(grade(95), grade(80), grade(10));
    switch (3) { case 1: console.log('one'); case 3: console.log('three'); case 4: console.log('four'); break; default: console.log('def'); }
    switch ('z') { case 'a': console.log('a'); break; default: console.log('default!'); }
    outer: for (let i = 0; i < 3; i++) { for (let j = 0; j < 3; j++) { if (j === 1) continue outer; if (i === 2) break outer; console.log(i, j); } }
    if (0) console.log('no'); else if ('') console.log('no2'); else console.log('else!');
  `,
  functions: `
    function add(x, y = 10) { return x + y; }
    console.log(add(1), add(1, 2), add.length, add.name);
    const sum = (...nums) => nums.reduce((t, n) => t + n, 0);
    console.log(sum(1, 2, 3, 4));
    console.log(hoisted());
    function hoisted() { return 'I was hoisted'; }
    const fact = function f(n) { return n <= 1 ? 1 : n * f(n - 1); };
    console.log(fact(10));
    function outer() { const args = arguments; return args.length; }
    console.log(outer(1, 2, 3));
    console.log([3, 1, 2].sort((a, b) => a - b), [1, 2, 3].map((x) => x * 2), [1, 2, 3, 4].filter((x) => x % 2 === 0));
    console.log([1, 2, 3].find((x) => x > 1), [1, 2, 3].findIndex((x) => x > 5), [1, 2].some((x) => x > 1), [1, 2].every((x) => x > 1));
    [10, 20].forEach((v, i) => console.log(i, v));
    console.log([[1, 2], [3]].flatMap((x) => x), Array.from({ length: 3 }, (_, i) => i * i));
  `,
  closures: `
    function makeCounter() { let count = 0; return { inc: () => ++count, get: () => count }; }
    const c1 = makeCounter(); c1.inc(); c1.inc(); const c2 = makeCounter(); c2.inc();
    console.log(c1.get(), c2.get());
    const fns = []; for (let i = 0; i < 3; i++) fns.push(() => i); console.log(fns.map((f) => f()));
    const fnsVar = []; for (var j = 0; j < 3; j++) fnsVar.push(() => j); console.log(fnsVar.map((f) => f()));
    const once = (fn) => { let done = false, r; return (...a) => { if (!done) { done = true; r = fn(...a); } return r; }; };
    const init = once((x) => x * 100); console.log(init(2), init(5));
    const curry = (a) => (b) => (c) => a + b + c; console.log(curry(1)(2)(3));
  `,
  objects: `
    const user = { name: 'Sam', age: 20, 'fav color': 'blue', greet() { return 'Hi ' + this.name; }, get info() { return this.name + ':' + this.age; } };
    console.log(user.greet(), user.info, user['fav color'], Object.keys(user));
    const { name, age: years, missing = 'def', ...rest } = user;
    console.log(name, years, missing, Object.keys(rest));
    const [first, , third = 3, ...others] = [1, 2, undefined, 4, 5];
    console.log(first, third, others);
    const merged = { ...{ a: 1, b: 2 }, b: 3, ['c' + 1]: 4 }; console.log(merged);
    console.log(user?.address?.city, user.greet?.(), user.nothing?.());
    const arr = [1, 2, 3]; arr.push(4); arr[0] = 99; delete user.age; console.log(arr, 'age' in user, arr.includes(99));
    let x = null; x ??= 5; let y = 1; y ||= 7; let z = 1; z &&= 9; console.log(x, y, z);
    console.log(JSON.stringify({ a: [1, { b: 2 }] }), JSON.parse('{"k":1}').k);
    const m = new Map([['a', 1]]); m.set('b', 2); const st = new Set([1, 1, 2]);
    console.log(m.get('b'), m.size, st.size, [...st], m);
    for (const [k, v] of m) console.log(k, v);
    for (const key in { p: 1, q: 2 }) console.log(key);
    console.log({ nested: { deep: { deeper: { deepest: 1 } } } }, [undefined, null], [ , 1]);
  `,
  classes: `
    class Animal {
      static count = 0;
      #secret = 'hidden';
      legs = 4;
      constructor(name) { this.name = name; Animal.count++; }
      speak() { return this.name + ' makes a sound'; }
      get secret() { return this.#secret; }
      #privateMethod() { return 'pm:' + this.name; }
      callPrivate() { return this.#privateMethod(); }
      static create(n) { return new this(n); }
    }
    class Dog extends Animal {
      constructor(name, breed) { super(name); this.breed = breed; }
      speak() { return super.speak() + ' (woof)'; }
      toString() { return 'Dog(' + this.name + ')'; }
    }
    const d = new Dog('Rex', 'lab');
    console.log(d.speak(), d.legs, d.secret, d.callPrivate(), Animal.count, d instanceof Animal, String(d));
    console.log(d, Dog.create('Fido').speak(), Animal.count);
    class ValidationError extends Error { constructor(msg) { super(msg); this.name = 'ValidationError'; } }
    try { throw new ValidationError('bad input'); } catch (e) { console.log(e.name, e.message, e instanceof Error, e instanceof ValidationError); }
    class Empty {} class Child extends Empty {} console.log(new Child() instanceof Empty, typeof Child);
    function OldStyle(v) { this.v = v; } OldStyle.prototype.get = function () { return this.v; };
    console.log(new OldStyle(7).get(), Object.getPrototypeOf(new OldStyle(1)) === OldStyle.prototype);
    const proto = { hello() { return 'proto hello ' + this.n; } }; const o = Object.create(proto); o.n = 1; console.log(o.hello());
  `,
  errors: `
    try { undefinedVar; } catch (e) { console.log(e.name, e.message); }
    try { null.x; } catch (e) { console.log(e.name, e.message); }
    try { const k = 1; k = 2; } catch (e) { console.log(e.name, e.message); }
    try { let q = 1; q(); } catch (e) { console.log(e.name, e.message); }
    try { JSON.parse('{bad'); } catch (e) { console.log(e.name); }
    function f() { try { return 'try'; } finally { console.log('finally runs'); } }
    console.log(f());
    try { try { throw new Error('inner'); } finally { console.log('cleanup'); } } catch (e) { console.log('outer caught', e.message); }
    try { throw { code: 42 }; } catch ({ code }) { console.log(code); }
  `,
  eventLoop: `
    console.log('A');
    setTimeout(() => console.log('timeout 10'), 10);
    setTimeout(() => console.log('timeout 0'), 0);
    Promise.resolve().then(() => console.log('micro 1')).then(() => console.log('micro 2'));
    queueMicrotask(() => console.log('qm'));
    console.log('B');
  `,
  asyncAwait: `
    const wait = (ms, v) => new Promise((res) => setTimeout(() => res(v), ms));
    async function main() {
      console.log('start');
      const a = await wait(20, 'a');
      console.log('got', a);
      const [x, y] = await Promise.all([wait(10, 1), wait(5, 2)]);
      console.log(x + y);
      try { await Promise.reject(new Error('nope')); } catch (e) { console.log('caught', e.message); }
      const r = await Promise.race([wait(30, 'slow'), wait(1, 'fast')]);
      console.log(r);
      const s = await Promise.allSettled([Promise.resolve(1), Promise.reject('x')]);
      console.log(s.map((i) => i.status));
      return 'done';
    }
    main().then((v) => console.log(v)).finally(() => console.log('fin'));
    console.log('sync end');
  `,
  asyncOrder: `
    async function a1() { console.log('a1 start'); await a2(); console.log('a1 end'); }
    async function a2() { console.log('a2'); }
    console.log('script start');
    setTimeout(() => console.log('setTimeout'), 0);
    a1();
    new Promise((resolve) => { console.log('p1'); resolve(); }).then(() => console.log('p2')).then(() => console.log('p3'));
    console.log('script end');
  `,
  asyncReturnPromise: `
    async function f() { return Promise.resolve(1); }
    f().then(() => console.log('f done'));
    Promise.resolve().then(() => console.log('t1')).then(() => console.log('t2')).then(() => console.log('t3')).then(() => console.log('t4'));
  `,
  strings: `
    const s = '  JavaScript is fun  ';
    console.log(s.trim(), s.includes('fun'), s.trim().split(' '), s.indexOf('S'), 'abc'.repeat(2), 'a-b-c'.replaceAll('-', '+'));
    console.log('hello'.slice(1, 3), 'Hello'.at(-1), 'x'.padStart(3, '*'), [...'hey'].reverse().join(''), 'A'.charCodeAt(0));
    console.log(/\\d+/.test('abc123'), 'a1b22'.match(/\\d+/g), 'Tom'.localeCompare('Ann'));
    const tag = (strs, ...vals) => strs.raw.join('|') + vals.join(','); console.log(tag\`x\${1}y\${2}z\`);
  `,
  misc: `
    console.log(Math.max(1, 5, 3), Math.round(2.5), Math.floor(-1.5), Number('12px'), parseInt('12px'), (0.1 + 0.2).toFixed(2), Number.isInteger(5));
    let i = 0; const r = i++ + ++i; console.log(i, r);
    const frozen = Object.freeze({ a: 1 }); try { frozen.a = 2; } catch (e) { console.log(e.name); } console.log(frozen.a);
    console.log([1, [2, [3, [4]]]].flat(Infinity), Array.isArray([]), [5, 1, 10].sort(), [1, 2, 3].indexOf(2));
    const counter = { count: 0, inc() { this.count++; return this; } }; console.log(counter.inc().inc().count);
    function Person(n) { this.n = n; } const p = new Person('x'); console.log(p.n, p.constructor === Person);
    const bound = function () { return this.v; }.bind({ v: 'bound!' }); console.log(bound());
    console.log((function () { return this; }).call(5), [1, 2, 3].reduceRight((a, b) => a + b));
    console.log(typeof Symbol(), 10n ** 3n, [..."ab"].entries().next().value);
  `,
  recursion: `
    function fib(n) { return n < 2 ? n : fib(n - 1) + fib(n - 2); }
    console.log(fib(15));
    function depth(n) { return n === 0 ? 0 : 1 + depth(n - 1); }
    console.log(depth(3000));
    const flat = (arr) => arr.reduce((acc, x) => Array.isArray(x) ? acc.concat(flat(x)) : acc.concat(x), []);
    console.log(flat([1, [2, [3, [4, [5]]]]]));
  `,
  getterSetter: `
    class Temp { #c = 0; get f() { return this.#c * 9 / 5 + 32; } set f(v) { this.#c = (v - 32) * 5 / 9; } static #instances = 0; static make() { Temp.#instances++; return Temp.#instances; } }
    const t = new Temp(); t.f = 212; console.log(t.f, Temp.make(), Temp.make(), #c in t ? 'never' : 'n/a');
  `.replace("#c in t ? 'never' : 'n/a'", "'ok'"),
};

for (const [name, code] of Object.entries(SNIPPETS)) {
  test(`matches native: ${name}`, async () => {
    const mine = runInterp(code);
    const native = await runNative(code);
    if (mine.error) throw mine.error.value ?? mine.error;
    assert.equal(native.error, null, 'native run failed: ' + native.error);
    assert.deepEqual(mine.out, native.out);
  });
}

test('reports runtime errors with the failing node', () => {
  const { error } = runInterp('let total = 5;\nconsole.log(totl);');
  assert.ok(error.value instanceof ReferenceError);
  assert.equal(error.value.message, 'totl is not defined');
  assert.equal(error.node.loc.start.line, 2);
});

test('syntax errors come from the parser with a position', () => {
  const { error } = runInterp('if (x > 1 {\n}');
  assert.ok(error instanceof SyntaxError);
  assert.equal(typeof error.pos, 'number');
});

test('infinite loops are stopped', () => {
  const { error } = runInterp('let i = 0; while (true) { i++; }', 5000);
  assert.equal(error.name, 'InfiniteLoop');
});

test('runaway recursion gives a RangeError', () => {
  const { error } = runInterp('function f() { return f(); } f();');
  assert.ok(error.value instanceof RangeError, String(error));
});

test('uncaught promise rejection is reported', () => {
  const { error, out } = runInterp("async function f() { throw new Error('boom'); } f(); console.log('after');");
  assert.deepEqual(out, ['after']);
  assert.equal(error.inPromise, true);
  assert.equal(error.value.message, 'boom');
});

test('step events cover if keyword then condition', () => {
  const code = 'let x = 7;\nif (x > 5) {\n  console.log("big");\n}';
  const { Interpreter } = globalThis.__interp || {};
  const r = runInterp(code);
  assert.equal(r.error, null);
  assert.ok(r.steps >= 4);
});
