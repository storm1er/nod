import { createAvatar, paperAvailable } from './avatar.js';
import { restPose, ticker } from './rig.js';
import { aim, bringToLife, poke } from './scene.js';

export const PLACEMENT_VERSION = 2;
export const PREVIEW_KEY = 'nod-pose-preview-v1';
export const PREVIEW_WIDTH_KEY = 'nod-pose-preview-width';
export const BREAKPOINTS = [
  { name: 'desktop', label: 'Desktop', min: 1024, width: 1440 },
  { name: 'tablet', label: 'Tablet', min: 640, width: 768 },
  { name: 'phone', label: 'Phone', min: 0, width: 390 },
];

const STYLE_ID = 'nod-page-avatars-style';
const STYLE = `.nod-page-avatar{position:absolute;left:0;top:0;pointer-events:none;contain:layout size}
.nod-page-avatar .avatar-canvas{display:block;width:100%;height:100%;overflow:visible}`;

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

export function placeOn(v, r) {
  const was = v.anchor.w || r.width;
  const k = clamp(r.width / was, 0.5, 1);
  const an = v.anchor;
  return {
    size: v.size * k,
    x: an.xedge === 'left' ? r.left + an.dx * k : an.xedge === 'right' ? r.left + r.width + an.dx * k : r.left + an.fx * r.width,
    y: v.anchor.edge === 'bottom' ? r.bottom + v.anchor.dy * k : r.top + v.anchor.dy * k,
  };
}

export function breakpointFor(width, list = BREAKPOINTS) {
  const byMin = [...list].sort((p, q) => q.min - p.min);
  return byMin.find((b) => width >= b.min) || byMin[byMin.length - 1];
}

export function variantAt(a, name, list = BREAKPOINTS) {
  if (!a.bp) return a;
  const own = (n) => (n === a.bp ? a : a.at?.[n]);
  const order = [...list].sort((p, q) => q.min - p.min).map((b) => b.name);
  const i = order.indexOf(name);
  if (i < 0) return a;
  if (own(name)) return own(name);
  for (let j = i - 1; j >= 0; j--) if (own(order[j])) return own(order[j]);
  for (let j = i + 1; j < order.length; j++) if (own(order[j])) return own(order[j]);
  return a;
}

export const CLIPPED_AWAY = 'inset(50%)';
export function clipFor(box, allow, hole) {
  if (!allow && !hole) return '';
  const S = box.size;
  const n = (v) => Math.round(v * 10) / 10;
  let ax0 = allow?.x0 != null ? Math.max(0, allow.x0 - box.x) : 0;
  let ax1 = allow?.x1 != null ? Math.min(S, allow.x1 - box.x) : S;
  let ay0 = allow?.y0 != null ? Math.max(0, allow.y0 - box.y) : 0;
  let ay1 = allow?.y1 != null ? Math.min(S, allow.y1 - box.y) : S;
  if (ax1 <= ax0 || ay1 <= ay0) return CLIPPED_AWAY;

  const rect = () => {
    if (ax0 <= 0 && ay0 <= 0 && ax1 >= S && ay1 >= S) return '';
    return `inset(${n(ay0)}px ${n(S - ax1)}px ${n(S - ay1)}px ${n(ax0)}px)`;
  };

  if (hole) {
    const hx0 = hole.x - box.x;
    const hy0 = hole.y - box.y;
    const hx1 = hx0 + hole.w;
    const hy1 = hy0 + hole.h;
    const x0 = Math.max(hx0, ax0);
    const x1 = Math.min(hx1, ax1);
    const y0 = Math.max(hy0, ay0);
    const y1 = Math.min(hy1, ay1);
    if (x1 > x0 && y1 > y0) {
      const r = Math.min(hole.radius || 0, hole.w / 2, hole.h / 2);
      if (hx0 + r <= ax0 && hx1 - r >= ax1) {
        if (hy0 <= ay0 && hy1 >= ay1) return CLIPPED_AWAY;
        if (hy0 <= ay0) {
          ay0 = Math.max(ay0, hy1);
          return ay1 <= ay0 ? CLIPPED_AWAY : rect();
        }
        if (hy1 >= ay1) {
          ay1 = Math.min(ay1, hy0);
          return ay1 <= ay0 ? CLIPPED_AWAY : rect();
        }
      }
      if (hy0 + r <= ay0 && hy1 - r >= ay1) {
        if (hx0 <= ax0) {
          ax0 = Math.max(ax0, hx1);
          return ax1 <= ax0 ? CLIPPED_AWAY : rect();
        }
        if (hx1 >= ax1) {
          ax1 = Math.min(ax1, hx0);
          return ax1 <= ax0 ? CLIPPED_AWAY : rect();
        }
      }
      let d = `M${n(ax0)} ${n(ay0)}H${n(ax1)}V${n(ay1)}H${n(ax0)}Z`;
      const cx0 = Math.max(hx0, ax0 - r - 2);
      const cx1 = Math.min(hx1, ax1 + r + 2);
      const cy0 = Math.max(hy0, ay0 - r - 2);
      const cy1 = Math.min(hy1, ay1 + r + 2);
      const rTL = cx0 === hx0 && cy0 === hy0 ? r : 0;
      const rTR = cx1 === hx1 && cy0 === hy0 ? r : 0;
      const rBR = cx1 === hx1 && cy1 === hy1 ? r : 0;
      const rBL = cx0 === hx0 && cy1 === hy1 ? r : 0;
      d += `M${n(cx0 + rTL)} ${n(cy0)}H${n(cx1 - rTR)}`;
      if (rTR > 0) d += `A${n(rTR)} ${n(rTR)} 0 0 1 ${n(cx1)} ${n(cy0 + rTR)}`;
      d += `V${n(cy1 - rBR)}`;
      if (rBR > 0) d += `A${n(rBR)} ${n(rBR)} 0 0 1 ${n(cx1 - rBR)} ${n(cy1)}`;
      d += `H${n(cx0 + rBL)}`;
      if (rBL > 0) d += `A${n(rBL)} ${n(rBL)} 0 0 1 ${n(cx0)} ${n(cy1 - rBL)}`;
      d += `V${n(cy0 + rTL)}`;
      if (rTL > 0) d += `A${n(rTL)} ${n(rTL)} 0 0 1 ${n(cx0 + rTL)} ${n(cy0)}`;
      d += 'Z';
      return `path(evenodd, "${d}")`;
    }
  }
  return rect();
}

