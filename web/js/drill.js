// Drill: deals you decisions from the solver's solutions, scores every answer by the EV it loses
// against the best play, and keeps track of where you lose the most.
//
// Sources:
//   Preflop     every decision in a Preflop solver chart: opens, facing an open, squeeze spots,
//               facing 3-bets and 4-bets, from any seat.
//   Flops       flop decisions from the solved library in data/.
//   Your solve  whole hands in the spot solved on pt-server, flop to river. The other player
//               holds a real hand and plays the solver's strategy for it, or a player type
//               (calling station, nit, ...) while you're scored against the best exploit; turn
//               and river cards are dealt at random.
//   Your hands  the decisions you got wrong in the hands you imported (the Hands tab): preflop
//               from the chart they were graded with, after the flop from the solver's node
//               saved with the hand's analysis. With your hand or another one in the same spot.
//
// Stats, recent decisions, a log for the leak report and the mistakes to review are kept in
// localStorage. Mistakes come back on a spaced-repetition schedule (review.js): Review mistakes
// deals the ones that are due, and New hands mixes one in every few hands.

import { cardsHtml, handClass, expandClass, splitCards } from "./cards.js";
import { renderGrid } from "./grid.js";
import { loadIndex, loadSolution, hasFlop, nodeHands, actionText, actionColor, actionLabel, classSummary, rangeFrequencies } from "./data.js";
import { flopShares, shuffleSuits } from "./flops.js";
import { spotGroups, shortName, shareText } from "./spotlist.js";
import { turnSpot, solveSubgame, subgameNode } from "./subgame.js";
import { renderNodeView, modeTabsHtml, wireModeTabs } from "./nodeview.js";
import * as pf from "./pfpack.js";
import { showdown } from "./handeval.js";
import * as types from "./profiles.js";
import { PF_CATS, GRADES, grade, hasSituation, leakKey as situationKey, archive } from "./progress.js";
import { loadRows as loadHandRows, drillPool } from "./handdata.js";
import * as R from "./review.js";
import * as CV from "./coachview.js";
import { postflopFacts, cardChange } from "./coach.js";

const STORE = "pokertrainer.drill.v1";
const SETTINGS = "pokertrainer.drill.settings.v1";
const PTYPE_PREFS = "pokertrainer.ptype.v1"; // shared with the Postflop solver tab
const LOG_MAX = 10000; // older decisions are folded into daily totals for the Progress tab
const RECENT_MAX = 30;
const MISTAKES_PER_SOURCE = 200;
const MIX_EVERY = 4; // with "Mix in due reviews", at most one review every this many hands

const SOURCES = [["preflop", "Preflop"], ["flops", "Flops"], ["live", "Your solve"], ["hands", "Your hands"]];
const STREETS = ["flop", "turn", "river"];
const CARD_RANKS = "23456789TJQKA";
const CARD_SUITS = "cdhs"; // pt-server's card ids are 4 * rank + suit, clubs first
const ALL_CARDS = [...CARD_RANKS].flatMap((r) => [...CARD_SUITS].map((s) => r + s));

const settings = {
  source: "preflop",
  mode: "new", // or "review"
  mix: true, // mix due reviews into new hands
  preflop: { pack: null, cats: PF_CATS.map(([id]) => id), seat: "any", hands: "close", line: null },
  flops: { spots: null, seat: "both", depth: "first", streets: "flop" },
  // opponent: "gto", "exploit" (the solve with locks, whatever it locks) or a player type's id.
  live: { seat: "both", streets: [...STREETS], opponent: "gto", only: null },
  // streets: "both", "pre" or "post"; deal: "mix" (yours and others in the spot) or "mine".
  hands: { streets: "both", deal: "mix", leak: null, only: null, keys: null, label: null },
};

const ui = {
  root: null,
  hooks: {},
  index: { spots: [] },
  packs: [],
  pfServer: null, // the server's preflop status, or null without a server
  side: "recent",
  ready: false,
  pending: null,
  dealing: 0, // bumped by every deal, so a slow one that was overtaken is dropped
  busy: 0, // the deal still in flight, for the "Dealing…" hint
  rangeOpen: true,
  coachOpen: true,
  rangeView: { mode: "strategy", focus: null, pinned: true },
  watching: false, // polling a solve started from here
  early: false, // Review mistakes deals mistakes that aren't due yet (asked for when none are)
  sinceReview: 0, // new hands dealt since a review was mixed in
  lastReview: null, // the last mistake dealt, so it isn't dealt twice in a row
};
let data = loadStore();
let session = newSession();
let current = null; // the question or hand summary on the table

// ---- Small helpers -----------------------------------------------------------------------

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const num = (x) => String(Math.round(x * 100) / 100);
const bb = (x) => `${num(x)}bb`;
const pct = (x, d = 0) => `${(x * 100).toFixed(d)}%`;
const cap = (s) => s[0].toUpperCase() + s.slice(1);
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const sameList = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const cardId = (c) => 4 * CARD_RANKS.indexOf(c[0]) + CARD_SUITS.indexOf(c[1]);
const overlaps = (a, b) => splitCards(a).some((c) => b.includes(c));
const streetOf = (board) => STREETS[Math.min(2, splitCards(board).length - 3)];

function pickWeighted(items, weight) {
  const total = items.reduce((s, x) => s + weight(x), 0);
  let r = Math.random() * total;
  for (const x of items) {
    r -= weight(x);
    if (r <= 0) return x;
  }
  return items[items.length - 1];
}

/** An action index drawn from a mix of frequencies. */
function sampleIndex(freq) {
  const total = freq.reduce((a, b) => a + b, 0);
  let r = Math.random() * total;
  for (let i = 0; i < freq.length; i++) {
    r -= freq[i];
    if (r <= 0 && freq[i] > 0) return i;
  }
  return freq.findLastIndex((f) => f > 0);
}

async function api(path, body) {
  const res = await fetch(`api/${path}`, body === undefined ? {} : {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  let out;
  try {
    out = await res.json();
  } catch {
    throw new Error(res.status === 404 ? "no-server" : `HTTP ${res.status}`);
  }
  if (!res.ok) throw new Error(out.error || `HTTP ${res.status}`);
  return out;
}

// ---- Stored stats ------------------------------------------------------------------------

function emptyStore() {
  return { totals: {}, log: [], daily: {}, recent: [], mistakes: [], learned: {} };
}

function loadStore() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE) || "null");
    if (saved) return { ...emptyStore(), ...saved };
  } catch {}
  return migrate();
}

/** The old Postflop trainer's stats and mistakes carry over to the Flops source. */
function migrate() {
  const out = emptyStore();
  try {
    const old = JSON.parse(localStorage.getItem("pokertrainer.stats.v1") || "null");
    if (old?.hands) out.totals.flops = { n: old.hands, correct: old.correct || 0, loss: old.evLossBb || 0, lossPct: old.evLossPotPct || 0 };
    for (const m of old?.mistakes || []) {
      out.mistakes.push({ id: `flops|${m.spot}|${m.flop}|${m.path.join("/")}|${m.combo}`, src: "flops", spot: m.spot, flop: m.flop, path: m.path, combo: m.combo });
    }
  } catch {}
  return out;
}

function saveStore() {
  try {
    localStorage.setItem(STORE, JSON.stringify(data));
  } catch {
    // Private mode or blocked storage: stats just last for this visit.
  }
}

function newSession() {
  return { n: 0, correct: 0, loss: 0, lossPct: 0, counts: {}, decisions: [] };
}

function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem(SETTINGS) || "null");
    if (!s) return;
    if (SOURCES.some(([id]) => id === s.source)) settings.source = s.source;
    if (typeof s.mix === "boolean") settings.mix = s.mix;
    Object.assign(settings.preflop, s.preflop || {}, { line: null });
    Object.assign(settings.flops, s.flops || {});
    const { solution, ...live } = s.live || {};
    Object.assign(settings.live, live, { only: null });
    Object.assign(settings.hands, s.hands || {}, { only: null, keys: null, label: null });
    // Saved before player types: "exploit" meant playing against your locks.
    if (!live.opponent && solution === "exploit") settings.live.opponent = "exploit";
  } catch {}
}

function saveSettings() {
  try {
    const { line, ...preflop } = settings.preflop;
    const { only, ...live } = settings.live;
    const { only: one, keys, label, ...hands } = settings.hands;
    localStorage.setItem(SETTINGS, JSON.stringify({ source: settings.source, mix: settings.mix, preflop, flops: settings.flops, live, hands }));
  } catch {}
}

function record(q, choice, lossBb, g) {
  const lossPct = q.pot > 0 ? (lossBb / q.pot) * 100 : 0;
  data.totals[q.src] ??= { n: 0, correct: 0, loss: 0, lossPct: 0 };
  for (const t of [data.totals[q.src], session]) {
    t.n += 1;
    if (g.cls === "good") t.correct += 1;
    t.loss += lossBb;
    t.lossPct += lossPct;
  }
  session.counts[g.label] = (session.counts[g.label] || 0) + 1;
  const entry = {
    src: q.src, title: q.title, combo: q.combo, board: q.board || "", chose: q.actions[choice].text,
    best: q.actions[q.bestIndex].text, loss: +lossBb.toFixed(3), lossPct: +lossPct.toFixed(2), grade: g.label, cls: g.cls,
  };
  session.decisions.push({ ...entry, leak: q.leak });
  data.recent.unshift(entry);
  data.recent = data.recent.slice(0, RECENT_MAX);
  data.log.push({
    t: Date.now(), src: q.src, ...q.leak, loss: entry.loss, lp: entry.lossPct, ok: g.cls === "good" ? 1 : 0, g: GRADES.indexOf(g.label),
    ...(q.spotName ? { spot: q.spotName } : {}), ...(q.hero ? { pos: q.hero } : {}), ...(q.review ? { rv: 1 } : {}),
  });
  data.log = archive(data.log, (data.daily ??= {}), LOG_MAX);
  if (q.key) {
    const now = Date.now();
    const saved = data.mistakes.find((m) => m.id === q.key.id);
    if (q.review && saved) {
      const step = R.answer(saved, g.cls === "good", now);
      if (step === "learned") {
        forget(saved.id);
        data.learned = { ...data.learned, [q.src]: (data.learned?.[q.src] || 0) + 1 };
      }
      q.schedule = { step, due: saved.due, box: saved.box };
    } else if (!q.review && g.cls !== "good") {
      forget(q.key.id);
      const m = R.fresh(q.key, now);
      data.mistakes.unshift(m);
      q.schedule = { step: "saved", due: m.due, box: 0 };
      const mine = data.mistakes.filter((m) => m.src === q.src);
      if (mine.length > MISTAKES_PER_SOURCE) {
        const drop = new Set(mine.slice(MISTAKES_PER_SOURCE).map((m) => m.id));
        data.mistakes = data.mistakes.filter((m) => !drop.has(m.id));
      }
    }
  }
  saveStore();
}

function forget(id) {
  data.mistakes = data.mistakes.filter((m) => m.id !== id);
}

/**
 * Records a decision made in another tab (the Play tab), in the same store as the Drill's: the
 * log entry the Progress tab reads (progress.js), and when it was a mistake, `key` (the Drill's
 * key of the same decision, whose `src` is the source that can deal it again) goes into Review
 * mistakes. Returns the review schedule ({step: "saved", due, box}) or null.
 */
export function recordDecision(entry, key = null, correct = true) {
  data.log.push(entry);
  data.log = archive(data.log, (data.daily ??= {}), LOG_MAX);
  let schedule = null;
  if (key && !correct) {
    forget(key.id);
    const m = R.fresh(key, entry.t || Date.now());
    data.mistakes.unshift(m);
    schedule = { step: "saved", due: m.due, box: 0 };
    const mine = data.mistakes.filter((x) => x.src === key.src);
    if (mine.length > MISTAKES_PER_SOURCE) {
      const drop = new Set(mine.slice(MISTAKES_PER_SOURCE).map((x) => x.id));
      data.mistakes = data.mistakes.filter((x) => !drop.has(x.id));
    }
  }
  saveStore();
  if (ui.ready) {
    renderSide();
    renderMistakeCount();
  }
  return schedule;
}

// ---- Entry points ------------------------------------------------------------------------

export async function initDrill(root, hooks = {}) {
  ui.root = root;
  ui.hooks = hooks;
  const [index, pfIndex, pfServer] = await Promise.all([
    loadIndex().catch(() => ({ spots: [] })),
    fetch("data/preflop/index.json").then((r) => (r.ok ? r.json() : { packs: [] })).catch(() => ({ packs: [] })),
    api("preflop/status").catch(() => null),
  ]);
  ui.index = index;
  ui.packs = pfIndex.packs || [];
  ui.pfServer = pfServer;
  loadSettings();
  if (!packOptions().some((p) => p.id === settings.preflop.pack)) settings.preflop.pack = packOptions()[0]?.id || null;

  root.innerHTML = `
    <div class="trainer drill">
      <aside class="panel controls">
        <div class="tabs" id="dr-source">${SOURCES.map(([id, name]) => `<button data-src="${id}">${name}</button>`).join("")}</div>
        <div class="tabs" id="dr-mode">
          <button data-mode="new">New hands</button>
          <button data-mode="review">Review mistakes <span id="dr-mcount"></span></button>
        </div>
        <label class="check dr-mix" id="dr-mixwrap" title="Mistakes come back when they're due: 10 minutes after you make them, then after 1, 3, 7, 16 and 35 days">
          <input type="checkbox" id="dr-mix"> Mix in due reviews</label>
        <div id="dr-settings"></div>
        <div id="dr-stats"></div>
      </aside>
      <section class="panel table" id="dr-table"><p class="hint">Dealing…</p></section>
      <aside class="panel detail" id="dr-side">
        <div class="tabs" id="dr-sidetabs"><button data-side="recent">Recent</button><button data-side="leaks">Leaks</button></div>
        <div id="dr-sidebody"></div>
      </aside>
    </div>`;

  root.querySelector("#dr-source").onclick = (e) => {
    const src = e.target.closest("button")?.dataset.src;
    if (!src || src === settings.source) return;
    settings.source = src;
    saveSettings();
    refresh();
  };
  root.querySelector("#dr-mode").onclick = (e) => {
    const mode = e.target.closest("button")?.dataset.mode;
    if (!mode) return;
    settings.mode = mode;
    refresh();
  };
  root.querySelector("#dr-mix").onchange = (e) => {
    settings.mix = e.target.checked;
    ui.sinceReview = 0;
    saveSettings();
  };
  root.querySelector("#dr-sidetabs").onclick = (e) => {
    const side = e.target.closest("button")?.dataset.side;
    if (!side) return;
    ui.side = side;
    renderSide();
  };
  document.addEventListener("keydown", onKey);

  ui.ready = true;
  if (ui.pending) {
    applySpec(ui.pending);
    ui.pending = null;
  }
  await refresh();
}

