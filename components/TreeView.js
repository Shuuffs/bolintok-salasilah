'use client';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import * as d3 from 'd3';
import { ChevronsUpDown, ChevronsDownUp, RotateCcw, LocateFixed, List, X, Menu } from 'lucide-react';

// Generation-colored cards (index = generation). Colors live in globals.css as --gen-1..--gen-7,
// with --gen-N-on (text on the card) and --gen-N-badge (birth-order number on the white badge).
const GEN_COUNT = 7;
const GEN_COLORS = d3.range(1, GEN_COUNT + 1).map((n) => `var(--gen-${n})`);
const genIdx = (g) => Math.min(g, GEN_COUNT - 1) + 1;
const genOn = (g) => `var(--gen-${genIdx(g)}-on)`;
const genBadge = (g) => `var(--gen-${genIdx(g)}-badge)`;

// Real photos shown in the badge instead of the birth-order number. Keys are matched against the start of the
// (uppercased, whitespace-collapsed) stored name, so trailing dates/parentheses are ignored.
const PHOTOS = {
  'MELANIA KUPUK': '/photos/kupuk.png',
  'MAGDALENA KINDAYAM': '/photos/kindayam.png',
  'CLEMENT MUYUK BOLINTOK': '/photos/muyuk.png',
  'SIMIN @ SIMON BOLINTOK': '/photos/simin.png',
  'BOLINTOK BIN SURAT': '/photos/bolintok.png', // root ancestor; family logo emblem as placeholder avatar
};
const photoFor = (name) => {
  const n = (name || '').replace(/\s+/g, ' ').trim().toUpperCase();
  const key = Object.keys(PHOTOS).find((k) => n === k || n.startsWith(k + ' ') || n.startsWith(k + '('));
  return key ? PHOTOS[key] : null;
};
// Single source of truth for generation color (used by cards AND the legend).
// Generation 6+ (Gen 7+) shares the last color.
const genColor = (g) => GEN_COLORS[genIdx(g) - 1];
const genLabel = (g) => (g === 0 ? 'Gen 1 (root)' : g >= GEN_COLORS.length - 1 ? `Gen ${GEN_COLORS.length}+` : `Gen ${g + 1}`);

// One motion system for every tree animation (expand/collapse, zoom/pan, first load).
// Keep in step with --motion in globals.css (buttons).
const MOTION = {
  duration: 300,            // ms, within the 200-400ms target
  ease: d3.easeCubicOut,    // ease-out: fast start, gentle settle
  stagger: 70,              // ms per depth level on first load (root outward)
  staggerMaxDepth: 4,       // caps total first-load delay at ~280ms
};
const prefersReducedMotion = () =>
  typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const motionDuration = () => (prefersReducedMotion() ? 0 : MOTION.duration);

// ---- Person card geometry (desktop units). Everything inside a card is drawn in these units and
// scaled as one group on mobile, so font sizes (globals.css .node rules), char limits and
// positions always stay in proportion. Node origin = top-center of the card.
const CARD = {
  w: 172, h: 92, rx: 12,
  badgeCy: 16, badgeR: 11,  // birth-order badge, top-center
  photoR: 13,               // photo badge (slightly larger, same center)
  textTop: 31,              // text block area: below the badge ...
  textBottom: 87,           // ... to 5px above the bottom edge (3 name lines + spouse = 55.5)
  padX: 8,                  // min horizontal inset for any text
  nameLH: 13.5, nameAscent: 10.5,  // 13px bold name (see .node text.name)
  spouseGap: 3, spouseLH: 12, spouseAscent: 9, // 11px spouse line
};
const NAME_MAX_CHARS = 17, NAME_MAX_LINES = 3, SPOUSE_MAX_CHARS = 20;
const GAP_X = 46, GAP_Y = 86; // sibling gap / generation gap (desktop)
// Mobile follows the same breakpoint as the toolbar/legend (globals.css max-width: 799px).
const MOBILE_QUERY = '(max-width: 799px)';
const MOBILE_SCALE = 0.84;
const cardScale = () =>
  (typeof window !== 'undefined' && window.matchMedia(MOBILE_QUERY).matches ? MOBILE_SCALE : 1);

