/* ═══════════════════════════════════════════════════════════════
   Jack's Pokémon Collection — client
   ═══════════════════════════════════════════════════════════════ */

'use strict';

// ── STATE ────────────────────────────────────────────────────────

const state = {
  cards: [],
  stats: {},
  pricing: { conditions: [], fx: null },
  view: 'collection',
  layout: localStorage.getItem('layout') || 'grid',
  sort: { key: 'value', dir: 'desc' },
  query: '',
  openCardId: null,
  chartDays: 30,
  heroRange: 30,
  scanQueue: 0,
  scanned: [],
  // Which sets are open in the Sets view. A set expands where it stands
  // instead of throwing you back to the Collection view with a search applied.
  openSets: new Set(),
  // Which cut of the collection the Sets tab is showing: how the cards were
  // sold, or how they play.
  grouping: localStorage.getItem('grouping') === 'types' ? 'types' : 'sets',
  openTypes: new Set(),
};

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};

// ── FORMATTING ───────────────────────────────────────────────────

const money = (n) => {
  const v = Number(n);
  if (!Number.isFinite(v)) return '—';
  return v.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
};

/** Compact form for headline figures: $1.2k reads better than $1,234.56 in a tile. */
const moneyShort = (n) => {
  const v = Number(n) || 0;
  if (Math.abs(v) >= 10000) return '$' + (v / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
  return money(v);
};

const pct = (current, previous) => {
  if (!current || !previous) return null;
  return ((current - previous) / previous) * 100;
};

const trendClass = (p) => (p === null || Math.abs(p) < 0.05 ? 'flat' : p > 0 ? 'up' : 'down');
const trendText = (p) => {
  if (p === null) return '—';
  if (Math.abs(p) < 0.05) return '0.0%';
  return `${p > 0 ? '↑' : '↓'} ${Math.abs(p).toFixed(1)}%`;
};

const timeAgo = (ts) => {
  if (!ts) return 'never';
  const s = (Date.now() - new Date(ts).getTime()) / 1000;
  if (s < 90) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
};

/** Turn a source key like `pokemontcg_tcgplayer` into something a human reads. */
const sourceLabel = (key) => {
  if (!key) return 'Unknown';
  return String(key)
    .replace(/_/g, ' ')
    .replace(/\btcgplayer\b/gi, 'TCGplayer')
    .replace(/\bcardmarket\b/gi, 'Cardmarket')
    .replace(/\bpokemontcg\b/gi, 'Pokémon TCG API')
    .replace(/\btcgdex\b/gi, 'TCGdex')
    .replace(/\bjusttcg\b/gi, 'JustTCG')
    .replace(/\bscrydex\b/gi, 'Scrydex')
    .replace(/\bconsensus\b/gi, 'consensus')
    .replace(/^./, (c) => c.toUpperCase());
};

// ── TOASTS ───────────────────────────────────────────────────────

function toast(message, kind = 'info', ms = 3600) {
  const node = el('div', 'toast');
  node.append(el('span', null, message));
  node.dataset.kind = kind;
  $('toasts').appendChild(node);
  setTimeout(() => {
    node.classList.add('out');
    setTimeout(() => node.remove(), 260);
  }, ms);
}

const buzz = (ms) => { try { navigator.vibrate?.(ms); } catch { /* unsupported */ } };

// ── ICONS ────────────────────────────────────────────────────────
// Line icons rather than emoji: emoji are colourful, inconsistent between
// platforms, and fight a monochrome interface.

const ICON_PATHS = {
  card: '<rect x="4" y="2.5" width="16" height="19" rx="2.5"/><path d="M8 8h8M8 12h5"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  camera: '<path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/>',
  lock: '<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
};

/** Returns an <svg> element; callers treat it like any other node. */
function icon(name, size = 22) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.6');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.innerHTML = ICON_PATHS[name] || ICON_PATHS.card;
  return svg;
}

/**
 * What stands in when there is no picture worth showing.
 *
 * A blank card icon says "something is missing" and nothing else. Naming the
 * card says which card is missing its picture, which is the thing you actually
 * want to know when you are looking at a wall of them — and it means every tile
 * in the collection is legible, even the ones no database could illustrate.
 */
function cardPlaceholder(card) {
  const wrap = el('div', 'ph');
  wrap.appendChild(icon('card', 22));
  if (card?.card_name) {
    const name = el('div', 'ph-name');
    name.textContent = card.card_name;
    wrap.appendChild(name);
    if (card.card_number) {
      const num = el('div', 'ph-num');
      num.textContent = card.card_number;
      wrap.appendChild(num);
    }
  }
  return wrap;
}

// ── API ──────────────────────────────────────────────────────────

async function api(path, options) {
  const res = await fetch(path, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options?.headers || {}) },
  });
  // Live events now travel with the response that caused them (Workers
  // build: no long-lived event stream) — replay them through the same
  // handler the EventSource used to feed.
  window.WorkerTools?.replayFrom(res);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body;
}

async function loadCollection() {
  let data;
  try {
    data = await api('/api/portfolio');
  } catch (err) {
    toast(`Could not reach the server: ${err.message}`, 'error');
    return;
  }

  state.cards = data.cards || [];
  state.stats = data.stats || {};
  state.pricing = data.pricing || state.pricing;

  // Deliberately not awaited: the source photos are a side panel, and the
  // collection should not wait on them to draw.
  loadSourcePhotos();

  // Drawing is separate from loading. A rendering fault is a bug in the app,
  // not a problem with the collection, and saying so sends you looking in the
  // wrong place.
  try {
    render();
  } catch (err) {
    console.error('Render failed:', err);
    toast('Something went wrong drawing the page — reloading', 'error', 2500);
    ensureFreshBuild();
    return;
  }
  checkForSplitRows();
}

// ── THEME ────────────────────────────────────────────────────────

function applyTheme(mode) {
  if (mode === 'auto') {
    document.documentElement.removeAttribute('data-theme');
    localStorage.removeItem('theme');
  } else {
    document.documentElement.setAttribute('data-theme', mode);
    localStorage.setItem('theme', mode);
  }
  syncThemeButtons();
}

function currentTheme() {
  return localStorage.getItem('theme') || 'auto';
}

function syncThemeButtons() {
  const mode = currentTheme();
  document.querySelectorAll('[data-theme-set]').forEach((b) => {
    b.classList.toggle('active', b.dataset.themeSet === mode);
  });
}

$('themeBtn').addEventListener('click', () => {
  const resolved = document.documentElement.getAttribute('data-theme')
    || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  applyTheme(resolved === 'dark' ? 'light' : 'dark');
});

document.querySelectorAll('[data-theme-set]').forEach((b) => {
  b.addEventListener('click', () => applyTheme(b.dataset.themeSet));
});

// ── NAVIGATION ───────────────────────────────────────────────────

const VIEW_TITLES = { collection: 'Collection', sets: 'Sets', review: 'Unpriced', settings: 'Settings' };

/** The Sets tab shows two different groupings, so the heading follows suit. */
function viewTitle(name) {
  if (name === 'sets') return state.grouping === 'types' ? 'Types' : 'Sets';
  return VIEW_TITLES[name] || 'Collection';
}

function showView(name) {
  if (name === 'scan') { openScanner(); return; }
  state.view = name;
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${name}`));
  document.querySelectorAll('[data-view]').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
  $('viewTitle').textContent = viewTitle(name);

  // The glass pill is one element travelling across the bar, so the bar only
  // needs to know which of the five columns is current.
  const bar = document.querySelector('.tabbar');
  const slot = bar?.querySelector(`.tab[data-view="${name}"]`)?.dataset.slot;
  if (bar && slot !== undefined) bar.style.setProperty('--active', slot);

  window.scrollTo({ top: 0 });
  render();
  if (name === 'settings') { loadHealth(); loadAccounting(); loadVersion(); }
}

document.querySelectorAll('[data-view]').forEach((b) => {
  b.addEventListener('click', () => showView(b.dataset.view));
});
$('railScanBtn').addEventListener('click', openScanner);
$('lensBtn').addEventListener('click', openScanner);

// ── SEARCH / SORT / LAYOUT ───────────────────────────────────────

let searchTimer = null;
$('searchInput').addEventListener('input', (e) => {
  clearTimeout(searchTimer);
  const value = e.target.value;
  searchTimer = setTimeout(() => { state.query = value.trim().toLowerCase(); render(); }, 130);
});

document.querySelectorAll('[data-group]').forEach((b) => {
  b.classList.toggle('active', b.dataset.group === state.grouping);
  b.addEventListener('click', () => {
    state.grouping = b.dataset.group;
    localStorage.setItem('grouping', state.grouping);
    document.querySelectorAll('[data-group]').forEach((x) => x.classList.toggle('active', x === b));
    $('viewTitle').textContent = viewTitle(state.view);
    render();
  });
});

document.querySelectorAll('[data-layout]').forEach((b) => {
  b.classList.toggle('active', b.dataset.layout === state.layout);
  b.addEventListener('click', () => {
    state.layout = b.dataset.layout;
    localStorage.setItem('layout', state.layout);
    document.querySelectorAll('[data-layout]').forEach((x) => x.classList.toggle('active', x === b));
    render();
  });
});

document.querySelectorAll('[data-sort]').forEach((b) => {
  b.addEventListener('click', () => {
    const key = b.dataset.sort;
    // Tapping the active sort flips its direction, which is what people expect.
    state.sort = state.sort.key === key
      ? { key, dir: state.sort.dir === 'desc' ? 'asc' : 'desc' }
      : { key, dir: key === 'name' ? 'asc' : 'desc' };
    document.querySelectorAll('[data-sort]').forEach((x) => x.classList.toggle('active', x === b));
    render();
  });
});

/**
 * A card the app has not managed to put a number on.
 *
 * Deliberately about the price and not about `needs_review`: an unconfirmed
 * printing is priced as an estimate now, and an estimate is a value like any
 * other. Only a card no marketplace would quote is actually still outstanding —
 * and even that is waiting on a marketplace, not on the person holding it.
 */
function awaitingPrice(card) {
  return !(Number(card.unit_price) > 0);
}

function visibleCards() {
  const q = state.query;
  let cards = state.cards.filter((c) => (state.view === 'review' ? awaitingPrice(c) : !awaitingPrice(c)));

  if (q) {
    cards = cards.filter((c) =>
      [c.card_name, c.card_set, c.card_number, c.rarity].some((f) => String(f || '').toLowerCase().includes(q)));
  }

  const { key, dir } = state.sort;
  const sign = dir === 'asc' ? 1 : -1;
  cards.sort((a, b) => {
    if (key === 'name') return sign * String(a.card_name || '').localeCompare(String(b.card_name || ''));
    if (key === 'qty') return sign * ((a.quantity || 0) - (b.quantity || 0));
    if (key === 'change') return sign * ((pct(a.unit_price, a.prev_day_price) || 0) - (pct(b.unit_price, b.prev_day_price) || 0));
    return sign * ((a.total_value || 0) - (b.total_value || 0));
  });
  return cards;
}

// ── RENDER ───────────────────────────────────────────────────────

function render() {
  renderStats();
  renderCounts();
  if (state.view === 'review') renderReview();
  else if (state.view === 'sets') { state.grouping === 'types' ? renderTypes() : renderSets(); }
  else renderCollection();
}

function renderCounts() {
  const reviewCount = state.cards.filter(awaitingPrice).length;
  $('navCollectionCount').textContent = state.stats.totalCopies ?? 0;

  // Counts what the Sets view actually lists, which is every set held.
  const setCount = new Set(state.cards.map(c => c.card_set || 'Unknown set')).size;
  const navSets = $('navSetsCount');
  if (navSets) navSets.textContent = setCount;

  const navReview = $('navReviewCount');
  navReview.hidden = reviewCount === 0;
  navReview.textContent = reviewCount;

  const badge = $('tabReviewBadge');
  badge.hidden = reviewCount === 0;
  badge.textContent = reviewCount;


  const fx = state.pricing?.fx;
  if (fx) {
    $('fxNote').textContent = fx.live
      ? `Euro prices converted at ${fx.usdPerEur} USD/EUR, refreshed ${timeAgo(fx.fetchedAt)}.`
      : `Live exchange rate unavailable — using a fallback of ${fx.usdPerEur} USD/EUR.`;
  }
}

function renderStats() {
  const s = state.stats;
  const unverified = s.unverifiedPrices || 0;
  const banner = $('unverifiedBanner');
  banner.hidden = unverified === 0;
  if (unverified) {
    $('unverifiedBannerTitle').textContent =
      `${unverified} price${unverified === 1 ? '' : 's'} not verified`;
    $('unverifiedBannerText').textContent =
      'These were set by an earlier version that did not record where the number came from. Re-pricing checks them against the marketplaces and shows the evidence.';
  }
  renderHero();
}

/**
 * Reconstruct what the whole collection was worth on each of the last N days.
 *
 * Each card only records a price when it is checked, so for any given day we
 * take the most recent price at or before that day and value every copy of the
 * card at it. A card is worth nothing to the total before its first recorded
 * price — otherwise adding a card would look like the market moving.
 */
function portfolioSeries(days) {
  const priced = state.cards.filter(c => (c.price_history || []).length);
  if (!priced.length) return [];

  // Rather than repeat the condition table here, derive each card's multiplier
  // from figures the server already sent: copies priced off the market scale
  // with it, copies with a hand-set value do not.
  const prepared = priced.map(card => {
    const unit = Number(card.unit_price) || 0;
    const copies = card.copies || [];
    const fixed = copies.filter(c => Number(c.manual_value) > 0)
      .reduce((sum, c) => sum + Number(c.value || 0), 0);
    const scaling = copies.filter(c => !(Number(c.manual_value) > 0))
      .reduce((sum, c) => sum + Number(c.value || 0), 0);
    return {
      fixed,
      factor: unit > 0 ? scaling / unit : 0,
      points: (card.price_history || [])
        .map(h => ({ t: new Date(h.recorded_at).getTime(), v: Number(h.price) }))
        .filter(p => p.v > 0 && Number.isFinite(p.t))
        .sort((a, b) => a.t - b.t),
    };
  }).filter(c => c.points.length);

  const earliest = Math.min(...prepared.map(c => c.points[0].t));
  const now = Date.now();
  const span = days > 0 ? Math.min(days, Math.ceil((now - earliest) / 86400000) + 1) : Math.ceil((now - earliest) / 86400000) + 1;
  const buckets = Math.min(Math.max(span, 2), 120);
  const step = Math.max((now - Math.max(earliest, now - span * 86400000)) / (buckets - 1), 1);
  const from = now - step * (buckets - 1);

  const series = [];
  for (let i = 0; i < buckets; i++) {
    const t = from + step * i;
    let total = 0;
    for (const card of prepared) {
      // Before a card's first recorded price, value it at that first price.
      // The chart answers "how has what Jack owns moved?" — if cards blinked
      // into existence as they were scanned, the line would show him adding
      // cards and call it a 4,000% gain.
      let unit = card.points[0].v;
      for (const p of card.points) {
        if (p.t <= t) unit = p.v; else break;
      }
      total += unit * card.factor + card.fixed;
    }
    series.push({ t, v: Number(total.toFixed(2)) });
  }
  return series.filter(p => p.v > 0);
}

/**
 * Market movement, as the other tracking apps mean it.
 *
 * The old change figure compared the portfolio series at the window's two
 * ends. But that series jumps every time a card gets its FIRST price, so after
 * a week in which the app priced five hundred cards, "past 30 days ↑ 15.6%"
 * described the app's own progress, not the market. No marketplace charts its
 * own discovery as gains.
 *
 * Movement is measured on the cards that can testify to it: priced at the
 * start of the window AND priced now. A card first priced mid-window is real
 * value but not movement, so it is reported separately as newly tracked.
 */
function marketMovement(days) {
  const cutoff = days > 0 ? Date.now() - days * 86400000 : 0;
  let base = 0;
  let current = 0;
  let newlyTracked = 0;
  let witnesses = 0;

  for (const card of state.cards) {
    if (!(card.unit_price > 0)) continue;
    const hist = (card.price_history || [])
      .map((p) => ({ t: new Date(p.recorded_at).getTime(), v: Number(p.price) }))
      .filter((p) => p.v > 0 && Number.isFinite(p.t))
      .sort((x, y) => x.t - y.t);
    if (!hist.length) continue;

    // Only copies priced off the market move with it. A graded copy whose
    // value was set by hand did not budge because TCGplayer did — this is the
    // same split portfolioSeries makes, for the same reason.
    const scale = (card.copies || [])
      .filter((c) => !(Number(c.manual_value) > 0))
      .reduce((sum, c) => sum + Number(c.value || 0), 0) / card.unit_price;
    if (!(scale > 0)) continue;

    if (cutoff) {
      const before = hist.filter((p) => p.t <= cutoff);
      if (before.length) {
        base += before[before.length - 1].v * scale;
        current += hist[hist.length - 1].v * scale;
        witnesses++;
      } else {
        newlyTracked += card.total_value;
      }
    } else {
      // All-time: a card needs two observations to testify. One price point is
      // a card newly under tracking, not evidence that nothing moved — five
      // hundred of those must not average into a confident "0.0% all time".
      if (hist.length >= 2 && hist[hist.length - 1].t > hist[0].t) {
        base += hist[0].v * scale;
        current += hist[hist.length - 1].v * scale;
        witnesses++;
      } else {
        newlyTracked += card.total_value;
      }
    }
  }

  return {
    base, current,
    delta: current - base,
    pct: base > 0 ? ((current - base) / base) * 100 : null,
    newlyTracked, witnesses,
  };
}

function renderHero() {
  const s = state.stats;

  /**
   * The headline is what can be stood behind.
   *
   * It used to be every price the app held, estimates included, which is how a
   * collection came to announce $20,000 with a good part of that resting on
   * cards whose printing had never been confirmed. Confirmed value leads;
   * estimates are stated underneath, in their own words, so the two are never
   * added together silently.
   */
  const confirmed = Number(s.confirmedValue) || 0;
  const estimated = Number(s.estimatedValue) || 0;
  const unverified = Number(s.unverifiedValue) || 0;
  // Anything not confirmed is stated separately rather than folded in.
  const soft = estimated + unverified;

  $('heroValue').textContent = money(soft > 0 ? confirmed : (s.totalValue || 0));
  $('heroLabel').textContent = soft > 0 ? 'Confirmed value' : 'Collection value';

  const basis = $('heroBasis');
  basis.innerHTML = '';
  if (estimated > 0) {
    basis.append(el('span', null,
      `+ ${money(estimated)} estimated across ${s.estimatedCards} card${s.estimatedCards === 1 ? '' : 's'}`));
  }
  if (unverified > 0) {
    basis.append(el('span', null,
      `+ ${money(unverified)} not verified yet (${s.unverifiedCards})`));
  }
  if (s.unpricedCopies) {
    basis.append(el('span', 'muted',
      `${s.unpricedCopies} card${s.unpricedCopies === 1 ? '' : 's'} not priced yet`));
  }

  const series = portfolioSeries(state.heroRange);
  const first = series.length ? series[0].v : null;
  const last = series.length ? series[series.length - 1].v : null;
  const windowChange = first && last ? ((last - first) / first) * 100 : null;

  // How much history actually exists, as opposed to how much was asked for.
  // A "90 days" label over four days of data is not a small inaccuracy — it
  // reads as a collection that sat flat for three months and then jumped, which
  // is a claim the data does not support.
  const coverage = series.length >= 2
    ? (series[series.length - 1].t - series[0].t) / 86400000
    : 0;
  const asked = state.heroRange;
  const shortOfRange = asked > 0 && coverage > 0 && coverage < asked * 0.9;

  const changeEl = $('heroChange');
  changeEl.innerHTML = '';
  // Measure over the window the data can actually cover. Asking for 30 days on
  // top of 4 days of history must degrade to "over the 4 days there are" — the
  // label already says so — rather than finding no card old enough to testify
  // and declaring there is no movement to show.
  const mv = marketMovement(shortOfRange ? 0 : asked);
  // Say the window the numbers are actually from, not the button that was
  // pressed to ask for them.
  const label = shortOfRange
    ? `past ${Math.max(1, Math.round(coverage))} day${Math.round(coverage) === 1 ? '' : 's'} — all the history there is`
    : asked === 0 ? 'all time' : `past ${asked} days`;

  if (mv.pct !== null && mv.witnesses > 0) {
    changeEl.append(
      el('span', trendClass(mv.pct), `${mv.delta >= 0 ? '+' : '−'}${money(Math.abs(mv.delta)).slice(1)}`),
      el('span', trendClass(mv.pct), trendText(mv.pct)),
      el('span', 'muted',
        `market movement, ${label} · ${mv.witnesses} card${mv.witnesses === 1 ? '' : 's'} tracked that long`),
    );
  } else {
    changeEl.append(el('span', 'muted', 'Market movement appears once cards have been priced on more than one day'));
  }
  // Value that arrived because pricing caught up, kept apart from movement —
  // charting our own discovery as gains is how "+15.6%" happened.
  if (mv.newlyTracked > 0) {
    changeEl.append(el('span', 'muted',
      `+ ${money(mv.newlyTracked)} newly priced in this window (not market movement)`));
  }
  // windowChange still colours the chart below: the chart draws the tracked
  // series (which includes discovery), so its colour follows what is drawn,
  // while the figures above follow market movement only.

  // The rail repeats the hero rather than computing its own answer. It used
  // to show the grand total while the hero led with confirmed value — the same
  // money, two presentations, nothing saying so, and it read as a $13,000
  // discrepancy.
  const railLabel = document.querySelector('.rail-total-label');
  if (railLabel) railLabel.textContent = $('heroLabel').textContent;
  $('railTotal').textContent = $('heroValue').textContent;
  const railChange = $('railChange');
  if (railChange) {
    const showTrend = soft <= 0 && mv.pct !== null && mv.witnesses > 0;
    railChange.className = `rail-total-change ${showTrend ? trendClass(mv.pct) : 'flat'}`;
    railChange.textContent = soft > 0
      ? `${money((s.totalValue || 0))} incl. estimates`
      : (showTrend ? `${trendText(mv.pct)} ${label}` : '—');
  }

  const chartHost = $('heroChart');
  chartHost.innerHTML = '';
  chartHost.appendChild(series.length >= 2
    ? areaChart(series, windowChange === null || windowChange >= 0)
    : el('div', 'empty-note', 'The value chart fills in as daily prices are recorded.'));

  // Grey out ranges the data cannot reach, so pressing 90D on four days of
  // history is visibly a request the app cannot honour rather than a chart that
  // silently means something else.
  document.querySelectorAll('#heroRanges button').forEach((b) => {
    const range = Number(b.dataset.range);
    const unreachable = range > 0 && coverage > 0 && coverage < range * 0.9;
    b.classList.toggle('thin', unreachable);
    b.title = unreachable
      ? `Only ${Math.round(coverage)} days of history recorded so far`
      : '';
  });

  const facts = $('heroFacts');
  facts.innerHTML = '';
  const items = [
    [String(s.totalCopies || 0), `card${s.totalCopies === 1 ? '' : 's'}`, false],
    [String(s.totalCards || 0), 'unique', false],
    [String(s.duplicateCards || 0), 'duplicated', false],
  ];
  // Not flagged as a problem: an estimate is a value, and this only says how
  // much of the total above rests on one. `needsReview` is dropped — it counted
  // the same cards as `unpriced` and reading it twice implied a queue of work.
  if (s.estimatedCards) items.push([String(s.estimatedCards), 'estimated', false]);
  if (s.unpricedCopies) items.push([String(s.unpricedCopies), 'unpriced', true]);

  for (const [value, label, alert] of items) {
    const fact = el('div', `hero-fact${alert ? ' alert' : ''}`);
    fact.append(el('b', null, value), el('span', null, label));
    facts.appendChild(fact);
  }
}

/** Wide area chart for the hero. Emphasised endpoint, no axes — the figure
 *  above carries the number; the chart carries the shape. */
function areaChart(points, rising) {
  const NS = 'http://www.w3.org/2000/svg';
  const W = 700, H = 92;
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('preserveAspectRatio', 'none');

  const values = points.map(p => p.v);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const range = max - min || Math.max(max * 0.08, 1);
  const x = (i) => (i / (points.length - 1)) * W;
  const y = (v) => 10 + (1 - (v - min) / range) * (H - 22);

  const stroke = rising ? 'var(--up)' : 'var(--down)';
  const id = `h${Math.random().toString(36).slice(2, 8)}`;

  const defs = document.createElementNS(NS, 'defs');
  const grad = document.createElementNS(NS, 'linearGradient');
  grad.setAttribute('id', id);
  grad.setAttribute('x1', '0'); grad.setAttribute('y1', '0');
  grad.setAttribute('x2', '0'); grad.setAttribute('y2', '1');
  const s1 = document.createElementNS(NS, 'stop');
  s1.setAttribute('offset', '0%'); s1.setAttribute('stop-color', stroke); s1.setAttribute('stop-opacity', '0.22');
  const s2 = document.createElementNS(NS, 'stop');
  s2.setAttribute('offset', '100%'); s2.setAttribute('stop-color', stroke); s2.setAttribute('stop-opacity', '0');
  grad.append(s1, s2);
  defs.appendChild(grad);
  svg.appendChild(defs);

  const line = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)} ${y(p.v).toFixed(1)}`).join(' ');

  const area = document.createElementNS(NS, 'path');
  area.setAttribute('d', `${line} L${W} ${H} L0 ${H} Z`);
  area.setAttribute('fill', `url(#${id})`);
  svg.appendChild(area);

  const path = document.createElementNS(NS, 'path');
  path.setAttribute('d', line);
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', stroke);
  path.setAttribute('stroke-width', '2');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  path.setAttribute('vector-effect', 'non-scaling-stroke');
  svg.appendChild(path);

  return svg;
}

