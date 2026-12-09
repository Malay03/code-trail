// A step-by-step JavaScript interpreter.
//
// Every piece of the learner's program is evaluated by generator functions. Whenever something
// interesting happens (a statement starts, a condition is checked, a function is called, a value is
// computed) the interpreter `yield`s a step event describing which characters of the source are
// executing. The UI pulls events one at a time, highlights that range, waits, and pulls the next.
//
// Real JavaScript values (numbers, arrays, objects…) are used directly. Functions written by the
// learner become real JS functions that carry their syntax tree, so built-ins like `sort` can call
// them, while the interpreter itself calls them with stepping enabled.
import { createDom } from './dom.js';
import { parse } from 'acorn';
import { CLOSURE, GENFN } from './symbols.js';
import { formatValue, shortValue } from './format.js';
import { createPromiseClass } from './promise.js';

const UNINIT = Symbol('jsq.uninit');
const SHORT = Symbol('jsq.short-circuit');
const MAX_CALL_DEPTH = 10000;

/** A value thrown by the learner's program (or a runtime error raised on its behalf). */
export class JSThrow {
  constructor(value, node) {
    this.value = value;
    this.node = node;
  }
}

/** Errors that stop the program and can't be caught by try/catch inside it. */
export class InterpreterFatal extends Error {
  constructor(name, message, node) {
    super(message);
    this.name = name;
    this.node = node;
    this.isInterpreterFatal = true;
  }
}

export function parseProgram(code) {
  return parse(code, {
    ecmaVersion: 'latest',
    sourceType: 'script',
    allowAwaitOutsideFunction: true,
    locations: true,
  });
}

/**
 * Runs a generator together with every generator it delegates to on an explicit stack.
 * A frame yields either a child generator (call it, resume me with its return value) or an event
 * (hand it to whoever is driving). Deep recursion in learner code therefore uses heap memory
 * instead of the native call stack, and each step costs O(1) no matter how deep we are.
 */
export class Trampoline {
  constructor(gen) {
    this.stack = [gen];
  }
  resume(mode = 'next', input = undefined) {
    const stack = this.stack;
    for (;;) {
      if (!stack.length) return { done: true, value: undefined };
      const top = stack[stack.length - 1];
      let r;
      try {
        r = mode === 'throw' ? top.throw(input) : top.next(input);
      } catch (e) {
        stack.pop();
        if (!stack.length) throw e;
        mode = 'throw';
        input = e;
        continue;
      }
      if (r.done) {
        stack.pop();
        if (!stack.length) return { done: true, value: r.value };
        mode = 'next';
        input = r.value;
        continue;
      }
      const v = r.value;
      if (v && typeof v.next === 'function' && typeof v.throw === 'function') {
        stack.push(v);
        mode = 'next';
        input = undefined;
        continue;
      }
      return { done: false, value: v };
    }
  }
}

class Scope {
  constructor(parent, kind, label) {
    this.parent = parent;
    this.kind = kind; // 'builtins' | 'function' | 'block'
    this.label = label;
    this.vars = new Map();
  }
}

const isObject = (v) => v !== null && (typeof v === 'object' || typeof v === 'function');

const STEPPING_EXPRESSIONS = new Set([
  'CallExpression',
  'NewExpression',
  'AssignmentExpression',
  'UpdateExpression',
  'AwaitExpression',
  'BinaryExpression',
  'LogicalExpression',
  'ConditionalExpression',
  'ChainExpression',
]);

function countParams(node) {
  if (!node) return 0;
  let n = 0;
  for (const p of node.params) {
    if (p.type === 'AssignmentPattern' || p.type === 'RestElement') break;
    n++;
  }
  return n;
}

function patternNames(p, out = []) {
  if (!p) return out;
  switch (p.type) {
    case 'Identifier':
      out.push(p.name);
      break;
    case 'AssignmentPattern':
      patternNames(p.left, out);
      break;
    case 'RestElement':
      patternNames(p.argument, out);
      break;
    case 'ArrayPattern':
      p.elements.forEach((e) => patternNames(e, out));
      break;
    case 'ObjectPattern':
      p.properties.forEach((prop) => patternNames(prop.type === 'RestElement' ? prop.argument : prop.value, out));
      break;
  }
  return out;
}

const truthWord = (v) => (typeof v === 'boolean' ? String(v) : v ? 'truthy' : 'falsy');

export class Interpreter {
  constructor(opts = {}) {
    this.onOutput = opts.onOutput || (() => {});
    this.maxSteps = opts.maxSteps ?? 1_000_000;
    this.steps = 0;
    this.depth = 0;
    this.microtasks = [];
    this.timers = [];
    this.timerSeq = 0;
    this.virtualTime = 0;
    this.unhandled = new Map();
    this.throwNodes = new WeakMap();
    this.current = null;
    this.fatal = null;
    this.mainFinished = false;
    this.announcedLoop = false;
    this.consoleIndent = 0;
    this.JSThrow = JSThrow;
    this.steppers = new Map();
    this.constructSteppers = new Map();
    this.blocked = new Set([Function, eval]);
    this.quiet = new WeakSet(); // condition nodes whose own value-step is folded into the decision step

    const P = createPromiseClass(this);
    this.VPromise = P.VPromise;
    this.awaitValue = P.awaitValue;
    this.newCapability = P.newCapability;
    this.constructSteppers.set(P.VPromise, P.constructStepper);

    this.builtins = new Scope(null, 'builtins', 'Built-ins');
    this.installGlobals();
    this.installSteppers();
    if (opts.html !== undefined && opts.html !== null) {
      this.dom = createDom(this, opts.html);
      this.declare(this.builtins, 'document', 'builtin', this.dom.document);
    }
    this.top = new Scope(this.builtins, 'function', 'Global');
    this.top.hasThis = true;
    this.top.thisValue = undefined;
    this.top.thisInit = true;
  }

  // ───────────────────────────── public API ─────────────────────────────

  /** Parse the code (throws acorn SyntaxError) and prepare the main job. */
  load(code) {
    this.src = code;
    this.ast = parseProgram(code);
    this.current = new Trampoline(this.mainJob());
  }

  /**
   * Advance the program until the next step event. Returns the event, or null when the program
   * (including all timers and promise callbacks) has finished. Throws JSThrow / InterpreterFatal
   * when the program crashes.
   */
  nextEvent() {
    for (;;) {
      if (this.fatal) {
        const f = this.fatal;
        this.fatal = null;
        this.current = null;
        throw f;
      }
      if (!this.current) {
        if (this.microtasks.length) {
          this.current = new Trampoline(this.microtasks.shift());
        } else {
          if (this.unhandled.size) {
            const [p, reason] = this.unhandled.entries().next().value;
            this.unhandled.delete(p);
            const t = new JSThrow(reason, isObject(reason) ? this.throwNodes.get(reason) : null);
            t.inPromise = true;
            throw t;
          }
          if (!this.timers.length) return null;
          this.timers.sort((a, b) => a.time - b.time || a.seq - b.seq);
          const t = this.timers.shift();
          this.virtualTime = t.time;
          if (t.interval) this.timers.push({ ...t, time: t.time + Math.max(1, t.delay), seq: this.timerSeq++ });
          this.current = new Trampoline(this.timerJob(t));
        }
        if (!this.announcedLoop && this.mainFinished) {
          this.announcedLoop = true;
          return {
            type: 'info',
            msg: '🔁 The main script has finished. Now the event loop runs the callbacks that were waiting in the queue.',
          };
        }
      }
      let r;
      try {
        r = this.current.resume('next');
      } catch (e) {
        this.current = null;
        throw this.normalizeError(e);
      }
      if (r.done) {
        this.current = null;
        continue;
      }
      return r.value;
    }
  }

  /** Read a top-level variable after the program ran (used by task checkers). */
  getGlobal(name) {
    const b = this.top.vars.get(name);
    if (!b || !b.init) return undefined;
    return b.value;
  }
  hasGlobal(name) {
    const b = this.top.vars.get(name);
    return !!b && b.init;
  }

  /** Run any generator to completion without pausing (built-ins calling learner functions). */
  runSync(gen) {
    const t = new Trampoline(gen);
    for (;;) {
      const r = t.resume('next');
      if (r.done) return r.value;
    }
  }

  // ───────────────────────────── scheduling ─────────────────────────────

  *mainJob() {
    const scope = this.top;
    this.hoistVars(this.ast, scope);
    this.hoistLexical(this.ast.body, scope);
    yield this.driveAsync(
      this.execStatements(this.ast.body, scope),
      () => {},
      (reason, node) => {
        this.fatal = new JSThrow(reason, node);
      }
    );
    this.mainFinished = true;
  }

  *timerJob(t) {
    if (t.job) return yield t.job; // host tasks, e.g. a click on the page preview
    yield {
      type: 'info',
      msg: `⏰ A ${t.delay}ms timer is done, so its callback runs now.`,
      timer: t.delay,
    };
    yield this.callFunction(t.fn, undefined, t.args, t.node);
  }

