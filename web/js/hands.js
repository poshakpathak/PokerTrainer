// Your own hands against the solver. Every preflop decision is found in a Preflop solver chart
// and graded by the EV it lost there; a hand that sees a flop heads-up becomes a spot to solve
// on the local pt-server, and the decisions after the flop are graded in that solve.
//
// Bet sizes that aren't in the chart are taken as the nearest size it has (an open to 3bb is
// played as the chart's 2.5bb open), and a line the chart doesn't have (a limp in a chart
// without limps, a cold call of a 3-bet) ends the grading there, with the reason.

import * as pf from "./pfpack.js";
import { handClass } from "./cards.js";
import { grade, GRADES } from "./progress.js";
import { actionRange, cardChange, postflopFacts } from "./coach.js";

export const STREETS = ["preflop", "flop", "turn", "river"];
const CARD_RANKS = "23456789TJQKA";
const CARD_SUITS = "cdhs"; // pt-server's card ids are 4 * rank + suit, clubs first
const SIZE_NOTE = Math.log(1.25); // sizes further than this from the chart's get a note

const r2 = (x) => Math.round(x * 100) / 100;
const r3 = (x) => Math.round(x * 1000) / 1000;
const num = (x) => String(r2(x));

export const cardId = (c) => 4 * CARD_RANKS.indexOf(c[0]) + CARD_SUITS.indexOf(c[1]);

// ---- Seats -----------------------------------------------------------------------------------

/**
 * Every dealt-in player's seat in 6-max terms: {byName: {name: {pos, chart}}, n, problem}.
 * `chart` is the chart seat (0 UTG .. 5 BB), or -1 for the extra early seats of a full-ring
 * table. `problem` says why the hand can't be graded against a 6-max chart (heads-up, a
 * straddle, ...); the seats are still filled in when they can be.
 */
export function positions(hand) {
  const active = hand.players.filter((p) => p.active).sort((a, b) => a.seat - b.seat);
  const out = { byName: {}, n: active.length, problem: null };
  if (active.length < 2) return { ...out, problem: "Fewer than two players were dealt in." };
  const order = [...active.filter((p) => p.seat > hand.button), ...active.filter((p) => p.seat <= hand.button)];
  const btn = order.at(-1);
  if (btn.seat !== hand.button) return { ...out, problem: "Nobody was on the button (a dead button)." };
  if (order.length === 2) return { ...out, problem: "Heads-up: the charts are for 6-max." };
  const posted = (p, ...kinds) => hand.posts.some((x) => x.name === p.name && kinds.includes(x.kind));
  let k = 0;
  const sb = posted(order[0], "sb") ? order[k++] : null;
  const bb = order[k++];
  if (!posted(bb, "bb", "both")) return { ...out, problem: "The blinds weren't posted in the usual seats." };
  const mid = order.slice(k, -1);
  mid.forEach((p, i) => {
    const fromEnd = mid.length - 1 - i; // 0 is the CO
    const chart = fromEnd <= 2 ? 2 - fromEnd : -1;
    out.byName[p.name] = { pos: chart >= 0 ? pf.SEATS[chart] : `EP${i + 1}`, chart };
  });
  out.byName[btn.name] = { pos: "BTN", chart: 3 };
  if (sb) out.byName[sb.name] = { pos: "SB", chart: 4 };
  out.byName[bb.name] = { pos: "BB", chart: 5 };
  // A straddle from the 6-max UTG seat is in the straddle charts; any other extra blind isn't.
  const extra = hand.posts.filter((x) => ["bb", "both", "straddle", "sb"].includes(x.kind) && x.name !== bb.name && x.name !== sb?.name);
  const straddle = extra.length === 1 && extra[0].kind === "straddle" ? extra[0] : null;
  if (straddle && out.byName[straddle.name]?.chart === 0) out.straddle = straddle.amount;
  else if (straddle) out.problem = "A straddle from a seat the charts never straddle from: they have the UTG of a 6-handed table straddle.";
  else if (extra.length) out.problem = extra.some((x) => x.kind === "straddle") ? "More than one straddle or extra blind." : "Someone posted an extra blind.";
  out.antes = r2(hand.posts.filter((x) => x.kind === "ante").reduce((t, x) => t + x.amount, 0));
  return out;
}

