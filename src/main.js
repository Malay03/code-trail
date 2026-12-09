// JS Playground: wires the JSQuest editor + Runner (which drives the step-by-step interpreter)
// into a standalone page. No course features: just write code and run it.
import { CodeEditor } from './ui/editor.js';
import { Runner, SPEEDS } from './ui/runner.js';
import { PagePreview } from './ui/preview.js';
import { Interpreter } from './engine/interpreter.js';
import { EXAMPLES } from './examples.js';
import { initLayout } from './ui/split.js';

const $ = (sel) => document.querySelector(sel);

// ───────── storage ─────────
const KEY_CURRENT = 'jsplay.current';
const KEY_SNIPPETS = 'jsplay.snippets';
const KEY_PREFS = 'jsplay.prefs';

const load = (key, fallback) => {
  try {
    const v = JSON.parse(localStorage.getItem(key));
    return v ?? fallback;
  } catch {
    return fallback;
  }
};
const save = (key, value) => {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage full or blocked: keep working without it */
  }
};

const prefs = { speed: 2, fontSize: 14, ...load(KEY_PREFS, {}) };
const savePrefs = () => save(KEY_PREFS, prefs);

// Share links keep the code in the URL hash: #s=<base64 of JSON {code, html}>
const encodeShare = (obj) => {
  let bin = '';
  for (const b of new TextEncoder().encode(JSON.stringify(obj))) bin += String.fromCharCode(b);
  return btoa(bin);
};
const decodeShare = (s) => JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(s), (c) => c.charCodeAt(0))));

function initialState() {
  const m = location.hash.match(/^#s=(.+)$/);
  if (m) {
    try {
      const shared = decodeShare(decodeURIComponent(m[1]));
      history.replaceState(null, '', location.pathname + location.search);
      return { code: String(shared.code ?? ''), html: String(shared.html ?? '') };
    } catch {
      /* broken link: fall through */
    }
  }
  const cur = load(KEY_CURRENT, null);
  if (cur && typeof cur.code === 'string') return { code: cur.code, html: cur.html || '' };
  return { code: EXAMPLES[0].code, html: '' };
}

// ───────── editors ─────────
const start = initialState();
let saveTimer;
const persist = () => {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => save(KEY_CURRENT, { code: jsEditor.value, html: htmlEditor.value }), 300);
};

const jsEditor = new CodeEditor($('#jsHost'), {
  value: start.code,
  fontSize: prefs.fontSize,
  minLines: 14,
  onChange: () => {
    persist();
    refreshPagePanel();
  },
  onRun: () => run('fast'),
});
const htmlEditor = new CodeEditor($('#htmlHost'), {
  value: start.html,
  fontSize: prefs.fontSize,
  minLines: 14,
  complete: false,
  onChange: () => {
    persist();
    refreshPagePanel();
  },
  onRun: () => run('fast'),
});

// ───────── runner + preview ─────────
const preview = new PagePreview($('#preview'), {
  onEvent: (vnode, type, init) => runner.dispatch(vnode, type, init),
});

const runner = new Runner({
  editor: jsEditor,
  preview,
  consoleEl: $('#console'),
  varsEl: $('#vars'),
  explainEl: $('#explain'),
  onState: (s) => {
    const busy = s === 'running' || s === 'paused';
    $('#idleControls').hidden = busy;
    $('#runControls').hidden = !busy && s !== 'live';
    $('#pauseBtn').hidden = s === 'live';
    $('#stepBtn').hidden = s === 'live';
    $('#pauseBtn').textContent = s === 'paused' ? '▶ Resume' : '⏸ Pause';
    $('#stepBtn').disabled = s !== 'paused';
    $('#liveBadge').hidden = s !== 'live';
    htmlEditor.setReadOnly(busy);
    for (const id of ['#newBtn', '#examples', '#snippets']) $(id).disabled = busy;
    $('#previewHint').textContent =
      s === 'live' ? '👆 Click and type here!' : s === 'idle' ? 'Run your code to wake the page up' : 'Running…';
  },
});
runner.speed = prefs.speed;
runner.renderVars(null);

/** Page HTML for this run: the page.html tab, or an empty page when the code uses `document`. */
function pageHtml(code) {
  const html = htmlEditor.value;
  if (html.trim()) return html;
  return /\bdocument\b/.test(code) ? '' : undefined;
}

const panels = initLayout({ layout: $('#layout'), vsplit: $('#vsplit'), stack: $('#stack') });
$('#resetLayout').addEventListener('click', () => panels.reset());

function setPagePanel(show) {
  if ($('#pagePanel').hidden === !show) return;
  $('#pagePanel').hidden = !show;
  panels.refresh();
}

let previewTimer;
function refreshPagePanel() {
  const html = pageHtml(jsEditor.value);
  setPagePanel(html !== undefined);
  // show the page as written, before anything runs
  if (html !== undefined && runner.state === 'idle') {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(() => {
      if (runner.state !== 'idle') return;
      preview.setInteractive(false);
      preview.render(new Interpreter({ html }).dom, true);
    }, 150);
  }
}

async function run(mode) {
  if (runner.state === 'running' || runner.state === 'paused') return;
  const code = jsEditor.value;
  if (!code.trim()) {
    runner.explain('The editor is empty: write some JavaScript first.', 'warnish');
    return;
  }
  showFile('js');
  if (mode === 'step') panels.open('varsPanel');
  const html = pageHtml(code);
  setPagePanel(html !== undefined);
  await runner.run(code, mode, { html });
}