document.querySelectorAll('#heroRanges button').forEach((b) => {
  b.addEventListener('click', () => {
    state.heroRange = Number(b.dataset.range);
    document.querySelectorAll('#heroRanges button').forEach(x => x.classList.toggle('active', x === b));
    renderHero();
  });
});

/**
 * The merge banner only appears when there is actually something to merge.
 * Owning duplicates is normal and already shown as a ×N badge; a permanent
 * banner about it would just be noise.
 */
let splitRowCheck = null;

async function checkForSplitRows() {
  const banner = $('dupeBanner');
  try {
    splitRowCheck = await api('/api/portfolio/duplicates');
    const groups = splitRowCheck.groups || [];
    banner.hidden = groups.length === 0;
    if (groups.length) {
      const rows = groups.reduce((sum, g) => sum + g.row_count, 0);
      const one = groups.length === 1;
      $('dupeBannerTitle').textContent = one
        ? 'One card is listed twice'
        : `${groups.length} cards are listed more than once`;
      $('dupeBannerText').textContent =
        `${rows} separate rows describe ${one ? 'the same card' : `only ${groups.length} cards`}. ` +
        'Merging keeps every copy and all price history.';
      $('dupeBannerBtn').textContent = 'Review merge';
    }
  } catch {
    banner.hidden = true;
  }
}

/**
 * The picture to show for a card.
 *
 * Database artwork is preferred, but ONLY when the printing was confirmed: it
 * is a picture of a card, and on an unconfirmed match it may be a picture of a
 * different one. Your own photograph is always a picture of your actual card,
 * so it wins whenever the identity is not settled.
 */
/**
 * The picture to show for a card.
 *
 * Database artwork is preferred, but ONLY when the printing was confirmed: it
 * is a picture of a card, and on an unconfirmed match it may be a picture of a
 * different one. Your own photograph is always a picture of your actual card,
 * so it wins whenever the identity is not settled.
 *
 * Scan photos come from /thumb.jpg as ordinary image bytes rather than being
 * fetched as base64 JSON. The browser then caches them itself, natively and
 * for a year, and the grid moves about 8KB a card instead of 285KB — which is
 * the difference between a collection that browses freely on a metered
 * database and one that suspends it.
 *
 * @param {object} [opts]
 * @param {boolean} [opts.full] ask for the full stored photo instead of the
 *   grid thumbnail. Only the card sheet should: it is 25x the bytes.
 */
function cardArt(card, cls, { full = false } = {}) {
  const wrap = el('div', cls);
  // Artwork matched on the printed number *and* its denominator identifies one
  // printing and no other, so it stands on its own — a card can be certainly a
  // Steelix 093/132 while no marketplace will quote a price for it, and showing
  // a blurry crop of a card the app has in fact identified helps nobody.
  //
  // Artwork with no recorded provenance predates that matcher, which took the
  // first card sharing the number and so may have illustrated a different
  // printing. Those keep the older, stricter rule until a refresh re-settles
  // them.
  const artworkTrustworthy = card.image_url
    && (card.artwork_match === 'printed' || card.printing_confirmed !== false);
  const img = el('img');
  img.loading = 'lazy';
  img.decoding = 'async';
  img.alt = card.card_name || 'Card';
  img.addEventListener('error', () => { img.replaceWith(cardPlaceholder(card)); }, { once: true });

  if (artworkTrustworthy) {
    img.src = card.image_url;
  } else if (card.has_local_image) {
    img.src = `/api/portfolio/${card.id}/${full ? 'photo' : 'thumb'}.jpg`;
  } else {
    wrap.appendChild(cardPlaceholder(card));
    return wrap;
  }
  wrap.appendChild(img);
  return wrap;
}

/** Scan photos live in the database as base64; fetch them only once on screen. */
/**
 * Nothing to hydrate any more.
 *
 * Scan photos used to be fetched as base64 JSON and injected, with an
 * IntersectionObserver to stop 657 of those firing at once. They are ordinary
 * <img src> now, so the browser does the lazy loading, the caching and the
 * revalidation itself — better than this code did, and with no JavaScript at
 * all. Kept as a no-op because several render paths call it.
 */
function hydrateLocalImages() {}