/** The hero's seat name ("BTN", "EP1"), or "?". */
export function heroPos(hand, pos = positions(hand)) {
  return pos.byName[hand.hero]?.pos || "?";
}

// ---- Money in --------------------------------------------------------------------------------

/** What every player put in on each street, in bb, and the dead money (antes, dead blinds). */
export function commitments(hand) {
  const per = [new Map(), new Map(), new Map(), new Map()];
  const dead = new Map();
  const put = (m, n, x) => m.set(n, Math.max(m.get(n) || 0, x));
  for (const p of hand.posts) {
    if (p.kind === "sb" || p.kind === "bb" || p.kind === "straddle") put(per[0], p.name, p.amount);
    else if (p.kind === "both") {
      put(per[0], p.name, Math.min(1, p.amount));
      dead.set(p.name, (dead.get(p.name) || 0) + Math.max(0, p.amount - 1));
    } else dead.set(p.name, (dead.get(p.name) || 0) + p.amount);
  }
  for (const a of hand.actions) put(per[a.street], a.name, a.to);
  return { per, dead };
}

/** The pot when `street` starts, and each player's stack behind then. */
export function streetStart(hand, street) {
  const { per, dead } = commitments(hand);
  let pot = 0;
  const behind = {};
  for (const p of hand.players) behind[p.name] = p.stack - (dead.get(p.name) || 0);
  for (const [n, x] of dead) pot += x;
  for (let s = 0; s < street; s++) {
    for (const [n, x] of per[s]) {
      pot += x;
      behind[n] -= x;
    }
  }
  return { pot: r2(pot), behind };
}

// ---- Preflop ---------------------------------------------------------------------------------

/**
 * Picks the chart for a hand: the closest stack depth (what the hero can win or lose), with
 * rake when the game is raked. `charts` are {id, pack} with the pack loaded. `raked` says whether
 * the stake takes rake (measured from all its hands, rake.js); without it, the hand's own rake
 * decides, which misses raked games where hands that end before the flop aren't raked.
 */
export function chooseChart(hand, charts, { raked } = {}) {
  if (!charts.length) return null;
  const me = hand.players.find((p) => p.name === hand.hero);
  const others = hand.players.filter((p) => p.active && p.name !== hand.hero).map((p) => p.stack);
  const eff = Math.max(1, Math.min(me?.stack || 100, Math.max(0, ...others) || 100));
  raked ??= hand.rake > 0 || hand.pot === 0;
  const blinds = hand.posts ? positions(hand) : {};
  let best = null;
  for (const c of charts) {
    const cfg = c.pack.config;
    const depth = Math.abs(Math.log(eff / cfg.stack_bb));
    const rakeMiss = (cfg.rake?.rate > 0) === raked ? 0 : 0.35;
    // A straddle changes every range, antes less so: a chart that gets either wrong comes last.
    const straddleMiss = !blinds.straddle === !(cfg.straddle_bb > 0) ? 0 : 3;
    const anteMiss = !blinds.antes === !(pf.deadMoney(cfg) > 0) ? 0 : 1.5;
    const score = depth + rakeMiss + straddleMiss + anteMiss;
    if (!best || score < best.score) best = { score, chart: c };
  }
  return best.chart;
}