const SCALE_MIN = 0.2; // zoom-out floor while the tree fits; lower only when needed to see all of it
const SCALE_MAX = 3;
const SCALE_FLOOR = 0.08; // absolute zoom-out limit (cards ~14px wide: structure still readable)
// The one "correct" view: root card centered horizontally just under the toolbar, slightly zoomed out.
// Used for the first paint, "Reset view" and "Center" (never computed anywhere else).
const DEFAULT_VIEW = { gap: 12, k: 0.9 }; // root card top sits `gap` px below the toolbar
// Screen-space margins the tree may not be panned past (hint line at the bottom; the top margin is
// the measured toolbar height, which wraps differently per width), plus a small world-space
// breathing room around the outermost cards.
const INSET = { top: 64, right: 8, bottom: 28, left: 8 }; // top = fallback before measuring
const BOUNDS_PAD = 16;

function truncate(s, maxChars) {
  if (!s) return '';
  return s.length > maxChars ? s.slice(0, maxChars - 1) + '…' : s;
}
// Greedy word wrap into at most maxLines lines of maxChars; overflow ends in "…".
// Single words longer than a line are truncated too, so no line can exceed maxChars.
function wrapLines(raw, maxChars, maxLines) {
  const text = (raw || '').replace(/\s+/g, ' ').trim();
  const words = text.split(' ');
  const lines = [];
  let cur = '';
  for (const w of words) {
    const next = cur ? cur + ' ' + w : w;
    if (next.length > maxChars && cur) {
      lines.push(cur); cur = w;
      if (lines.length === maxLines - 1) break;
    } else { cur = next; }
  }
  if (cur) lines.push(cur);
  const out = lines.slice(0, maxLines).map((l) => truncate(l, maxChars));
  const last = out[out.length - 1] || '';
  if (out.join(' ').length < text.length && !last.endsWith('…')) {
    // always mark the cut, even when the last kept line is short
    out[out.length - 1] = last.slice(0, maxChars - 1) + '…';
  }
  return out;
}

// Right-angle connector: out of the bottom edge of the parent card into the top edge of the child.
const elbow = (s, t, cardH) => {
  const sx = s.x, sy = s.y + cardH;
  const tx = t.x, ty = t.y;
  const midY = sy + (ty - sy) * 0.5;
  return `M${sx},${sy} V${midY} H${tx} V${ty}`;
};

// Clamp a transform so the content box never leaves the (inset) viewport: if the tree is larger
// than the viewport, the viewport stays inside the tree; if smaller, the tree stays fully on screen.
// Unlike d3's default, a small tree is not force-centered, so the default view never jumps.
function constrainTo(t, [[x0, y0], [x1, y1]], w, h, [kMin, kMax], top = INSET.top) {
  const k = Math.max(kMin, Math.min(kMax, t.k));
  const axis = (tr, c0, c1, v0, v1) => {
    const a = v0 - c0 * k, b = v1 - c1 * k;
    return Math.max(Math.min(a, b), Math.min(Math.max(a, b), tr));
  };
  return d3.zoomIdentity
    .translate(
      axis(t.x, x0, x1, INSET.left, w - INSET.right),
      axis(t.y, y0, y1, top, h - INSET.bottom),
    )
    .scale(k);
}

