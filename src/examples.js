// Starter programs for the Examples menu. `html` (optional) turns on the virtual page.
export const EXAMPLES = [
  {
    id: 'hello',
    title: 'Hello, variables',
    code: `// Press "Step" to watch each line run, or Ctrl+Enter to run instantly.
const name = 'Ada';
let age = 36;
age = age + 1;

console.log(\`Hello, \${name}! Next year you'll be \${age}.\`);

if (age >= 18) {
  console.log('You are an adult.');
} else {
  console.log('You are a minor.');
}
`,
  },
  {
    id: 'loops',
    title: 'Loops & arrays',
    code: `const scores = [72, 95, 58, 88, 100];
let total = 0;

for (let i = 0; i < scores.length; i++) {
  total += scores[i];
}
console.log('Average:', total / scores.length);

const passed = scores.filter((s) => s >= 60);
const doubled = scores.map((s) => s * 2);
console.log('Passed:', passed);
console.log('Doubled:', doubled);
`,
  },
  {
    id: 'functions',
    title: 'Functions & recursion',
    code: `function factorial(n) {
  if (n <= 1) return 1;
  return n * factorial(n - 1);
}

const square = (x) => x * x;

console.log(factorial(5));
console.log([1, 2, 3, 4].map(square));
`,
  },
  {
    id: 'closures',
    title: 'Closures',
    code: `function makeCounter() {
  let count = 0;
  return function () {
    count++;
    return count;
  };
}

const counter = makeCounter();
console.log(counter());
console.log(counter());
console.log(counter());
`,
  },
  {
    id: 'objects',
    title: 'Objects & classes',
    code: `class Animal {
  constructor(name) {
    this.name = name;
  }
  speak() {
    return \`\${this.name} makes a sound.\`;
  }
}

class Dog extends Animal {
  speak() {
    return \`\${this.name} barks.\`;
  }
}

const pets = [new Animal('Generic'), new Dog('Rex')];
for (const p of pets) console.log(p.speak());

const user = { name: 'Sam', langs: ['JS', 'Python'] };
const { name, langs } = user;
console.log(name, langs.length, Object.keys(user));
`,
  },
  {
    id: 'async',
    title: 'Event loop: promises & timers',
    code: `console.log('1. sync start');

setTimeout(() => console.log('4. timeout (macrotask)'), 0);

Promise.resolve().then(() => console.log('3. promise (microtask)'));

console.log('2. sync end');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  await wait(500);
  console.log('5. after 500ms (virtual time)');
}
main();
`,
  },
  {
    id: 'errors',
    title: 'Errors & try/catch',
    code: `function divide(a, b) {
  if (b === 0) throw new Error('Cannot divide by zero');
  return a / b;
}

try {
  console.log(divide(10, 2));
  console.log(divide(1, 0));
} catch (err) {
  console.error('Caught:', err.message);
} finally {
  console.log('Done.');
}
`,
  },
  {
    id: 'dom',
    title: 'Web page: click counter',
    html: `<h2>Click counter</h2>
<p>Clicks: <strong id="count">0</strong></p>
<button id="btn">Click me</button>
`,
    code: `const btn = document.querySelector('#btn');
const countEl = document.querySelector('#count');
let clicks = 0;

btn.addEventListener('click', () => {
  clicks++;
  countEl.textContent = clicks;
  console.log('clicked', clicks);
});
`,
  },
];