/** Chart action index for a preflop action of the hand, or -1 if the chart has nothing like it. */
function mapPreflop(node, a) {
  const kinds = node.a.map((x) => x[0]);
  if (a.kind === "fold") return kinds.indexOf("fold");
  if (a.kind === "check") return kinds.indexOf("check");
  if (a.kind === "call") return kinds.indexOf("call");
  const aggr = node.a.map((x, i) => [x, i]).filter(([x]) => x[0] === "raise" || x[0] === "allin");
  if (!aggr.length) return -1;
  if (a.allin && kinds.includes("allin")) return kinds.indexOf("allin");
  let best = -1;
  let bestD = Infinity;
  for (const [[, to], i] of aggr) {
    const d = Math.abs(Math.log(a.to / to));
    if (d < bestD) [best, bestD] = [i, d];
  }
  return best;
}

/** "Raise to 2.5", "Call 1.5", "Limp 1": a chart action, as the Drill words it. */
export function chartActionText(kind, to, toCall, level) {
  switch (kind) {
    case "fold": return "Fold";
    case "check": return "Check";
    case "call": return `${level === 0 ? "Limp" : "Call"} ${num(toCall)}`;
    case "raise": return `Raise to ${num(to)}`;
    case "allin": return `All-in ${num(to)}`;
    default: return kind;
  }
}

/**
 * "limps 1bb", "calls 2.5bb", "raises to 10bb": what a player did, in words ("raise to 10bb"
 * with `you`). `level` is how many raises came before, preflop, so a call of the blind is a limp.
 */
export function actionWords(a, level = 1, you = false) {
  const v = (verb) => (you ? verb : `${verb}s`);
  const allin = a.allin ? " (all-in)" : "";
  switch (a.kind) {
    case "fold": return v("fold");
    case "check": return v("check");
    case "call": return `${v(a.street === 0 && level === 0 ? "limp" : "call")} ${num(a.amount)}bb${allin}`;
    case "bet": return `${v("bet")} ${num(a.amount)}bb${allin}`;
    case "raise": return `${you ? "raise" : "raises"} to ${num(a.to)}bb${allin}`;
    default: return a.kind;
  }
}

/**
 * Plays the hand's preflop through a chart: every decision of the hero's is graded by the EV it
 * loses against the chart's best action for the hand.
 *
 * Returns {decisions, notes, reason, flop}:
 *   decisions  [{i (index in hand.actions), street: 0, history (chart line to the decision),
 *               seat, cat, spot, cls, actions, labels, chosen, best, freq, ev, loss, lp, pot,
 *               grade, g, ok, graded}]; `graded: false` with `why` when the chart never gets
 *               there with this hand (an earlier action took it off the chart's line)
 *   notes      sizes taken as the chart's nearest size
 *   reason     why the grading stopped before the hand's preflop was over, or null
 *   flop       {history, players (chart seats, out of position first), pot} when the chart's line
 *              reaches a flop
 */