/**
 * When the tab is shown again: the Solver tab may have changed the solve or the player type. A hand
 * from a solve that's gone is dealt again; otherwise only the settings are brought up to date.
 */
export async function refreshDrill() {
  if (!ui.ready) return;
  if (settings.source === "hands") {
    // New hands may have been imported or analyzed in the Hands tab.
    if ((await loadHandRows().catch(() => null)) !== handsCache.rows) refresh();
    return;
  }
  if (settings.source !== "live") return;
  const status = await api("status").catch(() => null);
  const plan = status?.solutions && (status.solutions.gto || status.solutions.exploit) ? opponentPlan(status) : null;
  const key = plan?.ready ? solveKey(status, plan.solution) : null;
  if (key && key === live.key && current) return renderSettings();
  refresh();
}

/**
 * Drills one spot from another tab:
 *   {preflop: {pack, history}}       one decision of a preflop chart
 *   {live: {only, solution}}         the solve on pt-server: whole hands, or `only` one decision
 *                                    ({history, labels})
 *   {leak: id}                       one situation of the leak report, e.g. "pre|vsopen|5"
 *   {hands: {leak, only, keys, label}} your imported hands: one situation, `only` one decision
 *                                    (an id from handdata.js drillPool), or `keys` only these hands
 *                                    (a session from the Bankroll tab, named by `label`)
 *   {review: source}                 Review mistakes of a source ("preflop", "flops", "live", "hands")
 */
export function openDrill(spec) {
  if (!ui.ready) {
    ui.pending = spec;
    return;
  }
  applySpec(spec);
  refresh();
}

function applySpec(spec) {
  settings.mode = "new";
  if (spec.leak) {
    leakSettings(spec.leak);
  } else if (spec.preflop) {
    settings.source = "preflop";
    settings.preflop.pack = spec.preflop.pack;
    settings.preflop.line = spec.preflop.history;
  } else if (spec.live) {
    settings.source = "live";
    settings.live.only = spec.live.only || null;
    if (spec.live.solution) settings.live.opponent = spec.live.solution === "exploit" ? "exploit" : "gto";
    if (spec.live.opponent && types.profileById(spec.live.opponent)) settings.live.opponent = spec.live.opponent;
  } else if (spec.hands) {
    settings.source = "hands";
    settings.hands.leak = spec.hands.leak || null;
    settings.hands.only = spec.hands.only || null;
    settings.hands.keys = spec.hands.keys?.length ? [...spec.hands.keys] : null;
    settings.hands.label = settings.hands.keys ? spec.hands.label || "these hands" : null;
    if (spec.hands.leak || settings.hands.keys) settings.hands.streets = "both";
  } else if (spec.review && SOURCES.some(([id]) => id === spec.review)) {
    settings.source = spec.review;
    settings.mode = "review";
  }
  saveSettings();
}

async function refresh() {
  ++ui.dealing;
  current = null;
  ui.early = false;
  waiting(true);
  if (settings.source === "preflop") ui.pfServer = await api("preflop/status").catch(() => null);
  renderTabs();
  await renderSettings();
  renderStats();
  renderSide();
  await deal();
}

function renderTabs() {
  const root = ui.root;
  root.querySelectorAll("#dr-source button").forEach((b) => b.classList.toggle("active", b.dataset.src === settings.source));
  root.querySelectorAll("#dr-mode button").forEach((b) => b.classList.toggle("active", b.dataset.mode === settings.mode));
  root.querySelector("#dr-mixwrap").hidden = settings.mode !== "new";
  root.querySelector("#dr-mix").checked = settings.mix;
  root.querySelectorAll("#dr-sidetabs button").forEach((b) => b.classList.toggle("active", b.dataset.side === ui.side));
}

function onKey(e) {
  const root = ui.root;
  if (!root?.isConnected || root.hidden || !current) return;
  if (["INPUT", "SELECT", "TEXTAREA"].includes(e.target.tagName) || e.ctrlKey || e.metaKey || e.altKey) return;
  if (current.answered || current.summary) {
    if (e.key === " " || e.key === "Enter") {
      e.preventDefault();
      root.querySelector("#dr-next")?.click();
    }
  } else if (/^[1-9]$/.test(e.key)) {
    const i = +e.key - 1;
    if (i < current.actions.length) answer(i);
  }
}

// ---- Settings panel ----------------------------------------------------------------------

function packOptions() {
  const out = ui.packs.map((p) => ({ id: p.id, name: p.name, description: p.description }));
  if (ui.pfServer?.has_solution) out.push({ id: "server", name: "Your last preflop solve", description: "The last solve on pt-server." });
  return out;
}

async function renderSettings() {
  const el = ui.root.querySelector("#dr-settings");
  if (settings.source === "preflop") return renderPreflopSettings(el);
  if (settings.source === "flops") return renderFlopSettings(el);
  if (settings.source === "hands") return renderHandsSettings(el);
  return renderLiveSettings(el);
}

function renderPreflopSettings(el) {
  const s = settings.preflop;
  const packs = packOptions();
  if (!packs.length) {
    el.innerHTML = `<p class="hint">No preflop charts found in <code>data/preflop/</code>.</p>`;
    return;
  }
  const meta = packs.find((p) => p.id === s.pack);
  el.innerHTML = `
    <label>Chart <select id="dr-pack">${packs.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join("")}</select></label>
    <p class="meta">${esc(meta?.description || "")}</p>
    ${s.line ? `<div class="onlyspot"><span>Only this spot: <b id="dr-linename">…</b></span><button class="x" id="dr-unline" title="Drill every spot">×</button></div>` : `
      <fieldset id="dr-cats"><legend>Situations</legend>
        ${PF_CATS.map(([id, name]) => `<label class="check"><input type="checkbox" value="${id}" ${s.cats.includes(id) ? "checked" : ""}> ${name}</label>`).join("")}
      </fieldset>
      <label>Your seat <select id="dr-seat"><option value="any">Any seat</option>${pf.SEATS.map((x) => `<option>${x}</option>`).join("")}</select></label>`}
    <label>Hands <select id="dr-hands">
      <option value="close">Close decisions</option>
      <option value="all">Every hand, as often as it's dealt</option>
    </select></label>
    <p class="hint">${s.hands === "close"
      ? "Close decisions are hands at the edges of the range and hands the solver mixes with. Clear folds and clear raises are skipped."
      : "Every hand that gets here, so most of them are easy."}</p>`;
  const $ = (id) => el.querySelector(id);
  $("#dr-pack").value = s.pack;
  $("#dr-pack").onchange = (e) => {
    s.pack = e.target.value;
    s.line = null;
    saveSettings();
    refresh();
  };
  $("#dr-hands").value = s.hands;
  $("#dr-hands").onchange = (e) => {
    s.hands = e.target.value;
    saveSettings();
    renderPreflopSettings(el);
    deal();
  };
  if (s.line) {
    $("#dr-unline").onclick = () => {
      s.line = null;
      renderPreflopSettings(el);
      deal();
    };
    loadPack(s.pack).then(({ spots }) => {
      const spot = spots.find((x) => sameList(x.history, s.line));
      const name = el.querySelector("#dr-linename");
      if (name) name.textContent = spot ? spotName(spot) : "not in this chart";
    }).catch(() => {});
    return;
  }
  $("#dr-cats").onchange = (e) => {
    s.cats = [...el.querySelectorAll("#dr-cats input:checked")].map((x) => x.value);
    saveSettings();
    deal();
  };
  $("#dr-seat").value = s.seat;
  $("#dr-seat").onchange = (e) => {
    s.seat = e.target.value;
    saveSettings();
    deal();
  };
}

function renderFlopSettings(el) {
  const s = settings.flops;
  const spots = ui.index.spots.filter((x) => x.flops.length);
  if (!spots.length) {
    el.innerHTML = `<p class="hint">No solved flops yet. Run <code>python3 scripts/build_library.py</code>.</p>`;
    return;
  }
  const chosen = new Set(s.spots || spots.map((x) => x.id));
  el.innerHTML = `
    <fieldset id="dr-spots"><legend>Spots <small>(as often as they come up)</small></legend>
      ${spotGroups(spots).map(([label, list]) => `<div class="dr-group"><b>${label}</b>
        ${list.map((x) => `<label class="check"><input type="checkbox" value="${x.id}" ${chosen.has(x.id) ? "checked" : ""}> ${esc(shortName(x))}${x.share ? ` <small>${shareText(x.share)}</small>` : ""}</label>`).join("")}</div>`).join("")}
    </fieldset>
    <label>Your seat <select id="dr-fseat">
      <option value="both">Either player</option><option value="oop">Out of position</option><option value="ip">In position</option>
    </select></label>
    <label>Street <select id="dr-streets">
      <option value="flop">Flop</option>
      <option value="turn">Turn</option>
      <option value="river">River</option>
      <option value="all">Any street</option>
    </select></label>
    <label>Decisions <select id="dr-depth">
      <option value="first">First decision on the street</option>
      <option value="facing">Facing a bet or raise</option>
      <option value="all">Any decision</option>
    </select></label>
    <p class="hint">${spots.reduce((n, x) => n + x.flops.length, 0)} solved flops. Spots come up as often as they do at the table, and
      each flop as often as the flops it stands for, in random suits. ${s.streets === "flop"
        ? "Turn and river decisions come from the same flops: the solver server plays the line to the turn and solves the rest in well under a second."
        : "The turn and river need the solver server: it solves the rest of the hand from the ranges the flop line leaves, in well under a second, on the turn card dealt."}</p>`;
  el.querySelector("#dr-spots").onchange = () => {
    s.spots = [...el.querySelectorAll("#dr-spots input:checked")].map((x) => x.value);
    saveSettings();
    deal();
  };
  for (const [id, key] of [["#dr-fseat", "seat"], ["#dr-depth", "depth"], ["#dr-streets", "streets"]]) {
    const sel = el.querySelector(id);
    sel.value = s[key];
    sel.onchange = () => {
      s[key] = sel.value;
      saveSettings();
      deal();
    };
  }
}

const other = (p) => (p === "oop" ? "ip" : "oop");

function loadTypePrefs() {
  try {
    return { player: "oop", id: null, strength: 1, ...JSON.parse(localStorage.getItem(PTYPE_PREFS) || "{}") };
  } catch {
    return { player: "oop", id: null, strength: 1 };
  }
}

function saveTypePrefs(change) {
  try {
    localStorage.setItem(PTYPE_PREFS, JSON.stringify({ ...loadTypePrefs(), ...change }));
  } catch {}
}

/**
 * What playing against the chosen opponent takes: the solution to deal from, the player type
 * the other player plays in it, and whether that solve is there yet. For a player type you play
 * one seat (`hero`) and the type the other (`villain`).
 */
function opponentPlan(status) {
  const s = settings.live;
  const sols = status.solutions || {};
  const typed = sols.exploit?.profile || null;
  const opp = s.opponent || "gto";
  if (opp === "gto" || opp === "exploit") {
    // Falls back to whichever solve there is.
    const solution = sols[opp] ? opp : sols.gto ? "gto" : "exploit";
    if (solution === "exploit" && typed) {
      // The solve with locks is against a player type: the same as picking that type.
      const want = types.profileById(typed.id) || { id: typed.id, name: typed.name, rules: types.rulesFromList(typed.rules) };
      return { ready: true, solution, typed, want, hero: other(typed.player), villain: typed.player, strength: typed.strength };
    }
    return { ready: true, solution, typed: null };
  }
  const want = types.profileById(opp)
    || (typed?.id === opp ? { id: typed.id, name: typed.name, rules: types.rulesFromList(typed.rules) } : null);
  if (!want) {
    s.opponent = "gto";
    return opponentPlan(status);
  }
  const hero = s.seat === "oop" || s.seat === "ip" ? s.seat : typed?.id === opp ? other(typed.player) : "ip";
  const strength = s.strength ?? 1;
  const ready = !!sols.exploit && typed?.id === opp && typed.player === other(hero) && Math.abs(typed.strength - strength) < 0.01;
  return { ready, solution: "exploit", typed: ready ? typed : null, want, hero, villain: other(hero), strength };
}

/** "Setting up BB as a calling station: 40%" or "Solving against a calling station: iteration 12, …". */
function solveProgressText(status) {
  const p = status.profile;
  const who = p ? `${esc(status.spot?.[p.player] || p.player)} as ${esc(types.typeNoun(p))}` : "the locks";
  if (status.phase === "profile") return `Setting up ${who}: ${pct(status.phase_progress || 0)}`;
  const acc = status.exploitability_pct == null ? "" : `, accuracy ${status.exploitability_pct.toFixed(2)}% of the pot (target ${status.target_pct}%)`;
  const against = status.kind === "exploit" ? (p ? ` against ${esc(types.typeNoun(p))}` : " with your locks") : "";
  return `Solving${against}: iteration ${status.iteration}${acc}`;
}

