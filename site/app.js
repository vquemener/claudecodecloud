"use strict";

/* ------------------------------------------------------------------ constantes */

const RATINGS = [
  { k: "allocinePress", name: "Presse (Allociné)", short: "Presse", max: 5 },
  { k: "allocineSpectators", name: "Spectateurs Allociné", short: "Spect.", max: 5 },
  { k: "ugc", name: "Spectateurs UGC", short: "UGC", max: 5 },
  { k: "imdb", name: "IMDb", short: "IMDb", max: 10 },
  { k: "rt", name: "Rotten Tomatoes", short: "RT", max: 100, suffix: "%" },
  { k: "metacritic", name: "Metacritic", short: "MC", max: 100 },
];
const SORTS = [
  { k: "time", name: "Prochaine séance" },
  { k: "avg", name: "Note moyenne" },
  ...RATINGS.map(r => ({ k: r.k, name: r.name })),
  { k: "title", name: "Titre" },
  { k: "runtime", name: "Durée (plus court)" },
];
const VERSIONS = [
  { k: "vo", name: "VO", hint: "Version originale, y compris les films francophones en français" },
  { k: "vf", name: "VF", hint: "Films étrangers doublés en français" },
  { k: "all", name: "Toutes" },
];
const NATS = [
  { k: "all", name: "Toutes" },
  { k: "fr", name: "Films français", hint: "La France fait partie des pays de production (coproductions incluses)" },
  { k: "foreign", name: "Films étrangers" },
];
const DEFAULTS = {
  version: "vo", formats: [], nat: "all", genres: [], labels: [],
  ratingSrc: "avg", ratingMin: 0, excludeUnrated: false,
  showPast: false, sort: "time", view: "films",
};
const LS_KEY = "cine-seances:v1";
const WEEKDAYS = ["dim.", "lun.", "mar.", "mer.", "jeu.", "ven.", "sam."];
const MONTHS = ["janv.", "févr.", "mars", "avr.", "mai", "juin", "juil.", "août", "sept.", "oct.", "nov.", "déc."];

/* ------------------------------------------------------------------ état */

let prefs = loadPrefs();
let index = null;
let movies = null;
const showtimesCache = new Map();
let day = null;

function loadPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem(LS_KEY) || "{}");
    return { ...DEFAULTS, favorites: [], cinema: null, ...p };
  } catch {
    return { ...DEFAULTS, favorites: [], cinema: null };
  }
}
function savePrefs() {
  try { localStorage.setItem(LS_KEY, JSON.stringify(prefs)); } catch { /* stockage indisponible */ }
}

/* ------------------------------------------------------------------ utilitaires */

const $ = sel => document.querySelector(sel);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const toMin = hm => { const [h, m] = hm.split(":").map(Number); return h * 60 + m; };
const pad = n => String(n).padStart(2, "0");
const isoLocal = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseISO = s => { const [y, m, d] = s.split("-").map(Number); return new Date(y, m - 1, d); };
const todayISO = () => isoLocal(new Date());
const nowMin = () => { const d = new Date(); return d.getHours() * 60 + d.getMinutes(); };
const fmtRuntime = m => m ? `${Math.floor(m / 60)}h${pad(m % 60)}` : "";
const norm = s => (s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

async function getJSON(url) {
  const r = await fetch(url, { cache: "no-cache" });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.json();
}

function ratingValue(m, k) {
  const r = m.ratings || {};
  if (k !== "avg") return r[k];
  const vals = RATINGS.filter(d => r[d.k] != null).map(d => r[d.k] / d.max * 5);
  return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : undefined;
}
function ratingClass(v, max) {
  const x = v / max;
  return x >= 0.75 ? "good" : x >= 0.55 ? "mid" : "bad";
}
function fmtRating(v, d) {
  if (d.max === 100) return `${Math.round(v)}${d.suffix || ""}`;
  return v.toFixed(1).replace(".", ",");
}
const isFrench = m => (m.countries || []).includes("France");

function filmLabels(m, shows) {
  const out = [...(m.labels || [])];
  if (shows.some(s => s.ap)) out.push("Avant-première");
  if (m.release && day) {
    const diff = (parseISO(day) - parseISO(m.release)) / 864e5;
    if (diff >= 0 && diff < 7) out.push("Nouveauté");
  }
  return out;
}

function versionText(s) {
  if (s.v === "VF-ST") return "VF ST-SME";
  return s.v;
}

/* ------------------------------------------------------------------ chargement */

async function init() {
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
  try {
    [index, movies] = await Promise.all([getJSON("data/index.json"), getJSON("data/movies.json")]);
  } catch (e) {
    $("#status").textContent = "Impossible de charger les données. Vérifiez votre connexion.";
    return;
  }
  if (!prefs.cinema || !index.cinemas.some(c => c.id === prefs.cinema)) prefs.cinema = index.default || index.cinemas[0].id;
  const t = todayISO();
  day = index.days.includes(t) ? t : (index.days.find(d => d > t) || index.days[index.days.length - 1]);
  bindUI();
  await renderAll();
  // Rafraîchit l'affichage chaque minute (séances passées)
  setInterval(() => { if (day === todayISO()) render(); }, 60_000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) render(); });
}