export function gradePreflop(hand, pack) {
  const out = { decisions: [], notes: [], reason: null, flop: null };
  const pos = positions(hand);
  if (pos.problem) return { ...out, reason: pos.problem };
  const me = pos.byName[hand.hero];
  if (!me) return { ...out, reason: "You weren't dealt in." };
  const first = pf.firstSeat(pack);
  if (me.chart < first) return { ...out, reason: me.chart < 0 ? "You were in an early full-ring seat: the charts are for 6-max." : `The chart starts at the ${pf.SEATS[first]}.` };
  const cfg = pack.config;
  if (pos.straddle && !(cfg.straddle_bb > 0)) return { ...out, reason: "A straddle, and this chart has none: pick a straddle chart." };
  if (!pos.straddle && cfg.straddle_bb > 0) return { ...out, reason: "This chart has a straddle and the hand has none." };
  if (pos.antes && !(pf.deadMoney(cfg) > 0)) return { ...out, reason: "Antes, and this chart has none: pick an ante chart." };
  if (!pos.antes && pf.deadMoney(cfg) > 0) return { ...out, reason: "This chart has antes and the hand has none." };
  if (pos.straddle && Math.abs(Math.log(pos.straddle / cfg.straddle_bb)) > SIZE_NOTE) out.notes.push(`The straddle was ${num(pos.straddle)}bb; graded with the chart's ${num(cfg.straddle_bb)}bb.`);
  if (pos.antes && Math.abs(Math.log(pos.antes / pf.deadMoney(cfg))) > SIZE_NOTE) out.notes.push(`The antes came to ${num(pos.antes)}bb; graded with the chart's ${num(pf.deadMoney(cfg))}bb.`);
  const c = pf.CLASS_INDEX.get(handClass(hand.cards));
  const seatName = new Map();
  for (const [name, p] of Object.entries(pos.byName)) if (p.chart >= first) seatName.set(p.chart, name);
  const posOf = (name) => pos.byName[name]?.pos || name;
  // Global indexes of the preflop actions.
  const acts = hand.actions.map((a, i) => ({ ...a, i })).filter((a) => a.street === 0);
  const history = [];
  const steps = [];
  const invested = pf.posted(cfg);
  const dead = pf.deadMoney(cfg);
  let level = 0;
  let callers = 0;
  let limpers = 0;
  let bet = Math.max(1, invested[0]);
  let id = 0;
  let k = 0;
  for (let guard = 0; guard < 64; guard++) {
    // Seats the chart doesn't have (full-ring early seats) can only fold.
    while (k < acts.length && (pos.byName[acts[k].name]?.chart ?? -1) < first) {
      if (acts[k].kind !== "fold") return { ...out, reason: `${posOf(acts[k].name)} ${actionWords(acts[k], level)} from a seat the 6-max charts don't have.` };
      k++;
    }
    const node = pack.nodes[id];
    if (!node || node.cut) return { ...out, reason: "This line is too rare to be in the chart." };
    if (node.t === "flop") {
      out.flop = { history: history.slice(), players: node.p.slice(), pot: node.pot };
      break;
    }
    if (node.t) break;
    const s = node.s;
    const name = seatName.get(s);
    let idx;
    if (!name) {
      idx = node.a.findIndex((x) => x[0] === "fold"); // an empty seat
    } else {
      const a = acts[k];
      if (!a) return { ...out, reason: "The hand's preflop ended before the chart's (someone was all-in)." };
      if (a.name !== name) return { ...out, reason: `The order of play doesn't match the chart: ${posOf(a.name)} acted where the chart has the ${pf.SEATS[s]} to act.` };
      idx = mapPreflop(node, a);
      if (idx < 0) return { ...out, reason: `${posOf(a.name)} ${actionWords(a, level)}, which the chart never does here.` };
      const [kind, to] = node.a[idx];
      if ((kind === "raise" || kind === "allin") && !a.allin && Math.abs(Math.log(a.to / to)) > SIZE_NOTE) {
        out.notes.push(`${posOf(a.name)} raised to ${num(a.to)}bb; graded as the chart's ${kind === "allin" ? "all-in" : `raise to ${num(to)}bb`}.`);
      }
      if (name === hand.hero) {
        const toCall = bet - invested[s];
        const pot = invested.reduce((x, y) => x + y, 0) + dead;
        const cat = pf.spotCat(level, callers, limpers);
        const base = {
          i: a.i, street: 0, history: history.slice(), seat: s, cat, spot: pf.spotName(steps, s), cls: pf.CLASSES[c],
          actions: node.a.map((x) => x.slice()), labels: node.a.map(([kd, t]) => chartActionText(kd, t, toCall, level)),
          chosen: idx, pot: r2(pot), toCall: r2(toCall),
        };
        let reach = 0;
        for (const f of node.f) reach += f[c];
        if (!reach) {
          out.decisions.push({ ...base, graded: false, why: "The chart never gets here with this hand: it plays it differently earlier in the hand." });
        } else {
          const freq = pf.classFreqs(node, c);
          const ev = pf.classEvs(node, c);
          let best = 0;
          for (let j = 1; j < ev.length; j++) if (ev[j] > ev[best]) best = j;
          const loss = Math.max(0, ev[best] - ev[idx]);
          const g = grade(loss, pot, freq[idx]);
          out.decisions.push({ ...base, graded: true, freq, ev, best, loss: r3(loss), lp: pot > 0 ? r2((loss / pot) * 100) : 0, grade: g.label, g: GRADES.indexOf(g.label), ok: g.cls === "good" ? 1 : 0 });
        }
      }
      k++;
    }
    const [kind, to] = node.a[idx];
    steps.push({ seat: s, kind, to, level, limpers });
    if (kind !== "fold" && kind !== "check") invested[s] = to;
    if (kind === "raise" || kind === "allin") {
      level++;
      bet = to;
      callers = 0;
    } else if (kind === "call") {
      if (level === 0) limpers++;
      else callers++;
    }
    history.push(idx);
    id = node.c[idx];
  }
  const rest = acts.slice(k).filter((a) => (pos.byName[a.name]?.chart ?? -1) >= first);
  if (rest.length) out.reason = `The hand went on after the chart's line ended: ${posOf(rest[0].name)} ${actionWords(rest[0], level)}.`;
  return out;
}