function findAnchors(anchor) {
  if (!anchor || anchor.selector === 'body') return [document.documentElement];
  if (anchor.name) {
    const named = document.querySelectorAll(`[data-nod-anchor="${window.CSS?.escape ? window.CSS.escape(anchor.name) : anchor.name}"]`);
    if (named.length) return [...named];
  }
  try {
    const el = document.querySelector(anchor.selector);
    return el ? [el] : [];
  } catch {
    return [];
  }
}

function copiesOf(el) {
  const text = el.textContent.trim();
  return [...(el.parentElement?.children || [])].filter((c) => c !== el && c.localName === el.localName && c.className === el.className && c.textContent.trim() === text);
}

function cutsOff(el, axis, inner = null) {
  const cs = getComputedStyle(el);
  const ov = axis === 'x' ? cs.overflowX : cs.overflowY;
  if (ov === 'visible') return null;
  const more = axis === 'x' ? el.scrollWidth > el.clientWidth + 1 : el.scrollHeight > el.clientHeight + 1;
  if (!more) return null;
  if (ov === 'auto' || ov === 'scroll') return { lo: true, hi: true };
  const r = el.getBoundingClientRect();
  const k = axis === 'x' ? (el.offsetWidth ? r.width / el.offsetWidth : 1) : (el.offsetHeight ? r.height / el.offsetHeight : 1);
  const lo = axis === 'x' ? r.left + el.clientLeft * k : r.top + el.clientTop * k;
  const hi = lo + (axis === 'x' ? el.clientWidth : el.clientHeight) * k;
  const sides = { lo: false, hi: false };
  const look = (q) => {
    if (inner && !q.contains(inner)) return;
    const b = q.getBoundingClientRect();
    if (!b.width || !b.height) return;
    if ((axis === 'x' ? b.left : b.top) < lo - 1) sides.lo = true;
    if ((axis === 'x' ? b.right : b.bottom) > hi + 1) sides.hi = true;
  };
  for (const c of el.children) {
    look(c);
    for (const g of c.children) look(g);
  }
  return sides.lo || sides.hi ? sides : null;
}

function clippersOf(el) {
  const out = [];
  for (let p = el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
    const x = cutsOff(p, 'x', el);
    const y = cutsOff(p, 'y', el);
    if (x || y) out.push({ el: p, x: Boolean(x), y: Boolean(y), x0: x?.lo, x1: x?.hi, y0: y?.lo, y1: y?.hi });
  }
  return out;
}