  /** Drive an async body: pass step events up, and pause/resume around `await`. */
  *driveAsync(gen, onResolve, onReject, mode = 'next', input = undefined) {
    const t = gen instanceof Trampoline ? gen : new Trampoline(gen);
    for (;;) {
      let r;
      try {
        r = t.resume(mode, input);
      } catch (e) {
        if (e instanceof JSThrow) {
          if (isObject(e.value) && e.node && !this.throwNodes.has(e.value)) this.throwNodes.set(e.value, e.node);
          onReject(e.value, e.node);
          return;
        }
        throw e;
      }
      mode = 'next';
      input = undefined;
      if (r.done) {
        onResolve(r.value);
        return;
      }
      const ev = r.value;
      if (ev.type === 'await') {
        const interp = this;
        this.awaitValue(
          ev.value,
          function* (v) {
            yield interp.driveAsync(t, onResolve, onReject, 'next', v);
          },
          function* (e) {
            yield interp.driveAsync(t, onResolve, onReject, 'throw', new JSThrow(e, ev.node));
          }
        );
        return;
      }
      yield ev;
    }
  }

  // ───────────────────────────── helpers ─────────────────────────────

  normalizeError(e) {
    if (e instanceof JSThrow || (e && e.isInterpreterFatal)) return e;
    if (e instanceof RangeError && /call stack/i.test(e.message)) {
      return new JSThrow(new RangeError('Maximum call stack size exceeded'), null);
    }
    return e;
  }

  step(start, end, msg, extra) {
    if (++this.steps > this.maxSteps) {
      throw new InterpreterFatal(
        'InfiniteLoop',
        `Your program ran more than ${this.maxSteps.toLocaleString('en-US')} steps, so it was stopped.`,
        { start, end }
      );
    }
    return { type: 'step', start, end, msg, ...extra };
  }

  snip(node, max = 36) {
    if (!node) return '';
    let s = this.src.slice(node.start, node.end).replace(/\s+/g, ' ').trim();
    return s.length > max ? s.slice(0, max - 1) + '…' : s;
  }

  keyword(node, word) {
    return [node.start, node.start + word.length];
  }

  err(Ctor, msg, node) {
    return new JSThrow(new Ctor(msg), node);
  }

  wrapNative(e, node) {
    if (e instanceof JSThrow || (e && e.isInterpreterFatal)) return e;
    if (e instanceof RangeError && /call stack/i.test(e.message)) {
      return new JSThrow(new RangeError('Maximum call stack size exceeded'), node);
    }
    return new JSThrow(e, node);
  }

  unsupported(what, node) {
    return new InterpreterFatal('NotSupported', `${what} isn't supported in this playground yet.`, node);
  }

  declare(scope, name, kind, value, init = true) {
    scope.vars.set(name, { kind, value, init });
  }

  findBinding(scope, name) {
    for (let s = scope; s; s = s.parent) {
      const b = s.vars.get(name);
      if (b) return b;
    }
    return null;
  }

  lookupVar(scope, name, node) {
    const b = this.findBinding(scope, name);
    if (!b) throw this.err(ReferenceError, `${name} is not defined`, node);
    if (!b.init) throw this.err(ReferenceError, `Cannot access '${name}' before initialization`, node);
    return b.value;
  }

  assignVar(scope, name, value, node) {
    const b = this.findBinding(scope, name);
    if (!b) throw this.err(ReferenceError, `${name} is not defined`, node);
    if (!b.init) throw this.err(ReferenceError, `Cannot access '${name}' before initialization`, node);
    if (b.kind === 'const' || b.kind === 'fname') throw this.err(TypeError, 'Assignment to constant variable.', node);
    b.value = value;
  }

  initBinding(scope, name, value, kind) {
    if (kind === 'var') {
      const b = this.findBinding(scope, name);
      if (b) {
        b.value = value;
        b.init = true;
      } else this.declare(scope, name, 'var', value);
      return;
    }
    const b = scope.vars.get(name);
    if (b && !b.init) {
      b.value = value;
      b.init = true;
    } else this.declare(scope, name, kind, value);
  }

  thisScope(scope) {
    let s = scope;
    while (s && !s.hasThis) s = s.parent;
    return s;
  }

  lookupThis(scope, node) {
    const s = this.thisScope(scope);
    if (!s) return undefined;
    if (!s.thisInit) {
      throw this.err(
        ReferenceError,
        "Must call super constructor in derived class before accessing 'this' or returning from derived constructor",
        node
      );
    }
    return s.thisValue;
  }

  homeObject(scope, node) {
    const s = this.thisScope(scope);
    if (!s || !s.homeObject) throw this.err(SyntaxError, "'super' keyword unexpected here", node);
    return s.homeObject;
  }

  getMember(obj, key, node) {
    if (obj === null || obj === undefined) {
      throw this.err(TypeError, `Cannot read properties of ${obj} (reading '${String(key)}')`, node);
    }
    try {
      return obj[key];
    } catch (e) {
      throw this.wrapNative(e, node);
    }
  }

  setMember(obj, key, value, node) {
    if (obj === null || obj === undefined) {
      throw this.err(TypeError, `Cannot set properties of ${obj} (setting '${String(key)}')`, node);
    }
    try {
      obj[key] = value;
    } catch (e) {
      throw this.wrapNative(e, node);
    }
  }

  privateEntry(scope, name, node) {
    for (let s = scope; s; s = s.parent) {
      if (s.privateEnv && s.privateEnv.has(name)) return s.privateEnv.get(name);
    }
    throw this.err(SyntaxError, `Private field '#${name}' must be declared in an enclosing class`, node);
  }

  getPrivate(obj, name, scope, node) {
    const e = this.privateEntry(scope, name, node);
    if (e.kind === 'field') {
      if (!isObject(obj) || !e.store.has(obj)) {
        throw this.err(TypeError, `Cannot read private member #${name} from an object whose class did not declare it`, node);
      }
      return e.store.get(obj);
    }
    if (!isObject(obj) || !e.brand.has(obj)) {
      throw this.err(TypeError, `Receiver must be an instance of the class that declares #${name}`, node);
    }
    return e.fn;
  }

  setPrivate(obj, name, value, scope, node) {
    const e = this.privateEntry(scope, name, node);
    if (e.kind !== 'field') throw this.err(TypeError, `Private method #${name} is not writable`, node);
    if (!isObject(obj) || !e.store.has(obj)) {
      throw this.err(TypeError, `Cannot write private member #${name} to an object whose class did not declare it`, node);
    }
    e.store.set(obj, value);
  }

  binop(op, l, r, node) {
    try {
      switch (op) {
        case '+': return l + r;
        case '-': return l - r;
        case '*': return l * r;
        case '/': return l / r;
        case '%': return l % r;
        case '**': return l ** r;
        case '==': return l == r; // eslint-disable-line eqeqeq
        case '!=': return l != r; // eslint-disable-line eqeqeq
        case '===': return l === r;
        case '!==': return l !== r;
        case '<': return l < r;
        case '>': return l > r;
        case '<=': return l <= r;
        case '>=': return l >= r;
        case '<<': return l << r;
        case '>>': return l >> r;
        case '>>>': return l >>> r;
        case '&': return l & r;
        case '|': return l | r;
        case '^': return l ^ r;
        case 'in':
          if (!isObject(r)) {
            throw new TypeError(`Cannot use 'in' operator to search for '${String(l)}' in ${shortValue(r)}`);
          }
          return l in r;
        case 'instanceof':
          if (typeof r !== 'function') throw new TypeError("Right-hand side of 'instanceof' is not callable");
          return l instanceof r;
      }
    } catch (e) {
      throw this.wrapNative(e, node);
    }
    throw this.unsupported(`The '${op}' operator`, node);
  }

  // ───────────────────────────── hoisting ─────────────────────────────

  hoistVars(node, fscope) {
    const visit = (n) => {
      if (!n || typeof n !== 'object') return;
      switch (n.type) {
        case 'VariableDeclaration':
          if (n.kind === 'var') {
            for (const d of n.declarations) {
              for (const name of patternNames(d.id)) {
                if (!fscope.vars.has(name)) this.declare(fscope, name, 'var', undefined);
              }
            }
          }
          return;
        case 'FunctionDeclaration':
        case 'FunctionExpression':
        case 'ArrowFunctionExpression':
        case 'ClassDeclaration':
        case 'ClassExpression':
          return;
        case 'Program':
        case 'BlockStatement':
          n.body.forEach(visit);
          return;
        case 'IfStatement':
          visit(n.consequent);
          visit(n.alternate);
          return;
        case 'ForStatement':
          visit(n.init);
          visit(n.body);
          return;
        case 'ForInStatement':
        case 'ForOfStatement':
          visit(n.left);
          visit(n.body);
          return;
        case 'WhileStatement':
        case 'DoWhileStatement':
        case 'LabeledStatement':
          visit(n.body);
          return;
        case 'TryStatement':
          visit(n.block);
          if (n.handler) visit(n.handler.body);
          visit(n.finalizer);
          return;
        case 'SwitchStatement':
          n.cases.forEach((c) => c.consequent.forEach(visit));
          return;
      }
    };
    if (node.type === 'Program') node.body.forEach(visit);
    else visit(node);
  }