async function cinemaData(id) {
  if (!showtimesCache.has(id)) showtimesCache.set(id, getJSON(`data/showtimes/${id}.json`));
  return showtimesCache.get(id);
}

/* ------------------------------------------------------------------ rendu */

function bindUI() {
  $("#cinemaBtn").addEventListener("click", openCinemaSheet);
  $("#viewBtn").addEventListener("click", () => {
    prefs.view = prefs.view === "films" ? "timeline" : "films";
    savePrefs(); render();
  });
  $("#sheet").addEventListener("click", e => { if (e.target === $("#sheet")) $("#sheet").close(); });
}

async function renderAll() {
  renderHeader();
  renderDays();
  await render();
}

function renderHeader() {
  const c = index.cinemas.find(c => c.id === prefs.cinema);
  $("#cinemaName").textContent = c ? c.name : "Choisir un cinéma";
  $("#cinemaCity").textContent = c ? `${c.city}${c.chain && c.chain !== "Indépendant" ? " · " + c.chain : ""}` : "";
  document.title = c ? `${c.name} – Séances` : "Séances ciné";
}

function renderDays() {
  const t = todayISO();
  const tomorrow = isoLocal(new Date(Date.now() + 864e5));
  $("#days").innerHTML = index.days.filter(d => d >= t || d === day).map(d => {
    const dt = parseISO(d);
    const top = d === t ? "Aujourd'hui" : d === tomorrow ? "Demain" : `${WEEKDAYS[dt.getDay()]} ${dt.getDate()}`;
    return `<button class="day" data-day="${d}" aria-pressed="${d === day}">${top}<small>${dt.getDate()} ${MONTHS[dt.getMonth()]}</small></button>`;
  }).join("");
  $("#days").querySelectorAll(".day").forEach(b => b.addEventListener("click", () => {
    day = b.dataset.day; renderDays(); render();
  }));
  const sel = $("#days").querySelector('[aria-pressed="true"]');
  if (sel) sel.scrollIntoView({ inline: "nearest", block: "nearest" });
}

function chip(label, { pressed = false, count = 0, action, cls = "" } = {}) {
  return `<button class="chip ${cls}" data-action="${action}" aria-pressed="${pressed}">${esc(label)}${count ? `<span class="n">${count}</span>` : ""}</button>`;
}

