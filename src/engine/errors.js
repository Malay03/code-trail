// Turns parser/runtime errors into a beginner-friendly explanation with a source location.
import { JSThrow } from './interpreter.js';
import { errorText, formatValue } from './format.js';

function levenshtein(a, b) {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return dp[a.length][b.length];
}

function suggest(name, candidates) {
  let best = null;
  let bestD = Infinity;
  for (const c of candidates) {
    if (c === name) continue;
    const d = c.toLowerCase() === name.toLowerCase() ? 0.5 : levenshtein(name, c);
    if (d < bestD) {
      best = c;
      bestD = d;
    }
  }
  return bestD <= Math.max(1, Math.floor(name.length / 3)) ? best : null;
}

const SYNTAX_HINTS = [
  [/Unterminated string constant/, "You opened a string with a quote but never closed it. Every ' or \" needs a matching partner on the same line."],
  [/Unterminated template/, 'A template string that starts with ` (backtick) must also end with a backtick.'],
  [/Unterminated comment/, 'A /* comment */ was never closed with */.'],
  [/has already been declared/, 'You created the same variable twice with let/const. Create it once, then change it with just name = value.'],
  [/Assigning to rvalue|Invalid left-hand side/, 'You can only assign (=) to a variable or a property. If you wanted to compare values, use === instead of =.'],
  [/'return' outside of function/, 'return can only be used inside a function.'],
  [/Unexpected keyword 'const'|Unexpected keyword 'let'/, 'A declaration ended up somewhere it is not allowed. Check the line above for a missing ) or }.'],
  [/Unexpected token/, "JavaScript found a character it didn't expect here. Look for a missing or extra bracket ( ) { } [ ], a missing comma between items, or a typo."],
  [/Unexpected character/, "This character isn't valid JavaScript. Did you paste a fancy quote like “ or ’? Use straight quotes ' or \" instead."],
  [/Unexpected keyword/, 'A reserved word (like if, for, class, return) is in a place where it can\'t be used, or used as a variable name.'],
  [/Cannot use keyword 'await' outside an async function/, 'await only works inside a function marked async, e.g. async function load() { … }.'],
  [/Unexpected reserved word/, 'This word is reserved by JavaScript. If you used await, make sure the function is marked async.'],
];

const RUNTIME_HINTS = [
  [/is not defined$/, (m, ctx) => {
    const name = m.replace(/ is not defined$/, '');
    const s = suggest(name, ctx.names);
    return (s ? `Did you mean "${s}"? ` : '') + `JavaScript doesn't know anything called "${name}". Check the spelling (capital letters matter!) and make sure you created it with let, const or function before using it.`;
  }],
  [/before initialization/, () => 'You used this variable on a line above where it was created. Move the let/const line higher, before you use it.'],
  [/Assignment to constant variable/, () => 'This variable was created with const, which means it can never be given a new value. Use let instead if the value needs to change.'],
  [/Cannot read properties of (undefined|null)/, (m) => {
    const prop = (m.match(/reading '(.*)'\)/) || [])[1];
    return `You tried to read .${prop} from something that is ${m.includes('null') ? 'null' : 'undefined'} (it has no value). Check that the variable or the object before ".${prop}" really exists and has the value you expect.`;
  }],
  [/Cannot set properties of (undefined|null)/, () => "You tried to put a property on something that has no value. Make sure the object exists first, e.g. let user = {};"],
  [/is not a function/, (m) => {
    const fn = m.replace(/ is not a function$/, '');
    return `You used ( ) to call "${fn}", but it isn't a function. Check the spelling of the name and that this kind of value really has that method (for example, numbers don't have .push()).`;
  }],
  [/is not a constructor/, () => "Only classes and regular functions can be used with new. Arrow functions and methods can't."],
  [/is not iterable/, () => 'for…of and the spread operator (...) need something you can loop over, like an array, string, Map or Set.'],
  [/cannot be invoked without 'new'/, () => 'Classes must be created with new, e.g. new Dog("Rex").'],
  [/Must call super constructor/, () => 'In a class that extends another class, call super(...) at the start of the constructor before using this.'],
  [/Maximum call stack size exceeded/, () => 'A function kept calling itself and never stopped. Recursive functions need a base case: an if that returns without calling the function again.'],
  [/Reduce of empty array/, () => 'reduce() on an empty array needs a starting value as the second argument, e.g. arr.reduce((a, b) => a + b, 0).'],
  [/Cannot destructure/, () => 'You tried to unpack properties from a value that is undefined or null.'],
  [/private member/, () => 'Private fields (#name) can only be used on objects created by the class that declares them.'],
  [/read only property|object is not extensible|Cannot add property/, () => 'This object is frozen or read-only, so it cannot be changed.'],
];

