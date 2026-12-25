/* Commit Pulse · Usage Governor — live commit dashboard.
 *
 * Everything here renders from /api/snapshot and /api/events. Untrusted strings
 * (subjects, bodies, paths, names) only ever reach the DOM through textContent or
 * setAttribute: this file never assigns innerHTML.
 */
(() => {
  'use strict';

  // ── Theme first, before first paint ────────────────────────────────────────
  const root = document.documentElement;
  const THEME_KEY = 'commit-pulse:theme';
  const readTheme = () => {
    try { return localStorage.getItem(THEME_KEY); } catch { return null; }
  };
  root.dataset.theme = readTheme() === 'light' ? 'light' : 'dark';

  // ── Constants ──────────────────────────────────────────────────────────────
  const API = '/api';
  const EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';
  const SPRING = (window.CSS && CSS.supports && CSS.supports('animation-timing-function', 'linear(0, 1)'))
    ? 'linear(0, 0.013 0.6%, 0.05 1.2%, 0.188 2.5%, 0.395 4%, 0.698 6.3%, 0.903 8.6%, 0.99 10.4%, 1.042 12.4%, 1.066 14.6%, 1.067 17.1%, 1.044 21%, 1.013 26.4%, 0.998 32.5%, 0.996 40.4%, 1)'
    : EASE;
  const SCROLL_PILL_AT = 280;
  const PAGE = 120;
  const STAGGER_CAP = 14;
  const HIDDEN_PAUSE_MS = 60000;
  const NSVG = 'http://www.w3.org/2000/svg';

  const STATUSES = ['manual', 'ungoverned_agent', 'not_recorded'];
  const HARNESS = {
    codex: { label: 'Codex', glyph: 'diamond' },
    antigravity: { label: 'Antigravity', glyph: 'triangle' },
    claude: { label: 'Claude', glyph: 'circle' },
    cursor: { label: 'Cursor', glyph: 'square' },
    other: { label: 'Other agent', glyph: 'hex' },
    manual: { label: 'Owner / Manual', glyph: 'person' },
    ungoverned_agent: { label: 'Ungoverned Agent', glyph: 'alert' },
    not_recorded: { label: 'Not recorded', glyph: 'dashed' },
  };
  // Order keeps the two cool hues (cobalt, violet) apart in stacked bars.
  const ORDER = ['codex', 'antigravity', 'claude', 'cursor', 'other', 'manual', 'ungoverned_agent', 'not_recorded'];
  const STATUS_FILTERS = [
    { key: 'all', label: 'All' },
    { key: 'governed', label: 'Governed' },
    { key: 'manual', label: 'Owner / Manual' },
    { key: 'ungoverned_agent', label: 'Ungoverned', optional: true },
    { key: 'not_recorded', label: 'Not Recorded' },
  ];
  const STATUS_LABELS = Object.fromEntries(STATUS_FILTERS.map((f) => [f.key, f.label]));
  const VALID_STATUSES = new Set(STATUS_FILTERS.map((f) => f.key));
  const VALID_HARNESSES = new Set(ORDER.filter((k) => !STATUSES.includes(k)));
  const RANGE_FILTERS = [
    { key: '1h', label: '1h', ms: 3600e3 },
    { key: '24h', label: '24h', ms: 86400e3 },
    { key: '7d', label: '7d', ms: 7 * 86400e3 },
    { key: '30d', label: '30d', ms: 30 * 86400e3 },
    { key: 'all', label: 'All', ms: null },
    { key: 'custom', label: 'Custom', ms: null },
  ];
  const RANGE_KEYS = new Set(RANGE_FILTERS.map((r) => r.key));
  const TYPE_FILTERS = [
    { key: 'all', label: 'All types' },
    { key: 'pr', label: 'Pull requests' },
    { key: 'merge', label: 'Merge commits' },
    { key: 'override', label: 'Model overrides' },
    { key: 'offloaded', label: 'Auto-offloaded' },
    { key: 'multi_model', label: 'Multi-model' },
    { key: 'main', label: 'Main branch' },
    { key: 'branch', label: 'Feature branches' },
    { key: 'feat', label: 'Features' },
    { key: 'fix', label: 'Fixes' },
  ];
  const TYPE_KEYS = new Set(TYPE_FILTERS.map((t) => t.key));
  const TYPE_LABELS = Object.fromEntries(TYPE_FILTERS.map((t) => [t.key, t.label]));
  const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
  const GROUPS = [
    { key: 'now', label: 'Just now' },
    { key: 'today', label: 'Today' },
    { key: 'yesterday', label: 'Yesterday' },
    { key: 'earlier', label: 'Earlier' },
  ];

  // ── State ──────────────────────────────────────────────────────────────────
  const S = {
    tracking: null,
    generatedAt: null,
    lastPublishedAt: null,
    hubStale: false,
    revision: 0,
    hosts: [],
    stats: null,
    swarmActivity: null,
    projects: new Map(),
    commits: new Map(),
    filters: {
      q: '', harness: new Set(), host: new Set(), status: 'all', project: null,
      range: 'all', from: '', to: '', author: '', type: 'all', model: '',
    },
    facetsOpen: false,
    urlPendingReconcile: false,
    detail: new Map(),
    cards: new Map(),
    pcards: new Map(),
    groupEls: new Map(),
    limit: PAGE,
    unseen: 0,
    hiddenArrivals: 0,
    loaded: false,
    hosted: false,
    publicView: false,
    es: null,
    backoff: 1000,
    retryTimer: 0,
    pauseTimer: 0,
    paused: false,
    lastBeat: 0,
    connectedOnce: false,
    groupSig: '',
    stopwatch: null,
    scorecard: null,
  };
  let $ = {};
  let sparkSeq = 0;
  let drawerSeq = 0;

  const reduced = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const animOK = () => !reduced() && !document.hidden && typeof Element.prototype.animate === 'function';

  // ── DOM helpers (safe by construction) ─────────────────────────────────────
  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    setProps(el, props);
    appendKids(el, kids);
    return el;
  }
  function s(tag, props, ...kids) {
    const el = document.createElementNS(NSVG, tag);
    setProps(el, props);
    appendKids(el, kids);
    return el;
  }
  function setProps(el, props) {
    if (!props) return;
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.setAttribute('class', v);
      else if (k === 'text') el.textContent = String(v);
      else if (k === 'dataset') { for (const [dk, dv] of Object.entries(v)) if (dv != null) el.dataset[dk] = String(dv); }
      else if (k === 'style') { for (const [sk, sv] of Object.entries(v)) el.style.setProperty(sk, String(sv)); }
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : String(v));
    }
  }
  function appendKids(el, kids) {
    for (const kid of kids.flat(Infinity)) {
      if (kid == null || kid === false || kid === '') continue;
      el.append(kid instanceof Node ? kid : String(kid));
    }
  }

  const GLYPHS = {
    diamond: { d: 'M8 1.6 14.4 8 8 14.4 1.6 8Z' },
    circle: { d: 'M8 2.2a5.8 5.8 0 1 1 0 11.6 5.8 5.8 0 0 1 0-11.6Z' },
    triangle: { d: 'M8 1.8 14.6 13.8H1.4Z' },
    square: { d: 'M2.6 2.6h10.8v10.8H2.6Z' },
    hex: { d: 'M8 1.6 13.6 4.8v6.4L8 14.4 2.4 11.2V4.8Z' },
    person: { d: 'M8 1.8a3 3 0 1 1 0 6 3 3 0 0 1 0-6ZM2.4 14.4c.4-3.2 2.7-5 5.6-5s5.2 1.8 5.6 5Z' },
    alert: { d: 'M8 1.8 14.6 13.8H1.4ZM8 6v3.6M8 11.2v.4', stroke: true },
    dashed: { d: 'M8 2.2a5.8 5.8 0 1 1 0 11.6 5.8 5.8 0 0 1 0-11.6Z', stroke: true, dash: '2.2 2' },
  };
  function glyph(name, cls = 'glyph') {
    const g = GLYPHS[name] || GLYPHS.hex;
    return s('svg', { class: cls, viewBox: '0 0 16 16', 'aria-hidden': 'true' },
      s('path', g.stroke
        ? { d: g.d, fill: 'none', stroke: 'currentColor', 'stroke-width': '1.7', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'stroke-dasharray': g.dash || null }
        : { d: g.d, fill: 'currentColor' }));
  }
  const ICONS = {
    server: 'M4 4h16v6H4zM4 14h16v6H4zM8 7h.01M8 17h.01',
    branch: 'M6 3v12M18 9a3 3 0 1 0 0-.01M6 21a3 3 0 1 0 0-.01M18 9c0 6-12 3-12 9',
    folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z',
    chevron: 'm6 9 6 6 6-6',
    x: 'M6 6l12 12M18 6 6 18',
    compass: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18ZM15.5 8.5l-2 5-5 2 2-5Z',
    info: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18ZM12 11v5M12 8h.01',
    clock: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18ZM12 7v5l3 2',
    offload: 'M4 12h12M12 6l6 6-6 6M20 4v16',
  };
  function icon(name, size = 14) {
    return s('svg', { viewBox: '0 0 24 24', width: size, height: size, 'aria-hidden': 'true' },
      s('path', { d: ICONS[name], fill: 'none', stroke: 'currentColor', 'stroke-width': '1.8', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
  }

  // ── Formatting ─────────────────────────────────────────────────────────────
  const nf = new Intl.NumberFormat();
  const fmtInt = (n) => nf.format(Math.round(Number(n) || 0));
  const pct = (a, b) => (b > 0 ? Math.round((a / b) * 100) : 0);
  const ts = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? t : 0; };
  function rel(iso) {
    const t = ts(iso);
    if (!t) return '—';
    const sec = Math.round((Date.now() - t) / 1000);
    if (sec < 45) return 'just now';
    const m = Math.round(sec / 60);
    if (m < 60) return `${m}m ago`;
    const hr = Math.round(m / 60);
    if (hr < 24) return `${hr}h ago`;
    const d = Math.round(hr / 24);
    if (d < 7) return `${d}d ago`;
    return new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }
  const clockOf = (iso) => new Date(ts(iso)).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  const dayOf = (iso) => new Date(ts(iso)).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const fullDate = (iso) => (ts(iso) ? new Date(ts(iso)).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '—');
  const startOfDay = (t) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
  function parseLocalDate(str, endOfDay = false) {
    const m = DATE_RE.exec(String(str || '').trim());
    if (!m) return null;
    const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
    const dt = endOfDay ? new Date(y, mo - 1, d, 23, 59, 59, 999) : new Date(y, mo - 1, d, 0, 0, 0, 0);
    if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null;
    return dt.getTime();
  }
  function formatLocalDate(ms) {
    const d = new Date(ms);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  function groupOf(iso, now = Date.now()) {
    const t = ts(iso);
    if (now - t < 10 * 60e3) return 'now';
    const d0 = startOfDay(now);
    if (t >= d0) return 'today';
    if (t >= d0 - 86400e3) return 'yesterday';
    return 'earlier';
  }
  function fmtMs(ms) {
    const v = Number(ms);
    if (!Number.isFinite(v)) return null;
    return v >= 1000 ? `${(v / 1000).toFixed(2)} s` : `${Math.round(v)} ms`;
  }
  function fmtUsd(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return null;
    return `$${n < 0.01 ? n.toFixed(4) : n.toFixed(3)}`;
  }
  function confPct(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return null;
    return Math.max(0, Math.min(100, Math.round(n <= 1 ? n * 100 : n)));
  }
  const has = (v) => v != null && v !== '' && v !== false;

  // ── Domain helpers ─────────────────────────────────────────────────────────
  const keyOf = (c) => `${c.projectKey}:${c.sha}`;
  function normHarness(raw) {
    const k = String(raw || '').toLowerCase();
    if (!k) return 'other';
    if (STATUSES.includes(k) || k in HARNESS) return k;
    if (k.includes('codex') || k.includes('gpt') || k.includes('openai')) return 'codex';
    if (k.includes('claude') || k.includes('anthropic') || k.includes('opus') || k.includes('sonnet') || k.includes('haiku')) return 'claude';
    if (k.startsWith('cursor')) return 'cursor';
    if (k.includes('antigravity') || k.includes('gemini')) return 'antigravity';
    if (k.includes('cursor')) return 'cursor';
    return 'other';
  }
  function classKey(c) {
    const p = c.provenance || {};
    if (STATUSES.includes(p.status)) return p.status;
    if (p.status === 'governed') return normHarness(p.harness || p.harnessLabel || p.model);
    return 'not_recorded';
  }
  const isHarnessKey = (k) => !STATUSES.includes(k);
  function provenanceHarness(p) {
    if (p.status === 'governed' || (p.status === 'ungoverned_agent' && p.harness)) {
      return normHarness(p.harness || p.harnessLabel || p.model);
    }
    return null;
  }
  const provenancesOf = (c) => c.provenance?.contributors ?? [c.provenance || {}];
  const labelFor = (k, fallback) => (k === 'other' && fallback) ? fallback : (HARNESS[k] ? HARNESS[k].label : (fallback || k));
  const projectName = (p) => (p && (p.displayName || p.name || p.key)) || 'Unknown project';
  const hostLabel = (id) => id === 'github' ? 'GitHub' :
    S.publicView ? (S.hosts.find((host) => host.id === id)?.label || id) : id;
  const hostsOf = (c) => {
    const set = new Set();
    if (c.originHost) set.add(c.originHost);
    for (const x of c.sourceHosts || []) if (x) set.add(x);
    return set;
  };

  function commitModels(c) {
    const out = new Set();
    for (const p of provenancesOf(c)) {
      const m = p?.model || p?.modelId;
      if (typeof m === 'string' && m.trim()) out.add(m.trim());
    }
    if (!out.size) {
      const m = c.provenance?.model || c.provenance?.modelId;
      if (typeof m === 'string' && m.trim()) out.add(m.trim());
    }
    return [...out];
  }

  function rangeBounds(now = Date.now()) {
    const r = S.filters.range;
    if (r === '1h') return { start: now - 3600e3, end: null };
    if (r === '24h') return { start: now - 86400e3, end: null };
    if (r === '7d') return { start: now - 7 * 86400e3, end: null };
    if (r === '30d') return { start: now - 30 * 86400e3, end: null };
    if (r === 'custom') {
      return {
        start: parseLocalDate(S.filters.from, false),
        end: parseLocalDate(S.filters.to, true),
      };
    }
    return { start: null, end: null };
  }

  function matchesRange(c, now = Date.now()) {
    const { start, end } = rangeBounds(now);
    if (start == null && end == null) return true;
    const t = ts(c.committedAt);
    if (!t) return false;
    if (start != null && t < start) return false;
    if (end != null && t > end) return false;
    return true;
  }

  function matchesType(c, type) {
    if (!type || type === 'all') return true;
    const p = c.provenance || {};
    const subj = String(c.subject || '').trim().toLowerCase();
    switch (type) {
      case 'pr': return c.prNumber != null || p.matchSource === 'pr_merge_rollup';
      case 'merge': return c.isMerge === true;
      case 'override': return p.overrideUsed === true || provenancesOf(c).some((x) => x.overrideUsed === true);
      case 'offloaded': return p.autoOffloaded === true || provenancesOf(c).some((x) => x.autoOffloaded === true);
      case 'multi_model': return (Array.isArray(p.contributors) && p.contributors.length > 1) || p.mergedPr?.multiModel === true;
      case 'main': return c.isMain === true;
      case 'branch': return !c.isMain;
      case 'feat': return subj.startsWith('feat') || subj.startsWith('add ');
      case 'fix': return subj.startsWith('fix') || subj.startsWith('harden ');
      default: return true;
    }
  }

  function customRangeText() {
    const { from, to } = S.filters;
    if (from && to) return `${from} – ${to}`;
    if (from) return `From ${from}`;
    if (to) return `Until ${to}`;
    return 'Custom';
  }

  const hasFacetFilter = () => !!(
    S.filters.q || S.filters.harness.size || S.filters.host.size ||
    S.filters.status !== 'all' || S.filters.project ||
    S.filters.author || S.filters.type !== 'all' || S.filters.model
  );
  const hasNonProjectFacetFilter = () => !!(
    S.filters.q || S.filters.harness.size || S.filters.host.size ||
    S.filters.status !== 'all' ||
    S.filters.author || S.filters.type !== 'all' || S.filters.model
  );
  const anyFilter = () => hasFacetFilter() || S.filters.range !== 'all';
  const activeFacetCount = () =>
    Number(Boolean(S.filters.project)) +
    Number(Boolean(S.filters.author)) +
    Number(S.filters.type !== 'all') +
    Number(Boolean(S.filters.model));

  function computeStatsFor(list, now = Date.now()) {
    const st = {
      totalCommitsLoaded: list.length,
      commits1h: 0, commits24h: 0, commits7d: 0, commits30d: 0,
      activeProjects: 0, activeProjects24h: 0,
      governedCount: 0, manualCount: 0, ungovernedAgentCount: 0, notRecordedCount: 0,
      offloadedCount: 0, overrideCount: 0,
      harnessBreakdown: [],
    };
    const allProjects = new Set();
    const active24h = new Set();
    const mix = new Map();
    const pairedHosts = new Set(S.hosts.filter((x) => x.id !== 'local' && x.id !== 'primary')
      .flatMap((x) => [x.id, x.label]).filter(Boolean));
    for (const c of list) {
      if (c.projectKey) allProjects.add(c.projectKey);
      const t = ts(c.committedAt);
      if (t) {
        const age = now - t;
        if (age <= 3600e3) st.commits1h++;
        if (age <= 86400e3) { st.commits24h++; if (c.projectKey) active24h.add(c.projectKey); }
        if (age <= 7 * 86400e3) st.commits7d++;
        if (age <= 30 * 86400e3) st.commits30d++;
      }
      const k = classKey(c);
      if (k === 'manual') st.manualCount++;
      else if (k === 'ungoverned_agent') st.ungovernedAgentCount++;
      else if (k === 'not_recorded') st.notRecordedCount++;
      else st.governedCount++;
      const governed = provenancesOf(c).filter((p) => p.status === 'governed');
      if (governed.some((p) => p.autoOffloaded === true || p.placement === 'paired' ||
        (!c.provenance?.mergedPr && (c.originHost === 'paired' || pairedHosts.has(c.originHost))))) {
        st.offloadedCount++;
      }
      if (governed.some((p) => p.overrideUsed === true)) st.overrideCount++;
      mix.set(k, (mix.get(k) || 0) + 1);
    }
    st.activeProjects = allProjects.size;
    st.activeProjects24h = active24h.size;
    st.harnessBreakdown = [...mix].map(([key, count]) => ({ key, label: labelFor(key), count }));
    return st;
  }
  const computeStats = () => computeStatsFor([...S.commits.values()]);
  const stats = () => S.stats || computeStats();

  // ── Tooltip ────────────────────────────────────────────────────────────────
  let tipTarget = null;
  function showTip(el) {
    const text = el.dataset.tip;
    if (!text) return;
    tipTarget = el;
    $.tip.textContent = text;
    $.tip.hidden = false;
    const r = el.getBoundingClientRect();
    const tr = $.tip.getBoundingClientRect();
    let x = r.left + r.width / 2 - tr.width / 2;
    let y = r.top - tr.height - 8;
    if (y < 8) y = r.bottom + 8;
    x = Math.max(8, Math.min(x, window.innerWidth - tr.width - 8));
    $.tip.style.left = `${Math.round(x)}px`;
    $.tip.style.top = `${Math.round(y)}px`;
  }
  function hideTip() { tipTarget = null; $.tip.hidden = true; }
  function wireTips() {
    document.addEventListener('pointerover', (e) => {
      const el = e.target instanceof Element ? e.target.closest('[data-tip]') : null;
      if (el && el !== tipTarget) showTip(el);
      else if (!el && tipTarget) hideTip();
    });
    document.addEventListener('focusin', (e) => {
      const el = e.target instanceof Element ? e.target.closest('[data-tip]') : null;
      if (el) showTip(el); else hideTip();
    });
    document.addEventListener('focusout', hideTip);
    window.addEventListener('scroll', hideTip, { passive: true });
  }

  function toast(msg, kind = 'info') {
    const t = h('div', { class: `toast${kind === 'error' ? ' is-error' : ''}`, role: kind === 'error' ? 'alert' : 'status', text: msg });
    $.toasts.append(t);
    setTimeout(() => { t.classList.add('is-out'); setTimeout(() => t.remove(), 320); }, 3600);
  }

  // ── Odometer numbers ───────────────────────────────────────────────────────
  function odo(el, value, fmt = fmtInt) {
    const str = fmt(value);
    el.setAttribute('aria-label', str);
    if (el.dataset.v === str) return;
    const prev = el.dataset.v;
    el.dataset.v = str;
    const shape = str.replace(/\d/g, '0');
    const animate = animOK();
    if (el.dataset.shape !== shape || !el.firstElementChild) {
      el.dataset.shape = shape;
      el.replaceChildren();
      el.classList.add('odo');
      const strips = [];
      [...str].forEach((ch, i) => {
        if (/\d/.test(ch)) {
          const strip = h('span', { class: 'odo-strip', style: { 'transition-delay': `${(str.length - i) * 35}ms` } },
            ...'0123456789'.split('').map((d) => h('span', { text: d })));
          strips.push([strip, Number(ch)]);
          el.append(h('span', { class: 'odo-d', 'aria-hidden': 'true' }, strip));
        } else {
          el.append(h('span', { class: 'odo-c', 'aria-hidden': 'true', text: ch }));
        }
      });
      if (animate && prev == null) {
        // First render rolls up from zero; later shape changes (9 → 10) snap.
        for (const [strip] of strips) setDigit(strip, 0, true);
        void el.offsetWidth;
        for (const [strip, d] of strips) setDigit(strip, d);
      } else {
        for (const [strip, d] of strips) setDigit(strip, d, true);
      }
      return;
    }
    const digits = [...str].filter((ch) => /\d/.test(ch)).map(Number);
    el.querySelectorAll('.odo-strip').forEach((strip, i) => setDigit(strip, digits[i], !animate));
  }
  function setDigit(strip, d, instant) {
    if (instant) strip.style.transition = 'none';
    strip.style.transform = `translateY(${-d * 10}%)`;
    if (instant) { void strip.offsetWidth; strip.style.transition = ''; }
  }

  // ── Header: live beacon & hosts ────────────────────────────────────────────
  const LIVE_LABEL = { connecting: 'Connecting', live: 'Live', reconnecting: 'Reconnecting', offline: 'Offline', paused: 'Paused' };
  function setLive(state, tip) {
    $.live.dataset.state = state;
    $.liveLabel.textContent = LIVE_LABEL[state];
    $.live.dataset.tip = tip || ({
      connecting: 'Opening the live event stream…',
      live: 'Streaming commits in real time',
      reconnecting: 'Stream interrupted. Reconnecting…',
      offline: 'Feed server unreachable. Retrying with backoff.',
      paused: 'Paused while this tab is in the background.',
    })[state];
  }

  function renderHosts() {
    const frag = [];
    for (const host of S.hosts) {
      const label = host.label || host.id || 'host';
      const slots = Number.isFinite(host.workerSlots?.active) ? host.workerSlots : null;
      const slotCount = slots && Number.isFinite(slots.limit) ? `${slots.active}/${slots.limit}` : slots?.active;
      const lines = [
        `${label} · ${host.online ? 'online' : 'offline'}`,
        host.lastSeenAt ? `Last seen ${rel(host.lastSeenAt)}` : null,
        slots ? `Worker slots ${slotCount} active${Number.isFinite(slots.remaining) ? ` · ${slots.remaining} free` : ''}` : null,
        [
          Number.isFinite(host.freeDiskGib) ? `Disk ${Math.round(host.freeDiskGib)} GiB free` : null,
          Number.isFinite(host.memoryFreePct) ? `Mem ${Math.round(host.memoryFreePct)}% free` : null,
          Number.isFinite(host.swapUsedGib) ? `Swap ${host.swapUsedGib.toFixed(1)} GiB` : null,
        ].filter(Boolean).join(' · ') || null,
        'Click to filter commits by this host',
      ].filter(Boolean);
      const filterKey = S.publicView ? host.id : label;
      const pressed = S.filters.host.has(filterKey);
      frag.push(h('button', {
        type: 'button',
        class: `host-pill${host.online ? ' is-online' : ''}${slots && slots.remaining === 0 ? ' is-full' : ''}`,
        'aria-pressed': String(pressed),
        dataset: { tip: lines.join('\n') },
        onclick: () => toggleSet(S.filters.host, filterKey),
      },
      h('span', { class: 'dot', 'aria-hidden': 'true' }),
      h('span', { text: label }),
      slots ? h('span', { class: 'slots' }, h('b', { text: String(slots.active) }),
        Number.isFinite(slots.limit) ? `/${slots.limit}` : null) : null));
    }
    $.hosts.replaceChildren(...frag);
  }

  // ── KPI strip ──────────────────────────────────────────────────────────────
  function renderFreshness() {
    const time = S.lastPublishedAt || S.generatedAt;
    $.freshness.hidden = !ts(time);
    if (!ts(time)) return;
    $.freshness.setAttribute('datetime', time);
    $.freshness.dataset.tip = new Date(time).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'long' });
    $.freshness.dataset.stale = String(S.hubStale);
    $.freshness.textContent = (S.hubStale ? 'Stale · synced ' : 'Synced ') + rel(time);
  }

  function renderKpis() {
    const all = [...S.commits.values()];
    const filteredMode = hasFacetFilter() || S.filters.range === 'custom';
    if (filteredMode) {
      const matched = all.filter((c) => matches(c));
      const fst = computeStatsFor(matched);
      const scopeLabel = hasFacetFilter() ? 'Filtered' : 'Custom';
      $.kpiCommitsScope.textContent = scopeLabel;
      $.kpiProjectsScope.textContent = scopeLabel;
      odo($.kpiCommits, fst.totalCommitsLoaded);
      const rangeNote = S.filters.range === 'custom' ? ` · ${customRangeText()}`
        : S.filters.range !== 'all' ? ` · ${S.filters.range}` : '';
      $.kpiCommitsFoot.replaceChildren(
        h('b', { text: fmtInt(fst.totalCommitsLoaded) }), ' of ',
        h('b', { text: fmtInt(all.length) }), ' loaded', rangeNote || null);

      odo($.kpiProjects, fst.activeProjects);
      $.kpiProjectsFoot.replaceChildren('of ', h('b', { text: fmtInt(S.projects.size) }), ' tracked projects');

      const base = S.tracking ? Math.max(0, fst.totalCommitsLoaded - (fst.notRecordedCount || 0)) : fst.totalCommitsLoaded;
      const gp = pct(fst.governedCount || 0, base);
      odo($.kpiGoverned, fst.governedCount || 0);
      $.kpiGovernedPct.textContent = base ? `${gp}%` : '';
      $.kpiGovernedMeter.style.width = `${gp}%`;
      $.kpiGovernedFoot.replaceChildren(
        'of matching commits · ',
        h('b', { text: fmtInt(fst.manualCount) }), ' manual');

      const op = pct(fst.offloadedCount || 0, fst.governedCount || 0);
      odo($.kpiOffloaded, fst.offloadedCount || 0);
      $.kpiOffloadedPct.textContent = fst.governedCount ? `${op}%` : '';
      $.kpiOffloadedMeter.style.width = `${op}%`;
      $.kpiOffloadedFoot.replaceChildren('of matching governed commits');

      renderHarnessBar(fst, { filteredOf: all.length });
      $.footTracking.textContent = S.tracking ? `Decision tracking since ${fullDate(S.tracking)}` : 'Decision tracking not started';
      $.footGenerated.textContent = S.generatedAt ? `Snapshot ${rel(S.generatedAt)}` : '';
      return;
    }

    const st = stats();
    const period = S.filters.range === 'all' ? '24h' : S.filters.range;
    const periodField = `commits${period}`;
    const periodCommits = S.filters.range === 'all' ? all : all.filter((c) => matchesRange(c));
    const metricStats = S.filters.range === 'all' ? st : computeStatsFor(periodCommits);
    const total = metricStats.totalCommitsLoaded || 0;

    $.kpiCommitsScope.textContent = period;
    $.kpiProjectsScope.textContent = period;

    const swarm = S.publicView && S.swarmActivity;
    const hasPrivate = swarm && (
      (swarm.privateCommits1h || 0) > 0 ||
      (swarm.privateCommits24h || 0) > 0 ||
      (swarm.privateCommits7d || 0) > 0 ||
      (swarm.privateCommits30d || 0) > 0
    );
    const swarmTotal = swarm && swarm[`totalCommits${period}`];
    if (hasPrivate && Number.isFinite(swarmTotal)) {
      const windowLabel = { active_15m: '<15m', active_1h: '<1h', active_6h: '<6h', active_24h: 'today' }[swarm.privateActivityWindow];
      const pubN = swarm[`publicCommits${period}`] || 0;
      const privN = swarm[`privateCommits${period}`] || 0;
      const secondary = period === '24h'
        ? `7d ${fmtInt(swarm.totalCommits7d)} total`
        : period === '1h'
          ? `24h ${fmtInt(swarm.totalCommits24h)} total`
          : period === '7d'
            ? `30d ${fmtInt(swarm.totalCommits30d ?? swarm.totalCommits7d)} total`
            : `7d ${fmtInt(swarm.totalCommits7d)} total`;
      odo($.kpiCommits, swarmTotal);
      $.kpiCommitsFoot.replaceChildren(
        h('div', { text: `${fmtInt(pubN)} public · ${fmtInt(privN)} private (local only)` }),
        h('div', { class: 'swarm-week' }, secondary,
          windowLabel ? h('span', { class: 'swarm-badge', text: `Private activity · ${windowLabel}` }) : null));
    } else {
      const periodCount = Number.isFinite(st[periodField]) ? st[periodField] : (metricStats[periodField] || 0);
      odo($.kpiCommits, periodCount);
      if (period === '24h') {
        $.kpiCommitsFoot.replaceChildren('7d ', h('b', { text: fmtInt(st.commits7d) }), ' · loaded ', h('b', { text: fmtInt(st.totalCommitsLoaded || 0) }));
      } else if (period === '1h') {
        $.kpiCommitsFoot.replaceChildren('24h ', h('b', { text: fmtInt(st.commits24h) }), ' · loaded ', h('b', { text: fmtInt(periodCommits.length) }));
      } else if (period === '7d') {
        $.kpiCommitsFoot.replaceChildren('30d ', h('b', { text: fmtInt(st.commits30d ?? st.commits7d) }), ' · loaded ', h('b', { text: fmtInt(periodCommits.length) }));
      } else {
        $.kpiCommitsFoot.replaceChildren('7d ', h('b', { text: fmtInt(st.commits7d) }), ' · loaded ', h('b', { text: fmtInt(periodCommits.length) }));
      }
    }

    let activeProjects = st.activeProjects24h || 0;
    if (S.filters.range !== 'all') {
      if (S.projects.size > 0) {
        activeProjects = [...S.projects.values()].filter((p) => {
          const n = Number.isFinite(p[periodField])
            ? p[periodField]
            : periodCommits.filter((c) => c.projectKey === p.key).length;
          return n > 0;
        }).length;
      } else {
        activeProjects = period === '24h' ? (st.activeProjects24h || 0) : metricStats.activeProjects;
      }
    }
    odo($.kpiProjects, activeProjects);
    $.kpiProjectsFoot.replaceChildren('of ', h('b', { text: fmtInt(S.projects.size) }), ' tracked projects');

    const base = S.tracking ? Math.max(0, total - (metricStats.notRecordedCount || 0)) : total;
    const gp = pct(metricStats.governedCount || 0, base);
    odo($.kpiGoverned, metricStats.governedCount || 0);
    $.kpiGovernedPct.textContent = base ? `${gp}%` : '';
    $.kpiGovernedMeter.style.width = `${gp}%`;
    $.kpiGovernedFoot.replaceChildren(
      S.filters.range !== 'all' ? `of ${period} loaded commits · ` : (S.tracking ? 'of post-tracking commits · ' : 'of loaded commits · '),
      h('b', { text: fmtInt(metricStats.manualCount) }), ' manual');

    const op = pct(metricStats.offloadedCount || 0, metricStats.governedCount || 0);
    odo($.kpiOffloaded, metricStats.offloadedCount || 0);
    $.kpiOffloadedPct.textContent = metricStats.governedCount ? `${op}%` : '';
    $.kpiOffloadedMeter.style.width = `${op}%`;
    $.kpiOffloadedFoot.replaceChildren('of governed commits ran on a paired host');

    renderHarnessBar(metricStats, S.filters.range !== 'all' ? { period } : undefined);
    $.footTracking.textContent = S.tracking ? `Decision tracking since ${fullDate(S.tracking)}` : 'Decision tracking not started';
    $.footGenerated.textContent = S.generatedAt ? `Snapshot ${rel(S.generatedAt)}` : '';
  }

  function harnessMix(entries) {
    const merged = new Map();
    for (const e of entries || []) {
      const k = normHarness(e.key);
      const cur = merged.get(k) || { key: k, label: k === 'other' ? (e.label || 'Other') : labelFor(k), count: 0 };
      cur.count += Number(e.count) || 0;
      merged.set(k, cur);
    }
    return [...merged.values()].filter((e) => e.count > 0).sort((a, b) => ORDER.indexOf(a.key) - ORDER.indexOf(b.key));
  }

  function renderHarnessBar(st, opts = {}) {
    const mix = harnessMix(st.harnessBreakdown);
    const total = mix.reduce((n, e) => n + e.count, 0);
    if (opts.filteredOf != null) {
      $.harnessTotal.textContent = `Filtered · ${fmtInt(total)} of ${fmtInt(opts.filteredOf)}`;
    } else if (opts.period) {
      $.harnessTotal.textContent = total ? `${fmtInt(total)} in ${opts.period}` : `0 in ${opts.period}`;
    } else {
      $.harnessTotal.textContent = total ? `${fmtInt(total)} commits` : '';
    }
    const existing = new Map([...$.harnessBar.children].map((el) => [el.dataset.h, el]));
    const segs = mix.map((e) => {
      const el = existing.get(e.key) || h('span', { class: 'seg-fill', dataset: { h: e.key }, style: { 'flex-grow': '0' } });
      el.dataset.tip = `${e.label} · ${fmtInt(e.count)} commits · ${pct(e.count, total)}%`;
      el.onclick = () => filterByKey(e.key);
      el.onpointerenter = () => { $.harnessBar.classList.add('has-hover'); el.classList.add('is-hover'); };
      el.onpointerleave = () => { $.harnessBar.classList.remove('has-hover'); el.classList.remove('is-hover'); };
      return [el, e.count];
    });
    $.harnessBar.replaceChildren(...segs.map(([el]) => el));
    $.harnessBar.setAttribute('aria-label', mix.map((e) => `${e.label} ${e.count}`).join(', ') || 'No commits yet');
    requestAnimationFrame(() => segs.forEach(([el, n]) => { el.style.flexGrow = String(n); }));

    $.harnessLegend.replaceChildren(...mix.map((e) => h('button', {
      type: 'button', class: 'legend-item', dataset: { h: e.key },
      'aria-pressed': String(isKeyFiltered(e.key)),
      onclick: () => filterByKey(e.key),
    }, glyph(HARNESS[e.key] ? HARNESS[e.key].glyph : 'hex'),
    h('span', { text: e.label }),
    h('span', { class: 'n' }, h('b', { text: fmtInt(e.count) }), ` · ${pct(e.count, total)}%`))));
  }
  function isKeyFiltered(k) {
    return isHarnessKey(k) ? S.filters.harness.has(k) : S.filters.status === k;
  }
  function filterByKey(k) {
    if (isHarnessKey(k)) toggleSet(S.filters.harness, k);
    else setStatus(S.filters.status === k ? 'all' : k);
  }

  // ── Sparkline ──────────────────────────────────────────────────────────────
  const SW = 148, SH = 44, SP = 4;
  function sparkPoints(values) {
    const max = Math.max(1, ...values);
    const n = values.length;
    return values.map((v, i) => ({
      x: SP + (n > 1 ? (i * (SW - SP * 2)) / (n - 1) : (SW - SP * 2) / 2),
      y: SH - SP - (Math.max(0, v) / max) * (SH - SP * 2 - 4),
    }));
  }
  const f1 = (n) => Math.round(n * 10) / 10;
  function monoPath(pts) {
    const n = pts.length;
    if (n === 0) return '';
    if (n === 1) return `M${f1(pts[0].x)},${f1(pts[0].y)}`;
    const dx = [], m = [], t = [];
    for (let i = 0; i < n - 1; i++) { dx[i] = pts[i + 1].x - pts[i].x; m[i] = (pts[i + 1].y - pts[i].y) / dx[i]; }
    t[0] = m[0];
    for (let i = 1; i < n - 1; i++) t[i] = m[i - 1] * m[i] <= 0 ? 0 : (m[i - 1] + m[i]) / 2;
    t[n - 1] = m[n - 2];
    for (let i = 0; i < n - 1; i++) {
      if (m[i] === 0) { t[i] = 0; t[i + 1] = 0; continue; }
      const a = t[i] / m[i], b = t[i + 1] / m[i], q = a * a + b * b;
      if (q > 9) { const k = 3 / Math.sqrt(q); t[i] = k * a * m[i]; t[i + 1] = k * b * m[i]; }
    }
    let d = `M${f1(pts[0].x)},${f1(pts[0].y)}`;
    for (let i = 0; i < n - 1; i++) {
      const hx = dx[i] / 3;
      d += `C${f1(pts[i].x + hx)},${f1(pts[i].y + t[i] * hx)} ${f1(pts[i + 1].x - hx)},${f1(pts[i + 1].y - t[i + 1] * hx)} ${f1(pts[i + 1].x)},${f1(pts[i + 1].y)}`;
    }
    return d;
  }
  function sparkDays() {
    const out = [];
    const d0 = startOfDay(Date.now());
    for (let i = 6; i >= 0; i--) {
      const d = new Date(d0 - i * 86400e3);
      out.push(i === 0 ? 'Today' : d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric' }));
    }
    return out;
  }
  function buildSpark(values) {
    const id = `sg${++sparkSeq}`;
    const line = s('path', { class: 's-line' });
    const area = s('path', { class: 's-area', fill: `url(#${id})` });
    const peak = s('circle', { class: 's-peak', r: '3' });
    const hover = s('circle', { class: 's-hover', r: '3.5' });
    const svg = s('svg', { class: 'spark', viewBox: `0 0 ${SW} ${SH}`, role: 'img' },
      s('defs', null, s('linearGradient', { id, x1: '0', y1: '0', x2: '0', y2: '1' },
        s('stop', { offset: '0%', 'stop-color': 'currentColor', 'stop-opacity': '0.28' }),
        s('stop', { offset: '100%', 'stop-color': 'currentColor', 'stop-opacity': '0' }))),
      s('line', { class: 's-base', x1: SP, x2: SW - SP, y1: SH - SP, y2: SH - SP }),
      area, line, peak, hover);
    const days = sparkDays();
    const hits = [];
    for (let i = 0; i < 7; i++) {
      const r = s('rect', { class: 's-hit', y: '0', height: String(SH) });
      r.addEventListener('pointerenter', () => {
        const pts = sparkPoints(spark.values);
        hover.setAttribute('cx', f1(pts[i].x));
        hover.setAttribute('cy', f1(pts[i].y));
        hover.classList.add('is-on');
      });
      r.addEventListener('pointerleave', () => hover.classList.remove('is-on'));
      hits.push(r);
      svg.append(r);
    }
    const spark = { svg, line, area, peak, hits, days, values: values.slice() };
    drawSpark(spark, values);
    return spark;
  }
  function drawSpark(spark, values) {
    spark.values = values.slice();
    const pts = sparkPoints(values);
    const d = monoPath(pts);
    spark.line.setAttribute('d', d);
    spark.area.setAttribute('d', `${d}L${f1(pts[pts.length - 1].x)},${SH - SP}L${f1(pts[0].x)},${SH - SP}Z`);
    let pi = 0;
    values.forEach((v, i) => { if (v >= values[pi]) pi = i; });
    spark.peak.setAttribute('cx', f1(pts[pi].x));
    spark.peak.setAttribute('cy', f1(pts[pi].y));
    spark.peak.style.opacity = values[pi] > 0 ? '1' : '0';
    const step = pts.length > 1 ? pts[1].x - pts[0].x : SW;
    spark.hits.forEach((r, i) => {
      const p = pts[i] || pts[pts.length - 1];
      r.setAttribute('x', f1(p.x - step / 2));
      r.setAttribute('width', f1(step));
      const v = Math.round(values[i] || 0);
      r.dataset.tip = `${spark.days[i]} · ${v} commit${v === 1 ? '' : 's'}`;
    });
    const total = values.reduce((a, b) => a + b, 0);
    spark.svg.setAttribute('aria-label', `7-day activity, ${Math.round(total)} commits, peak ${Math.round(values[pi] || 0)}`);
  }
  function morphSpark(spark, to) {
    const from = spark.values.slice();
    if (!animOK() || from.length !== to.length) { drawSpark(spark, to); return; }
    cancelAnimationFrame(spark.raf);
    const t0 = performance.now();
    const dur = 750;
    const step = (now) => {
      const p = Math.min(1, (now - t0) / dur);
      const e = 1 - Math.pow(1 - p, 4);
      drawSpark(spark, from.map((v, i) => v + (to[i] - v) * e));
      if (p < 1) spark.raf = requestAnimationFrame(step);
      else drawSpark(spark, to);
    };
    spark.raf = requestAnimationFrame(step);
  }
  function drawIn(spark) {
    if (!animOK()) return;
    const len = spark.line.getTotalLength ? spark.line.getTotalLength() : 0;
    if (!len) return;
    spark.svg.style.setProperty('--len', String(Math.ceil(len)));
    spark.svg.classList.add('is-drawing');
    setTimeout(() => spark.svg.classList.remove('is-drawing'), 1200);
  }

  // ── Project constellation ──────────────────────────────────────────────────
  const sparkOf = (p) => {
    const v = Array.isArray(p.sparkline7d) ? p.sparkline7d.slice(-7).map((n) => Number(n) || 0) : [];
    while (v.length < 7) v.unshift(0);
    return v;
  };
  function dominantHarness(p) {
    const mix = harnessMix(p.harnessMix);
    if (!mix.length) return 'other';
    return mix.reduce((a, b) => (b.count > a.count ? b : a)).key;
  }

  function buildProjectCard(p) {
    const el = h('article', {
      class: 'pcard', tabindex: '0', role: 'button', dataset: { key: p.key },
      onclick: () => focusProject(el.dataset.key),
      onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); focusProject(el.dataset.key); } },
    });
    const state = { el, spark: null, count: null };
    S.pcards.set(p.key, state);
    return state;
  }

  function projectDisplayMetrics(p) {
    if (hasNonProjectFacetFilter() || S.filters.range === 'custom') {
      let count = 0;
      for (const c of S.commits.values()) {
        if (c.projectKey === p.key && matches(c, { ignoreProject: true })) count++;
      }
      return {
        count,
        aria: `${count} matching commits`,
        labelKids: ['matching · 24h ', h('b', { text: fmtInt(p.commits24h || 0) })],
      };
    }
    if (S.filters.range === '1h') {
      const count = Number.isFinite(p.commits1h) ? p.commits1h
        : [...S.commits.values()].filter((c) => c.projectKey === p.key && matchesRange(c)).length;
      return {
        count,
        aria: `${count} commits in 1 hour`,
        labelKids: ['commits · 1h  ·  24h ', h('b', { text: fmtInt(p.commits24h || 0) })],
      };
    }
    if (S.filters.range === '7d') {
      const count = Number.isFinite(p.commits7d) ? p.commits7d
        : [...S.commits.values()].filter((c) => c.projectKey === p.key && matchesRange(c)).length;
      return {
        count,
        aria: `${count} commits in 7 days`,
        labelKids: ['commits · 7d  ·  30d ', h('b', { text: fmtInt(p.commits30d ?? p.commits7d ?? 0) })],
      };
    }
    if (S.filters.range === '30d') {
      const count = Number.isFinite(p.commits30d) ? p.commits30d
        : [...S.commits.values()].filter((c) => c.projectKey === p.key && matchesRange(c)).length;
      return {
        count,
        aria: `${count} commits in 30 days`,
        labelKids: ['commits · 30d  ·  7d ', h('b', { text: fmtInt(p.commits7d || 0) })],
      };
    }
    const count = p.commits24h || 0;
    return {
      count,
      aria: `${count} commits in 24 hours`,
      labelKids: ['commits · 24h  ·  7d ', h('b', { text: fmtInt(p.commits7d || 0) })],
    };
  }

  function fillProjectCard(state, p, { lead }) {
    const { el } = state;
    const metrics = projectDisplayMetrics(p);
    el.classList.toggle('is-lead', !!lead);
    el.dataset.h = dominantHarness(p);
    el.classList.toggle('is-focused', S.filters.project === p.key);
    el.setAttribute('aria-pressed', String(S.filters.project === p.key));
    el.setAttribute('aria-label', `${projectName(p)}: ${metrics.aria}. Select to focus the timeline.`);

    const values = sparkOf(p);
    const fresh = !state.spark;
    if (fresh) state.spark = buildSpark(values);
    else if (values.join() !== state.spark.values.join()) morphSpark(state.spark, values);

    if (!state.count) state.count = h('span', { class: 'num' });
    odo(state.count, metrics.count);

    const sum = p.summary || {};
    const hot = ts(p.lastCommitAt) && Date.now() - ts(p.lastCommitAt) < 60 * 60e3;
    const head = h('header', { class: 'p-head' },
      h('div', { class: 'p-title' },
        h('h3', { class: 'p-name', text: projectName(p) }),
        h('div', { class: 'p-sub' },
          ...(p.hosts || []).slice(0, 3).map((hl) => h('span', { class: 'mini-pill' }, icon('server', 11), h('span', { text: hostLabel(hl) }))),
          p.defaultBranch ? h('span', { class: 'mini-pill branch', text: p.defaultBranch }) : null,
          Number(p.activeBranches) > 1 ? h('span', { class: 'mini-pill', text: `${p.activeBranches} branches` }) : null)),
      h('time', { class: `p-recency${hot ? ' is-hot' : ''}`, datetime: p.lastCommitAt || '',
        dataset: { ts: p.lastCommitAt || '', prefix: 'Last commit ', tip: fullDate(p.lastCommitAt) },
        text: 'Last commit ' + rel(p.lastCommitAt) }));

    const figure = h('div', { class: 'p-figure' },
      h('div', { class: 'p-count' }, state.count,
        h('span', { class: 'lbl' }, ...metrics.labelKids)),
      state.spark.svg);

    const highlights = (sum.highlights || []).filter(Boolean).slice(0, 3);
    const summary = sum.text
      ? h('p', { class: 'p-summary', text: sum.text })
      : h('p', { class: 'p-summary is-empty', text: 'No recent changes summarized yet.' });
    const codexSummary = sum.mode === 'codex' || sum.mode === 'llm';
    const staleSummary = codexSummary && sum.stale === true;
    const summaryStatus = staleSummary ? 'Last good summary' : codexSummary ? 'Summary · Codex' : 'Summary';
    const meta = h('div', { class: 'p-meta' },
      has(sum.commitCount) ? h('span', { text: `${fmtInt(sum.commitCount)} commits` }) : null,
      has(sum.filesChanged) ? h('span', { text: `${fmtInt(sum.filesChanged)} files` }) : null,
      has(sum.insertions) || has(sum.deletions)
        ? h('span', null, h('span', { class: 'add', text: `+${fmtInt(sum.insertions)}` }), ' ', h('span', { class: 'del', text: `−${fmtInt(sum.deletions)}` }))
        : null,
      sum.updatedAt ? h('span', { class: 'mode', dataset: { tip: fullDate(sum.updatedAt) } },
        `${summaryStatus} · `, h('time', { datetime: sum.updatedAt, dataset: { ts: sum.updatedAt }, text: rel(sum.updatedAt) }),
        staleSummary ? ' (stale)' : null) : null);

    const mixList = harnessMix(p.harnessMix);
    const mixTotal = mixList.reduce((n, e) => n + e.count, 0);
    const mix = h('div', { class: 'p-mix', role: 'img', 'aria-label': mixList.map((e) => `${e.label} ${e.count}`).join(', ') || 'No harness data' },
      ...mixList.map((e) => h('span', {
        class: 'mix-seg', dataset: { h: e.key, tip: `${e.label} · ${e.count} · ${pct(e.count, mixTotal)}%` }, style: { 'flex-grow': String(e.count) },
      })));

    const parts = [head, figure, summary];
    if (highlights.length) parts.push(h('ul', { class: 'p-highlights' }, ...highlights.map((t) => h('li', { text: t, title: t }))));
    parts.push(meta, mix);
    el.replaceChildren(...parts);
    return fresh;
  }

  function renderProjects({ pulse, initial = false } = {}) {
    const grid = $.pgrid;
    grid.setAttribute('aria-busy', 'false');
    grid.classList.toggle('has-focus', !!S.filters.project);
    const list = [...S.projects.values()].sort((a, b) => (ts(b.lastCommitAt) - ts(a.lastCommitAt)) || projectName(a).localeCompare(projectName(b)));
    if (!list.length) {
      grid.replaceChildren(h('div', { class: 'empty', style: { 'margin-left': '0', 'grid-column': '1 / -1' } },
        h('h3', { text: 'No projects yet' }), h('p', { text: 'Projects appear as soon as the feed finds commits.' })));
      return;
    }
    const states = list.map((p) => S.pcards.get(p.key) || buildProjectCard(p));
    const before = initial ? null : measure(states.map((st) => st.el));
    const fresh = list.map((p, i) => fillProjectCard(states[i], p, { lead: i === 0 && list.length > 2 }));
    for (const [k, st] of S.pcards) if (!S.projects.has(k)) { st.el.remove(); S.pcards.delete(k); }
    grid.replaceChildren(...states.map((st) => st.el));
    $.projectsNote.textContent = `${list.length} project${list.length === 1 ? '' : 's'} · latest activity first. Select one to focus the timeline.`;

    if (before) flip(before, states.map((st) => st.el), (el) => fadeIn(el));
    else staggerIn(states.map((st) => st.el));
    states.forEach((st, i) => { if (fresh[i]) drawIn(st.spark); });

    if (pulse) {
      const st = S.pcards.get(pulse.key);
      if (st) {
        st.el.style.setProperty('--pulse', `var(--c-${pulse.h})`);
        st.el.classList.remove('is-arriving');
        void st.el.offsetWidth;
        st.el.classList.add('is-arriving');
        clearTimeout(st.pulseTimer);
        st.pulseTimer = setTimeout(() => { st.el.classList.remove('is-arriving'); st.el.style.removeProperty('--pulse'); }, 2500);
      }
    }
  }

  function syncProjectFocusDom() {
    for (const [k, st] of S.pcards) {
      st.el.classList.toggle('is-focused', k === S.filters.project);
      st.el.setAttribute('aria-pressed', String(k === S.filters.project));
    }
    $.pgrid.classList.toggle('has-focus', !!S.filters.project);
  }

  function focusProject(key) {
    S.filters.project = S.filters.project === key ? null : key;
    applyFilterChange();
  }

  function setProject(key) {
    S.filters.project = key || null;
    applyFilterChange();
  }

  // ── URL state sync ─────────────────────────────────────────────────────────
  function readUrlState() {
    if (typeof location === 'undefined' || typeof location.search !== 'string' || !location.search) return;
    let params;
    try { params = new URLSearchParams(location.search); } catch { return; }
    const range = (params.get('range') || '').trim().toLowerCase();
    S.filters.range = RANGE_KEYS.has(range) ? range : 'all';
    if (S.filters.range === 'custom') {
      const from = (params.get('from') || '').trim();
      const to = (params.get('to') || '').trim();
      S.filters.from = parseLocalDate(from, false) != null ? from : '';
      S.filters.to = parseLocalDate(to, true) != null ? to : '';
    } else {
      S.filters.from = '';
      S.filters.to = '';
    }
    const repo = (params.get('repo') || '').trim();
    S.filters.project = repo || null;
    S.filters.author = (params.get('author') || '').trim();
    const type = (params.get('type') || '').trim().toLowerCase();
    S.filters.type = TYPE_KEYS.has(type) ? type : 'all';
    S.filters.model = (params.get('model') || '').trim();
    const status = (params.get('status') || '').trim().toLowerCase();
    S.filters.status = VALID_STATUSES.has(status) ? status : 'all';
    S.filters.harness.clear();
    for (const raw of params.getAll('harness').flatMap((v) => v.split(','))) {
      const k = normHarness(raw.trim());
      if (raw.trim() && VALID_HARNESSES.has(k)) S.filters.harness.add(k);
    }
    S.filters.host.clear();
    for (const raw of params.getAll('host').flatMap((v) => v.split(','))) {
      const host = raw.trim();
      if (host) S.filters.host.add(host);
    }
    const q = (params.get('q') || '').trim().slice(0, 200);
    S.filters.q = q;
    if ($.search) $.search.value = q;
    S.urlPendingReconcile = Boolean(S.filters.project || S.filters.author || S.filters.model || S.filters.host.size);
  }

  function syncUrl() {
    if (typeof location === 'undefined' || typeof history === 'undefined' || typeof history.replaceState !== 'function') return;
    const f = S.filters;
    const params = new URLSearchParams();
    if (f.range !== 'all') params.set('range', f.range);
    if (f.range === 'custom') {
      if (f.from && parseLocalDate(f.from, false) != null) params.set('from', f.from);
      if (f.to && parseLocalDate(f.to, true) != null) params.set('to', f.to);
    }
    if (f.project) params.set('repo', f.project);
    if (f.author) params.set('author', f.author);
    if (f.type !== 'all') params.set('type', f.type);
    if (f.model) params.set('model', f.model);
    if (f.status !== 'all') params.set('status', f.status);
    if (f.harness.size) params.set('harness', [...f.harness].sort().join(','));
    if (f.host.size) params.set('host', [...f.host].sort().join(','));
    if (f.q) params.set('q', f.q);
    const qs = params.toString();
    const path = location.pathname || '/';
    const hash = location.hash || '';
    const next = `${path}${qs ? `?${qs}` : ''}${hash}`;
    const current = `${path}${location.search || ''}${hash}`;
    if (next !== current) {
      try { history.replaceState(null, '', next); } catch { /* ignore restricted origins */ }
    }
  }

  function reconcileFilters({ pruneMissing = false } = {}) {
    let changed = false;
    if (S.filters.project && !S.projects.has(S.filters.project)) {
      S.filters.project = null;
      changed = true;
    }
    if (!pruneMissing) return changed;
    const visibleAuthors = new Set();
    const visibleModels = new Set();
    const visibleHosts = new Set(S.hosts.map((x) => S.publicView ? x.id : x.label).filter(Boolean));
    for (const c of S.commits.values()) {
      const a = String(c.authorName || '').trim();
      if (a) visibleAuthors.add(a);
      for (const m of commitModels(c)) visibleModels.add(m);
      for (const x of hostsOf(c)) visibleHosts.add(x);
    }
    if (S.filters.author && !visibleAuthors.has(S.filters.author)) {
      S.filters.author = '';
      changed = true;
    }
    if (S.filters.model && !visibleModels.has(S.filters.model)) {
      S.filters.model = '';
      changed = true;
    }
    for (const x of [...S.filters.host]) {
      if (!visibleHosts.has(x)) {
        S.filters.host.delete(x);
        changed = true;
      }
    }
    return changed;
  }

  // ── Filters ────────────────────────────────────────────────────────────────
  function applyFilterChange() {
    S.limit = PAGE;
    syncUrl();
    syncProjectFocusDom();
    renderKpis();
    renderProjects();
    renderFilters();
    renderHosts();
    renderFocus();
    renderTimeline();
  }

  function setRange(key) {
    if (!RANGE_KEYS.has(key)) return;
    S.filters.range = key;
    if (key !== 'custom') {
      S.filters.from = '';
      S.filters.to = '';
    }
    applyFilterChange();
  }
  function setCustomRange(from, to) {
    S.filters.range = 'custom';
    S.filters.from = parseLocalDate(from, false) != null ? String(from).trim() : '';
    S.filters.to = parseLocalDate(to, true) != null ? String(to).trim() : '';
    applyFilterChange();
  }
  function setAuthor(author) {
    S.filters.author = String(author || '').trim();
    applyFilterChange();
  }
  function setType(type) {
    S.filters.type = TYPE_KEYS.has(type) ? type : 'all';
    applyFilterChange();
  }
  function setModel(model) {
    S.filters.model = String(model || '').trim();
    applyFilterChange();
  }
  function toggleSet(set, v) {
    if (set.has(v)) set.delete(v); else set.add(v);
    applyFilterChange();
  }
  function setStatus(k) {
    S.filters.status = VALID_STATUSES.has(k) ? k : 'all';
    applyFilterChange();
  }
  function clearFilters() {
    S.filters.q = '';
    if ($.search) $.search.value = '';
    S.filters.harness.clear();
    S.filters.host.clear();
    S.filters.status = 'all';
    S.filters.project = null;
    S.filters.range = 'all';
    S.filters.from = '';
    S.filters.to = '';
    S.filters.author = '';
    S.filters.type = 'all';
    S.filters.model = '';
    if (!document.hidden) S.hiddenArrivals = 0;
    applyFilterChange();
  }

  function fillSelect(select, options, selectedValue, active) {
    const kids = options.map(({ value, label }) => {
      const opt = h('option', { value, text: label });
      if (value === selectedValue) opt.setAttribute('selected', '');
      return opt;
    });
    select.replaceChildren(...kids);
    select.value = selectedValue;
    select.dataset.active = String(Boolean(active));
  }

  function renderViewControls(all) {
    const rangeButtons = RANGE_FILTERS.map((r) => h('button', {
      type: 'button', role: 'radio', 'aria-checked': String(S.filters.range === r.key),
      dataset: { range: r.key },
      onclick: () => setRange(r.key),
    }, r.label));
    $.rangeFilter.replaceChildren(...rangeButtons);

    $.customRange.hidden = S.filters.range !== 'custom';
    $.rangeFrom.value = S.filters.from;
    $.rangeTo.value = S.filters.to;
    $.resetFilters.hidden = !anyFilter();

    const facetCount = activeFacetCount();
    $.filtersToggleLabel.textContent = facetCount ? `Filters · ${facetCount}` : 'Filters';
    $.filtersToggle.dataset.active = String(facetCount > 0);
    $.filtersToggle.setAttribute('aria-expanded', String(S.facetsOpen));
    $.viewbar.classList.toggle('is-facets-open', S.facetsOpen);

    const inRange = all.filter((c) => matchesRange(c));
    const rangeCountsByRepo = new Map();
    for (const c of inRange) {
      rangeCountsByRepo.set(c.projectKey, (rangeCountsByRepo.get(c.projectKey) || 0) + 1);
    }
    const repoCountFor = (p) => {
      const r = S.filters.range;
      if (r === '1h' || r === '24h' || r === '7d' || r === '30d') {
        const field = `commits${r}`;
        if (Number.isFinite(p[field])) return p[field];
      }
      return rangeCountsByRepo.get(p.key) || 0;
    };
    const repoEntries = [...S.projects.values()]
      .map((p) => ({ key: p.key, name: projectName(p), count: repoCountFor(p), lastCommitAt: p.lastCommitAt }))
      .sort((a, b) => (b.count - a.count) || (ts(b.lastCommitAt) - ts(a.lastCommitAt)) || a.name.localeCompare(b.name));
    const repoOptions = [
      { value: '', label: 'All repos' },
      ...repoEntries.map((r) => ({ value: r.key, label: `${r.name} (${fmtInt(r.count)})` })),
    ];
    if (S.filters.project && !repoEntries.some((r) => r.key === S.filters.project)) {
      repoOptions.push({ value: S.filters.project, label: S.filters.project });
    }
    fillSelect($.repoFilter, repoOptions, S.filters.project || '', Boolean(S.filters.project));

    const authorCounts = new Map();
    const modelCounts = new Map();
    for (const c of all) {
      const author = String(c.authorName || '').trim();
      if (author) authorCounts.set(author, (authorCounts.get(author) || 0) + 1);
      for (const m of commitModels(c)) modelCounts.set(m, (modelCounts.get(m) || 0) + 1);
    }
    if (S.filters.author && !authorCounts.has(S.filters.author)) authorCounts.set(S.filters.author, 0);
    const authorOptions = [
      { value: '', label: 'All authors' },
      ...[...authorCounts.entries()]
        .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
        .map(([name, count]) => ({ value: name, label: `${name} (${fmtInt(count)})` })),
    ];
    fillSelect($.authorFilter, authorOptions, S.filters.author, Boolean(S.filters.author));

    const typeCounts = new Map();
    for (const t of TYPE_FILTERS) {
      if (t.key === 'all') continue;
      let n = 0;
      for (const c of inRange) if (matchesType(c, t.key)) n++;
      typeCounts.set(t.key, n);
    }
    const typeOptions = TYPE_FILTERS.map((t) => ({
      value: t.key,
      label: t.key === 'all' ? t.label : `${t.label} (${fmtInt(typeCounts.get(t.key) || 0)})`,
    }));
    fillSelect($.typeFilter, typeOptions, S.filters.type, S.filters.type !== 'all');

    if (S.filters.model && !modelCounts.has(S.filters.model)) modelCounts.set(S.filters.model, 0);
    const modelOptions = [
      { value: '', label: 'All models' },
      ...[...modelCounts.entries()]
        .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
        .map(([name, count]) => ({ value: name, label: `${name} (${fmtInt(count)})` })),
    ];
    fillSelect($.modelFilter, modelOptions, S.filters.model, Boolean(S.filters.model));
  }

  function renderFilters() {
    const all = [...S.commits.values()];
    renderViewControls(all);
    const counts = { all: all.length, governed: 0, manual: 0, ungoverned_agent: 0, not_recorded: 0 };
    const harnessCounts = new Map();
    const hostSet = new Set(S.hosts.map((x) => S.publicView ? x.id : x.label).filter(Boolean));
    for (const c of all) {
      const k = classKey(c);
      if (isHarnessKey(k)) counts.governed++;
      else counts[k]++;
      for (const harness of new Set(provenancesOf(c).map(provenanceHarness).filter(Boolean))) {
        harnessCounts.set(harness, (harnessCounts.get(harness) || 0) + 1);
      }
      for (const x of hostsOf(c)) hostSet.add(x);
    }

    const seg = STATUS_FILTERS.filter((f) => !f.optional || counts[f.key] > 0 || S.filters.status === f.key).map((f) => h('button', {
      type: 'button', role: 'radio', 'aria-checked': String(S.filters.status === f.key),
      onclick: () => setStatus(f.key),
    }, f.label, h('span', { class: 'n', text: fmtInt(counts[f.key]) })));
    $.statusFilter.replaceChildren(...seg);

    const keys = [...new Set([...harnessCounts.keys(), ...S.filters.harness])].sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b));
    $.harnessFilter.replaceChildren(...(keys.length > 0 ? keys.map((k) => h('button', {
      type: 'button', class: 'fpill', dataset: { h: k }, 'aria-pressed': String(S.filters.harness.has(k)),
      onclick: () => toggleSet(S.filters.harness, k),
    }, glyph(HARNESS[k] ? HARNESS[k].glyph : 'hex'), h('span', { text: labelFor(k) }))) : []));

    const hosts = [...new Set([...hostSet, ...S.filters.host])].sort((a, b) => a.localeCompare(b));
    $.hostFilter.replaceChildren(...(hosts.length > 1 || S.filters.host.size ? hosts.map((x) => h('button', {
      type: 'button', class: 'fpill', 'aria-pressed': String(S.filters.host.has(x)),
      onclick: () => toggleSet(S.filters.host, x),
    }, s('svg', { class: 'host-ico', viewBox: '0 0 24 24', 'aria-hidden': 'true' }, s('path', { d: ICONS.server, fill: 'none', stroke: 'currentColor', 'stroke-width': '1.8', 'stroke-linecap': 'round' })), h('span', { text: hostLabel(x) }))) : []));
  }

  function focusChip(label, value, ariaLabel, onRemove) {
    return h('span', { class: 'focus-pill' },
      h('span', { class: 'k', text: `${label}:` }),
      h('strong', { text: value }),
      h('button', { type: 'button', 'aria-label': ariaLabel, dataset: { tip: ariaLabel }, onclick: onRemove }, icon('x', 12)));
  }

  function renderFocus() {
    const f = S.filters;
    const chips = [];
    if (f.range !== 'all') {
      const val = f.range === 'custom' ? customRangeText() : f.range;
      chips.push(focusChip('Range', val, 'Clear time range', () => setRange('all')));
    }
    if (f.project) {
      const p = S.projects.get(f.project);
      chips.push(focusChip('Repo', p ? projectName(p) : f.project, 'Show all repositories', () => setProject(null)));
    }
    if (f.author) {
      chips.push(focusChip('Author', f.author, 'Clear author filter', () => setAuthor('')));
    }
    if (f.type !== 'all') {
      chips.push(focusChip('Type', TYPE_LABELS[f.type] || f.type, 'Clear type filter', () => setType('all')));
    }
    if (f.model) {
      chips.push(focusChip('Model', f.model, 'Clear model filter', () => setModel('')));
    }
    if (f.status !== 'all') {
      chips.push(focusChip('Status', STATUS_LABELS[f.status] || f.status, 'Clear status filter', () => setStatus('all')));
    }
    for (const k of [...f.harness].sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b))) {
      chips.push(focusChip('Harness', labelFor(k), `Remove ${labelFor(k)} harness filter`, () => toggleSet(S.filters.harness, k)));
    }
    for (const x of [...f.host].sort((a, b) => a.localeCompare(b))) {
      chips.push(focusChip('Host', hostLabel(x), `Remove ${hostLabel(x)} host filter`, () => toggleSet(S.filters.host, x)));
    }
    if (f.q) {
      chips.push(focusChip('Search', f.q, 'Clear search query', () => {
        S.filters.q = '';
        if ($.search) $.search.value = '';
        applyFilterChange();
      }));
    }
    if (!chips.length) {
      $.focusRow.hidden = true;
      $.focusRow.replaceChildren();
      return;
    }
    $.focusRow.hidden = false;
    $.focusRow.replaceChildren(...chips, h('button', { type: 'button', class: 'clear-link', text: 'Clear all', onclick: clearFilters }));
  }

  function matches(c, { ignoreProject = false, now = Date.now() } = {}) {
    const f = S.filters;
    if (!matchesRange(c, now)) return false;
    if (!ignoreProject && f.project && c.projectKey !== f.project) return false;
    if (f.author && String(c.authorName || '').trim() !== f.author) return false;
    if (f.type !== 'all' && !matchesType(c, f.type)) return false;
    if (f.model && !commitModels(c).includes(f.model)) return false;
    const k = classKey(c);
    if (f.status === 'governed' && !isHarnessKey(k)) return false;
    if (f.status !== 'all' && f.status !== 'governed' && k !== f.status) return false;
    if (f.harness.size && !provenancesOf(c).some((p) => f.harness.has(provenanceHarness(p)))) return false;
    if (f.host.size) {
      const hs = hostsOf(c);
      if (![...f.host].some((x) => hs.has(x))) return false;
    }
    if (f.q) {
      const provenanceTerms = provenancesOf(c).flatMap((p) => [p.model, p.modelId, p.harnessLabel, p.harness,
        p.reasonText, p.effort, p.decisionId, p.dispatchId, p.callerActor, p.overrideReason]);
      const hay = [c.subject, c.body, c.authorName, c.sha, c.projectName, c.projectKey, c.originHost,
        ...(c.branches || []), ...(c.sourceHosts || []), ...provenanceTerms, ...(c.mergeConstituentShas || [])]
        .filter(Boolean).join('\n').toLowerCase();
      for (const term of f.q.toLowerCase().split(/\s+/).filter(Boolean)) if (!hay.includes(term)) return false;
    }
    return true;
  }
  const sortedCommits = () => [...S.commits.values()].sort((a, b) => ts(b.committedAt) - ts(a.committedAt));

  // ── Commit cards ───────────────────────────────────────────────────────────
  function modelBadge(p) {
    const harness = provenanceHarness(p) || 'other';
    const name = p.harnessLabel || labelFor(harness, p.harness);
    const kids = [glyph(HARNESS[harness].glyph), h('span', { class: 'h-name', text: name })];
    const model = p.model || p.modelId;
    if (model) kids.push(h('span', { class: 'sep', text: '·' }), h('span', { class: 'model', text: model }));
    if (p.effort) kids.push(h('span', { class: 'sep', text: '·' }), h('span', { class: 'effort', text: p.effort }));
    const tip = [name, p.modelId || p.model, p.effort && `effort ${p.effort}`, p.tier && `tier ${p.tier}`].filter(Boolean).join(' · ');
    return h('span', { class: 'badge', dataset: { h: harness, tip } }, ...kids);
  }

  function statusBadge(k, name = HARNESS[k].label, tip) {
    return h('span', { class: 'badge', dataset: { h: k, tip } }, glyph(HARNESS[k].glyph), h('span', { class: 'h-name', text: name }));
  }

  function provenanceBadges(c) {
    const p = c.provenance || {};
    const k = classKey(c);
    const badges = [];
    const models = new Map();
    for (const contributor of provenancesOf(c)) {
      const model = contributor.model || contributor.modelId;
      if (!model) continue;
      const key = JSON.stringify([contributor.harness, model, contributor.effort]);
      if (!models.has(key)) models.set(key, contributor);
    }
    if (models.size) badges.push(...[...models.values()].map(modelBadge));
    else if (isHarnessKey(k)) badges.push(modelBadge(p));
    if (!isHarnessKey(k)) {
      const tip = { manual: 'Committed by the owner. No governor decision.', ungoverned_agent: 'Agent commit outside the governor. No governor decision.', not_recorded: 'No governor record for this commit.' }[k];
      badges.push(statusBadge(k, k === 'ungoverned_agent' && models.size ? 'Ungoverned' : HARNESS[k].label, tip));
    }
    return badges;
  }

  const commitCountLabel = (n) => `${fmtInt(n)} ${n === 1 ? 'commit' : 'commits'}`;
  function mergedPrLabel(pr) {
    const label = pr.number ? `PR #${pr.number}` : 'Merge';
    if (pr.unrecordedCount) return `${label} · ${pr.attributedCount}/${pr.commitCount} recorded`;
    return pr.number ? label : `${label} · ${commitCountLabel(pr.commitCount)}`;
  }

  function contributorBreakdown(contributors) {
    return h('ul', { class: 'contributors' }, ...contributors.map((p) => h('li', null,
      h('div', { class: 'contributor-head' },
        p.status === 'governed' || p.model || p.modelId ? modelBadge(p) : statusBadge(p.status),
        Number.isFinite(p.commitCount) ? h('span', { class: 'contributor-count', text: commitCountLabel(p.commitCount) }) : null),
      h('p', { class: 'why-text', text: p.reasonText }))));
  }

  function whyFor(c) {
    const p = c.provenance || {};
    const k = classKey(c);
    if (p.contributors?.length > 1) {
      return h('div', { class: 'why', dataset: { kind: p.status } },
        h('div', { class: 'why-head' }, icon('branch', 13), h('span', { text: 'Contributors' })),
        contributorBreakdown(p.contributors));
    }
    let head, text, quiet = false;
    if (isHarnessKey(k)) {
      head = p.overrideUsed ? 'Model override · governor did not choose' : 'Why this model & harness';
      text = p.reasonText || 'The governor recorded a decision for this commit, but no reason text was saved with it.';
      quiet = !p.reasonText;
    } else if (k === 'manual') {
      head = 'No governor decision · owner commit';
      text = p.reasonText || 'Committed directly by the owner, outside any dispatch, so there is no routing decision to show.';
      quiet = true;
    } else if (k === 'ungoverned_agent') {
      head = 'No governor decision · ungoverned agent';
      text = p.reasonText || 'Ungoverned agent launch — no governor decision recorded.';
      quiet = true;
    } else {
      head = S.tracking && ts(c.committedAt) < ts(S.tracking) ? 'Pre-tracking · not recorded' : 'Not recorded';
      text = p.reasonText || (S.tracking && ts(c.committedAt) < ts(S.tracking)
        ? `This commit predates decision tracking (started ${fullDate(S.tracking)}). No record exists and nothing is inferred.`
        : 'No governor record was captured for this commit. Nothing is inferred.');
      quiet = true;
    }

    const chips = [];
    if (isHarnessKey(k)) {
      if (p.jevCalled) {
        const cp = confPct(p.jevConfidence);
        chips.push(h('span', { class: 'tchip jev', dataset: { tip: [p.jevModel || 'TypeSafe Jev', p.jevTier && `tier ${p.jevTier}`, cp != null && `confidence ${cp}%`].filter(Boolean).join(' · ') } },
          'TypeSafe Jev',
          cp != null ? h('span', { class: 'mini-meter', 'aria-hidden': 'true' }, h('span', { style: { width: `${cp}%` } })) : null,
          cp != null ? h('b', { text: `${cp}%` }) : null));
      }
      if (p.redirectFrom) chips.push(h('span', { class: 'tchip redirect', dataset: { tip: p.redirectReason || 'Redirected by policy' } }, 'Policy redirect ', h('b', { text: `${p.redirectFrom} → ${p.model || p.modelId || '?'}` })));
      if (p.autoOffloaded) chips.push(h('span', { class: 'tchip offload', dataset: { tip: `Ran on ${c.originHost || 'a paired host'}` } }, icon('offload', 11), 'Auto-offloaded'));
      if (p.overrideUsed) chips.push(h('span', { class: 'tchip override', text: p.callerActor ? `Override · ${p.callerActor}` : 'Override' }));
      if (p.tier) chips.push(h('span', { class: 'tchip' }, 'Tier ', h('b', { text: String(p.tier) })));
      if (p.downgradeReason) chips.push(h('span', { class: 'tchip redirect', dataset: { tip: p.downgradeReason }, text: 'Downgraded' }));
      if (p.fallbackReason) chips.push(h('span', { class: 'tchip redirect', dataset: { tip: p.fallbackReason }, text: 'Fallback' }));
    }
    return h('div', { class: `why${quiet ? ' is-quiet' : ''}`, dataset: { kind: isHarnessKey(k) ? 'governed' : k } },
      h('div', { class: 'why-head' }, isHarnessKey(k) ? icon('compass', 13) : icon('info', 13), h('span', { text: head })),
      h('p', { class: 'why-text', text }),
      h('div', { class: 'why-chips' }, ...chips));
  }

  function diffFor(ds) {
    if (!ds) return null;
    const ins = Number(ds.insertions) || 0, del = Number(ds.deletions) || 0, files = Number(ds.files) || 0;
    const total = ins + del;
    const blocks = [];
    const filled = total ? Math.max(1, Math.min(5, Math.round(Math.log10(total + 1) * 2))) : 0;
    const add = total ? Math.round((ins / total) * filled) : 0;
    for (let i = 0; i < 5; i++) blocks.push(h('i', { class: i < add ? 'a' : i < filled ? 'd' : null }));
    return h('span', { class: 'diff', dataset: { tip: `${fmtInt(ins)} insertions · ${fmtInt(del)} deletions · ${fmtInt(files)} files` } },
      h('span', { class: 'add', text: `+${fmtInt(ins)}` }), h('span', { class: 'del', text: `−${fmtInt(del)}` }),
      h('span', { text: `· ${fmtInt(files)} file${files === 1 ? '' : 's'}` }),
      h('span', { class: 'diffbar', 'aria-hidden': 'true' }, ...blocks));
  }

  function shaButton(c) {
    const label = c.shortSha || String(c.sha || '').slice(0, 7);
    const btn = h('button', { type: 'button', class: 'sha', 'aria-label': `Copy commit SHA ${label}`, dataset: { tip: 'Copy full SHA' } },
      label, h('span', { class: 'copied', 'aria-hidden': 'true', text: 'Copied' }));
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const ok = await copyText(c.sha || label);
      if (!ok) { toast('Copy failed. Select the SHA manually.', 'error'); return; }
      btn.classList.add('is-copied');
      clearTimeout(btn._t);
      btn._t = setTimeout(() => btn.classList.remove('is-copied'), 1300);
    });
    return btn;
  }
  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* fall through */ }
    const ta = h('textarea', { style: { position: 'fixed', opacity: '0', left: '-999px' } });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
    return ok;
  }

  function buildCommit(c) {
    const key = keyOf(c);
    const k = classKey(c);
    const p = c.provenance || {};
    const drawerId = `drawer-${++drawerSeq}`;
    const branches = (c.branches || []).filter(Boolean);
    const branch = c.isMain ? (branches.find((b) => b === 'main' || b === 'master') || branches[0] || 'main') : branches[0];
    const project = S.projects.get(c.projectKey);
    const origin = hostLabel(c.originHost);
    const hostTip = [origin && `Origin: ${origin}`, (c.sourceHosts || []).length && `Seen on: ${c.sourceHosts.map(hostLabel).join(', ')}`, p.autoOffloaded && 'Auto-offloaded to a paired host'].filter(Boolean).join('\n');

    const inspect = h('button', { type: 'button', class: 'inspect', 'aria-expanded': 'false', 'aria-controls': drawerId },
      icon('chevron', 14), h('span', { text: 'Inspect trace & files' }), h('span', { class: 'hint', text: fullDate(c.committedAt) }));
    inspect.querySelector('svg').classList.add('chev');
    const drawerBody = h('div', { class: 'drawer-body' });
    const drawer = h('div', { class: 'drawer', id: drawerId, role: 'region', 'aria-label': 'Decision trace and changed files' }, h('div', { class: 'drawer-clip' }, drawerBody));
    const relEl = h('time', { class: 'rel', datetime: c.committedAt || '', dataset: { ts: c.committedAt || '', tip: fullDate(c.committedAt) }, text: rel(c.committedAt) });
    const clockEl = h('div', { class: 'clock', 'aria-hidden': 'true' });

    const card = h('article', { class: 'ccard' },
      h('div', { class: 'c-top' },
        ...provenanceBadges(c),
        p.mergedPr ? h('span', { class: 'chip merge-pill', text: mergedPrLabel(p.mergedPr) }) : null,
        origin ? h('span', { class: 'chip host', dataset: { tip: hostTip } }, icon('server', 12), h('span', { text: origin }), p.autoOffloaded ? h('span', { class: 'off', text: '↗' }) : null) : null,
        h('button', {
          type: 'button', class: 'chip project', dataset: { tip: 'Focus this project' },
          onclick: (e) => { e.stopPropagation(); focusProject(c.projectKey); },
        }, icon('folder', 12), h('span', { text: c.projectName || projectName(project) })),
        branch ? h('span', { class: `chip branch${c.isMain ? ' is-main' : ''}`, dataset: { tip: branches.length ? `Branches: ${branches.join(', ')}` : null } },
          icon('branch', 12), h('span', { text: branch }), branches.length > 1 ? h('span', { class: 'more', text: ` +${branches.length - 1}` }) : null) : null,
        h('span', { class: 'spacer' }),
        diffFor(c.diffstat),
        shaButton(c),
        relEl),
      h('div', { class: 'c-main' },
        h('h3', { class: 'c-subject', text: c.subject || '(no subject)' }),
        c.authorName ? h('div', { class: 'c-author' }, 'by ', h('b', { text: c.authorName })) : null),
      whyFor(c),
      inspect,
      drawer);

    const li = h('li', { class: 'commit', dataset: { h: k, key } }, clockEl, h('span', { class: 'node', 'aria-hidden': 'true' }, glyph(HARNESS[k] ? HARNESS[k].glyph : 'hex')), card);
    const entry = { li, c, inspect, drawerBody, relEl, clockEl, open: false, loaded: false };

    const toggle = () => toggleDrawer(entry);
    inspect.addEventListener('click', (e) => { e.stopPropagation(); toggle(); });
    card.addEventListener('click', (e) => {
      if (e.target instanceof Element && e.target.closest('button, a, input, .drawer')) return;
      const sel = window.getSelection && window.getSelection();
      if (sel && String(sel).length > 0) return;
      toggle();
    });
    setClock(entry);
    S.cards.set(key, entry);
    return entry;
  }

  function setClock(entry) {
    const g = groupOf(entry.c.committedAt);
    const kids = [h('span', { text: clockOf(entry.c.committedAt) })];
    if (g === 'earlier' || g === 'yesterday') kids.push(h('small', { text: dayOf(entry.c.committedAt) }));
    entry.clockEl.replaceChildren(...kids);
  }

  function toggleDrawer(entry) {
    entry.open = !entry.open;
    entry.li.classList.toggle('is-open', entry.open);
    entry.inspect.setAttribute('aria-expanded', String(entry.open));
    if (entry.open && !entry.loaded) loadDrawer(entry);
  }

  async function loadDrawer(entry) {
    const current = () => S.cards.get(keyOf(entry.c)) === entry;
    entry.drawerBody.replaceChildren(h('div', { class: 'd-loading', 'aria-label': 'Loading trace' }, h('i'), h('i'), h('i')));
    try {
      const detail = await getDetail(entry.c);
      if (!current()) return;
      entry.loaded = true;
      entry.drawerBody.replaceChildren(drawerContent(entry.c, detail));
      requestAnimationFrame(() => entry.drawerBody.querySelectorAll('[data-w]').forEach((el) => { el.style.width = el.dataset.w; }));
    } catch (err) {
      if (!current()) return;
      entry.drawerBody.replaceChildren(h('div', { class: 'd-error', role: 'alert' },
        h('span', { text: `Could not load the trace (${err && err.message ? err.message : 'network error'}).` }),
        h('button', { type: 'button', class: 'btn', text: 'Retry', onclick: (e) => { e.stopPropagation(); loadDrawer(entry); } })));
    }
  }

  function getDetail(c) {
    const key = keyOf(c);
    if (!S.detail.has(key)) {
      const path = S.hosted ? `commits/${encodeURIComponent(c.sha)}`
        : `commit/${encodeURIComponent(c.projectKey)}/${encodeURIComponent(c.sha)}`;
      const req = fetchJSON(`${API}/${path}`);
      S.detail.set(key, req);
      req.catch(() => { if (S.detail.get(key) === req) S.detail.delete(key); });
    }
    return S.detail.get(key);
  }

  function drawerContent(c, d) {
    const p = c.provenance || d?.provenance || {};
    const k = classKey({ provenance: p });
    const body = (d && d.body) || c.body;
    const facts = [];
    const fact = (label, value, mono) => { if (has(value)) facts.push(h('dt', { text: label }), h('dd', { class: mono ? 'mono' : null }, value)); };

    if (isHarnessKey(k) || k === 'ungoverned_agent') {
      fact('Harness', p.harnessLabel || p.harness || (isHarnessKey(k) ? labelFor(k) : null));
      fact('Model', p.modelId && p.model && p.modelId !== p.model ? `${p.model} (${p.modelId})` : (p.modelId || p.model), true);
      fact('Effort', p.effort, true);
    }
    if (isHarnessKey(k)) {
      fact('Tier', p.tier, true);
      fact('Origin', p.origin);
      if (p.redirectFrom) fact('Redirect', h('span', null, h('span', { text: p.redirectFrom }), h('span', { class: 'arrow', text: '→' }), h('span', { text: p.model || p.modelId || '?' }), p.redirectReason ? h('span', { text: ` · ${p.redirectReason}` }) : null));
      fact('Downgrade', p.downgradeReason);
      fact('Fallback', p.fallbackReason);
      if (p.overrideUsed) {
        fact('Requested by', p.callerActor || 'Not recorded');
        fact('Override reason', p.overrideReason || 'Not recorded');
      }
      fact('Offload', p.autoOffloaded ? `Auto-offloaded${c.originHost ? ` to ${c.originHost}` : ''}` : null);
      if (p.jevCalled || (S.publicView && (p.jevTier != null || p.jevConfidence != null))) {
        fact('Jev', [p.jevModel || 'TypeSafe Jev', p.jevTier && `tier ${p.jevTier}`].filter(Boolean).join(' · '), true);
        const cp = p.jevConfidence == null ? null : confPct(p.jevConfidence);
        if (cp != null) {
          fact('Confidence', h('span', { class: 'conf' },
            h('span', { class: 'conf-bar', role: 'meter', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(cp), 'aria-label': 'Jev confidence' }, h('span', { dataset: { w: `${cp}%` } })),
            h('b', { class: 'mono', text: `${cp}%` })));
        }
        if (p.jevLatencyMs != null) fact('Latency', fmtMs(p.jevLatencyMs), true);
        if (p.jevCostUsd != null) fact('Jev cost', fmtUsd(p.jevCostUsd), true);
      }
      fact('Decision', p.decisionId, true);
      fact('Dispatch', p.dispatchId, true);
      fact('Matched by', p.matchSource, true);
    } else {
      fact('Status', HARNESS[k].label);
      fact('Matched by', p.matchSource, true);
      fact('Committed', fullDate(c.committedAt));
      if (S.tracking) fact('Tracking since', fullDate(S.tracking));
    }

    const factors = (p.reasonFactors || []).filter(Boolean);
    const traceSec = h('section', { class: 'd-sec' },
      h('h4', null, isHarnessKey(k) ? 'Governor decision trace' : 'Provenance'),
      facts.length ? h('dl', { class: 'facts' }, ...facts) : h('p', { class: 'd-empty', text: 'No decision fields were recorded.' }));
    const factorSec = isHarnessKey(k) ? h('section', { class: 'd-sec' },
      h('h4', null, 'Reason factors ', h('span', { class: 'n', text: factors.length ? String(factors.length) : '' })),
      factors.length ? h('ul', { class: 'factors' }, ...factors.map((t) => h('li', { text: t }))) : h('p', { class: 'd-empty', text: 'The decision recorded no individual factors.' })) : null;
    const pr = p.mergedPr;
    const mergeSec = pr ? h('section', { class: 'd-sec' },
      h('h4', { text: pr.number ? `Merged PR #${pr.number}` : 'Merge commit' }),
      h('p', { class: 'd-empty', text: `${pr.attributedCount} of ${commitCountLabel(pr.commitCount)} recorded` }),
      h('h4', { text: 'Constituent commits' }),
      h('ul', { class: 'constituent-shas' }, ...(c.mergeConstituentShas || []).map((sha) =>
        h('li', { class: 'chip mono', title: sha, text: sha.slice(0, 8) }))),
      p.contributors?.length > 1 ? contributorBreakdown(p.contributors) : null) : null;
    const bodySec = body ? h('section', { class: 'd-sec' }, h('h4', null, 'Commit message'), h('pre', { class: 'body-text', text: body })) : null;

    const files = (d && Array.isArray(d.files)) ? d.files : [];
    const maxChange = Math.max(1, ...files.map((f) => (Number(f.insertions) || 0) + (Number(f.deletions) || 0)));
    const filesSec = h('section', { class: 'd-sec' },
      h('h4', null, 'Changed files ', h('span', { class: 'n', text: files.length ? String(files.length) : '' })),
      files.length ? h('ul', { class: 'files' }, ...files.map((f) => {
        const ins = Number(f.insertions) || 0, del = Number(f.deletions) || 0;
        const path = String(f.path || '');
        const cut = path.lastIndexOf('/');
        const st = String(f.status || 'M').charAt(0).toUpperCase();
        const width = ((ins + del) / maxChange) * 100;
        return h('li', { class: 'file' },
          h('span', { class: 'fstat', dataset: { s: st, tip: ({ A: 'Added', D: 'Deleted', R: 'Renamed', M: 'Modified', C: 'Copied' })[st] || f.status } , text: st }),
          h('span', { class: 'fpath', title: path },
            cut >= 0 ? h('span', { class: 'dir' }, h('bdi', { text: path.slice(0, cut + 1) })) : null,
            h('span', { class: 'base', text: cut >= 0 ? path.slice(cut + 1) : path })),
          h('span', { class: 'fnums' }, h('span', { class: 'add', text: `+${fmtInt(ins)}` }), h('span', { class: 'del', text: `−${fmtInt(del)}` })),
          h('span', { class: 'fbar', 'aria-hidden': 'true', style: { width: `${Math.max(6, width)}%` } },
            ins ? h('span', { class: 'a', style: { flex: String(ins) } }) : null,
            del ? h('span', { class: 'd', style: { flex: String(del) } }) : null));
      })) : h('p', { class: 'd-empty', text: 'No file list is available for this commit.' }));

    return h('div', { class: 'd-grid' },
      h('div', null, bodySec, mergeSec, traceSec, factorSec),
      h('div', null, filesSec));
  }

  // ── Timeline render with FLIP ──────────────────────────────────────────────
  function measure(els) {
    const m = new Map();
    for (const el of els) if (el && el.isConnected) m.set(el, el.getBoundingClientRect());
    return m;
  }
  const inView = (r) => r.bottom > -40 && r.top < window.innerHeight + 40;
  function flip(before, els, onEnter) {
    if (!animOK()) return;
    for (const el of els) {
      const a = before.get(el);
      if (!el.isConnected) continue;
      const b = el.getBoundingClientRect();
      if (!a) { if (inView(b) && onEnter) onEnter(el); continue; }
      const dx = a.left - b.left, dy = a.top - b.top;
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
      if (!inView(a) && !inView(b)) continue;
      el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], { duration: 420, easing: EASE });
    }
  }
  function fadeIn(el) {
    el.animate([{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }], { duration: 280, easing: EASE });
  }
  function arrive(el) {
    el.animate([
      { opacity: 0, transform: 'translateY(-20px) scale(0.985)' },
      { opacity: 1, transform: 'none' },
    ], { duration: 620, easing: SPRING, fill: 'backwards' });
  }
  function staggerIn(els) {
    if (!animOK()) return;
    els.slice(0, STAGGER_CAP).forEach((el, i) => {
      el.animate([{ opacity: 0, transform: 'translateY(10px)' }, { opacity: 1, transform: 'none' }],
        { duration: 520, delay: i * 40, easing: EASE, fill: 'backwards' });
    });
  }

  function renderTimeline({ arrivals = null, initial = false } = {}) {
    const stream = $.stream;
    stream.setAttribute('aria-busy', 'false');
    const all = sortedCommits();
    const list = all.filter(matches);
    $.countBadge.textContent = anyFilter() ? `${fmtInt(list.length)} of ${fmtInt(all.length)} commits` : `${fmtInt(all.length)} commits`;

    const tracked = [...stream.querySelectorAll('.commit, .group-head')];
    const before = initial ? null : measure(tracked);

    const shown = list.slice(0, S.limit);
    const now = Date.now();
    const byGroup = new Map();
    for (const c of shown) {
      const g = groupOf(c.committedAt, now);
      if (!byGroup.has(g)) byGroup.set(g, []);
      byGroup.get(g).push(c);
    }
    S.groupSig = shown.map((c) => groupOf(c.committedAt, now)[0]).join('');

    const sections = [];
    const liveEls = [];
    for (const g of GROUPS) {
      const items = byGroup.get(g.key);
      if (!items) continue;
      let ge = S.groupEls.get(g.key);
      if (!ge) {
        const count = h('span', { class: 'n' });
        const head = h('h3', { class: 'group-head' }, h('span', { text: g.label }), count);
        const ol = h('ol', { class: 'rail' });
        ge = { section: h('section', { class: 'group', dataset: { group: g.key }, 'aria-label': g.label }, head, ol), head, ol, count };
        S.groupEls.set(g.key, ge);
      }
      ge.count.textContent = String(items.length);
      const lis = items.map((c) => {
        const entry = S.cards.get(keyOf(c)) || buildCommit(c);
        return entry.li;
      });
      ge.ol.replaceChildren(...lis);
      sections.push(ge.section);
      liveEls.push(ge.head, ...lis);
    }

    const extra = [];
    if (!list.length) {
      extra.push(all.length
        ? h('div', { class: 'empty' }, h('h3', { text: 'Nothing matches' }), h('p', { text: 'No commits fit the current filters.' }),
          h('button', { type: 'button', class: 'btn', text: 'Clear filters', onclick: clearFilters }))
        : h('div', { class: 'empty' }, h('h3', { text: 'Quiet on the wire' }), h('p', { text: 'No commits loaded yet. New commits will glide in here the moment they land.' })));
    } else if (list.length > shown.length) {
      extra.push(h('div', { class: 'more-row' }, h('button', {
        type: 'button', class: 'btn',
        text: `Show ${fmtInt(Math.min(PAGE, list.length - shown.length))} more · ${fmtInt(list.length - shown.length)} hidden`,
        onclick: () => { S.limit += PAGE; renderTimeline(); },
      })));
    }
    stream.replaceChildren(...sections, ...extra);

    if (initial) { staggerIn(liveEls.filter((el) => el.classList.contains('commit'))); return; }
    flip(before, liveEls, (el) => {
      if (arrivals && el.dataset.key && arrivals.has(el.dataset.key)) arrive(el);
      else fadeIn(el);
    });
    if (arrivals) {
      for (const key of arrivals) {
        const entry = S.cards.get(key);
        if (!entry || !entry.li.isConnected) continue;
        entry.li.classList.remove('is-new');
        void entry.li.offsetWidth;
        entry.li.classList.add('is-new');
        clearTimeout(entry.newTimer);
        entry.newTimer = setTimeout(() => entry.li.classList.remove('is-new'), 2600);
      }
    }
  }

  // Keep relative times honest; regroup when a commit ages out of "Just now".
  function tick() {
    document.querySelectorAll('[data-ts]').forEach((el) => {
      const t = (el.dataset.prefix || '') + rel(el.dataset.ts);
      if (el.textContent !== t) el.textContent = t;
    });
    renderFreshness();
    if (S.generatedAt) $.footGenerated.textContent = `Snapshot ${rel(S.generatedAt)}`;
    if (!S.loaded) return;
    const now = Date.now();
    const shown = sortedCommits().filter(matches).slice(0, S.limit);
    const sig = shown.map((c) => groupOf(c.committedAt, now)[0]).join('');
    if (sig !== S.groupSig) {
      for (const entry of S.cards.values()) setClock(entry);
      renderTimeline();
    }
  }

  // ── Data intake ────────────────────────────────────────────────────────────
  async function fetchJSON(url, opts) {
    const res = await fetch(url, Object.assign({ headers: { Accept: 'application/json' }, cache: 'no-store' }, opts));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const type = res.headers.get('content-type') || '';
    return type.includes('json') ? res.json() : {};
  }

  function upsertCommit(c, refreshDetail = false) {
    if (!c || !c.sha || !c.projectKey) return false;
    const key = keyOf(c);
    const previous = S.commits.get(key);
    const known = Boolean(previous);
    S.commits.set(key, c);
    if (known) {
      const changed = JSON.stringify(previous) !== JSON.stringify(c);
      if (S.hosted && (changed || refreshDetail)) S.detail.delete(key);
      // Data refresh for a known commit: rebuild its card so badges stay truthful.
      const entry = S.cards.get(key);
      if (entry && (changed || refreshDetail)) {
        const wasOpen = entry.open;
        entry.drawerBody.replaceChildren();
        S.cards.delete(key);
        const fresh = buildCommit(c);
        if (entry.li.isConnected) entry.li.replaceWith(fresh.li);
        if (wasOpen) toggleDrawer(fresh);
      }
    }
    return !known;
  }
  function upsertProject(p) {
    if (p && p.key) S.projects.set(p.key, p);
  }

  // ── Light-Pole Stopwatch (local feed only; the public snapshot never carries it) ──
  const SW_STAGES = ['queued', 'building', 'testing', 'qa', 'deploying', 'live'];
  function fmtClock(ms) {
    const total = Math.max(0, Math.round(Number(ms) / 1000));
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
  }
  function renderStopwatch() {
    const runs = S.stopwatch;
    $.swBlock.hidden = S.publicView || !Array.isArray(runs) || runs.length === 0;
    if ($.swBlock.hidden) { $.swList.replaceChildren(); return; }
    const now = Date.now();
    $.swList.replaceChildren(...runs.map((run) => {
      const elapsed = Number.isFinite(run.elapsedMs) ? run.elapsedMs : now - ts(run.startedAt);
      const outcome = run.outcome || 'running';
      const stages = SW_STAGES.filter((stage) => Number.isFinite(run.stageDurationsMs?.[stage]) && (run.stageDurationsMs[stage] > 0
        || (run.marks || []).some((m) => m.stage === stage && Number.isFinite(m.durationMs))));
      return h('li', { class: 'swrun', dataset: { outcome, priority: run.priority } },
        h('span', { class: 'swclock num', text: fmtClock(elapsed), title: 'Elapsed turnaround (m:ss)' }),
        h('span', { class: `swbadge is-${run.priority === 'express' ? 'express' : 'normal'}`, text: run.priority === 'express' ? 'EXPRESS' : 'NORMAL' }),
        h('span', { class: 'swlabel', text: run.label || run.id }),
        run.repo ? h('span', { class: 'swrepo', text: run.repo }) : null,
        h('span', { class: 'swstages' }, stages.map((stage) => {
          const tested = (run.marks || []).find((m) => m.stage === stage && m.source);
          return h('span', { class: 'swchip', dataset: { stage }, text: `${stage} ${fmtClock(run.stageDurationsMs[stage])}${tested ? ` · ${tested.source}` : ''}` });
        })),
        h('span', { class: 'swoutcome', text: outcome }));
    }));
  }
  async function pollStopwatch() {
    if (S.stopwatch === null || S.publicView || document.hidden) return;
    try {
      const data = await fetchJSON(`${API}/stopwatch`);
      if (Array.isArray(data.stopwatch)) { S.stopwatch = data.stopwatch; renderStopwatch(); }
    } catch { /* The next poll retries. */ }
  }

  function fmtScorePct(v) { return Number.isFinite(v) ? `${v.toFixed(1)}%` : '—'; }
  function renderScorecard() {
    const sc = S.scorecard;
    const tiers = Array.isArray(sc?.byTier) ? sc.byTier : [];
    const models = Array.isArray(sc?.byModel) ? sc.byModel : [];
    $.scBlock.hidden = S.publicView || !sc || (!tiers.length && !models.length);
    if ($.scBlock.hidden) {
      $.scMeta.textContent = '';
      $.scBody.replaceChildren();
      return;
    }
    const meta = [
      `${sc.windowDays || 30}d window`,
      `${sc.attributedCommits ?? 0} attributed / ${sc.totalCommits ?? 0} landed commits`,
      `${sc.totalQaPasses ?? 0} QA passes (${sc.qaCoveredCommits ?? 0} covered)`
    ].join(' · ');
    $.scMeta.textContent = meta;

    const children = [];
    if (tiers.length) {
      children.push(h('div', { class: 'sc-tiers' }, tiers.map((row) =>
        h('div', { class: 'sc-tier', dataset: { signal: row.routingSignal || 'neutral' } },
          h('div', { class: 'sc-tier-head' },
            h('span', { class: 'sc-tier-name', text: row.tier }),
            h('span', { class: `sc-signal is-${row.routingSignal || 'neutral'}`, text: (row.routingSignal || 'neutral').replace('_', ' ') })),
          h('div', { class: 'sc-tier-stats num' },
            h('span', { text: `Clean ${fmtScorePct(row.cleanFirstPassRatePct)}` }),
            h('span', { text: `QA ${fmtScorePct(row.qaPassRatePct)}` }),
            h('span', { text: `Rework ${fmtScorePct(row.reworkRatePct)}` }),
            h('span', { text: `n=${row.commits ?? 0}` }))))));
    }
    if (models.length) {
      const head = h('thead', null, h('tr', null,
        ['Tier', 'Model', 'n', 'Clean', 'QA', 'Rework', 'Regr', 'Score', 'Mult', 'Signal']
          .map((label) => h('th', { scope: 'col', text: label }))));
      const body = h('tbody', null, models.map((row) =>
        h('tr', null,
          h('td', { class: 'sc-mono', text: row.tier || '—' }),
          h('td', { class: 'sc-mono', text: row.effort ? `${row.modelId}:${row.effort}` : (row.modelId || '—') }),
          h('td', { class: 'num', text: String(row.commits ?? 0) }),
          h('td', { class: 'num', text: fmtScorePct(row.cleanFirstPassRatePct) }),
          h('td', { class: 'num', text: fmtScorePct(row.qaPassRatePct) }),
          h('td', { class: 'num', text: fmtScorePct(row.reworkRatePct) }),
          h('td', { class: 'num', text: fmtScorePct(row.regressionRatePct) }),
          h('td', { class: 'num', text: Number.isFinite(row.qualityScore) ? row.qualityScore.toFixed(1) : '—' }),
          h('td', { class: 'num', text: Number.isFinite(row.routingMultiplier) ? `${row.routingMultiplier.toFixed(3)}x` : '1.000x' }),
          h('td', null, h('span', { class: `sc-signal is-${row.routingSignal || 'neutral'}`, text: (row.routingSignal || 'neutral').replace('_', ' ') })))));
      children.push(h('div', { class: 'sc-table-wrap' }, h('table', { class: 'sc-table' }, head, body)));
    }
    $.scBody.replaceChildren(...children);
  }

  function applySnapshot(snap, { animateNew = false, refreshDetails = false } = {}) {
    if (snap.revision < S.revision || (S.lastPublishedAt && ts(snap.lastPublishedAt) < ts(S.lastPublishedAt))) return;
    S.revision = snap.revision || S.revision;
    S.hosted = 'hubStale' in snap;
    S.publicView = snap.publicView?.enabled === true;
    S.generatedAt = snap.generatedAt || null;
    S.lastPublishedAt = snap.lastPublishedAt || null;
    S.hubStale = snap.hubStale === true;
    S.swarmActivity = snap.swarmActivity || null;
    if (Array.isArray(snap.stopwatch)) S.stopwatch = snap.stopwatch;
    if (S.publicView) S.scorecard = null;
    else if (snap.scorecard && typeof snap.scorecard === 'object') S.scorecard = snap.scorecard;
    $.timelineNote.hidden = !S.publicView;
    if ('trackingStartedAt' in snap) S.tracking = snap.trackingStartedAt;
    S.hosts = Array.isArray(snap.hosts) ? snap.hosts : S.hosts;
    S.stats = snap.stats || null;
    let projectRemoved = false;
    if (Array.isArray(snap.projects)) {
      const keep = new Set(snap.projects.map((p) => p.key));
      for (const k of S.projects.keys()) {
        if (keep.has(k)) continue;
        S.projects.delete(k);
        S.pcards.get(k)?.el.remove();
        S.pcards.delete(k);
        projectRemoved = true;
      }
      snap.projects.forEach(upsertProject);
      if (S.filters.project && !S.projects.has(S.filters.project)) S.filters.project = null;
    }
    const fresh = [];
    if (Array.isArray(snap.commits)) {
      const keep = new Set(snap.commits.map(keyOf));
      for (const key of S.commits.keys()) {
        if (keep.has(key)) continue;
        const entry = S.cards.get(key);
        if (entry) {
          if (entry.open) toggleDrawer(entry);
          entry.drawerBody.replaceChildren();
          entry.li.remove();
        }
        S.commits.delete(key);
        S.cards.delete(key);
        S.detail.delete(key);
      }
    }
    for (const c of snap.commits || []) {
      if (upsertCommit(c, S.hosted && (projectRemoved || refreshDetails))) fresh.push(keyOf(c));
    }
    const pruned = reconcileFilters({ pruneMissing: S.urlPendingReconcile || projectRemoved });
    S.urlPendingReconcile = false;
    if (pruned) syncUrl();
    const first = !S.loaded;
    S.loaded = true;
    renderFreshness();
    renderHosts();
    renderStopwatch();
    renderScorecard();
    renderKpis();
    renderProjects({ initial: first });
    renderFilters();
    renderFocus();
    const matchingFresh = fresh.filter((key) => {
      const item = S.commits.get(key);
      return item && matches(item);
    });
    const hiddenFresh = fresh.length - matchingFresh.length;
    const arrivals = animateNew && !first && matchingFresh.length > 0 && matchingFresh.length <= 6 ? new Set(matchingFresh) : null;
    renderTimeline({ initial: first, arrivals });
    if (arrivals) noteArrivals(arrivals.size, true);
    if (animateNew && !first && hiddenFresh > 0) noteArrivals(hiddenFresh, false);
  }

  async function loadSnapshot(opts) {
    const snap = await fetchJSON(`${API}/snapshot`);
    applySnapshot(snap || {}, opts);
  }

  function showLoadError(err) {
    const msg = err && err.message ? err.message : 'network error';
    const panel = (where) => h('div', { class: 'err-panel', role: 'alert' },
      h('div', null, h('strong', { text: 'The feed server is not answering. ' }), h('span', { text: `(${msg}) ${where}` })),
      h('button', { type: 'button', class: 'btn', text: 'Try again', onclick: () => boot2() }));
    $.pgrid.replaceChildren(panel('Projects will appear once it responds.'));
    $.stream.replaceChildren(panel('The timeline will fill in automatically.'));
    $.pgrid.setAttribute('aria-busy', 'false');
    $.stream.setAttribute('aria-busy', 'false');
  }

  // ── Live events ────────────────────────────────────────────────────────────
  function connect() {
    if (S.paused) return;
    pauseWhenHidden();
    clearTimeout(S.retryTimer);
    if (S.es) { try { S.es.close(); } catch { /* ignore */ } }
    if (typeof EventSource !== 'function') { setLive('offline', 'This browser cannot open a live stream.'); return; }
    setLive(S.connectedOnce ? 'reconnecting' : 'connecting');
    let es;
    try { es = new EventSource(`${API}/events`); } catch { scheduleReconnect(); return; }
    S.es = es;
    es.onopen = () => {
      if (es !== S.es) return;
      S.backoff = 1000;
      S.lastBeat = Date.now();
      setLive('live');
      if (S.hosted && S.loaded) loadSnapshot({ animateNew: true }).catch(() => {});
    };
    es.onerror = () => {
      if (es !== S.es) return;
      if (es.readyState === EventSource.CLOSED) scheduleReconnect();
      else setLive('reconnecting');
    };
    const on = (name, fn) => es.addEventListener(name, (ev) => {
      if (es !== S.es) return;
      S.lastBeat = Date.now();
      if ($.live.dataset.state !== 'live') setLive('live');
      let data = {};
      try { data = ev.data ? JSON.parse(ev.data) : {}; } catch { return; }
      if (data?.revision < S.revision) return;
      if (data?.revision) S.revision = data.revision;
      try { fn(data || {}); } catch (err) { console.error(`[commit-pulse] ${name} handler failed`, err); }
    });
    on('connected', (d) => {
      if ('trackingStartedAt' in d) S.tracking = d.trackingStartedAt;
      // A reconnect may have missed commits: catch up quietly from the snapshot.
      loadSnapshot({ animateNew: true }).catch(() => {});
      S.connectedOnce = true;
    });
    on('commit', onCommit);
    on('commit_updated', onCommit);
    on('snapshot', (snapshot) => applySnapshot(snapshot, { animateNew: true, refreshDetails: true }));
    on('project_updated', (d) => {
      if (d.project) upsertProject(d.project);
      if (d.stats) S.stats = d.stats;
      renderKpis();
      renderProjects({ pulse: d.project ? { key: d.project.key, h: dominantHarness(d.project) } : null });
      renderFilters();
      renderFocus();
    });
    on('hosts_updated', (d) => {
      if (Array.isArray(d.hosts)) S.hosts = d.hosts;
      if (d.stats) S.stats = d.stats;
      if ('swarmActivity' in d) S.swarmActivity = d.swarmActivity;
      if (d.lastPublishedAt) {
        S.lastPublishedAt = d.lastPublishedAt;
        S.hubStale = false;
      }
      renderFreshness();
      renderHosts();
      renderKpis();
      renderFilters();
    });
    on('heartbeat', (d) => {
      if (d.generatedAt) S.generatedAt = d.generatedAt;
      if ('lastPublishedAt' in d) S.lastPublishedAt = d.lastPublishedAt;
      if ('hubStale' in d) S.hubStale = d.hubStale === true;
      renderFreshness();
      if (!('hubStale' in d)) return;
      S.connectedOnce = true;
      if (!S.loaded) {
        loadSnapshot().catch(() => {});
      } else if (Array.isArray(d.hosts) && JSON.stringify(d.hosts) !== JSON.stringify(S.hosts)) {
        S.hosts = d.hosts;
        renderHosts();
        renderFilters();
      }
    });
  }

  // A hosted tab left in the background holds a stream open and reloads the snapshot on every
  // rotation. Close it after a minute out of sight; returning to the tab catches up.
  function pauseWhenHidden() {
    if (!S.hosted || !document.hidden || S.pauseTimer) return;
    S.pauseTimer = setTimeout(() => {
      S.pauseTimer = 0;
      if (!document.hidden) return;
      S.paused = true;
      clearTimeout(S.retryTimer);
      if (S.es) { S.es.close(); S.es = null; }
      setLive('paused');
    }, HIDDEN_PAUSE_MS);
  }
  function resumeWhenVisible() {
    clearTimeout(S.pauseTimer);
    S.pauseTimer = 0;
    if (!S.paused) return;
    S.paused = false;
    connect();
  }

  function scheduleReconnect() {
    if (S.es) { try { S.es.close(); } catch { /* ignore */ } S.es = null; }
    const wait = S.backoff;
    S.backoff = Math.min(S.backoff * 2, 30000);
    setLive('offline', `Feed server unreachable. Retrying in ${Math.round(wait / 1000)}s.`);
    clearTimeout(S.retryTimer);
    S.retryTimer = setTimeout(connect, wait);
  }

  function onCommit(d) {
    const c = d.commit;
    if (!c) return;
    if (d.project) upsertProject(d.project);
    if (d.stats) S.stats = d.stats;
    const isNew = upsertCommit(c);
    renderKpis();
    const k = classKey(c);
    renderProjects({ pulse: isNew ? { key: c.projectKey, h: k } : null });
    renderFilters();
    renderFocus();
    const key = keyOf(c);
    const matched = matches(c);
    renderTimeline({ arrivals: isNew && matched ? new Set([key]) : null });
    if (isNew) noteArrivals(1, matched);
  }

  function noteArrivals(n, visible = true) {
    if (visible && window.scrollY > SCROLL_PILL_AT) {
      S.unseen += n;
      $.newPillText.textContent = `${S.unseen} new commit${S.unseen === 1 ? '' : 's'}`;
      if ($.newPill.hidden) $.newPill.hidden = false;
    }
    if (!visible || document.hidden) {
      S.hiddenArrivals += n;
      if (document.hidden) document.title = `(${S.hiddenArrivals}) Commit Pulse · Usage Governor`;
    }
  }
  function clearUnseen() {
    S.unseen = 0;
    $.newPill.hidden = true;
  }

  // ── Actions ────────────────────────────────────────────────────────────────
  async function refresh() {
    if ($.refresh.classList.contains('is-busy')) return;
    $.refresh.classList.add('is-busy');
    $.refresh.setAttribute('aria-busy', 'true');
    try {
      await fetchJSON(`${API}/refresh`, { method: 'POST' });
      await loadSnapshot({ animateNew: true });
      toast(S.hosted ? 'Feed refreshed.' : 'Rescanned. Feed is up to date.');
    } catch (err) {
      toast(`Refresh failed: ${err && err.message ? err.message : 'network error'}`, 'error');
    } finally {
      $.refresh.classList.remove('is-busy');
      $.refresh.removeAttribute('aria-busy');
    }
  }

  function toggleTheme() {
    const next = root.dataset.theme === 'light' ? 'dark' : 'light';
    const apply = () => {
      root.dataset.theme = next;
      try { localStorage.setItem(THEME_KEY, next); } catch { /* private mode */ }
      syncThemeButton();
    };
    if (document.startViewTransition && animOK()) document.startViewTransition(apply);
    else apply();
  }
  function syncThemeButton() {
    const light = root.dataset.theme === 'light';
    $.theme.setAttribute('aria-label', light ? 'Switch to dark theme' : 'Switch to light theme');
    $.theme.setAttribute('aria-pressed', String(light));
  }

  // ── Boot ───────────────────────────────────────────────────────────────────
  function grab() {
    const id = (x) => document.getElementById(x);
    $ = {
      live: id('live'), liveLabel: id('live-label'), freshness: id('freshness'), hosts: id('hosts'), refresh: id('refresh'), theme: id('theme'),
      viewbar: id('viewbar'), rangeFilter: id('range-filter'), customRange: id('custom-range'),
      rangeFrom: id('range-from'), rangeTo: id('range-to'),
      filtersToggle: id('filters-toggle'), filtersToggleLabel: id('filters-toggle-label'),
      resetFilters: id('reset-filters'), facetsPanel: id('facets-panel'),
      repoFilter: id('repo-filter'), authorFilter: id('author-filter'), typeFilter: id('type-filter'), modelFilter: id('model-filter'),
      kpiCommits: id('kpi-commits'), kpiCommitsScope: id('kpi-commits-scope'), kpiCommitsFoot: id('kpi-commits-foot'),
      kpiProjects: id('kpi-projects'), kpiProjectsScope: id('kpi-projects-scope'), kpiProjectsFoot: id('kpi-projects-foot'),
      kpiGoverned: id('kpi-governed'), kpiGovernedPct: id('kpi-governed-pct'), kpiGovernedMeter: id('kpi-governed-meter'), kpiGovernedFoot: id('kpi-governed-foot'),
      kpiOffloaded: id('kpi-offloaded'), kpiOffloadedPct: id('kpi-offloaded-pct'), kpiOffloadedMeter: id('kpi-offloaded-meter'), kpiOffloadedFoot: id('kpi-offloaded-foot'),
      harnessBar: id('harness-bar'), harnessLegend: id('harness-legend'), harnessTotal: id('kpi-harness-total'),
      pgrid: id('pgrid'), projectsNote: id('projects-note'),
      swBlock: id('stopwatch-block'), swList: id('stopwatch-list'),
      scBlock: id('scorecard-block'), scMeta: id('scorecard-meta'), scBody: id('scorecard-body'),
      timeline: id('timeline'), timelineNote: id('timeline-note'), search: id('search'), statusFilter: id('status-filter'), harnessFilter: id('harness-filter'), hostFilter: id('host-filter'),
      focusRow: id('focus-row'), stream: id('stream'), countBadge: id('count-badge'),
      newPill: id('new-pill'), newPillText: id('new-pill-text'), tip: id('tip'), toasts: id('toasts'),
      footTracking: id('foot-tracking'), footGenerated: id('foot-generated'), cmdbar: id('cmdbar'),
    };
  }

  function wire() {
    $.refresh.addEventListener('click', refresh);
    $.theme.addEventListener('click', toggleTheme);
    syncThemeButton();
    wireTips();

    $.rangeFrom.addEventListener('change', () => setCustomRange($.rangeFrom.value, $.rangeTo.value));
    $.rangeTo.addEventListener('change', () => setCustomRange($.rangeFrom.value, $.rangeTo.value));
    $.repoFilter.addEventListener('change', () => setProject($.repoFilter.value));
    $.authorFilter.addEventListener('change', () => setAuthor($.authorFilter.value));
    $.typeFilter.addEventListener('change', () => setType($.typeFilter.value));
    $.modelFilter.addEventListener('change', () => setModel($.modelFilter.value));
    $.resetFilters.addEventListener('click', clearFilters);
    $.filtersToggle.addEventListener('click', () => {
      S.facetsOpen = !S.facetsOpen;
      $.filtersToggle.setAttribute('aria-expanded', String(S.facetsOpen));
      $.viewbar.classList.toggle('is-facets-open', S.facetsOpen);
    });

    let qTimer = 0;
    $.search.addEventListener('input', () => {
      clearTimeout(qTimer);
      qTimer = setTimeout(() => {
        S.filters.q = $.search.value.trim();
        applyFilterChange();
      }, 90);
    });
    $.search.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        $.search.value = '';
        S.filters.q = '';
        applyFilterChange();
        $.search.blur();
      }
    });
    document.addEventListener('keydown', (e) => {
      const t = e.target;
      const typing = t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
      if (e.key === '/' && !typing && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        $.search.focus();
        $.search.select();
      } else if (e.key === 'Escape' && !typing && anyFilter()) {
        clearFilters();
      }
    });

    $.newPill.addEventListener('click', () => {
      clearUnseen();
      const top = $.timeline.getBoundingClientRect().top + window.scrollY - ($.cmdbar.offsetHeight || 0) - 8;
      window.scrollTo({ top: Math.max(0, top), behavior: reduced() ? 'auto' : 'smooth' });
    });
    window.addEventListener('scroll', () => { if (window.scrollY <= SCROLL_PILL_AT && S.unseen) clearUnseen(); }, { passive: true });

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) { pauseWhenHidden(); return; }
      S.hiddenArrivals = 0;
      document.title = 'Commit Pulse · Usage Governor';
      resumeWhenVisible();
      tick();
    });
    window.addEventListener('online', () => connect());
    window.addEventListener('offline', () => { if (!S.paused) setLive('offline', 'This device is offline.'); });

    const setHeader = () => root.style.setProperty('--header-h', `${$.cmdbar.offsetHeight}px`);
    setHeader();
    if (typeof ResizeObserver === 'function') new ResizeObserver(setHeader).observe($.cmdbar);
    else window.addEventListener('resize', setHeader);

    setInterval(tick, 15000);
    setInterval(pollStopwatch, 8000);
    // Watchdog: a silent stream (no event or heartbeat for 75s) is treated as dead.
    setInterval(() => {
      if (S.es && $.live.dataset.state === 'live' && Date.now() - S.lastBeat > 75000) {
        setLive('reconnecting');
        connect();
      }
    }, 10000);
  }

  async function boot2() {
    try {
      await loadSnapshot();
    } catch (err) {
      showLoadError(err);
    }
  }

  function boot() {
    grab();
    readUrlState();
    wire();
    renderFilters();
    renderFocus();
    boot2().then(connect);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
})();