  hoistLexical(stmts, scope) {
    for (const s of stmts) {
      if (s.type === 'VariableDeclaration' && s.kind !== 'var') {
        for (const d of s.declarations) for (const name of patternNames(d.id)) this.declare(scope, name, s.kind, undefined, false);
      } else if (s.type === 'ClassDeclaration') {
        this.declare(scope, s.id.name, 'class', undefined, false);
      } else if (s.type === 'FunctionDeclaration') {
        this.declare(scope, s.id.name, 'function', this.makeFunction(s, scope, {}));
      }
    }
  }

  // ───────────────────────────── functions ─────────────────────────────

  makeFunction(node, scope, opts = {}) {
    if (node && node.generator) throw this.unsupported('Generator functions (function*)', node);
    const interp = this;
    let fscope = scope;
    if (opts.selfName) {
      fscope = new Scope(scope, 'block');
      fscope.hidden = true;
    }
    const closure = {
      node,
      scope: fscope,
      isArrow: node?.type === 'ArrowFunctionExpression',
      isAsync: !!node?.async,
      isMethod: !!opts.method,
      isClass: !!opts.isClass,
      derived: !!opts.derived,
      homeObject: opts.homeObject,
      name: opts.name ?? node?.id?.name ?? '',
      fields: [],
      privateMethods: [],
      classNode: opts.classNode,
    };
    const fn = function (...args) {
      if (new.target) return interp.runSync(interp.construct(fn, args, new.target, null));
      return interp.runSync(interp.callFunction(fn, this, args, null));
    };
    Object.defineProperty(fn, CLOSURE, { value: closure });
    Object.defineProperty(fn, 'name', { value: closure.name, configurable: true });
    Object.defineProperty(fn, 'length', { value: countParams(node), configurable: true });
    const srcNode = opts.classNode || node;
    if (srcNode) {
      const text = this.src.slice(srcNode.start, srcNode.end);
      Object.defineProperty(fn, 'toString', { value: () => text, configurable: true, writable: true });
    }
    if (closure.isArrow || closure.isMethod || closure.isAsync) fn.prototype = undefined;
    if (opts.selfName) this.declare(fscope, opts.selfName, 'fname', fn);
    return fn;
  }

  /** Evaluate an expression that may be an anonymous function/class and give it a name. */
  *evNamed(node, scope, name) {
    if (typeof name === 'string') {
      if (node.type === 'ArrowFunctionExpression' || (node.type === 'FunctionExpression' && !node.id)) {
        return this.makeFunction(node, scope, { name });
      }
      if (node.type === 'ClassExpression' && !node.id) return yield this.evalClass(node, scope, name);
    }
    return yield this.ev(node, scope);
  }

  *callFunction(fn, thisArg, args, node) {
    if (typeof fn !== 'function') throw this.err(TypeError, `${shortValue(fn)} is not a function`, node);
    const c = fn[CLOSURE];
    if (c) {
      if (c.isClass) throw this.err(TypeError, `Class constructor ${c.name} cannot be invoked without 'new'`, node);
      if (c.isAsync) {
        const cap = this.newCapability();
        yield this.driveAsync(
          this.invoke(fn, c, thisArg, args, undefined, null, node),
          cap.resolve,
          (reason, n) => {
            if (isObject(reason) && n && !this.throwNodes.has(reason)) this.throwNodes.set(reason, n);
            cap.reject(reason);
          }
        );
        return cap.promise;
      }
      return yield this.invoke(fn, c, thisArg, args, undefined, null, node);
    }
    if (fn[GENFN]) return yield fn.apply(thisArg, args);
    const stepper = this.steppers.get(fn);
    if (stepper) {
      const res = yield stepper.call(this, thisArg, args, node);
      if (res !== SHORT) return res;
    }
    if (this.blocked.has(fn)) throw this.unsupported('Creating code from strings (eval / Function)', node);
    try {
      return fn.apply(thisArg, args);
    } catch (e) {
      throw this.wrapNative(e, node);
    }
  }

  *invoke(fn, c, thisArg, args, newTarget, out, callNode) {
    const node = c.node;
    if (++this.depth > MAX_CALL_DEPTH) {
      this.depth = 0;
      throw this.err(
        RangeError,
        `Maximum call stack size exceeded (more than ${MAX_CALL_DEPTH} nested calls)`,
        callNode || node
      );
    }
    try {
      const fs = new Scope(c.scope, 'function', c.name ? `${c.name}()` : 'anonymous function');
      if (!c.isArrow) {
        fs.hasThis = true;
        fs.thisInit = thisArg !== UNINIT;
        fs.thisValue = thisArg === UNINIT ? undefined : thisArg;
        fs.newTarget = newTarget;
        fs.homeObject = c.homeObject;
        fs.funcObj = fn;
        this.declare(fs, 'arguments', 'hidden', Array.from(args));
      }
      if (out) out.scope = fs;
      if (!node) {
        if (c.derived) yield this.superCall(fs, args, c.classNode);
        return undefined;
      }
      for (let i = 0; i < node.params.length; i++) {
        const p = node.params[i];
        if (p.type === 'RestElement') yield this.bindPattern(p.argument, args.slice(i), fs, 'param');
        else yield this.bindPattern(p, args[i], fs, 'param');
      }
      const sigEnd = node.body.type === 'BlockStatement' ? node.body.start + 1 : node.body.start;
      const params = node.params.flatMap((p) => patternNames(p)).map((n) => `${n} = ${shortValue(fs.vars.get(n)?.value, 24)}`);
      const who = c.name ? `${c.name}` : 'the function';
      yield this.step(node.start, sigEnd, `➡️ Jumping into ${who}${params.length ? ' with ' + params.join(', ') : ''}`, {
        scope: fs,
      });
      if (node.body.type !== 'BlockStatement') return yield this.ev(node.body, fs);
      this.hoistVars(node.body, fs);
      this.hoistLexical(node.body.body, fs);
      const r = yield this.execStatements(node.body.body, fs);
      return r && r.type === 'return' ? r.value : undefined;
    } finally {
      if (this.depth > 0) this.depth--;
    }
  }

  *construct(C, args, newTarget, node) {
    if (this.blocked.has(C)) throw this.unsupported('Creating code from strings (new Function)', node);
    const cs = this.constructSteppers.get(C);
    if (cs) {
      try {
        return yield cs.call(this, args, newTarget, node);
      } catch (e) {
        throw this.wrapNative(e, node);
      }
    }
    const c = C[CLOSURE];
    if (!c) {
      try {
        return Reflect.construct(C, args, newTarget);
      } catch (e) {
        throw this.wrapNative(e, node);
      }
    }
    if (c.isArrow || c.isMethod || c.isAsync) throw this.err(TypeError, `${c.name || 'anonymous'} is not a constructor`, node);
    if (!c.isClass || !c.derived) {
      const proto = isObject(newTarget.prototype) ? newTarget.prototype : Object.prototype;
      const obj = Object.create(proto);
      if (c.isClass) yield this.initFields(C, obj);
      const r = yield this.invoke(C, c, obj, args, newTarget, null, node);
      return isObject(r) ? r : obj;
    }
    const out = {};
    const r = yield this.invoke(C, c, UNINIT, args, newTarget, out, node);
    if (isObject(r)) return r;
    if (!out.scope.thisInit) {
      throw this.err(
        ReferenceError,
        "Must call super constructor in derived class before accessing 'this' or returning from derived constructor",
        node
      );
    }
    return out.scope.thisValue;
  }

  *superCall(fs, args, node) {
    if (fs.thisInit) throw this.err(ReferenceError, 'Super constructor may only be called once', node);
    const C = fs.funcObj;
    const parent = Object.getPrototypeOf(C);
    if (typeof parent !== 'function' || parent === Function.prototype) {
      throw this.err(TypeError, 'Super constructor is not a constructor', node);
    }
    const obj = yield this.construct(parent, args, fs.newTarget, node);
    fs.thisValue = obj;
    fs.thisInit = true;
    yield this.initFields(C, obj);
  }

  *initFields(C, obj) {
    const c = C[CLOSURE];
    for (const pm of c.privateMethods) pm.brand.add(obj);
    for (const f of c.fields) {
      const fs = new Scope(c.scope, 'function');
      fs.hasThis = true;
      fs.thisInit = true;
      fs.thisValue = obj;
      fs.homeObject = C.prototype;
      const value = f.valueNode ? yield this.evNamed(f.valueNode, fs, typeof f.key === 'string' ? f.key : undefined) : undefined;
      if (f.isPrivate) f.entry.store.set(obj, value);
      else Object.defineProperty(obj, f.key, { value, writable: true, enumerable: true, configurable: true });
    }
  }