function renderFilters() {
  const v = VERSIONS.find(x => x.k === prefs.version);
  const nat = NATS.find(x => x.k === prefs.nat);
  const sort = SORTS.find(x => x.k === prefs.sort) || SORTS[0];
  const ratingOn = prefs.ratingMin > 0;
  const changed = JSON.stringify(Object.keys(DEFAULTS).filter(k => k !== "view" && k !== "sort").map(k => prefs[k])) !==
                  JSON.stringify(Object.keys(DEFAULTS).filter(k => k !== "view" && k !== "sort").map(k => DEFAULTS[k]));
  $("#filters").innerHTML = [
    chip(`Séances : ${v.name}${prefs.formats.length ? " +" : ""}`, { pressed: prefs.version !== "all" || prefs.formats.length > 0, action: "version" }),
    chip(prefs.nat === "all" ? "Nationalité" : nat.name, { pressed: prefs.nat !== "all", action: "nat" }),
    chip("Genres", { pressed: prefs.genres.length > 0, count: prefs.genres.length, action: "genres" }),
    chip(ratingOn ? `Note ≥ ${fmtThreshold()}` : "Notes", { pressed: ratingOn || prefs.excludeUnrated, action: "ratings" }),
    chip("Labels", { pressed: prefs.labels.length > 0, count: prefs.labels.length, action: "labels" }),
    chip("Séances passées", { pressed: prefs.showPast, action: "past" }),
    chip(`Tri : ${sort.name}`, { action: "sort" }),
    changed ? chip("Réinitialiser", { action: "reset", cls: "reset" }) : "",
  ].join("");
  $("#filters").querySelectorAll(".chip").forEach(b => b.addEventListener("click", () => onFilter(b.dataset.action)));
  $("#viewBtn").innerHTML = prefs.view === "films"
    ? `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 7.5V12l3 2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`
    : `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="6" height="7" rx="1.5" fill="none" stroke="currentColor" stroke-width="2"/><rect x="4" y="13" width="6" height="7" rx="1.5" fill="none" stroke="currentColor" stroke-width="2"/><path d="M13 6h7M13 9h5M13 15h7M13 18h5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`;
  $("#viewBtn").title = prefs.view === "films" ? "Vue chronologique" : "Vue par film";
  $("#viewBtn").setAttribute("aria-label", $("#viewBtn").title);
}

function fmtThreshold() {
  const d = RATINGS.find(r => r.k === prefs.ratingSrc);
  const name = d ? d.short : "moy.";
  const v = d && d.max === 100 ? `${prefs.ratingMin}${d.suffix || ""}` : String(prefs.ratingMin).replace(".", ",");
  return `${v} (${name})`;
}

/** Calcule la liste filtrée {movie, shows[]} pour le jour et le cinéma courants. */
function compute(data) {
  const raw = (data.days || {})[day] || [];
  const isToday = day === todayISO();
  const now = nowMin();
  const groups = new Map();
  for (const s of raw) {
    const m = movies[s.m];
    if (!m) continue;
    const start = toMin(s.f) + (s.nd ? 1440 : 0);
    const past = isToday && start < now;
    if (past && !prefs.showPast) continue;
    if (prefs.version === "vo" && !s.vo) continue;
    if (prefs.version === "vf" && s.vo) continue;
    if (prefs.formats.length && !(s.fmt || []).some(f => prefs.formats.includes(f))) continue;
    if (!groups.has(s.m)) groups.set(s.m, { movie: m, shows: [] });
    groups.get(s.m).shows.push({ ...s, start, past });
  }
  let list = [...groups.values()].filter(({ movie: m, shows }) => {
    if (prefs.nat === "fr" && !isFrench(m)) return false;
    if (prefs.nat === "foreign" && isFrench(m)) return false;
    if (prefs.genres.length && !(m.genres || []).some(g => prefs.genres.includes(g))) return false;
    if (prefs.labels.length && !filmLabels(m, shows).some(l => prefs.labels.includes(l))) return false;
    const rv = ratingValue(m, prefs.ratingSrc);
    if (rv == null) { if (prefs.excludeUnrated) return false; }
    else if (prefs.ratingMin > 0 && rv < prefs.ratingMin) return false;
    return true;
  });
  for (const g of list) g.shows.sort((a, b) => a.start - b.start);
  const nextStart = g => (g.shows.find(s => !s.past) || g.shows[0]).start;
  const byTitle = (a, b) => a.movie.title.localeCompare(b.movie.title, "fr");
  list.sort((a, b) => {
    if (prefs.sort === "time") return nextStart(a) - nextStart(b) || byTitle(a, b);
    if (prefs.sort === "title") return byTitle(a, b);
    if (prefs.sort === "runtime") return (a.movie.runtime || 999) - (b.movie.runtime || 999) || byTitle(a, b);
    const ra = ratingValue(a.movie, prefs.sort) ?? -1, rb = ratingValue(b.movie, prefs.sort) ?? -1;
    return rb - ra || nextStart(a) - nextStart(b);
  });
  return { list, rawCount: raw.length };
}