async function renderLiveSettings(el) {
  const s = settings.live;
  el.innerHTML = `<p class="hint">Checking the solver server…</p>`;
  const status = await api("status").catch(() => null);
  if (settings.source !== "live") return;
  if (!status) {
    el.innerHTML = `<p class="hint">Drilling your own solves needs the local server. From the repo:</p>
      <pre><code>cd solver
cargo run --release --bin pt-server</code></pre>
      <p class="hint">Then open <a href="http://127.0.0.1:8080">http://127.0.0.1:8080</a>, solve a spot in the Postflop solver tab and come back.</p>`;
    return;
  }
  const sols = status.solutions || {};
  const solving = status.state === "solving";
  if (!sols.gto && !sols.exploit) {
    el.innerHTML = `<p class="hint">${solving ? "A solve is running. Come back when it's done." : "Solve a spot in the Postflop solver tab first, then drill it here."}</p>`;
    if (solving) watchSolve();
    return;
  }
  const spot = status.spot;
  const plan = opponentPlan(status);
  const typed = sols.exploit?.profile || null;
  if (plan.want && s.opponent === "exploit") {
    // Came from the solve against a player type: pick that type, so seat and strength changes work.
    Object.assign(s, { opponent: plan.want.id, strength: plan.strength, seat: plan.hero });
    saveSettings();
  }
  const lockedBy = [...new Set((status.locks || []).map((l) => l.player))];
  const known = new Set(types.PROFILES.map((p) => p.id));
  const typeMode = !!plan.want;
  const locks = status.locks?.length || 0;
  let typeBlock = "";
  if (typeMode) {
    const noun = esc(types.typeNoun(plan.want));
    const villain = esc(spot[plan.villain]);
    let state;
    if (plan.ready) {
      state = `<p class="hint">${villain} plays like ${noun} at every decision, and you're scored against the best way to exploit them.</p>`;
    } else if (solving) {
      state = `<p class="meta" id="dr-solving">${solveProgressText(status)}</p>`;
      watchSolve();
    } else {
      state = `<div class="typesolve">
        <p class="hint">First the solver works out how ${villain} plays as ${noun} and the best way to exploit that. It's usually quicker than the GTO solve${
          sols.exploit ? " and replaces the solve with locks you have now" : ""}${locks ? `, and keeps your ${locks === 1 ? "saved lock" : `${locks} saved locks`}` : ""}.</p>
        <button class="primary" id="dr-typesolve">Solve against ${noun}</button>
        <p class="error" id="dr-typeerr"></p>
      </div>`;
    }
    typeBlock = `
      <label>Strength <select id="dr-strength">${types.STRENGTHS.map(([v, t]) => `<option value="${v}">${t}</option>`).join("")}</select></label>
      ${plan.want.blurb ? `<p class="meta">${esc(plan.want.blurb)}</p>` : ""}
      ${state}`;
  } else if (plan.solution === "exploit") {
    typeBlock = `<p class="hint">${lockedBy.length === 1 ? `${esc(spot[lockedBy[0]])} plays your locks` : "The locked player plays your locks"}, and you're scored against the best exploit.</p>`;
  }
  el.innerHTML = `
    <p class="meta"><b>${esc(spot.oop)}</b> (out of position) vs <b>${esc(spot.ip)}</b> on ${cardsHtml(status.board, "tiny")}<br>
      Pot ${bb(spot.pot_bb)}, ${bb(spot.stack_bb)} behind</p>
    <label>Play against <select id="dr-opp">
      <option value="gto">GTO</option>
      ${sols.exploit && !typed ? `<option value="exploit">Your locks (exploit solve)</option>` : ""}
      <optgroup label="Player types">${types.PROFILES.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join("")}${
        typed && !known.has(typed.id) ? `<option value="${esc(typed.id)}">${esc(typed.name)}</option>` : ""}</optgroup>
    </select></label>
    ${typeBlock}
    ${s.only ? `<div class="onlyspot"><span>Only this decision: <b>${esc(s.only.labels.length ? s.only.labels.join(" › ") : "the first one")}</b></span>
      <button class="x" id="dr-unonly" title="Play whole hands">×</button></div>` : `
      <label>${typeMode ? "You play" : "Your seat"} <select id="dr-lseat">
        ${typeMode ? "" : `<option value="both">Either player</option>`}<option value="oop">${esc(spot.oop)} (out of position)</option><option value="ip">${esc(spot.ip)} (in position)</option>
      </select></label>
      <fieldset id="dr-streets"><legend>You decide on</legend>
        ${STREETS.filter((st) => STREETS.indexOf(st) >= STREETS.indexOf(streetOf(status.board)))
          .map((st) => `<label class="check"><input type="checkbox" value="${st}" ${s.streets.includes(st) ? "checked" : ""}> The ${st}</label>`).join("")}
      </fieldset>
      <p class="hint">The other player gets a real hand and plays ${typeMode ? "the player type" : "the solver's strategy"} for it. On streets you leave out, the solver plays your hand for you.</p>`}`;

  const opp = el.querySelector("#dr-opp");
  opp.value = typed && (s.opponent === "exploit" || s.opponent === typed.id) && plan.solution === "exploit" ? typed.id : plan.want ? plan.want.id : plan.solution;
  opp.onchange = () => {
    s.opponent = opp.value;
    if (typed && opp.value === typed.id) {
      s.strength = typed.strength;
      s.seat = other(typed.player);
    } else if (types.profileById(opp.value)) {
      if (s.seat === "both") s.seat = "ip";
      s.strength = loadTypePrefs().id === opp.value ? loadTypePrefs().strength : 1;
    } else if (opp.value === "exploit" && lockedBy.length === 1) {
      s.seat = other(lockedBy[0]);
    }
    saveSettings();
    renderLiveSettings(el);
    deal();
  };
  const strength = el.querySelector("#dr-strength");
  if (strength) {
    strength.value = String(plan.strength);
    strength.onchange = () => {
      s.strength = +strength.value;
      saveSettings();
      renderLiveSettings(el);
      deal();
    };
  }
  el.querySelector("#dr-typesolve")?.addEventListener("click", (e) => solveAgainstType(e.target, plan, status));
  if (s.only) {
    el.querySelector("#dr-unonly").onclick = () => {
      s.only = null;
      renderLiveSettings(el);
      deal();
    };
    return;
  }
  const seat = el.querySelector("#dr-lseat");
  seat.value = typeMode ? plan.hero : s.seat;
  seat.onchange = () => {
    s.seat = seat.value;
    saveSettings();
    if (typeMode) renderLiveSettings(el);
    deal();
  };
  el.querySelector("#dr-streets").onchange = () => {
    s.streets = [...el.querySelectorAll("#dr-streets input:checked")].map((x) => x.value);
    saveSettings();
    deal();
  };
}

/** Sets the player type on the other seat and solves for the exploit, then deals. */
async function solveAgainstType(btn, plan, status) {
  btn.disabled = true;
  const err = ui.root.querySelector("#dr-typeerr");
  try {
    await api("profile", types.profileRequest(plan.want, plan.villain, plan.strength));
    await api("solve", { spot: status.spot, board: status.board, accuracy: status.target_pct || 0.5, max_iters: status.max_iters || 1000, locks: true });
  } catch (e) {
    btn.disabled = false;
    if (err) err.textContent = e.message;
    return;
  }
  saveTypePrefs({ player: plan.villain, id: plan.want.id, strength: plan.strength });
  refresh();
}

/** While a solve runs, shows its progress and deals once it's done. */
function watchSolve() {
  if (ui.watching) return;
  ui.watching = true;
  const tick = async () => {
    const st = settings.source === "live" ? await api("status").catch(() => null) : null;
    if (!st || st.state !== "solving") {
      ui.watching = false;
      if (st && settings.source === "live") refresh();
      return;
    }
    const text = solveProgressText(st);
    const line = ui.root.querySelector("#dr-solving");
    if (line) line.innerHTML = text;
    if (!current) ui.root.querySelector("#dr-table").innerHTML = `<p class="hint">${text}</p>`;
    setTimeout(tick, 1000);
  };
  setTimeout(tick, 1000);
}

// ---- Dealing -----------------------------------------------------------------------------

/** Dims the table while the next hand is dealt, so the old one can't be answered. */
function waiting(on) {
  ui.root.querySelector("#dr-table").classList.toggle("waiting", on);
}

/** Shows "Dealing…" if a deal takes a moment, e.g. while the server answers. */
function dealingHint(ticket) {
  ui.busy = ticket;
  waiting(true);
  setTimeout(() => {
    if (ticket !== ui.dealing || ui.busy !== ticket) return;
    waiting(false);
    ui.root.querySelector("#dr-table").innerHTML = `<p class="hint">Dealing…</p>`;
  }, 250);
}

async function deal() {
  const ticket = ++ui.dealing;
  const table = ui.root.querySelector("#dr-table");
  current = null;
  dealingHint(ticket);
  let q;
  try {
    q = settings.mode === "review" ? await dealReview() : (await dealMixedReview()) || (await dealNew());
  } catch (e) {
    q = { message: `Couldn't deal a hand: ${e.message === "no-server" ? "the solver server isn't running." : e.message}` };
  }
  if (ticket !== ui.dealing) return; // the settings changed while this was dealing
  ui.busy = 0;
  waiting(false);
  renderMistakeCount();
  if (!q || q.message) {
    current = null;
    table.innerHTML = `<p class="hint">${q?.message || "Nothing to deal."}</p>${q?.early
      ? `<div class="next"><button id="dr-early" class="secondary">Review the next ones now</button></div>` : ""}`;
    table.querySelector("#dr-early")?.addEventListener("click", () => {
      ui.early = true;
      deal();
    });
    return;
  }
  show(q);
}

function dealNew() {
  if (settings.source === "preflop") return dealPreflop();
  if (settings.source === "flops") return dealFlop();
  if (settings.source === "hands") return dealHands();
  return dealLive();
}

function show(q) {
  current = q;
  if (q.summary) renderHandSummary(q);
  else renderQuestion(q);
}

// ---- Preflop -------------------------------------------------------------------------------

const packCache = new Map();

/** A chart and every decision in it, with how often each one comes up. */
function loadPack(id) {
  const key = id === "server" ? `server:${ui.pfServer?.seconds}:${ui.pfServer?.iteration}` : id;
  if (!packCache.has(key)) {
    const meta = ui.packs.find((p) => p.id === id);
    const url = id === "server" ? "api/preflop/solution" : `data/preflop/${meta?.file}`;
    packCache.set(key, fetch(url)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`${url}: HTTP ${r.status}`))))
      .then((pack) => ({ pack, spots: preflopSpots(pack) })));
  }
  return packCache.get(key);
}

/**
 * Every decision of a preflop solution: the line to it, the seat to act and its range there,
 * the money in, and `prob`, how often a hand plays out this way.
 */
function preflopSpots(pack) {
  const spots = [];
  const first = pf.firstSeat(pack);
  const visit = (id, st) => {
    const node = pack.nodes[id];
    if (!node || node.t || node.cut) return;
    const s = node.s;
    const freq = pf.actionFrequencies(node, st.reach[s]);
    const cat = pf.spotCat(st.level, st.callers, st.limpers);
    spots.push({ id, node, seat: s, cat, history: st.history, steps: st.steps, reach: st.reach[s], invested: st.invested, folded: st.folded, level: st.level, bet: st.bet, prob: st.prob });
    node.a.forEach(([kind, to], i) => {
      if (freq[i] < 1e-6) return;
      const reach = st.reach.slice();
      const r = new Float32Array(169);
      for (let c = 0; c < 169; c++) if (st.reach[s][c]) r[c] = st.reach[s][c] * pf.classFreqs(node, c)[i];
      reach[s] = r;
      const invested = st.invested.slice();
      const folded = st.folded.slice();
      let { level, bet, callers, limpers } = st;
      const step = { seat: s, kind, to, level, limpers };
      if (kind === "fold") folded[s] = true;
      else if (kind !== "check") invested[s] = to;
      if (kind === "raise" || kind === "allin") {
        level++;
        bet = to;
        callers = 0;
      } else if (kind === "call") {
        if (level === 0) limpers++;
        else callers++;
      }
      visit(node.c[i], { history: [...st.history, i], steps: [...st.steps, step], reach, invested, folded, level, bet, callers, limpers, prob: st.prob * freq[i] });
    });
  };
  visit(0, {
    history: [], steps: [],
    reach: Array.from({ length: 6 }, () => new Float32Array(169).fill(1)),
    invested: pf.posted(pack.config),
    folded: pf.SEATS.map((_, s) => s < first),
    level: 0, bet: Math.max(1, pf.posted(pack.config)[0]), callers: 0, limpers: 0, prob: 1,
  });
  return spots;
}

/**
 * Hands worth drilling at a decision: ones the solver mixes with, and ones next to a hand in the
 * grid that plays differently, i.e. the edges between folding, calling and raising.
 */
function closeClasses(spot) {
  if (spot.close) return spot.close;
  const { node, reach } = spot;
  const main = new Int8Array(169).fill(-1);
  const mixed = new Uint8Array(169);
  for (let c = 0; c < 169; c++) {
    if (reach[c] < 0.01) continue;
    const fr = pf.classFreqs(node, c);
    let best = 0;
    for (let i = 1; i < fr.length; i++) if (fr[i] > fr[best]) best = i;
    main[c] = best;
    mixed[c] = fr[best] < 0.9 ? 1 : 0;
  }
  spot.close = [];
  for (let c = 0; c < 169; c++) {
    if (main[c] < 0) continue;
    let close = !!mixed[c];
    const row = Math.floor(c / 13);
    const col = c % 13;
    for (let dr = -1; dr <= 1 && !close; dr++) {
      for (let dc = -1; dc <= 1 && !close; dc++) {
        const rr = row + dr;
        const cc = col + dc;
        if ((dr || dc) && rr >= 0 && rr < 13 && cc >= 0 && cc < 13 && main[rr * 13 + cc] >= 0 && main[rr * 13 + cc] !== main[c]) close = true;
      }
    }
    if (close) spot.close.push(c);
  }
  return spot.close;
}

async function dealPreflop() {
  const s = settings.preflop;
  if (!s.pack) return { message: "No preflop charts found in data/preflop/." };
  const { pack, spots } = await loadPack(s.pack);
  let pool = spots.filter((x) => x.prob > 1e-6);
  if (s.line) {
    pool = spots.filter((x) => sameList(x.history, s.line));
    if (!pool.length) return { message: "That spot isn't in this chart. Clear it to drill every spot." };
  } else {
    pool = pool.filter((x) => s.cats.includes(x.cat) && (s.seat === "any" || pf.SEATS[x.seat] === s.seat));
    if (!pool.length) return { message: s.cats.length ? "No spot in this chart matches these settings." : "Pick at least one situation." };
  }
  // Every situation comes up equally often; within one, spots come up as often as at the table.
  const cat = pick([...new Set(pool.map((x) => x.cat))]);
  const spot = pickWeighted(pool.filter((x) => x.cat === cat), (x) => x.prob);
  const all = [];
  for (let c = 0; c < 169; c++) if (spot.reach[c] >= 0.001) all.push(c);
  let classes = s.hands === "close" ? closeClasses(spot) : all;
  if (!classes.length) classes = all;
  // Weighted by combos, so offsuit hands come up as often as they're dealt.
  const c = pickWeighted(classes, (x) => pf.COMBOS[x] * spot.reach[x]);
  const combo = pick(expandClass(pf.CLASSES[c]));
  return preflopQuestion(s.pack, pack, spot, combo, false);
}