/**
 * @returns {{ title, message, hint, start, end, line, column, kind }}
 * kind: 'syntax' | 'runtime' | 'uncaught' | 'limit' | 'unsupported' | 'internal'
 */
export function explainError(err, src, names = []) {
  const posToLine = (pos) => {
    const before = src.slice(0, pos);
    const line = before.split('\n').length;
    const column = pos - before.lastIndexOf('\n');
    return { line, column };
  };

  if (err instanceof SyntaxError && typeof err.pos === 'number') {
    const msg = err.message.replace(/\s*\(\d+:\d+\)$/, '');
    let hint = (SYNTAX_HINTS.find(([re]) => re.test(msg)) || [])[1] || 'The code is not written in a way JavaScript understands. Check the highlighted spot.';
    const atEnd = err.pos >= src.trimEnd().length;
    if (atEnd && /Unexpected token/.test(msg)) {
      hint = 'Your code ended too early. Usually a closing } ) or ] is missing. Count your brackets: every opening one needs a closing partner.';
    }
    const start = Math.min(err.pos, Math.max(0, src.length - 1));
    return {
      kind: 'syntax',
      title: 'SyntaxError',
      message: msg,
      hint,
      start,
      end: start + 1,
      ...posToLine(err.pos),
      note: "The program didn't start because the code couldn't be read.",
    };
  }

  if (err && err.isInterpreterFatal) {
    const isLoop = err.name === 'InfiniteLoop';
    return {
      kind: isLoop ? 'limit' : 'unsupported',
      title: isLoop ? 'Possible infinite loop' : 'Not supported',
      message: err.message,
      hint: isLoop
        ? "Your loop's condition probably never becomes false. Make sure the loop variable changes every round (for example i++), and that the condition can eventually stop the loop."
        : 'Try writing this part another way.',
      start: err.node?.start ?? 0,
      end: err.node?.end ?? 0,
      ...posToLine(err.node?.start ?? 0),
    };
  }

  if (err instanceof JSThrow) {
    const v = err.value;
    const isErr = v instanceof Error;
    const message = isErr ? errorText(v) : `Uncaught ${formatValue(typeof v === 'string' ? JSON.stringify(v) : v)}`;
    let hint = '';
    if (isErr) {
      const found = RUNTIME_HINTS.find(([re]) => re.test(v.message));
      if (found) hint = found[1](v.message, { names });
    }
    const builtinError = isErr && [Error, TypeError, ReferenceError, RangeError, SyntaxError].includes(v.constructor);
    if (!hint) {
      hint =
        builtinError && hint === '' && v.constructor !== Error
          ? 'Read the message carefully. It tells you what went wrong on the highlighted code.'
          : 'Your code used throw to raise this error, and nothing caught it. Wrap the risky code in try { … } catch (e) { … } to handle it.';
    }
    if (err.inPromise) hint = 'A promise was rejected (or an async function threw) and nothing handled it. Add .catch(…) or use try/catch around await. ' + hint;
    const node = err.node;
    return {
      kind: 'runtime',
      title: isErr ? v.name || 'Error' : 'Uncaught exception',
      message: (err.inPromise ? '(in promise) ' : '') + message,
      hint,
      start: node?.start ?? 0,
      end: node?.end ?? 0,
      hasLocation: !!node,
      ...posToLine(node?.start ?? 0),
    };
  }

  return {
    kind: 'internal',
    title: 'Something went wrong in the playground',
    message: String(err && err.message ? err.message : err),
    hint: 'This is a bug in the learning tool, not in your code. Try running again.',
    start: 0,
    end: 0,
    line: 1,
    column: 1,
  };
}
