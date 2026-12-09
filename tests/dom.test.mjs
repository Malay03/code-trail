import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Interpreter } from '../src/engine/interpreter.js';

function run(html, code) {
  const out = [];
  const it = new Interpreter({ html, onOutput: (o) => out.push(o.text) });
  it.load(code);
  while (it.nextEvent());
  return { it, out, doc: it.dom.document };
}

test('query, read and change text', () => {
  const { out, doc } = run('<h1 id="t" class="a b">Hi &amp; bye</h1><p>x</p>', `
    const h = document.querySelector('#t');
    console.log(h.textContent, h.tagName, h.classList.contains('b'));
    h.textContent = 'Changed';`);
  assert.deepEqual(out, ['Hi & bye H1 true']);
  assert.equal(doc.getElementById('t').textContent, 'Changed');
});

test('selectors: descendant, child, attribute, pseudo, list', () => {
  const { out } = run('<ul id="l"><li class="x">a</li><li>b</li><li data-k="v">c</li></ul><div><p><span>s</span></p></div>', `
    console.log(document.querySelectorAll('#l > li').length, document.querySelector('li:last-child').textContent,
      document.querySelector('[data-k="v"]').textContent, document.querySelector('div span').textContent,
      document.querySelectorAll('li.x, span').length, document.querySelector('li:not(.x)').textContent);`);
  assert.deepEqual(out, ['3 c c s 2 b']);
});

test('create, append, remove and innerHTML round-trip', () => {
  const { doc } = run('<ul id="l"></ul>', `
    const l = document.getElementById('l');
    for (const name of ['a', 'b', 'c']) { const li = document.createElement('li'); li.textContent = name; l.append(li); }
    l.firstElementChild.remove();
    l.insertAdjacentHTML?.('beforeend', '');`);
  assert.equal(doc.getElementById('l').innerHTML, '<li>b</li><li>c</li>');
});

test('innerHTML parses markup and escapes text', () => {
  const { doc } = run('<div id="d"></div>', `
    const d = document.getElementById('d');
    d.innerHTML = '<b>bold</b> <i>it</i>';
    const p = document.createElement('p'); p.textContent = '<script>'; d.append(p);`);
  assert.equal(doc.getElementById('d').innerHTML, '<b>bold</b> <i>it</i><p>&lt;script&gt;</p>');
});

test('style and classList and dataset', () => {
  const { doc, out } = run('<div id="d" data-user-id="7"></div>', `
    const d = document.getElementById('d');
    d.style.backgroundColor = 'red'; d.style.width = '10px';
    d.classList.add('on'); d.classList.toggle('on'); d.classList.toggle('big');
    console.log(d.dataset.userId, d.style.width);`);
  const d = doc.getElementById('d');
  assert.equal(d.getAttribute('style'), 'background-color: red; width: 10px');
  assert.equal(d.className, 'big');
  assert.deepEqual(out, ['7 10px']);
});

test('queued events run listeners on the event loop, with bubbling and target', () => {
  const { it, out, doc } = run('<div id="box"><button id="b">Go</button></div>', `
    let n = 0;
    document.getElementById('box').addEventListener('click', (e) => console.log('box saw', e.target.id));
    document.getElementById('b').addEventListener('click', () => { n++; console.log('clicked', n); });`);
  it.dom.queue(doc.getElementById('b'), 'click');
  it.dom.queue(doc.getElementById('b'), 'click');
  while (it.nextEvent());
  assert.deepEqual(out, ['clicked 1', 'box saw b', 'clicked 2', 'box saw b']);
});

test('el.click() inside code steps into listeners; submit + preventDefault', () => {
  const { out } = run('<form id="f"><input id="name" value="Ada"><button>Send</button></form>', `
    const f = document.getElementById('f');
    f.addEventListener('submit', (e) => { e.preventDefault(); console.log('hi', document.getElementById('name').value); });
    document.querySelector('button').click();`);
  assert.deepEqual(out, ['hi Ada']);
});

test('console.log of an element is readable', () => {
  const { out } = run('<p id="x" class="c">t</p>', `console.log(document.getElementById('x')); console.log([document.getElementById('x')]);`);
  assert.deepEqual(out, ['<p id="x" class="c">t</p>', '[<p#x.c>]']);
});

test('DOM errors are friendly and missing elements crash like a browser', () => {
  assert.throws(() => run('<p></p>', `document.querySelector('#nope').textContent = 'x';`), (e) => /Cannot set properties of null/.test(String(e.value?.message ?? e.message)));
});