function preflopQuestion(packId, pack, spot, combo, review) {
  const c = pf.CLASS_INDEX.get(handClass(combo));
  const { node, seat } = spot;
  const toCall = spot.bet - spot.invested[seat];
  const meta = packOptions().find((p) => p.id === packId);
  const freq = pf.classFreqs(node, c);
  const ev = pf.classEvs(node, c);
  return {
    src: "preflop", review, packId, pack, spot, c, combo,
    title: `${spotName(spot)} · ${meta?.name || "preflop"}`,
    spotName: spotName(spot),
    leak: { cat: spot.cat, seat },
    actions: node.a.map((a, i) => ({ text: pfActionText(spot, i), color: pf.actionColor(node.a, i) })),
    freq, ev, evNote: "EV is in bb compared with folding now: what's already in the pot is gone either way.",
    pot: spot.invested.reduce((a, b) => a + b, 0) + pf.deadMoney(pack.config),
    toCall,
    key: { id: `preflop|${packId}|${spot.history.join(",")}|${combo}`, src: "preflop", pack: packId, history: spot.history, combo },
  };
}

function pfActionText(spot, i) {
  const [kind, to] = spot.node.a[i];
  const toCall = spot.bet - spot.invested[spot.seat];
  switch (kind) {
    case "fold": return "Fold";
    case "check": return "Check";
    case "call": return `${spot.level === 0 ? "Limp" : "Call"} ${num(toCall)}`;
    case "raise": return `Raise to ${num(to)}`;
    case "allin": return `All-in ${num(to)}`;
    default: return kind;
  }
}

/** "opens to 2.5bb", "3-bets to 10bb", or in the second person for your own actions. */
function pfVerb(st, you) {
  const s = (third, second) => (you ? second : third);
  switch (st.kind) {
    case "check": return s("checks", "check");
    case "call": return st.level === 0 ? s("limps", "limp") : s("calls", "call");
    case "allin": return s(`goes all-in for ${bb(st.to)}`, `go all-in for ${bb(st.to)}`);
    case "raise": {
      if (st.level === 0) return st.limpers ? s(`raises to ${bb(st.to)}`, `raise to ${bb(st.to)}`) : s(`opens to ${bb(st.to)}`, `open to ${bb(st.to)}`);
      const n = st.level + 2;
      return s(`${n}-bets to ${bb(st.to)}`, `${n}-bet to ${bb(st.to)}`);
    }
    default: return st.kind;
  }
}

function pfLine(spot) {
  const parts = spot.steps.filter((st) => st.kind !== "fold").map((st) => {
    const you = st.seat === spot.seat;
    return `${you ? "You" : pf.SEATS[st.seat]} ${pfVerb(st, you)}`;
  });
  return parts.length ? `${parts.join(", ")}.` : "Folded to you.";
}

/** A short name for a preflop decision: "CO first in", "BB vs BTN open", "BTN open, BB 3-bet, BTN to act". */
function spotName(spot) {
  return pf.spotName(spot.steps, spot.seat);
}

function seatStrip(spot) {
  const last = new Map();
  for (const st of spot.steps) last.set(st.seat, st);
  return `<div class="seats drillseats">${pf.SEATS.map((name, s) => {
    const st = last.get(s);
    let cls = "";
    let text = "";
    if (spot.folded[s]) [cls, text] = ["folded", "Folded"];
    else if (s === spot.seat) [cls, text] = ["acting", "You"];
    else if (st) text = st.kind === "call" ? (st.level === 0 ? "Limped" : "Called") : st.kind === "check" ? "Checked" : st.kind === "allin" ? "All-in" : `Raised ${num(st.to)}`;
    else if (spot.invested[s]) text = `In ${num(spot.invested[s])}`;
    return `<div class="seat ${cls}"><b>${name}</b><span>${text}</span></div>`;
  }).join("")}</div>`;
}

// ---- Flops (the solved library) ------------------------------------------------------------

function flopNodeMatches(node, s) {
  if (node.actions.length < 2) return false; // e.g. the preflop caller checking to the raiser: no choice
  if (s.seat !== "both" && node.player !== s.seat) return false;
  if (s.depth === "first") return node.path.length === 0 || (node.path.length === 1 && node.path[0] === "Check");
  if (s.depth === "facing") return node.to_call_bb > 0;
  return true;
}

/** Whether a turn or river decision fits the filters; `steps` lead to it, from the flop. */
function laterNodeMatches(node, s, steps) {
  if (node.actions.length < 2) return false;
  if (s.seat !== "both" && node.player !== s.seat) return false;
  if (s.depth === "facing") return node.to_call_bb > 0;
  if (s.depth === "first") {
    const since = steps.slice(steps.findLastIndex((st) => st.type === "card") + 1);
    return node.to_call_bb === 0 && since.every((st) => st.action?.type === "check");
  }
  return true;
}

/** Which street to deal: the one picked, or for "Any street" about as often as each comes up. */
function streetToDeal(s) {
  if (s.streets !== "all") return s.streets || "flop";
  return pickWeighted([["flop", 0.5], ["turn", 0.3], ["river", 0.2]], (x) => x[1])[0];
}

async function dealFlop() {
  const s = settings.flops;
  const chosen = s.spots ? new Set(s.spots) : null;
  const spots = ui.index.spots.filter((x) => x.flops.length && (!chosen || chosen.has(x.id)));
  if (!spots.length) return { message: ui.index.spots.length ? "Pick at least one spot." : "No solved flops yet. Run scripts/build_library.py." };
  // A few attempts in case a flop has no node matching the filters.
  for (let attempt = 0; attempt < 20; attempt++) {
    // Spots as often as they come up, and each solved flop as often as the flops closest to it,
    // in random suits: what you'd see at the table, as near as the library gets.
    const spot = spots.some((x) => x.share) ? pickWeighted(spots, (x) => x.share || 0) : pick(spots);
    const shares = flopWeights(spot);
    const flop = shuffleSuits(pickWeighted(spot.flops, (f) => shares.get(f.flop) || 0).flop);
    const sol = await loadSolution(spot.id, flop);
    const street = streetToDeal(s);
    if (street !== "flop") {
      const q = await dealLater(spot, flop, sol, street, s);
      if (q?.message) return q;
      if (q) return q;
      continue;
    }
    // Weight nodes by how much of the range gets there, so common spots come up more.
    const nodes = sol.nodes
      .filter((n) => flopNodeMatches(n, s))
      .map((n) => ({ n, hands: nodeHands(n) }))
      .filter((x) => x.hands.length);
    if (!nodes.length) continue;
    const { n: node, hands } = pickWeighted(nodes, (x) => x.hands.reduce((sum, h) => sum + h.reach, 0));
    const hand = pickWeighted(hands, (h) => h.reach);
    return flopQuestion(spot, flop, sol, node, hand, false);
  }
  return { message: "No solved decisions match these settings yet." };
}

/** How much of all flops each solved flop of a spot stands for, worked out once per spot. */
const flopWeightCache = new Map();
function flopWeights(spot) {
  const key = `${spot.id}|${spot.flops.length}`;
  if (!flopWeightCache.has(key)) flopWeightCache.set(key, flopShares(spot.flops.map((f) => f.flop), ui.index.flops || []));
  return flopWeightCache.get(key);
}

/** The actions on the way to a library node, as steps for the hand log. */
function flopSteps(sol, node) {
  return node.path.map((label, i) => {
    const actor = sol.byPath.get(node.path.slice(0, i).join(" / "));
    return { type: "act", player: actor.player, action: actor.actions[actor.labels.indexOf(label)] };
  });
}

function flopQuestion(spot, flop, sol, node, hand, review) {
  const steps = flopSteps(sol, node);
  return {
    src: "flops", review, spot, flop, sol, node, hand, steps,
    names: { oop: spot.oop, ip: spot.ip },
    hero: node.player,
    title: spot.name,
    spotName: spot.name,
    leak: { street: "flop", type: postflopType(node, steps) },
    actions: node.actions.map((a) => ({ text: actionText(a), color: actionColor(a, node.actions) })),
    freq: hand.strat, ev: hand.ev,
    evNote: "EV is what the hand expects to win from here in bb, counting the chips already in the pot.",
    pot: node.pot_bb, toCall: node.to_call_bb, combo: hand.combo, board: flop,
    key: { id: `flops|${spot.id}|${flop}|${node.path.join("/")}|${hand.combo}`, src: "flops", spot: spot.id, flop, path: node.path, combo: hand.combo },
  };
}

/**
 * A turn or river decision from a library flop: a flop line that goes to the turn (as often as
 * the ranges take it), a turn card, and the rest of the hand solved on pt-server from the ranges
 * the line leaves. The line on the turn (and the river card) is played the way the solve plays
 * the ranges, and one of the decisions on `street` that fits the filters is dealt.
 */
async function dealLater(spot, flop, sol, street, s) {
  const lines = [];
  for (const node of sol.nodes) {
    if (!node.turns) continue;
    const hands = nodeHands(node);
    node.turns.forEach((report, a) => {
      if (!report?.cards?.length) return;
      const w = hands.reduce((t, h) => t + h.reach * h.strat[a], 0);
      if (w > 0) lines.push({ node, a, report, w });
    });
  }
  if (!lines.length) return null;
  const line = pickWeighted(lines, (x) => x.w);
  const card = pick(line.report.cards).card;
  const sub = { spot: turnSpot(spot, sol, line.node, line.a, line.report), board: flop + card, key: null };
  let node;
  try {
    const res = await solveSubgame(sub.spot, sub.board);
    sub.key = res.key;
    node = await subgameNode(sub, []);
  } catch (e) {
    return { message: e.message === "no-server"
      ? "Turn and river decisions need the solver server: start pt-server (see Run it in the README), or pick Flop."
      : `Couldn't solve the turn: ${e.message}` };
  }
  const steps = [...flopSteps(sol, line.node), { type: "act", player: line.node.player, action: line.node.actions[line.a] }, { type: "card", street: "turn", card }];
  const history = [];
  const found = [];
  for (let guard = 0; guard < 16 && node && node.type !== "terminal"; guard++) {
    if (node.type === "chance") {
      if (street === "turn") break;
      const river = pick(node.cards.filter((c) => c.card !== undefined));
      if (!river) break;
      history.push(river.card);
      steps.push({ type: "card", street: "river", card: river.name });
    } else {
      const onRiver = splitCards(node.board).length === 5;
      const hands = nodeHands(node);
      if ((onRiver ? "river" : "turn") === street && laterNodeMatches(node, s, steps) && hands.length) found.push({ node, history: history.slice(), steps: steps.slice(), hands });
      if (onRiver && street === "turn") break;
      const { freq } = rangeFrequencies(hands, node.actions.length);
      const i = sampleIndex(freq);
      steps.push({ type: "act", player: node.player, action: node.actions[i] });
      history.push(i);
    }
    node = await subgameNode(sub, history).catch(() => null);
  }
  if (!found.length) return null;
  const at = pick(found);
  const hand = pickWeighted(at.hands, (h) => h.reach);
  return laterQuestion({ spot, flop, sol, line, card, sub, at, hand, review: false });
}

function laterQuestion({ spot, flop, line, card, sub, at, hand, review }) {
  const { node, steps, history } = at;
  const street = splitCards(node.board).length === 5 ? "river" : "turn";
  return {
    src: "flops", later: true, review, spot, flop, node, hand, steps, sub,
    startBoard: flop,
    studyPath: line.node.path,
    names: { oop: spot.oop, ip: spot.ip },
    hero: node.player,
    title: `${spot.name} · ${street}`,
    spotName: spot.name,
    leak: { street, type: postflopType(node, steps) },
    actions: node.actions.map((a) => ({ text: actionText(a), color: actionColor(a, node.actions) })),
    freq: hand.strat, ev: hand.ev,
    evNote: "EV is what the hand expects to win from here in bb, counting the chips already in the pot.",
    pot: node.pot_bb, toCall: node.to_call_bb, combo: hand.combo, board: node.board,
    key: {
      id: `flops|${spot.id}|${flop}|${line.node.path.join("/")}|${line.a}|${card}|${history.join(",")}|${hand.combo}`,
      src: "flops", spot: spot.id, flop, path: line.node.path, action: line.a, turn: card, history, combo: hand.combo,
    },
  };
}

/** A saved turn or river mistake, solved again on pt-server (null without the server). */
async function laterMistake(m, spot) {
  const sol = await loadSolution(m.spot, m.flop);
  const lineNode = sol.byPath.get(m.path.join(" / "));
  const report = lineNode?.turns?.[m.action];
  if (!report) return null;
  const sub = { spot: turnSpot(spot, sol, lineNode, m.action, report), board: m.flop + m.turn, key: null };
  try {
    sub.key = (await solveSubgame(sub.spot, sub.board)).key;
    const node = await subgameNode(sub, m.history);
    if (node.type !== "decision" && !node.hands) return null;
    const hand = nodeHands(node).find((h) => h.combo === m.combo);
    if (!hand) return null;
    // The steps for the hand log: the flop line, the turn, and the history after it.
    const steps = [...flopSteps(sol, lineNode), { type: "act", player: lineNode.player, action: lineNode.actions[m.action] }, { type: "card", street: "turn", card: m.turn }];
    let walk = await subgameNode(sub, []);
    for (let i = 0; i < m.history.length; i++) {
      const h = m.history[i];
      if (walk.type === "chance") steps.push({ type: "card", street: "river", card: walk.cards.find((c) => c.card === h)?.name || "" });
      else steps.push({ type: "act", player: walk.player, action: walk.actions[h] });
      walk = await subgameNode(sub, m.history.slice(0, i + 1));
    }
    return laterQuestion({ spot, flop: m.flop, sol, line: { node: lineNode, a: m.action }, card: m.turn, sub, at: { node, steps, history: m.history }, hand, review: true });
  } catch {
    return null;
  }
}

