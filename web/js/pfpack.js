// Reading a preflop solution: a pack from web/data/preflop/ or the local server's last solve.
// Walks the action tree and keeps every seat's range (the chance each hand class plays to the
// current point) along the way.
//
// Pack format (written by solver/src/preflop/report.rs, pack_json):
//   {format: "pt-preflop-1", config, iterations, exploitability_mbb, ev[6], nodes: [...]}
//   decision: {s: seat, a: [[kind, to], ...], c: [child ids], f: [[169 per-mille freqs] per action],
//              v: [[169 EVs in hundredths of a bb, compared with folding] per action]}
//   fold:     {t: "fold", s: winner}
//   flop:     {t: "flop", p: [seats in postflop order], pot, rake, spr}
//   cut:      {cut: true}  (a line too rare to keep in a precomputed pack)

import { gridClass, classCombos } from "./cards.js";

export const SEATS = ["UTG", "HJ", "CO", "BTN", "SB", "BB"];
/** The 169 classes in the solver's order: row * 13 + col of the grid. */
export const CLASSES = Array.from({ length: 169 }, (_, i) => gridClass(Math.floor(i / 13), i % 13));
export const COMBOS = CLASSES.map(classCombos);
export const CLASS_INDEX = new Map(CLASSES.map((c, i) => [c, i]));

const num = (x) => String(Math.round(x * 100) / 100);

export function actionLabel(kind, to, level) {
  switch (kind) {
    case "fold": return "Fold";
    case "check": return "Check";
    case "call": return level === 0 ? "Limp" : "Call";
    case "raise": return `Raise ${num(to)}`;
    case "allin": return `All-in ${num(to)}`;
    default: return kind;
  }
}

/** Fold blue, check and call green, raises from orange to red by size, all-in dark red. */
export function actionColor(actions, i) {
  const kind = actions[i][0];
  if (kind === "fold") return "var(--act-fold)";
  if (kind === "check" || kind === "call") return "var(--act-passive)";
  if (kind === "allin") return "var(--act-allin)";
  const raises = actions.map((a, j) => (a[0] === "raise" ? j : -1)).filter((j) => j >= 0);
  return ["var(--act-agg-1)", "var(--act-agg-2)", "var(--act-agg-3)"][Math.min(raises.indexOf(i), 2)];
}

/** A hand class's action frequencies at a decision (all zero if it never gets there). */
export function classFreqs(node, c) {
  let sum = 0;
  for (const f of node.f) sum += f[c];
  return node.f.map((f) => (sum > 0 ? f[c] / sum : 0));
}

/** A hand class's EV for each action, in bb compared with folding. */
export function classEvs(node, c) {
  return node.v.map((v) => v[c] / 100);
}

/** How often the whole range takes each action, weighted by combos and reach. */
export function actionFrequencies(node, reach) {
  const out = node.a.map(() => 0);
  let total = 0;
  for (let c = 0; c < 169; c++) {
    const w = COMBOS[c] * reach[c];
    if (!w) continue;
    const fr = classFreqs(node, c);
    for (let i = 0; i < out.length; i++) out[i] += w * fr[i];
    total += w;
  }
  return out.map((x) => x / (total || 1));
}

/** Combos in a range. */
export function rangeCombos(reach) {
  let n = 0;
  for (let c = 0; c < 169; c++) n += COMBOS[c] * reach[c];
  return n;
}

/** A range in solver syntax: "AA,AKs,AQs:0.62". */
export function rangeString(reach) {
  const parts = [];
  for (let c = 0; c < 169; c++) {
    const w = reach[c];
    if (w < 0.0005) continue;
    parts.push(w >= 0.9995 ? CLASSES[c] : `${CLASSES[c]}:${+w.toFixed(3)}`);
  }
  return parts.join(",");
}

/** What each seat has posted before the cards: the blinds, and a straddle from UTG. */
export function posted(config = {}) {
  const out = [0, 0, 0, 0, 0.5, 1];
  if (config.straddle_bb > 0) out[0] = config.straddle_bb;
  return out;
}