export function mountPageAvatars(placement, { interactive = true, zIndex = 40, onPoke, studio = false } = {}) {
  if (!paperAvailable() || (window.__nodHideBaked && !studio)) return { destroy() {}, layout() {} };
  if (!document.getElementById(STYLE_ID)) {
    const style = Object.assign(document.createElement('style'), { id: STYLE_ID, textContent: STYLE });
    document.head.append(style);
  }
  const breakpoints = placement.breakpoints?.length ? placement.breakpoints : BREAKPOINTS;
  const layer = document.createElement('div');
  layer.className = 'nod-page-avatars';
  layer.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:0;overflow-x:clip;';
  document.body.append(layer);

  const copiesOfAvatar = (a) => Math.max(1, ...[a, ...Object.values(a.at || {})].map((v) => (v.anchor?.name ? findAnchors(v.anchor).length : 1)));
  const entries = placement.avatars.flatMap((a) => Array.from({ length: copiesOfAvatar(a) }, (_, copy) => ({ a, copy })));

  const lives = entries.map(({ a, copy }) => {
    const node = document.createElement('div');
    node.className = 'nod-page-avatar';
    node.dataset.avatar = a.id;
    if (copy) node.dataset.copy = String(copy);
    node.style.display = 'none';
    layer.append(node);
    const avatar = createAvatar(node, { character: a.character, color: a.color, state: 'idle' }, { animated: false, pending: interactive && !ticker.reduced });
    const held = { ...restPose(), ...a.pose };
    avatar.still(held);
    return {
      a,
      copy,
      node,
      avatar,
      held,
      v: a,
      el: null,
      els: [],
      clips: [],
      dynamic: false,
      radius: 0,
      box: null,
      hidden: true,
      near: false,
      inView: false,
      drawn: 'none',
      started: !interactive || ticker.reduced,
      arriving: false,
      wait: 0,
    };
  });

  let life = null, move = null, leave = null, down = null;
  const foci = new Map((placement.foci || []).map((f) => [f.id, { f, v: f, el: null, docPoint: null }]));

  const root = document.documentElement;
  const nearby = new Set();
  let watching = new Set();
  const near = 'IntersectionObserver' in window ? new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (e.isIntersecting) nearby.add(e.target);
      else nearby.delete(e.target);
    }
    let needDynamic = false;
    for (const l of lives) {
      if (l.els.length && l.el !== root) {
        const wasNear = l.near;
        l.near = l.els.some((x) => nearby.has(x));
        if (l.dynamic && l.near && !wasNear) needDynamic = true;
      }
    }
    if (needDynamic) frame(false);
    updateVisibility();
    wake();
  }, { root: document, rootMargin: '300px' }) : null;

  function updateVisibility() {
    const scrollY = window.scrollY;
    const vh = window.innerHeight;
    let starting = 0;
    for (const l of lives) {
      if (!l.box || l.hidden) {
        l.inView = false;
        continue;
      }
      const vy = l.box.y - scrollY;
      const half = l.box.size * 0.5;
      l.inView = vy + half > -60 && vy - half < vh + 60;
      if (!l.started && vy - half < vh * 0.88 && vy + half > vh * 0.05) {
        l.started = true;
        l.arriving = true;
        l.wait = 0.15 + starting++ * 0.18;
      }
    }
  }

  function layout() {
    const bp = breakpointFor(root.clientWidth, breakpoints).name;
    const watch = new Set();
    for (const l of lives) {
      l.v = variantAt(l.a, bp, breakpoints);
      const all = l.v.hidden ? [] : findAnchors(l.v.anchor);
      const pinned = all.length > 1;
      const found = pinned ? (all[l.copy] ? [all[l.copy]] : []) : l.copy ? [] : all;
      const el = found[0] || null;
      l.el = el;
      l.clips = el && el !== root ? clippersOf(el) : [];
      l.dynamic = l.clips.length > 0;
      l.radius = el && el !== root && l.v.layer === 'back' ? parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0 : 0;
      l.els = el && el !== root && l.clips.length && !pinned ? [...new Set([...found, ...copiesOf(el)])] : found;
      if (el && el !== root && near) {
        for (const x of l.els) watch.add(x);
        l.near = l.els.some((x) => nearby.has(x));
      } else l.near = Boolean(el);
      if (l.drawn !== 'none') l.drawn = '';
    }
    for (const x of watching) if (!watch.has(x)) {
      near.unobserve(x);
      nearby.delete(x);
    }
    for (const x of watch) if (!watching.has(x)) near.observe(x);
    watching = watch;
    const o = layer.getBoundingClientRect();
    for (const fo of foci.values()) {
      fo.v = variantAt(fo.f, bp, breakpoints);
      const found = findAnchors(fo.v.anchor);
      fo.el = found.find((x) => x === root || x.getBoundingClientRect().width > 0) || found[0] || null;
      if (fo.el) {
        const q = fo.el === root ? { left: -window.scrollX, top: -window.scrollY, width: root.clientWidth, height: root.scrollHeight } : fo.el.getBoundingClientRect();
        fo.docPoint = {
          x: q.left - o.left + (fo.v.anchor.fx ?? 0.5) * q.width,
          y: q.top - o.top + (fo.v.anchor.fy ?? 0.5) * q.height,
        };
      } else {
        fo.docPoint = null;
      }
    }
    frame(true);
    refreshFoci();
  }

  function refreshFoci() {
    if (!foci.size) return;
    const o = layer.getBoundingClientRect();
    const scrollX = window.scrollX;
    const scrollY = window.scrollY;
    const vw = root.clientWidth;
    for (const fo of foci.values()) {
      if (!fo.el || !fo.el.isConnected || (fo.el !== root && fo.el.getBoundingClientRect().width === 0)) {
        const found = findAnchors(fo.v.anchor);
        fo.el = found.find((x) => x === root || x.getBoundingClientRect().width > 0) || null;
      }
      if (fo.el) {
        const q = fo.el === root ? { left: -scrollX, top: -scrollY, width: vw, height: root.scrollHeight } : fo.el.getBoundingClientRect();
        if (q.width > 0 || fo.el === root) {
          fo.docPoint = {
            x: q.left - o.left + (fo.v.anchor.fx ?? 0.5) * q.width,
            y: q.top - o.top + (fo.v.anchor.fy ?? 0.5) * q.height,
          };
        } else {
          fo.docPoint = null;
        }
      } else {
        fo.docPoint = null;
      }
    }
    for (const l of lives) {
      if (!l.a.lookAt || l.hidden || !l.box) continue;
      const fo = foci.get(l.a.lookAt);
      if (!fo?.docPoint) continue;
      const look = aim(l.box, fo.docPoint, l.a.turnToward ?? 0.5);
      const sig = `${look.eyeX.toFixed(3)}|${look.eyeY.toFixed(3)}`;
      if (sig !== l.lookSig) {
        l.lookSig = sig;
        Object.assign(l.held, look);
        if (!life && l.drawn !== 'none') l.avatar.still(l.held);
      }
    }
  }

  function frame(all = false) {
    const o = layer.getBoundingClientRect();
    const scrollX = window.scrollX;
    const scrollY = window.scrollY;
    const vw = root.clientWidth;
    const vh = window.innerHeight;
    let starting = 0;
    const writes = [];

    for (const l of lives) {
      if (!all && !l.dynamic && l.box) continue;
      let allow = null;
      let el = l.el;
      if (!el || (!all && !l.near && l.hidden)) {
        if (!el && l.drawn !== 'none') writes.push({ l, hide: true });
        continue;
      }
      for (const c of l.clips) {
        const cr = c.el.getBoundingClientRect();
        allow ||= {};
        if (c.x0) allow.x0 = Math.max(allow.x0 ?? -Infinity, cr.left);
        if (c.x1) allow.x1 = Math.min(allow.x1 ?? Infinity, cr.right);
        if (c.y0) allow.y0 = Math.max(allow.y0 ?? -Infinity, cr.top);
        if (c.y1) allow.y1 = Math.min(allow.y1 ?? Infinity, cr.bottom);
      }
      let r = el === root
        ? { left: -scrollX, top: -scrollY, width: vw, height: root.scrollHeight, bottom: root.scrollHeight - scrollY }
        : el.getBoundingClientRect();
      if (r && l.els.length > 1) {
        const x0 = Math.max(allow?.x0 ?? -Infinity, 0), x1 = Math.min(allow?.x1 ?? Infinity, vw);
        const shown = (q) => Math.max(0, Math.min(q.right, x1) - Math.max(q.left, x0));
        let best = shown(r);
        for (const x of l.els) {
          if (x === el || (!all && !nearby.has(x))) continue;
          const q = x.getBoundingClientRect();
          if (shown(q) > best) [best, r, el] = [shown(q), q, x];
        }
      }
      if (!r || (r.width === 0 && r.height === 0)) {
        if (l.drawn !== 'none') writes.push({ l, hide: true });
        l.hidden = true;
        l.inView = false;
        continue;
      }
      const p = placeOn(l.v, r);
      const box = { x: p.x - p.size / 2, y: p.y - p.size / 2, size: p.size };
      const behind = l.v.layer === 'back' && el !== root;
      const hole = behind ? { x: r.left, y: r.top, w: r.width, h: r.height, radius: l.radius } : null;
      const clip = clipFor(box, allow, hole);
      l.box = { size: p.size, x: p.x - o.left, y: p.y - o.top };
      l.hidden = clip === CLIPPED_AWAY;
      const half = p.size * 0.5;
      l.inView = !l.hidden && p.y + half > -60 && p.y - half < vh + 60;
      if (!l.started && !l.hidden && p.y - half < vh * 0.88 && p.y + half > vh * 0.05) {
        l.started = true;
        l.arriving = true;
        l.wait = 0.15 + starting++ * 0.18;
      }
      const key = `${l.box.x.toFixed(1)}|${l.box.y.toFixed(1)}|${p.size.toFixed(1)}|${clip}|${behind}`;
      if (key === l.drawn) continue;
      writes.push({ l, key, x: l.box.x - half, y: l.box.y - half, size: p.size, clip, behind });
    }

    for (const w of writes) {
      const { l } = w;
      if (w.hide) {
        l.node.style.display = 'none';
        l.drawn = 'none';
        l.hidden = true;
        l.inView = false;
        continue;
      }
      const appearing = l.drawn === 'none';
      l.drawn = w.key;
      l.node.style.display = 'block';
      l.node.style.transform = `translate3d(${w.x}px, ${w.y}px, 0)`;
      l.node.style.width = `${w.size}px`;
      l.node.style.height = `${w.size}px`;
      l.node.style.clipPath = w.clip;
      l.node.style.zIndex = String(w.behind ? 0 : zIndex);
      l.avatar.setSize(w.size);
      if (appearing && l.started && !l.arriving) l.avatar.still(l.held);
    }
  }

  const hasMovingDynamic = () =>
    lives.some((l) => l.dynamic && l.el && (l.near || !l.hidden) && l.clips.some((c) => c.el.dataset.moving === '1'));

  let raf = 0;
  const loop = () => {
    raf = 0;
    frame(false);
    if (hasMovingDynamic()) raf = requestAnimationFrame(loop);
  };
  function wake() {
    if (!raf && hasMovingDynamic()) raf = requestAnimationFrame(loop);
  }

  let scrollQueued = 0;
  const onScroll = () => {
    if (scrollQueued) return;
    scrollQueued = requestAnimationFrame(() => {
      scrollQueued = 0;
      updateVisibility();
    });
  };

  layout();
  updateVisibility();
  wake();
  let queued = 0;
  const relayout = () => {
    if (queued) return;
    queued = requestAnimationFrame(() => {
      queued = 0;
      layout();
      updateVisibility();
      wake();
    });
  };
  window.addEventListener('nod-carousel-move', wake);
  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', relayout);
  window.addEventListener('load', relayout);
  document.fonts?.ready.then(relayout);
  const sizes = 'ResizeObserver' in window ? new ResizeObserver(relayout) : null;
  sizes?.observe(document.body);
  const focusTimer = foci.size
    ? setInterval(() => {
        if (lives.some((l) => l.a.lookAt && l.inView)) refreshFoci();
      }, 500)
    : 0;

  if (!interactive) {
    return { layout: relayout, destroy: () => teardown() };
  }

  let pointer = null;
  const toLayer = (e) => ({ x: e.clientX + window.scrollX, y: e.clientY + window.scrollY });
  move = (e) => {
    if (e.pointerType === 'touch') return;
    pointer = { ...toLayer(e), at: performance.now() };
  };
  leave = () => (pointer = null);
  down = (e) => {
    const p = toLayer(e);
    for (const l of lives) {
      if (l.hidden || !l.box) continue;
      if (Math.hypot(p.x - l.box.x, p.y - l.box.y) < l.box.size * 0.32) {
        poke(l);
        onPoke?.(l.a);
      }
    }
  };
  window.addEventListener('pointermove', move, { passive: true });
  document.addEventListener('pointerleave', leave);
  document.addEventListener('pointerdown', down, { passive: true });

  life = bringToLife(lives, { pointer: () => pointer, centre: (l) => l.box || { x: 0, y: 0, size: 1 }, calm: 0.5 });
  ticker.add(life);

  function teardown() {
    if (life) ticker.remove(life);
    clearInterval(focusTimer);
    cancelAnimationFrame(raf);
    cancelAnimationFrame(scrollQueued);
    cancelAnimationFrame(queued);
    window.removeEventListener('nod-carousel-move', wake);
    window.removeEventListener('scroll', onScroll);
    window.removeEventListener('resize', relayout);
    window.removeEventListener('load', relayout);
    window.removeEventListener('pointermove', move);
    document.removeEventListener('pointerleave', leave);
    document.removeEventListener('pointerdown', down);
    near?.disconnect();
    sizes?.disconnect();
    lives.forEach((l) => l.avatar.destroy());
    layer.remove();
  }
  return { layout: relayout, destroy: teardown };
}
