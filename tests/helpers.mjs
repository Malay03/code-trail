import { Interpreter } from '../src/engine/interpreter.js';
import { formatValue } from '../src/engine/format.js';

/** Run code through the stepping interpreter to completion. */
export function runInterp(code, maxSteps = 2_000_000, html) {
  const out = [];
  const interp = new Interpreter({ onOutput: (o) => out.push(o.text), maxSteps, html });
  let error = null;
  let steps = 0;
  try {
    interp.load(code);
    while (interp.nextEvent()) steps++;
  } catch (e) {
    error = e;
  }
  return { out, error, interp, steps };
}

/** Run code natively (real engine) with a console that uses the same formatter. */
export async function runNative(code) {
  const out = [];
  const log = (...a) => out.push(a.map(formatValue).join(' '));
  const fakeConsole = { log, info: log, warn: log, error: log };
  let error = null;
  try {
    const fn = new Function('console', `"use strict"; return (async () => {\n${code}\n})();`);
    await fn(fakeConsole);
  } catch (e) {
    error = e;
  }
  await new Promise((r) => setTimeout(r, 120));
  return { out, error };
}