  // ───────────────────────────── classes ─────────────────────────────

  *evalClass(node, scope, inferredName) {
    const name = node.id?.name ?? inferredName ?? '';
    let protoParent = Object.prototype;
    let ctorParent = Function.prototype;
    if (node.superClass) {
      const parent = yield this.ev(node.superClass, scope);
      if (parent === null) protoParent = null;
      else {
        if (typeof parent !== 'function') {
          throw this.err(TypeError, `Class extends value ${shortValue(parent)} is not a constructor or null`, node.superClass);
        }
        protoParent = parent.prototype;
        ctorParent = parent;
      }
    }
    const cscope = new Scope(scope, 'block');
    cscope.hidden = true;
    if (node.id) this.declare(cscope, name, 'const', undefined, false);
    cscope.privateEnv = new Map();
    const members = node.body.body;
    for (const m of members) {
      if (m.key && m.key.type === 'PrivateIdentifier') {
        const pname = m.key.name;
        if (m.type === 'PropertyDefinition') cscope.privateEnv.set(pname, { kind: 'field', store: new WeakMap() });
        else if (m.kind === 'method') cscope.privateEnv.set(pname, { kind: 'method', brand: new WeakSet(), fn: null, isStatic: m.static });
        else throw this.unsupported('Private getters/setters', m);
      }
    }
    const ctorDef = members.find((m) => m.type === 'MethodDefinition' && m.kind === 'constructor');
    const proto = Object.create(protoParent);
    const C = this.makeFunction(ctorDef ? ctorDef.value : null, cscope, {
      isClass: true,
      derived: !!node.superClass,
      name,
      homeObject: proto,
      classNode: node,
    });
    const cl = C[CLOSURE];
    Object.setPrototypeOf(C, ctorParent);
    Object.defineProperty(C, 'prototype', { value: proto, writable: false });
    Object.defineProperty(proto, 'constructor', { value: C, writable: true, configurable: true, enumerable: false });

    const staticScope = new Scope(cscope, 'function');
    staticScope.hasThis = true;
    staticScope.thisInit = true;
    staticScope.thisValue = C;
    staticScope.homeObject = C;
    const staticInits = [];

    for (const m of members) {
      if (m.type === 'MethodDefinition' && m.kind === 'constructor') continue;
      if (m.type === 'StaticBlock') {
        staticInits.push({ block: m });
        continue;
      }
      const target = m.static ? C : proto;
      const isPrivate = m.key.type === 'PrivateIdentifier';
      let key;
      if (isPrivate) key = m.key.name;
      else if (m.computed) key = yield this.ev(m.key, cscope);
      else key = m.key.type === 'Identifier' ? m.key.name : String(m.key.value);

      if (m.type === 'MethodDefinition') {
        const fn = this.makeFunction(m.value, cscope, { method: true, homeObject: target, name: isPrivate ? `#${key}` : String(key) });
        if (isPrivate) {
          const e = cscope.privateEnv.get(key);
          e.fn = fn;
          if (m.static) e.brand.add(C);
          else cl.privateMethods.push(e);
        } else if (m.kind === 'method') {
          Object.defineProperty(target, key, { value: fn, writable: true, configurable: true, enumerable: false });
        } else {
          const existing = Object.getOwnPropertyDescriptor(target, key) || {};
          Object.defineProperty(target, key, {
            get: m.kind === 'get' ? fn : existing.get,
            set: m.kind === 'set' ? fn : existing.set,
            configurable: true,
            enumerable: false,
          });
        }
      } else if (m.type === 'PropertyDefinition') {
        const field = { key, isPrivate, valueNode: m.value, entry: isPrivate ? cscope.privateEnv.get(key) : null };
        if (m.static) staticInits.push({ field });
        else cl.fields.push(field);
      }
    }
    if (node.id) {
      const b = cscope.vars.get(name);
      b.value = C;
      b.init = true;
    }
    for (const s of staticInits) {
      if (s.block) {
        const bs = new Scope(staticScope, 'block');
        this.hoistLexical(s.block.body, bs);
        yield this.execStatements(s.block.body, bs);
      } else {
        const f = s.field;
        const value = f.valueNode ? yield this.ev(f.valueNode, staticScope) : undefined;
        if (f.isPrivate) f.entry.store.set(C, value);
        else Object.defineProperty(C, f.key, { value, writable: true, enumerable: true, configurable: true });
      }
    }
    return C;
  }

  // ───────────────────────────── patterns ─────────────────────────────

  iterate(value, node) {
    if (value === null || value === undefined || typeof value[Symbol.iterator] !== 'function') {
      throw this.err(TypeError, `${shortValue(value)} is not iterable`, node);
    }
    try {
      return Array.from(value);
    } catch (e) {
      throw this.wrapNative(e, node);
    }
  }

  /** Bind (kind given) or assign (kind null) a value to a pattern. */
  *bindPattern(pat, value, scope, kind) {
    switch (pat.type) {
      case 'Identifier':
        if (kind) this.initBinding(scope, pat.name, value, kind);
        else this.assignVar(scope, pat.name, value, pat);
        return;
      case 'MemberExpression': {
        if (pat.object.type === 'Super') throw this.unsupported('Assigning through super', pat);
        const obj = yield this.ev(pat.object, scope);
        if (pat.property.type === 'PrivateIdentifier') return this.setPrivate(obj, pat.property.name, value, scope, pat);
        const key = yield this.memberKey(pat, scope);
        this.setMember(obj, key, value, pat);
        return;
      }
      case 'AssignmentPattern': {
        let v = value;
        if (v === undefined) v = yield this.evNamed(pat.right, scope, pat.left.type === 'Identifier' ? pat.left.name : undefined);
        return yield this.bindPattern(pat.left, v, scope, kind);
      }
      case 'ArrayPattern': {
        const arr = this.iterate(value, pat);
        for (let i = 0; i < pat.elements.length; i++) {
          const el = pat.elements[i];
          if (!el) continue;
          if (el.type === 'RestElement') yield this.bindPattern(el.argument, arr.slice(i), scope, kind);
          else yield this.bindPattern(el, arr[i], scope, kind);
        }
        return;
      }
      case 'ObjectPattern': {
        if (value === null || value === undefined) {
          throw this.err(TypeError, `Cannot destructure '${value}' as it is ${value}.`, pat);
        }
        const used = [];
        for (const prop of pat.properties) {
          if (prop.type === 'RestElement') {
            const rest = {};
            for (const k of Reflect.ownKeys(Object(value))) {
              const d = Object.getOwnPropertyDescriptor(value, k);
              if (d && d.enumerable && !used.includes(k)) rest[k] = value[k];
            }
            yield this.bindPattern(prop.argument, rest, scope, kind);
          } else {
            let key;
            if (prop.computed) key = yield this.ev(prop.key, scope);
            else key = prop.key.type === 'Identifier' ? prop.key.name : String(prop.key.value);
            used.push(typeof key === 'symbol' ? key : String(key));
            yield this.bindPattern(prop.value, this.getMember(value, key, prop), scope, kind);
          }
        }
        return;
      }
    }
    throw this.unsupported(`The pattern ${pat.type}`, pat);
  }

  *memberKey(node, scope) {
    if (!node.computed) return node.property.name;
    return yield this.ev(node.property, scope);
  }

  /** A reference (something that can be read and written) for assignments and ++/--. */
  *ref(node, scope) {
    if (node.type === 'Identifier') {
      return {
        get: () => this.lookupVar(scope, node.name, node),
        set: (v) => this.assignVar(scope, node.name, v, node),
        name: node.name,
      };
    }
    if (node.type === 'MemberExpression') {
      if (node.object.type === 'Super') {
        const thisVal = this.lookupThis(scope, node);
        const home = this.homeObject(scope, node);
        const key = yield this.memberKey(node, scope);
        return {
          get: () => Reflect.get(Object.getPrototypeOf(home), key, thisVal),
          set: (v) => Reflect.set(Object.getPrototypeOf(home), key, v, thisVal),
          name: this.snip(node),
        };
      }
      const obj = yield this.ev(node.object, scope);
      if (node.property.type === 'PrivateIdentifier') {
        const pname = node.property.name;
        return {
          get: () => this.getPrivate(obj, pname, scope, node),
          set: (v) => this.setPrivate(obj, pname, v, scope, node),
          name: this.snip(node),
        };
      }
      const key = yield this.memberKey(node, scope);
      return {
        get: () => this.getMember(obj, key, node),
        set: (v) => this.setMember(obj, key, v, node),
        name: this.snip(node),
      };
    }
    throw this.err(SyntaxError, 'Invalid left-hand side in assignment', node);
  }

  // ───────────────────────────── statements ─────────────────────────────

  *execStatements(list, scope) {
    for (const s of list) {
      const r = yield this.exec(s, scope);
      if (r) return r;
    }
    return null;
  }