async function render() {
  renderFilters();
  const data = await cinemaData(prefs.cinema).catch(() => null);
  const status = $("#status");
  if (!data) {
    status.className = "status"; status.textContent = "Séances indisponibles pour ce cinéma.";
    $("#list").innerHTML = ""; return;
  }
  const { list, rawCount } = compute(data);
  const nShows = list.reduce((a, g) => a + g.shows.length, 0);
  const warn = staleWarning();
  let msg = warn;
  if (!rawCount) msg += "Aucune séance connue ce jour-là pour ce cinéma.";
  else if (!list.length) msg += "Aucune séance ne correspond aux filtres." +
    (day === todayISO() && !prefs.showPast ? " Les séances déjà commencées sont masquées." : "");
  status.className = list.length && warn ? "status warn" : "status";
  status.textContent = msg;
  status.hidden = !msg;
  $("#list").innerHTML = prefs.view === "films" ? list.map(renderFilm).join("") : renderTimeline(list);
  $("#list").querySelectorAll("[data-toggle]").forEach(el => el.addEventListener("click", () => el.closest(".film").classList.toggle("open")));
  const exact = (index.cinemas.find(c => c.id === prefs.cinema) || {}).exact;
  $("#foot").innerHTML = `${list.length} film${list.length > 1 ? "s" : ""} · ${nShows} séance${nShows > 1 ? "s" : ""}<br>` +
    `Heure en gras = début du film${exact ? " (calculée d'après l'heure de fin UGC)" : ""} ; ≈ = estimation (séance + pubs).<br>` +
    `Données Allociné${exact ? " et UGC" : ""} · mises à jour ${fmtGenerated()}`;
}

function staleWarning() {
  const g = new Date(index.generatedAt);
  const hours = (Date.now() - g) / 36e5;
  return hours > 30 ? `Données datant de ${fmtGenerated()} : elles peuvent ne plus être à jour. ` : "";
}

function fmtGenerated() {
  const g = new Date(index.generatedAt);
  return `le ${g.getDate()} ${MONTHS[g.getMonth()]} à ${pad(g.getHours())}h${pad(g.getMinutes())}`;
}

function ratingBadges(m) {
  const r = m.ratings || {};
  return RATINGS.filter(d => r[d.k] != null).map(d => {
    const count = d.k === "allocinePress" ? r.allocinePressCount : d.k === "allocineSpectators" ? r.allocineSpectatorsCount : d.k === "imdb" ? r.imdbVotes : null;
    const title = `${d.name}${count ? ` (${count.toLocaleString("fr-FR")} avis)` : ""}`;
    return `<span class="rating ${ratingClass(r[d.k], d.max)}" title="${esc(title)}">${d.short} <b>${fmtRating(r[d.k], d)}</b></span>`;
  }).join("");
}

function showChip(s) {
  const sub = [`séance ${s.t}`, s.room, ...(s.fmt || [])].filter(Boolean).join(" · ");
  const tag = s.url ? "a" : "div";
  const attrs = s.url ? ` href="${esc(s.url)}" target="_blank" rel="noopener"` : "";
  return `<${tag} class="show${s.vo ? "" : " vf"}${s.past ? " past" : ""}"${attrs} title="${esc(s.est ? "Début du film estimé" : "Début du film")}">
    <span class="ft">${s.est ? '<span class="approx">≈</span>' : ""}${s.f}${s.nd ? "<sup>+1</sup>" : ""}</span>
    <span class="v">${esc(versionText(s))}${s.ap ? " · AVP" : ""}</span>
    <span class="sub">${esc(sub)}</span>
  </${tag}>`;
}