/** The antes: dead money in the pot that counts toward no one's bet. */
export function deadMoney(config = {}) {
  const i = SEATS.indexOf(String(config.start_seat || "UTG").toUpperCase());
  const dealt = 6 - (i < 0 ? 0 : i);
  return (config.ante_bb || 0) * dealt + (config.bb_ante_bb || 0);
}

/** The ante a seat posts (its share of the dead money). */
export function anteOf(config = {}, seat) {
  return (config.ante_bb || 0) + (seat === 5 ? config.bb_ante_bb || 0 : 0);
}

/** The pot at a point of a walk: everyone's bets plus the antes. */
export const potOf = (at) => at.invested.reduce((a, b) => a + b, 0) + (at.dead || 0);

export function firstSeat(pack) {
  const i = SEATS.indexOf(String(pack.config.start_seat || "UTG").toUpperCase());
  return i < 0 ? 0 : i;
}

/**
 * The state after following `history` (action indexes) from the root:
 * {id, node, reach[6], invested[6], dead, folded: Set, line: [{seat, label, kind, to, id, step}], level, bet}.
 * `invested` is what each seat has bet (blinds and straddle included), `dead` the antes.
 * Returns null if the line isn't in the pack.
 */
export function walk(pack, history) {
  const reach = Array.from({ length: 6 }, () => new Float32Array(169).fill(1));
  const invested = posted(pack.config);
  const dead = deadMoney(pack.config);
  const folded = new Set();
  for (let s = 0; s < firstSeat(pack); s++) folded.add(s);
  let id = 0;
  let level = 0;
  let bet = Math.max(1, invested[0]);
  const line = [];
  for (const step of history) {
    const node = pack.nodes[id];
    if (!node || node.t || node.cut || step >= node.a.length) return null;
    const [kind, to] = node.a[step];
    line.push({ seat: node.s, kind, to, label: actionLabel(kind, to, level), id, step });
    const r = reach[node.s];
    for (let c = 0; c < 169; c++) if (r[c]) r[c] *= classFreqs(node, c)[step];
    if (kind === "fold") folded.add(node.s);
    else if (kind !== "check") invested[node.s] = to;
    if (kind === "raise" || kind === "allin") {
      level++;
      bet = to;
    }
    id = node.c[step];
  }
  return { id, node: pack.nodes[id], reach, invested, dead, folded, line, level, bet };
}

/** Follows (seat, kind) steps, folding every seat in between: the action indexes, or null. */
export function findLine(pack, steps) {
  const history = [];
  let id = 0;
  for (const [seat, kind] of steps) {
    for (;;) {
      const n = pack.nodes[id];
      if (!n || n.t || n.cut) return null;
      const i = n.s === seat ? n.a.findIndex((a) => a[0] === kind) : n.a.findIndex((a) => a[0] === "fold");
      if (i < 0) return null;
      history.push(i);
      id = n.c[i];
      if (n.s === seat) break;
    }
  }
  return history;
}

/** The decision where `seat` first acts after `steps` (folding everyone in between). */
export function lineTo(pack, steps, seat) {
  const h = findLine(pack, [...steps, [seat, "fold"]]);
  return h ? h.slice(0, -1) : null;
}

/**
 * The spots where most of the money is won and lost, which published charts give numbers for:
 * [id, name, steps to the decision, acting seat]. scripts/calibration/preflop_check.py measures
 * the same ones.
 */
export const CHECKS = [
  ["btn_open", "BTN opens", [], 3],
  ["sb_open", "SB opens", [], 4],
  ["co_open", "CO opens", [], 2],
  ["bb_vs_btn", "BB vs a BTN open", [[3, "raise"]], 5],
  ["sb_vs_btn", "SB vs a BTN open", [[3, "raise"]], 4],
  ["bb_vs_sb", "BB vs a SB open", [[4, "raise"]], 5],
  ["btn_vs_bb_3bet", "BTN vs a BB 3-bet", [[3, "raise"], [5, "raise"]], 3],
  ["btn_vs_sb_3bet", "BTN vs a SB 3-bet", [[3, "raise"], [4, "raise"]], 3],
  ["sb_vs_bb_3bet", "SB vs a BB 3-bet", [[4, "raise"], [5, "raise"]], 4],
];