function sparkline(history) {
  const prices = (history || []).map((p) => Number(p.price)).filter((p) => p > 0).slice(-24);
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('width', '78');
  svg.setAttribute('height', '26');
  svg.setAttribute('viewBox', '0 0 78 26');

  if (prices.length < 2) {
    const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
    line.setAttribute('x1', '2'); line.setAttribute('y1', '13');
    line.setAttribute('x2', '76'); line.setAttribute('y2', '13');
    line.setAttribute('stroke', 'currentColor');
    line.setAttribute('stroke-opacity', '0.25');
    line.setAttribute('stroke-dasharray', '3 3');
    svg.appendChild(line);
    return svg;
  }

  const min = Math.min(...prices);
  const max = Math.max(...prices);
  const range = max - min || 1;
  const points = prices.map((p, i) => {
    const x = 2 + (i / (prices.length - 1)) * 74;
    const y = 3 + (1 - (p - min) / range) * 20;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');

  const path = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
  path.setAttribute('points', points);
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', prices[prices.length - 1] >= prices[0] ? 'var(--up)' : 'var(--down)');
  path.setAttribute('stroke-width', '1.6');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.appendChild(path);
  return svg;
}

function renderCollection() {
  const host = $('collectionBody');
  host.innerHTML = '';
  const cards = visibleCards();

  if (!state.cards.length) {
    host.appendChild(emptyState(
      icon('card'),
      'No cards yet',
      'Point your camera at a card and it will be identified, priced and added in a couple of seconds.',
      'Scan your first card',
      openScanner,
    ));
    return;
  }

  if (!cards.length) {
    host.appendChild(emptyState(icon('search'), 'Nothing matches that', `No cards match “${state.query}”.`));
    return;
  }

  host.appendChild(state.layout === 'grid' ? gridOf(cards) : listOf(cards));
  hydrateLocalImages(host);
}

function emptyState(glyph, title, text, actionLabel, onAction) {
  const box = el('div', 'empty glass');
  const iconWrap = el('div', 'empty-icon');
  iconWrap.appendChild(glyph);
  box.append(iconWrap, el('h2', null, title), el('p', null, text));
  if (actionLabel) {
    const btn = el('button', 'btn btn-primary', actionLabel);
    btn.addEventListener('click', onAction);
    box.appendChild(btn);
  }
  return box;
}

function gridOf(cards) {
  const grid = el('div', 'grid');
  for (const card of cards) {
    const change = pct(card.unit_price, card.prev_day_price);
    const btn = el('button', 'card glass glass-tap');
    btn.addEventListener('click', () => openSheet(card.id));

    const art = cardArt(card, 'card-art');
    if (card.quantity > 1) art.appendChild(el('div', 'qty', `×${card.quantity}`));

    // Only traits that single a card out. Nearly every card in a collection is
    // holo, so a "Holo" badge on all of them says nothing and just adds noise —
    // the printing is on the card's detail sheet where it matters.
    const flags = el('div', 'card-flags');
    if (card.is_first_edition) flags.appendChild(el('span', 'flag flag-1st', '1st Ed'));
    // Language earns a badge precisely because it changes what a card is worth:
    // a Japanese Charizard and an English one are different cards in different
    // markets, and two identical-looking tiles should not imply otherwise.
    if (card.is_non_english) {
      const badge = el('span', 'flag flag-lang', card.language_badge || 'Non-EN');
      badge.title = card.language_label || '';
      flags.appendChild(badge);
    }
    if (flags.children.length) art.appendChild(flags);

    const body = el('div', 'card-body');
    const alsoKnownAs = card.card_name_en && card.card_name_en !== card.card_name ? card.card_name_en : '';
    body.append(
      el('div', 'card-name', card.card_name || 'Unknown'),
      // Number first: it is short and it identifies the printing, so when the
      // line truncates the useful half survives. The English name joins it for
      // a card printed in another script, which is otherwise unreadable to
      // anyone scanning the grid.
      el('div', 'card-meta', [alsoKnownAs, card.card_number, card.card_set].filter(Boolean).join(' · ') || '—'),
    );

    const priceRow = el('div', 'card-price-row');
    if (card.unit_price > 0) {
      priceRow.append(el('span', 'card-price', money(card.total_value)));
      // An estimate shows its number and says so in the same breath. The tile
      // used to show "Identifying…" here for any card whose printing was
      // unconfirmed, which read as work in progress for something that was
      // never going to progress on its own.
      if (card.price_tier === 'estimated') {
        const badge = el('span', 'card-est', 'est.');
        badge.title = card.price_explanation || 'Estimated — the exact printing could not be confirmed.';
        priceRow.append(badge);
      }
      priceRow.append(el('span', `card-delta ${trendClass(change)}`, trendText(change)));
    } else {
      priceRow.append(el('span', 'card-price unpriced', 'No price found'));
    }
    body.appendChild(priceRow);

    if (card.quantity > 1 && card.unit_price > 0) {
      body.appendChild(el('div', 'card-unit', `${card.quantity} copies · ${money(card.unit_price)} each`));
    }

    btn.append(art, body);
    grid.appendChild(btn);
  }
  return grid;
}

function listOf(cards) {
  const list = el('div', 'list glass');

  const head = el('div', 'row row-head');
  head.append(el('div'), el('div', null, 'Card'), el('div', 'row-set', 'Set'), el('div', 'row-qty', 'Qty'),
    el('div', 'row-num', 'Value'), el('div', 'row-delta', '24h'), el('div', 'row-spark'));
  list.appendChild(head);

  for (const card of cards) {
    const change = pct(card.unit_price, card.prev_day_price);
    const row = el('button', 'row');
    row.addEventListener('click', () => openSheet(card.id));

    row.appendChild(cardArt(card, 'row-thumb'));

    const nameCell = el('div');
    nameCell.append(el('div', 'row-name', card.card_name || 'Unknown'));
    const bits = [card.card_number, card.rarity].filter(Boolean).join(' · ');
    nameCell.append(el('div', 'row-sub', bits || '—'));
    row.appendChild(nameCell);

    row.appendChild(el('div', 'row-set', card.card_set || '—'));
    row.appendChild(el('div', 'row-qty', card.quantity > 1 ? `×${card.quantity}` : '1'));
    row.appendChild(el('div', 'row-num', card.unit_price > 0 ? money(card.total_value) : '—'));
    row.appendChild(el('div', `row-delta ${trendClass(change)}`, trendText(change)));

    const spark = el('div', 'row-spark');
    spark.appendChild(sparkline(card.price_history));
    row.appendChild(spark);

    list.appendChild(row);
  }
  return list;
}

/**
 * The collection grouped by set — the closest thing here to a Pokédex page.
 *
 * Tapping a set opens it where it stands. It used to write the set name into
 * the search box and switch to the Collection view, which threw you back to
 * the top of the app, past the portfolio chart, with a filter you had not
 * asked for and no obvious way back. A set is a place you look inside, so it
 * behaves like one: a disclosure that expands, keeps its neighbours visible,
 * and leaves your position on the page alone.
 */
function renderSets() {
  const host = $('setsBody');
  host.innerHTML = '';

  const groups = new Map();
  // Every card Jack owns is in its set, priced or not. Filtering by price here
  // made the per-set counts disagree with the collection — a set of twelve
  // showing eleven because one had no marketplace listing yet.
  for (const card of state.cards) {
    const name = card.card_set || 'Unknown set';
    if (!groups.has(name)) groups.set(name, { name, cards: [], copies: 0, value: 0 });
    const g = groups.get(name);
    g.cards.push(card);
    g.copies += card.quantity;
    g.value += card.total_value;
  }

  let sets = [...groups.values()].sort((a, b) => b.value - a.value);
  if (state.query) sets = sets.filter(g => g.name.toLowerCase().includes(state.query));

  if (state.query && !sets.length) {
    host.appendChild(emptyState(icon('search'), 'No sets match that', `Nothing matches “${state.query}”.`));
    return;
  }

  if (!sets.length) {
    host.appendChild(emptyState(icon('card'), 'No sets yet',
      'Scan a few cards and they will be grouped by the set they came from.',
      'Scan a card', openScanner));
    return;
  }

  const wrap = el('div', 'sets');
  for (const g of sets) {
    const group = el('div', 'set-group glass');
    const open = state.openSets.has(g.name);

    const row = el('button', 'set glass-tap');
    row.setAttribute('aria-expanded', String(open));

    // Three highest-value cards, fanned like cards in a sleeve.
    const stack = el('div', 'set-stack');
    for (const card of [...g.cards].sort((a, b) => b.total_value - a.total_value).slice(0, 3)) {
      const chip = el('div', 'chip');
      if (card.image_url) {
        const img = el('img');
        img.loading = 'lazy';
        img.alt = '';
        img.src = card.image_url;
        img.addEventListener('error', () => img.remove(), { once: true });
        chip.appendChild(img);
      }
      stack.appendChild(chip);
    }
    row.appendChild(stack);

    const body = el('div', 'set-body');
    body.append(
      el('div', 'set-name', g.name),
      el('div', 'set-meta', `${g.cards.length} unique · ${g.copies} card${g.copies === 1 ? '' : 's'} held`),
    );
    row.appendChild(body);

    const figures = el('div', 'set-figures');
    figures.append(
      el('div', 'set-value', money(g.value)),
      el('div', 'set-count', `${((g.value / (state.stats.totalValue || 1)) * 100).toFixed(0)}% of value`),
    );
    row.appendChild(figures);

    const caret = el('span', 'set-caret');
    caret.innerHTML = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>';
    row.appendChild(caret);

    group.appendChild(row);

    // The cards themselves. Built on first open and then kept, so opening a
    // set a second time is instant and a big collection is not all in the DOM.
    const panel = el('div', 'set-cards');
    panel.hidden = !open;
    group.appendChild(panel);

    const fill = () => {
      if (panel.dataset.filled) return;
      panel.dataset.filled = '1';
      const cards = [...g.cards].sort((a, b) => (b.total_value || 0) - (a.total_value || 0));
      panel.appendChild(state.layout === 'list' ? listOf(cards) : gridOf(cards));
      hydrateLocalImages(panel);
    };
    if (open) fill();

    row.addEventListener('click', () => {
      const nowOpen = !state.openSets.has(g.name);
      if (nowOpen) { state.openSets.add(g.name); fill(); }
      else state.openSets.delete(g.name);
      panel.hidden = !nowOpen;
      group.classList.toggle('open', nowOpen);
      row.setAttribute('aria-expanded', String(nowOpen));
    });

    group.classList.toggle('open', open);
    wrap.appendChild(group);
  }
  host.appendChild(wrap);

  const navSets = $('navSetsCount');
  if (navSets) navSets.textContent = sets.length;
}

/**
 * The eleven energy types the trading card game prints, with the colours it
 * prints them in. Mirrors lib/types.js — the server decides a card's type, this
 * only decides how it looks.
 */
const TYPE_COLORS = {
  Grass: '#63A83B', Fire: '#E2553D', Water: '#33A0DA', Lightning: '#E8B71E',
  Psychic: '#9B5FA6', Fighting: '#BE5F32', Darkness: '#46506A', Metal: '#7E8C9B',
  Fairy: '#DE6F9D', Dragon: '#B99138', Colorless: '#A9B0BC',
  Trainer: '#5D7CA6', Energy: '#8A8F98',
};

/**
 * The collection by energy type.
 *
 * A dual-type card counts under both its types, so the per-type counts add up
 * to more than the number of cards. That is the honest arithmetic — picking one
 * type per card would report fewer Fire cards than Jack owns — and the header
 * states the real card count next to it so the two are never confused.
 */
function renderTypes() {
  const host = $('setsBody');
  host.innerHTML = '';

  const groups = new Map();
  let untyped = 0;
  let totalCards = 0;

  // Unpriced cards included, for the same reason as the sets view: this is a
  // count of what is held, and a card with no listing is still held.
  for (const card of state.cards) {
    totalCards++;
    const types = String(card.types || '').split(',').map(t => t.trim()).filter(Boolean);
    if (!types.length) { untyped++; continue; }

    for (const type of types) {
      if (!groups.has(type)) groups.set(type, { type, cards: [], copies: 0, value: 0 });
      const g = groups.get(type);
      g.cards.push(card);
      g.copies += card.quantity;
      g.value += card.total_value;
    }
  }

  let types = [...groups.values()].sort((a, b) => b.copies - a.copies || b.value - a.value);
  if (state.query) types = types.filter(g => g.type.toLowerCase().includes(state.query));

  if (!types.length) {
    host.appendChild(emptyState(icon('card'),
      untyped ? 'Types not known yet' : 'No cards yet',
      untyped
        ? `${untyped} card${untyped === 1 ? ' has' : 's have'} no type recorded. Types are filled in during the next price refresh — Settings → Refresh all prices to do it now.`
        : 'Scan a few cards and they will be grouped by their energy type.',
      untyped ? null : 'Scan a card', untyped ? null : openScanner));
    return;
  }

  // ── The distribution, as one bar ────────────────────────────────
  // A single proportional bar answers "what is this collection mostly made
  // of?" at a glance, which a list of numbers does not.
  const totalCopies = types.reduce((n, g) => n + g.copies, 0);
  const chart = el('div', 'type-chart glass');
  chart.append(el('div', 'type-chart-label', 'Every card by type'));

  const bar = el('div', 'type-bar');
  bar.setAttribute('role', 'img');
  bar.setAttribute('aria-label',
    types.map(g => `${g.type}: ${g.copies}`).join(', '));
  for (const g of types) {
    const seg = el('div', 'type-bar-seg');
    seg.style.flexGrow = String(g.copies);
    seg.style.background = TYPE_COLORS[g.type] || TYPE_COLORS.Colorless;
    seg.title = `${g.type} — ${g.copies} card${g.copies === 1 ? '' : 's'}`;
    bar.appendChild(seg);
  }
  chart.appendChild(bar);

  const legend = el('div', 'type-legend');
  for (const g of types) {
    const item = el('div', 'type-legend-item');
    const dot = el('span', 'type-dot');
    dot.style.background = TYPE_COLORS[g.type] || TYPE_COLORS.Colorless;
    item.append(dot, el('span', 'type-legend-name', g.type),
      el('span', 'type-legend-count', String(g.copies)));
    legend.appendChild(item);
  }
  chart.appendChild(legend);

  const note = [`${totalCards} card${totalCards === 1 ? '' : 's'}`];
  // Only worth explaining when it is actually happening.
  if (totalCopies > totalCards) note.push('dual-type cards count under both, so the type counts add up to more');
  if (untyped) note.push(`${untyped} not yet typed`);
  chart.appendChild(el('div', 'type-chart-note', note.join(' · ')));
  host.appendChild(chart);

  // ── The types themselves ────────────────────────────────────────
  const wrap = el('div', 'sets');
  for (const g of types) {
    const group = el('div', 'set-group glass');
    const open = state.openTypes.has(g.type);
    const color = TYPE_COLORS[g.type] || TYPE_COLORS.Colorless;

    const row = el('button', 'set glass-tap');
    row.setAttribute('aria-expanded', String(open));

    const chip = el('div', 'type-chip');
    chip.style.background = color;
    chip.textContent = g.type.slice(0, 2).toUpperCase();
    row.appendChild(chip);

    const body = el('div', 'set-body');
    body.append(
      el('div', 'set-name', g.type),
      el('div', 'set-meta', `${g.cards.length} unique · ${g.copies} card${g.copies === 1 ? '' : 's'} held`),
    );
    row.appendChild(body);

    const figures = el('div', 'set-figures');
    figures.append(
      el('div', 'set-value', money(g.value)),
      el('div', 'set-count', `${((g.copies / (totalCopies || 1)) * 100).toFixed(0)}% of cards`),
    );
    row.appendChild(figures);

    const caret = el('span', 'set-caret');
    caret.innerHTML = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>';
    row.appendChild(caret);
    group.appendChild(row);

    // Same expand-in-place behaviour as Sets, for the same reason: a type is
    // somewhere you look inside, not somewhere that sends you elsewhere.
    const panel = el('div', 'set-cards');
    panel.hidden = !open;
    group.appendChild(panel);

    const fill = () => {
      if (panel.dataset.filled) return;
      panel.dataset.filled = '1';
      const cards = [...g.cards].sort((a, b) => (b.total_value || 0) - (a.total_value || 0));
      panel.appendChild(state.layout === 'list' ? listOf(cards) : gridOf(cards));
      hydrateLocalImages(panel);
    };
    if (open) fill();

    row.addEventListener('click', () => {
      const nowOpen = !state.openTypes.has(g.type);
      if (nowOpen) { state.openTypes.add(g.type); fill(); }
      else state.openTypes.delete(g.type);
      panel.hidden = !nowOpen;
      group.classList.toggle('open', nowOpen);
      row.setAttribute('aria-expanded', String(nowOpen));
    });

    group.classList.toggle('open', open);
    wrap.appendChild(group);
  }
  host.appendChild(wrap);
}

function renderReview() {
  const host = $('reviewBody');
  host.innerHTML = '';
  const cards = visibleCards();
  if (!cards.length) {
    host.appendChild(emptyState(icon('check'), 'Nothing to review', 'Every card we scanned was matched to the card database.'));
    return;
  }
  host.appendChild(gridOf(cards));
  hydrateLocalImages(host);
}

// ── CARD SHEET ───────────────────────────────────────────────────

const sheet = $('sheet');
const scrim = $('scrim');

function cardById(id) { return state.cards.find((c) => c.id === id); }

/**
 * A card carrying a price but no confidence was priced by the old engine, which
 * recorded no provenance. The price may well be right; we simply cannot show
 * where it came from until it is re-priced.
 */
function isUnverifiedPrice(card) {
  return card.unit_price > 0 && !(Number(card.price_confidence) > 0);
}

/**
 * Ask for a fresh price for one card.
 *
 * The server now says which of four things happened, so the button can too.
 * Previously every outcome — a genuinely unlisted card, a rate-limited API, a
 * price that came back identical — produced the same silence, which is why
 * re-pricing looked like it did nothing at all.
 */
async function repriceCard(cardId, button) {
  const original = button?.textContent;
  if (button) { button.disabled = true; button.textContent = 'Checking market…'; }
  try {
    const result = await api(`/api/portfolio/${cardId}/reprice`, { method: 'POST' });
    const tone = { priced: 'success', unchanged: 'info', not_found: 'info', sources_unavailable: 'error' }[result.status] || 'info';
    toast(result.message || `${money(result.price)} from ${result.quotesUsed} source${result.quotesUsed === 1 ? '' : 's'}`,
      tone, tone === 'success' ? 3200 : 6000);
    await loadCollection();
    if (state.openCardId === cardId) renderSheetBody();
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    if (button) { button.disabled = false; button.textContent = original; }
  }
}

function openSheet(id) {
  const card = cardById(id);
  if (!card) return;
  state.openCardId = id;
  state.chartDays = 30;

  $('sheetTitle').textContent = card.card_name || 'Unknown card';
  $('sheetSub').textContent = [
    card.card_name_en && card.card_name_en !== card.card_name ? card.card_name_en : '',
    card.card_set, card.card_number, card.rarity,
    card.is_non_english ? card.language_label : '',
  ].filter(Boolean).join(' · ') || '—';

  renderSheetBody();
  sheet.classList.add('open');
  sheet.setAttribute('aria-hidden', 'false');
  scrim.classList.add('open');
  document.body.style.overflow = 'hidden';

  loadPriceDetail(id);
  loadChart(id);
}

function closeSheet() {
  state.openCardId = null;
  sheet.classList.remove('open');
  sheet.setAttribute('aria-hidden', 'true');
  scrim.classList.remove('open');
  sheet.style.transform = '';
  document.body.style.overflow = '';
}

$('sheetCloseBtn').addEventListener('click', closeSheet);
scrim.addEventListener('click', closeSheet);
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if ($('scanner').classList.contains('open')) closeScanner();
  else if (document.querySelector('.modal.open')) closeModals();
  else if (state.openCardId) closeSheet();
});

/**
 * Answer "did I actually photograph this card?" for one card.
 *
 * The picture on a card tile is not evidence. When the app matches a card to a
 * database it downloads that database's official artwork and shows it in
 * preference to any photo taken during the scan — so a card the app inferred
 * and a card physically photographed look exactly alike. That is what made a
 * Rayquaza VMAX nobody remembers owning indistinguishable from the rest of the
 * collection.
 *
 * The scan photo is the evidence. This says plainly whether one exists, shows
 * it when it does, and names the host the artwork was fetched from when it
 * does not.
 */