// ---- After the flop --------------------------------------------------------------------------

export const SRP_BETS = {
  flop: { oop: "33%, 75%", ip: "33%, 75%", raise: "3x" },
  turn: { oop: "66%", ip: "66%", raise: "" },
  river: { oop: "75%", ip: "75%", raise: "" },
};
export const THREE_BET_BETS = {
  flop: { oop: "33%, 66%", ip: "33%, 66%", raise: "3x" },
  turn: { oop: "66%", ip: "66%", raise: "" },
  river: { oop: "75%", ip: "75%", raise: "" },
};

/** Adds a size to a list like "33%, 75%" unless one within 15% of it is there already. */
function addSize(list, value, unit) {
  const parts = list.split(",").map((x) => x.trim()).filter(Boolean);
  const have = parts.filter((x) => x.endsWith(unit)).map((x) => parseFloat(x));
  if (have.some((h) => Math.abs(Math.log(value / h)) < Math.log(1.15))) return list;
  return [...parts, `${value}${unit}`]
    .sort((a, b) => (a.endsWith(unit) && b.endsWith(unit) ? parseFloat(a) - parseFloat(b) : 0))
    .join(", ");
}

/** The two players of a heads-up flop: names by side, and the hero's side. */
function flopPlayers(hand, pre) {
  const pos = positions(hand);
  const nameAt = (seat) => Object.entries(pos.byName).find(([, p]) => p.chart === seat)?.[0];
  const [oop, ip] = pre.flop.players.map(nameAt);
  return { oop, ip, hero: hand.hero === oop ? "oop" : hand.hero === ip ? "ip" : null, pos };
}

/**
 * The spot to solve for the flop and later streets: both ranges from the chart, the hand's pot
 * and stacks, the usual sizes plus the ones the hand used, and the rake. {spot, board, players}
 * or {reason} when there's nothing to solve.
 */