/** first / checked / bet / raise: what the player to act faces on this street. */
function postflopType(node, steps) {
  let aggressive = 0;
  for (const st of steps) {
    if (st.type === "card") aggressive = 0;
    else if (["bet", "raise", "allin"].includes(st.action.type)) aggressive++;
  }
  if (node.to_call_bb > 0) return aggressive >= 2 ? "raise" : "bet";
  return node.player === "oop" ? "first" : "checked";
}

// ---- Your solve (pt-server) ----------------------------------------------------------------

const live = { key: null, ranges: null };

/** Identifies a finished solve, so hands and saved mistakes from another one aren't mixed in. */
function solveKey(status, solution) {
  const sol = status.solutions?.[solution];
  return JSON.stringify([status.spot, status.board, solution, sol?.iterations, sol?.exploitability_pct, sol?.locks_version]);
}

async function liveContext() {
  const status = await api("status");
  const sols = status.solutions || {};
  if (!sols.gto && !sols.exploit) {
    return { message: status.state === "solving" ? "A solve is running. Come back when it's done." : "Solve a spot in the Postflop solver tab first, then drill it here." };
  }
  const plan = opponentPlan(status);
  if (!plan.ready) {
    const noun = types.typeNoun(plan.want);
    return { message: status.state === "solving" ? solveProgressText(status) : `Solve against ${noun} first (on the left), then the hands start.` };
  }
  const { solution, typed } = plan;
  const key = solveKey(status, solution);
  if (live.key !== key) {
    live.key = key;
    live.ranges = null;
  }
  return { status, solution, typed, hero: typed ? other(typed.player) : null, key, names: { oop: status.spot.oop || "OOP", ip: status.spot.ip || "IP" } };
}

/** Each player's hands and their weights at the start, from their first decision. */
async function liveRanges(ctx) {
  if (!live.ranges) {
    const hands = (n) => n.combos.map((combo, i) => n.hands[i] && { combo, w: n.hands[i][0] }).filter(Boolean);
    const first = await api("node", { history: [], solution: ctx.solution });
    // The other player's range at their first decision, after an action the first player takes
    // with some hand: a lock can take one out entirely (e.g. "always bets").
    let second = null;
    for (let a = 0; first.type === "decision" && a < first.actions.length && !second; a++) {
      const n = await api("node", { history: [a], solution: ctx.solution });
      if (n.type === "decision" && hands(n).length) second = n;
    }
    if (first.type !== "decision" || !second) throw new Error("The solve doesn't start with a decision for each player.");
    live.ranges = { [first.player]: hands(first), [second.player]: hands(second) };
  }
  return live.ranges;
}

async function dealLive() {
  const ctx = await liveContext();
  if (ctx.message) return ctx;
  const s = settings.live;
  if (s.only) return dealLiveDecision(ctx, s.only.history, s.only.labels, null, false);
  if (!s.streets.length) return { message: "Pick at least one street to decide on." };
  const ranges = await liveRanges(ctx);
  const start = STREETS.indexOf(streetOf(ctx.status.board));
  const streets = new Set(s.streets.filter((st) => STREETS.indexOf(st) >= start));
  if (!streets.size) return { message: "Pick a street this solve plays." };
  // Hands that end before you get a decision on the chosen streets are dealt again.
  for (let attempt = 0; attempt < 30; attempt++) {
    const hero = ctx.hero || (s.seat === "both" ? pick(["oop", "ip"]) : s.seat);
    const hand = newLiveHand(ctx, ranges, hero, streets);
    const q = await advanceLive(hand);
    if (q) return q;
  }
  return { message: `No hand got to a decision for you on the ${[...streets].join(" or ")} in 30 tries. Try more streets or the other seat.` };
}

function newLiveHand(ctx, ranges, hero, streets) {
  let combos;
  for (let i = 0; i < 2000 && !combos; i++) {
    const oop = pickWeighted(ranges.oop, (x) => x.w).combo;
    const ip = pickWeighted(ranges.ip, (x) => x.w).combo;
    if (!overlaps(oop, splitCards(ip))) combos = { oop, ip };
  }
  if (!combos) throw new Error("Couldn't deal two hands that don't share a card.");
  return { ...ctx, hero, villain: hero === "oop" ? "ip" : "oop", streets, combos, history: [], steps: [], labels: [], decisions: [], board: ctx.status.board, over: false };
}

/**
 * Plays the hand on until it's your turn on a street you decide on, or the hand is over.
 * Returns the question, or the hand summary.
 */
async function advanceLive(hand) {
  for (let guard = 0; guard < 80; guard++) {
    const node = await api("node", { history: hand.history, solution: hand.solution });
    hand.board = node.board;
    if (node.type === "terminal") {
      hand.over = true;
      hand.pot = node.pot_bb;
      return hand.decisions.length ? { summary: true, hand } : null;
    }
    if (node.type === "chance") {
      const dead = new Set([...splitCards(node.board), ...splitCards(hand.combos.oop), ...splitCards(hand.combos.ip)]);
      const card = pick(ALL_CARDS.filter((c) => !dead.has(c)));
      const street = splitCards(node.board).length === 3 ? "turn" : "river";
      (hand.changes ??= {})[street] = cardChange(node, cardId(card), hand.hero);
      hand.history.push(cardId(card));
      hand.steps.push({ type: "card", card, street });
      hand.labels.push(`${cap(street)} ${card}`);
      continue;
    }
    const combo = hand.combos[node.player];
    const i = node.combos.indexOf(combo);
    const row = i >= 0 ? node.hands[i] : null;
    if (node.player === hand.hero && hand.streets.has(streetOf(node.board))) {
      if (!row) {
        // Can't happen while you follow the solver's lines; end the hand rather than guess.
        hand.over = true;
        hand.lostTrack = true;
        return hand.decisions.length ? { summary: true, hand } : null;
      }
      return liveQuestion(hand, node, row, false);
    }
    playStep(hand, node, sampleIndex(strategyOf(node, row, combo)), node.player === hand.hero ? "auto" : "solver");
  }
  throw new Error("The hand didn't end.");
}

/** A hand's strategy at a node; one that no longer reaches it (very rare) plays like its class. */
function strategyOf(node, row, combo) {
  const k = node.actions.length;
  if (row) return row.slice(1, 1 + k);
  const hands = nodeHands(node);
  return classSummary(hands, k).get(handClass(combo))?.freq || rangeFrequencies(hands, k).freq;
}

function playStep(hand, node, i, who, extra = {}) {
  const a = node.actions[i];
  hand.history.push(i);
  hand.steps.push({ type: "act", player: node.player, action: a, who, ...extra });
  hand.labels.push(`${hand.names[node.player]} ${actionLabel(a)}`);
}

/** "vs Calling station", "against your locks" or "GTO": who the hand is played against. */
function againstText(hand) {
  if (hand.typed) return `vs ${hand.typed.name}`;
  return hand.solution === "exploit" ? "against your locks" : "GTO";
}

function liveQuestion(hand, node, row, review) {
  const k = node.actions.length;
  const street = streetOf(node.board);
  // Against locks or a player type, how GTO plays the same hand here (if it gets here).
  const gtoRow = hand.solution === "exploit" && node.compare?.solution === "gto" ? node.compare.hands[node.combos.indexOf(hand.combos[node.player])] : undefined;
  return {
    src: "live", review, hand, node, row,
    steps: hand.steps.slice(), names: hand.names, hero: node.player,
    title: `${hand.names.oop} vs ${hand.names.ip} · ${againstText(hand)}`,
    spotName: `${hand.names.oop} vs ${hand.names.ip} on ${hand.status.board}`,
    leak: { street, type: postflopType(node, hand.steps), ...(hand.typed && node.player !== hand.typed.player ? { vs: hand.typed.id } : {}) },
    actions: node.actions.map((a) => ({ text: actionText(a), color: actionColor(a, node.actions) })),
    freq: row.slice(1, 1 + k), ev: row.slice(1 + k, 1 + 2 * k),
    gtoFreq: gtoRow === undefined ? undefined : gtoRow ? gtoRow.slice(1, 1 + k) : null,
    evNote: "EV is what the hand expects to win from here in bb, counting the chips already in the pot.",
    pot: node.pot_bb, toCall: node.to_call_bb, combo: hand.combos[node.player], board: node.board,
    startBoard: hand.status.board,
    key: {
      id: `live|${hand.key}|${hand.history.join(",")}|${hand.combos[node.player]}`,
      src: "live", solve: hand.key, solution: hand.solution, history: hand.history.slice(), labels: hand.labels.slice(),
      combo: hand.combos[node.player],
    },
  };
}

/** One decision of the solve, with a hand dealt from the range that gets there (or `combo`). */
async function dealLiveDecision(ctx, history, labels, combo, review) {
  const node = await api("node", { history, solution: ctx.solution });
  if (node.type !== "decision") return { message: "There's no decision at that point of the solve." };
  const hands = nodeHands(node);
  if (!hands.length) return { message: "No hand gets to that decision." };
  const hand = combo ? hands.find((h) => h.combo === combo) : pickWeighted(hands, (h) => h.reach);
  if (!hand) return null;
  const fake = {
    ...ctx, hero: node.player, history: history.slice(), labels: labels.slice(), steps: [], decisions: [],
    combos: { [node.player]: hand.combo }, single: true,
  };
  const q = liveQuestion(fake, node, node.hands[node.combos.indexOf(hand.combo)], review);
  q.lineText = labels.length ? labels.join(" › ") : "First decision of the hand.";
  return q;
}

// ---- Your hands (imported in the Hands tab) --------------------------------------------------

const handsCache = { rows: null, pool: null, byId: new Map(), ids: null };

/** Whether a question is a preflop decision (from a chart). */
const isPre = (q) => q.src === "preflop" || q.pre === true;

/** Your hands and the mistakes in them that can be drilled. */
async function handsPool() {
  const rows = await loadHandRows();
  if (rows !== handsCache.rows) {
    handsCache.rows = rows;
    handsCache.pool = drillPool(rows);
    handsCache.byId = new Map(handsCache.pool.map((x) => [x.id, x]));
    handsCache.ids = new Set(handsCache.byId.keys());
  }
  return { rows, all: handsCache.pool, byId: handsCache.byId };
}

/** The leak report's situation id of a decision from your hands. */
function handLeak(x) {
  return situationKey(x.kind === "pre" ? { src: "hands", cat: x.cat, seat: x.seat } : { src: "hands", street: x.street, type: x.type }).id;
}

function leakLabel(id) {
  const [kind, a, b] = id.split("|");
  return situationKey(kind === "pre" ? { cat: a, seat: +b } : { street: a, type: b }).label;
}

const handDate = (t) => (t ? new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : "");

async function renderHandsSettings(el) {
  const s = settings.hands;
  let pool;
  try {
    pool = await handsPool();
  } catch {
    el.innerHTML = `<p class="hint">Your imported hands couldn't be read in this browser.</p>`;
    return;
  }
  if (!pool.rows.length) {
    el.innerHTML = `<p class="hint">Import your hand histories in the Hands tab: every decision you got wrong at the table is dealt here.</p>`;
    return;
  }
  const pre = pool.all.filter((x) => x.kind === "pre").length;
  const only = s.only ? pool.byId.get(s.only) : null;
  el.innerHTML = `
    ${s.only ? `<div class="onlyspot"><span>Only this decision: <b>${esc(only ? (only.kind === "pre" ? only.spot : `${cap(only.street)}, ${handDate(only.t)}`) : "not in your hands")}</b></span>
      <button class="x" id="dr-unonly" title="Drill all your mistakes">×</button></div>` : ""}
    ${s.leak && !s.only ? `<div class="onlyspot"><span>Only: <b>${esc(leakLabel(s.leak))}</b></span><button class="x" id="dr-unleak" title="Drill every situation">×</button></div>` : ""}
    ${s.keys && !s.only ? `<div class="onlyspot"><span>Only <b>${esc(s.label || "these hands")}</b></span><button class="x" id="dr-unkeys" title="Drill all your hands">×</button></div>` : ""}
    <p class="meta">${pool.all.length} mistake${pool.all.length === 1 ? "" : "s"} in ${pool.rows.length} hand${pool.rows.length === 1 ? "" : "s"}:
      ${pre} preflop, ${pool.all.length - pre} after the flop (from the hands you analyzed).</p>
    ${s.only ? "" : `<label>Streets <select id="dr-hstreets">
      <option value="both">Preflop and after the flop</option><option value="pre">Preflop</option><option value="post">After the flop</option></select></label>`}
    <label>Hands <select id="dr-hdeal">
      <option value="mix">Yours and others in the same spot</option>
      <option value="mine">Only the hand you had</option></select></label>
    <p class="hint">Spots where you lost more EV come up more often. A mistake you get wrong here goes to Review mistakes.</p>`;
  const $ = (id) => el.querySelector(id);
  if ($("#dr-hstreets")) {
    $("#dr-hstreets").value = s.streets;
    $("#dr-hstreets").onchange = (e) => {
      s.streets = e.target.value;
      saveSettings();
      deal();
    };
  }
  $("#dr-hdeal").value = s.deal;
  $("#dr-hdeal").onchange = (e) => {
    s.deal = e.target.value;
    saveSettings();
    deal();
  };
  $("#dr-unonly")?.addEventListener("click", () => {
    s.only = null;
    renderHandsSettings(el);
    deal();
  });
  $("#dr-unleak")?.addEventListener("click", () => {
    s.leak = null;
    saveSettings();
    renderHandsSettings(el);
    deal();
  });
  $("#dr-unkeys")?.addEventListener("click", () => {
    s.keys = null;
    s.label = null;
    renderHandsSettings(el);
    deal();
  });
}

