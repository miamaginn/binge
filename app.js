import { createStore, mode, scoreOf } from "./store.js";
import { loadStarters, searchShows, getShow, PLATFORMS, LENGTHS, DECADES } from "./catalog.js";
import { APP_NAME, MIN_RATINGS } from "./config.js";

// ───────────────────────── state ─────────────────────────
const S = {
  store: null,
  me: null,
  friends: [],
  requests: { incoming: [], outgoing: [] },
  people: new Map(), // userId → profile (me, friends, and anyone we've looked up)
  shows: new Map(), // showId → show
  myLogs: new Map(), // showId → my log
  logs: [], // every log I'm allowed to see (mine + friends' + tagged)
  stats: {}, // showId → { avg, count } across everyone
  catalogIds: new Set(), // shows to list on Discover when not searching
  search: { q: "", ids: null, loading: false, error: "" },
  userSearch: { q: "", results: [] },
  drafts: new Map(), // showId → unsaved log edits
  recs: [], // recommendations I've sent or received
  recsOk: true, // false until the tv_recs table exists in the database
  recPanel: null, // { showId, to: [userIds], msg } while writing a recommendation
  recNew: new Set(), // recommendation ids that were unread when the list was opened
  baseShows: new Map(), // showId → show info as it came from TVmaze (before corrections)
  edits: [], // corrections people submitted to show info
  editsOk: true, // false until the tv_show_edits table exists
  editDraft: null, // { showId, platforms, other, seasons, status, format, note } while correcting a show
  refreshed: new Set(), // shows re-fetched from TVmaze this session
  faceoff: null, // running face-off between same-score shows (see "Face-offs" below)
  starterLoading: true,
  rankTab: "ranked",
  filters: loadPref("filters", { genre: "", platform: "", length: "", format: "", decade: "", status: "", friends: false, sort: "overall" }),
};

const $main = document.getElementById("main");
const $toast = document.getElementById("toast");

function loadPref(k, d) { try { return { ...d, ...JSON.parse(localStorage.getItem("binge.pref." + k)) }; } catch { return d; } }
function savePref(k, v) { try { localStorage.setItem("binge.pref." + k, JSON.stringify(v)); } catch {} }

// ───────────────────────── helpers ─────────────────────────
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
// Ranking order: score, then face-off result (higher tiebreak = preferred), then most recent
const rankSort = (a, b) => (b.score ?? 0) - (a.score ?? 0) || (b.tiebreak ?? 0) - (a.tiebreak ?? 0) || b.updatedAt - a.updatedAt;
const avg = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const fmt = (n) => (n == null ? "–" : (Math.round(n * 10) / 10).toFixed(1));
const friendIds = () => new Set(S.friends.map((f) => f.id));
const personName = (id) => (id === S.me?.id ? "you" : S.people.get(id)?.name || S.people.get(id)?.username || "someone");
const STATUS_LABEL = { watching: "Watching", finished: "Finished", want: "Want to watch", dropped: "Dropped" };
const STATUS_VERB = { watching: "is watching", finished: "finished", want: "wants to watch", dropped: "dropped" };

function toast(msg) {
  $toast.textContent = msg;
  $toast.classList.add("show");
  clearTimeout(toast.t);
  toast.t = setTimeout(() => $toast.classList.remove("show"), 2400);
}

function ago(t) {
  const s = (Date.now() - t) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 7 * 86400) return `${Math.floor(s / 86400)}d`;
  return new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function stars(value, { key = "", size = "", label = "" } = {}) {
  const pct = ((value || 0) / 5) * 100;
  const interactive = key ? `data-stars="${esc(key)}" role="slider" tabindex="0" aria-valuemin="0" aria-valuemax="5" aria-valuenow="${value || 0}" aria-label="${esc(label || "Rating")}"` : `aria-label="${value ? fmt(value) + " out of 5" : "not rated"}"`;
  return `<span class="stars ${size} ${key ? "interactive" : ""}" ${interactive}><span class="stars-bg">★★★★★</span><span class="stars-fg" style="width:${pct}%">★★★★★</span></span>`;
}

function poster(show, cls = "") {
  if (show?.image) return `<img class="poster ${cls}" src="${esc(show.image)}" alt="" loading="lazy" />`;
  const name = show?.name || "?";
  let h = 0; for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360;
  return `<div class="poster ph ${cls}" style="--h:${h}"><span>${esc(name)}</span></div>`;
}

const avatar = (p, cls = "") => `<span class="avatar ${cls}" title="${esc(p?.name || p?.username || "")}">${esc(p?.emoji || "🙂")}</span>`;

function seasonChips(seasons) {
  const entries = Object.entries(seasons || {}).filter(([, v]) => v > 0).sort((a, b) => a[0] - b[0]);
  if (!entries.length) return "";
  return `<span class="season-chips">${entries.map(([n, v]) => `<span class="schip">S${n} <b>${fmt(v)}</b></span>`).join("")}</span>`;
}

// A show can be on several services (corrections can add more than TVmaze knows about)
const platformsOf = (show) => (show?.platforms?.length ? show.platforms : [show?.platform].filter(Boolean));

function showMeta(show) {
  const bits = [];
  if (show.year) bits.push(show.endYear && show.endYear !== show.year ? `${show.year}–${show.endYear}` : show.status === "airing" ? `${show.year}–` : `${show.year}`);
  const plats = platformsOf(show);
  if (plats.length) bits.push(plats.join(", "));
  return bits.join(" · ");
}

// Everyone's average, only once enough people have rated the show
function globalStats(id) {
  const st = S.stats[id];
  return st && st.avg != null && st.count >= MIN_RATINGS ? st : null;
}
// "Everyone" score tile; below the minimum it just says there aren't enough ratings yet
function everyoneTile(n) {
  if (n.all) return `<div class="tile"><span class="tile-label">Everyone (${n.all.count})</span><span class="tile-num">${fmt(n.all.avg)}</span>${stars(n.all.avg, { size: "sm" })}</div>`;
  return `<div class="tile" title="An overall score appears once ${MIN_RATINGS} people have rated this show"><span class="tile-label">Everyone</span><span class="tile-num">–</span><span class="small muted">Not enough ratings yet</span></div>`;
}

// friend + everyone numbers for one show
function showNumbers(id) {
  const fids = friendIds();
  const friendLogs = S.logs.filter((l) => l.showId === id && fids.has(l.userId));
  const fScores = friendLogs.map((l) => l.score ?? scoreOf(l)).filter((x) => x != null);
  return {
    mine: S.myLogs.get(id),
    friendLogs,
    friendAvg: avg(fScores),
    friendRated: fScores.length,
    all: globalStats(id), // null until MIN_RATINGS people have rated it
  };
}

// ───────────────────────── data loading ─────────────────────────
function addShows(list) {
  for (const s of list) {
    if (!s || !s.id) continue;
    const base = { ...S.baseShows.get(s.id), ...s };
    delete base.edited; // never let corrected info leak into the base copy
    S.baseShows.set(s.id, base);
    S.shows.set(s.id, withEdits(base));
  }
}
const baseShow = (id) => S.baseShows.get(id) || S.shows.get(id);

// Apply people's corrections on top of TVmaze's info. Newest value per field wins.
function withEdits(base) {
  const edits = S.edits.filter((e) => e.showId === base.id).sort((a, b) => a.createdAt - b.createdAt);
  let fields = {}, active = [];
  for (const e of edits) {
    if (e.fields.reset) { fields = {}; active = []; continue; }
    Object.assign(fields, e.fields);
    active.push(e);
  }
  if (!active.length) return base;
  const show = { ...base, edited: active };
  if (fields.platforms?.length) { show.platforms = fields.platforms; show.platform = fields.platforms[0]; }
  if (fields.seasonCount > 0) {
    show.seasons = Array.from({ length: fields.seasonCount }, (_, i) => base.seasons?.[i] || { n: i + 1, episodes: null });
  }
  if (fields.status) show.status = fields.status;
  if (fields.format) show.format = fields.format;
  else if (fields.seasonCount || fields.status) show.format = show.status === "finished" && show.seasons.length <= 1 ? "limited" : "series";
  return show;
}

async function loadEdits() {
  try {
    S.edits = await S.store.showEdits();
    S.editsOk = true;
  } catch (e) {
    console.warn(e); // table not created yet: hide corrections
    S.edits = [];
    S.editsOk = false;
  }
  for (const base of S.baseShows.values()) S.shows.set(base.id, withEdits(base));
}

async function ensurePeople(ids) {
  const missing = [...new Set(ids)].filter((id) => id && !S.people.has(id));
  if (!missing.length) return;
  const got = await Promise.all(missing.map((id) => S.store.getProfile(id).catch(() => null)));
  got.forEach((p, i) => S.people.set(missing[i], p || { id: missing[i], name: "someone", emoji: "🙂" }));
  render();
}

async function ensureShows(ids) {
  const missing = [...new Set(ids)].filter((id) => !S.shows.has(id));
  if (!missing.length) return;
  const got = await Promise.all(missing.map((id) => getShow(id).catch(() => null)));
  addShows(got.filter(Boolean));
  render();
}

let statsTimer;
function refreshStats() {
  clearTimeout(statsTimer);
  statsTimer = setTimeout(async () => {
    try {
      S.stats = { ...S.stats, ...(await S.store.stats([...S.shows.keys()])) };
      render();
    } catch (e) { console.warn(e); }
  }, 250);
}

async function refreshSocial() {
  const st = S.store;
  const [friends, requests, mine, logs] = await Promise.all([st.friends(), st.requests(), st.myLogs(), st.visibleLogs()]);
  S.friends = friends;
  S.requests = requests;
  S.myLogs = new Map(mine.map((l) => [l.showId, l]));
  S.logs = logs;
  for (const p of [S.me, ...friends, ...requests.incoming.map((r) => r.profile), ...requests.outgoing.map((r) => r.profile)]) if (p) S.people.set(p.id, p);
  await Promise.all([loadRecs(), loadEdits()]);
  ensurePeople([...logs.flatMap((l) => [l.userId, ...(l.watchedWith || [])]), ...S.recs.flatMap((r) => [r.from, r.to]), ...S.edits.map((e) => e.userId)]);
  ensureShows([...logs.map((l) => l.showId), ...S.recs.map((r) => r.showId)]);
  updateBadge();
  render();
  refreshStats();
}

async function loadRecs() {
  try {
    S.recs = await S.store.recs();
    S.recsOk = true;
  } catch (e) {
    // The recommendations table hasn't been added to the database yet: hide the feature.
    console.warn(e);
    S.recs = [];
    S.recsOk = false;
  }
}

const DEFAULT_REC_MSG = "I think you would love this show!";
const recsToMe = () => S.recs.filter((r) => r.to === S.me.id && !r.dismissed);
const unseenRecs = () => recsToMe().filter((r) => !r.seen);
// received recommendations grouped by show, newest first
function recGroups() {
  const by = new Map();
  for (const r of recsToMe()) (by.get(r.showId) || by.set(r.showId, []).get(r.showId)).push(r);
  return [...by].map(([showId, recs]) => ({ showId, recs: recs.sort((a, b) => b.createdAt - a.createdAt) }))
    .sort((a, b) => b.recs[0].createdAt - a.recs[0].createdAt);
}