export function postflopSpot(hand, pre, pack, { rake } = {}) {
  if (!pre.flop) return { reason: pre.reason || "The hand didn't see a flop." };
  if (pre.flop.players.length !== 2) return { reason: "A multiway pot: the analysis plays heads-up pots." };
  if (hand.board.length < 3) return { reason: "The hand didn't see a flop." };
  const who = flopPlayers(hand, pre);
  if (!who.hero) return { reason: "You weren't in the pot." };
  const post = hand.actions.filter((a) => a.street >= 1);
  if (!post.some((a) => a.name === hand.hero)) return { reason: "You had no decision after the flop (all-in before it)." };
  const { pot, behind } = streetStart(hand, 1);
  const stack = Math.min(behind[who.oop], behind[who.ip]);
  if (!(stack > 0.05)) return { reason: "Someone was all-in before the flop." };
  const st = pf.walk(pack, pre.flop.history);
  const [oopSeat, ipSeat] = pre.flop.players;
  const ranges = { oop: pf.rangeString(st.reach[oopSeat]), ip: pf.rangeString(st.reach[ipSeat]) };
  // The solver only plays hands that are in the range: a hand the chart (almost) never plays this
  // way is added at a low weight, which barely changes the solution.
  const heroSeat = who.hero === "oop" ? oopSeat : ipSeat;
  const w = st.reach[heroSeat][pf.CLASS_INDEX.get(handClass(hand.cards))];
  const added = w < 0.02;
  if (added) ranges[who.hero] = `${hand.cards}:0.05${ranges[who.hero] ? `,${ranges[who.hero]}` : ""}`;

  const raises = st.line.filter((s) => s.kind === "raise" || s.kind === "allin").length;
  const bets = JSON.parse(JSON.stringify(raises <= 1 ? SRP_BETS : THREE_BET_BETS));
  // The sizes the hand used, so its own bets are in the tree.
  for (let s = 1; s <= 3; s++) {
    const name = STREETS[s];
    let running = streetStart(hand, s).pot;
    let last = 0;
    for (const a of post.filter((x) => x.street === s)) {
      const side = a.name === who.oop ? "oop" : a.name === who.ip ? "ip" : null;
      if (!side) continue;
      if (a.kind === "bet" && !a.allin) {
        const pct = Math.round((a.amount / Math.max(0.01, running)) * 100);
        if (pct >= 5) bets[name][side] = addSize(bets[name][side], pct, "%");
      } else if (a.kind === "raise" && !a.allin && last > 0) {
        const x = Math.round((a.to / last) * 10) / 10;
        if (x > 1) bets[name].raise = addSize(bets[name].raise, x, "x");
      }
      running += a.amount;
      if (a.kind === "bet" || a.kind === "raise") last = a.to;
    }
  }
  const pos = who.pos;
  const names = { oop: pos.byName[who.oop].pos, ip: pos.byName[who.ip].pos };
  const spot = {
    id: `hand_${hand.key}`.replace(/[^\w-]/g, "_"),
    name: `${names.oop} vs ${names.ip}`,
    oop: names.oop,
    ip: names.ip,
    pot_bb: r2(pot),
    stack_bb: r2(stack),
    ranges,
    bets,
    rake: rake || pack.config.rake || { rate: 0, cap_bb: 0 },
  };
  return { spot, board: hand.board.slice(0, 3).join(""), players: { oop: who.oop, ip: who.ip }, hero: who.hero, added };
}

/** Index of the solve's action for a postflop action of the hand, or -1. */
function mapPostflop(node, a) {
  const types = node.actions.map((x) => x.type);
  if (a.kind === "fold" || a.kind === "check" || a.kind === "call") return types.indexOf(a.kind);
  const aggr = node.actions.map((x, i) => [x, i]).filter(([x]) => x.type === "bet" || x.type === "raise" || x.type === "allin");
  if (!aggr.length) return -1;
  if (a.allin && types.includes("allin")) return types.indexOf("allin");
  let best = -1;
  let bestD = Infinity;
  for (const [x, i] of aggr) {
    const d = Math.abs(Math.log(a.to / Math.max(0.01, x.to_bb)));
    if (d < bestD) [best, bestD] = [i, d];
  }
  return best;
}

/** "Bet 4.5bb (75%)", "Raise to 18bb", "Call 4.5bb": a solver action in words. */
export function solverActionText(x) {
  switch (x.type) {
    case "fold": return "Fold";
    case "check": return "Check";
    case "call": return `Call ${num(x.add_bb)}bb`;
    case "bet": return `Bet ${num(x.add_bb)}bb (${x.pct}%)`;
    case "raise": return `Raise to ${num(x.to_bb)}bb`;
    case "allin": return `All-in ${num(x.to_bb)}bb`;
    default: return x.type;
  }
}

