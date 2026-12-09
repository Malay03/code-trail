// A spec-style Promise whose jobs run on the interpreter's own microtask queue.
// This keeps event-loop ordering correct while the visualizer pauses between steps,
// and lets promise callbacks be stepped through and highlighted like any other code.
import { GENFN, promiseSlots } from './symbols.js';

export function createPromiseClass(interp) {
  const { JSThrow } = interp;
  const unwrap = (e) => {
    if (e instanceof JSThrow) return e.value;
    if (e && e.isInterpreterFatal) throw e;
    return e;
  };
  const genfn = (f) => {
    Object.defineProperty(f, GENFN, { value: true });
    return f;
  };

  function init(p) {
    promiseSlots.set(p, { state: 'pending', value: undefined, reactions: [], handled: false });
  }

  function createResolvingFunctions(p) {
    let already = false;
    const resolve = function resolve(x) {
      if (already) return;
      already = true;
      resolvePromise(p, x);
    };
    const reject = function reject(r) {
      if (already) return;
      already = true;
      rejectPromise(p, r);
    };
    return { resolve, reject };
  }

  function resolvePromise(p, x) {
    if (x === p) return rejectPromise(p, new TypeError('Chaining cycle detected for promise'));
    if (x !== null && (typeof x === 'object' || typeof x === 'function')) {
      let then;
      try {
        then = x.then;
      } catch (e) {
        return rejectPromise(p, unwrap(e));
      }
      if (typeof then === 'function') {
        interp.microtasks.push(thenableJob(p, x, then));
        return;
      }
    }
    settle(p, 'fulfilled', x);
  }

  function* thenableJob(p, x, then) {
    const { resolve, reject } = createResolvingFunctions(p);
    try {
      yield interp.callFunction(then, x, [resolve, reject], null);
    } catch (e) {
      reject(unwrap(e));
    }
  }

  function rejectPromise(p, r) {
    settle(p, 'rejected', r);
  }

  function settle(p, state, value) {
    const s = promiseSlots.get(p);
    if (s.state !== 'pending') return;
    s.state = state;
    s.value = value;
    const reactions = s.reactions;
    s.reactions = [];
    for (const r of reactions) interp.microtasks.push(reactionJob(r, state, value));
    if (state === 'rejected' && !s.handled) interp.unhandled.set(p, value);
  }

  function* reactionJob(reaction, state, arg) {
    const handler = state === 'fulfilled' ? reaction.onFulfilled : reaction.onRejected;
    const cap = reaction.cap;
    if (typeof handler !== 'function') {
      if (cap) state === 'fulfilled' ? cap.resolve(arg) : cap.reject(arg);
      return;
    }
    let result;
    try {
      result = yield interp.callFunction(handler, undefined, [arg], null);
    } catch (e) {
      const reason = unwrap(e);
      if (cap) cap.reject(reason);
      return;
    }
    if (cap) cap.resolve(result);
  }

  function addReaction(p, onFulfilled, onRejected, cap) {
    const s = promiseSlots.get(p);
    const reaction = { onFulfilled, onRejected, cap };
    if (s.state === 'pending') s.reactions.push(reaction);
    else {
      if (s.state === 'rejected' && !s.handled) interp.unhandled.delete(p);
      interp.microtasks.push(reactionJob(reaction, s.state, s.value));
    }
    s.handled = true;
  }

  function newCapability() {
    const promise = Object.create(VPromise.prototype);
    init(promise);
    return { promise, ...createResolvingFunctions(promise) };
  }

  function promiseResolve(x) {
    if (promiseSlots.has(x)) return x;
    const cap = newCapability();
    cap.resolve(x);
    return cap.promise;
  }

  class VPromise {
    constructor(executor) {
      if (typeof executor !== 'function') throw new TypeError(`Promise resolver ${String(executor)} is not a function`);
      init(this);
      const { resolve, reject } = createResolvingFunctions(this);
      try {
        interp.runSync(interp.callFunction(executor, undefined, [resolve, reject], null));
      } catch (e) {
        reject(unwrap(e));
      }
    }
    then(onFulfilled, onRejected) {
      if (!promiseSlots.has(this)) throw new TypeError('Promise.prototype.then called on a non-promise');
      const cap = newCapability();
      addReaction(this, onFulfilled, onRejected, cap);
      return cap.promise;
    }
    catch(onRejected) {
      return this.then(undefined, onRejected);
    }
    finally(onFinally) {
      if (typeof onFinally !== 'function') return this.then(onFinally, onFinally);
      const thenFinally = genfn(function* (value) {
        const r = yield interp.callFunction(onFinally, undefined, [], null);
        return promiseResolve(r).then(() => value);
      });
      const catchFinally = genfn(function* (reason) {
        const r = yield interp.callFunction(onFinally, undefined, [], null);
        return promiseResolve(r).then(() => {
          throw reason;
        });
      });
      return this.then(thenFinally, catchFinally);
    }
    static resolve(x) {
      return promiseResolve(x);
    }
    static reject(r) {
      const cap = newCapability();
      cap.reject(r);
      return cap.promise;
    }
    static withResolvers() {
      const { promise, resolve, reject } = newCapability();
      return { promise, resolve, reject };
    }
    static all(iterable) {
      const cap = newCapability();
      const items = Array.from(iterable);
      const results = new Array(items.length);
      let remaining = items.length;
      if (remaining === 0) cap.resolve(results);
      items.forEach((item, i) => {
        promiseResolve(item).then((v) => {
          results[i] = v;
          if (--remaining === 0) cap.resolve(results);
        }, cap.reject);
      });
      return cap.promise;
    }
    static allSettled(iterable) {
      const cap = newCapability();
      const items = Array.from(iterable);
      const results = new Array(items.length);
      let remaining = items.length;
      if (remaining === 0) cap.resolve(results);
      const done = () => {
        if (--remaining === 0) cap.resolve(results);
      };
      items.forEach((item, i) => {
        promiseResolve(item).then(
          (value) => {
            results[i] = { status: 'fulfilled', value };
            done();
          },
          (reason) => {
            results[i] = { status: 'rejected', reason };
            done();
          }
        );
      });
      return cap.promise;
    }
    static race(iterable) {
      const cap = newCapability();
      for (const item of Array.from(iterable)) promiseResolve(item).then(cap.resolve, cap.reject);
      return cap.promise;
    }
    static any(iterable) {
      const cap = newCapability();
      const items = Array.from(iterable);
      const errors = new Array(items.length);
      let remaining = items.length;
      if (remaining === 0) cap.reject(new AggregateError([], 'All promises were rejected'));
      items.forEach((item, i) => {
        promiseResolve(item).then(cap.resolve, (e) => {
          errors[i] = e;
          if (--remaining === 0) cap.reject(new AggregateError(errors, 'All promises were rejected'));
        });
      });
      return cap.promise;
    }
  }
  Object.defineProperty(VPromise, 'name', { value: 'Promise' });

  // `new Promise(executor)` from learner code: run the executor with stepping enabled.
  function* constructStepper(args, newTarget) {
    const executor = args[0];
    if (typeof executor !== 'function') throw new TypeError(`Promise resolver ${String(executor)} is not a function`);
    const p = Object.create(newTarget.prototype);
    init(p);
    const { resolve, reject } = createResolvingFunctions(p);
    try {
      yield interp.callFunction(executor, undefined, [resolve, reject], null);
    } catch (e) {
      reject(unwrap(e));
    }
    return p;
  }

  // Used by `await`: resume the paused async function from a reaction job.
  function awaitValue(value, onFulfilled, onRejected) {
    addReaction(promiseResolve(value), genfn(onFulfilled), genfn(onRejected), null);
  }

  return { VPromise, constructStepper, awaitValue, newCapability };
}