async function markRecsSeen() {
  const ids = unseenRecs().map((r) => r.id);
  if (!ids.length) return;
  ids.forEach((id) => S.recNew.add(id));
  for (const r of S.recs) if (ids.includes(r.id)) r.seen = true;
  updateBadge();
  await S.store.updateRecs(ids, { seen: true }).catch((e) => console.warn(e));
}

async function loadCatalog() {
  if (S.catalogLoading) return;
  S.catalogLoading = true;
  try {
    const cached = await S.store.cachedShows();
    addShows(cached);
    cached.forEach((s) => S.catalogIds.add(s.id));
  } catch (e) { console.warn(e); }
  render();
  let n = 0;
  const starters = await loadStarters((show) => {
    addShows([show]);
    S.catalogIds.add(show.id);
    if (++n % 6 === 0) render();
  });
  S.starterLoading = false;
  S.starters = starters;
  if (S.store.seedDemo(starters) && S.me) await refreshSocial();
  render();
  refreshStats();
}

async function afterSignIn() {
  S.people.set(S.me.id, S.me);
  if (S.starters) S.store.seedDemo(S.starters); // demo: pretend friends' opinions + recommendations
  await refreshSocial();
  loadCatalog();
}

// ───────────────────────── views ─────────────────────────
function viewAuth() {
  const demo = mode === "demo";
  const pendingShow = S.pendingHash?.startsWith("#/show/") ? S.shows.get(decodeURIComponent(S.pendingHash.slice(7))) : null;
  const tab = S.authTab || "up";
  const emojis = ["📺", "🍿", "🎬", "🛋️", "🦄", "🐸", "🌮", "👾", "🌙", "🔥", "🐱", "🎧"];
  return `
  <section class="auth">
    <a class="back" href="${esc(S.pendingHash?.startsWith("#/show/") ? S.pendingHash : "#/discover")}">‹ Keep browsing</a>
    <div class="hero">
      <div class="hero-art" aria-hidden="true">📺</div>
      <h1>${esc(APP_NAME)}</h1>
      <p>Log every show you watch, rank it season by season, and see what your friends really thought.</p>
    </div>
    ${pendingShow ? `<div class="card shared-show">${poster(pendingShow, "sm")}<div class="grow"><b>${demo ? "Make a profile" : "Sign up or sign in"} to rate ${esc(pendingShow.name)}</b><div class="muted small">${esc(showMeta(pendingShow))} · you'll go right back to it.</div></div></div>` : ""}
    ${demo ? `<div class="note">🧪 <b>Demo mode.</b> Your profile and ratings are saved on this device only, and a few pretend friends are added so you can try everything. Connect Supabase to use real accounts (see README).</div>` : `
    <div class="seg" role="tablist">
      <button class="${tab === "up" ? "on" : ""}" data-action="auth-tab" data-tab="up">Create account</button>
      <button class="${tab === "in" ? "on" : ""}" data-action="auth-tab" data-tab="in">Sign in</button>
    </div>`}
    <form id="authForm" class="card form" data-kind="${demo ? "up" : tab}" novalidate>
      ${!demo ? `
        <label>Email<input name="email" type="email" autocomplete="email" required /></label>
        <label>Password<input name="password" type="password" autocomplete="${tab === "up" ? "new-password" : "current-password"}" minlength="6" required /></label>` : ""}
      ${demo || tab === "up" ? `
        <label>Your name<input name="name" autocomplete="given-name" maxlength="40" required placeholder="Jamie" /></label>
        <label>Username <span class="hint">friends find you by this</span><input name="username" autocapitalize="none" autocomplete="username" pattern="[a-zA-Z0-9_.]{3,20}" maxlength="20" required placeholder="jamie_watches" /></label>
        <fieldset class="emoji-pick"><legend>Pick an avatar</legend>
          ${emojis.map((e, i) => `<label><input type="radio" name="emoji" value="${e}" ${i === 0 ? "checked" : ""} /><span>${e}</span></label>`).join("")}
        </fieldset>` : ""}
      <p class="form-error" id="authError" role="alert"></p>
      <button class="btn primary big" type="submit">${demo ? "Start logging" : tab === "up" ? "Create account" : "Sign in"}</button>
    </form>
  </section>`;
}

function viewFeed() {
  const fids = friendIds();
  const tagged = S.logs.filter((l) => l.userId !== S.me.id && (l.watchedWith || []).includes(S.me.id) && !S.myLogs.has(l.showId));
  const items = S.logs.filter((l) => l.userId !== S.me.id && fids.has(l.userId)).slice(0, 80);

  // shows your friends rate highest
  const byShow = new Map();
  for (const l of items) if (l.score != null) (byShow.get(l.showId) || byShow.set(l.showId, []).get(l.showId)).push(l.score);
  const loved = [...byShow].filter(([id, xs]) => S.shows.has(id) && xs.length >= 2).map(([id, xs]) => ({ id, a: avg(xs), n: xs.length })).sort((a, b) => b.a - a.a || b.n - a.n).slice(0, 12);

  if (!S.friends.length) {
    return `<section class="empty">
      <div class="empty-art">👋</div>
      <h2>Your feed is quiet</h2>
      <p>Add friends to see what they're watching and how they rank it.</p>
      <a class="btn primary" href="#/friends">Find friends</a>
      <a class="btn ghost" href="#/discover">Log a show</a>
    </section>`;
  }
  const fresh = unseenRecs().filter((r) => S.shows.has(r.showId)).slice(0, 3);
  return `
  ${fresh.length ? `<section class="block">
    <h2 class="h2">💌 New recommendations</h2>
    ${fresh.map((r) => { const sh = S.shows.get(r.showId); const p = S.people.get(r.from); return `
      <a class="card tag-card" href="#/show/${encodeURIComponent(sh.id)}">
        ${poster(sh, "xs")}
        <div class="grow"><b>${esc(personName(r.from))}</b> recommended <b>${esc(sh.name)}</b>
          ${r.message ? `<div class="feed-note">“${esc(r.message)}”</div>` : ""}</div>
        ${avatar(p, "xs")}
      </a>`; }).join("")}
    <button class="btn small ghost see-all" data-action="open-recs">See all recommendations ›</button>
  </section>` : ""}
  ${tagged.length ? `<section class="block">
    <h2 class="h2">Watched with you</h2>
    ${tagged.map((l) => { const s = S.shows.get(l.showId); return s ? `
      <div class="card tag-card">
        ${poster(s, "xs")}
        <div class="grow"><b>${esc(personName(l.userId))}</b> says you watched <b>${esc(s.name)}</b> together.</div>
        <a class="btn small primary" href="#/show/${encodeURIComponent(s.id)}">Rate it</a>
      </div>` : ""; }).join("")}
  </section>` : ""}
  ${loved.length ? `<section class="block">
    <h2 class="h2">Your friends love</h2>
    <div class="rail">${loved.map(({ id, a, n }) => { const s = S.shows.get(id); return `
      <a class="rail-item" href="#/show/${encodeURIComponent(id)}">${poster(s)}<span class="rail-name">${esc(s.name)}</span><span class="rail-score">★ ${fmt(a)} <small>· ${n} friends</small></span></a>`; }).join("")}
    </div>
  </section>` : ""}
  <section class="block">
    <h2 class="h2">Friend activity</h2>
    ${items.length ? items.map(feedItem).join("") : `<p class="muted">Nothing yet. Your friends haven't logged anything.</p>`}
  </section>`;
}

function feedItem(l) {
  const s = S.shows.get(l.showId);
  const p = S.people.get(l.userId);
  if (!s) return "";
  const ww = (l.watchedWith || []).map(personName);
  return `<a class="card feed-item" href="#/show/${encodeURIComponent(s.id)}">
    ${poster(s, "sm")}
    <div class="grow">
      <div class="feed-line">${avatar(p, "xs")} <b>${esc(p?.name || "Someone")}</b> ${STATUS_VERB[l.status] || "logged"} <b>${esc(s.name)}</b></div>
      ${l.score != null ? `<div class="feed-stars">${stars(l.score)} <span class="muted">${fmt(l.score)}</span></div>` : ""}
      ${seasonChips(l.seasons)}
      ${ww.length ? `<div class="muted small">👯 with ${esc(ww.join(", "))}</div>` : ""}
      ${l.note ? `<div class="feed-note">“${esc(l.note)}”</div>` : ""}
      <div class="muted small">${ago(l.updatedAt)}</div>
    </div>
  </a>`;
}

function allGenres() {
  const g = new Set();
  for (const id of S.catalogIds) (S.shows.get(id)?.genres || []).forEach((x) => g.add(x));
  return [...g].sort();
}

function applyFilters(list) {
  const f = S.filters;
  const len = LENGTHS.find((x) => x.id === f.length);
  const dec = DECADES.find((x) => x.id === f.decade);
  const fids = friendIds();
  let out = list.filter((s) =>
    (!f.genre || s.genres?.includes(f.genre)) &&
    (!f.platform || (f.platform === "other" ? platformsOf(s).some((x) => !PLATFORMS.includes(x)) : platformsOf(s).includes(f.platform))) &&
    (!len || len.test(s.runtime)) &&
    (!f.format || s.format === f.format) &&
    (!dec || dec.test(s.year)) &&
    (!f.status || s.status === f.status) &&
    (!f.friends || !S.me || S.logs.some((l) => l.showId === s.id && fids.has(l.userId)))
  );
  const sorters = {
    overall: (a, b) => (globalStats(b.id)?.avg ?? -1) - (globalStats(a.id)?.avg ?? -1) || (b.rating || 0) - (a.rating || 0),
    friends: (a, b) => (showNumbers(b.id).friendAvg ?? -1) - (showNumbers(a.id).friendAvg ?? -1),
    newest: (a, b) => (b.year || 0) - (a.year || 0),
    az: (a, b) => a.name.localeCompare(b.name),
  };
  if (!S.search.ids || f.sort !== "overall") out = out.sort(sorters[f.sort] || sorters.overall);
  return out;
}

function select(name, label, options, value) {
  return `<label class="filter ${value ? "on" : ""}"><span class="sr">${label}</span>
    <select data-filter="${name}">${options.map(([v, t]) => `<option value="${esc(v)}" ${v === value ? "selected" : ""}>${esc(t)}</option>`).join("")}</select></label>`;
}

function viewDiscover() {
  const f = S.filters;
  const searching = S.search.ids !== null;
  const base = (searching ? S.search.ids : [...S.catalogIds]).map((id) => S.shows.get(id)).filter(Boolean);
  const list = applyFilters(base);
  const active = ["genre", "platform", "length", "format", "decade", "status"].filter((k) => f[k]).length + (f.friends ? 1 : 0);
  return `
  ${!S.me ? `<section class="card guest-hero">
    <div class="grow"><b>Rank every show, season by season</b><div class="muted small">See what your friends thought and find your next binge.</div></div>
    <a class="btn small primary" href="#/join" data-action="join">Sign up free</a>
  </section>` : ""}
  <form class="searchbar" id="searchForm" role="search">
    <input id="searchInput" type="search" placeholder="Search any TV show…" value="${esc(S.search.q)}" autocomplete="off" enterkeyhint="search" />
    ${searching ? `<button type="button" class="btn small ghost" data-action="clear-search">Clear</button>` : ""}
  </form>
  <div class="filters">
    ${select("sort", "Sort", [["overall", "⭐ Top rated"], ["friends", "👯 Friends' favorites"], ["newest", "🆕 Newest"], ["az", "🔤 A–Z"]], f.sort)}
    ${select("genre", "Genre", [["", "Genre"], ...allGenres().map((g) => [g, g])], f.genre)}
    ${select("platform", "Platform", [["", "Platform"], ...PLATFORMS.map((p) => [p, p]), ["other", "Other"]], f.platform)}
    ${select("length", "Episode length", [["", "Episode length"], ...LENGTHS.map((l) => [l.id, l.label])], f.length)}
    ${select("format", "Format", [["", "Format"], ["limited", "Limited / mini series"], ["series", "Multi-season"]], f.format)}
    ${select("decade", "Released", [["", "Released"], ...DECADES.map((d) => [d.id, d.label])], f.decade)}
    ${select("status", "Status", [["", "Status"], ["finished", "Finished"], ["airing", "New episodes coming"], ["upcoming", "Not out yet"]], f.status)}
    ${S.me ? `<button class="filter chip ${f.friends ? "on" : ""}" data-action="toggle-friends-filter" aria-pressed="${f.friends}">👯 Friends watched</button>` : ""}
    ${active ? `<button class="filter chip clear" data-action="clear-filters">✕ Clear ${active}</button>` : ""}
  </div>
  <div id="liveResults">
  ${S.search.loading ? `<p class="muted center">Searching…</p>` : ""}
  ${S.search.error ? `<p class="form-error center">${esc(S.search.error)}</p>` : ""}
  ${searching && !S.search.loading ? `<p class="muted small">${list.length} result${list.length === 1 ? "" : "s"} for “${esc(S.search.term)}”${base.length > list.length ? ` · <b>${base.length - list.length} more hidden by your filters</b> <button class="linkish" data-action="clear-filters">Show all</button>` : ""}</p>` : ""}
  <div class="grid">${list.map(showCard).join("")}</div>
  ${!list.length && !S.search.loading ? `<div class="empty small"><p>No shows match. ${active ? "Try clearing some filters," : ""} or search for a show by name.</p></div>` : ""}
  ${!searching && S.starterLoading ? `<p class="muted center small">Loading shows…</p>` : ""}
  </div>`;
}

function showCard(s) {
  const n = showNumbers(s.id);
  const myScore = n.mine ? n.mine.score ?? scoreOf(n.mine) : null;
  return `<a class="show-card" href="#/show/${encodeURIComponent(s.id)}">
    <div class="poster-wrap">${poster(s)}
      ${n.mine ? `<span class="mine-badge">${myScore != null ? "★ " + fmt(myScore) : STATUS_LABEL[n.mine.status]}</span>` : ""}
      ${s.format === "limited" ? `<span class="fmt-badge">Limited</span>` : ""}
    </div>
    <div class="sc-name">${esc(s.name)}</div>
    <div class="sc-meta">${esc(showMeta(s))}</div>
    <div class="sc-scores">
      <span title="Friends' average">👯 ${n.friendRated ? fmt(n.friendAvg) : "–"}</span>
      <span title="${n.all ? `Everyone's average (${n.all.count} ratings)` : `Needs ${MIN_RATINGS} ratings for an overall score`}">🌍 ${n.all ? fmt(n.all.avg) : "–"}</span>
    </div>
  </a>`;
}

function viewShow(id) {
  const s = S.shows.get(id);
  if (!s) { ensureShows([id]); return `<p class="muted center">Loading…</p>`; }
  if (id.startsWith("tvm:") && !S.refreshed.has(id)) {
    S.refreshed.add(id);
    getShow(id).then((fresh) => {
      if (!fresh) return;
      addShows([fresh]);
      render();
      S.store.saveShow(baseShow(id)).catch(() => {}); // keep the shared copy up to date
    }).catch(() => {});
  }
  const n = showNumbers(id);
  const mine = n.mine;
  const d = S.drafts.get(id) || (mine ? structuredClone(mine) : { showId: id, status: "finished", rating: null, seasons: {}, watchedWith: [], note: "" });
  S.drafts.set(id, d);
  const fids = friendIds();
  const others = S.logs.filter((l) => l.showId === id && l.userId !== S.me.id && (fids.has(l.userId) || (l.watchedWith || []).includes(S.me.id)));
  const seasonFriendAvg = (num) => avg(n.friendLogs.map((l) => l.seasons?.[num]).filter((v) => v > 0));
  const myScore = mine ? mine.score ?? scoreOf(mine) : null;
  const seasonCount = s.seasons.length;
  const statusText = { finished: "Finished", airing: "New episodes coming", upcoming: "Not out yet" }[s.status];
  if (!S.me) return viewShowGuest(s, n, statusText);

  return `
  <article class="show">
    ${showHead(s, statusText)}
    ${correctionLine(s)}
    ${correctionForm(s)}

    ${recBanner(id)}

    <div class="score-tiles">
      <div class="tile"><span class="tile-label">You</span><span class="tile-num">${fmt(myScore)}</span>${stars(myScore, { size: "sm" })}</div>
      <div class="tile"><span class="tile-label">Friends${n.friendRated ? ` (${n.friendRated})` : ""}</span><span class="tile-num">${fmt(n.friendAvg)}</span>${stars(n.friendAvg, { size: "sm" })}</div>
      ${everyoneTile(n)}
    </div>

    ${s.summary ? `<p class="summary">${esc(s.summary)}</p>` : ""}

    ${recommendBox(id)}

    <section class="card block log" id="logEditor">
      <h2 class="h2">${mine ? "Your log" : "Log this show"}</h2>
      <div class="seg wrap" role="radiogroup" aria-label="Status">
        ${Object.entries(STATUS_LABEL).map(([k, t]) => `<button type="button" class="${d.status === k ? "on" : ""}" role="radio" aria-checked="${d.status === k}" data-action="draft-status" data-status="${k}">${t}</button>`).join("")}
      </div>
      ${d.status !== "want" ? `
      <div class="row-rate overall">
        <span class="rate-label">Overall</span>
        ${stars(d.rating, { key: "overall", size: "lg", label: "Overall rating" })}
        <span class="rate-val">${d.rating ? fmt(d.rating) : `<span class="muted small">${scoreOf({ seasons: d.seasons }) != null ? "avg " + fmt(scoreOf({ seasons: d.seasons })) : "tap to rate"}</span>`}</span>
      </div>
      <p class="muted small">Leave overall empty to use the average of your season ratings. Tap a star's left half for ½.</p>
      <div class="seasons">
        ${s.seasons.map((se) => { const fa = seasonFriendAvg(se.n); return `
          <div class="row-rate">
            <span class="rate-label">Season ${se.n}${se.episodes ? `<small>${se.episodes} eps</small>` : ""}</span>
            ${stars(d.seasons?.[se.n], { key: "s" + se.n, label: `Season ${se.n} rating` })}
            <span class="rate-val">${d.seasons?.[se.n] ? fmt(d.seasons[se.n]) : ""}${fa != null ? `<small class="muted" title="Friends' average for this season">👯 ${fmt(fa)}</small>` : ""}</span>
          </div>`; }).join("")}
      </div>` : ""}
      <div class="ww">
        <span class="rate-label">Watched with</span>
        ${S.friends.length ? `<div class="chips">${S.friends.map((f) => `<button type="button" class="chip ${d.watchedWith?.includes(f.id) ? "on" : ""}" data-action="draft-ww" data-user="${esc(f.id)}">${esc(f.emoji)} ${esc(f.name || f.username)}</button>`).join("")}</div>` : `<p class="muted small">Add friends to tag who you watched with.</p>`}
      </div>
      <label class="note-field"><span class="rate-label">Notes</span><textarea id="draftNote" rows="2" maxlength="500" placeholder="Season 2 fell off a cliff…">${esc(d.note)}</textarea></label>
      <div class="actions">
        <button class="btn primary" data-action="save-log">${mine ? "Save changes" : "Save to my shows"}</button>
        ${mine ? `<button class="btn ghost danger" data-action="delete-log">Remove</button>` : ""}
      </div>
    </section>

    <section class="block">
      <h2 class="h2">Friends who've seen it</h2>
      ${others.length ? others.map((l) => { const p = S.people.get(l.userId); const ww = (l.watchedWith || []).map(personName); return `
        <a class="card friend-log" href="#/u/${encodeURIComponent(l.userId)}">
          ${avatar(p)}
          <div class="grow">
            <div><b>${esc(p?.name || p?.username || "Friend")}</b> <span class="muted small">· ${STATUS_LABEL[l.status]} · ${ago(l.updatedAt)}</span></div>
            ${l.score != null ? `<div>${stars(l.score, { size: "sm" })} <b>${fmt(l.score)}</b></div>` : ""}
            ${seasonChips(l.seasons)}
            ${ww.length ? `<div class="muted small">👯 with ${esc(ww.join(", "))}</div>` : ""}
            ${l.note ? `<div class="feed-note">“${esc(l.note)}”</div>` : ""}
          </div>
        </a>`; }).join("") : `<p class="muted">None of your friends have logged this yet.</p>`}
    </section>
    ${seasonCount > 1 && n.friendLogs.length ? seasonChart(s, n.friendLogs, mine) : ""}
  </article>`;
}

// ───────────────────────── Show info corrections ─────────────────────────
function correctionLine(s) {
  if (!S.editsOk) return "";
  const last = s.edited?.[s.edited.length - 1];
  const mineToUndo = last && S.me && last.userId === S.me.id;
  return `<p class="muted small fix-line">
    ${last ? `✏️ Info corrected by ${esc(personName(last.userId))} · ${ago(last.createdAt)}${last.note ? ` · “${esc(last.note)}”` : ""}
      ${mineToUndo ? `· <button class="linkish" data-action="edit-undo" data-id="${esc(last.id)}">Undo</button>` : ""} · ` : ""}
    ${!S.me || S.editDraft?.showId === s.id ? "" : `<button class="linkish" data-action="edit-open">✏️ ${last ? "Correct again" : "Wrong info? Suggest a correction"}</button>`}
  </p>`;
}

function correctionForm(s) {
  const D = S.editDraft;
  if (!S.editsOk || D?.showId !== s.id) return "";
  const choices = [...new Set([...PLATFORMS, ...D.platforms])];
  return `<section class="card block fix-form">
    <h2 class="h2">✏️ Correct ${esc(s.name)}</h2>
    <p class="muted small">Fixes show up for everyone on ${esc(APP_NAME)}.</p>
    <span class="rate-label">Where to watch <span class="muted">(pick all)</span></span>
    <div class="chips">${choices.map((p) => `<button type="button" class="chip ${D.platforms.includes(p) ? "on" : ""}" aria-pressed="${D.platforms.includes(p)}" data-action="edit-plat" data-plat="${esc(p)}">${esc(p)}</button>`).join("")}</div>
    <label>Somewhere else? <span class="hint">separate with commas</span><input id="editOther" value="${esc(D.other)}" placeholder="e.g. Tubi, Pluto TV" /></label>
    <div class="fix-row">
      <label>Seasons out so far<input id="editSeasons" type="number" inputmode="numeric" min="1" max="60" value="${esc(D.seasons)}" /></label>
      <label>Status<select id="editStatus">
        ${[["finished", "Finished"], ["airing", "New episodes coming"], ["upcoming", "Not out yet"]].map(([v, t]) => `<option value="${v}" ${D.status === v ? "selected" : ""}>${t}</option>`).join("")}
      </select></label>
    </div>
    <label>Type<select id="editFormat">
      ${[["series", "Series (can have more seasons)"], ["limited", "Limited / mini series"]].map(([v, t]) => `<option value="${v}" ${D.format === v ? "selected" : ""}>${t}</option>`).join("")}
    </select></label>
    <label>Note <span class="hint">optional</span><input id="editNote" maxlength="200" value="${esc(D.note)}" placeholder="What was wrong?" /></label>
    ${s.edited?.length ? `<button class="linkish fix-reset" data-action="edit-reset">Reset to the original info from TVmaze</button>` : ""}
    <div class="actions">
      <button class="btn primary" data-action="edit-submit">Save correction</button>
      <button class="btn ghost" data-action="edit-cancel">Cancel</button>
    </div>
  </section>`;
}

function readEditForm() {
  const D = S.editDraft;
  D.other = document.getElementById("editOther")?.value ?? D.other;
  D.seasons = document.getElementById("editSeasons")?.value ?? D.seasons;
  D.status = document.getElementById("editStatus")?.value ?? D.status;
  D.format = document.getElementById("editFormat")?.value ?? D.format;
  D.note = document.getElementById("editNote")?.value ?? D.note;
  return D;
}

function showHead(s, statusText) {
  const seasonCount = s.seasons.length;
  return `
    <a class="back" href="#/discover" data-action="back">‹ Back</a>
    <header class="show-head">
      ${s.imageLg ? `<div class="show-bg" style="background-image:url('${esc(s.imageLg)}')"></div>` : ""}
      ${poster(s, "lg")}
      <div class="show-title">
        <h1>${esc(s.name)}</h1>
        <div class="muted">${esc(showMeta(s))}</div>
        <div class="tags">
          <span class="tag">${s.format === "limited" ? "Limited series" : `${seasonCount} season${seasonCount === 1 ? "" : "s"}`}</span>
          <span class="tag ${s.status}">${statusText}</span>
          ${s.runtime ? `<span class="tag">~${s.runtime} min</span>` : ""}
          ${(s.genres || []).map((g) => `<span class="tag soft">${esc(g)}</span>`).join("")}
        </div>
      </div>
    </header>`;
}

// What signed-out visitors see on a show page
function viewShowGuest(s, n, statusText) {
  return `<article class="show">
    ${showHead(s, statusText)}
    ${correctionLine(s)}
    <div class="score-tiles">
      ${everyoneTile(n)}
      <a class="tile tile-cta" href="#/join" data-action="join"><span class="tile-label">You</span><span class="tile-num">＋</span><span class="small">Rate it</span></a>
      <a class="tile tile-cta" href="#/join" data-action="join"><span class="tile-label">Friends</span><span class="tile-num">👯</span><span class="small">See theirs</span></a>
    </div>
    ${s.summary ? `<p class="summary">${esc(s.summary)}</p>` : ""}
    <div class="rec-box share-row"><button class="btn share-btn" data-action="share-show">📤 Share</button></div>
    <section class="card block join-cta">
      <h2 class="h2">Rate ${esc(s.name)} season by season</h2>
      <p class="muted">Make a free account to log what you watch, rank your favorites and see how your friends rated it.</p>
      <a class="btn primary big" href="#/join" data-action="join">Sign up free</a>
      <p class="muted small center">Already have an account? <a href="#/join" data-action="join" data-tab="in">Sign in</a></p>
    </section>
  </article>`;
}

function recBanner(showId) {
  const recs = S.recs.filter((r) => r.to === S.me.id && r.showId === showId);
  if (!recs.length) return "";
  return `<div class="rec-banner">
    ${recs.map((r) => `<div class="rec-line">${avatar(S.people.get(r.from), "xs")}
      <div class="grow"><b>${esc(personName(r.from))}</b> recommended this to you <span class="muted small">· ${ago(r.createdAt)}</span>
      ${r.message ? `<div class="feed-note">“${esc(r.message)}”</div>` : ""}</div></div>`).join("")}
  </div>`;
}

function recommendBox(showId) {
  const shareBtn = `<button class="btn share-btn" data-action="share-show" aria-label="Share this show">📤 Share</button>`;
  if (!S.recsOk) return `<div class="rec-box share-row">${shareBtn}</div>`;
  const sentTo = S.recs.filter((r) => r.from === S.me.id && r.showId === showId).map((r) => r.to);
  const sentLine = sentTo.length ? `<p class="muted small rec-sent">💌 You recommended this to ${esc(sentTo.map(personName).join(", "))}</p>` : "";
  const panel = S.recPanel?.showId === showId ? S.recPanel : null;
  if (!panel) {
    return `<div class="rec-box">
      <div class="share-row"><button class="btn rec-btn" data-action="rec-open">💌 Recommend to a friend</button>${shareBtn}</div>
      ${sentLine}
    </div>`;
  }
  if (!S.friends.length) {
    return `<section class="card block rec-panel">
      <p class="muted">Add friends first, then you can send them shows.</p>
      <div class="actions"><a class="btn primary" href="#/friends">Find friends</a><button class="btn ghost" data-action="rec-cancel">Cancel</button></div>
    </section>`;
  }
  const seen = new Set(S.logs.filter((l) => l.showId === showId && l.status !== "want").map((l) => l.userId));
  return `<section class="card block rec-panel">
    <h2 class="h2">💌 Recommend to a friend</h2>
    <span class="rate-label">Send to</span>
    <div class="chips">${S.friends.map((f) => {
      const sent = sentTo.includes(f.id);
      const note = sent ? " · sent ✓" : seen.has(f.id) ? " · has seen it" : "";
      return `<button type="button" class="chip ${panel.to.includes(f.id) ? "on" : ""}" data-action="rec-to" data-user="${esc(f.id)}" aria-pressed="${panel.to.includes(f.id)}">${esc(f.emoji)} ${esc(f.name || f.username)}<span class="muted">${note}</span></button>`;
    }).join("")}</div>
    <label class="note-field"><span class="rate-label">Message</span>
      <textarea id="recMsg" rows="2" maxlength="300">${esc(panel.msg)}</textarea></label>
    <div class="actions">
      <button class="btn primary" data-action="rec-send" ${panel.to.length ? "" : "disabled"}>Send${panel.to.length > 1 ? ` to ${panel.to.length} friends` : ""}</button>
      <button class="btn ghost" data-action="rec-cancel">Cancel</button>
    </div>
  </section>`;
}

// little bar chart: friends' average per season vs yours
function seasonChart(s, friendLogs, mine) {
  const rows = s.seasons.map((se) => ({ n: se.n, f: avg(friendLogs.map((l) => l.seasons?.[se.n]).filter((v) => v > 0)), m: mine?.seasons?.[se.n] || null }));
  if (!rows.some((r) => r.f != null)) return "";
  return `<section class="block card">
    <h2 class="h2">Season by season</h2>
    <div class="chart" role="img" aria-label="Average rating per season">
      ${rows.map((r) => `<div class="bar-col">
        <div class="bars">
          <span class="bar f" style="height:${((r.f || 0) / 5) * 100}%" title="Friends: ${fmt(r.f)}"></span>
          ${r.m ? `<span class="bar m" style="height:${(r.m / 5) * 100}%" title="You: ${fmt(r.m)}"></span>` : ""}
        </div>
        <span class="bar-val">${fmt(r.f)}</span>
        <span class="bar-label">S${r.n}</span>
      </div>`).join("")}
    </div>
    <div class="legend"><span><i class="f"></i>Friends' avg</span>${mine ? `<span><i class="m"></i>You</span>` : ""}</div>
  </section>`;
}

function rankedList(logs, { linkUser, recs, editable } = {}) {
  const tabs = { ranked: (l) => l.score != null, watching: (l) => l.status === "watching", want: (l) => l.status === "want", dropped: (l) => l.status === "dropped" };
  const tab = tabs[S.rankTab] || (recs && S.rankTab === "recs") ? S.rankTab : "ranked";
  const list = tab === "recs" ? [] : logs.filter(tabs[tab]).sort((a, b) => tab === "ranked" ? rankSort(a, b) : b.updatedAt - a.updatedAt);
  const count = (k) => logs.filter(tabs[k]).length;
  const tabList = [["ranked", "Ranked", count("ranked")], ["watching", "Watching", count("watching")], ["want", "Want to watch", count("want")], ["dropped", "Dropped", count("dropped")]];
  if (recs) tabList.push(["recs", "💌 From friends", recGroups().length]);
  return `
  <div class="seg wrap">
    ${tabList.map(([k, t, c]) => `<button class="${tab === k ? "on" : ""}" data-action="rank-tab" data-tab="${k}">${t} <small>${c}</small></button>`).join("")}
  </div>
  ${tab === "ranked" && editable && list.length > 1 ? `<p class="muted small drag-hint">Drag ⠿ to reorder your ranking.</p>` : ""}
  ${tab === "recs" ? viewRecs() : list.length ? `<ol class="rank-list ${tab === "ranked" && editable ? "editable" : ""}">${list.map((l, i) => { const s = S.shows.get(l.showId); if (!s) return ""; return `
    <li data-show="${esc(s.id)}">${tab === "ranked" && editable ? `<button class="drag-handle" aria-label="Move ${esc(s.name)} (rank ${i + 1}). Use arrow keys or drag." title="Drag to reorder">⠿</button>` : ""}<a class="card rank-item" href="#/show/${encodeURIComponent(s.id)}">
      ${tab === "ranked" ? `<span class="rank-num">${i + 1}</span>` : ""}
      ${poster(s, "sm")}
      <div class="grow">
        <div class="rank-name">${esc(s.name)}</div>
        <div class="muted small">${esc(showMeta(s))}</div>
        ${l.score != null ? `<div>${stars(l.score, { size: "sm" })} <b>${fmt(l.score)}</b></div>` : ""}
        ${seasonChips(l.seasons)}
        ${(l.watchedWith || []).length ? `<div class="muted small">👯 with ${esc(l.watchedWith.map(personName).join(", "))}</div>` : ""}
      </div>
    </a></li>`; }).join("")}</ol>` : `<div class="empty small"><p>${linkUser ? "Nothing here yet." : `Nothing here yet. <a href="#/discover">Find a show</a> to log.`}</p></div>`}`;
}

function viewRank() {
  if (S.rankTab === "recs" && S.recsOk && unseenRecs().length) setTimeout(markRecsSeen, 0);
  const open = faceoffOk() && ["ranked", undefined].includes(S.rankTab) ? unsettledGroups() : [];
  const tied = open.reduce((n, g) => n + g.length, 0);
  return `<h1 class="h1">My shows</h1>
  ${open.length ? `<div class="card tie-banner">
    <div class="grow"><b>⚔️ ${tied} shows are tied</b><div class="muted small">Pick favorites head-to-head so your ranking is exact.</div></div>
    <button class="btn small primary" data-action="settle-ties">Settle ties</button>
  </div>` : ""}
  ${rankedList([...S.myLogs.values()], { recs: S.recsOk, editable: faceoffOk() })}`;
}

// ───────────────────────── Drag to reorder ─────────────────────────
// Grab the ⠿ handle and drag. Dropping inside the same score just reorders;
// dropping past a show with a different score asks to change the rating.
let drag = null;

document.addEventListener("pointerdown", (e) => {
  const h = e.target.closest(".drag-handle");
  if (!h || e.button > 0) return;
  e.preventDefault();
  const li = h.closest("li");
  const items = [...li.parentElement.children];
  drag = {
    li, items, index: items.indexOf(li), target: items.indexOf(li),
    rects: items.map((x) => x.getBoundingClientRect()), startY: e.clientY, lastY: e.clientY, startScroll: scrollY,
  };
  drag.gap = items.length > 1 ? Math.max(0, drag.rects[1].top - drag.rects[0].bottom) : 0;
  S.dragging = true;
  try { h.setPointerCapture(e.pointerId); } catch {}
  li.classList.add("dragging");
  document.body.classList.add("is-dragging");
  (function tick() {
    if (!drag) return;
    const edge = 90, bottomEdge = innerHeight - (document.querySelector(".tabbar")?.offsetHeight || 70) - 50;
    // only scroll once you've dragged toward that edge (grabbing a row near the bottom shouldn't scroll)
    if (drag.lastY < edge && drag.lastY < drag.startY - 10) scrollBy(0, -Math.ceil((edge - drag.lastY) / 6));
    else if (drag.lastY > bottomEdge && drag.lastY > drag.startY + 10) scrollBy(0, Math.ceil((drag.lastY - bottomEdge) / 6));
    moveDrag();
    requestAnimationFrame(tick);
  })();
});
document.addEventListener("pointermove", (e) => { if (drag) { drag.lastY = e.clientY; moveDrag(); } });
document.addEventListener("pointerup", () => endDrag(false));
document.addEventListener("pointercancel", () => endDrag(true));

function moveDrag() {
  const d = drag;
  const dy = d.lastY - d.startY + (scrollY - d.startScroll);
  d.li.style.transform = `translateY(${dy}px)`;
  const r0 = d.rects[d.index];
  const center = r0.top + r0.height / 2 + dy;
  let t = 0;
  d.rects.forEach((r, j) => { if (j !== d.index && r.top + r.height / 2 < center) t++; });
  d.target = t;
  const shift = r0.height + d.gap;
  d.items.forEach((it, j) => {
    if (j === d.index) return;
    it.style.transform = j > d.index && j <= t ? `translateY(${-shift}px)` : j < d.index && j >= t ? `translateY(${shift}px)` : "";
  });
}

function endDrag(cancelled) {
  if (!drag) return;
  const d = drag;
  drag = null;
  d.items.forEach((it) => (it.style.transform = ""));
  d.li.classList.remove("dragging");
  document.body.classList.remove("is-dragging");
  S.dragging = false;
  S.renderPending = false;
  const ids = d.items.map((it) => it.dataset.show);
  if (cancelled || d.target === d.index) { render(); return; }
  const [moved] = ids.splice(d.index, 1);
  ids.splice(d.target, 0, moved);
  reorder(ids, moved);
}

// keyboard: arrow keys on a handle move the show one place
document.addEventListener("keydown", (e) => {
  const h = e.target.closest?.(".drag-handle");
  if (!h || !["ArrowUp", "ArrowDown"].includes(e.key)) return;
  e.preventDefault();
  const items = [...h.closest("ol").children].map((li) => li.dataset.show);
  const id = h.closest("li").dataset.show, i = items.indexOf(id), j = i + (e.key === "ArrowUp" ? -1 : 1);
  if (j < 0 || j >= items.length) return;
  items.splice(i, 1);
  items.splice(j, 0, id);
  S.refocus = id;
  reorder(items, id);
});

async function reorder(ids, showId) {
  const me = S.myLogs.get(showId);
  const i = ids.indexOf(showId);
  const above = S.myLogs.get(ids[i - 1]), below = S.myLogs.get(ids[i + 1]);
  let need = null;
  if (above && me.score > above.score + 0.001) need = { other: above, dir: "below", newScore: Math.max(0.5, Math.floor(above.score * 10 + 1e-6) / 10) };
  else if (below && me.score < below.score - 0.001) need = { other: below, dir: "above", newScore: Math.min(5, Math.ceil(below.score * 10 - 1e-6) / 10) };
  if (need) { S.moveConfirm = { showId, ids, ...need }; render(); return; }
  await applyOrder(ids, showId);
  toast("Ranking updated");
}

// Save the on-screen order of the moved show's score group as tiebreaks.
async function applyOrder(ids, showId) {
  const score = S.myLogs.get(showId).score;
  const group = ids.filter((id) => sameScore(S.myLogs.get(id)?.score, score));
  const items = group.map((id, k) => ({ showId: id, tiebreak: group.length - k }));
  for (const it of items) S.myLogs.get(it.showId).tiebreak = it.tiebreak;
  render();
  if (S.refocus) { document.querySelector(`li[data-show="${CSS.escape(S.refocus)}"] .drag-handle`)?.focus(); S.refocus = null; }
  try { await S.store.setTiebreaks(items); } catch (e) { console.error(e); toast("Couldn't save the new order"); }
}

function viewMoveConfirm() {
  const M = S.moveConfirm;
  if (!M) return "";
  const a = S.shows.get(M.showId), b = S.shows.get(M.other.showId);
  const mine = S.myLogs.get(M.showId);
  const fromSeasons = !mine.rating && Object.keys(mine.seasons || {}).length;
  return `<div class="fo-overlay" role="dialog" aria-modal="true" aria-labelledby="mvTitle">
    <div class="fo-sheet mv-sheet">
      <h2 class="fo-title" id="mvTitle">Change ${esc(a.name)}'s rating?</h2>
      <p class="center">You rated <b>${esc(a.name)}</b> ${stars(mine.score, { size: "sm" })} <b>${fmt(mine.score)}</b>,
        but moved it ${M.dir} <b>${esc(b.name)}</b> (${fmt(M.other.score)}).</p>
      <div class="mv-change">
        <span>${stars(mine.score)} <b>${fmt(mine.score)}</b></span><span class="fo-vs">→</span><span>${stars(M.newScore)} <b>${fmt(M.newScore)}</b></span>
      </div>
      ${fromSeasons ? `<p class="muted small center">This sets an overall rating. Your season ratings stay the same.</p>` : ""}
      <button class="btn primary big" data-action="mv-yes">Change to ★ ${fmt(M.newScore)}</button>
      <button class="btn ghost fo-tough" data-action="mv-no">Cancel, keep it where it was</button>
    </div>
  </div>`;
}

// ───────────────────────── Face-offs ─────────────────────────
// Shows with the same score are ordered by picking one over the other.
// Each show is placed with a binary search, so it takes ~log2(n) picks.
const faceoffOk = () => S.store?.tiebreakOk?.() !== false;
const sameScore = (a, b) => a != null && b != null && Math.abs(a - b) < 0.001;
const myRanked = () => [...S.myLogs.values()].filter((l) => l.score != null).sort(rankSort);
function tieGroups() {
  const out = [];
  for (const l of myRanked()) {
    const g = out[out.length - 1];
    if (g && sameScore(g[0].score, l.score)) g.push(l); else out.push([l]);
  }
  return out.filter((g) => g.length > 1);
}
const isUnsettled = (g) => g.some((l) => l.tiebreak == null) || new Set(g.map((l) => l.tiebreak)).size < g.length;
const unsettledGroups = () => tieGroups().filter(isUnsettled);

// After saving a rating: place this show among your other shows with the same score.
function maybeFaceoff(showId, before) {
  if (!faceoffOk()) return;
  const log = S.myLogs.get(showId);
  if (!log || log.score == null) return;
  const others = myRanked().filter((l) => l.showId !== showId && sameScore(l.score, log.score));
  if (!others.length) return;
  const unchanged = before && sameScore(before.score, log.score) && log.tiebreak != null && !isUnsettled([...others, log]);
  if (unchanged) return;
  startFaceoff([{ score: log.score, ordered: others.map((l) => l.showId), queue: [showId] }]);
}

function settleTies() {
  // keep the order you've already picked; only place shows without a unique spot yet
  const groups = unsettledGroups().map((g) => {
    const count = (t) => g.filter((l) => l.tiebreak === t).length;
    const placed = g.filter((l) => l.tiebreak != null && count(l.tiebreak) === 1);
    return { score: g[0].score, ordered: placed.map((l) => l.showId), queue: g.filter((l) => !placed.includes(l)).map((l) => l.showId) };
  });
  if (groups.length) startFaceoff(groups);
}

function startFaceoff(groups) {
  S.faceoff = { groups, gi: 0, cur: null, lo: 0, hi: 0, mid: 0, picks: 0 };
  stepFaceoff();
}

async function stepFaceoff() {
  const F = S.faceoff;
  for (;;) {
    const g = F.groups[F.gi];
    if (!g) {
      S.faceoff = null;
      render();
      toast(F.picks ? "Ranking updated 🏆" : "Saved");
      return;
    }
    if (F.cur == null) {
      if (!g.queue.length) { await commitGroup(g); F.gi++; continue; }
      F.cur = g.queue.shift();
      F.lo = 0;
      F.hi = g.ordered.length;
    }
    if (F.lo >= F.hi) { g.ordered.splice(F.lo, 0, F.cur); F.cur = null; continue; }
    F.mid = (F.lo + F.hi) >> 1;
    render();
    return;
  }
}

async function commitGroup(g) {
  const n = g.ordered.length;
  const items = g.ordered.map((showId, i) => ({ showId, tiebreak: n - i }));
  for (const it of items) { const l = S.myLogs.get(it.showId); if (l) l.tiebreak = it.tiebreak; }
  try { await S.store.setTiebreaks(items); } catch (e) { console.error(e); toast("Couldn't save the face-off"); }
}

function viewFaceoff() {
  const F = S.faceoff;
  if (!F || F.cur == null) return "";
  const g = F.groups[F.gi];
  const a = S.shows.get(F.cur), b = S.shows.get(g.ordered[F.mid]);
  if (!a || !b) return "";
  const left = Math.ceil(Math.log2(F.hi - F.lo + 1));
  const remainingShows = g.queue.length + F.groups.slice(F.gi + 1).reduce((n, x) => n + x.queue.length, 0);
  const side = (s) => `<button class="fo-pick" data-action="fo-pick" data-show="${esc(s.id)}">
      ${poster(s)}
      <span class="fo-name">${esc(s.name)}</span>
      <span class="muted small">${esc(showMeta(s))}</span>
    </button>`;
  return `<div class="fo-overlay" role="dialog" aria-modal="true" aria-labelledby="foTitle">
    <div class="fo-sheet">
      <div class="fo-top">
        <span class="fo-tier">${stars(g.score, { size: "sm" })} ${fmt(g.score)} tier</span>
        <button class="btn small ghost" data-action="fo-stop">Finish later</button>
      </div>
      <h2 class="fo-title" id="foTitle">Which do you like more?</h2>
      <div class="fo-pair">${side(a)}<span class="fo-vs" aria-hidden="true">VS</span>${side(b)}</div>
      <button class="btn ghost fo-tough" data-action="fo-tough">🤷 Too tough to call</button>
      <p class="muted small center">${left > 1 ? `About ${left} more pick${left === 1 ? "" : "s"} for ${esc(a.name)}` : `Last pick for ${esc(a.name)}`}${remainingShows ? ` · ${remainingShows} more show${remainingShows === 1 ? "" : "s"} to place` : ""}</p>
    </div>
  </div>`;
}

// Shows friends recommended to me, plus the ones I've sent
function viewRecs() {
  const groups = recGroups().filter((g) => S.shows.has(g.showId));
  const sent = S.recs.filter((r) => r.from === S.me.id && S.shows.has(r.showId)).slice(0, 30);
  const statusOf = (userId, showId) => {
    const l = userId === S.me.id ? S.myLogs.get(showId) : S.logs.find((x) => x.userId === userId && x.showId === showId);
    if (!l) return "";
    return l.score != null ? `★ ${fmt(l.score)}` : STATUS_LABEL[l.status];
  };
  return `
  ${groups.length ? `<div class="rank-list">${groups.map(({ showId, recs }) => {
    const sh = S.shows.get(showId);
    const mine = statusOf(S.me.id, showId);
    return `<div class="card rec-card">
      <a class="rec-show" href="#/show/${encodeURIComponent(showId)}">
        ${poster(sh, "sm")}
        <div class="grow">
          <div class="rank-name">${esc(sh.name)}${recs.some((r) => S.recNew.has(r.id)) ? ` <span class="new-pill">New</span>` : ""}</div>
          <div class="muted small">${esc(showMeta(sh))}</div>
          ${mine ? `<div class="small">You: <b>${esc(mine)}</b></div>` : ""}
        </div>
      </a>
      ${recs.map((r) => `<div class="rec-line">${avatar(S.people.get(r.from), "xs")}
        <div class="grow"><b>${esc(personName(r.from))}</b> <span class="muted small">· ${ago(r.createdAt)}</span>
        ${r.message ? `<div class="feed-note">“${esc(r.message)}”</div>` : ""}</div></div>`).join("")}
      <div class="actions">
        ${!S.myLogs.has(showId) ? `<button class="btn small primary" data-action="rec-want" data-show="${esc(showId)}">＋ Want to watch</button>` : ""}
        <a class="btn small" href="#/show/${encodeURIComponent(showId)}">${S.myLogs.has(showId) ? "Open" : "Rate it"}</a>
        <button class="btn small ghost" data-action="rec-dismiss" data-show="${esc(showId)}">Dismiss</button>
      </div>
    </div>`; }).join("")}</div>` : `<div class="empty small"><div class="empty-art">💌</div><p>No recommendations yet. When friends send you a show, it shows up here.</p></div>`}
  ${sent.length ? `<section class="block">
    <h2 class="h2">You recommended</h2>
    ${sent.map((r) => { const sh = S.shows.get(r.showId); const st = statusOf(r.to, r.showId); return `
      <a class="card person" href="#/show/${encodeURIComponent(sh.id)}">
        ${poster(sh, "xs")}
        <div class="grow"><b>${esc(sh.name)}</b> <span class="muted">to</span> ${esc(personName(r.to))}
          <div class="muted small">${st ? `${esc(personName(r.to))}: <b>${esc(st)}</b>` : "Not logged yet"} · ${ago(r.createdAt)}</div></div>
      </a>`; }).join("")}
  </section>` : ""}`;
}

function viewFriends() {
  const fids = friendIds();
  const outIds = new Set(S.requests.outgoing.map((r) => r.profile.id));
  const inIds = new Set(S.requests.incoming.map((r) => r.profile.id));
  return `
  <h1 class="h1">Friends</h1>
  <form class="searchbar" id="userSearchForm" role="search">
    <input id="userSearchInput" type="search" placeholder="Find people by name or username" value="${esc(S.userSearch.q)}" autocapitalize="none" autocomplete="off" />
  </form>
  <div id="liveResults">${S.userSearch.q ? `<section class="block">${S.userSearch.results.length ? S.userSearch.results.map((p) => `
    <div class="card person">
      ${avatar(p)}<div class="grow"><b>${esc(p.name)}</b><div class="muted small">@${esc(p.username)}</div></div>
      ${fids.has(p.id) ? `<span class="muted small">Friends ✓</span>` : outIds.has(p.id) ? `<span class="muted small">Requested</span>` : `<button class="btn small primary" data-action="add-friend" data-user="${esc(p.id)}">${inIds.has(p.id) ? "Accept" : "Add"}</button>`}
    </div>`).join("") : `<p class="muted">No one found.</p>`}</section>` : ""}</div>
  <div class="card invite">
    <div class="grow"><b>Invite friends</b><div class="muted small">Send them the link. Your username is <b>@${esc(S.me.username)}</b>.</div></div>
    <button class="btn small" data-action="share">Share</button>
  </div>
  ${S.requests.incoming.length ? `<section class="block"><h2 class="h2">Friend requests</h2>${S.requests.incoming.map((r) => `
    <div class="card person">
      ${avatar(r.profile)}<div class="grow"><b>${esc(r.profile.name)}</b><div class="muted small">@${esc(r.profile.username)}</div></div>
      <button class="btn small primary" data-action="accept" data-id="${esc(r.id)}">Accept</button>
      <button class="btn small ghost" data-action="decline" data-user="${esc(r.profile.id)}">Decline</button>
    </div>`).join("")}</section>` : ""}
  <section class="block">
    <h2 class="h2">Your friends <span class="muted">${S.friends.length}</span></h2>
    ${S.friends.length ? S.friends.map((p) => { const c = S.logs.filter((l) => l.userId === p.id).length; const m = tasteMatch(p.id); return `
      <a class="card person" href="#/u/${encodeURIComponent(p.id)}">
        ${avatar(p)}<div class="grow"><b>${esc(p.name)}</b><div class="muted small">@${esc(p.username)} · ${c} show${c === 1 ? "" : "s"}</div></div>
        ${m ? `<span class="match" title="How closely your ratings line up on ${m.n} shared shows">${m.pct}% match</span>` : ""}
      </a>`; }).join("") : `<p class="muted">No friends yet. Search above or share your link.</p>`}
  </section>
  ${S.requests.outgoing.length ? `<section class="block"><h2 class="h2">Sent requests</h2>${S.requests.outgoing.map((r) => `
    <div class="card person">${avatar(r.profile)}<div class="grow"><b>${esc(r.profile.name)}</b><div class="muted small">@${esc(r.profile.username)} · waiting</div></div>
    <button class="btn small ghost" data-action="decline" data-user="${esc(r.profile.id)}">Cancel</button></div>`).join("")}</section>` : ""}`;
}

// how similar your scores are on shows you've both rated
function tasteMatch(userId) {
  const diffs = [];
  for (const l of S.logs) {
    if (l.userId !== userId || l.score == null) continue;
    const m = S.myLogs.get(l.showId);
    const ms = m && (m.score ?? scoreOf(m));
    if (ms != null) diffs.push(Math.abs(ms - l.score));
  }
  if (diffs.length < 2) return null;
  return { pct: Math.round(100 - (avg(diffs) / 4) * 100), n: diffs.length };
}

function viewUser(id) {
  if (id === S.me.id) { location.hash = "#/rank"; return ""; }
  const p = S.people.get(id);
  if (!p) { ensurePeople([id]); return `<p class="muted center">Loading…</p>`; }
  const isFriend = friendIds().has(id);
  const logs = S.logs.filter((l) => l.userId === id);
  const m = tasteMatch(id);
  return `
  <a class="back" href="#/friends" data-action="back">‹ Back</a>
  <header class="profile-head">
    ${avatar(p, "xl")}
    <div><h1 class="h1">${esc(p.name)}</h1><div class="muted">@${esc(p.username)}</div>
    ${m ? `<div class="match">${m.pct}% taste match · ${m.n} shows in common</div>` : ""}</div>
  </header>
  ${isFriend ? rankedList(logs, { linkUser: true }) + `<button class="btn ghost danger" data-action="unfriend" data-user="${esc(id)}">Remove friend</button>` : `
    <div class="empty small"><p>Become friends to see ${esc(p.name)}'s rankings.</p>
    <button class="btn primary" data-action="add-friend" data-user="${esc(id)}">Add friend</button></div>`}`;
}

function viewMe() {
  const mine = [...S.myLogs.values()];
  const scored = mine.map((l) => l.score).filter((x) => x != null);
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent);
  const standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone;
  return `
  <header class="profile-head">
    ${avatar(S.me, "xl")}
    <div><h1 class="h1">${esc(S.me.name)}</h1><div class="muted">@${esc(S.me.username)}</div></div>
  </header>
  <div class="score-tiles">
    <div class="tile"><span class="tile-label">Shows</span><span class="tile-num">${mine.length}</span></div>
    <div class="tile"><span class="tile-label">Avg rating</span><span class="tile-num">${fmt(avg(scored))}</span></div>
    <div class="tile"><span class="tile-label">Friends</span><span class="tile-num">${S.friends.length}</span></div>
  </div>
  <form id="profileForm" class="card form">
    <h2 class="h2">Edit profile</h2>
    <label>Name<input name="name" value="${esc(S.me.name)}" maxlength="40" required /></label>
    <label>Avatar emoji<input name="emoji" value="${esc(S.me.emoji)}" maxlength="4" required /></label>
    <button class="btn" type="submit">Save</button>
  </form>
  ${!standalone ? `<div class="card">
    <h2 class="h2">📲 Put ${esc(APP_NAME)} on your home screen</h2>
    ${S.installPrompt ? `<button class="btn primary" data-action="install">Install app</button>` : ios
      ? `<p>In Safari, tap <b>Share</b> <span aria-hidden="true">⬆️</span>, then <b>Add to Home Screen</b>.</p>`
      : `<p>In Chrome, open the <b>⋮</b> menu and tap <b>Install app</b> (or <b>Add to Home screen</b>).</p>`}
  </div>` : ""}
  <div class="card">
    <p class="muted small">${mode === "demo" ? "🧪 Demo mode: everything is saved on this device only. Signing out erases the demo so you can start over." : "Signed in. Your ratings are visible to your friends."}</p>
    <button class="btn ghost danger" data-action="sign-out">${mode === "demo" ? "Reset demo" : "Sign out"}</button>
  </div>
  <p class="muted small center">Show info from <a href="https://www.tvmaze.com" target="_blank" rel="noopener">TVmaze</a>.</p>`;
}

// ───────────────────────── render + router ─────────────────────────
function route() {
  const [, name = "feed", arg] = location.hash.match(/^#\/([^/]*)\/?(.*)$/) || [];
  return { name: name || "feed", arg: arg ? decodeURIComponent(arg) : "" };
}

let lastRoute = "";
function render() {
  if (!S.store) return;
  if (S.dragging) { S.renderPending = true; return; }
  const r = route();
  const guest = !S.me;
  // Signed-out visitors can browse Discover and show pages; everything else asks them to join.
  if (guest) {
    if (!location.hash || location.hash === "#/") r.name = "discover";
    else if (!["discover", "show", "join"].includes(r.name)) r.name = "join";
  } else if (r.name === "join") r.name = "feed";
  document.body.classList.toggle("signed-out", guest);
  document.body.classList.toggle("on-join", r.name === "join");
  const views = guest
    ? { discover: viewDiscover, show: () => viewShow(r.arg), join: viewAuth }
    : { feed: viewFeed, discover: viewDiscover, rank: viewRank, friends: viewFriends, me: viewMe, show: () => viewShow(r.arg), u: () => viewUser(r.arg) };
  const key = r.name + "/" + r.arg;
  // keep focus + caret in text inputs across re-renders
  const active = document.activeElement;
  const keepId = active && ["INPUT", "TEXTAREA"].includes(active.tagName) && active.id ? active.id : null;
  const caret = keepId ? [active.selectionStart, active.selectionEnd] : null;
  const html = (views[r.name] || viewFeed)();
  const live = document.getElementById("liveResults");
  if (live && key === lastRoute && ["searchInput", "userSearchInput"].includes(keepId)) {
    // don't rebuild the box you're typing in (keeps the phone keyboard + autocorrect happy)
    const t = document.createElement("template");
    t.innerHTML = html;
    const fresh = t.content.getElementById("liveResults");
    if (fresh) { live.innerHTML = fresh.innerHTML; return; }
  }
  $main.innerHTML = html;
  if (keepId) { const el = document.getElementById(keepId); if (el) { el.focus(); try { el.setSelectionRange(...caret); } catch {} } }
  if (key !== lastRoute) { window.scrollTo(0, 0); lastRoute = key; }
  document.querySelectorAll(".tabbar a").forEach((a) => a.classList.toggle("on", a.dataset.tab === r.name || (r.name === "show" && a.dataset.tab === "discover") || (r.name === "u" && a.dataset.tab === "friends")));
  const $me = document.getElementById("meBtn");
  if (guest) { $me.innerHTML = `<span class="btn small primary">Sign up</span>`; $me.href = "#/join"; $me.dataset.action = "join"; $me.setAttribute("aria-label", "Sign up or sign in"); }
  else { $me.innerHTML = avatar(S.me); $me.href = "#/me"; delete $me.dataset.action; $me.setAttribute("aria-label", "Your profile"); }
  const fo = viewFaceoff() || viewMoveConfirm();
  const $ov = document.getElementById("overlay");
  if ($ov.dataset.html !== fo) { $ov.innerHTML = fo; $ov.dataset.html = fo; }
  document.body.classList.toggle("modal-open", !!fo);
}

function updateBadge() {
  for (const [id, n] of [["friendBadge", S.requests.incoming.length], ["recBadge", S.me ? unseenRecs().length : 0]]) {
    const b = document.getElementById(id);
    b.textContent = n;
    b.hidden = !n;
  }
}

// ───────────────────────── interactions ─────────────────────────
function starValue(el, clientX) {
  const r = el.getBoundingClientRect();
  return Math.min(5, Math.max(0.5, Math.ceil(((clientX - r.left) / r.width) * 10) / 2));
}
function setDraftStars(key, val) {
  const id = route().arg;
  const d = S.drafts.get(id);
  if (!d) return;
  if (key === "overall") d.rating = d.rating === val ? null : val;
  else { const n = key.slice(1); d.seasons = { ...d.seasons }; if (d.seasons[n] === val) delete d.seasons[n]; else d.seasons[n] = val; }
  render();
}

document.addEventListener("click", async (e) => {
  const starEl = e.target.closest("[data-stars]");
  if (starEl) { setDraftStars(starEl.dataset.stars, starValue(starEl, e.clientX)); return; }
  const el = e.target.closest("[data-action]");
  if (!el) return;
  const a = el.dataset.action;
  const id = route().arg;
  const d = S.drafts.get(id);
  try {
    switch (a) {
      case "auth-tab": S.authTab = el.dataset.tab; render(); break;
      case "join":
        if (location.hash.startsWith("#/show/")) S.pendingHash = location.hash;
        S.authTab = el.dataset.tab || "up";
        break;
      case "back": if (inAppNavs > 0) { e.preventDefault(); history.back(); } break; // otherwise the link's own href is used
      case "draft-status": d.status = el.dataset.status; render(); break;
      case "draft-ww": {
        const u = el.dataset.user;
        d.watchedWith = d.watchedWith?.includes(u) ? d.watchedWith.filter((x) => x !== u) : [...(d.watchedWith || []), u];
        render(); break;
      }
      case "save-log": {
        el.disabled = true;
        d.note = document.getElementById("draftNote")?.value.trim() || "";
        if (d.status === "want") { d.rating = null; d.seasons = {}; }
        const show = S.shows.get(id);
        await S.store.saveShow(await fullShow(id));
        const before = S.myLogs.get(id);
        await S.store.saveLog(d);
        S.drafts.delete(id);
        S.catalogIds.add(id);
        await refreshSocial();
        toast(S.myLogs.get(id)?.score != null ? `Saved: ${show.name} ★ ${fmt(S.myLogs.get(id).score)}` : `Saved ${show.name}`);
        maybeFaceoff(id, before);
        break;
      }
      case "delete-log":
        if (!confirm("Remove this show from your list?")) return;
        await S.store.deleteLog(id);
        S.drafts.delete(id);
        await refreshSocial();
        toast("Removed");
        break;
      case "toggle-friends-filter": S.filters.friends = !S.filters.friends; savePref("filters", S.filters); render(); break;
      case "clear-filters": Object.assign(S.filters, { genre: "", platform: "", length: "", format: "", decade: "", status: "", friends: false }); savePref("filters", S.filters); render(); break;
      case "clear-search": searchSeq++; S.search = { q: "", term: "", ids: null, loading: false, error: "" }; render(); break;
      case "rank-tab": S.rankTab = el.dataset.tab; render(); break;
      case "settle-ties": settleTies(); break;
      case "fo-pick": {
        const F = S.faceoff;
        if (!F || F.cur == null) return;
        F.picks++;
        if (el.dataset.show === F.cur) F.hi = F.mid; else F.lo = F.mid + 1;
        await stepFaceoff();
        break;
      }
      case "fo-tough": { const F = S.faceoff; if (!F) return; F.lo = F.hi = F.mid; await stepFaceoff(); break; }
      case "fo-stop": S.faceoff = null; render(); break;
      case "share-show": {
        const sh = S.shows.get(id);
        const mine = S.myLogs.get(id);
        const url = `${location.origin}${location.pathname}#/show/${encodeURIComponent(id)}`;
        const text = mine?.score != null ? `I gave ${sh.name} ★ ${fmt(mine.score)} on ${APP_NAME}. What did you think?` : `Check out ${sh.name} on ${APP_NAME}`;
        // open the share sheet first: phones only allow it straight after a tap
        let shared = false;
        if (navigator.share) {
          try { await navigator.share({ title: sh.name, text, url }); shared = true; }
          catch (err) { if (err?.name === "AbortError") return; }
        }
        if (!shared) {
          try { await navigator.clipboard.writeText(`${text} ${url}`); toast("Link copied. Paste it anywhere!"); }
          catch { window.prompt("Copy this link:", url); }
        }
        fullShow(id).then((b) => S.store.saveShow(b)).catch(() => {}); // so the link opens fast for whoever gets it
        break;
      }
      case "edit-open": {
        const sh = S.shows.get(id);
        const plats = platformsOf(sh);
        S.editDraft = { showId: id, platforms: plats.filter((p) => PLATFORMS.includes(p)), other: plats.filter((p) => !PLATFORMS.includes(p)).join(", "),
          seasons: sh.seasons.length, status: sh.status, format: sh.format, note: "" };
        render();
        document.querySelector(".fix-form")?.scrollIntoView({ behavior: "smooth", block: "start" });
        break;
      }
      case "edit-cancel": S.editDraft = null; render(); break;
      case "edit-plat": {
        const D = readEditForm(), pl = el.dataset.plat;
        D.platforms = D.platforms.includes(pl) ? D.platforms.filter((x) => x !== pl) : [...D.platforms, pl];
        render(); break;
      }
      case "edit-submit": {
        const D = readEditForm(), sh = S.shows.get(id);
        const platforms = [...new Set([...D.platforms, ...D.other.split(",").map((x) => x.trim()).filter(Boolean)])];
        const seasonCount = Math.round(+D.seasons);
        if (!platforms.length) { toast("Pick at least one place to watch"); return; }
        if (!(seasonCount >= 1 && seasonCount <= 60)) { toast("Seasons should be a number from 1 to 60"); return; }
        // only send what actually changed
        const fields = {};
        if (platforms.join("|") !== platformsOf(sh).join("|")) fields.platforms = platforms;
        if (seasonCount !== sh.seasons.length) fields.seasonCount = seasonCount;
        if (D.status !== sh.status) fields.status = D.status;
        if (D.format !== sh.format) fields.format = D.format;
        if (!Object.keys(fields).length) { S.editDraft = null; render(); toast("Nothing changed"); return; }
        el.disabled = true;
        await S.store.saveShow(await fullShow(id));
        await S.store.addShowEdit(id, fields, D.note.trim());
        S.editDraft = null;
        await loadEdits();
        render();
        toast("Thanks! Fixed for everyone ✏️");
        break;
      }
      case "edit-reset":
        if (!confirm("Go back to the original info from TVmaze for everyone?")) return;
        await S.store.addShowEdit(id, { reset: true }, "Reset to TVmaze");
        S.editDraft = null;
        await loadEdits(); render(); toast("Reset to the original info");
        break;
      case "edit-undo":
        await S.store.undoShowEdit(el.dataset.id);
        await loadEdits(); render(); toast("Correction undone");
        break;
      case "mv-no": S.moveConfirm = null; S.refocus = null; render(); break;
      case "mv-yes": {
        const M = S.moveConfirm;
        if (!M) return;
        el.disabled = true;
        const log = { ...S.myLogs.get(M.showId), rating: M.newScore };
        await S.store.saveLog(log);
        Object.assign(S.myLogs.get(M.showId), { rating: M.newScore, score: M.newScore });
        S.drafts.delete(M.showId);
        S.moveConfirm = null;
        await applyOrder(M.ids, M.showId);
        toast(`${S.shows.get(M.showId)?.name} is now ★ ${fmt(M.newScore)}`);
        refreshStats();
        break;
      }
      case "open-recs": S.rankTab = "recs"; location.hash = "#/rank"; break;
      case "rec-open": S.recPanel = { showId: id, to: [], msg: DEFAULT_REC_MSG }; render(); break;
      case "rec-cancel": S.recPanel = null; render(); break;
      case "rec-to": {
        const u = el.dataset.user, p = S.recPanel;
        p.to = p.to.includes(u) ? p.to.filter((x) => x !== u) : [...p.to, u];
        render(); break;
      }
      case "rec-send": {
        const p = S.recPanel;
        if (!p?.to.length) return;
        el.disabled = true;
        const msg = (document.getElementById("recMsg")?.value ?? p.msg).trim();
        await S.store.saveShow(await fullShow(id)); // so your friend can open it
        await S.store.recommend(id, p.to, msg);
        const names = p.to.map(personName);
        S.recPanel = null;
        await loadRecs();
        render();
        toast(`Sent to ${names.join(", ")} 💌`);
        break;
      }
      case "rec-want": {
        const showId = el.dataset.show;
        el.disabled = true;
        await S.store.saveShow(await fullShow(showId));
        await S.store.saveLog({ showId, status: "want", rating: null, seasons: {}, watchedWith: [], note: "" });
        await refreshSocial();
        toast(`Added ${S.shows.get(showId).name} to Want to watch`);
        break;
      }
      case "rec-dismiss": {
        const ids = recsToMe().filter((r) => r.showId === el.dataset.show).map((r) => r.id);
        for (const r of S.recs) if (ids.includes(r.id)) r.dismissed = true;
        render();
        await S.store.updateRecs(ids, { dismissed: true });
        toast("Dismissed");
        break;
      }
      case "add-friend":
        e.preventDefault();
        await S.store.addFriend(el.dataset.user);
        await refreshSocial();
        toast(friendIds().has(el.dataset.user) ? "You're now friends 🎉" : "Friend request sent");
        break;
      case "accept": await S.store.acceptRequest(el.dataset.id); await refreshSocial(); toast("You're now friends 🎉"); break;
      case "decline": await S.store.removeFriendship(el.dataset.user); await refreshSocial(); break;
      case "unfriend":
        if (!confirm("Remove this friend?")) return;
        await S.store.removeFriendship(el.dataset.user);
        await refreshSocial();
        location.hash = "#/friends";
        break;
      case "share": {
        const url = location.href.split("#")[0];
        const text = `Rank TV shows with me on ${APP_NAME}! Add me: @${S.me.username}`;
        if (navigator.share) await navigator.share({ title: APP_NAME, text, url }).catch(() => {});
        else { await navigator.clipboard?.writeText(`${text} ${url}`); toast("Link copied"); }
        break;
      }
      case "install": S.installPrompt?.prompt(); S.installPrompt = null; render(); break;
      case "sign-out":
        if (mode === "demo" && !confirm("Erase the demo data on this device?")) return;
        await S.store.signOut();
        Object.assign(S, { me: null, friends: [], logs: [], myLogs: new Map(), drafts: new Map(), stats: {} });
        location.hash = "#/discover";
        if (mode === "demo") location.reload();
        render();
        break;
    }
  } catch (err) {
    console.error(err);
    toast(err.message || "Something went wrong");
    el.disabled = false;
  }
});