/** Keeps only what the Drill needs from a solver node, and only hands that get there. */
function snapshot(node) {
  return {
    type: "decision", player: node.player, board: node.board, pot_bb: node.pot_bb, to_call_bb: node.to_call_bb,
    actions: node.actions, equity: node.equity, ev_bb: node.ev_bb, combos: node.combos,
    hands: node.hands.map((h) => (h && h[0] >= 0.005 ? h : null)),
  };
}

/**
 * Plays the hand's actions after the flop through the solve and grades the hero's decisions.
 * `getNode(history)` answers like pt-server's /api/node. `setup` is postflopSpot's answer.
 * With `opts.coach(history)`, which answers like pt-server's /api/coach, each graded decision
 * also keeps the review coach's facts for it (coach.js postflopFacts).
 *
 * Returns {decisions, reason, reads, changes}: decisions [{i, street, history, labels (the line
 * before it), type, actions, chosen, best, freq, ev, loss, lp, pot, toCall, grade, g, ok, graded,
 * node (snapshot), coach}], reason says where the hand left the solve, if it did. reads
 * [{i, street, side, action, freq, comp}] say what the other player's actions show about their
 * hand (coach.js actionRange), and changes {street: cardChange} how each turn and river card
 * moved the equity of the hero's range.
 */
export async function walkPostflop(hand, setup, getNode, opts = {}) {
  const sides = { [setup.players.oop]: "oop", [setup.players.ip]: "ip" };
  const pos = positions(hand);
  const nameOf = (side) => pos.byName[setup.players[side]]?.pos || side.toUpperCase();
  const names = { oop: nameOf("oop"), ip: nameOf("ip") };
  const heroSide = sides[hand.hero];
  const raiser = hand.actions.filter((a) => a.street === 0 && (a.kind === "raise" || a.kind === "bet")).at(-1);
  const aggressor = (raiser && sides[raiser.name]) || null;
  const acts = hand.actions.map((a, i) => ({ ...a, i })).filter((a) => a.street >= 1);
  const history = [];
  const labels = [];
  const decisions = [];
  const reads = [];
  const changes = {};
  const done = (reason) => ({ decisions, reason, reads, changes });
  let k = 0;
  let aggressive = 0;
  let street = 1;
  for (let guard = 0; guard < 200; guard++) {
    if (k >= acts.length) return done(null);
    const node = await getNode(history);
    if (node.type === "terminal") return done(k < acts.length ? "The solve's hand ended before the real one." : null);
    if (node.type === "chance") {
      const n = node.board.length / 2;
      const card = hand.board[n];
      if (!card) return done(null);
      const change = cardChange(node, cardId(card), heroSide);
      if (change) changes[n - 1] = change;
      history.push(cardId(card));
      labels.push(`${n === 3 ? "Turn" : "River"} ${card}`);
      street = n - 1;
      aggressive = 0;
      continue;
    }
    const a = acts[k];
    const side = sides[a.name];
    const nodeStreet = node.board.length / 2 - 2;
    if (!side || node.player !== side || a.street !== nodeStreet) {
      return done(`The order of play doesn't match the solve on the ${STREETS[street]}.`);
    }
    const idx = mapPostflop(node, a);
    if (idx < 0) return done(`${nameOf(side)} ${actionWords(a)} on the ${STREETS[a.street]}, which isn't in the solved tree.`);
    if (a.name !== hand.hero && node.hands?.length) {
      const read = actionRange(node, idx, node.board);
      if (read.freq != null) reads.push({ i: a.i, street: a.street, side, action: node.actions[idx], freq: read.freq, comp: read.comp });
    }
    if (a.name === hand.hero) {
      const k2 = node.actions.length;
      const at = node.combos.indexOf(hand.cards);
      const row = at >= 0 ? node.hands[at] : null;
      const type = node.to_call_bb > 0 ? (aggressive >= 2 ? "raise" : "bet") : node.player === "oop" ? "first" : "checked";
      const base = {
        i: a.i, street: a.street, history: history.slice(), line: labels.slice(), type, actions: node.actions,
        labels: node.actions.map(solverActionText), chosen: idx, pot: node.pot_bb, toCall: node.to_call_bb, board: node.board,
      };
      if (!row) {
        decisions.push({ ...base, graded: false, why: "The solve never has your hand here: it plays it differently earlier in the hand." });
      } else {
        const freq = row.slice(1, 1 + k2);
        const ev = row.slice(1 + k2, 1 + 2 * k2);
        let best = 0;
        for (let j = 1; j < ev.length; j++) if (ev[j] > ev[best]) best = j;
        const loss = Math.max(0, ev[best] - ev[idx]);
        const g = grade(loss, node.pot_bb, freq[idx]);
        const d = {
          ...base, graded: true, freq, ev, best, loss: r3(loss), lp: node.pot_bb > 0 ? r2((loss / node.pot_bb) * 100) : 0,
          grade: g.label, g: GRADES.indexOf(g.label), ok: g.cls === "good" ? 1 : 0, node: snapshot(node),
        };
        if (opts.coach) {
          // The coach is extra: a hand is still graded when it can't be asked.
          try {
            const cn = await opts.coach(history.slice());
            d.coach = postflopFacts({
              node: cn, combo: hand.cards, names, chosen: idx, other: cn.other, answers: cn.answers,
              change: changes[a.street] || null, aggressor, facing: type === "bet" || type === "raise" ? type : null,
            });
          } catch {}
        }
        decisions.push(d);
      }
    }
    const t = node.actions[idx].type;
    if (t === "bet" || t === "raise" || t === "allin") aggressive++;
    history.push(idx);
    labels.push(`${nameOf(side)} ${solverActionText(node.actions[idx])}`);
    k++;
  }
  return done("The hand is too long to follow.");
}