async function dealHands() {
  const s = settings.hands;
  const pool = await handsPool();
  if (!pool.rows.length) return { message: "Import your hand histories in the Hands tab first: the decisions you got wrong at the table are dealt here." };
  if (!pool.all.length) return { message: "No mistakes in your hands to drill. Analyze hands after the flop in the Hands tab to find more." };
  let list = pool.all;
  if (s.only) {
    list = list.filter((x) => x.id === s.only);
    if (!list.length) return { message: "That decision isn't in your hands any more. Clear it to drill all your mistakes." };
  } else {
    if (s.keys) {
      const keys = new Set(s.keys);
      list = list.filter((x) => keys.has(x.key));
    }
    if (s.leak) list = list.filter((x) => handLeak(x) === s.leak);
    if (s.streets !== "both") list = list.filter((x) => x.kind === s.streets);
    if (!list.length) return { message: "None of your mistakes match these settings." };
  }
  for (let attempt = 0; attempt < 20; attempt++) {
    const item = pickWeighted(list, (x) => 0.25 + Math.sqrt(x.loss));
    const mine = s.deal === "mine" || Math.random() < 0.5;
    const q = item.kind === "pre" ? await handsPreQuestion(item, mine, false) : handsPostQuestion(item, mine, false);
    if (q) return q;
  }
  return { message: "Couldn't deal one of your spots: the charts they were graded with may be gone." };
}

/** A preflop decision from your hands: your hand, another close one, or `combo`. */
async function handsPreQuestion(item, mine, review, combo = null) {
  if (!packOptions().some((p) => p.id === item.chart)) return null;
  const { pack, spots } = await loadPack(item.chart);
  const spot = spots.find((x) => sameList(x.history, item.history));
  if (!spot) return null;
  let c = combo || item.combo;
  if (!combo && !mine) {
    const close = closeClasses(spot);
    if (close.length) c = pick(expandClass(pf.CLASSES[pickWeighted(close, (x) => pf.COMBOS[x] * spot.reach[x])]));
  }
  if (spot.reach[pf.CLASS_INDEX.get(handClass(c))] < 0.001) return null;
  const q = preflopQuestion(item.chart, pack, spot, c, review);
  const own = c === item.combo;
  return {
    ...q, src: "hands", pre: true, fromHand: item.key ? item : null, mine: own,
    title: `${q.spotName} · ${own ? `your hand${item.t ? `, ${handDate(item.t)}` : ""}` : "a spot from your hands"}`,
    key: { id: `hands|pre|${item.chart}|${item.history.join(",")}|${c}`, src: "hands", kind: "pre", chart: item.chart, history: item.history, combo: c, from: item.id },
  };
}

/** A decision after the flop from an analyzed hand, from the solver's node saved with it. */
function handsPostQuestion(item, mine, review, combo = null) {
  const { node, names } = item;
  let c = combo || item.combo;
  if (!combo && !mine) {
    const hands = nodeHands(node);
    if (hands.length) c = pickWeighted(hands, (h) => h.reach).combo;
  }
  const at = node.combos.indexOf(c);
  const row = at >= 0 ? node.hands[at] : null;
  if (!row) return null;
  const k = node.actions.length;
  const own = c === item.combo;
  return {
    src: "hands", review, post: true, fromHand: item, mine: own, node, row, hand: { names, single: true },
    steps: [], names, hero: node.player,
    title: `${names.oop} vs ${names.ip} · ${own ? `your hand, ${handDate(item.t)}` : "a spot from your hands"}`,
    spotName: `${names.oop} vs ${names.ip} on ${node.board.slice(0, 6)}`,
    leak: { street: item.street, type: item.type },
    actions: node.actions.map((a) => ({ text: actionText(a), color: actionColor(a, node.actions) })),
    freq: row.slice(1, 1 + k), ev: row.slice(1 + k, 1 + 2 * k),
    evNote: "EV is what the hand expects to win from here in bb, counting the chips already in the pot.",
    pot: node.pot_bb, toCall: node.to_call_bb, combo: c, board: node.board,
    lineText: item.line.length ? item.line.join(" › ") : "First to act on the flop.",
    key: { id: `hands|post|${item.id}|${c}`, src: "hands", kind: "post", from: item.id, combo: c },
  };
}

// ---- Review mistakes -----------------------------------------------------------------------

/** Saved mistakes that can be dealt now: from this source, a chart that's available and the solve that's loaded. */
function reviewable() {
  const packs = new Set(packOptions().map((p) => p.id));
  return data.mistakes.filter((m) => m.src === settings.source
    && (m.src !== "preflop" || packs.has(m.pack))
    && (m.src !== "live" || m.solve === live.key)
    && (m.src !== "hands" || (m.kind === "pre" ? packs.has(m.chart) : !handsCache.ids || handsCache.ids.has(m.from))));
}

function renderMistakeCount() {
  const el = ui.root.querySelector("#dr-mcount");
  if (!el) return;
  const list = reviewable();
  const n = R.due(list, Date.now()).length;
  el.textContent = n ? `(${n})` : "";
  el.parentElement.title = list.length ? `${n} due now, ${list.length} saved` : "";
}

/** Due mistakes in the order to deal them: the most overdue first, the last one dealt last. */
function dueOrder(list) {
  const due = R.due(list, Date.now());
  const i = due.findIndex((m) => m.id === ui.lastReview);
  if (i >= 0 && due.length > 1) due.push(...due.splice(i, 1));
  return due;
}

/** Deals the first mistake in `list` that can still be dealt, dropping the ones that can't. */
async function dealMistake(list) {
  for (const m of list) {
    // A library flop that's gone can't be loaded; any other error is passed on, so a server
    // that's down doesn't cost you your saved mistakes.
    const q = await mistakeQuestion(m).catch((e) => {
      if (m.src !== "flops") throw e;
      return null;
    });
    if (q) {
      ui.lastReview = m.id;
      return q;
    }
    forget(m.id);
    saveStore();
  }
  return null;
}

async function dealReview() {
  if (settings.source === "live") {
    const ctx = await liveContext();
    if (ctx.message) return ctx;
  }
  for (;;) {
    const list = reviewable();
    if (!list.length) {
      return {
        message: `No mistakes to review here. Hands you get wrong in New hands come back here ${R.RELEARN_MINUTES} minutes later,
          then after ${R.DAYS.slice(0, -1).join(", ")} and ${R.DAYS.at(-1)} days while you keep answering them right.`,
      };
    }
    const now = Date.now();
    let pool = dueOrder(list);
    if (!pool.length) {
      if (!ui.early) {
        const next = R.upcoming(list, now)[0];
        return {
          message: `Nothing is due here right now. ${list.length === 1 ? "One mistake is" : `${list.length} mistakes are`} saved;
            the next one is due ${R.whenText(R.dueAt(next), now)}. Reviewing early doesn't move a mistake on, unless at
            least half its wait has passed.`,
          early: true,
        };
      }
      pool = R.upcoming(list, now).filter((m) => m.id !== ui.lastReview || list.length === 1);
    }
    const q = await dealMistake(pool);
    if (q) return q;
  }
}

/** Whether New hands is drilling one spot or situation picked in another tab. */
function drillingOneSpot() {
  if (settings.source === "preflop") return !!settings.preflop.line;
  if (settings.source === "live") return !!settings.live.only;
  if (settings.source === "hands") return !!(settings.hands.only || settings.hands.leak || settings.hands.keys);
  return false;
}

/** In New hands, every few hands: a due mistake from this source, if there is one. */
async function dealMixedReview() {
  if (!settings.mix || drillingOneSpot()) return null;
  if (++ui.sinceReview < MIX_EVERY) return null;
  const due = dueOrder(reviewable());
  if (!due.length) return null;
  if (settings.source === "live" && (await liveContext()).message) return null;
  const q = await dealMistake(due).catch(() => null);
  if (q) ui.sinceReview = 0;
  return q;
}

async function mistakeQuestion(m) {
  if (m.src === "hands") {
    const { byId } = await handsPool();
    const item = byId.get(m.from);
    if (m.kind === "pre") return handsPreQuestion(item || { id: m.from, chart: m.chart, history: m.history, combo: m.combo }, true, true, m.combo);
    return item ? handsPostQuestion(item, true, true, m.combo) : null;
  }
  if (m.src === "preflop") {
    if (!packOptions().some((p) => p.id === m.pack)) return null;
    const { pack, spots } = await loadPack(m.pack);
    const spot = spots.find((x) => sameList(x.history, m.history));
    if (!spot || spot.reach[pf.CLASS_INDEX.get(handClass(m.combo))] < 0.001) return null;
    return preflopQuestion(m.pack, pack, spot, m.combo, true);
  }
  if (m.src === "flops") {
    const spot = ui.index.spots.find((s) => s.id === m.spot && hasFlop(s, m.flop));
    if (!spot) return null;
    if (m.turn) return laterMistake(m, spot);
    const sol = await loadSolution(m.spot, m.flop);
    const node = sol.byPath.get(m.path.join(" / "));
    const hand = node && nodeHands(node).find((h) => h.combo === m.combo);
    return hand ? flopQuestion(spot, m.flop, sol, node, hand, true) : null;
  }
  const ctx = await liveContext();
  if (ctx.message || ctx.key !== m.solve) return null;
  const q = await dealLiveDecision(ctx, m.history, m.labels, m.combo, true);
  return q && !q.message ? q : null;
}

// ---- The table -------------------------------------------------------------------------------

const position = (p) => (p === "oop" ? "out of position" : "in position");

function actVerb(a, you) {
  const s = (third, second) => (you ? second : third);
  switch (a.type) {
    case "fold": return s("folds", "fold");
    case "check": return s("checks", "check");
    case "call": return s(`calls ${bb(a.add_bb)}`, `call ${bb(a.add_bb)}`);
    case "bet": return s(`bets ${bb(a.add_bb)} (${a.pct}%)`, `bet ${bb(a.add_bb)} (${a.pct}%)`);
    case "raise": return s(`raises to ${bb(a.to_bb)}`, `raise to ${bb(a.to_bb)}`);
    case "allin": return s(`goes all-in for ${bb(a.add_bb)}`, `go all-in for ${bb(a.add_bb)}`);
    default: return a.type;
  }
}

const MARK = { good: "✓", ok: "~", bad: "✗" };

/** The hand so far, one line per street. */
function handLog(steps, q, startBoard) {
  const lines = [{ street: streetOf(startBoard), card: null, acts: [] }];
  for (const st of steps) {
    if (st.type === "card") {
      lines.push({ street: st.street, card: st.card, acts: [] });
      continue;
    }
    const you = st.player === q.hero;
    let text = `${you ? "You" : esc(q.names[st.player])} ${actVerb(st.chosen || st.action, you)}`;
    if (st.who === "hero" && st.grade) {
      text += ` <span class="mark ${st.grade.cls}" title="${st.grade.label}">${MARK[st.grade.cls]}</span>`;
      if (st.chosen) text += ` <span class="meta">(played on as if you'd ${actVerb(st.action, true)})</span>`;
    } else if (st.who === "auto") {
      text += ` <span class="meta">(played for you)</span>`;
    }
    lines.at(-1).acts.push(text);
  }
  return `<div class="handlog">${lines.map((l, i) => `<p><b>${cap(l.street)}</b>${l.card ? ` ${cardsHtml(l.card, "tiny")}` : ""}${
    l.acts.length ? ` ${l.acts.join(", ")}.` : i === lines.length - 1 ? "" : " (no action)"}</p>`).join("")}</div>`;
}

function questionHtml(q) {
  const review = q.review ? "Review · " : "";
  if (isPre(q)) {
    const { spot } = q;
    return `
      <p class="spotname">${review}${esc(q.title)}</p>
      ${seatStrip(spot)}
      <p class="line">${pfLine(spot)}</p>
      <p class="pot">Pot <b>${bb(q.pot)}</b>${q.toCall > 0 && spot.node.a.some((a) => a[0] === "call") ? ` · <b>${bb(q.toCall)}</b> to call` : ""}</p>
      <div class="hero"><span>You are <b>${pf.SEATS[spot.seat]}</b> with</span><div class="hole">${cardsHtml(q.combo, "big")}</div></div>`;
  }
  const villain = q.names[q.hero === "oop" ? "ip" : "oop"];
  const line = q.lineText
    ? `<p class="line">${esc(q.lineText)}</p>`
    : q.steps.length ? handLog(q.steps, q, q.startBoard || q.board) : `<p class="line">First to act on the ${streetOf(q.board)}.</p>`;
  return `
    <p class="spotname">${review}${esc(q.title)}</p>
    <div class="board">${cardsHtml(q.board, "big")}</div>
    ${line}
    <p class="pot">Pot <b>${bb(q.pot)}</b>${q.toCall ? ` · ${esc(villain)} ${q.leak.type === "raise" ? "raised" : "bet"}, you face <b>${bb(q.toCall)}</b>` : ""}</p>
    <div class="hero"><span>You are <b>${esc(q.names[q.hero])}</b> (${position(q.hero)}) with</span><div class="hole">${cardsHtml(q.combo, "big")}</div></div>`;
}

function renderQuestion(q) {
  const table = ui.root.querySelector("#dr-table");
  table.innerHTML = `
    ${questionHtml(q)}
    <div class="answers">${q.actions.map((a, i) => `<button data-i="${i}"><kbd>${i + 1}</kbd>${esc(a.text)}</button>`).join("")}</div>
    <div id="dr-result"></div>`;
  table.querySelector(".answers").onclick = (e) => {
    const i = e.target.closest("button")?.dataset.i;
    if (i !== undefined && !q.answered) answer(+i);
  };
}

function answer(choice) {
  const q = current;
  if (!q || q.answered || q.summary) return;
  q.answered = true;
  q.choice = choice;
  const best = Math.max(...q.ev);
  q.bestIndex = q.ev.indexOf(best);
  const lossBb = Math.max(0, best - q.ev[choice]);
  const g = grade(lossBb, q.pot, q.freq[choice]);
  q.lossBb = lossBb;
  q.grade = g;
  q.coach = coachFacts(q).catch(() => null);
  record(q, choice, lossBb, g);
  if (q.src === "live" && !q.hand.single) continueLive(q, choice, g, lossBb);

  ui.root.querySelectorAll("#dr-table .answers button").forEach((b, i) => {
    b.disabled = true;
    if (i === choice) b.classList.add("chosen");
  });
  renderResult(q);
  renderStats();
  renderSide();
  renderMistakeCount();
}