// keyboard support for star sliders
document.addEventListener("keydown", (e) => {
  const el = e.target.closest?.("[data-stars]");
  if (!el || !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) return;
  e.preventDefault();
  const cur = +el.getAttribute("aria-valuenow") || 0;
  const next = Math.min(5, Math.max(0.5, cur + (e.key === "ArrowRight" || e.key === "ArrowUp" ? 0.5 : -0.5)));
  if (next !== cur) setDraftStars(el.dataset.stars, next);
  document.querySelector(`[data-stars="${el.dataset.stars}"]`)?.focus();
});

document.addEventListener("change", (e) => {
  if (S.editDraft && ["editStatus", "editFormat"].includes(e.target.id)) readEditForm();
  const f = e.target.dataset.filter;
  if (f) { S.filters[f] = e.target.value; savePref("filters", S.filters); render(); }
});

let searchTimer, searchSeq = 0;
// S.search.q is always exactly what's in the box; S.search.term is what was searched.
async function runSearch(term) {
  const my = ++searchSeq;
  S.search = { ...S.search, term, loading: true, error: "" };
  render();
  try {
    const res = await searchShows(term);
    if (my !== searchSeq) return;
    // don't let a quick result overwrite fuller info we already have
    addShows(res.filter((x) => !(x.partial && S.shows.has(x.id) && !S.shows.get(x.id).partial)));
    S.search = { ...S.search, term, ids: res.map((x) => x.id), loading: false, error: "" };
    refreshStats();
    // fill in seasons etc. in the background, newest search first; stop if you search again
    for (const x of res) {
      if (!S.shows.get(x.id)?.partial) continue;
      getShow(x.id, { lane: "bgFirst", isWanted: () => my === searchSeq })
        .then((full) => { if (full) { addShows([full]); render(); } })
        .catch(() => {});
    }
  } catch (err) {
    if (my !== searchSeq) return;
    S.search = { ...S.search, term, ids: [], loading: false, error: "Couldn't reach the show database. Check your connection." };
  }
  render();
}