  *exec(node, scope, labels = []) {
    switch (node.type) {
      case 'ExpressionStatement': {
        if (!STEPPING_EXPRESSIONS.has(node.expression.type)) {
          yield this.step(node.start, node.end, `▶ Evaluating ${this.snip(node.expression)}`, { scope });
        }
        yield this.ev(node.expression, scope);
        return null;
      }

      case 'VariableDeclaration': {
        for (const d of node.declarations) {
          const names = patternNames(d.id);
          if (!d.init) {
            if (node.kind !== 'var') yield this.bindPattern(d.id, undefined, scope, node.kind);
            yield this.step(d.start, d.end, `📦 Created variable ${names.join(', ')} (no value yet → undefined)`, { scope });
            continue;
          }
          const v = yield this.evNamed(d.init, scope, d.id.type === 'Identifier' ? d.id.name : undefined);
          yield this.bindPattern(d.id, v, scope, node.kind);
          const shown =
            d.id.type === 'Identifier'
              ? `${d.id.name} = ${shortValue(v)}`
              : names.map((n) => `${n} = ${shortValue(this.findBinding(scope, n)?.value, 20)}`).join(', ');
          yield this.step(d.start, d.end, `📦 Stored ${shown}`, { scope, value: v, hasValue: d.id.type === 'Identifier' });
        }
        return null;
      }

      case 'FunctionDeclaration': {
        const end = node.body.start + 1;
        yield this.step(node.start, end, `📝 Function ${node.id.name} is saved. Its code only runs when you call it.`, { scope });
        return null;
      }

      case 'ClassDeclaration': {
        const C = yield this.evalClass(node, scope);
        this.initBinding(scope, node.id.name, C, 'class');
        yield this.step(node.start, node.body.start + 1, `🏗️ Class ${node.id.name} is defined (a blueprint for objects)`, { scope });
        return null;
      }

      case 'ReturnStatement': {
        yield this.step(node.start, node.end, node.argument ? `↩️ Returning ${this.snip(node.argument)}` : '↩️ Returning', { scope });
        const v = node.argument ? yield this.ev(node.argument, scope) : undefined;
        return { type: 'return', value: v };
      }

      case 'IfStatement': {
        yield this.step(...this.keyword(node, 'if'), '🤔 An if statement: first check the condition', { scope });
        const t = yield this.evTest(node.test, scope);
        yield this.step(node.test.start, node.test.end, `Condition ${this.snip(node.test)} is ${truthWord(t)} → ${t ? 'run the if block' : node.alternate ? 'go to else' : 'skip the block'}`, {
          scope,
          value: !!t,
          hasValue: true,
          kind: t ? 'true' : 'false',
        });
        if (t) return yield this.exec(node.consequent, scope);
        if (node.alternate) {
          const elseAt = this.src.indexOf('else', node.consequent.end);
          if (elseAt >= 0 && elseAt < node.alternate.start && node.alternate.type !== 'IfStatement') {
            yield this.step(elseAt, elseAt + 4, '↪️ Taking the else branch', { scope });
          }
          return yield this.exec(node.alternate, scope);
        }
        return null;
      }

      case 'BlockStatement': {
        const bs = new Scope(scope, 'block', 'Block');
        this.hoistLexical(node.body, bs);
        return yield this.execStatements(node.body, bs);
      }

      case 'EmptyStatement':
      case 'DebuggerStatement':
        return null;

      case 'ForStatement':
        return yield this.execFor(node, scope, labels);

      case 'WhileStatement': {
        let round = 0;
        for (;;) {
          yield this.step(...this.keyword(node, 'while'), round === 0 ? '🔁 A while loop: check the condition' : '🔁 Back to the top of the loop', { scope });
          const t = yield this.evTest(node.test, scope);
          yield this.step(node.test.start, node.test.end, `Condition ${this.snip(node.test)} is ${truthWord(t)} → ${t ? 'run the loop body' : 'the loop ends'}`, {
            scope,
            value: !!t,
            hasValue: true,
            kind: t ? 'true' : 'false',
          });
          if (!t) return null;
          round++;
          const r = yield this.exec(node.body, scope);
          const ctl = this.loopControl(r, labels);
          if (ctl === 'break') return null;
          if (ctl) return ctl;
        }
      }

      case 'DoWhileStatement': {
        yield this.step(...this.keyword(node, 'do'), '🔁 A do…while loop: the body runs at least once', { scope });
        for (;;) {
          const r = yield this.exec(node.body, scope);
          const ctl = this.loopControl(r, labels);
          if (ctl === 'break') return null;
          if (ctl) return ctl;
          const t = yield this.evTest(node.test, scope);
          yield this.step(node.test.start, node.test.end, `Condition ${this.snip(node.test)} is ${truthWord(t)} → ${t ? 'repeat' : 'the loop ends'}`, {
            scope,
            value: !!t,
            hasValue: true,
            kind: t ? 'true' : 'false',
          });
          if (!t) return null;
        }
      }

      case 'ForOfStatement':
      case 'ForInStatement':
        return yield this.execForInOf(node, scope, labels);

      case 'BreakStatement':
        yield this.step(node.start, node.end, '⛔ break: jump out of the loop', { scope });
        return { type: 'break', label: node.label?.name };

      case 'ContinueStatement':
        yield this.step(node.start, node.end, '⏭️ continue: skip to the next round of the loop', { scope });
        return { type: 'continue', label: node.label?.name };

      case 'LabeledStatement': {
        const r = yield this.exec(node.body, scope, [...labels, node.label.name]);
        if (r && r.type === 'break' && r.label === node.label.name) return null;
        return r;
      }

      case 'SwitchStatement': {
        yield this.step(...this.keyword(node, 'switch'), '🔀 A switch: compare the value with each case', { scope });
        const d = yield this.ev(node.discriminant, scope);
        yield this.step(node.discriminant.start, node.discriminant.end, `The value is ${shortValue(d)}`, { scope, value: d, hasValue: true });
        const ss = new Scope(scope, 'block', 'Block');
        this.hoistLexical(node.cases.flatMap((c) => c.consequent), ss);
        let start = -1;
        for (let i = 0; i < node.cases.length; i++) {
          const c = node.cases[i];
          if (!c.test) continue;
          const v = yield this.ev(c.test, ss);
          const match = v === d;
          yield this.step(c.start, c.test.end, `case ${shortValue(v)}: ${match ? 'match! ✅' : 'no match'}`, { scope: ss, kind: match ? 'true' : 'false' });
          if (match) {
            start = i;
            break;
          }
        }
        if (start < 0) {
          start = node.cases.findIndex((c) => !c.test);
          if (start >= 0) yield this.step(node.cases[start].start, node.cases[start].start + 7, 'No case matched → default', { scope: ss });
        }
        if (start < 0) return null;
        for (let i = start; i < node.cases.length; i++) {
          const r = yield this.execStatements(node.cases[i].consequent, ss);
          if (r) {
            if (r.type === 'break' && !r.label) return null;
            return r;
          }
        }
        return null;
      }

      case 'ThrowStatement': {
        yield this.step(node.start, node.end, '💥 throw: raising an error', { scope });
        const v = yield this.ev(node.argument, scope);
        throw new JSThrow(v, node);
      }

      case 'TryStatement': {
        yield this.step(...this.keyword(node, 'try'), '🛡️ try: run this code, and catch errors if any happen', { scope });
        let result = null;
        let pending = null;
        try {
          result = yield this.exec(node.block, scope);
        } catch (e) {
          if (!(e instanceof JSThrow)) throw e;
          if (!node.handler) pending = e;
          else {
            const h = node.handler;
            const cs = new Scope(scope, 'block', 'catch');
            if (h.param) yield this.bindPattern(h.param, e.value, cs, 'let');
            yield this.step(h.start, h.body.start + 1, `🧯 Caught an error: ${shortValue(e.value, 50)}`, { scope: cs });
            try {
              result = yield this.exec(h.body, cs);
            } catch (e2) {
              if (!(e2 instanceof JSThrow)) throw e2;
              pending = e2;
            }
          }
        }
        if (node.finalizer) {
          const at = this.src.lastIndexOf('finally', node.finalizer.start);
          yield this.step(at, at + 7, '🧹 finally: this always runs', { scope });
          const fr = yield this.exec(node.finalizer, scope);
          if (fr) return fr;
        }
        if (pending) throw pending;
        return result;
      }

      case 'WithStatement':
        throw this.unsupported('The with statement', node);
      case 'ImportDeclaration':
      case 'ExportNamedDeclaration':
      case 'ExportDefaultDeclaration':
        throw this.unsupported('import/export', node);
    }
    throw this.unsupported(`The ${node.type} syntax`, node);
  }

  loopControl(r, labels) {
    if (!r) return null;
    if (r.type === 'break' && (!r.label || labels.includes(r.label))) return 'break';
    if (r.type === 'continue' && (!r.label || labels.includes(r.label))) return null;
    return r;
  }

