// Shared internal markers used by the interpreter, the Promise implementation and the formatter.
export const CLOSURE = Symbol('jsq.closure'); // attached to every function written by the learner
export const GENFN = Symbol('jsq.genfn'); // internal generator handlers (await continuations, finally)
export const promiseSlots = new WeakMap(); // VPromise -> { state, value, reactions, handled }
export const INSPECT = Symbol('jsq.inspect'); // host objects (DOM nodes) describe themselves for the console