// Make sure a show has full details (seasons etc.) before saving or sharing it.
async function fullShow(id) {
  if (S.shows.get(id)?.partial) {
    const f = await getShow(id).catch(() => null);
    if (f) addShows([f]);
  }
  return baseShow(id);
}

let userTimer;
document.addEventListener("input", (e) => {
  if (e.target.id === "searchInput") {
    const q = e.target.value.trim();
    S.search.q = e.target.value;
    clearTimeout(searchTimer);
    if (!q) { searchSeq++; S.search = { q: e.target.value, term: "", ids: null, loading: false, error: "" }; render(); return; }
    searchTimer = setTimeout(() => runSearch(q), 450);
  }
  if (e.target.id === "userSearchInput") {
    S.userSearch.q = e.target.value;
    clearTimeout(userTimer);
    userTimer = setTimeout(async () => {
      S.userSearch.results = await S.store.searchUsers(S.userSearch.q).catch(() => []);
      render();
    }, 300);
  }
  if (e.target.id === "recMsg" && S.recPanel) S.recPanel.msg = e.target.value;
  if (S.editDraft && ["editOther", "editSeasons", "editNote"].includes(e.target.id)) readEditForm();
  if (e.target.id === "draftNote") { const d = S.drafts.get(route().arg); if (d) d.note = e.target.value; }
});