async function loadProvenance(cardId, panel) {
  const host = panel.querySelector('.prov-body');
  try {
    const p = await api(`/api/portfolio/${cardId}/provenance`);
    host.innerHTML = '';

    const line = (label, value, tone) => {
      const row = el('div', 'prov-row');
      row.append(el('div', 'prov-label', label), el('div', `prov-value${tone ? ' prov-' + tone : ''}`, value));
      host.appendChild(row);
    };

    if (p.scan_photo) {
      line('Your photo', `on file (${p.scan_photo_count})`, 'good');
    } else {
      // The finding that matters. Stated first and stated plainly.
      line('Your photo', 'none on file — this card was never photographed', 'bad');
    }

    line('Picture shown',
      p.picture_shown === 'database'
        ? `stock artwork from ${p.artwork_from || 'a card database'} — not your card`
        : p.picture_shown === 'your photo' ? 'your own scan photo' : 'none');

    if (p.from_spread) line('Extracted from', `one of your multi-card photos (#${p.from_spread})`);
    if (p.identified_by) line('Identified by', p.identified_by);
    if (p.read_confidence > 0) line('Read confidence', `${Math.round(p.read_confidence * 100)}%`);
    if (p.added_at) line('Added', new Date(p.added_at).toLocaleString());

    if (!p.scan_photo) {
      const note = el('div', 'prov-note');
      note.textContent = 'No photograph of this card was ever stored, so there is no evidence it was scanned. '
        + 'It came from a bad read of a multi-card photo, or from an import. If you do not own it, delete it.';
      host.appendChild(note);
    } else {
      // Show the actual photo, which is the proof rather than a claim about it.
      const shot = el('img', 'prov-photo');
      shot.alt = 'The photo taken when this card was scanned';
      shot.loading = 'lazy';
      shot.src = `/api/portfolio/${cardId}/photo.jpg`;
      shot.addEventListener('error', () => shot.remove(), { once: true });
      host.appendChild(shot);
    }
  } catch (err) {
    host.textContent = `Could not check: ${err.message}`;
  }
}

function renderSheetBody() {
  const card = cardById(state.openCardId);
  const body = $('sheetBody');
  body.innerHTML = '';
  if (!card) return;

  // Hero: value, what it is made of, and how much to trust it.
  const hero = el('div', 'sheet-hero');
  hero.appendChild(cardArt(card, 'sheet-art', { full: true }));

  const estimated = card.price_tier === 'estimated';
  const figures = el('div', 'sheet-figures');
  figures.append(el('div', 'figure-label',
    card.quantity > 1 ? `${card.quantity} copies worth` : (estimated ? 'Estimated value' : 'Market value')));
  figures.append(el('div', 'figure-value', card.unit_price > 0 ? money(card.total_value) : '—'));

  if (card.unit_price > 0 && card.quantity > 1) {
    figures.append(el('div', 'figure-note', `${money(card.unit_price)} each at Near Mint, adjusted per copy below`));
  } else if (card.unit_price > 0) {
    figures.append(el('div', 'figure-note', `${money(card.unit_price)} Near Mint · adjusted for condition`));
  } else {
    // The server names the sources it asked and the ones it could not, which is
    // the difference between "this card has no market" and "the only source
    // that lists it was never contacted". A generic sentence hid the second
    // case entirely.
    figures.append(el('div', 'figure-note', card.price_explanation
      || (card.is_non_english
        // Being explicit matters here: the absence of a price is a deliberate
        // choice, not a bug. English marketplaces quote English printings.
        ? `No marketplace quotes a price for ${card.language_label} printings of this card. English prices are not shown as a stand-in, because they are not this card's price.`
        : 'No marketplace quotes a price for this card yet. The app tries again on every refresh.')));
  }

  // Where an estimate says what it is. The number is above, in the same place
  // and the same size as any other value; this is the sentence that qualifies
  // it, rather than a badge that withholds it.
  if (estimated && card.price_explanation) {
    figures.append(el('div', 'figure-note figure-note-est', card.price_explanation));
  }

  const pills = el('div', 'figure-pills');
  const conf = Number(card.price_confidence) || 0;

  if (card.unit_price > 0) {
    if (isUnverifiedPrice(card)) {
      // A price with no recorded provenance came from the old pipeline. It is
      // unverified, not zero-confidence — saying "0%" about a real price is a
      // lie in the other direction.
      pills.appendChild(el('span', 'pill pill-warn', 'Not verified yet'));
    } else {
      const level = conf >= 0.8 ? 'good' : conf >= 0.55 ? 'warn' : 'bad';
      const pill = el('span', `pill pill-${level}`);
      pill.append(el('span', 'pill-dot'), el('span', null, `${Math.round(conf * 100)}% confidence`));
      pills.appendChild(pill);
      if (card.price_marketplace) pills.appendChild(el('span', 'pill', sourceLabel(card.price_marketplace)));
      // Suppressed on an estimate: the sentence above already says the printing
      // could not be confirmed, and saying it twice reads as two problems.
      if (!card.price_variant_matched && !estimated) {
        pills.appendChild(el('span', 'pill pill-warn', 'Printing assumed'));
      }
    }
    // One word for the tier, next to the confidence it already scaled. There
    // is no separate "unconfirmed card" warning any more: an estimate is a
    // priced card, and flagging it twice implied something was owed.
    if (estimated) pills.appendChild(el('span', 'pill pill-warn', 'Estimated'));
  }
  if (card.has_mixed_conditions) pills.appendChild(el('span', 'pill', 'Mixed conditions'));
  if (pills.children.length) figures.appendChild(pills);

  if (isUnverifiedPrice(card) || card.unit_price === 0) {
    const repriceBtn = el('button', 'btn btn-glass btn-sm', 'Re-price now');
    repriceBtn.style.marginTop = '10px';
    repriceBtn.addEventListener('click', () => repriceCard(card.id, repriceBtn));
    figures.appendChild(repriceBtn);
  }

  hero.appendChild(figures);
  body.appendChild(hero);

  // Where this card came from. Loaded after the sheet is drawn so it never
  // delays it; the panel fills itself in.
  const provenance = el('div', 'panel glass');
  provenance.id = 'provenancePanel';
  provenance.append(el('div', 'section-title', 'Where this card came from'));
  provenance.append(el('div', 'prov-body', 'Checking…'));
  body.appendChild(provenance);
  loadProvenance(card.id, provenance);

  // Copies
  const copiesPanel = el('div', 'panel glass');
  const copiesTitle = el('div', 'section-title');
  copiesTitle.append(el('span', null, `Copies you own (${card.quantity})`));
  const addBtn = el('button', 'btn btn-quiet btn-sm', '+ Add copy');
  addBtn.addEventListener('click', () => openCopyModal(card.id, null));
  copiesTitle.appendChild(addBtn);
  copiesPanel.appendChild(copiesTitle);

  const copies = el('div', 'copies');
  copies.style.marginTop = '11px';
  (card.copies || []).forEach((copy, i) => {
    const row = el('div', 'copy');
    row.append(el('div', 'copy-n', `#${i + 1}`));

    const main = el('div', 'copy-main');
    main.append(el('div', 'copy-cond', copy.grade ? `${copy.grade} (graded)` : (copy.condition || 'Unknown')));
    const notes = [];
    if (copy.manual_value > 0) notes.push('value set by hand');
    else if (!copy.grade && copy.condition && copy.condition !== 'Near Mint' && copy.condition !== 'Mint') notes.push('condition-adjusted');
    if (copy.acquired_price > 0) notes.push(`paid ${money(copy.acquired_price)}`);
    if (copy.notes) notes.push(copy.notes);
    if (notes.length) main.append(el('div', 'copy-note', notes.join(' · ')));
    row.appendChild(main);

    row.append(el('div', 'copy-val', copy.value > 0 ? money(copy.value) : '—'));

    const actions = el('div', 'copy-actions');
    if (copy.id) {
      const edit = el('button');
      edit.title = 'Edit this copy';
      edit.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>';
      edit.addEventListener('click', () => openCopyModal(card.id, copy));
      const del = el('button', 'danger');
      del.title = 'Remove this copy';
      del.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/></svg>';
      del.addEventListener('click', () => removeCopy(card, copy));
      actions.append(edit, del);
    }
    row.appendChild(actions);
    copies.appendChild(row);
  });
  copiesPanel.appendChild(copies);
  body.appendChild(copiesPanel);

  // Chart
  const chartPanel = el('div', 'panel glass');
  const chartTitle = el('div', 'section-title');
  chartTitle.append(el('span', null, 'Price history'));
  chartPanel.appendChild(chartTitle);

  const tabs = el('div', 'chart-tabs');
  tabs.style.marginTop = '10px';
  for (const [label, days] of [['7D', 7], ['30D', 30], ['90D', 90], ['All', 0]]) {
    const tab = el('button', days === state.chartDays ? 'active' : '', label);
    tab.addEventListener('click', () => {
      state.chartDays = days;
      tabs.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === tab));
      loadChart(card.id);
    });
    tabs.appendChild(tab);
  }
  chartPanel.appendChild(tabs);
  const chartHost = el('div', 'chart-wrap');
  chartHost.id = 'chartHost';
  chartHost.appendChild(el('div', 'chart-empty', 'Loading…'));
  chartPanel.appendChild(chartHost);
  body.appendChild(chartPanel);

  // Where the price came from
  const sourcePanel = el('div', 'panel glass');
  sourcePanel.id = 'sourcePanel';
  sourcePanel.appendChild(el('div', 'section-title', 'Where this price comes from'));
  const sourceHost = el('div', 'sources');
  sourceHost.id = 'sourceHost';
  sourceHost.style.marginTop = '11px';
  sourceHost.appendChild(el('div', 'chart-empty', 'Loading…'));
  sourcePanel.appendChild(sourceHost);
  body.appendChild(sourcePanel);

  // Details
  const detailPanel = el('div', 'panel glass');
  detailPanel.appendChild(el('div', 'section-title', 'Card details'));
  const details = el('div', 'details');
  details.style.marginTop = '11px';
  const rows = [
    ['Set', card.card_set || '—'],
    ['Number', card.card_number || '—'],
    ['Rarity', card.rarity || '—'],
    ['Printing', card.holo_type || 'Unknown'],
    ['1st Edition', card.is_first_edition ? 'Yes' : 'No'],
    ['Language', card.language || '—'],
    ['Year', card.year ? String(card.year) : '—'],
    ['Price checked', timeAgo(card.last_price_check)],
  ];
  for (const [k, v] of rows) {
    const cell = el('div', 'detail');
    cell.append(el('div', 'detail-k', k), el('div', 'detail-v', v));
    details.appendChild(cell);
  }
  detailPanel.appendChild(details);
  body.appendChild(detailPanel);

  const removeBtn = el('button', 'btn btn-glass btn-danger btn-block', 'Remove this card entirely');
  removeBtn.addEventListener('click', () => removeCard(card));
  body.appendChild(removeBtn);

  hydrateLocalImages(body);
}

async function loadPriceDetail(cardId) {
  const host = $('sourceHost');
  if (!host) return;
  try {
    const data = await api(`/api/portfolio/${cardId}/prices`);
    if (state.openCardId !== cardId) return;
    host.innerHTML = '';

    const entries = Object.entries(data.sources || {});
    if (!entries.length) {
      host.appendChild(el('div', 'chart-empty', 'No market quotes were recorded for this card yet.'));
      return;
    }

    for (const [key, s] of entries) {
      const row = el('div', `source-row${s.used ? '' : ' unused'}`);
      const name = el('div', 'source-name', sourceLabel(key));
      row.appendChild(name);
      if (s.currency && s.currency !== 'USD') {
        row.appendChild(el('span', 'source-native', `${s.nativePrice} ${s.currency}`));
      }
      if (!s.variantMatched) row.appendChild(el('span', 'pill pill-warn', 'other printing'));
      row.appendChild(el('div', 'source-price', money(s.price)));
      host.appendChild(row);
    }

    const summary = el('div', 'copy-note');
    summary.style.marginTop = '4px';
    const bits = [];
    if (data.low && data.high && data.low !== data.high) bits.push(`Sources ranged ${money(data.low)}–${money(data.high)}`);
    if (data.variant) bits.push(`priced as ${data.variant}`);
    bits.push(`checked ${timeAgo(data.checkedAt)}`);
    summary.textContent = bits.join(' · ');
    host.appendChild(summary);

    if (data.priceSourceUrl) {
      const link = el('a', 'pill', 'Open on the marketplace ↗');
      link.href = data.priceSourceUrl;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.style.marginTop = '6px';
      link.style.alignSelf = 'flex-start';
      host.appendChild(link);
    }
  } catch {
    host.innerHTML = '';
    host.appendChild(el('div', 'chart-empty', 'Could not load the price breakdown.'));
  }
}

async function loadChart(cardId) {
  const host = $('chartHost');
  if (!host) return;
  try {
    const data = await api(`/api/portfolio/${cardId}/history`);
    if (state.openCardId !== cardId) return;

    let points = (data.history || []).map((h) => ({ t: new Date(h.recorded_at).getTime(), v: Number(h.price) }))
      .filter((p) => p.v > 0 && Number.isFinite(p.t));

    if (state.chartDays > 0) {
      const cutoff = Date.now() - state.chartDays * 86400000;
      const windowed = points.filter((p) => p.t >= cutoff);
      if (windowed.length >= 2) points = windowed;
    }

    host.innerHTML = '';
    host.appendChild(points.length >= 2
      ? lineChart(points)
      : el('div', 'chart-empty', 'Only one price recorded so far. The chart fills in as daily prices are collected.'));
  } catch {
    host.innerHTML = '';
    host.appendChild(el('div', 'chart-empty', 'Could not load price history.'));
  }
}

/** Small dependency-free area chart — no CDN, themes with CSS variables. */
function lineChart(points) {
  const NS = 'http://www.w3.org/2000/svg';
  const W = 320, H = 148, PAD_X = 4, PAD_Y = 10;
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('class', 'chart-svg');
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('preserveAspectRatio', 'none');

  const values = points.map((p) => p.v);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const range = max - min || Math.max(max * 0.1, 1);
  const x = (i) => PAD_X + (i / (points.length - 1)) * (W - PAD_X * 2);
  const y = (v) => PAD_Y + (1 - (v - min) / range) * (H - PAD_Y * 2);

  const rising = values[values.length - 1] >= values[0];
  const stroke = rising ? 'var(--up)' : 'var(--down)';
  const id = `g${Math.random().toString(36).slice(2, 8)}`;

  const defs = document.createElementNS(NS, 'defs');
  const grad = document.createElementNS(NS, 'linearGradient');
  grad.setAttribute('id', id);
  grad.setAttribute('x1', '0'); grad.setAttribute('y1', '0');
  grad.setAttribute('x2', '0'); grad.setAttribute('y2', '1');
  const s1 = document.createElementNS(NS, 'stop');
  s1.setAttribute('offset', '0%'); s1.setAttribute('stop-color', stroke); s1.setAttribute('stop-opacity', '0.28');
  const s2 = document.createElementNS(NS, 'stop');
  s2.setAttribute('offset', '100%'); s2.setAttribute('stop-color', stroke); s2.setAttribute('stop-opacity', '0');
  grad.append(s1, s2);
  defs.appendChild(grad);
  svg.appendChild(defs);

  const line = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)} ${y(p.v).toFixed(1)}`).join(' ');

  const area = document.createElementNS(NS, 'path');
  area.setAttribute('d', `${line} L${x(points.length - 1).toFixed(1)} ${H} L${x(0).toFixed(1)} ${H} Z`);
  area.setAttribute('fill', `url(#${id})`);
  svg.appendChild(area);

  const path = document.createElementNS(NS, 'path');
  path.setAttribute('d', line);
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', stroke);
  path.setAttribute('stroke-width', '2');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  path.setAttribute('vector-effect', 'non-scaling-stroke');
  svg.appendChild(path);

  const dot = document.createElementNS(NS, 'circle');
  dot.setAttribute('cx', x(points.length - 1).toFixed(1));
  dot.setAttribute('cy', y(values[values.length - 1]).toFixed(1));
  dot.setAttribute('r', '3');
  dot.setAttribute('fill', stroke);
  svg.appendChild(dot);

  const wrap = el('div');
  wrap.appendChild(svg);
  const legend = el('div', 'copy-note');
  legend.style.marginTop = '6px';
  legend.textContent = `${money(min)} – ${money(max)} over ${points.length} recorded price${points.length === 1 ? '' : 's'}`;
  wrap.appendChild(legend);
  return wrap;
}

// Drag-to-dismiss on mobile, the way a native sheet behaves.
(function enableSheetDrag() {
  let startY = 0;
  let delta = 0;
  let dragging = false;

  const start = (e) => {
    if (window.innerWidth > 860) return;
    dragging = true;
    delta = 0;
    startY = e.touches ? e.touches[0].clientY : e.clientY;
    sheet.classList.add('dragging');
  };
  const move = (e) => {
    if (!dragging) return;
    const y = e.touches ? e.touches[0].clientY : e.clientY;
    delta = Math.max(0, y - startY);
    sheet.style.transform = `translateY(${delta}px)`;
  };
  const end = () => {
    if (!dragging) return;
    dragging = false;
    sheet.classList.remove('dragging');
    sheet.style.transform = '';
    if (delta > 110) closeSheet();
  };

  for (const node of [$('sheetHead'), $('sheetGrip')]) {
    node.addEventListener('touchstart', start, { passive: true });
    node.addEventListener('touchmove', move, { passive: true });
    node.addEventListener('touchend', end);
  }
})();

// ── COPIES ───────────────────────────────────────────────────────

let copyContext = { cardId: null, copyId: null };