  *execFor(node, scope, labels) {
    yield this.step(...this.keyword(node, 'for'), '🔁 A for loop begins', { scope });
    let loopScope = new Scope(scope, 'block', 'Loop');
    let perIter = [];
    if (node.init) {
      if (node.init.type === 'VariableDeclaration') {
        this.hoistLexical([node.init], loopScope);
        yield this.exec(node.init, loopScope);
        if (node.init.kind !== 'var') perIter = node.init.declarations.flatMap((d) => patternNames(d.id));
      } else {
        yield this.ev(node.init, loopScope);
      }
    }
    const copyScope = () => {
      if (!perIter.length) return;
      const next = new Scope(scope, 'block', 'Loop');
      for (const [k, b] of loopScope.vars) next.vars.set(k, { ...b });
      loopScope = next;
    };
    copyScope();
    for (;;) {
      if (node.test) {
        const t = yield this.evTest(node.test, loopScope);
        yield this.step(node.test.start, node.test.end, `Loop condition ${this.snip(node.test)} is ${truthWord(t)} → ${t ? 'run the loop body' : 'the loop ends'}`, {
          scope: loopScope,
          value: !!t,
          hasValue: true,
          kind: t ? 'true' : 'false',
        });
        if (!t) return null;
      }
      const r = yield this.exec(node.body, loopScope);
      const ctl = this.loopControl(r, labels);
      if (ctl === 'break') return null;
      if (ctl) return ctl;
      copyScope();
      if (node.update) {
        yield this.ev(node.update, loopScope);
        if (!STEPPING_EXPRESSIONS.has(node.update.type)) {
          yield this.step(node.update.start, node.update.end, `Loop update: ${this.snip(node.update)}`, { scope: loopScope });
        }
      }
    }
  }

  *execForInOf(node, scope, labels) {
    const isOf = node.type === 'ForOfStatement';
    if (node.await) throw this.unsupported('for await…of', node);
    yield this.step(...this.keyword(node, 'for'), isOf ? '🔁 A for…of loop: go through each item' : '🔁 A for…in loop: go through each key', { scope });
    const right = yield this.ev(node.right, scope);
    let items;
    if (isOf) items = this.iterate(right, node.right);
    else {
      items = [];
      if (right !== null && right !== undefined) for (const k in right) items.push(k); // eslint-disable-line guard-for-in
    }
    for (const item of items) {
      const is = new Scope(scope, 'block', 'Loop');
      let label;
      if (node.left.type === 'VariableDeclaration') {
        const decl = node.left.declarations[0];
        this.hoistLexical([node.left], is);
        yield this.bindPattern(decl.id, item, is, node.left.kind);
        label = patternNames(decl.id).join(', ');
      } else {
        yield this.bindPattern(node.left, item, is, null);
        label = this.snip(node.left);
      }
      yield this.step(node.left.start, node.left.end, `Next ${isOf ? 'item' : 'key'}: ${label} = ${shortValue(item)}`, {
        scope: is,
        value: item,
        hasValue: true,
      });
      const r = yield this.exec(node.body, is);
      const ctl = this.loopControl(r, labels);
      if (ctl === 'break') return null;
      if (ctl) return ctl;
    }
    yield this.step(...this.keyword(node, 'for'), `✅ No more ${isOf ? 'items' : 'keys'} → the loop ends`, { scope });
    return null;
  }

  // ───────────────────────────── expressions ─────────────────────────────

  *evTest(node, scope) {
    this.quiet.add(node);
    return yield this.ev(node, scope);
  }

  *evArgs(list, scope) {
    const out = [];
    for (const a of list) {
      if (a.type === 'SpreadElement') out.push(...this.iterate(yield this.ev(a.argument, scope), a.argument));
      else out.push(yield this.ev(a, scope));
    }
    return out;
  }