document.addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.target;
  if (form.id === "searchForm") { const q = document.getElementById("searchInput").value.trim(); if (q) { clearTimeout(searchTimer); runSearch(q); document.activeElement.blur(); } return; }
  if (form.id === "userSearchForm") return;
  const data = Object.fromEntries(new FormData(form));
  const btn = form.querySelector("[type=submit]");
  if (form.id === "profileForm") {
    S.me = await S.store.updateProfile({ name: data.name.trim(), emoji: data.emoji.trim() });
    S.people.set(S.me.id, S.me);
    toast("Profile saved");
    render();
    return;
  }
  if (form.id === "authForm") {
    const err = document.getElementById("authError");
    err.textContent = "";
    const kind = form.dataset.kind;
    try {
      btn.disabled = true;
      if (kind === "up") {
        const username = (data.username || "").trim();
        if (!data.name?.trim()) throw new Error("Add your name.");
        if (!/^[a-zA-Z0-9_.]{3,20}$/.test(username)) throw new Error("Usernames are 3–20 letters, numbers, _ or .");
        if (mode !== "demo" && (!data.email || (data.password || "").length < 6)) throw new Error("Enter an email and a password of at least 6 characters.");
        if (!(await S.store.usernameAvailable(username))) throw new Error(`@${username} is taken. Try another.`);
        const res = await S.store.signUp({ email: data.email, password: data.password, username, name: data.name.trim(), emoji: data.emoji || "📺" });
        if (res.needsConfirm) { err.textContent = "Check your email for a confirmation link, then come back and sign in."; S.authTab = "in"; btn.disabled = false; return; }
        S.me = res.me;
      } else {
        S.me = await S.store.signIn({ email: data.email, password: data.password });
      }
      await afterSignIn();
      location.hash = S.pendingHash || (S.friends.length ? "#/feed" : "#/discover");
      S.pendingHash = null;
      render();
    } catch (ex) {
      err.textContent = ex.message || "Something went wrong.";
      btn.disabled = false;
    }
  }
});