function renderFilm({ movie: m, shows }) {
  const labels = filmLabels(m, shows);
  const meta = [m.year, fmtRuntime(m.runtime), (m.countries || []).slice(0, 3).join(", "), (m.genres || []).slice(0, 3).join(", ")].filter(Boolean).join(" · ");
  const orig = m.originalTitle && norm(m.originalTitle) !== norm(m.title) ? `<div class="orig">${esc(m.originalTitle)}</div>` : "";
  const links = [
    `<a href="${esc(m.url)}" target="_blank" rel="noopener">Allociné</a>`,
    m.ugcUrl ? `<a href="${esc(m.ugcUrl)}" target="_blank" rel="noopener">UGC</a>` : "",
    m.imdbId ? `<a href="https://www.imdb.com/title/${esc(m.imdbId)}/" target="_blank" rel="noopener">IMDb</a>` : "",
  ].join("");
  return `<article class="film">
    <img class="poster" loading="lazy" alt="" src="${esc(m.poster || "")}" data-toggle onerror="this.style.visibility='hidden'">
    <div>
      <h3 data-toggle>${esc(m.title)}</h3>${orig}
      <div class="meta">${esc(meta)}</div>
      <div class="badges">${labels.map(l => `<span class="label${l === "Avant-première" ? " ap" : ""}">${esc(l)}</span>`).join("")}${ratingBadges(m)}</div>
    </div>
    <div class="shows">${shows.map(showChip).join("")}</div>
    <div class="details">
      ${m.directors?.length ? `<p><b>De</b> ${esc(m.directors.join(", "))}</p>` : ""}
      ${m.cast?.length ? `<p><b>Avec</b> ${esc(m.cast.join(", "))}</p>` : ""}
      ${m.release ? `<p><b>Sortie</b> ${esc(parseISO(m.release).toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric" }))}${m.certificate ? ` · ${esc(m.certificate)}` : ""}</p>` : ""}
      ${m.synopsis ? `<p>${esc(m.synopsis)}</p>` : ""}
      <div class="links">${links}</div>
    </div>
  </article>`;
}

function renderTimeline(list) {
  const rows = list.flatMap(g => g.shows.map(s => ({ s, m: g.movie }))).sort((a, b) => a.s.start - b.s.start);
  return `<div class="timeline">${rows.map(({ s, m }) => {
    const tag = s.url ? "a" : "div";
    const attrs = s.url ? ` href="${esc(s.url)}" target="_blank" rel="noopener"` : "";
    const rv = ratingValue(m, prefs.ratingSrc === "avg" ? "avg" : prefs.ratingSrc);
    const extra = [versionText(s), s.room, ...(s.fmt || []), fmtRuntime(m.runtime), rv != null ? `★ ${rv.toFixed(1).replace(".", ",")}` : ""].filter(Boolean).join(" · ");
    return `<${tag} class="row${s.past ? " past" : ""}"${attrs}>
      <span class="when"><span class="ft">${s.est ? "≈" : ""}${s.f}${s.nd ? "<sup>+1</sup>" : ""}</span><span class="sub">séance ${s.t}</span></span>
      <img loading="lazy" alt="" src="${esc(m.poster || "")}" onerror="this.style.visibility='hidden'">
      <span><span class="t">${esc(m.title)}</span><br><span class="m">${esc(extra)}</span></span>
    </${tag}>`;
  }).join("")}</div>`;
}

/* ------------------------------------------------------------------ feuilles de filtres */

function openSheet(title, body, { onApply, footer = true } = {}) {
  $("#sheetTitle").textContent = title;
  $("#sheetBody").innerHTML = body;
  $("#sheetFoot").innerHTML = footer ? `<button class="btn" value="clear" data-clear>Effacer</button><button class="btn primary" value="ok">Afficher</button>` : "";
  const dlg = $("#sheet");
  dlg.onclose = () => {
    if (dlg.returnValue === "ok" && onApply) onApply(false);
    if (dlg.returnValue === "clear" && onApply) onApply(true);
    dlg.returnValue = "";
  };
  dlg.showModal();
}

function optButtons(name, items, selected, multi) {
  return `<div class="opts">${items.map(it => {
    const on = multi ? selected.includes(it.k) : selected === it.k;
    return `<button type="button" class="chip" data-name="${name}" data-k="${esc(it.k)}" aria-pressed="${on}">${esc(it.name)}${it.count != null ? ` <small>(${it.count})</small>` : ""}</button>`;
  }).join("")}</div>`;
}
function wireOpts(multi) {
  $("#sheetBody").querySelectorAll(".chip[data-name]").forEach(b => b.addEventListener("click", () => {
    const name = b.dataset.name;
    if (!(multi === true || (multi && multi[name]))) {
      $("#sheetBody").querySelectorAll(`.chip[data-name="${name}"]`).forEach(x => x.setAttribute("aria-pressed", "false"));
      b.setAttribute("aria-pressed", "true");
    } else {
      b.setAttribute("aria-pressed", b.getAttribute("aria-pressed") === "true" ? "false" : "true");
    }
  }));
}
const picked = name => [...$("#sheetBody").querySelectorAll(`.chip[data-name="${name}"][aria-pressed="true"]`)].map(b => b.dataset.k);

async function dayContext() {
  const data = await cinemaData(prefs.cinema).catch(() => ({ days: {} }));
  const raw = (data.days || {})[day] || [];
  const byMovie = new Map();
  for (const s of raw) {
    if (!movies[s.m]) continue;
    if (!byMovie.has(s.m)) byMovie.set(s.m, []);
    byMovie.get(s.m).push(s);
  }
  return { raw, byMovie };
}

async function onFilter(action) {
  const apply = () => { savePrefs(); render(); };
  if (action === "past") { prefs.showPast = !prefs.showPast; return apply(); }
  if (action === "reset") {
    for (const k of Object.keys(DEFAULTS)) if (k !== "view" && k !== "sort") prefs[k] = Array.isArray(DEFAULTS[k]) ? [] : DEFAULTS[k];
    return apply();
  }
  const { raw, byMovie } = await dayContext();

  if (action === "version") {
    const fmts = [...new Set(raw.flatMap(s => s.fmt || []))].sort();
    openSheet("Type de séance", `
      <div class="opt-group"><h4>Version</h4>${optButtons("version", VERSIONS, prefs.version, false)}
      <p class="hint">VO = version originale ou sous-titrée, y compris les films francophones projetés en français.</p></div>
      ${fmts.length ? `<div class="opt-group"><h4>Format / accessibilité</h4>${optButtons("fmt", fmts.map(f => ({ k: f, name: f })), prefs.formats, true)}
      <p class="hint">Aucun sélectionné = tous les formats.</p></div>` : ""}`,
      { onApply: clear => {
        if (clear) { prefs.version = "all"; prefs.formats = []; }
        else { prefs.version = picked("version")[0] || "all"; prefs.formats = picked("fmt"); }
        apply();
      } });
    wireOpts({ fmt: true });
  } else if (action === "nat") {
    openSheet("Nationalité", `<div class="opt-group">${optButtons("nat", NATS, prefs.nat, false)}
      <p class="hint">${esc(NATS[1].hint)}.</p></div>`,
      { onApply: clear => { prefs.nat = clear ? "all" : (picked("nat")[0] || "all"); apply(); } });
    wireOpts(false);
  } else if (action === "genres") {
    const counts = new Map();
    for (const id of byMovie.keys()) for (const g of movies[id].genres || []) counts.set(g, (counts.get(g) || 0) + 1);
    for (const g of prefs.genres) if (!counts.has(g)) counts.set(g, 0);
    const items = [...counts].sort((a, b) => a[0].localeCompare(b[0], "fr")).map(([k, n]) => ({ k, name: k, count: n }));
    openSheet("Genres", `<div class="opt-group">${optButtons("genre", items, prefs.genres, true)}
      <p class="hint">Un film est affiché s'il appartient à au moins un des genres choisis.</p></div>`,
      { onApply: clear => { prefs.genres = clear ? [] : picked("genre"); apply(); } });
    wireOpts(true);
  } else if (action === "labels") {
    const counts = new Map();
    for (const [id, shows] of byMovie) for (const l of filmLabels(movies[id], shows)) counts.set(l, (counts.get(l) || 0) + 1);
    for (const l of prefs.labels) if (!counts.has(l)) counts.set(l, 0);
    const items = [...counts].sort((a, b) => a[0].localeCompare(b[0], "fr")).map(([k, n]) => ({ k, name: k, count: n }));
    openSheet("Labels", items.length ? `<div class="opt-group">${optButtons("label", items, prefs.labels, true)}
      <p class="hint">Labels UGC (UGC Aime, UGC Découvre…), avant-premières et nouveautés de la semaine.</p></div>` : `<p class="hint">Aucun label pour ce jour.</p>`,
      { onApply: clear => { prefs.labels = clear ? [] : picked("label"); apply(); } });
    wireOpts(true);
  } else if (action === "ratings") {
    const srcs = [{ k: "avg", name: "Moyenne" }, ...RATINGS.map(r => ({ k: r.k, name: r.name }))];
    openSheet("Notes", `
      <div class="opt-group"><h4>Source</h4>${optButtons("src", srcs, prefs.ratingSrc, false)}
      <p class="hint">Moyenne = moyenne des notes disponibles, ramenées sur 5.</p></div>
      <div class="opt-group"><h4>Note minimale</h4>
        <div class="range-row"><input type="range" id="rmin"><output id="rout"></output></div>
        <label class="check"><input type="checkbox" id="unrated" ${prefs.excludeUnrated ? "checked" : ""}> Masquer les films sans cette note</label>
      </div>`,
      { onApply: clear => {
        if (clear) { prefs.ratingMin = 0; prefs.excludeUnrated = false; prefs.ratingSrc = "avg"; }
        else { prefs.ratingSrc = picked("src")[0] || "avg"; prefs.ratingMin = Number($("#rmin").value); prefs.excludeUnrated = $("#unrated").checked; }
        apply();
      } });
    const setRange = (src, val) => {
      const d = RATINGS.find(r => r.k === src) || { max: 5 };
      const r = $("#rmin");
      r.min = 0; r.max = d.max; r.step = d.max === 100 ? 5 : d.max === 10 ? 0.5 : 0.25;
      r.value = val;
      const out = () => { $("#rout").textContent = Number(r.value) === 0 ? "—" : (d.max === 100 ? `${r.value}${d.suffix || ""}` : String(r.value).replace(".", ",")); };
      r.oninput = out; out();
    };
    setRange(prefs.ratingSrc, prefs.ratingMin);
    wireOpts(false);
    $("#sheetBody").querySelectorAll('.chip[data-name="src"]').forEach(b => b.addEventListener("click", () => setRange(b.dataset.k, 0)));
  } else if (action === "sort") {
    openSheet("Trier par", `<div class="opt-group">${optButtons("sort", SORTS, prefs.sort, false)}</div>`, { footer: false });
    $("#sheetBody").querySelectorAll(".chip").forEach(b => b.addEventListener("click", () => {
      prefs.sort = b.dataset.k; $("#sheet").close(); apply();
    }));
  }
}