  *ev(node, scope) {
    switch (node.type) {
      case 'Literal':
        if (node.regex) return new RegExp(node.regex.pattern, node.regex.flags);
        if (node.bigint !== undefined) return BigInt(node.bigint);
        return node.value;

      case 'Identifier':
        return this.lookupVar(scope, node.name, node);

      case 'TemplateLiteral': {
        let s = node.quasis[0].value.cooked;
        for (let i = 0; i < node.expressions.length; i++) {
          const v = yield this.ev(node.expressions[i], scope);
          try {
            s += `${v}`;
          } catch (e) {
            throw this.wrapNative(e, node.expressions[i]);
          }
          s += node.quasis[i + 1].value.cooked;
        }
        return s;
      }

      case 'TaggedTemplateExpression': {
        const strings = node.quasi.quasis.map((q) => q.value.cooked);
        Object.defineProperty(strings, 'raw', { value: node.quasi.quasis.map((q) => q.value.raw) });
        const values = [];
        for (const e of node.quasi.expressions) values.push(yield this.ev(e, scope));
        let fn;
        let thisArg;
        if (node.tag.type === 'MemberExpression') {
          thisArg = yield this.ev(node.tag.object, scope);
          fn = this.getMember(thisArg, yield this.memberKey(node.tag, scope), node.tag);
        } else fn = yield this.ev(node.tag, scope);
        if (typeof fn !== 'function') throw this.err(TypeError, `${this.snip(node.tag)} is not a function`, node.tag);
        return yield this.callFunction(fn, thisArg, [strings, ...values], node);
      }

      case 'ArrayExpression': {
        const arr = [];
        for (const el of node.elements) {
          if (el === null) arr.length++;
          else if (el.type === 'SpreadElement') arr.push(...this.iterate(yield this.ev(el.argument, scope), el.argument));
          else arr.push(yield this.ev(el, scope));
        }
        return arr;
      }

      case 'ObjectExpression': {
        const obj = {};
        for (const p of node.properties) {
          if (p.type === 'SpreadElement') {
            const v = yield this.ev(p.argument, scope);
            if (v !== null && v !== undefined) Object.assign(obj, v);
            continue;
          }
          let key;
          if (p.computed) key = yield this.ev(p.key, scope);
          else key = p.key.type === 'Identifier' ? p.key.name : String(p.key.value);
          if (p.kind === 'get' || p.kind === 'set') {
            const fn = this.makeFunction(p.value, scope, { method: true, homeObject: obj, name: String(key) });
            const existing = Object.getOwnPropertyDescriptor(obj, key) || {};
            Object.defineProperty(obj, key, {
              get: p.kind === 'get' ? fn : existing.get,
              set: p.kind === 'set' ? fn : existing.set,
              enumerable: true,
              configurable: true,
            });
            continue;
          }
          let value;
          if (p.method) value = this.makeFunction(p.value, scope, { method: true, homeObject: obj, name: String(key) });
          else value = yield this.evNamed(p.value, scope, typeof key === 'symbol' ? undefined : String(key));
          if (!p.computed && !p.shorthand && key === '__proto__') {
            if (value === null || isObject(value)) Object.setPrototypeOf(obj, value);
            continue;
          }
          Object.defineProperty(obj, key, { value, writable: true, enumerable: true, configurable: true });
        }
        return obj;
      }

      case 'FunctionExpression':
        return this.makeFunction(node, scope, { selfName: node.id?.name });

      case 'ArrowFunctionExpression':
        return this.makeFunction(node, scope, {});

      case 'ClassExpression':
        return yield this.evalClass(node, scope);

      case 'ThisExpression':
        return this.lookupThis(scope, node);

      case 'MetaProperty':
        if (node.meta.name === 'new' && node.property.name === 'target') return this.thisScope(scope)?.newTarget;
        throw this.unsupported(`${node.meta.name}.${node.property.name}`, node);

      case 'SequenceExpression': {
        let v;
        for (const e of node.expressions) v = yield this.ev(e, scope);
        return v;
      }

      case 'UnaryExpression': {
        if (node.operator === 'typeof' && node.argument.type === 'Identifier' && !this.findBinding(scope, node.argument.name)) {
          yield this.step(node.start, node.end, `typeof ${node.argument.name} → 'undefined' (it was never declared)`, {
            scope,
            value: 'undefined',
            hasValue: true,
          });
          return 'undefined';
        }
        if (node.operator === 'delete') {
          if (node.argument.type !== 'MemberExpression') return true;
          const obj = yield this.ev(node.argument.object, scope);
          const key = yield this.memberKey(node.argument, scope);
          if (obj === null || obj === undefined) throw this.err(TypeError, `Cannot convert undefined or null to object`, node);
          let res;
          try {
            res = delete obj[key];
          } catch (e) {
            throw this.wrapNative(e, node);
          }
          yield this.step(node.start, node.end, `🗑️ Deleted ${this.snip(node.argument)}`, { scope });
          return res;
        }
        const v = yield this.ev(node.argument, scope);
        let r;
        try {
          switch (node.operator) {
            case '-': r = -v; break;
            case '+': r = +v; break;
            case '!': r = !v; break;
            case '~': r = ~v; break;
            case 'typeof': r = typeof v; break;
            case 'void': r = undefined; break;
            default: throw this.unsupported(`The '${node.operator}' operator`, node);
          }
        } catch (e) {
          throw this.wrapNative(e, node);
        }
        if (node.argument.type !== 'Literal' && !this.quiet.has(node)) {
          yield this.step(node.start, node.end, `${this.snip(node)} → ${shortValue(r)}`, { scope, value: r, hasValue: true });
        }
        return r;
      }

      case 'UpdateExpression': {
        const ref = yield this.ref(node.argument, scope);
        const old = ref.get();
        let num;
        try {
          num = typeof old === 'bigint' ? old : +old;
        } catch (e) {
          throw this.wrapNative(e, node);
        }
        const one = typeof num === 'bigint' ? 1n : 1;
        const nv = node.operator === '++' ? num + one : num - one;
        ref.set(nv);
        yield this.step(node.start, node.end, `${ref.name} ${node.operator === '++' ? 'goes up' : 'goes down'} by 1 → now ${shortValue(nv)}`, {
          scope,
          value: nv,
          hasValue: true,
        });
        return node.prefix ? nv : num;
      }

      case 'BinaryExpression': {
        let l;
        if (node.left.type === 'PrivateIdentifier') {
          const r = yield this.ev(node.right, scope);
          const e = this.privateEntry(scope, node.left.name, node.left);
          return isObject(r) && (e.kind === 'field' ? e.store.has(r) : e.brand.has(r));
        }
        l = yield this.ev(node.left, scope);
        const r = yield this.ev(node.right, scope);
        const v = this.binop(node.operator, l, r, node);
        if (!this.quiet.has(node) && !(node.left.type === 'Literal' && node.right.type === 'Literal' && typeof v !== 'boolean')) {
          yield this.step(node.start, node.end, `${shortValue(l, 20)} ${node.operator} ${shortValue(r, 20)} → ${shortValue(v)}`, {
            scope,
            value: v,
            hasValue: true,
          });
        }
        return v;
      }

      case 'LogicalExpression': {
        const l = yield this.ev(node.left, scope);
        let v;
        let skipped = false;
        if (node.operator === '&&') {
          if (!l) {
            v = l;
            skipped = true;
          } else v = yield this.ev(node.right, scope);
        } else if (node.operator === '||') {
          if (l) {
            v = l;
            skipped = true;
          } else v = yield this.ev(node.right, scope);
        } else {
          if (l !== null && l !== undefined) {
            v = l;
            skipped = true;
          } else v = yield this.ev(node.right, scope);
        }
        if (!this.quiet.has(node)) yield this.step(node.start, node.end, `${this.snip(node, 30)} → ${shortValue(v)}${skipped ? ' (the right side was skipped)' : ''}`, {
          scope,
          value: v,
          hasValue: true,
        });
        return v;
      }

      case 'ConditionalExpression': {
        const t = yield this.evTest(node.test, scope);
        yield this.step(node.test.start, node.test.end, `Ternary: ${this.snip(node.test)} is ${truthWord(t)} → use the ${t ? 'first' : 'second'} value`, {
          scope,
          value: !!t,
          hasValue: true,
          kind: t ? 'true' : 'false',
        });
        return yield this.ev(t ? node.consequent : node.alternate, scope);
      }

      case 'AssignmentExpression': {
        const op = node.operator;
        if (op === '=' && (node.left.type === 'ObjectPattern' || node.left.type === 'ArrayPattern')) {
          const v = yield this.ev(node.right, scope);
          yield this.bindPattern(node.left, v, scope, null);
          yield this.step(node.start, node.end, `Unpacked values into ${patternNames(node.left).join(', ')}`, { scope });
          return v;
        }
        const ref = yield this.ref(node.left, scope);
        let v;
        if (op === '=') {
          v = yield this.evNamed(node.right, scope, node.left.type === 'Identifier' ? node.left.name : undefined);
        } else if (op === '&&=' || op === '||=' || op === '??=') {
          const cur = ref.get();
          const keep = op === '&&=' ? !cur : op === '||=' ? !!cur : cur !== null && cur !== undefined;
          if (keep) {
            yield this.step(node.start, node.end, `${ref.name} stays ${shortValue(cur)}`, { scope, value: cur, hasValue: true });
            return cur;
          }
          v = yield this.ev(node.right, scope);
        } else {
          const cur = ref.get();
          const r = yield this.ev(node.right, scope);
          v = this.binop(op.slice(0, -1), cur, r, node);
        }
        ref.set(v);
        yield this.step(node.start, node.end, `✏️ ${ref.name} is now ${shortValue(v)}`, { scope, value: v, hasValue: true });
        return v;
      }

      case 'ChainExpression': {
        const v = yield this.ev(node.expression, scope);
        return v === SHORT ? undefined : v;
      }

      case 'MemberExpression': {
        if (node.object.type === 'Super') {
          const thisVal = this.lookupThis(scope, node);
          const home = this.homeObject(scope, node);
          const key = yield this.memberKey(node, scope);
          return Reflect.get(Object.getPrototypeOf(home), key, thisVal);
        }
        const obj = yield this.ev(node.object, scope);
        if (obj === SHORT) return SHORT;
        if (node.optional && (obj === null || obj === undefined)) return SHORT;
        if (node.property.type === 'PrivateIdentifier') return this.getPrivate(obj, node.property.name, scope, node);
        const key = yield this.memberKey(node, scope);
        return this.getMember(obj, key, node);
      }

      case 'CallExpression':
        return yield this.evCall(node, scope);

      case 'NewExpression': {
        const C = yield this.ev(node.callee, scope);
        const args = yield this.evArgs(node.arguments, scope);
        const isCtor = typeof C === 'function' && (C[CLOSURE] ? !(C[CLOSURE].isArrow || C[CLOSURE].isMethod || C[CLOSURE].isAsync) : 'prototype' in C);
        if (!isCtor) throw this.err(TypeError, `${this.snip(node.callee)} is not a constructor`, node);
        yield this.step(node.start, node.end, `🆕 Creating a new ${this.snip(node.callee)}`, { scope, kind: 'call' });
        const obj = yield this.construct(C, args, C, node);
        yield this.step(node.start, node.end, `🆕 Created ${shortValue(obj)}`, { scope, value: obj, hasValue: true });
        return obj;
      }

      case 'AwaitExpression': {
        const v = yield this.ev(node.argument, scope);
        yield this.step(node.start, node.start + 5, '⏸️ await: pause here until the promise is settled. Other code may run meanwhile.', { scope });
        const res = yield { type: 'await', value: v, node };
        yield this.step(node.start, node.end, `▶️ Resumed: the awaited value is ${shortValue(res)}`, { scope, value: res, hasValue: true });
        return res;
      }

      case 'ParenthesizedExpression':
        return yield this.ev(node.expression, scope);

      case 'YieldExpression':
        throw this.unsupported('yield / generator functions', node);
      case 'ImportExpression':
        throw this.unsupported('import()', node);
    }
    throw this.unsupported(`The ${node.type} syntax`, node);
  }

  *evCall(node, scope) {
    const callee = node.callee;
    if (callee.type === 'Super') {
      const args = yield this.evArgs(node.arguments, scope);
      yield this.step(node.start, node.end, '⬆️ super(): run the parent class constructor first', { scope, kind: 'call' });
      yield this.superCall(this.thisScope(scope), args, node);
      return undefined;
    }
    let fn;
    let thisArg;
    if (callee.type === 'MemberExpression') {
      if (callee.object.type === 'Super') {
        thisArg = this.lookupThis(scope, callee);
        const home = this.homeObject(scope, callee);
        const key = yield this.memberKey(callee, scope);
        fn = Reflect.get(Object.getPrototypeOf(home), key, thisArg);
      } else {
        const obj = yield this.ev(callee.object, scope);
        if (obj === SHORT) return SHORT;
        if (callee.optional && (obj === null || obj === undefined)) return SHORT;
        if (callee.property.type === 'PrivateIdentifier') fn = this.getPrivate(obj, callee.property.name, scope, callee);
        else fn = this.getMember(obj, yield this.memberKey(callee, scope), callee);
        thisArg = obj;
      }
    } else {
      fn = yield this.ev(callee, scope);
      if (fn === SHORT) return SHORT;
    }
    if (node.optional && (fn === null || fn === undefined)) return SHORT;
    const args = yield this.evArgs(node.arguments, scope);
    const name = this.snip(callee, 28);
    if (typeof fn !== 'function') throw this.err(TypeError, `${name} is not a function`, node);
    const isConsole = /^console\./.test(name);
    const argText = args.map((a) => shortValue(a, 18)).join(', ');
    yield this.step(
      node.start,
      node.end,
      isConsole ? `🖨️ ${name}(${argText}) prints to the console` : `📞 Calling ${name}(${argText})`,
      { scope, kind: 'call' }
    );
    const result = yield this.callFunction(fn, thisArg, args, node);
    if (fn[CLOSURE] && !fn[CLOSURE].isAsync && result !== undefined) {
      yield this.step(node.start, node.end, `↩️ ${name}(…) gave back ${shortValue(result)}`, { scope, value: result, hasValue: true });
    }
    return result;
  }