function openCopyModal(cardId, copy) {
  copyContext = { cardId, copyId: copy?.id || null };
  $('copyModalTitle').textContent = copy ? 'Edit this copy' : 'Add another copy';

  const select = $('copyCondition');
  select.innerHTML = '';
  const conditions = state.pricing?.conditions?.length
    ? state.pricing.conditions
    : ['Mint', 'Near Mint', 'Lightly Played', 'Moderately Played', 'Heavily Played', 'Damaged', 'Unknown'];
  for (const c of conditions) {
    const opt = el('option', null, c);
    opt.value = c;
    select.appendChild(opt);
  }
  select.value = copy?.condition || 'Near Mint';

  $('copyGrade').value = copy?.grade || '';
  $('copyPaid').value = copy?.acquired_price > 0 ? copy.acquired_price : '';
  $('copyManual').value = copy?.manual_value > 0 ? copy.manual_value : '';
  $('copyNotes').value = copy?.notes || '';

  openModal('copyModal');
}

$('copySaveBtn').addEventListener('click', async () => {
  const payload = {
    condition: $('copyCondition').value,
    grade: $('copyGrade').value.trim(),
    acquired_price: Number($('copyPaid').value) || 0,
    manual_value: Number($('copyManual').value) || 0,
    notes: $('copyNotes').value.trim(),
  };
  try {
    if (copyContext.copyId) {
      await api(`/api/portfolio/copies/${copyContext.copyId}`, { method: 'PATCH', body: JSON.stringify(payload) });
      toast('Copy updated', 'success');
    } else {
      await api(`/api/portfolio/${copyContext.cardId}/copies`, { method: 'POST', body: JSON.stringify(payload) });
      toast('Copy added', 'success');
    }
    closeModals();
    await loadCollection();
    if (state.openCardId) renderSheetBody();
  } catch (err) {
    toast(err.message, 'error');
  }
});

async function removeCopy(card, copy) {
  const last = card.quantity <= 1;
  const question = last
    ? `Remove the last copy of ${card.card_name}? This removes the card from your collection.`
    : `Remove one copy of ${card.card_name}? You will have ${card.quantity - 1} left.`;
  if (!confirm(question)) return;

  try {
    const result = await api(`/api/portfolio/copies/${copy.id}`, { method: 'DELETE' });
    toast(result.cardRemoved ? 'Card removed' : 'Copy removed', 'success');
    if (result.cardRemoved) closeSheet();
    await loadCollection();
    if (state.openCardId) renderSheetBody();
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function removeCard(card) {
  if (!confirm(`Remove ${card.card_name} and all ${card.quantity} cop${card.quantity === 1 ? 'y' : 'ies'} from your collection?`)) return;
  try {
    await api(`/api/portfolio/${card.id}`, { method: 'DELETE' });
    toast('Card removed', 'success');
    closeSheet();
    await loadCollection();
  } catch (err) {
    toast(err.message, 'error');
  }
}

// ── EDIT CARD ────────────────────────────────────────────────────

$('sheetEditBtn').addEventListener('click', () => {
  const card = cardById(state.openCardId);
  if (!card) return;
  $('editName').value = card.card_name || '';
  $('editSet').value = card.card_set || '';
  $('editNumber').value = card.card_number || '';
  $('editHolo').value = ['Unknown', 'Non-Holo', 'Holofoil', 'Reverse Holo', 'Cosmos Holo'].includes(card.holo_type)
    ? card.holo_type : 'Unknown';
  $('editLanguage').value = card.language || 'English';
  $('editFirstEd').checked = Boolean(card.is_first_edition);
  openModal('editModal');
});

$('editSaveBtn').addEventListener('click', async () => {
  const id = state.openCardId;
  if (!id) return;
  const btn = $('editSaveBtn');
  btn.disabled = true;
  btn.textContent = 'Re-pricing…';
  try {
    const holo = $('editHolo').value;
    const result = await api(`/api/portfolio/${id}/edit`, {
      method: 'POST',
      body: JSON.stringify({
        card_name: $('editName').value.trim(),
        card_set: $('editSet').value.trim(),
        card_number: $('editNumber').value.trim(),
        holo_type: holo,
        language: $('editLanguage').value.trim() || 'English',
        is_first_edition: $('editFirstEd').checked,
        is_holo: holo === 'Holofoil' || holo === 'Reverse Holo' || holo === 'Cosmos Holo',
      }),
    });
    closeModals();
    toast(result.price > 0 ? `Re-priced at ${money(result.price)}` : 'Saved, but no market price was found', result.price > 0 ? 'success' : 'info');
    await loadCollection();
    if (state.openCardId) {
      const card = cardById(state.openCardId);
      if (card) openSheet(card.id); else closeSheet();
    }
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Save & re-price';
  }
});

// ── MODALS ───────────────────────────────────────────────────────

function openModal(id) {
  $(id).classList.add('open');
  $(id).setAttribute('aria-hidden', 'false');
  scrim.classList.add('open');
}

function closeModals() {
  document.querySelectorAll('.modal.open').forEach((m) => {
    m.classList.remove('open');
    m.setAttribute('aria-hidden', 'true');
  });
  if (!state.openCardId) scrim.classList.remove('open');
}

document.querySelectorAll('[data-close-modal]').forEach((b) => b.addEventListener('click', closeModals));

// ── MERGE DUPLICATES ─────────────────────────────────────────────

$('openMergeBtn').addEventListener('click', openMergeModal);
$('dupeBannerBtn').addEventListener('click', openMergeModal);

async function openMergeModal() {
  openModal('mergeModal');
  const body = $('mergeBody');
  body.innerHTML = '';
  $('mergeIntro').textContent = 'Checking your collection…';
  $('mergeConfirmBtn').disabled = true;

  try {
    const { groups } = await api('/api/portfolio/duplicates');
    body.innerHTML = '';

    if (!groups.length) {
      $('mergeIntro').textContent = 'Nothing to merge — every printing already sits on a single card.';
      return;
    }

    const rows = groups.reduce((sum, g) => sum + g.row_count, 0);
    const one = groups.length === 1;
    $('mergeIntro').textContent =
      `${one ? 'One printing is' : `${groups.length} printings are`} split across ${rows} separate rows. ` +
      'Merging keeps every copy and all price history, and puts them under one card.';

    for (const g of groups) {
      const row = el('label', 'dupe-group');
      const box = el('input');
      box.type = 'checkbox';
      box.checked = true;
      box.value = g.variant_key;
      row.appendChild(box);

      const info = el('div', 'dupe-group-body');
      info.append(el('div', 'dupe-group-name', g.card_name || 'Unknown'));
      info.append(el('div', 'dupe-group-meta', [g.card_set, g.card_number].filter(Boolean).join(' · ') || '—'));
      row.appendChild(info);

      row.appendChild(el('div', 'dupe-group-count', `${g.row_count} rows → 1`));
      body.appendChild(row);
    }

    $('mergeConfirmBtn').disabled = false;
  } catch (err) {
    $('mergeIntro').textContent = `Could not check for duplicates: ${err.message}`;
  }
}

$('mergeConfirmBtn').addEventListener('click', async () => {
  const keys = [...$('mergeBody').querySelectorAll('input:checked')].map((i) => i.value);
  if (!keys.length) { toast('Nothing selected', 'info'); return; }

  const btn = $('mergeConfirmBtn');
  btn.disabled = true;
  btn.textContent = 'Merging…';
  try {
    const result = await api('/api/portfolio/merge-duplicates', {
      method: 'POST',
      body: JSON.stringify({ confirm: true, variantKeys: keys }),
    });
    closeModals();
    toast(`Merged ${result.mergedGroups} card${result.mergedGroups === 1 ? '' : 's'}, ${result.removedRows} duplicate rows folded in`, 'success');
    await loadCollection();
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Merge selected';
  }
});

// ── REFRESH ──────────────────────────────────────────────────────

async function refreshPrices(button) {
  const original = button?.textContent;
  if (button) { button.disabled = true; button.textContent = 'Refreshing…'; }
  try {
    // The server prices a few cards per request; keep asking until the pass
    // is done. Not awaited, as before: the refresh runs while you browse
    // (it stops if the app is closed — the daily scheduled refresh covers it).
    toast('Refreshing prices in the background', 'info');
    window.WorkerTools.runJob('/api/portfolio/refresh-prices')
      .catch((err) => { toast(err.message, 'error'); showRefreshProgress(null); });
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    if (button) { button.disabled = false; button.textContent = original; }
  }
}

/**
 * Re-check everything in Needs review.
 *
 * The most common reason a card landed here was fixable in the app rather than
 * on the card — most recently, a non-English card the identity code could not
 * read at all — so a per-card fix was the wrong shape for a whole shelf.
 */
$('recheckReviewBtn').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  const original = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Re-checking…';
  try {
    const { first } = await window.WorkerTools.runJob('/api/portfolio/recheck-review', {
      onStep: (r, step) => { if (step === 0) toast(r.message || 'Re-checking…', 'info', 5000); },
    });
    if (first && !first.started) toast(first.message || 'Nothing to re-check.', 'info', 5000);
  } catch (err) {
    toast(err.message, 'error', 6000);
  } finally {
    btn.disabled = false;
    btn.textContent = original;
  }
});

/**
 * The photographs the collection was built from.
 *
 * These are pictures of whole binder pages — six or eight cards across — that
 * an earlier scanner filed as single cards. They are no longer in the
 * collection at all, because they are not cards; they are shown here as what
 * they are, with the one action that matters attached to them.
 */
async function loadSourcePhotos() {
  const panel = $('sourcePhotoPanel');
  if (!panel) return;
  try {
    const r = await api('/api/portfolio/source-photos');
    const pending = (r.photos || []).filter(p => !p.done);
    const unchecked = r.unchecked || 0;
    panel.hidden = pending.length === 0 && unchecked === 0;
    if (panel.hidden) return;

    // No card count is claimed until a photo has actually been read: a 2x1
    // spread and a 6x3 are the same shape, so the number cannot be known from
    // the outside, and inventing one would be the sort of confident wrong
    // figure this app keeps having to remove.
    //
    // The two numbers are kept apart on purpose. Pages are known pages. The
    // unchecked ones are almost all ordinary cards — saying so is the
    // difference between an honest queue and a claim that the whole collection
    // is broken.
    const known = pending.length
      ? `${pending.length} photo${pending.length === 1 ? '' : 's'} of your collection ${pending.length === 1 ? 'is' : 'are'} still whole, each holding a page of cards. `
      : '';
    const rest = unchecked
      ? `${known ? 'A further ' : ''}${unchecked} photo${unchecked === 1 ? '' : 's'} ${unchecked === 1 ? 'has' : 'have'} never been checked — a page held upright looks just like a card until it is read, so these are read to find out. Ones that hold a single card stay exactly as they are.`
      : '';
    $('sourcePhotoText').textContent = r.recognitionReady
      ? `${known}${rest} Reading them adds every card inside as its own entry, priced and filed by set and type.`.trim()
      : `${known}${rest} Card recognition is not configured on the server, so they cannot be read yet.`.trim();

    const strip = $('sourcePhotoStrip');
    strip.innerHTML = '';
    for (const photo of pending.slice(0, 12)) {
      const img = el('img', 'source-thumb');
      // Served as bytes, not base64 in the listing: a page photo is the
      // largest thing in the database and this panel is on the main view.
      img.src = `/api/portfolio/${photo.id}/photo.jpg`;
      img.alt = 'A page of cards waiting to be read';
      img.loading = 'lazy';
      strip.appendChild(img);
    }
    $('extractSourceBtn').disabled = !r.recognitionReady;
  } catch {
    panel.hidden = true;
  }
}

$('extractSourceBtn')?.addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  const original = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Reading…';
  try {
    const r = await api('/api/portfolio/extract-source-photos', { method: 'POST' });
    toast(r.message || 'Reading your photos…', 'info', 7000);
  } catch (err) {
    toast(err.message, 'error', 6000);
  } finally {
    btn.disabled = false;
    btn.textContent = original;
  }
});

/** Live progress while the source photos are being read. */
function showExtractProgress(payload) {
  const note = $('syncNote');
  if (!note) return;
  if (!payload) { note.textContent = ''; note.classList.remove('busy'); return; }
  note.classList.add('busy');
  note.textContent = payload.added
    ? `${payload.message} — ${payload.added} card${payload.added === 1 ? '' : 's'} added so far`
    : payload.message;
}

/** Live progress for the bulk re-check, in the same place as a refresh. */
function showRecheckProgress(payload) {
  const note = $('syncNote');
  if (!note) return;
  if (!payload) { note.textContent = ''; note.classList.remove('busy'); return; }
  note.classList.add('busy');
  note.textContent = `Re-checking ${payload.done} of ${payload.total} — ${payload.confirmed} confirmed`;
}

/**
 * A full refresh takes minutes for a real collection, so it reports which card
 * it is on. Without this the only evidence anything was happening was prices
 * eventually changing, which is indistinguishable from nothing happening.
 */
function showRefreshProgress(payload) {
  const note = $('syncNote');
  if (!note) return;
  if (!payload) { note.textContent = ''; note.classList.remove('busy'); return; }
  note.classList.add('busy');
  note.textContent = `Re-pricing ${payload.done} of ${payload.total} — ${payload.card_name}`;
}

$('refreshBtn').addEventListener('click', (e) => refreshPrices(e.currentTarget));
$('settingsRefreshBtn').addEventListener('click', (e) => refreshPrices(e.currentTarget));
$('unverifiedBannerBtn').addEventListener('click', (e) => refreshPrices(e.currentTarget));

// ── TRACKING STATUS ──────────────────────────────────────────────

const whenFrom = (ts) => {
  if (!ts) return 'never';
  const diff = new Date(ts).getTime() - Date.now();
  const hours = Math.round(Math.abs(diff) / 3600000);
  const label = hours < 48 ? `${hours}h` : `${Math.round(hours / 24)} days`;
  return diff > 0 ? `in ${label}` : `${label} ago`;
};

/**
 * The books, in the app.
 *
 * The collection announced $20,000 and there was no way to ask it why. Each
 * row here is a claim of a different strength, they add up to the total, and
 * the cards with no photograph behind them are named — because "where did this
 * card come from" is the question a wrong number always raises first.
 */
async function loadAccounting() {
  const host = $('accountingBody');
  if (!host) return;
  try {
    const a = await api('/api/portfolio/accounting');
    host.innerHTML = '';
    host.className = '';

    const rows = [
      ['Confirmed', a.confirmed, 'good', 'matched to a printing and priced against it'],
      ['Estimated', a.estimated, 'warn', 'priced, but the exact printing was never confirmed'],
      ['Not verified yet', a.unverified, 'warn', 'priced by an earlier version that recorded no source'],
      ['No price yet', a.unpriced, 'muted', 'no marketplace quotes these'],
    ];

    for (const [label, bucket, tone, why] of rows) {
      if (!bucket || !bucket.cards) continue;
      const row = el('div', 'acct-row');
      const labelCell = el('div', 'acct-label');
      labelCell.append(
        el('div', 'acct-name', `${label} — ${bucket.cards} card${bucket.cards === 1 ? '' : 's'}`),
        el('div', 'acct-why', why),
      );
      row.append(el('div', `acct-dot acct-${tone}`), labelCell, el('div', 'acct-value', money(bucket.value)));
      host.appendChild(row);
    }

    const total = el('div', 'acct-row acct-total');
    total.append(el('div', 'acct-dot'), el('div', 'acct-label', 'Total'), el('div', 'acct-value', money(a.total)));
    host.appendChild(total);

    // The raw row counts and the database they came from, so the figures above
    // can be checked against the Neon console without taking the app's word.
    try {
      const r = await api('/api/portfolio/reconcile');
      const note = el('div', 'acct-note');
      note.append(el('b', null, 'Straight from the database'));
      const list = el('div', 'acct-list');
      const c = r.counts;
      list.append(
        el('div', 'acct-item', `${c.cards_listed} card rows (${c.copies} copies, ${c.distinct_printings} distinct printings)`),
        el('div', 'acct-item', `${c.source_photos} source photos, ${c.price_points} price points recorded`),
        el('div', 'acct-item muted', `${r.database.name} on ${r.database.host || 'the configured host'}`),
        el('div', 'acct-item muted', 'These are plain COUNT(*) figures — compare them with the Neon console. If they disagree, the two are different databases or branches.'),
      );
      note.appendChild(list);
      host.appendChild(note);
    } catch { /* the books still stand without it */ }

    if (a.withoutPhoto.length) {
      const note = el('div', 'acct-note');
      note.append(el('b', null, `${a.withoutPhoto.length} card${a.withoutPhoto.length === 1 ? '' : 's'} with no photograph`));
      note.append(el('div', 'acct-why',
        'These were never scanned — they came from a spread photo or an import. If one looks wrong, it is the place to start.'));
      const list = el('div', 'acct-list');
      for (const card of a.withoutPhoto.slice(0, 12)) {
        list.append(el('div', 'acct-item',
          `${card.card_name}${card.card_number ? ` · ${card.card_number}` : ''} — ${card.unit_price > 0 ? money(card.total_value) : 'no price'}`));
      }
      if (a.withoutPhoto.length > 12) {
        list.append(el('div', 'acct-item muted', `…and ${a.withoutPhoto.length - 12} more`));
      }
      note.appendChild(list);
      host.appendChild(note);
    }
  } catch (err) {
    host.textContent = `Could not load the books: ${err.message}`;
  }
}