// Count moves inside the app, so "‹ Back" only uses browser history when the
// previous page is part of the app (not when a show link was opened directly).
let inAppNavs = 0;
window.addEventListener("hashchange", () => { inAppNavs++; render(); });
window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); S.installPrompt = e; });
document.addEventListener("visibilitychange", () => { if (!document.hidden && S.me) refreshSocial().catch(() => {}); });

// ───────────────────────── boot ─────────────────────────
(async function boot() {
  if ("serviceWorker" in navigator) {
    // When a new version of the app is published, switch to it right away
    // (otherwise the saved copy keeps running until the next launch).
    const hadController = !!navigator.serviceWorker.controller;
    let reloading = false;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (hadController && !reloading) { reloading = true; location.reload(); }
    });
    navigator.serviceWorker.register("sw.js").then((reg) => {
      reg.update().catch(() => {});
      // also check when the app comes back from the background
      document.addEventListener("visibilitychange", () => { if (!document.hidden) reg.update().catch(() => {}); });
    }).catch(() => {});
  }
  document.getElementById("demoRibbon").hidden = mode !== "demo";
  // a shared friend link (#/u/…) needs an account; come back to it after signing in
  if (/^#\/u\//.test(location.hash)) S.pendingHash = location.hash;
  try {
    S.store = await createStore();
    S.me = await S.store.init();
    S.store.onAuthChange(async (me) => {
      const was = S.me?.id;
      S.me = me;
      if (me && me.id !== was) await afterSignIn();
      render();
    });
    if (S.me) { await afterSignIn(); S.pendingHash = null; }
    else { loadEdits().then(render); loadCatalog(); } // browsing without an account
  } catch (err) {
    console.error(err);
    $main.innerHTML = `<div class="empty"><div class="empty-art">📡</div><h2>Can't connect</h2><p class="muted">${esc(err.message || err)}</p><p class="muted small">If you just set up Supabase, make sure you ran supabase.sql.</p><button class="btn primary" onclick="location.reload()">Try again</button></div>`;
    return;
  }
  render();
})();