  // ───────────────────────────── built-ins ─────────────────────────────

  output(kind, args) {
    const pad = '  '.repeat(this.consoleIndent);
    const text = args.map((a) => formatValue(a)).join(' ');
    this.onOutput({ kind, text: pad ? text.split('\n').map((l) => pad + l).join('\n') : text });
  }

  installGlobals() {
    const interp = this;
    const counts = new Map();
    const timersStart = new Map();
    const cons = {
      log: (...a) => interp.output('log', a),
      info: (...a) => interp.output('log', a),
      debug: (...a) => interp.output('log', a),
      warn: (...a) => interp.output('warn', a),
      error: (...a) => interp.output('error', a),
      table: (data) => interp.output('log', [tableText(data)]),
      group: (...a) => {
        if (a.length) interp.output('log', a);
        interp.consoleIndent++;
      },
      groupEnd: () => {
        interp.consoleIndent = Math.max(0, interp.consoleIndent - 1);
      },
      count: (label = 'default') => {
        const n = (counts.get(label) || 0) + 1;
        counts.set(label, n);
        interp.output('log', [`${label}: ${n}`]);
      },
      time: (label = 'default') => timersStart.set(label, interp.virtualTime),
      timeEnd: (label = 'default') => interp.output('log', [`${label}: ${interp.virtualTime - (timersStart.get(label) ?? 0)}ms`]),
      clear: () => interp.onOutput({ kind: 'clear', text: '' }),
      assert: (cond, ...a) => {
        if (!cond) interp.output('error', ['Assertion failed:', ...a]);
      },
    };

    const addTimer = (fn, delay, args, interval) => {
      if (typeof fn !== 'function') throw new TypeError('The callback must be a function');
      const id = ++interp.timerSeq;
      const d = Math.max(0, Number(delay) || 0);
      interp.timers.push({ id, fn, args, delay: d, time: interp.virtualTime + d, seq: id, interval });
      return id;
    };
    const clearTimer = (id) => {
      interp.timers = interp.timers.filter((t) => t.id !== id);
    };

    const g = {
      console: cons,
      Math, JSON, Number, String, Boolean, Array, Object, Symbol, BigInt, Date, RegExp,
      Map, Set, WeakMap, WeakSet, Reflect, Proxy, Intl,
      Error, TypeError, RangeError, ReferenceError, SyntaxError, EvalError, URIError, AggregateError,
      parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent, encodeURI, decodeURI,
      structuredClone: typeof structuredClone === 'function' ? structuredClone : undefined,
      Promise: this.VPromise,
      setTimeout: (fn, delay, ...args) => addTimer(fn, delay, args, false),
      setInterval: (fn, delay, ...args) => addTimer(fn, delay, args, true),
      clearTimeout: clearTimer,
      clearInterval: clearTimer,
      queueMicrotask: (fn) => {
        if (typeof fn !== 'function') throw new TypeError('The callback must be a function');
        interp.microtasks.push(interp.callFunction(fn, undefined, [], null));
      },
      alert: (...a) => interp.output('log', ['[alert] ' + a.map(formatValue).join(' ')]),
      prompt: () => null,
      NaN, Infinity, undefined,
    };
    for (const [name, value] of Object.entries(g)) {
      if (value === undefined && name !== 'undefined') continue;
      this.declare(this.builtins, name, 'builtin', value);
    }
    const globalObj = Object.assign(Object.create(null), g);
    this.declare(this.builtins, 'globalThis', 'builtin', globalObj);
  }

  installSteppers() {
    const AP = Array.prototype;
    const interp = this;
    const isUserFn = (f) => typeof f === 'function' && !!f[CLOSURE];
    const arrayStepper = (impl) =>
      function* (arr, args, node) {
        if (!Array.isArray(arr) || !isUserFn(args[0])) return SHORT;
        return yield impl(arr, args[0], args, node);
      };
    const call = (cb, args, node) => interp.callFunction(cb, undefined, args, node);

    this.steppers.set(AP.forEach, arrayStepper(function* (arr, cb, _a, node) {
      for (let i = 0; i < arr.length; i++) if (i in arr) yield call(cb, [arr[i], i, arr], node);
      return undefined;
    }));
    this.steppers.set(AP.map, arrayStepper(function* (arr, cb, _a, node) {
      const out = new Array(arr.length);
      for (let i = 0; i < arr.length; i++) if (i in arr) out[i] = yield call(cb, [arr[i], i, arr], node);
      return out;
    }));
    this.steppers.set(AP.filter, arrayStepper(function* (arr, cb, _a, node) {
      const out = [];
      for (let i = 0; i < arr.length; i++) if (i in arr && (yield call(cb, [arr[i], i, arr], node))) out.push(arr[i]);
      return out;
    }));
    this.steppers.set(AP.find, arrayStepper(function* (arr, cb, _a, node) {
      for (let i = 0; i < arr.length; i++) if (yield call(cb, [arr[i], i, arr], node)) return arr[i];
      return undefined;
    }));
    this.steppers.set(AP.findIndex, arrayStepper(function* (arr, cb, _a, node) {
      for (let i = 0; i < arr.length; i++) if (yield call(cb, [arr[i], i, arr], node)) return i;
      return -1;
    }));
    this.steppers.set(AP.some, arrayStepper(function* (arr, cb, _a, node) {
      for (let i = 0; i < arr.length; i++) if (i in arr && (yield call(cb, [arr[i], i, arr], node))) return true;
      return false;
    }));
    this.steppers.set(AP.every, arrayStepper(function* (arr, cb, _a, node) {
      for (let i = 0; i < arr.length; i++) if (i in arr && !(yield call(cb, [arr[i], i, arr], node))) return false;
      return true;
    }));
    this.steppers.set(AP.flatMap, arrayStepper(function* (arr, cb, _a, node) {
      const out = [];
      for (let i = 0; i < arr.length; i++) {
        if (!(i in arr)) continue;
        const r = yield call(cb, [arr[i], i, arr], node);
        if (Array.isArray(r)) out.push(...r);
        else out.push(r);
      }
      return out;
    }));
    const reducer = (fromRight) =>
      arrayStepper(function* (arr, cb, args, node) {
        const idx = [...arr.keys()].filter((i) => i in arr);
        if (fromRight) idx.reverse();
        let k = 0;
        let acc;
        if (args.length >= 2) acc = args[1];
        else {
          if (!idx.length) throw interp.err(TypeError, 'Reduce of empty array with no initial value', node);
          acc = arr[idx[k++]];
        }
        for (; k < idx.length; k++) acc = yield call(cb, [acc, arr[idx[k]], idx[k], arr], node);
        return acc;
      });
    this.steppers.set(AP.reduce, reducer(false));
    this.steppers.set(AP.reduceRight, reducer(true));

    const collectionForEach = (Ctor) =>
      function* (coll, args, node) {
        if (!(coll instanceof Ctor) || !isUserFn(args[0])) return SHORT;
        for (const [k, v] of [...coll.entries()]) yield call(args[0], Ctor === Set ? [v, v, coll] : [v, k, coll], node);
        return undefined;
      };
    this.steppers.set(Map.prototype.forEach, collectionForEach(Map));
    this.steppers.set(Set.prototype.forEach, collectionForEach(Set));

    this.steppers.set(Function.prototype.call, function* (fn, args, node) {
      if (!isUserFn(fn)) return SHORT;
      return yield interp.callFunction(fn, args[0], args.slice(1), node);
    });
    this.steppers.set(Function.prototype.apply, function* (fn, args, node) {
      if (!isUserFn(fn)) return SHORT;
      return yield interp.callFunction(fn, args[0], args[1] == null ? [] : Array.from(args[1]), node);
    });
  }
}

function tableText(data) {
  if (data === null || typeof data !== 'object') return formatValue(data);
  const rows = Object.keys(data);
  const cols = [];
  for (const r of rows) {
    const v = data[r];
    if (v && typeof v === 'object') for (const c of Object.keys(v)) if (!cols.includes(c)) cols.push(c);
  }
  const hasValues = rows.some((r) => !(data[r] && typeof data[r] === 'object'));
  const header = ['(index)', ...cols, ...(hasValues ? ['Values'] : [])];
  const body = rows.map((r) => {
    const v = data[r];
    const isObj = v && typeof v === 'object';
    return [r, ...cols.map((c) => (isObj && c in v ? shortValue(v[c], 20) : '')), ...(hasValues ? [isObj ? '' : shortValue(v, 20)] : [])];
  });
  const widths = header.map((h, i) => Math.max(h.length, ...body.map((b) => b[i].length)));
  const line = (cells) => '│ ' + cells.map((c, i) => c.padEnd(widths[i])).join(' │ ') + ' │';
  const sep = (l, m, r) => l + widths.map((w) => '─'.repeat(w + 2)).join(m) + r;
  return [sep('┌', '┬', '┐'), line(header), sep('├', '┼', '┤'), ...body.map(line), sep('└', '┴', '┘')].join('\n');
}