/**
 * Restore a backup into whatever database the app is pointed at.
 *
 * The whole of migrating between hosts: swap DATABASE_URL, drop the file. Done
 * in the browser rather than as a curl incantation because the person who
 * needs it is standing in front of a broken app, not a terminal.
 */
/**
 * Add a list of cards that have already been identified.
 *
 * Deliberately not the restore door: restoring over a live collection means
 * replacing it, and this is an addition. The server does the identifying and
 * the pricing, so all this has to do is refuse anything that is not a card
 * list and then get out of the way.
 */
$('refreshArtworkBtn')?.addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  const original = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Looking…';
  try {
    await window.WorkerTools.runJob('/api/portfolio/refresh-artwork', {
      onStep: (r, step) => { if (step === 0) toast(r.message || 'Finding artwork…', 'info', 7000); },
    });
    showExtractProgress(null);
  } catch (err) {
    toast(err.message, 'error', 6000);
  } finally {
    btn.disabled = false;
    btn.textContent = original;
  }
});

$('addListFile')?.addEventListener('change', async (e) => {
  const file = e.currentTarget.files?.[0];
  e.currentTarget.value = '';           // let the same file be picked again after a refusal
  if (!file) return;

  let list;
  try {
    list = JSON.parse(await file.text());
  } catch {
    return toast('That file is not readable JSON.', 'error', 6000);
  }
  if (list?.format !== 'jackspokemon/cards-v1') {
    return toast('That is not a jackspokemon card list.', 'error', 6000);
  }

  const count = (list.cards || []).length;
  if (!count) return toast('That list has no cards in it.', 'error', 6000);

  try {
    await window.WorkerTools.runJob('/api/portfolio/add-identified', {
      body: list,
      onStep: (r, step) => { if (step === 0) toast(r.message || `Adding ${count} cards…`, 'info', 7000); },
    });
    showExtractProgress(null);
  } catch (err) {
    toast(err.message, 'error', 7000);
  }
});

$('restoreFile')?.addEventListener('change', async (e) => {
  const file = e.currentTarget.files?.[0];
  e.currentTarget.value = '';           // let the same file be picked again after a refusal
  if (!file) return;

  let backup;
  try {
    backup = JSON.parse(await file.text());
  } catch {
    return toast('That file is not readable JSON.', 'error', 6000);
  }
  if (backup?.format !== 'jackspokemon/v1') {
    return toast('That is not a jackspokemon backup file.', 'error', 6000);
  }

  const summary = `${backup.counts?.cards ?? 0} cards, ${backup.counts?.copies ?? 0} copies, `
    + `${backup.counts?.history ?? 0} price points`;
  toast(`Restoring ${summary}…`, 'info', 5000);

  const send = (replace) => api(`/api/portfolio/import${replace ? '?replace=1' : ''}`, {
    method: 'POST', body: JSON.stringify(backup),
  });

  try {
    let result;
    try {
      result = await send(false);
    } catch (err) {
      // The server refuses to restore over a live collection, because a
      // restore that appends is a duplication event. Ask, then obey.
      if (!/already holds/i.test(err.message)) throw err;
      if (!confirm(`${err.message}\n\nReplace everything in this database with the backup?`)) {
        return toast('Restore cancelled — nothing was changed.', 'info');
      }
      result = await send(true);
    }
    toast(result.message || `Restored ${summary}.`, 'success', 8000);
    loadCollection();
  } catch (err) {
    toast(`Restore failed: ${err.message}`, 'error', 9000);
  }
});

async function loadHealth() {
  const host = $('healthBody');
  if (!host) return;
  try {
    const h = await api('/api/health');
    host.innerHTML = '';
    host.className = '';

    const live = h.sources.filter((s) => s.live);
    const rows = [
      ['Price sources live', `${live.length} of ${h.sources.length} — ${live.map((s) => s.name).join(', ')}`,
        live.length >= 3 ? 'good' : 'warn'],
      ['Prices last refreshed', h.schedule.lastRefreshAt ? whenFrom(h.schedule.lastRefreshAt) : 'not yet — first run is due',
        h.schedule.lastRefreshAt ? 'good' : 'warn'],
      ['Next automatic refresh', h.schedule.running ? 'running now'
        : h.schedule.overdue ? 'due — starts within 15 minutes'
        : whenFrom(h.schedule.nextRefreshAt), 'good'],
      ['Refresh frequency', `every ${h.schedule.everyDays} day${h.schedule.everyDays === 1 ? '' : 's'}`, 'good'],
      ['Cards with a verified price', `${h.cards.verified} of ${h.cards.total}`,
        h.cards.verified === h.cards.total ? 'good' : 'warn'],
    ];

    // What a refresh will actually get through, and when.
    //
    // Seeing "662 unpriced" with nothing else on screen reads as an app that
    // has given up. It hasn't: eBay allows a fixed number of calls a day and a
    // large collection takes more than one day to work through, which is a
    // schedule rather than a failure — but only if it says so.
    const ebay = h.sources.find((s) => /eBay/i.test(s.name));
    if (h.cards.unpriced > 0) {
      const n = h.cards.unpriced;
      const cards = `${n} card${n === 1 ? '' : 's'}`;
      // About four calls per card in practice: most answer on the first search,
      // which costs two, and the rest walk further down the ladder.
      const today = ebay?.quota ? Math.floor(ebay.quota.remainingForBulk / 4) : null;
      let detail = cards;
      if (today === null) detail = cards;
      else if (today <= 0) detail = `${cards} — none until eBay's daily allowance resets at midnight UTC`;
      else if (today >= n) detail = `${cards} — today's allowance covers all of them`;
      else detail = `${cards} — about ${today} today, the rest as the allowance resets each day`;
      rows.push(['Still to be priced', detail, 'warn']);
    }
    if (ebay?.quota) {
      rows.push(["eBay calls used today",
        `${ebay.quota.used} of ${ebay.quota.limit}`
          + (ebay.quota.exhausted ? ' — spent, resets at midnight UTC' : ''),
        ebay.quota.exhausted ? 'warn' : 'good']);
    }

    // Label above value: these values are sentences, not figures, and squeezing
    // them into a right-aligned column truncates the labels on a phone.
    for (const [label, value, tone] of rows) {
      const row = el('div', 'health-row');
      row.append(el('div', 'health-label', label));
      const v = el('div', 'health-value', value);
      if (tone === 'warn') v.classList.add('warn');
      row.appendChild(v);
      host.appendChild(row);
    }

    const missing = h.sources.filter((s) => !s.live);
    if (missing.length) {
      const note = el('div', 'field-hint');
      note.style.marginTop = '10px';
      note.textContent =
        `More sources make each price more reliable. Still to add: ${missing.map((s) => s.key).join(', ')} ` +
        '— set them as environment variables on your host and redeploy.';
      host.appendChild(note);
    }
  } catch (err) {
    host.textContent = `Could not load tracking status: ${err.message}`;
  }
}

/**
 * Call every dependency for real and show which one is failing. "Scanning
 * isn't working" and "this card isn't in the database" produce the same
 * message in the scanner, and only this can tell them apart.
 */
$('diagnoseBtn').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  const host = $('diagnoseBody');
  btn.disabled = true;
  btn.textContent = 'Testing…';
  host.innerHTML = '';
  host.appendChild(el('div', 'field-hint', 'Calling each service…'));
  try {
    const d = await api('/api/diagnostics');
    host.innerHTML = '';

    const verdict = el('div', 'health-row');
    verdict.append(el('div', 'health-label', 'Overall'));
    const summary = [
      `Scanning: ${d.summary.scanning}`,
      `Pricing: ${d.summary.pricing}`,
    ].join(' · ');
    const v = el('div', 'health-value', summary);
    if (d.summary.scanning !== 'working' || d.summary.pricing !== 'working') v.classList.add('warn');
    verdict.appendChild(v);
    host.appendChild(verdict);

    for (const check of d.checks) {
      const row = el('div', 'health-row');
      row.append(el('div', 'health-label', `${check.ok ? '✓' : '✕'} ${check.label} · ${check.ms}ms`));
      const value = el('div', 'health-value', check.detail || (check.ok ? 'OK' : 'Failed'));
      if (!check.ok) value.classList.add('warn');
      row.appendChild(value);
      if (!check.ok && check.hint) row.appendChild(el('div', 'field-hint', check.hint));
      host.appendChild(row);
    }
  } catch (err) {
    host.innerHTML = '';
    host.appendChild(el('div', 'health-value warn', `Could not run the test: ${err.message}`));
  } finally {
    btn.disabled = false;
    btn.textContent = 'Run the test';
  }
});

// ── COPY COUNT AUDIT ─────────────────────────────────────────────
//
// Quantity is the one number in this app that cannot be looked up. A price can
// be checked against a marketplace; how many Charizards are physically in the
// binder cannot. And since value is quantity × price, a card photographed twice
// does not merely clutter the list — it inflates the collection total.
//
// So the interface shows the evidence rather than asserting a conclusion: the
// photos, side by side, at a size you can actually judge. Nothing is
// pre-selected for deletion beyond the obvious default, and nothing is removed
// without an explicit confirmation.

/** Copy ids the person has chosen to remove. */
let photoAuditSelection = new Set();

$('photoAuditBtn').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  const original = btn.textContent;
  btn.textContent = 'Checking…';

  photoAuditSelection = new Set();
  $('photoAuditIntro').textContent = 'Comparing every copy against the photo that added it…';
  $('photoAuditBody').innerHTML = '';
  $('photoAuditApplyBtn').disabled = true;
  openModal('photoAuditModal');

  try {
    let audit = await api('/api/portfolio/photo-audit');
    // Perceptual hashes are computed in the browser (no image library on the
    // server). Older photos get theirs the first time this check runs.
    for (let round = 0; audit.needsHashes?.length && round < 10; round++) {
      $('photoAuditIntro').textContent = `Fingerprinting ${audit.needsHashes.length} older photo${audit.needsHashes.length === 1 ? '' : 's'}…`;
      const hashes = {};
      for (const item of audit.needsHashes) {
        try {
          const r = await fetch(item.url);
          if (r.ok) hashes[item.photo_id] = await window.WorkerTools.dhashOfBlob(await r.blob());
        } catch { /* leave it unhashed; it simply will not match */ }
      }
      if (!Object.keys(hashes).length) break;
      await api('/api/photos/phash', { method: 'PUT', body: JSON.stringify({ hashes }) });
      audit = await api('/api/portfolio/photo-audit');
    }
    renderPhotoAudit(audit);
  } catch (err) {
    $('photoAuditIntro').textContent = `Could not run the check: ${err.message}`;
  } finally {
    btn.disabled = false;
    btn.textContent = original;
  }
});

function renderPhotoAudit(audit) {
  const body = $('photoAuditBody');
  body.innerHTML = '';

  if (!audit.cards.length) {
    $('photoAuditIntro').textContent = audit.copiesWithoutPhotos
      ? `Nothing looks duplicated. ${audit.copiesWithoutPhotos} of ${audit.totalCopies} copies have no photo, so those could not be checked either way.`
      : 'Every copy looks like a different physical card. Nothing to change.';
    return;
  }

  $('photoAuditIntro').textContent =
    `${audit.duplicateCopies} cop${audit.duplicateCopies === 1 ? 'y looks' : 'ies look'} like a card already counted, `
    + `across ${audit.cardsAffected} card${audit.cardsAffected === 1 ? '' : 's'}. `
    + `If that is right, the collection is overstated by ${money(audit.overstatedValue)}. `
    + `Untick anything you really do own twice.`;

  for (const card of audit.cards) {
    const block = el('div', 'audit-card');
    block.append(
      el('div', 'audit-card-name', `${card.card_name} ${card.card_number || ''}`.trim()),
      el('div', 'audit-card-meta',
        `${card.card_set || 'Unknown set'} · counted ${card.quantity}, looks like ${card.suggestedQuantity} · ${money(card.unit_price)} each`),
    );

    for (const group of card.groups) {
      const strip = el('div', 'audit-strip');
      // The first copy in each group is kept; every other one is offered for
      // removal, pre-ticked, because that is the answer in the common case.
      group.copies.forEach((copy, i) => {
        const keep = i === 0;
        const cell = el('label', `audit-copy${keep ? ' keep' : ''}`);

        if (copy.image_data) {
          const img = el('img');
          img.src = copy.image_data;
          img.alt = '';
          cell.appendChild(img);
        } else {
          cell.appendChild(el('div', 'audit-copy-nophoto', 'no photo'));
        }

        if (keep) {
          cell.appendChild(el('span', 'audit-tag', 'Keep'));
        } else {
          const box = el('input');
          box.type = 'checkbox';
          box.checked = true;
          photoAuditSelection.add(copy.id);
          box.addEventListener('change', () => {
            if (box.checked) photoAuditSelection.add(copy.id);
            else photoAuditSelection.delete(copy.id);
            syncPhotoAuditButton();
          });
          cell.appendChild(box);
        }
        cell.appendChild(el('span', 'audit-copy-cond', copy.condition || 'Unknown'));
        strip.appendChild(cell);
      });

      const why = el('div', 'audit-why');
      why.textContent = group.sameBatch
        ? `${group.size} photos taken within a minute and a half of each other, all but identical.`
        : `${group.size} photos that match closely, taken at different times — worth a look.`;
      block.append(strip, why);
    }

    body.appendChild(block);
  }

  if (audit.copiesWithoutPhotos) {
    body.appendChild(el('div', 'field-hint',
      `${audit.copiesWithoutPhotos} cop${audit.copiesWithoutPhotos === 1 ? 'y has' : 'ies have'} no photo `
      + 'and were not checked — added by hand, or scanned before photos were kept.'));
  }
  syncPhotoAuditButton();
}

function syncPhotoAuditButton() {
  const btn = $('photoAuditApplyBtn');
  const n = photoAuditSelection.size;
  btn.disabled = n === 0;
  btn.textContent = n ? `Remove ${n} cop${n === 1 ? 'y' : 'ies'}` : 'Remove selected';
}

$('photoAuditApplyBtn').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  btn.textContent = 'Removing…';
  try {
    const result = await api('/api/portfolio/photo-audit/resolve', {
      method: 'POST',
      body: JSON.stringify({ confirm: true, removeCopyIds: [...photoAuditSelection] }),
    });
    toast(`Removed ${result.removed} cop${result.removed === 1 ? 'y' : 'ies'} across ${result.cardsAffected} card${result.cardsAffected === 1 ? '' : 's'}`, 'success');
    closeModals();
    await loadCollection();
  } catch (err) {
    toast(err.message, 'error', 6000);
    btn.disabled = false;
    syncPhotoAuditButton();
  }
});

// ── PRICE HISTORY AUDIT ──────────────────────────────────────────

/** Last resort: drop every cache and reload from the server. */
$('forceUpdateBtn').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  btn.textContent = 'Checking…';
  try {
    const before = state.build;
    if ('serviceWorker' in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.update().catch(() => {})));
    }
    if ('caches' in window) {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
    }
    const v = await api('/api/version');
    if (v.build !== before) {
      toast('New build found — reloading', 'success', 1500);
      setTimeout(() => window.location.reload(), 700);
    } else {
      toast(`Already on the latest build (${v.build})`, 'info');
      loadVersion();
    }
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Check for updates';
  }
});

$('auditHistoryBtn').addEventListener('click', openAuditModal);

async function openAuditModal() {
  openModal('auditModal');
  const body = $('auditBody');
  body.innerHTML = '';
  $('auditIntro').textContent = 'Checking…';
  $('auditPurgeBtn').disabled = true;

  try {
    const audit = await api('/api/portfolio/history-audit');
    body.innerHTML = '';

    if (!audit.pointCount) {
      $('auditIntro').textContent =
        `All ${audit.totalPoints} recorded prices look genuine. Nothing to clean up.`;
      return;
    }

    $('auditIntro').textContent =
      `${audit.pointCount} of ${audit.totalPoints} recorded prices were invented rather than observed — ` +
      'they sit exactly 24 hours apart, which is the signature of the old backfill script. ' +
      'Deleting them leaves only real prices, so charts will look sparse until they fill in again.';

    for (const c of audit.cards) {
      const row = el('div', 'dupe-group');
      const info = el('div', 'dupe-group-body');
      info.append(el('div', 'dupe-group-name', c.card_name || 'Unknown'));
      info.append(el('div', 'dupe-group-meta', `${c.total} recorded prices`));
      row.append(info, el('div', 'dupe-group-count', `${c.fabricated} invented`));
      body.appendChild(row);
    }

    $('auditPurgeBtn').disabled = false;
  } catch (err) {
    $('auditIntro').textContent = `Could not check price history: ${err.message}`;
  }
}