/** Puts your answer into the hand being played. */
function continueLive(q, choice, g, lossBb) {
  const { hand, node, row } = q;
  // After an action the solver never takes with this hand it has no strategy for it, so the
  // hand goes on with one the solver does take. A fold ends the hand, so it always stands.
  let step = choice;
  if (node.actions[choice].type !== "fold" && Math.max(row[0], 5e-4) * q.freq[choice] < 2e-4) {
    step = sampleIndex(q.freq);
    q.goesOnWith = node.actions[step];
  }
  hand.decisions.push({ street: streetOf(node.board), chose: q.actions[choice].text, best: q.actions[q.bestIndex].text, lossBb, grade: g, coach: q.coach });
  playStep(hand, node, step, "hero", { grade: g, chosen: step === choice ? null : node.actions[choice] });
}

function renderResult(q) {
  const { choice, lossBb, grade: g } = q;
  const lossPct = q.pot > 0 ? (lossBb / q.pot) * 100 : 0;
  const best = q.ev[q.bestIndex];
  const sign = isPre(q);
  const evText = (x) => `${sign && x >= 0 ? "+" : ""}${x.toFixed(2)}bb`;
  const gto = q.gtoFreq !== undefined;
  const rows = q.actions.map((a, i) => `<tr class="${i === choice ? "chosen" : ""}">
      <td><i style="background:${a.color}"></i>${esc(a.text)}</td>
      <td><div class="mini"><span style="width:${q.freq[i] * 100}%;background:${a.color}"></span></div>${pct(q.freq[i])}</td>
      ${gto ? `<td class="gtocol">${q.gtoFreq ? pct(q.gtoFreq[i]) : "–"}</td>` : ""}
      <td class="${i === q.bestIndex ? "best" : ""}">${evText(q.ev[i])}</td>
      <td>${(best - q.ev[i]).toFixed(2)}</td></tr>`).join("");
  let why = "";
  if (g.cls === "good") {
    why = lossBb < 0.005 ? (q.freq[choice] > 0.98 ? "The solver always plays this." : "The best play.")
      : `The solver plays this ${pct(q.freq[choice])} of the time.`;
  } else {
    why = `The best play is ${esc(q.actions[q.bestIndex].text)}${q.freq[q.bestIndex] < 0.98 ? `, mixed with ${esc(mixText(q))}` : ""}.`;
  }
  const liveHand = q.src === "live" && !q.hand.single;
  const next = liveHand ? "Continue" : "Next hand";
  const links = [];
  if (isPre(q) && ui.hooks.onOpenPreflop) links.push(`<button id="dr-open" class="link">Open in the Preflop solver</button>`);
  if (q.src === "flops" && ui.hooks.onOpenStudy) links.push(`<button id="dr-open" class="link">Open in Study</button>`);
  if (q.src === "live" && ui.hooks.onOpenSolver) links.push(`<button id="dr-open" class="link">Open in the Postflop solver</button>`);
  if (q.fromHand?.key && ui.hooks.onOpenHand) links.push(`<button id="dr-hand" class="link">Show ${q.mine ? "the" : "your"} hand</button>`);
  const who = isPre(q) ? pf.SEATS[q.spot.seat] : esc(q.names[q.hero]);

  ui.root.querySelector("#dr-result").innerHTML = `
    <div class="verdict ${g.cls}"><b>${g.label}</b> · EV lost ${lossBb.toFixed(2)}bb (${lossPct.toFixed(1)}% of pot). ${why}</div>
    ${scheduleNote(q)}
    <table class="combos result">
      <thead><tr><th>Action</th><th>${gto ? "Exploit" : "Solver frequency"}</th>${gto ? "<th>GTO</th>" : ""}<th>EV</th><th>Loss</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    ${gtoNote(q)}
    ${q.goesOnWith ? `<p class="meta">The solver never plays this hand that way here, so it has no strategy for you after it.
      The hand goes on as if you'd ${actVerb(q.goesOnWith, true)}.</p>` : ""}
    <p class="hint">${q.evNote} Loss is the gap to the best action.</p>
    <div class="next">
      <button id="dr-next" class="primary">${next} <kbd>Space</kbd></button>
      ${links.join("")}
    </div>
    <details class="coach" id="dr-coach" ${ui.coachOpen ? "open" : ""}>
      <summary>Coach: why the solver plays it this way</summary>
      <div id="dr-coachbody"><p class="meta">Working it out…</p></div>
    </details>
    <details class="drillrange" id="dr-range" ${ui.rangeOpen ? "open" : ""}>
      <summary>How ${who} plays every hand here</summary>
      <div id="dr-rangebody"></div>
    </details>`;
  const res = ui.root.querySelector("#dr-result");
  res.querySelector("#dr-next").onclick = () => (liveHand ? nextLiveStep(q) : deal());
  res.querySelector("#dr-open")?.addEventListener("click", () => openElsewhere(q));
  res.querySelector("#dr-hand")?.addEventListener("click", () => ui.hooks.onOpenHand(q.fromHand.key));
  const det = res.querySelector("#dr-range");
  det.ontoggle = () => {
    ui.rangeOpen = det.open;
    if (det.open) renderRange(q);
  };
  if (ui.rangeOpen) renderRange(q);
  const coach = res.querySelector("#dr-coach");
  coach.ontoggle = () => {
    ui.coachOpen = coach.open;
    if (coach.open) renderCoach(q);
  };
  if (ui.coachOpen) renderCoach(q);
}

// ---- The coach -------------------------------------------------------------------------------

/** The coach's facts for an answered question (coach.js), or null when there's nothing to explain. */
async function coachFacts(q) {
  const facing = q.toCall > 0 ? (q.leak?.type === "raise" ? "raise" : "bet") : null;
  if (isPre(q)) return CV.preflopFacts(q.pack, q.spot.history, q.combo, q.choice);
  if (q.src === "flops") {
    return CV.libraryFacts({ sol: q.sol, node: q.node, combo: q.combo, board: q.flop, names: q.names, chosen: q.choice, aggressor: CV.aggressorOf(q.spot) });
  }
  if (q.src === "live") {
    const { hand } = q;
    return CV.serverFacts(api, {
      history: q.key.history, solution: hand.solution, combo: q.combo, names: q.names, chosen: q.choice,
      change: await liveChange(q), aggressor: CV.aggressorOf(hand.status?.spot), facing,
    });
  }
  if (q.src === "hands" && q.post) {
    // The analysis saved the coach's facts for your own hand. Another hand of the spot asks the
    // solve on pt-server while it's still the one loaded, and otherwise gets what the saved node has.
    const item = q.fromHand;
    const saved = item?.coach;
    if (q.mine && saved) return { ...saved, chosen: q.choice };
    const extra = { names: q.names, combo: q.combo, chosen: q.choice, change: saved?.change || null, aggressor: saved?.aggressor || null, facing };
    if (item?.history && (await handSolveLoaded(item))) {
      try {
        const facts = await CV.serverFacts(api, { history: item.history, ...extra });
        // Only when it's the same solve: the EVs match the ones this question grades against.
        const ev = facts?.hand?.ev;
        if (ev && ev.length === q.ev.length && ev.every((v, i) => Math.abs(v - q.ev[i]) <= 0.01)) return facts;
      } catch {}
    }
    return postflopFacts({ node: q.node, ...extra });
  }
  return null;
}

/** Whether pt-server still has the finished solve a hand was analyzed with. */
async function handSolveLoaded(item) {
  const status = await api("status").catch(() => null);
  return !!(status && status.state === "done" && status.solutions?.gto && status.spot?.id === item.spotId && status.board === item.flop);
}

/**
 * How the turn or river card moved your range's equity, for a decision on your solve. A whole hand
 * noted it when the card came; a single decision looks for the card's chance node on its line.
 */
async function liveChange(q) {
  const { hand } = q;
  const street = streetOf(q.board);
  if (!hand.single || street === "flop") return hand.changes?.[street] || null;
  const h = q.key.history;
  for (let k = h.length - 1; k >= 0; k--) {
    const n = await api("node", { history: h.slice(0, k), solution: hand.solution });
    if (n.type === "chance") return cardChange(n, h[k], q.hero);
  }
  return null;
}

async function renderCoach(q) {
  const body = ui.root.querySelector("#dr-coachbody");
  if (!body || q.coachHtml) {
    if (body && q.coachHtml) body.innerHTML = q.coachHtml;
    return;
  }
  const facts = await q.coach;
  if (current !== q) return;
  const expl = CV.explain(facts);
  q.coachHtml = expl ? CV.explanationHtml(expl) : `<p class="meta">The coach has nothing to add for this decision.</p>`;
  const now = ui.root.querySelector("#dr-coachbody");
  if (now) now.innerHTML = q.coachHtml;
}

/** When a saved or reviewed mistake comes back. */
function scheduleNote(q) {
  const st = q.schedule;
  if (!st) return "";
  const when = R.whenText(st.due, Date.now());
  const left = R.DAYS.length + 1 - st.box;
  const text = {
    saved: `Saved to Review mistakes: it comes back ${when}.`,
    up: `Next review ${when}. Answer it right ${left === 1 ? "once more" : `${left} more times`}, spaced out, and it's learned.`,
    early: `Right, but early: it's still due ${when}. A review moves a mistake on once at least half its wait has passed.`,
    down: `It starts over: back ${when}.`,
    learned: "Learned: you've answered it right after every wait, so it won't come back.",
  }[st.step];
  return text ? `<p class="schedule ${st.step}">${text}</p>` : "";
}

/** Against locks or a player type: how the best play differs from GTO with this hand. */
function gtoNote(q) {
  if (q.gtoFreq === undefined) return "";
  if (!q.gtoFreq) return `<p class="vsgto">GTO never has this hand here: it plays it differently earlier in the hand.</p>`;
  const gap = q.freq.reduce((s, f, i) => s + Math.abs(f - q.gtoFreq[i]), 0) / 2;
  if (gap < 0.2) return `<p class="vsgto">GTO plays this hand about the same way here.</p>`;
  const mix = (f) => q.actions.map((a, i) => [a.text, f[i]]).filter(([, x]) => x >= 0.05).sort((a, b) => b[1] - a[1])
    .map(([t, x]) => `${esc(t)} ${pct(x)}`).join(", ");
  const vs = q.hand.typed ? esc(types.typeNoun(q.hand.typed)) : "your locks";
  return `<p class="vsgto">Exploiting ${vs} changes this hand: ${mix(q.freq)}, where GTO plays ${mix(q.gtoFreq)}.</p>`;
}

/** "Call 40%, Raise to 16.2 10%": the other actions the solver mixes in. */
function mixText(q) {
  return q.actions.map((a, i) => (i !== q.bestIndex && q.freq[i] >= 0.02 ? `${a.text} ${pct(q.freq[i])}` : null)).filter(Boolean).join(", ") || "nothing else";
}

async function nextLiveStep(q) {
  const ticket = ++ui.dealing;
  current = null;
  dealingHint(ticket);
  let next;
  try {
    next = await advanceLive(q.hand);
  } catch (e) {
    next = { message: `Lost the hand: ${e.message === "no-server" ? "the solver server isn't running." : e.message}` };
  }
  if (ticket !== ui.dealing) return;
  ui.busy = 0;
  waiting(false);
  if (!next) return deal();
  if (next.message) {
    current = null;
    ui.root.querySelector("#dr-table").innerHTML = `<p class="hint">${esc(next.message)}</p>`;
    return;
  }
  show(next);
}

function openElsewhere(q) {
  const cls = handClass(q.combo);
  if (isPre(q)) ui.hooks.onOpenPreflop({ pack: q.packId, history: q.spot.history, cls });
  else if (q.src === "flops") ui.hooks.onOpenStudy(q.spot.id, q.flop, q.studyPath || q.node.path, cls);
  else {
    const path = q.key.history.map((step, i) => ({ step, label: q.key.labels[i] }));
    ui.hooks.onOpenSolver({ path, solution: q.hand.solution, cls });
  }
}

// ---- The whole range at the decision -------------------------------------------------------

function renderRange(q) {
  const body = ui.root.querySelector("#dr-rangebody");
  if (!body) return;
  if (isPre(q)) return renderPreflopRange(body, q);
  body.innerHTML = `${modeTabsHtml("dr-rmode")}<div class="rangewrap"><div id="dr-grid"></div><div id="dr-cell"></div></div><p id="dr-rnote" class="meta"></p>`;
  const view = ui.rangeView;
  view.focus = handClass(q.combo);
  view.pinned = true;
  body.querySelectorAll("#dr-rmode button").forEach((b) => b.classList.toggle("active", b.dataset.mode === view.mode));
  // Against locks or a player type, the hand detail also shows the class in the GTO solve.
  const compare = q.hand?.solution === "exploit" && q.node.compare?.solution === "gto"
    ? { label: "GTO", node: { ...q.node, hands: q.node.compare.hands }, note: "The GTO row is the whole class in the GTO solve." }
    : null;
  const draw = () => renderNodeView(
    { grid: body.querySelector("#dr-grid"), detail: body.querySelector("#dr-cell"), range: body.querySelector("#dr-rnote") },
    q.node, view, { board: q.board, name: (p) => esc(q.names[p]), compare },
  );
  wireModeTabs(body.querySelector("#dr-rmode"), view, draw);
  draw();
}