/**
 * How a chart plays the CHECKS spots, by combos of the acting seat's range:
 * [{id, name, history, fold, call, raise, play}] (raise includes all-in, play is call + raise).
 * Spots the chart doesn't have are left out.
 */
export function chartChecks(pack) {
  const out = [];
  for (const [id, name, steps, seat] of CHECKS) {
    const history = lineTo(pack, steps, seat);
    const at = history && walk(pack, history);
    if (!at || at.node.t || at.node.cut) continue;
    const freqs = actionFrequencies(at.node, at.reach[seat]);
    const sum = (kinds) => at.node.a.reduce((t, a, i) => t + (kinds.includes(a[0]) ? freqs[i] : 0), 0);
    const fold = sum(["fold"]);
    out.push({ id, name, history, fold, call: sum(["call", "check"]), raise: sum(["raise", "allin"]), play: 1 - fold });
  }
  return out;
}

/** The line as text without the folds: "UTG Raise 2.5, BB Call". */
export function lineText(line) {
  const steps = line.filter((s) => s.kind !== "fold").map((s) => `${SEATS[s.seat]} ${s.label}`);
  return steps.length ? steps.join(", ") : "Folded to";
}

/** "open", "3-bet", "call": what one step of a preflop line was ({kind, level, limpers}). */
export function stepNoun(st) {
  if (st.kind === "raise") return st.level === 0 ? (st.limpers ? "raise" : "open") : `${st.level + 2}-bet`;
  if (st.kind === "call") return st.level === 0 ? "limp" : "call";
  return st.kind === "allin" ? "all-in" : st.kind;
}

/**
 * A short name for a preflop decision: "CO first in", "BB vs BTN open", "BTN open, BB 3-bet,
 * BTN to act". `steps` are the line's steps ({seat, kind, level, limpers}), `seat` the one to act.
 */
export function spotName(steps, seat) {
  const acts = steps.filter((st) => st.kind !== "fold");
  if (!acts.length) return `${SEATS[seat]} first in`;
  const list = acts.map((st) => `${SEATS[st.seat]} ${stepNoun(st)}`).join(", ");
  return acts.some((st) => st.seat === seat) ? `${list}, ${SEATS[seat]} to act` : `${SEATS[seat]} vs ${list}`;
}

/** The situation of a preflop decision, as the Drill names it: open, vsopen, squeeze, vs3b or vs4b. */
export function spotCat(level, callers, limpers) {
  if (level === 0) return limpers ? "vsopen" : "open";
  if (level === 1) return callers ? "squeeze" : "vsopen";
  return level === 2 ? "vs3b" : "vs4b";
}

/** Short config description: "100bb, 2.5bb opens, no rake". */
export function configSummary(cfg) {
  const rake = cfg.rake?.rate ? `${+(cfg.rake.rate * 100).toFixed(2)}% rake${cfg.rake.cap_bb ? ` capped at ${cfg.rake.cap_bb}bb` : ""}` : "no rake";
  const start = cfg.start_seat && cfg.start_seat.toUpperCase() !== "UTG" ? `, folded to the ${cfg.start_seat.toUpperCase()}` : "";
  const straddle = cfg.straddle_bb > 0 ? `, ${cfg.straddle_bb}bb straddle` : "";
  const antes = [cfg.ante_bb > 0 ? `${cfg.ante_bb}bb ante each` : "", cfg.bb_ante_bb > 0 ? `${cfg.bb_ante_bb}bb big blind ante` : ""].filter(Boolean).join(", ");
  return `${cfg.stack_bb}bb${straddle}${antes ? `, ${antes}` : ""}, ${cfg.open_bb}bb opens, SB ${cfg.sb_limp ? "limps or raises" : "raises or folds"}, ${rake}${start}`;
}
