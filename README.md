# CodeTrail

**Watch your code run, one step at a time.**

CodeTrail is a browser playground for learning to program. Write some code, press **▶ Step through**, and follow it line by line. Each step is highlighted, explained in plain English, and the variables update as they change. When something breaks, you get an error message written for beginners that points at the exact spot.

Today CodeTrail runs **JavaScript**. The goal is to support more languages so that anyone can learn to code by seeing what their program actually does.

## Features

- **Step-by-step mode**: highlights the code running right now, shows its value and explains it ("Checking age >= 18 → true"). Pause, go to the next step, stop, or change the speed.
- **Instant mode**: runs the whole program at once (Ctrl+Enter).
- **Variables panel**: every variable in scope, grouped by scope, with new and changed values highlighted.
- **Console**: output from `console.log`, `warn`, `error` and the others.
- **Beginner-friendly errors**: the problem, where it is and a hint on how to fix it.
- **Event loop made visible**: promises, `async`/`await`, `setTimeout` and `setInterval` run on a virtual clock and announce each step.
- **Web pages**: write HTML in the `page.html` tab and use `document` in your code. The live preview reacts to your clicks and typing.
- **Resizable layout**: drag the dividers between the editor and the panels, collapse the panels you don't need. Your layout is remembered.
- **Examples, saved snippets and share links**: start from a built-in example, save your own snippets in the browser, or copy a link that contains your code.
- **Safe by design**: your code runs in an interpreter, not in the real page. No `eval`, no `new Function`, no iframes.

## Quick start

Requires [Node.js](https://nodejs.org/) 18 or newer.

```bash
git clone https://github.com/Malay03/CodeTrail.git
cd CodeTrail
npm install
npm run dev
```

Then open the address Vite prints (usually http://localhost:5173).

| Command | What it does |
|---|---|
| `npm run dev` | Start the development server |
| `npm run build` | Build a static site into `dist/`. Host it anywhere. |
| `npm run preview` | Serve the built `dist/` locally |
| `npm test` | Run the interpreter and DOM tests |

## Keyboard shortcuts

| Keys | Action |
|---|---|
| Ctrl+Enter | Run instantly |
| Ctrl+Shift+Enter | Step through |
| Esc | Stop |
| Ctrl+Space | Show suggestions |
| Tab / Shift+Tab | Indent / outdent |
| Arrow keys on a focused divider | Resize panels |
| Double-click a divider | Reset its size |

## Project structure

```
index.html            Page layout
src/
  main.js             Wires everything together: editors, runner, examples, snippets, sharing
  examples.js         Built-in example programs
  styles.css          Styles
  engine/             The JavaScript interpreter (no framework, no DOM access)
    interpreter.js    Parses with acorn, runs the AST step by step, yields one event per step
    promise.js        Virtual Promise, timers, microtask and timer queues
    format.js         Formats values for the console and variables panel
    errors.js         Turns errors into beginner-friendly messages
    dom.js            Virtual DOM behind `document`
    symbols.js        Shared internal symbols
  ui/
    runner.js         Drives the interpreter: step/fast modes, pause, console, variables
    editor.js         Code editor with highlighting, step marks and autocomplete
    tokenize.js       Syntax highlighting
    complete.js       Autocomplete suggestions
    preview.js        Live page preview for DOM code
    split.js          Resizable and collapsible panels
tests/                Interpreter tests (each snippet is checked against real JavaScript)
```

## How it works

The interpreter is the one from [JSQuest](https://github.com/Malay03/JS-info). It parses code with [acorn](https://github.com/acornjs/acorn) and walks the syntax tree with generator functions, so it can pause after every step:

```js
import { Interpreter } from './engine/interpreter.js';

const interp = new Interpreter({
  maxSteps: 300_000,                  // stops infinite loops
  onOutput: ({ kind, text }) => {},   // console output
  html: undefined,                    // pass an HTML string to enable `document`
});

interp.load(code);                    // throws a SyntaxError on bad code
let ev;
while ((ev = interp.nextEvent())) {   // null when the program and all timers are done
  // ev.type === 'step': { start, end, msg, scope, kind?, value? }
  // ev.type === 'info': event-loop announcements
}
```

Step mode highlights `ev.start`..`ev.end`, shows `ev.msg`, waits, then asks for the next event. Instant mode loops without waiting and gives control back to the browser every 20,000 events.

`src/engine/` is kept identical to the JSQuest version. Make fixes there in JSQuest first, then copy them over, so the two don't drift apart.

## Roadmap

- [ ] Support more languages (Python first)
- [ ] Write down the language engine interface (`load` / `nextEvent` / step events) so each new language plugs into the same editor and panels
- [ ] Language picker in the top bar
- [ ] Guided "explain this program" walkthroughs for the examples

## Limitations

- Only JavaScript for now.
- Programs run in a teaching interpreter, not a real JavaScript engine. A few features are not supported, such as `import`/`export` modules.
- Timers use virtual time. `setTimeout(fn, 5000)` doesn't make you wait 5 real seconds.
- Snippets and layout are saved in your browser's localStorage. Clearing site data removes them.
