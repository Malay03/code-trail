// Draggable dividers: one between the editor and the output column, and one between each pair of
// stacked panels. Panels can be collapsed to just their header. Sizes persist in localStorage.

const KEY = 'jsplay.layout';
const MIN_LEFT = 25; // % of the layout width
const MAX_LEFT = 78;
const MIN_PANEL_PX = 60;

function loadLayout() {
  try {
    return JSON.parse(localStorage.getItem(KEY)) || {};
  } catch {
    return {};
  }
}

export function initLayout({ layout, vsplit, stack }) {
  const state = { left: 58, grow: {}, collapsed: {}, ...loadLayout() };
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(state));
    } catch {
      /* ignore */
    }
  };
  const panels = () => [...stack.querySelectorAll(':scope > .panel')];
  const isOpen = (p) => !p.hidden && !p.classList.contains('collapsed');

  // ───────── editor | output ─────────
  const setLeft = (pct) => {
    state.left = Math.max(MIN_LEFT, Math.min(MAX_LEFT, pct));
    layout.style.setProperty('--left', `${state.left}%`);
    vsplit.setAttribute('aria-valuenow', String(Math.round(state.left)));
  };
  setLeft(state.left);
  drag(vsplit, 'x', (e) => {
    const r = layout.getBoundingClientRect();
    setLeft(((e.clientX - r.left) / r.width) * 100);
  }, save);
  vsplit.addEventListener('dblclick', () => (setLeft(58), save()));
  keys(vsplit, 'x', (d) => (setLeft(state.left + d * 2), save()));

  // ───────── stacked panels ─────────
  const applyPanel = (p) => {
    const id = p.id;
    const collapsed = !!state.collapsed[id];
    p.classList.toggle('collapsed', collapsed);
    p.style.flexGrow = collapsed ? '0' : String(state.grow[id] ?? (Number(p.dataset.grow) || 1));
    const btn = p.querySelector('.collapse-btn');
    if (btn) {
      btn.setAttribute('aria-expanded', String(!collapsed));
      btn.title = collapsed ? 'Expand' : 'Collapse';
    }
  };

  /** Show a divider only where there is an open panel somewhere above it and below it. */
  const refresh = () => {
    const list = panels();
    list.forEach(applyPanel);
    const used = new Set();
    for (const h of stack.querySelectorAll(':scope > .hsplit')) {
      const { above, below } = neighbours(h);
      const pair = above && below ? above.id + '|' + below.id : null;
      // one divider per pair of open panels (collapsed panels between them don't add a second one)
      h.hidden = !pair || used.has(pair);
      if (pair) used.add(pair);
    }
    // if every visible panel is collapsed, nothing would fill the column: keep the last one open
    const vis = list.filter((p) => !p.hidden);
    if (vis.length && vis.every((p) => p.classList.contains('collapsed'))) vis[vis.length - 1].style.flexGrow = '1';
  };
  const neighbours = (h) => {
    let above = null;
    let below = null;
    for (let n = h.previousElementSibling; n; n = n.previousElementSibling) if (n.classList.contains('panel') && isOpen(n)) { above = n; break; }
    for (let n = h.nextElementSibling; n; n = n.nextElementSibling) if (n.classList.contains('panel') && isOpen(n)) { below = n; break; }
    return { above, below };
  };

  /** Move `dy` pixels of height from `below` to `above` (negative = the other way). */
  const resizePair = (above, below, dy, start) => {
    const total = start.a + start.b;
    const a = Math.max(MIN_PANEL_PX, Math.min(total - MIN_PANEL_PX, start.a + dy));
    const growSum = start.ga + start.gb;
    state.grow[above.id] = (growSum * a) / total;
    state.grow[below.id] = (growSum * (total - a)) / total;
    applyPanel(above);
    applyPanel(below);
  };
  const pairStart = (above, below) => ({
    a: above.getBoundingClientRect().height,
    b: below.getBoundingClientRect().height,
    ga: Number(above.style.flexGrow) || 1,
    gb: Number(below.style.flexGrow) || 1,
  });

  for (const h of stack.querySelectorAll(':scope > .hsplit')) {
    let ctx = null;
    drag(
      h,
      'y',
      (e) => {
        if (!ctx) return;
        resizePair(ctx.above, ctx.below, e.clientY - ctx.y0, ctx.start);
      },
      () => {
        ctx = null;
        save();
      },
      (e) => {
        const { above, below } = neighbours(h);
        ctx = above && below ? { above, below, y0: e.clientY, start: pairStart(above, below) } : null;
      }
    );
    keys(h, 'y', (d) => {
      const { above, below } = neighbours(h);
      if (!above || !below) return;
      resizePair(above, below, d * 24, pairStart(above, below));
      save();
    });
    h.addEventListener('dblclick', () => {
      const { above, below } = neighbours(h);
      if (!above || !below) return;
      delete state.grow[above.id];
      delete state.grow[below.id];
      refresh();
      save();
    });
  }

  for (const p of panels()) {
    p.querySelector('.collapse-btn')?.addEventListener('click', () => {
      state.collapsed[p.id] = !state.collapsed[p.id];
      refresh();
      save();
    });
    p.querySelector('.panel-head')?.addEventListener('dblclick', (e) => {
      if (e.target.closest('button')) return;
      state.collapsed[p.id] = !state.collapsed[p.id];
      refresh();
      save();
    });
  }

  refresh();
  return {
    refresh,
    /** Make sure a panel is expanded (e.g. Variables when stepping). */
    open(id) {
      if (state.collapsed[id]) {
        state.collapsed[id] = false;
        refresh();
        save();
      }
    },
    reset() {
      state.left = 58;
      state.grow = {};
      state.collapsed = {};
      setLeft(58);
      refresh();
      save();
    },
  };
}

function drag(handle, axis, onMove, onEnd, onStart) {
  handle.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    handle.classList.add('dragging');
    document.body.classList.add(axis === 'x' ? 'resizing-x' : 'resizing-y');
    onStart && onStart(e);
    const move = (ev) => onMove(ev);
    const up = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      handle.removeEventListener('pointercancel', up);
      handle.classList.remove('dragging');
      document.body.classList.remove('resizing-x', 'resizing-y');
      onEnd && onEnd();
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', up);
  });
}

function keys(handle, axis, step) {
  handle.addEventListener('keydown', (e) => {
    const back = axis === 'x' ? 'ArrowLeft' : 'ArrowUp';
    const fwd = axis === 'x' ? 'ArrowRight' : 'ArrowDown';
    if (e.key === back || e.key === fwd) {
      e.preventDefault();
      step(e.key === fwd ? 1 : -1);
    }
  });
}