export default function TreeView({ people }) {
  const svgRef = useRef(null);
  const gRef = useRef(null);
  const zoomRef = useRef(null);
  const prevIdsRef = useRef(new Set());   // ids drawn last time (to find enter/exit origins)
  const hlRef = useRef(new Set());        // highlighted path ids
  const drawRef = useRef(null);
  const [query, setQuery] = useState('');
  const [legendOpen, setLegendOpen] = useState(false);
  const [treeState, setTreeState] = useState(null); // 'all' | 'gen2' | null (custom)

  // Mobile-only actions dropdown: closes on action or outside tap / Escape.
  const [menuOpen, setMenuOpen] = useState(false);
  const toolbarRef = useRef(null);
  const runAction = (fn) => { fn(); setMenuOpen(false); };
  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e) => { if (toolbarRef.current && !toolbarRef.current.contains(e.target)) setMenuOpen(false); };
    const onKey = (e) => { if (e.key === 'Escape') setMenuOpen(false); };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('pointerdown', onDown); document.removeEventListener('keydown', onKey); };
  }, [menuOpen]);

  // Legend starts collapsed (also on first/server render); open by default only on desktop/tablet.
  useEffect(() => {
    if (window.matchMedia('(min-width: 800px)').matches) setLegendOpen(true);
  }, []);

  // Build hierarchy once; collapse everything below generation 1.
  const root = useMemo(() => {
    const byId = new Map(people.map((p) => [p.id, { ...p, children: [] }]));
    let top = null;
    for (const p of byId.values()) {
      if (p.parent_id && byId.has(p.parent_id)) byId.get(p.parent_id).children.push(p);
      else if (!p.parent_id) top = p;
    }
    if (!top) return null;
    // Birth order among siblings (1 = eldest), fixed once from the full children array so it never
    // depends on which subset is currently expanded.
    top.birthOrder = 1;
    for (const p of byId.values()) p.children.forEach((c, i) => { c.birthOrder = i + 1; });
    const h = d3.hierarchy(top, (d) => d.children);
    h.each((n) => {
      if (n.depth >= 1 && n.children) { n._children = n.children; n.children = null; }
    });
    return h;
  }, [people]);

  // Card scale + spacing, chosen once per mount by breakpoint (desktop 1, mobile MOBILE_SCALE).
  const S = useMemo(cardScale, []);
  const cardW = CARD.w * S, cardH = CARD.h * S;
  // Top-down: d.x = horizontal spread among siblings, d.y = depth (generation, growing downward).
  const layout = useMemo(() => d3.tree().nodeSize([(CARD.w + GAP_X) * S, (CARD.h + GAP_Y) * S]), [S]);

  // Default transform lives in a ref: computed once on mount (and refreshed if the viewport resizes).
  const defaultTransformRef = useRef(null);
  // Top pan margin = bottom of the floating toolbar (2 rows on narrow desktop, 1 row on mobile).
  const topInset = () => {
    const tb = toolbarRef.current, svg = svgRef.current;
    if (!tb || !svg) return INSET.top;
    return Math.round(tb.getBoundingClientRect().bottom - svg.getBoundingClientRect().top) + 8;
  };
  const computeDefaultTransform = () =>
    d3.zoomIdentity.translate(svgRef.current.clientWidth / 2, topInset() + DEFAULT_VIEW.gap).scale(DEFAULT_VIEW.k);

  // Every programmatic move goes through the same bounds as user panning.
  const clampView = (t) => {
    const z = zoomRef.current;
    const { clientWidth: w, clientHeight: h } = svgRef.current;
    return constrainTo(t, z.translateExtent(), w, h, z.scaleExtent(), topInset());
  };
  const animateTo = (t) =>
    d3.select(svgRef.current).transition().duration(motionDuration()).ease(MOTION.ease)
      .call(zoomRef.current.transform, clampView(t));

  // Pan/zoom bounds from the actual rendered extent of the visible cards.
  const applyBoundsRef = useRef(null);
  applyBoundsRef.current = () => {
    const z = zoomRef.current;
    if (!z || !root || root.x === undefined) return;
    const nodes = root.descendants();
    const ext = [
      [d3.min(nodes, (n) => n.x) - cardW / 2 - BOUNDS_PAD, d3.min(nodes, (n) => n.y) - BOUNDS_PAD],
      [d3.max(nodes, (n) => n.x) + cardW / 2 + BOUNDS_PAD, d3.max(nodes, (n) => n.y) + cardH + BOUNDS_PAD],
    ];
    const { clientWidth: w, clientHeight: h } = svgRef.current;
    const fitK = Math.min(
      (w - INSET.left - INSET.right) / (ext[1][0] - ext[0][0]),
      (h - topInset() - INSET.bottom) / (ext[1][1] - ext[0][1]),
    );
    // Zoom out far enough to see the whole (visible) tree, but never below that, and never below
    // SCALE_FLOOR: fully expanded the tree is ~40x wider than tall, and fitting all of it would be
    // an unreadable strip with mostly empty screen above and below.
    z.translateExtent(ext).scaleExtent([Math.max(SCALE_FLOOR, Math.min(fitK, SCALE_MIN)), SCALE_MAX]);
    // Collapsing can leave the current view over now-empty space: glide back inside the bounds.
    const svg = svgRef.current;
    const cur = d3.zoomTransform(svg);
    const ok = clampView(cur);
    if (Math.abs(ok.x - cur.x) > 0.5 || Math.abs(ok.y - cur.y) > 0.5 || Math.abs(ok.k - cur.k) > 1e-3) animateTo(ok);
  };

  // Zoom/pan setup. useLayoutEffect runs before the browser paints, so the default transform is
  // applied once, before the first frame (no visible jump); the grow-in draw effect runs after it.
  useLayoutEffect(() => {
    const svg = d3.select(svgRef.current);
    const zoom = d3.zoom().scaleExtent([SCALE_MIN, SCALE_MAX])
      .constrain((t, _extent, translateExtent) =>
        constrainTo(t, translateExtent, svgRef.current.clientWidth, svgRef.current.clientHeight, zoom.scaleExtent(), topInset()))
      .on('zoom', (e) => {
        d3.select(gRef.current).attr('transform', e.transform);
      });
    zoomRef.current = zoom;
    defaultTransformRef.current = computeDefaultTransform();
    svg.call(zoom).on('dblclick.zoom', null);
    svg.call(zoom.transform, defaultTransformRef.current);
    const onResize = () => { defaultTransformRef.current = computeDefaultTransform(); applyBoundsRef.current(); };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // Which toolbar mode matches the current expand/collapse state?
  const deriveState = () => {
    let anyCollapsed = false;
    let gen2 = true;
    root.each((n) => {
      if (n._children) anyCollapsed = true;
      if (n.depth < 2 && n._children) gen2 = false;
      if (n.depth >= 2 && n.children) gen2 = false;
    });
    if (!anyCollapsed) return 'all';
    return gen2 ? 'gen2' : null;
  };

  // D3 data-join render: nodes and links fade + slide between positions.
  const draw = () => {
    if (!root || !gRef.current) return;
    layout(root);
    const nodes = root.descendants();
    const links = root.links();
    const ids = new Set(nodes.map((n) => n.data.id));
    const prev = prevIdsRef.current;
    const first = prev.size === 0;
    const hl = hlRef.current;
    const D = motionDuration();
    const E = MOTION.ease;
    const delay = (n) => (first && D ? Math.min(n.depth, MOTION.staggerMaxDepth) * MOTION.stagger : 0);

    // Where a new element grows from: nearest ancestor that was visible before (else the root).
    const origin = (n) => {
      let a = n.parent;
      while (a && !prev.has(a.data.id)) a = a.parent;
      return a ? { x: a.x0, y: a.y0 } : { x: root.x, y: root.y };
    };
    // Where a removed element shrinks to: nearest ancestor still visible.
    const target = (n) => {
      let a = n.parent;
      while (a && !ids.has(a.data.id)) a = a.parent;
      return a || root;
    };

    const g = d3.select(gRef.current);

    // ----- links -----
    const lsel = g.select('g.links').selectAll('path.link').data(links, (d) => d.target.data.id);
    const linkPath = (s, t) => elbow(s, t, cardH);
    lsel.exit().transition().duration(D).ease(E).attr('opacity', 0)
      .attr('d', (d) => { const a = target(d.target); return linkPath(a, a); }).remove();
    const lenter = lsel.enter().append('path').attr('opacity', 0)
      .attr('d', (d) => { const o = origin(d.target); return linkPath(o, o); });
    const lmerge = lenter.merge(lsel)
      .attr('class', (d) => 'link' + (hl.has(d.target.data.id) && hl.has(d.source.data.id) ? ' hl' : ''));
    // Elbows from one parent share their top segment: draw the highlighted path above its siblings.
    lmerge.filter('.hl').raise();
    lmerge.transition().duration(D).ease(E).delay((d) => delay(d.target))
      .attr('opacity', 1).attr('d', (d) => linkPath(d.source, d.target));

    // ----- nodes -----
    const nsel = g.select('g.nodes').selectAll('g.node').data(nodes, (d) => d.data.id);
    nsel.exit().transition().duration(D).ease(E).attr('opacity', 0)
      .attr('transform', (d) => { const a = target(d); return `translate(${a.x},${a.y})`; }).remove();
    // class set on enter (not only on merge) so card text is styled before renderCard measures it
    const nenter = nsel.enter().append('g').attr('class', 'node').attr('opacity', 0)
      .attr('transform', (d) => { const o = origin(d); return `translate(${o.x},${o.y})`; })
      .on('click', (e, d) => {
        e.stopPropagation(); // a node click only toggles; never reaches svg/zoom handlers
        if (!(d.children || d._children)) return;
        if (d.children) { d._children = d.children; d.children = null; }
        else { d.children = d._children; d._children = null; }
        drawRef.current();
      });
    // Card contents in desktop units, centered on the node origin, scaled as one unit on mobile.
    const body = nenter.append('g').attr('class', 'card-body')
      .attr('transform', `scale(${S}) translate(${-CARD.w / 2},0)`);
    body.each(function (d) { renderCard(d3.select(this), d); });

    const nmerge = nenter.merge(nsel);
    nmerge.attr('class', (d) => 'node' + (hl.has(d.data.id) ? ' hl' : '') + (d._children ? ' collapsed' : ''));
    nmerge.select('g.count').style('display', (d) => (d._children ? null : 'none'))
      .select('text').text((d) => (d._children ? `+${d._children.length}` : ''));
    nmerge.transition().duration(D).ease(E).delay(delay)
      .attr('opacity', 1).attr('transform', (d) => `translate(${d.x},${d.y})`);

    // Remember positions for the next transition, and keep panning inside the content bounds.
    nodes.forEach((n) => { n.x0 = n.x; n.y0 = n.y; });
    prevIdsRef.current = ids;
    applyBoundsRef.current();
    setTreeState(deriveState());
  };
  drawRef.current = draw;

  // Initial render (animates in from the root outward).
  useEffect(() => { drawRef.current(); }, [root]);

  const expandAll = () => {
    root.each((n) => { if (n._children) { n.children = n._children; n._children = null; } });
    draw();
  };

  // Show generations 0-2 only: nodes at depth 2 are visible but their children are hidden.
  const collapseToGen2 = () => {
    root.each((n) => {
      if (n.depth < 2 && n._children) { n.children = n._children; n._children = null; }
      else if (n.depth >= 2 && n.children) { n._children = n.children; n.children = null; }
    });
    hlRef.current = new Set();
    draw();
  };

  // Both buttons return to the stored default view; expand/collapse state is untouched.
  const goToDefaultView = () => animateTo(defaultTransformRef.current);
  const resetView = goToDefaultView;
  const centerOnRoot = goToDefaultView;

  const generations = useMemo(() => {
    if (!root) return [];
    const max = Math.min(d3.max(root.descendants().concat(allHidden(root)), (n) => n.data.generation) ?? 0, GEN_COLORS.length - 1);
    return d3.range(0, max + 1);
  }, [root]);

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (q.length < 2 || !root) return [];
    return root.descendants().concat(allHidden(root)).filter((n, i, a) => a.indexOf(n) === i)
      .filter((n) => n.data.name.toLowerCase().includes(q) || (n.data.spouse || '').toLowerCase().includes(q))
      .slice(0, 30);
  }, [query, root]);

  const jumpTo = (n) => {
    // expand path to root, highlight it, then glide to the person
    const path = [];
    for (let a = n; a; a = a.parent) path.push(a);
    path.forEach((a) => { if (a._children) { a.children = a._children; a._children = null; } });
    hlRef.current = new Set(path.map((a) => a.data.id));
    setQuery('');
    draw(); // runs layout synchronously, so n.x / n.y are current
    const { clientWidth: w, clientHeight: h } = svgRef.current;
    animateTo(d3.zoomIdentity.translate(w / 2 - n.x, h / 2 - (n.y + cardH / 2)).scale(1));
  };

  if (!root) return <p className="page muted">No family data yet.</p>;

  return (
    <div className="tree-wrap">
      <div className="tree-search">
        <div className="tree-toolbar" ref={toolbarRef}>
          <input
            placeholder="Search a name…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <button
            className="btn secondary small tree-menu-btn"
            onClick={() => setMenuOpen((o) => !o)}
            aria-expanded={menuOpen}
            aria-haspopup="true"
            aria-label="Tree actions"
          >
            {menuOpen ? <X size={18} aria-hidden="true" /> : <Menu size={18} aria-hidden="true" />}
          </button>
          <div className={`tree-buttons${menuOpen ? ' open' : ''}`}>
            <button className="btn secondary small" aria-pressed={treeState === 'all'} onClick={() => runAction(expandAll)}>
              <ChevronsUpDown size={18} aria-hidden="true" />Expand all
            </button>
            <button className="btn secondary small" aria-pressed={treeState === 'gen2'} onClick={() => runAction(collapseToGen2)}>
              <ChevronsDownUp size={18} aria-hidden="true" />Collapse to Gen 2
            </button>
            <button className="btn secondary small" onClick={() => runAction(resetView)}><RotateCcw size={18} aria-hidden="true" />Reset view</button>
            <button className="btn secondary small" onClick={() => runAction(centerOnRoot)}><LocateFixed size={18} aria-hidden="true" />Center</button>
          </div>
        </div>
        {matches.length > 0 && (
          <div className="tree-results">
            {matches.map((n) => (
              <button key={n.data.id} onClick={() => jumpTo(n)}>
                {n.data.name}
                {n.data.spouse && <span className="muted"> · {n.data.spouse}</span>}
              </button>
            ))}
          </div>
        )}
      </div>
      <svg ref={svgRef} className="tree-svg">
        <defs>
          <clipPath id="avatar-clip" clipPathUnits="objectBoundingBox"><circle cx=".5" cy=".5" r=".5" /></clipPath>
        </defs>
        <g ref={gRef}>
          <g className="links" />
          <g className="nodes" />
        </g>
      </svg>
      <div className="tree-legend">
        <button className="btn secondary small" onClick={() => setLegendOpen((o) => !o)} aria-expanded={legendOpen}>
          {legendOpen ? <X size={18} aria-hidden="true" /> : <List size={18} aria-hidden="true" />}
          Legend
        </button>
        {legendOpen && (
          <ul>
            {generations.map((g) => (
              <li key={g}><span className="swatch" style={{ background: genColor(g) }} />{genLabel(g)}</li>
            ))}
            <li className="legend-note"><span className="badge-sample" aria-hidden="true">1</span>Badge number = birth order (1 = eldest), not a color key</li>
          </ul>
        )}
      </div>
      <div className="tree-hint">Drag to pan · pinch to zoom · tap a person to expand/collapse</div>
    </div>
  );
}