// ───────── toolbar ─────────
const speed = $('#speed');
speed.value = String(prefs.speed);
$('#speedLabel').textContent = SPEEDS[prefs.speed].label;
speed.addEventListener('input', () => {
  runner.speed = Number(speed.value);
  prefs.speed = runner.speed;
  savePrefs();
  $('#speedLabel').textContent = SPEEDS[runner.speed].label;
});
$('#runStep').addEventListener('click', () => run('step'));
$('#runFast').addEventListener('click', () => run('fast'));
$('#pauseBtn').addEventListener('click', () => (runner.state === 'paused' ? runner.resume() : runner.pause()));
$('#stepBtn').addEventListener('click', () => runner.stepOnce());
$('#stopBtn').addEventListener('click', () => runner.stop());
$('#clearCon').addEventListener('click', () => runner.clearConsole());

// global shortcuts while not typing in the editor
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key === 'Enter') {
    e.preventDefault();
    run('step');
  } else if (e.key === 'Escape' && runner.state !== 'idle') {
    runner.stop();
  }
});

// ───────── tabs ─────────
function showFile(which) {
  for (const t of document.querySelectorAll('.file-tab')) {
    const on = t.dataset.file === which;
    t.classList.toggle('on', on);
    t.setAttribute('aria-selected', String(on));
  }
  $('#jsHost').hidden = which !== 'js';
  $('#htmlHost').hidden = which !== 'html';
  (which === 'js' ? jsEditor : htmlEditor).render();
}
for (const t of document.querySelectorAll('.file-tab')) t.addEventListener('click', () => showFile(t.dataset.file));

// ───────── code loading: examples, snippets, new ─────────
function setCode(code, html = '') {
  if (runner.state === 'live') runner.stop();
  jsEditor.value = code;
  htmlEditor.value = html;
  runner.clearConsole();
  runner.renderVars(null);
  runner.explain('Loaded. Press ▶ Step through to watch it run.');
  preview.clear();
  showFile('js');
  refreshPagePanel();
  save(KEY_CURRENT, { code, html });
}

const isDirty = () => {
  const cur = jsEditor.value.trim();
  return cur && !EXAMPLES.some((ex) => ex.code.trim() === cur) && !Object.values(snippets).some((s) => s.code.trim() === cur);
};
const confirmReplace = () => !isDirty() || confirm('Replace the code in the editor? Unsaved changes will be lost.');

const exSel = $('#examples');
for (const ex of EXAMPLES) exSel.add(new Option(ex.title, ex.id));
exSel.addEventListener('change', () => {
  const ex = EXAMPLES.find((x) => x.id === exSel.value);
  exSel.value = '';
  if (ex && confirmReplace()) setCode(ex.code, ex.html || '');
});

let snippets = load(KEY_SNIPPETS, {});
const snipSel = $('#snippets');
function renderSnippets(selected = '') {
  snipSel.length = 1;
  for (const name of Object.keys(snippets).sort((a, b) => a.localeCompare(b))) snipSel.add(new Option(name, name));
  snipSel.value = selected;
  $('#deleteSnippet').disabled = !selected;
}
renderSnippets();
snipSel.addEventListener('change', () => {
  const name = snipSel.value;
  $('#deleteSnippet').disabled = !name;
  if (!name) return;
  if (!confirmReplace()) {
    renderSnippets();
    return;
  }
  setCode(snippets[name].code, snippets[name].html || '');
});
$('#saveSnippet').addEventListener('click', () => {
  const name = prompt('Name for this snippet:', snipSel.value || '')?.trim();
  if (!name) return;
  if (snippets[name] && name !== snipSel.value && !confirm(`Overwrite the snippet "${name}"?`)) return;
  snippets[name] = { code: jsEditor.value, html: htmlEditor.value };
  save(KEY_SNIPPETS, snippets);
  renderSnippets(name);
  runner.explain(`Saved as "${name}".`, 'good');
});
$('#deleteSnippet').addEventListener('click', () => {
  const name = snipSel.value;
  if (!name || !confirm(`Delete the snippet "${name}"?`)) return;
  delete snippets[name];
  save(KEY_SNIPPETS, snippets);
  renderSnippets();
});
$('#newBtn').addEventListener('click', () => {
  if (confirmReplace()) {
    setCode('');
    renderSnippets();
    jsEditor.focus();
  }
});

$('#shareBtn').addEventListener('click', async () => {
  const url = `${location.origin}${location.pathname}#s=${encodeURIComponent(encodeShare({ code: jsEditor.value, html: htmlEditor.value }))}`;
  try {
    await navigator.clipboard.writeText(url);
    runner.explain('Link copied: open it anywhere to get this code back.', 'good');
  } catch {
    prompt('Copy this link:', url);
  }
});

// ───────── font size ─────────
function setFont(px) {
  prefs.fontSize = Math.max(11, Math.min(22, px));
  savePrefs();
  jsEditor.setFontSize(prefs.fontSize);
  htmlEditor.setFontSize(prefs.fontSize);
}
$('#fontDown').addEventListener('click', () => setFont(prefs.fontSize - 1));
$('#fontUp').addEventListener('click', () => setFont(prefs.fontSize + 1));

window.addEventListener('beforeunload', () => save(KEY_CURRENT, { code: jsEditor.value, html: htmlEditor.value }));

refreshPagePanel();
jsEditor.focus();