$('auditPurgeBtn').addEventListener('click', async () => {
  if (!confirm('Delete every invented price point? Charts will only show prices actually recorded from here on.')) return;
  const btn = $('auditPurgeBtn');
  btn.disabled = true;
  btn.textContent = 'Deleting…';
  try {
    const result = await api('/api/portfolio/purge-synthetic-history', {
      method: 'POST',
      body: JSON.stringify({ confirm: true }),
    });
    closeModals();
    toast(`Removed ${result.deleted} invented price points`, 'success');
    await loadCollection();
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Delete invented points';
  }
});

// ═══════════════════════════════════════════════════════════════
//  SCANNER
// ═══════════════════════════════════════════════════════════════

const scanner = $('scanner');
const video = $('cameraVideo');
const canvas = $('captureCanvas');

let stream = null;
let facing = 'environment';
let torchOn = false;
let capturing = false;

function openScanner() {
  scanner.classList.add('open');
  document.body.style.overflow = 'hidden';
  state.scanned = [];
  renderTray();
  startCamera();
}

function closeScanner() {
  scanner.classList.remove('open');
  document.body.style.overflow = '';
  stopCamera();
  setTrayOpen(false);
  analysisHide();

  const saved = state.scanned.filter((s) => s.status === 'ok' || s.status === 'dupe');
  if (saved.length) loadCollection();

  // A card no marketplace would quote is the only thing left outstanding after
  // a scan, and it is outstanding on the marketplace's side. Nothing is asked
  // of the person here — this only says where the card went, because it will
  // not appear in the collection totals until it has a price.
  const unpriced = saved.filter((s) => s.needsReview).length;
  if (unpriced) {
    toast(`${unpriced} card${unpriced === 1 ? '' : 's'} saved with no price yet — the app keeps trying on each refresh`, 'info', 6000);
  }
}

$('scannerCloseBtn').addEventListener('click', closeScanner);

async function startCamera() {
  hideScannerMessage();
  if (!navigator.mediaDevices?.getUserMedia) {
    showScannerMessage(icon('camera'), 'Live camera not supported',
      'This browser cannot open a live viewfinder. You can still use your phone’s camera app or pick a photo.');
    return;
  }

  try {
    stopCamera();
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: facing }, width: { ideal: 2560 }, height: { ideal: 1440 } },
      audio: false,
    });
    video.srcObject = stream;
    await video.play();

    const track = stream.getVideoTracks()[0];
    const caps = track.getCapabilities?.() || {};
    $('torchBtn').hidden = !caps.torch;

    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      $('flipBtn').hidden = devices.filter((d) => d.kind === 'videoinput').length < 2;
    } catch { /* device list is not essential */ }

    startAimAssist();
  } catch (err) {
    const denied = err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError';
    showScannerMessage(
      denied ? icon('lock') : icon('camera'),
      denied ? 'Camera access blocked' : 'No camera available',
      denied
        ? 'Allow camera access for this site in your browser settings, or use your phone’s camera app instead.'
        : 'We could not open a camera on this device. Your phone’s camera app and photo library still work.',
    );
  }
}

function stopCamera() {
  stopAimAssist();
  if (stream) {
    stream.getTracks().forEach((t) => t.stop());
    stream = null;
  }
  video.srcObject = null;
  torchOn = false;
  $('torchBtn').classList.remove('active');
}

function showScannerMessage(glyph, title, text) {
  const iconHost = $('scannerMsgIcon');
  iconHost.innerHTML = '';
  iconHost.appendChild(glyph);
  $('scannerMsgTitle').textContent = title;
  $('scannerMsgText').textContent = text;
  $('scannerMsg').classList.add('show');
}

function hideScannerMessage() { $('scannerMsg').classList.remove('show'); }

$('scannerRetryBtn').addEventListener('click', startCamera);
$('scannerNativeBtn').addEventListener('click', () => $('nativeCameraInput').click());
$('scannerPickBtn').addEventListener('click', () => $('libraryInput').click());
$('pickBtn').addEventListener('click', () => $('libraryInput').click());

$('torchBtn').addEventListener('click', async () => {
  if (!stream) return;
  const track = stream.getVideoTracks()[0];
  try {
    torchOn = !torchOn;
    await track.applyConstraints({ advanced: [{ torch: torchOn }] });
    $('torchBtn').classList.toggle('active', torchOn);
  } catch {
    torchOn = false;
    $('torchBtn').classList.remove('active');
    toast('This camera has no controllable torch', 'info');
  }
});

$('flipBtn').addEventListener('click', () => {
  facing = facing === 'environment' ? 'user' : 'environment';
  startCamera();
});

/**
 * Aim assist. Samples the centre of the frame and reports how much fine detail
 * is present: a blurred or empty frame has little, a sharp card in focus has a
 * lot. It only colours the guide and updates the hint — it never blocks a
 * capture, because a hard gate on a heuristic is worse than no gate.
 */
let aimTimer = null;
const aimCanvas = document.createElement('canvas');

function startAimAssist() {
  stopAimAssist();
  aimCanvas.width = 96;
  aimCanvas.height = 96;
  const ctx = aimCanvas.getContext('2d', { willReadFrequently: true });

  aimTimer = setInterval(() => {
    if (!video.videoWidth) return;
    const side = Math.min(video.videoWidth, video.videoHeight) * 0.5;
    ctx.drawImage(video,
      (video.videoWidth - side) / 2, (video.videoHeight - side) / 2, side, side,
      0, 0, 96, 96);

    const { data } = ctx.getImageData(0, 0, 96, 96);
    let sum = 0;
    let sumSq = 0;
    const n = 96 * 96;
    for (let i = 0; i < data.length; i += 4) {
      const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      sum += lum;
      sumSq += lum * lum;
    }
    const mean = sum / n;
    const variance = sumSq / n - mean * mean;

    const dark = mean < 42;
    const sharp = variance > 480;
    scanner.classList.toggle('aim-ok', sharp && !dark);
    $('guideHint').textContent = dark
      ? 'Too dark — try the torch'
      : sharp ? 'Looks good — tap to capture' : 'Fill the frame with one card';
  }, 420);
}

function stopAimAssist() {
  if (aimTimer) clearInterval(aimTimer);
  aimTimer = null;
  scanner.classList.remove('aim-ok');
}

/**
 * Capture. The frame is cropped to the on-screen guide rectangle before upload.
 *
 * This matters more than it sounds: `object-fit: cover` means the video is
 * cropped on screen, so the guide covers a different part of the sensor image
 * than it appears to. Sending the whole frame instead hands the model the table,
 * the binder and your hand along with the card, which is a common cause of
 * misreads.
 */
const CROP_PAD = 0.04; // a little context around the card helps, a lot hurts

/**
 * Pure geometry: given the sensor size, the on-screen stage and the guide
 * rectangle, work out which part of the sensor image the guide is covering.
 * Kept separate from the DOM so it can be tested with plain numbers.
 */
function mapGuideToSource({ videoW, videoH, stage, frame, pad = CROP_PAD }) {
  if (!videoW || !videoH || !stage.width || !stage.height) return null;

  const scale = Math.max(stage.width / videoW, stage.height / videoH);
  const offsetX = (stage.width - videoW * scale) / 2;
  const offsetY = (stage.height - videoH * scale) / 2;

  let sx = (frame.left - stage.left - offsetX) / scale;
  let sy = (frame.top - stage.top - offsetY) / scale;
  let sw = frame.width / scale;
  let sh = frame.height / scale;

  sx -= sw * pad;
  sy -= sh * pad;
  sw += sw * pad * 2;
  sh += sh * pad * 2;

  sx = Math.max(0, Math.min(sx, videoW - 1));
  sy = Math.max(0, Math.min(sy, videoH - 1));
  sw = Math.max(1, Math.min(sw, videoW - sx));
  sh = Math.max(1, Math.min(sh, videoH - sy));

  // Upscale small crops so fine print stays readable, capped so uploads stay small.
  const longest = Math.max(sw, sh);
  const outScale = Math.min(Math.min(1600, longest * 2) / longest, 3);

  return { sx, sy, sw, sh, outW: Math.round(sw * outScale), outH: Math.round(sh * outScale) };
}

function cropToGuide() {
  const geo = mapGuideToSource({
    videoW: video.videoWidth,
    videoH: video.videoHeight,
    stage: $('stage').getBoundingClientRect(),
    frame: $('guideFrame').getBoundingClientRect(),
  });
  if (!geo) return null;

  canvas.width = geo.outW;
  canvas.height = geo.outH;
  canvas.getContext('2d').drawImage(video, geo.sx, geo.sy, geo.sw, geo.sh, 0, 0, geo.outW, geo.outH);
  return canvas;
}

// Exposed for the browser test suite; nothing in the app reads it.
window.__test = {
  mapGuideToSource,
  analysis: { reset: (id, preview) => analysisReset(id, preview), progress: (ev) => onScanProgress(ev) },
};

$('shutterBtn').addEventListener('click', capture);

async function capture() {
  if (capturing || !stream) return;
  capturing = true;
  const shutter = $('shutterBtn');
  shutter.classList.add('busy');

  $('flash').classList.add('fire');
  setTimeout(() => $('flash').classList.remove('fire'), 340);
  buzz(35);

  try {
    const cropped = cropToGuide();
    if (!cropped) throw new Error('Camera is not ready yet');

    const blob = await new Promise((resolve) => cropped.toBlob(resolve, 'image/jpeg', 0.92));
    if (!blob) throw new Error('Could not read the frame');

    const preview = cropped.toDataURL('image/jpeg', 0.4);
    // Deliberately not awaited: you can keep shooting while this one is analysed.
    submitScan(blob, preview, `scan_${Date.now()}.jpg`);
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    // Released quickly so burst-scanning a stack of cards feels immediate.
    setTimeout(() => { capturing = false; shutter.classList.remove('busy'); }, 320);
  }
}

$('nativeCameraInput').addEventListener('change', (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  files.forEach((f) => submitScan(f, URL.createObjectURL(f), f.name));
});

$('libraryInput').addEventListener('change', (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  if (!files.length) return;
  if (!scanner.classList.contains('open')) openScanner();
  files.forEach((f) => submitScan(f, URL.createObjectURL(f), f.name));
});

/**
 * Scan one photo (Workers build). What the server used to do in one request
 * is split along its natural seams, with the image work done here:
 *
 *   1. resize to ≤1280 px and ask the server to read it (Gemini);
 *   2. for a photo of several cards, re-read the weakly-read ones from tight
 *      crops, as the server's "closer look" did;
 *   3. for each card, cut it out (multi-card) or shrink the photo (single),
 *      make its grid thumbnail and fingerprint, and ask the server to verify,
 *      price and save it.
 *
 * The server streams the same scan_progress stages as before, so the analysis
 * panel narrates exactly as it did. Returns results in the old upload shape.
 */
async function scanPhoto(blob, scanId) {
  const WT = window.WorkerTools;
  const local = (stage, extra = {}) => onScanProgress({ type: 'scan_progress', scanId, stage, ...extra });
  const showImage = (url) => {
    if (analysisScanId === scanId && url) { $('analysisImg').hidden = false; $('analysisImg').src = url; }
  };

  let prepared;
  try {
    prepared = await WT.preparePhoto(blob);
  } catch {
    const message = 'Could not read that image.';
    local('photo_failed', { reason: 'unreadable', message });
    return [{ status: 'error', reason: 'unreadable', message }];
  }

  try {
    const form = new FormData();
    form.append('cards', prepared.ai, 'scan.jpg');
    // The server tags its progress events with this, so a phone that fires off
    // three photos does not see three scans' stages interleaved in one panel.
    form.append('scanId', scanId);
    const analysis = await WT.streamRequest('/api/portfolio/upload', { body: form });
    const cards = analysis.cards || [];
    if (!cards.length) return analysis.results || [];

    if (analysis.closerLook?.length) {
      const n = analysis.closerLook.length;
      local('closer_look', { count: n, message: `Re-reading ${n} card${n === 1 ? '' : 's'} close up` });
      let refined = 0;
      for (const index of analysis.closerLook) {
        try {
          const crop = await WT.closeUp(prepared.source, cards[index]?.box_2d);
          if (!crop) continue;
          const f = new FormData();
          f.append('crop', crop, 'closeup.jpg');
          f.append('card', JSON.stringify(cards[index]));
          const r = await WT.streamRequest('/api/portfolio/scan/closer-look', { body: f });
          if (r.refined && r.card) { cards[index] = r.card; refined++; }
        } catch { /* keep the first read */ }
      }
      if (refined) local('closer_look_done', { refined, message: `Read ${refined} more clearly close up` });
    }

    const results = [];
    for (let i = 0; i < cards.length; i++) {
      const raw = cards[i];
      let images = null;
      try {
        images = await WT.cardImages(prepared.source, { box: raw.box_2d, rotation: raw.rotation, single: !analysis.multi });
        showImage(URL.createObjectURL(images.photo));
      } catch { /* save without a photo rather than lose the card */ }

      const f = new FormData();
      f.append('card', JSON.stringify(raw));
      f.append('scanId', scanId);
      f.append('index', '0');
      f.append('of', '1');
      if (images) {
        f.append('photo', images.photo, 'photo.jpg');
        f.append('thumb', images.thumb, 'thumb.jpg');
        f.append('phash', images.phash);
      }
      try {
        const r = await WT.streamRequest('/api/portfolio/scan/save', { body: f });
        if (r.result) results.push(r.result);
      } catch (err) {
        results.push({ status: 'error', reason: 'save_failed', message: err.message });
      }
    }
    return results;
  } finally {
    prepared.source?.close?.();
  }
}