function renderPreflopRange(body, q) {
  const { spot } = q;
  const { node, reach } = spot;
  body.innerHTML = `<div class="rangewrap"><div id="dr-grid"></div><div id="dr-cell"></div></div>
    <p class="meta">Bar height is how often each hand gets here; the colors are how it plays. ${pf.SEATS[spot.seat]} plays
      ${pct(pf.rangeCombos(reach) / 1326, 1)} of hands at this point.</p>`;
  let focus = pf.CLASSES[q.c];
  const detail = (cls) => {
    const el = body.querySelector("#dr-cell");
    const c = pf.CLASS_INDEX.get(cls);
    if (reach[c] < 1e-4) {
      el.innerHTML = `<h3>${cls}</h3><p class="hint">${pf.SEATS[spot.seat]} never gets here with ${cls}.</p>`;
      return;
    }
    const fr = pf.classFreqs(node, c);
    const ev = pf.classEvs(node, c);
    const best = Math.max(...ev);
    el.innerHTML = `<h3>${cls}${cls === pf.CLASSES[q.c] ? " <small>your hand</small>" : ""}</h3>
      <table class="combos"><thead><tr><th>Action</th><th>Freq</th><th>EV</th></tr></thead>
      <tbody>${node.a.map((a, i) => `<tr><td><i style="background:${pf.actionColor(node.a, i)}"></i>${esc(pfActionText(spot, i))}</td>
        <td>${pct(fr[i])}</td><td class="${ev[i] === best ? "best" : ""}">${ev[i] >= 0 ? "+" : ""}${ev[i].toFixed(2)}</td></tr>`).join("")}</tbody></table>`;
  };
  const draw = () => renderGrid(body.querySelector("#dr-grid"), {
    selected: focus,
    cell: (cls) => {
      const c = pf.CLASS_INDEX.get(cls);
      if (reach[c] < 1e-4) return null;
      return { fill: reach[c], segments: pf.classFreqs(node, c).map((f, i) => ({ color: pf.actionColor(node.a, i), frac: f })) };
    },
    onHover: (cls) => detail(cls),
    onClick: (cls) => {
      focus = cls;
      draw();
      detail(cls);
    },
  });
  body.querySelector("#dr-grid").onmouseleave = () => detail(focus);
  draw();
  detail(focus);
}

// ---- End of a hand played on your solve ----------------------------------------------------

function renderHandSummary(q) {
  const { hand } = q;
  const table = ui.root.querySelector("#dr-table");
  const hero = hand.hero;
  const villain = hand.villain;
  const last = hand.steps.at(-1);
  let ending = "";
  if (last?.type === "act" && last.action.type === "fold") {
    if (last.player !== hero) ending = `${esc(hand.names[villain])} folds. You win the pot.`;
    else ending = last.chosen ? "The hand ends there, since the solver folds your hand." : "You fold.";
  } else if (splitCards(hand.board).length === 5) {
    const sd = showdown(hand.combos[hero], hand.combos[villain], hand.board);
    ending = `${esc(hand.names[villain])} shows ${cardsHtml(hand.combos[villain], "tiny")}. ${
      sd.winner === 0 ? `Split pot, both with ${sd.names[0]}.` : sd.winner > 0 ? `You win with ${sd.names[0]}.` : `${esc(hand.names[villain])} wins with ${sd.names[1]}.`}`;
  }
  if (hand.lostTrack) ending = "The hand stops here: the solver's lines don't reach your hand any more.";
  const total = hand.decisions.reduce((s, d) => s + d.lossBb, 0);
  const rows = hand.decisions.map((d) => `<tr><td>${cap(d.street)}</td><td>${esc(d.chose)}</td><td>${esc(d.best)}</td>
    <td><span class="mark ${d.grade.cls}">${MARK[d.grade.cls]}</span> ${d.grade.label}</td><td>${d.lossBb.toFixed(2)}</td></tr>`).join("");
  table.innerHTML = `
    <p class="spotname">${esc(hand.names.oop)} vs ${esc(hand.names.ip)} · hand over</p>
    <div class="board">${cardsHtml(hand.board, "big")}</div>
    ${handLog(hand.steps, { hero, names: hand.names }, hand.status.board)}
    <p class="line">${ending}</p>
    <div class="hero"><span>You were <b>${esc(hand.names[hero])}</b> with</span><div class="hole">${cardsHtml(hand.combos[hero], "big")}</div></div>
    <table class="combos result">
      <thead><tr><th>Street</th><th>You</th><th>Best</th><th>Grade</th><th>EV lost</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <p class="meta">EV lost this hand: <b>${total.toFixed(2)}bb</b>. The result of one hand is luck; the EV you lose is what costs you over time.</p>
    <div class="next"><button id="dr-next" class="primary">Next hand <kbd>Space</kbd></button></div>
    <details class="coach" id="dr-review" ${ui.coachOpen ? "open" : ""}>
      <summary>Coach's review, street by street</summary>
      <div id="dr-reviewbody"><p class="meta">Working it out…</p></div>
    </details>`;
  table.querySelector("#dr-next").onclick = () => deal();
  const review = table.querySelector("#dr-review");
  review.ontoggle = () => (ui.coachOpen = review.open);
  renderReview(q);
}

/** Each of your decisions in a finished hand: the coach's verdict and why, with the rest a click away. */
async function renderReview(q) {
  const facts = await Promise.all(q.hand.decisions.map((d) => d.coach || null));
  if (current !== q) return;
  const body = ui.root.querySelector("#dr-reviewbody");
  if (!body) return;
  const parts = q.hand.decisions.map((d, i) => {
    const expl = CV.explain(facts[i]);
    const head = `<h4>${cap(d.street)}: you ${esc(d.chose.toLowerCase())} <span class="mark ${d.grade.cls}" title="${d.grade.label}">${MARK[d.grade.cls]}</span></h4>`;
    if (!expl) return `<div class="coach-step">${head}<p class="meta">The coach couldn't explain this one.</p></div>`;
    const why = expl.items.filter((it) => it.key === "why" || it.key === "caution");
    const rest = expl.items.filter((it) => it.key !== "why" && it.key !== "caution");
    return `<div class="coach-step">${head}
      ${CV.explanationHtml({ headline: expl.headline, items: why })}
      ${rest.length ? `<details class="coach-more"><summary>Board, ranges, sizing and more</summary>${CV.explanationHtml({ headline: "", items: rest }, { headline: false })}</details>` : ""}
    </div>`;
  });
  body.innerHTML = parts.join("") || `<p class="meta">No decisions to review.</p>`;
}

// ---- Stats, recent decisions and leaks -----------------------------------------------------

function statBlock(t) {
  const n = t?.n || 0;
  return `<div class="stats">
    <div><b>${n}</b><span>decisions</span></div>
    <div><b>${n ? Math.round((t.correct / n) * 100) : 0}%</b><span>correct</span></div>
    <div><b>${n ? (t.loss / n).toFixed(2) : "0.00"}</b><span>bb lost per decision</span></div>
    <div><b>${n ? (t.lossPct / n).toFixed(1) : "0.0"}%</b><span>of the pot lost per decision</span></div>
  </div>`;
}

function renderStats() {
  const el = ui.root.querySelector("#dr-stats");
  const name = SOURCES.find(([id]) => id === settings.source)[1];
  el.innerHTML = `
    <h3 class="statshead">This session <button class="link" id="dr-summary">Summary</button></h3>
    ${statBlock(session)}
    <h3 class="statshead">${name}, all time</h3>
    ${statBlock(data.totals[settings.source])}
    <p class="statlinks">${ui.hooks.onOpenProgress ? `<button class="link" id="dr-progress">Your progress</button>` : ""}<button class="link" id="dr-newsession">New session</button><button class="link" id="dr-reset">Reset all stats</button></p>`;
  el.querySelector("#dr-progress")?.addEventListener("click", () => ui.hooks.onOpenProgress());
  el.querySelector("#dr-newsession").onclick = () => {
    session = newSession();
    renderStats();
  };
  el.querySelector("#dr-summary").onclick = () => renderSessionSummary();
  el.querySelector("#dr-reset").onclick = () => {
    if (!el.querySelector("#dr-reset").dataset.armed) {
      const b = el.querySelector("#dr-reset");
      b.dataset.armed = "1";
      b.textContent = "Click again to erase every stat and mistake";
      return;
    }
    data = emptyStore();
    session = newSession();
    saveStore();
    renderStats();
    renderSide();
    renderMistakeCount();
  };
}

/** The situation of a decision; hands against a player type get their own rows. */
function leakKey(e) {
  return situationKey(e, (id) => types.profileById(id)?.name || id);
}

function leakRows(entries) {
  const map = new Map();
  for (const e of entries) {
    if (!hasSituation(e)) continue;
    const { id, label } = leakKey(e);
    let r = map.get(id);
    if (!r) map.set(id, (r = { id, label, n: 0, ok: 0, loss: 0 }));
    r.n += 1;
    r.ok += e.ok ?? (e.grade === "Correct" ? 1 : 0);
    r.loss += e.loss;
  }
  return [...map.values()].sort((a, b) => b.loss - a.loss);
}

function leakTable(rows) {
  return `<table class="combos leaks"><thead><tr><th>Situation</th><th>Decisions</th><th>Correct</th><th>bb lost each</th><th>bb lost</th></tr></thead>
    <tbody>${rows.map((r) => `<tr><td>${esc(r.label)}</td><td>${r.n}</td>
      <td>${Math.round((r.ok / r.n) * 100)}%</td><td>${(r.loss / r.n).toFixed(2)}</td><td>${r.loss.toFixed(1)}</td></tr>`).join("")}</tbody></table>`;
}

function renderSide() {
  renderTabs();
  const el = ui.root.querySelector("#dr-sidebody");
  if (ui.side === "leaks") {
    const rows = leakRows(data.log);
    const most = Math.max(1e-9, ...rows.map((r) => r.loss));
    el.innerHTML = rows.length
      ? `<p class="hint">Your last ${data.log.length} decisions by situation, the ones costing you the most EV first. Click one to drill it.</p>
        <ol class="leaklist">${rows.map((r) => `<li data-leak="${r.id}" title="Drill this">
          <div><b>${esc(r.label)}</b><span>${r.loss >= 0.05 ? `−${r.loss.toFixed(1)}bb` : "0bb"}</span></div>
          <div class="freqbar"><span style="width:${(r.loss / most) * 100}%;background:var(--bad)"></span></div>
          <small>${r.n} decision${r.n === 1 ? "" : "s"} · ${Math.round((r.ok / r.n) * 100)}% correct · ${(r.loss / r.n).toFixed(2)}bb lost each</small>
        </li>`).join("")}</ol>`
      : `<p class="hint">Answer a few hands and the situations where you lose the most EV show up here.</p>`;
    el.querySelector(".leaklist")?.addEventListener("click", (e) => {
      const id = e.target.closest("li")?.dataset.leak;
      if (id) drillLeak(id);
    });
    return;
  }
  el.innerHTML = data.recent.length
    ? `<ol class="history">${data.recent.map((h) => `<li class="${h.cls}">
        <span>${cardsHtml(h.combo, "tiny")}${h.board ? ` on ${cardsHtml(h.board, "tiny")}` : ""}</span>
        <span class="meta">${esc(h.title)}</span>
        <span>${esc(h.chose)} · ${h.grade}${h.loss >= 0.005 ? `, −${h.loss.toFixed(2)}bb` : ""}</span></li>`).join("")}</ol>`
    : `<p class="hint">Your answers show up here.<span class="keys-hint"> Keys 1 to 9 pick an action, Space deals the next hand.</span></p>`;
}

/** Sets up the drill for one situation from the leak report. */
function drillLeak(id) {
  leakSettings(id);
  saveSettings();
  refresh();
}

/** The settings that deal one situation of the leak report (an id from `leakKey`). */
function leakSettings(id) {
  const [kind, a, b, vs] = id.split("|");
  if (settings.source === "hands" && !vs && handsCache.pool?.some((x) => handLeak(x) === id)) {
    Object.assign(settings.hands, { leak: id, only: null, streets: "both" });
  } else if (kind === "pre") {
    settings.source = "preflop";
    Object.assign(settings.preflop, { cats: [a], seat: pf.SEATS[+b], line: null });
  } else if (vs) {
    settings.source = "live";
    Object.assign(settings.live, { streets: [a], only: null, opponent: types.profileById(vs) ? vs : "exploit" });
  } else if (a === "flop") {
    settings.source = "flops";
    const map = { first: ["oop", "first"], checked: ["ip", "first"], bet: ["both", "facing"], raise: ["both", "facing"] };
    [settings.flops.seat, settings.flops.depth] = map[b];
  } else {
    settings.source = "live";
    Object.assign(settings.live, { streets: [a], only: null });
  }
  settings.mode = "new";
}

function renderSessionSummary() {
  const table = ui.root.querySelector("#dr-table");
  ++ui.dealing;
  waiting(false);
  const ds = session.decisions;
  if (!ds.length) {
    current = null;
    table.innerHTML = `<p class="hint">No decisions yet this session.</p><div class="next"><button id="dr-next" class="primary">Deal a hand <kbd>Space</kbd></button></div>`;
    table.querySelector("#dr-next").onclick = () => deal();
    current = { summary: true };
    return;
  }
  const worst = ds.filter((d) => d.cls !== "good").sort((a, b) => b.loss - a.loss).slice(0, 8);
  const grades = ["Correct", "Small mistake", "Mistake", "Blunder"];
  current = { summary: true };
  table.innerHTML = `
    <p class="spotname">Session summary</p>
    ${statBlock(session)}
    <div class="gradebar">${grades.map((g) => `<span class="g-${g.replace(" ", "-").toLowerCase()}">${session.counts[g] || 0} ${g.toLowerCase()}${(session.counts[g] || 0) === 1 || g === "Correct" ? "" : "s"}</span>`).join("")}</div>
    <p class="meta">You lost <b>${session.loss.toFixed(2)}bb</b> in EV over ${ds.length} decisions${ds.length >= 20 ? `, about ${((session.loss / ds.length) * 100).toFixed(0)}bb per 100 decisions` : ""}.</p>
    ${worst.length ? `<h3>Your costliest decisions</h3>
      <table class="combos"><thead><tr><th>Hand</th><th>Spot</th><th>You</th><th>Best</th><th>EV lost</th></tr></thead>
      <tbody>${worst.map((d) => `<tr><td>${cardsHtml(d.combo, "tiny")}${d.board ? ` ${cardsHtml(d.board, "tiny")}` : ""}</td><td>${esc(d.title)}</td>
        <td>${esc(d.chose)}</td><td>${esc(d.best)}</td><td>${d.loss.toFixed(2)}</td></tr>`).join("")}</tbody></table>` : `<p>No mistakes this session.</p>`}
    <h3>By situation</h3>
    ${leakTable(leakRows(ds.map((d) => ({ src: d.src, ...d.leak, loss: d.loss, grade: d.grade }))))}
    <div class="next"><button id="dr-next" class="primary">Keep drilling <kbd>Space</kbd></button></div>`;
  table.querySelector("#dr-next").onclick = () => deal();
}