/* ------------------------------------------------------------------ choix du cinéma */

function openCinemaSheet() {
  openSheet("Cinéma", `<input class="search" id="cinSearch" type="search" placeholder="Rechercher un cinéma ou une ville" autocomplete="off"><div id="cinList"></div>
    <p class="hint">★ = favori (affiché en premier). Heure exacte de début du film disponible pour les cinémas UGC.</p>`, { footer: false });
  const draw = () => {
    const q = norm($("#cinSearch").value);
    const match = c => !q || norm(`${c.name} ${c.city} ${c.chain}`).includes(q);
    const favs = index.cinemas.filter(c => prefs.favorites.includes(c.id) && match(c));
    const rest = index.cinemas.filter(c => !prefs.favorites.includes(c.id) && match(c))
      .sort((a, b) => a.city.localeCompare(b.city, "fr") || a.name.localeCompare(b.name, "fr"));
    const item = c => `<div class="cin-item${c.id === prefs.cinema ? " sel" : ""}" data-id="${c.id}">
      <span class="nm">${esc(c.name)}<small>${esc(c.city)} · ${esc(c.chain)}${c.days.length ? "" : " · aucune séance"}</small></span>
      <button type="button" class="star${prefs.favorites.includes(c.id) ? " on" : ""}" data-star="${c.id}" aria-label="Favori">★</button></div>`;
    $("#cinList").innerHTML = (favs.length ? `<div class="opt-group"><h4>Favoris</h4>${favs.map(item).join("")}</div>` : "") +
      `<div class="opt-group">${favs.length ? "<h4>Tous</h4>" : ""}${rest.map(item).join("")}</div>`;
    $("#cinList").querySelectorAll(".cin-item").forEach(el => el.addEventListener("click", e => {
      if (e.target.closest("[data-star]")) return;
      prefs.cinema = el.dataset.id; savePrefs();
      $("#sheet").close(); renderHeader(); render();
    }));
    $("#cinList").querySelectorAll("[data-star]").forEach(b => b.addEventListener("click", () => {
      const id = b.dataset.star;
      prefs.favorites = prefs.favorites.includes(id) ? prefs.favorites.filter(x => x !== id) : [...prefs.favorites, id];
      savePrefs(); draw();
    }));
  };
  $("#cinSearch").addEventListener("input", draw);
  draw();
}

init();