// Draw one person card (static content: name, spouse, badge) into `body`, in CARD units.
// Runs once when the node enters; only the collapsed "+N" pill and highlight change later.
function renderCard(body, d) {
  const g = d.data.generation;
  const photo = photoFor(d.data.name);
  const cx = CARD.w / 2;
  const maxTextW = CARD.w - CARD.padX * 2;

  body.append('rect').attr('class', 'card')
    .attr('width', CARD.w).attr('height', CARD.h).attr('rx', CARD.rx)
    .style('fill', genColor(g));

  if (photo) {
    body.append('image').attr('class', 'avatar')
      .attr('x', cx - CARD.photoR).attr('y', CARD.badgeCy - CARD.photoR)
      .attr('width', CARD.photoR * 2).attr('height', CARD.photoR * 2)
      .attr('preserveAspectRatio', 'xMidYMid slice').attr('clip-path', 'url(#avatar-clip)')
      .attr('href', photo);
    body.append('circle').attr('class', 'avatar-ring').attr('cx', cx).attr('cy', CARD.badgeCy).attr('r', CARD.photoR);
  } else {
    body.append('circle').attr('class', 'badge').attr('cx', cx).attr('cy', CARD.badgeCy).attr('r', CARD.badgeR);
    body.append('text').attr('class', 'badge-num').attr('x', cx).attr('y', CARD.badgeCy + 3.5)
      .style('fill', genBadge(g)).text(d.data.birthOrder ?? '');
  }

  // Text block (wrapped name + optional spouse line), vertically centered in the area under the badge.
  const lines = wrapLines(d.data.name, NAME_MAX_CHARS, NAME_MAX_LINES);
  const spouse = d.data.spouse ? truncate(`& ${d.data.spouse.replace(/\s+/g, ' ').trim()}`, SPOUSE_MAX_CHARS) : '';
  const blockH = lines.length * CARD.nameLH + (spouse ? CARD.spouseGap + CARD.spouseLH : 0);
  const top = CARD.textTop + (CARD.textBottom - CARD.textTop - blockH) / 2;

  const name = body.append('text').attr('class', 'name').style('fill', genOn(g));
  lines.forEach((l, i) => {
    name.append('tspan').attr('x', cx).attr('y', top + i * CARD.nameLH + CARD.nameAscent).text(l);
  });
  if (spouse) {
    body.append('text').attr('class', 'spouse').style('fill', genOn(g))
      .attr('x', cx).attr('y', top + lines.length * CARD.nameLH + CARD.spouseGap + CARD.spouseAscent)
      .text(spouse);
  }
  // Safety net: char limits keep text inside the card for real names, but if an unusually wide line
  // still measures past the inset (font fallback, all-caps W/M runs), squeeze it rather than spill.
  body.selectAll('tspan, text.spouse').each(function () {
    try {
      if (this.getComputedTextLength() > maxTextW) {
        d3.select(this).attr('textLength', maxTextW).attr('lengthAdjust', 'spacingAndGlyphs');
      }
    } catch { /* not measurable yet (detached); char limits still apply */ }
  });

  // "+N" collapsed-children pill, top-right corner (shown/hidden on every draw).
  const count = body.append('g').attr('class', 'count').attr('transform', `translate(${CARD.w - 22},${CARD.badgeCy})`);
  count.append('rect').attr('x', -15).attr('y', -9).attr('width', 30).attr('height', 18).attr('rx', 9);
  count.append('text').attr('y', 3.5);
}

// Collect nodes hidden inside collapsed branches so search can find them.
function allHidden(root) {
  const out = [];
  (function walk(n) {
    for (const c of n.children || n._children || []) { out.push(c); walk(c); }
  })(root);
  return out;
}