// ---- Summaries -------------------------------------------------------------------------------

/**
 * A graded hand for the list: the hero's seat, EV lost (preflop, and after the flop when it was
 * analyzed), the worst grade and the line.
 */
export function handSummary(hand, pre, post) {
  const pos = positions(hand);
  const graded = [...pre.decisions, ...(post?.decisions || [])].filter((d) => d.graded);
  const lossPre = pre.decisions.reduce((s, d) => s + (d.graded ? d.loss : 0), 0);
  const lossPost = (post?.decisions || []).reduce((s, d) => s + (d.graded ? d.loss : 0), 0);
  return {
    key: hand.key, t: hand.t, pos: pos.byName[hand.hero]?.pos || "?", seat: pos.byName[hand.hero]?.chart ?? -1,
    cards: hand.cards, net: hand.net, pot: hand.pot,
    decisions: graded.length, mistakes: graded.filter((d) => !d.ok).length,
    loss: r3(lossPre + lossPost), lossPre: r3(lossPre), lossPost: r3(lossPost),
    worst: graded.reduce((g, d) => Math.max(g, d.g), -1),
    flop: !!pre.flop && hand.board.length >= 3,
  };
}

/**
 * Decisions of many hands as log entries, the way the Progress tab reads the Drill's log:
 * {t, src: "hands", loss, lp, ok, g, spot, cat & seat (preflop) or street & type, key}.
 */
export function decisionEntries(rows) {
  const out = [];
  for (const { hand, pre, post } of rows) {
    for (const d of pre.decisions) {
      if (d.graded) out.push({ t: hand.t, src: "hands", cat: d.cat, seat: d.seat, loss: d.loss, lp: d.lp, ok: d.ok, g: d.g, spot: d.spot, key: hand.key });
    }
    for (const d of post?.decisions || []) {
      if (d.graded) out.push({ t: hand.t, src: "hands", street: STREETS[d.street], type: d.type, loss: d.loss, lp: d.lp, ok: d.ok, g: d.g, spot: post.spot?.name, pos: post.hero, key: hand.key });
    }
  }
  return out;
}