/** Upload one image, narrating the server's progress as it arrives. */
async function submitScan(blob, previewUrl, filename) {
  const id = `s${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
  state.scanned.unshift({ id, status: 'working', preview: previewUrl, name: 'Reading the card…' });
  state.scanQueue++;
  renderTray();

  // The panel shows one scan at a time — the most recent. Burst-scanning still
  // works; the tray is the record of everything, the panel is the live one.
  analysisReset(id, previewUrl);

  try {
    const results = await scanPhoto(blob, id);
    const added = results.filter((r) => r.status === 'added');

    if (!added.length) {
      const reason = results[0]?.message || 'No card was found in that photo.';
      updateScan(id, { status: 'error', name: 'Not recognised', note: reason });
      if (analysisScanId === id) {
        analysisSettle('fail');
        analysisStep('fail', 'fail', reason);
        analysisFinish({ tone: 'miss', name: 'Not recognised', meta: reason, tag: 'Try again' });
      }
      buzz([25, 60, 25]);
      return;
    }

    const first = added[0];
    updateScan(id, {
      status: first.is_new_copy ? 'dupe' : 'ok',
      name: first.card_name,
      note: first.is_new_copy
        ? `Copy ${first.quantity} of one you already own`
        : [first.card_set, first.card_number].filter(Boolean).join(' · ') || 'Added',
      price: first.unit_price,
      image: first.image_url || previewUrl,
      needsReview: first.needs_review,
    });
    if (analysisScanId === id) {
      analysisSettle('done');
      analysisStep('save', first.needs_review ? 'warn' : 'done',
        first.needs_review ? 'Added — no marketplace price yet'
          : first.is_new_copy ? `Added as copy ${first.quantity}` : 'Added to your collection',
        '', { moveToEnd: true });
      analysisFinish({
        tone: first.is_new_copy ? 'dupe' : '',
        name: first.card_name || 'Unknown card',
        meta: [first.card_set, first.card_number, first.rarity].filter(Boolean).join(' · ') || '—',
        price: first.unit_price,
        tag: first.needs_review ? 'No price yet'
          : first.price_tier === 'estimated' ? 'Added · est.'
            : first.is_new_copy ? `Copy ${first.quantity}` : 'Added',
        dismissAfter: first.needs_review ? 0 : 5000,
      });
    }
    buzz(first.is_new_copy ? [20, 40, 20] : 45);

    // Extra cards found in the same photo still belong in the tray.
    for (const extra of added.slice(1)) {
      state.scanned.unshift({
        id: `${id}x${extra.id}`,
        status: extra.is_new_copy ? 'dupe' : 'ok',
        preview: extra.image_url || previewUrl,
        name: extra.card_name,
        note: extra.is_new_copy ? `Copy ${extra.quantity}` : (extra.card_set || ''),
        price: extra.unit_price,
      });
    }
  } catch (err) {
    updateScan(id, { status: 'error', name: 'Scan failed', note: err.message });
    if (analysisScanId === id) {
      analysisSettle('fail');
      analysisStep('fail', 'fail', err.message);
      analysisFinish({ tone: 'miss', name: 'Scan failed', meta: err.message, tag: 'Try again' });
    }
  } finally {
    state.scanQueue--;
    renderTray();
  }
}

function updateScan(id, patch) {
  const item = state.scanned.find((s) => s.id === id);
  if (item) Object.assign(item, patch, { image: patch.image || item.preview });
  renderTray();
}

function renderTray() {
  const count = state.scanned.filter((s) => s.status === 'ok' || s.status === 'dupe').length;
  const badge = $('trayCount');
  badge.hidden = count === 0;
  badge.textContent = count;

  const working = state.scanQueue > 0;
  $('scannerTitle').textContent = working
    ? `Analysing ${state.scanQueue} card${state.scanQueue === 1 ? '' : 's'}…`
    : count ? `${count} card${count === 1 ? '' : 's'} added` : 'Scan a card';

  $('trayTitle').textContent = count ? `Added this session (${count})` : 'This session';

  const list = $('trayList');
  list.innerHTML = '';
  for (const item of state.scanned) {
    const row = el('div', `tray-item ${item.status === 'ok' ? '' : item.status}`.trim());

    const img = el('img');
    img.alt = '';
    img.src = item.image || item.preview || '';
    row.appendChild(img);

    const body = el('div', 'tray-item-body');
    body.append(el('div', 'tray-item-name', item.name || 'Scanning…'));
    const status = el('div', 'tray-item-status');
    if (item.status === 'working') {
      status.appendChild(el('span', 'spinner'));
      status.append(' Identifying…');
    } else {
      status.textContent = item.note || '';
    }
    body.appendChild(status);
    row.appendChild(body);

    if (item.price > 0) row.appendChild(el('div', 'tray-item-price', money(item.price)));
    list.appendChild(row);
  }
}

// The tray is translucent, so anything left underneath it bleeds through.
function setTrayOpen(open) {
  $('tray').classList.toggle('open', open);
  scanner.classList.toggle('tray-open', open);
  if (open) analysisHide();
}

$('trayBtn').addEventListener('click', () => setTrayOpen(!$('tray').classList.contains('open')));
$('trayCloseBtn').addEventListener('click', () => setTrayOpen(false));

// ── LIVE ANALYSIS PANEL ──────────────────────────────────────────
//
// The scan used to be a black box: the shutter fired, the title said
// "Analysing…", and nothing else happened until a card appeared or didn't.
// This panel narrates the same work the server is actually doing — what the
// AI read off the card, whether the printing was confirmed against the card
// database, which marketplaces are being asked, and what each answered.
//
// Every line comes from a `scan_progress` event, so it can only ever claim
// progress that really happened. Stages are keyed, and a stage that arrives
// twice updates its own line instead of adding another.

const MARKS = {
  live: '<span class="spinner"></span>',
  done: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="m20 6L9 17l-5-5"/></svg>',
  warn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v4M12 16h.01"/></svg>',
  fail: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>',
  skip: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M5 12h14"/></svg>',
};

let analysisTimer = null;
/** The scanId whose events the panel is currently showing. */
let analysisScanId = null;

function analysisReset(scanId, previewUrl) {
  clearTimeout(analysisTimer);
  analysisScanId = scanId;

  const panel = $('analysis');
  panel.className = 'analysis show busy';
  $('analysisSteps').innerHTML = '';
  $('analysisFoot').hidden = true;
  $('analysisName').textContent = 'Reading the card…';
  $('analysisMeta').textContent = 'Preparing the photo';
  $('analysisPrice').textContent = '';
  $('analysisTag').textContent = '';

  const img = $('analysisImg');
  img.hidden = !previewUrl;
  if (previewUrl) img.src = previewUrl;

  // You just took a photo; the analysis is what you want to see, not the list
  // of everything scanned so far sitting on top of it.
  if ($('tray').classList.contains('open')) setTrayOpen(false);

  scanner.classList.add('analysing');
}

/**
 * Add or update one line. `key` makes a stage idempotent; passing an existing
 * key promotes that line rather than repeating it.
 *
 * `moveToEnd` is for lines that summarise the ones below them: "Checking
 * marketplace prices" is announced before the sources are known, but the price
 * it resolves to belongs after them, not above.
 */
function analysisStep(key, state_, text, note, { moveToEnd = false } = {}) {
  const host = $('analysisSteps');
  let row = host.querySelector(`[data-key="${CSS.escape(key)}"]`);
  if (!row) {
    row = el('div', 'step');
    row.dataset.key = key;
    row.append(el('span', 'step-mark'), el('span', 'step-text'), el('span', 'step-note'));
    host.appendChild(row);
  } else if (moveToEnd) {
    host.appendChild(row);
  }
  // A note long enough to be a sentence gets its own line, or it would take
  // the width the label needs and stack the label one character per line.
  row.className = `step ${state_}${note && String(note).length > 18 ? ' stacked' : ''}`;
  row.querySelector('.step-mark').innerHTML = MARKS[state_] || '';
  row.querySelector('.step-text').textContent = text;
  row.querySelector('.step-note').textContent = note || '';
  host.scrollTop = host.scrollHeight;
  return row;
}

/** Any line still spinning is settled, so nothing is left claiming to be busy. */
function analysisSettle(state_ = 'done') {
  $('analysisSteps').querySelectorAll('.step.live').forEach((row) => {
    row.className = `step ${state_}`;
    row.querySelector('.step-mark').innerHTML = MARKS[state_] || '';
  });
}

function analysisFinish({ tone, name, meta, price, tag, dismissAfter }) {
  const panel = $('analysis');
  panel.classList.remove('busy');
  panel.classList.toggle('miss', tone === 'miss');
  panel.classList.toggle('dupe', tone === 'dupe');

  if (name !== undefined) $('analysisName').textContent = name;
  if (meta !== undefined) $('analysisMeta').textContent = meta;
  $('analysisPrice').textContent = price > 0 ? money(price) : '';
  $('analysisTag').textContent = tag || '';

  // A failure stays until it is read; a success gets out of the way so the
  // next card can be photographed.
  $('analysisFoot').hidden = Boolean(dismissAfter);
  clearTimeout(analysisTimer);
  if (dismissAfter) analysisTimer = setTimeout(analysisHide, dismissAfter);
}

function analysisHide() {
  clearTimeout(analysisTimer);
  analysisScanId = null;
  $('analysis').classList.remove('show', 'busy', 'miss', 'dupe');
  scanner.classList.remove('analysing');
}

$('analysisCloseBtn').addEventListener('click', analysisHide);

/** One `scan_progress` event from the server. */
function onScanProgress(ev) {
  if (!ev.scanId || ev.scanId !== analysisScanId) return;

  switch (ev.stage) {
    case 'start':
      analysisStep('read', 'live', 'Reading the photo');
      break;

    case 'converting':
      analysisStep('read', 'live', 'Converting the image');
      break;

    case 'thumbnail':
      if (ev.image_data) { $('analysisImg').hidden = false; $('analysisImg').src = ev.image_data; }
      break;

    case 'identifying':
      analysisStep('read', 'done', 'Photo read');
      analysisStep('ai', 'live', 'Identifying the card');
      break;

    // A binder page or a tabletop grid. Every card in it is being added, so the
    // panel says how many are coming rather than appearing to stall on the
    // first one for a minute.
    case 'multi_card':
      analysisStep('ai', 'done', `${ev.count} cards in this photo`);
      analysisStep('multi', 'live', ev.message || `Adding all ${ev.count}`);
      break;

    case 'closer_look':
      analysisStep('closer', 'live', ev.message || 'Re-reading the small ones close up');
      break;

    case 'closer_look_done':
      analysisStep('closer', 'done', ev.message || 'Read more clearly close up');
      break;

    case 'identified': {
      const c = ev.card || {};
      // In a multi-card photo each card is illustrated by its own crop, so the
      // panel shows the card being worked on rather than the whole page.
      if (ev.image_data) { $('analysisImg').hidden = false; $('analysisImg').src = ev.image_data; }
      const pctText = c.confidence > 0 ? `${Math.round(c.confidence * 100)}% sure` : '';
      // A non-English card is named twice: what is printed on it, and the
      // English name that makes it findable in a card database.
      const alsoKnownAs = c.card_name_en && c.card_name_en !== c.card_name ? ` (${c.card_name_en})` : '';
      analysisStep('ai', 'done', `Looks like ${c.card_name || 'a card'}${alsoKnownAs}`, pctText);
      if (c.is_non_english && c.language) analysisStep('lang', 'done', `Printed in ${c.language}`);
      $('analysisName').textContent = c.card_name || 'Unknown card';
      $('analysisMeta').textContent =
        [c.card_set || c.set_code, c.card_number, c.is_non_english ? c.language : ''].filter(Boolean).join(' · ')
        || 'Set unknown';
      break;
    }

    case 'verifying':
      analysisStep('verify', 'live', 'Confirming the printing in the card database');
      break;

    // Which database is being used, and why. A Japanese card cannot be
    // confirmed against an English-only catalogue, so it goes somewhere else.
    case 'verifying_language':
      analysisStep('verify', 'live', ev.message || `Looking this up as a ${ev.language} printing`);
      break;

    case 'candidates':
      analysisStep('verify', 'live', `Comparing ${ev.count} matching printing${ev.count === 1 ? '' : 's'}`);
      break;

    case 'verified': {
      const c = ev.card || {};
      const where = ev.via && ev.via.startsWith('tcgdex') ? ' via TCGdex' : '';
      analysisStep('verify', 'done', `Confirmed: ${c.card_set || 'unknown set'} ${c.card_number || ''}${where}`.trim());
      $('analysisName').textContent = c.card_name || $('analysisName').textContent;
      $('analysisMeta').textContent =
        [c.card_set, c.card_number, c.rarity, c.is_non_english ? c.language : ''].filter(Boolean).join(' · ');
      if (c.image_url) { $('analysisImg').hidden = false; $('analysisImg').src = c.image_url; }
      break;
    }

    case 'verify_failed':
      analysisStep('verify', 'warn', ev.message || 'Could not confirm the printing');
      break;

    // Not a warning: the card is identified and about to be priced, just not
    // against a confirmed printing. The old 'unverified' step said "saved for
    // review", which announced a chore that no longer exists.
    case 'estimating':
      analysisStep('verify', 'skip', ev.message || 'Pricing as an estimate');
      break;

    case 'duplicate':
      analysisStep('dupe', 'done', ev.message || 'Already in the collection');
      break;

    case 'pricing':
      analysisStep('price', 'live', ev.message || 'Checking marketplace prices');
      break;

    // One line per source, so it is visible where each number came from and
    // which sources were unreachable rather than merely quiet.
    case 'price_source': {
      const key = `src:${ev.name}`;
      if (ev.state === 'asking') analysisStep(key, 'live', ev.label || ev.name);
      else if (ev.state === 'answered') analysisStep(key, 'done', ev.label || ev.name, `${ev.quotes} quote${ev.quotes === 1 ? '' : 's'}`);
      else if (ev.state === 'empty') analysisStep(key, 'skip', ev.label || ev.name, 'no listing');
      else if (ev.state === 'skipped') analysisStep(key, 'skip', ev.label || ev.name, ev.reason || 'skipped');
      else if (ev.state === 'failed') analysisStep(key, 'fail', ev.label || ev.name, ev.reason || 'failed');
      break;
    }

    case 'priced':
      analysisStep('price', 'done',
        `${money(ev.price)} — median of ${ev.quotesUsed} of ${ev.quotesSeen} quotes`,
        [ev.tier === 'estimated' ? 'estimated' : '', ev.confidence > 0 ? `${Math.round(ev.confidence * 100)}% conf` : '']
          .filter(Boolean).join(' · '),
        { moveToEnd: true });
      $('analysisPrice').textContent = money(ev.price);
      break;

    case 'unpriced':
      analysisStep('price', 'warn', ev.message || 'No price found', '', { moveToEnd: true });
      break;

    // Reported as soon as the server knows, without waiting for the upload
    // response — a panel still saying "Reading the card…" after the read has
    // already failed is the exact thing this replaced.
    case 'photo_failed':
      analysisSettle('fail');
      analysisStep('fail', 'fail', ev.message || 'Could not read that photo');
      analysisFinish({
        tone: 'miss',
        name: ev.reason === 'no_card' ? 'No card in the frame' : 'Could not read that card',
        meta: ev.message || '',
        tag: ev.retryable === false ? 'Needs setup' : 'Try again',
      });
      break;
  }
}

// ── LIVE UPDATES ─────────────────────────────────────────────────

/**
 * One live event. These used to arrive over an EventSource; on the Workers
 * build they arrive with the response to the request that caused them
 * (header or stream — see worker-tools.js), and are handled identically.
 */
let reloadTimer = null;
function handleLiveEvent(payload) {
  if (!payload || typeof payload !== 'object') return;
  if (payload.type === 'portfolio_updated' || payload.type === 'card_added') {
    // Several cards saved in one burst should cost one reload, not one each.
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(loadCollection, 400);
  }
  if (payload.type === 'scan_progress') onScanProgress(payload);
  if (payload.type === 'refresh_progress') showRefreshProgress(payload);
  if (payload.type === 'recheck_progress') showRecheckProgress(payload);
  if (payload.type === 'extract_progress') showExtractProgress(payload);
  if (payload.type === 'add_identified_progress') showExtractProgress(payload);
  if (payload.type === 'artwork_progress') showExtractProgress(payload);
  if (payload.activityType === 'refresh_complete') { toast(payload.message, 'success'); showRefreshProgress(null); }
  if (payload.activityType === 'recheck_complete') { toast(payload.message, 'success', 8000); showRecheckProgress(null); }
  if (payload.activityType === 'extract_complete') { toast(payload.message, 'success', 10000); showExtractProgress(null); loadSourcePhotos(); }
  if (payload.activityType === 'error') toast(payload.message, 'error', 7000);
}

function connectEvents() {
  window.WorkerTools?.onEvents(handleLiveEvent);
  // Changes made elsewhere (another phone, the daily refresh) show up on the
  // next reload, as with the old polling fallback.
  setInterval(loadCollection, 5 * 60 * 1000);
}

// ── SERVICE WORKER ───────────────────────────────────────────────

if ('serviceWorker' in navigator) {
  window.addEventListener('load', async () => {
    try {
      const reg = await navigator.serviceWorker.register('/sw.js');

      // A worker waiting to take over means a newer build is already
      // downloaded. Activate it rather than leaving the old app on screen.
      const takeOver = (worker) => {
        if (!worker) return;
        worker.postMessage('skip-waiting');
      };
      if (reg.waiting) takeOver(reg.waiting);
      reg.addEventListener('updatefound', () => {
        const installing = reg.installing;
        installing?.addEventListener('statechange', () => {
          if (installing.state === 'installed' && navigator.serviceWorker.controller) takeOver(installing);
        });
      });

      // On a first visit there is no controller yet, so the worker claiming the
      // page is not an update — reloading there would just make the app flash
      // for every new visitor. Only reload when one controller replaces another.
      const hadController = Boolean(navigator.serviceWorker.controller);
      let reloading = false;
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (!hadController || reloading) return;
        reloading = true;
        window.location.reload();
      });

      // Check for a new build when the app is reopened, not only on cold start —
      // a home-screen app can stay alive for days.
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') reg.update().catch(() => {});
      });
    } catch {
      /* offline shell is optional */
    }
  });
}

/**
 * If the page on screen was built from a different set of files than the
 * server is now serving, the two can disagree about what elements exist and
 * the app breaks in confusing ways. Detect that and reload once, cleanly,
 * rather than leaving a half-updated app running.
 */
async function ensureFreshBuild() {
  const pageBuild = document.querySelector('meta[name="app-build"]')?.content;
  if (!pageBuild) return;
  try {
    const v = await api('/api/version');
    if (v.build === pageBuild) return;

    // Only ever reload once per deploy, so a mismatch can never become a loop.
    const alreadyTried = sessionStorage.getItem('reloaded-for-build');
    if (alreadyTried === v.build) return;
    sessionStorage.setItem('reloaded-for-build', v.build);

    if ('caches' in window) {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
    }
    window.location.reload();
  } catch {
    /* offline; the running page is the best available */
  }
}

/** Which build is on screen. Shown in Settings so "did the deploy land?" is answerable. */
async function loadVersion() {
  const host = $('buildInfo');
  if (!host) return;
  try {
    const v = await api('/api/version');
    state.build = v.build;
    host.textContent = `Build ${v.build}${v.commit ? ` · commit ${v.commit}` : ''} · running since ${timeAgo(v.bootedAt)}`;
  } catch {
    host.textContent = 'Could not read the build version.';
  }
}

// ── BOOT ─────────────────────────────────────────────────────────

syncThemeButtons();
ensureFreshBuild();
loadCollection();
connectEvents();
window.addEventListener('resize', () => { if (state.cards.length) render(); });

// ── PHOTO ARCHIVE ────────────────────────────────────────────────
// The Workers build assembles photos.zip in the browser from the stored
// photos (one request per photo), rather than in one heavy server request.
document.querySelectorAll('a[href="/api/portfolio/photos.zip"]').forEach((link) => {
  link.addEventListener('click', async (e) => {
    e.preventDefault();
    const original = link.textContent;
    link.setAttribute('aria-busy', 'true');
    try {
      const count = await window.WorkerTools.downloadPhotoArchive((done, total) => {
        link.textContent = `${done} / ${total}`;
      });
      toast(count ? `Downloaded ${count} photo${count === 1 ? '' : 's'}` : 'No photos stored yet', 'success');
    } catch (err) {
      toast(`Photo download failed: ${err.message}`, 'error', 6000);
    } finally {
      link.textContent = original;
      link.removeAttribute('aria-busy');
    }
  });
});
