// Play: whole hands against the solver, from the deal to the showdown, with every decision of
// yours graded against the solver's play. No DOM here: playview.js draws it.
//
// A hand is played on what the app already has solved:
//   Preflop      a chart from the Preflop solver (pfpack.js). The other seats play the chart's
//                frequencies for the range they hold at that point, with your two cards taken out.
//   Flop         the solution library (data.js). The pot has to be one of the library's spots
//                (the same preflop line, seats and stacks), on one of its solved flops, and your
//                hand in the spot's range. The other player gets a real hand from their range and
//                plays the solver's strategy for it.
//   Turn, river  pt-server solves the rest of the hand from the ranges the flop line leaves
//                (subgame.js), in well under a second.
// A pot the library can't play (three players, all-in before the flop, a line it has no spot
// for) is run out to a showdown with no more betting.
//
// Against a player type (profiles.js) the other player's flop strategy is moved toward the type
// the way pt-server does it (solver/src/profile.rs): the range's frequencies are scaled by the
// type's weights and hands change action in order of strength until the range matches. On the
// turn and river pt-server builds the type into the solve and finds the best play against it,
// and your decisions there are graded against that. Flop decisions are graded against GTO, since
// a flop can't be solved while you wait. Before the flop every seat plays the chart.
//
// When you take an action the solver never takes with your hand, it has no strategy for the hand
// afterwards. A fold, and an action that ends the betting (or on the flop ends the street, since
// the turn is solved again with your hand in), still stand; anything else is graded and the hand
// goes on with one of the solver's own actions, as in the Drill.

import { handClass, splitCards, expandClass } from "./cards.js";
import * as pf from "./pfpack.js";
import { orderCombo, flopShares, shuffleSuits } from "./flops.js";
import { scoreIds, scoreName, idsOf } from "./handeval.js";
import { cellOf, rulesFor } from "./profiles.js";
import { grade, GRADES } from "./progress.js";
import { actionText, actionColor } from "./data.js";
import { lineRanges, rangeText, turnSpot } from "./subgame.js";

const LOW = "23456789TJQKA";
const SUITS = "cdhs";
/** Every card, in pt-server's order (4 * rank + suit, deuces and clubs first). */
export const DECK = [...LOW].flatMap((r) => [...SUITS].map((s) => r + s));

/** Below this share of a hand class the chart keeps no strategy for it after an action. */
const PRE_REACH = 3e-4;
/** The same after the flop, for one combo: the solvers keep rows for hands above 1e-4. */
const POST_REACH = 2e-4;
/** The least weight the two hands being played get in the ranges a turn solve starts from. */
const FLOOR = 0.05;
/** Hands of equal strength (within this) change action together, as in profile.rs. */
const STRENGTH_TOL = 0.002;

/** When the Play tab shows the grade of a decision. */
export const FEEDBACK = [
  ["mistakes", "When you make a mistake"],
  ["always", "After every decision"],
  ["end", "At the end of the hand"],
];

const num = (x) => String(Math.round(x * 100) / 100);
const bb = (x) => `${num(x)}bb`;
const other = (side) => (side === "oop" ? "ip" : "oop");
const AGGRESSIVE = new Set(["bet", "raise", "allin"]);

// ---- Chance ------------------------------------------------------------------------------------

/** An index drawn from non-negative weights (the last positive one if they add up to nothing). */
export function sampleIndex(weights, rng = Math.random) {
  let total = 0;
  for (const w of weights) total += w > 0 ? w : 0;
  let r = rng() * total;
  for (let i = 0; i < weights.length; i++) {
    if (!(weights[i] > 0)) continue;
    r -= weights[i];
    if (r <= 0) return i;
  }
  for (let i = weights.length - 1; i >= 0; i--) if (weights[i] > 0) return i;
  return 0;
}

const pick = (list, rng) => list[Math.min(list.length - 1, Math.floor(rng() * list.length))];

/** Two cards off the top of a shuffled deck, as the solvers write a hand ("AsKd"). */
export function dealCombo(rng = Math.random) {
  const i = Math.floor(rng() * 52);
  let j = Math.floor(rng() * 51);
  if (j >= i) j++;
  return orderCombo(DECK[i] + DECK[j]);
}

/** Your seat on the next hand, as the button moves: BB, SB, BTN, CO, HJ, UTG and round again. */
export function nextSeat(seat, first = 0) {
  return seat - 1 < first ? 5 : seat - 1;
}

// ---- Preflop: a chart, with the other seats playing their ranges --------------------------------

const CLASS_COMBOS = pf.CLASSES.map((cls) => expandClass(cls).map(orderCombo));

/** The combos of a hand class (an index into pf.CLASSES) that don't use a dead card. */
export function liveCombos(c, dead) {
  return CLASS_COMBOS[c].filter((combo) => !dead.has(combo.slice(0, 2)) && !dead.has(combo.slice(2, 4)));
}

/**
 * How often a seat's range takes each action at a chart decision, counting only the combos that
 * don't use a dead card: your cards change how often the others hold what they play.
 */
export function seatFrequencies(node, reach, dead = new Set()) {
  const out = node.a.map(() => 0);
  let total = 0;
  for (let c = 0; c < 169; c++) {
    if (!reach[c]) continue;
    const w = liveCombos(c, dead).length * reach[c];
    if (!w) continue;
    const fr = pf.classFreqs(node, c);
    let any = 0;
    for (let i = 0; i < out.length; i++) {
      out[i] += w * fr[i];
      any += fr[i];
    }
    if (any > 0) total += w;
  }
  return out.map((x) => (total > 0 ? x / total : 0));
}

/** A hand from a range of class weights that doesn't use a dead card; null when none is left. */
export function dealFromReach(reach, dead, rng = Math.random) {
  const weights = new Array(169);
  const live = new Array(169);
  for (let c = 0; c < 169; c++) {
    live[c] = reach[c] > 0 ? liveCombos(c, dead) : [];
    weights[c] = live[c].length * (reach[c] || 0);
  }
  if (!weights.some((w) => w > 0)) return null;
  return pick(live[sampleIndex(weights, rng)], rng);
}

/**
 * Each step of a preflop line with the raise level and limpers before it (what pfpack.js's
 * spotName reads), and where the line stands: {steps, level, callers, limpers}.
 */
export function lineSteps(line) {
  let level = 0;
  let limpers = 0;
  let callers = 0;
  const steps = [];
  for (const st of line) {
    steps.push({ seat: st.seat, kind: st.kind, to: st.to, level, limpers });
    if (st.kind === "raise" || st.kind === "allin") {
      level++;
      callers = 0;
    } else if (st.kind === "call") {
      if (level === 0) limpers++;
      else callers++;
    }
  }
  return { steps, level, callers, limpers };
}

/** A number as Python's "{:g}" writes it: 2.5, 10, 18.75. */
const g6 = (x) => String(Number(Number(x).toPrecision(6)));

/**
 * A preflop line as the library's spots write it (scripts/make_spots.py, describe):
 * "BTN raises to 2.5bb, SB 3-bets to 10bb, BTN calls". Folds are left out.
 */
export function describeLine(line) {
  const parts = [];
  let raises = 0;
  for (const st of line) {
    const seat = pf.SEATS[st.seat];
    if (st.kind === "raise" || st.kind === "allin") {
      raises++;
      parts.push(`${seat} ${raises === 1 ? "raises" : `${raises + 1}-bets`} to ${g6(st.to)}bb`);
    } else if (st.kind === "call") parts.push(`${seat} calls`);
    else if (st.kind === "check") parts.push(`${seat} checks`);
  }
  return parts.join(", ");
}

/**
 * The library spot a pot that reaches the flop heads-up is played on: the same line, seats, pot
 * and stacks, with at least one solved flop. With a raked and an unraked spot, the one with the
 * chart's rake. Null when the library has none.
 */
export function findSpot(index, { line, oop, ip, pot, stack, rake = 0 }) {
  const fits = (index?.spots || []).filter((s) => s.flops?.length && s.line === line
    && s.oop === pf.SEATS[oop] && s.ip === pf.SEATS[ip]
    && Math.abs(s.pot_bb - pot) < 0.06 && Math.abs(s.stack_bb - stack) < 0.3);
  if (!fits.length) return null;
  const gap = (s) => Math.abs((s.rake?.rate || 0) - (rake || 0));
  return fits.sort((a, b) => gap(a) - gap(b) || b.flops.length - a.flops.length)[0];
}

/**
 * How much of a chart's flops the library can play: {flops, headsUp, covered, raked}, as shares
 * of all hands dealt. `flops` are the pots that see a flop with chips behind, `headsUp` the ones
 * with two players, `covered` the ones with a library spot and `raked` those whose spot has the
 * chart's rake.
 */
export function coverage(pack, index) {
  const out = { flops: 0, headsUp: 0, covered: 0, raked: 0 };
  const stackBb = pack.config.stack_bb;
  const rate = pack.config.rake?.rate || 0;
  const visit = (id, reach, prob, line, invested) => {
    const node = pack.nodes[id];
    if (!node || node.cut || node.t === "fold") return;
    if (node.t === "flop") {
      if (!(node.spr > 0.01)) return;
      out.flops += prob;
      if (node.p.length !== 2) return;
      out.headsUp += prob;
      const [oop, ip] = node.p;
      const spot = findSpot(index, { line: describeLine(line), oop, ip, pot: node.pot, stack: stackBb - invested[oop], rake: rate });
      if (spot) {
        out.covered += prob;
        if (Math.abs((spot.rake?.rate || 0) - rate) < 1e-9) out.raked += prob;
      }
      return;
    }
    const s = node.s;
    const freq = pf.actionFrequencies(node, reach[s]);
    node.a.forEach(([kind, to], i) => {
      if (freq[i] < 1e-9) return;
      const next = reach.slice();
      const r = new Float32Array(169);
      for (let c = 0; c < 169; c++) if (reach[s][c]) r[c] = reach[s][c] * pf.classFreqs(node, c)[i];
      next[s] = r;
      const inv = kind === "fold" || kind === "check" ? invested : invested.map((x, j) => (j === s ? to : x));
      visit(node.c[i], next, prob * freq[i], kind === "fold" ? line : [...line, { seat: s, kind, to }], inv);
    });
  };
  const start = pf.walk(pack, []);
  visit(0, start.reach, 1, [], start.invested);
  return out;
}

// ---- Player types: moving a strategy toward a type (a port of solver/src/profile.rs) ------------

const KIND = { fold: 0, check: 1, call: 1 };
const kindOf = (a) => KIND[a.type] ?? 2;

/** Range-wide action frequencies: `w[h]` is how often hand h gets here, `s[h]` its strategy (or null). */
export function frequencies(w, s, k) {
  const out = new Array(k).fill(0);
  let total = 0;
  for (let h = 0; h < w.length; h++) {
    if (!s[h] || !(w[h] > 0)) continue;
    total += w[h];
    for (let a = 0; a < k; a++) out[a] += w[h] * s[h][a];
  }
  return out.map((x) => (total > 0 ? x / total : 0));
}

/** Scales each action's frequency by the weight of its kind (fold, check or call, bet or raise) and back to a total of 1. */
export function tilt(freq, kinds, weights) {
  const scaled = freq.map((f, i) => f * weights[kinds[i]]);
  const sum = scaled.reduce((a, b) => a + b, 0);
  return sum > 0 && Number.isFinite(sum) ? scaled.map((x) => x / sum) : freq.slice();
}

/**
 * Moves strategy between actions until the range-wide frequencies match `targets`. Every step
 * moves the hands with the lowest cost(hand, from, to); hands within `tol` of the lowest move
 * together, each giving up the same share of the action. Changes `s` in place and returns the
 * frequencies reached. As locks.rs, rebalance.
 */
export function rebalance(w, s, targets, cost, tol = STRENGTH_TOL) {
  const k = targets.length;
  const movable = [];
  let total = 0;
  for (let h = 0; h < w.length; h++) {
    if (s[h] && w[h] > 0) {
      movable.push(h);
      total += w[h];
    }
  }
  if (!(total > 0)) return new Array(k).fill(0);
  const mass = new Array(k).fill(0);
  for (const h of movable) for (let a = 0; a < k; a++) mass[a] += w[h] * s[h][a];
  const goal = targets.map((t) => t * total);
  const eps = total * 1e-9;
  const surplus = (a) => mass[a] > goal[a] + eps;
  const deficit = (b) => mass[b] < goal[b] - eps;
  const order = new Map();
  const next = new Map();
  for (let a = 0; a < k; a++) {
    if (!surplus(a)) continue;
    for (let b = 0; b < k; b++) {
      if (!deficit(b)) continue;
      order.set(a * k + b, movable.slice().sort((x, y) => cost(x, a, b) - cost(y, a, b)));
      next.set(a * k + b, 0);
    }
  }
  for (let guard = 0; guard < 1e6; guard++) {
    let best = null;
    for (let a = 0; a < k; a++) {
      if (!surplus(a)) continue;
      for (let b = 0; b < k; b++) {
        if (!deficit(b)) continue;
        const key = a * k + b;
        const list = order.get(key);
        if (!list) continue;
        let p = next.get(key);
        while (p < list.length && s[list[p]][a] <= 0) p++;
        next.set(key, p);
        if (p < list.length) {
          const c = cost(list[p], a, b);
          if (!best || c < best.c) best = { a, b, c };
        }
      }
    }
    if (!best) break;
    const { a, b, c } = best;
    const list = order.get(a * k + b);
    const tier = [];
    for (let p = next.get(a * k + b); p < list.length && cost(list[p], a, b) <= c + tol; p++) if (s[list[p]][a] > 0) tier.push(list[p]);
    let tierMass = 0;
    for (const h of tier) tierMass += w[h] * s[h][a];
    if (!(tierMass > 0)) break;
    const need = Math.min(mass[a] - goal[a], goal[b] - mass[b]);
    if (need >= tierMass) {
      for (const h of tier) {
        s[h][b] += s[h][a];
        s[h][a] = 0;
      }
      mass[a] -= tierMass;
      mass[b] += tierMass;
    } else {
      const share = need / tierMass;
      for (const h of tier) {
        const moved = s[h][a] * share;
        s[h][a] -= moved;
        s[h][b] += moved;
      }
      mass[a] -= need;
      mass[b] += need;
    }
  }
  return mass.map((m) => m / total);
}

/** A player type's weights in one situation at a strength: {weights: [fold, passive, aggressive], bluff}. */
export function adjustOf(profile, strength, street, facing) {
  const c = cellOf(profile, street, facing);
  return { weights: [c.fold, c.passive, c.aggressive].map((x) => x ** strength), bluff: c.bluff };
}

/**
 * Moves one decision's strategy toward a player type. `reach[h]` is how often the player brings
 * hand h here, `s[h]` its strategy (null for a hand that isn't here) and `strength[h]` how strong
 * it is (its equity). Moves to a bolder action take the strongest hands first (the weakest when
 * the type bluffs), moves to a more passive one the weakest. Changes `s`; returns {before, after}.
 */
export function adjustStrategy(actions, adjust, reach, s, strength) {
  const k = actions.length;
  const kinds = actions.map(kindOf);
  const before = frequencies(reach, s, k);
  if (adjust.weights.every((x) => Math.abs(x - 1) < 1e-12)) return { before, after: before };
  const targets = tilt(before, kinds, adjust.weights);
  const rank = actions.map((a) => (a.type === "fold" ? -2 : AGGRESSIVE.has(a.type) ? a.to_bb ?? a.add_bb ?? 0 : -1));
  const cost = (h, a, b) => (rank[b] > rank[a] && !(adjust.bluff && kinds[b] === 2) ? -strength[h] : strength[h]);
  return { before, after: rebalance(reach, s, targets, cost) };
}

/** "none", "bet" or "raise": what a player faces after this many bets and raises on the street. */
export const facingAfter = (aggressive) => (aggressive <= 0 ? "none" : aggressive === 1 ? "bet" : "raise");

/**
 * How a player type plays every hand at a decision of the library: strategies in the order of
 * node.combos (null where the solver has no row). `weights[h]` is how often the type brings each
 * hand here.
 */
export function typeStrategies(node, weights, profile, strength, street, aggressive) {
  const k = node.actions.length;
  const s = node.hands.map((row) => (row ? row.slice(1, 1 + k) : null));
  const eq = node.hands.map((row) => (row && row.length > 1 + 2 * k && row[1 + 2 * k] != null ? row[1 + 2 * k] : 0.5));
  adjustStrategy(node.actions, adjustOf(profile, strength, street, facingAfter(aggressive)), weights, s, eq);
  return s;
}

/** The body pt-server takes for a player type ({player, profile}, as /api/profile). */
export function typeRequest(profile, strength, player) {
  return { player, profile: { id: profile.id, name: profile.name, strength, rules: rulesFor(profile) } };
}

// ---- Money --------------------------------------------------------------------------------------

/** The rake on a pot: the rate times the pot, up to the cap (a cap of 0 is none). */
export function rakeOf(pot, rake) {
  if (!rake?.rate) return 0;
  return Math.min(rake.cap_bb > 0 ? rake.cap_bb : Infinity, pot * rake.rate);
}

/** Who wins at showdown: {winners: [indexes into hands], names: [hand names]}. */
export function showdownOf(hands, board) {
  const b = idsOf(board);
  const scores = hands.map((h) => scoreIds([...idsOf(h), ...b]));
  const top = Math.max(...scores);
  return { winners: scores.map((x, i) => (x === top ? i : -1)).filter((i) => i >= 0), names: scores.map(scoreName) };
}

// ---- A hand -------------------------------------------------------------------------------------

/**
 * A new hand. `seat` is yours (0 UTG to 5 BB), `combo` your cards, `opponent` a player type from
 * profiles.js (or null for GTO) played at `strength`.
 */
export function newHand({ pack, packId = null, seat, combo, opponent = null, strength = 1 }) {
  const hole = orderCombo(combo);
  const start = pf.walk(pack, []);
  return {
    pack, packId, seat, combo: hole, cls: pf.CLASS_INDEX.get(handClass(hole)),
    opponent, strength,
    street: "preflop",
    history: [],
    steps: [],
    decisions: [],
    board: "",
    pot: pf.potOf(start),
    invested: start.invested.slice(),
    folded: new Set(start.folded),
    put: start.invested[seat] + pf.anteOf(pack.config, seat),
    acted: false,
    over: false,
    result: null,
    post: null,
    notes: [],
  };
}

const deadOf = (hand, extra = "") => new Set([...splitCards(hand.combo), ...splitCards(hand.board), ...splitCards(extra)]);

function finish(hand, result) {
  hand.over = true;
  hand.result = { ...result, net: Math.round(result.net * 1000) / 1000 };
  return null;
}

/**
 * Plays the hand on until it's your turn or it's over: {type: "decision", decision} or
 * {type: "over"}. `env` = {index, loadSolution, solveSubgame, subgameNode, rng, fastFold}.
 */
export async function advance(hand, env) {
  for (let guard = 0; guard < 200 && !hand.over; guard++) {
    const decision = hand.street === "preflop" ? await stepPreflop(hand, env) : await stepPostflop(hand, env);
    if (!decision) continue;
    // Fast fold: a hand the chart always folds at your first decision is folded for you.
    if (env.fastFold && decision.street === "preflop" && !hand.acted) {
      const f = decision.actions.findIndex((a) => a.kind === "fold");
      if (f >= 0 && decision.freq[f] >= 0.999) {
        autoFold(hand, decision, f);
        continue;
      }
    }
    return { type: "decision", decision };
  }
  if (!hand.over) throw new Error("The hand didn't end.");
  return { type: "over" };
}

// ---- Preflop ------------------------------------------------------------------------------------

function preText(kind, to, level, toCall) {
  switch (kind) {
    case "fold": return "Fold";
    case "check": return "Check";
    case "call": return `${level === 0 ? "Limp" : "Call"} ${num(toCall)}`;
    case "raise": return `Raise to ${num(to)}`;
    case "allin": return `All-in ${num(to)}`;
    default: return kind;
  }
}

const VOID = { how: "void", net: 0 };

async function stepPreflop(hand, env) {
  const { pack, seat } = hand;
  const rng = env.rng || Math.random;
  const at = pf.walk(pack, hand.history);
  const node = at?.node;
  if (!at || !node || node.cut) return finish(hand, { ...VOID, why: "rare" });
  hand.invested = at.invested.slice();
  hand.folded = new Set(at.folded);
  hand.pot = pf.potOf(at);
  hand.put = at.invested[seat] + pf.anteOf(pack.config, seat);
  if (node.t === "fold") {
    // Everyone else folded: you can only still be in as the winner.
    return finish(hand, { how: "walk", won: true, net: hand.pot - hand.put });
  }
  if (node.t === "flop") return startFlop(hand, at, env);
  const info = lineSteps(at.line);
  if (node.s !== seat) {
    // Another seat: its range's frequencies, never into a line the chart cut off.
    const freq = seatFrequencies(node, at.reach[node.s], deadOf(hand)).map((f, i) => (pack.nodes[node.c[i]]?.cut ? 0 : f));
    if (!freq.some((f) => f > 0)) return finish(hand, { ...VOID, why: "rare" });
    const i = sampleIndex(freq, rng);
    const [kind, to] = node.a[i];
    hand.history.push(i);
    hand.steps.push({ type: "pre", street: "preflop", seat: node.s, kind, to, level: at.level, limpers: info.limpers, who: "opp" });
    return null;
  }
  const c = hand.cls;
  const freq = pf.classFreqs(node, c);
  if (!freq.some((f) => f > 0)) return finish(hand, { ...VOID, why: "nostrategy" });
  const toCall = at.bet - at.invested[seat];
  const spotName = pf.spotName(info.steps, seat);
  return {
    street: "preflop", seat, hero: null, basis: "gto",
    title: spotName, spotName,
    actions: node.a.map(([kind, to], i) => ({ kind, to, text: preText(kind, to, at.level, toCall), color: pf.actionColor(node.a, i) })),
    freq, ev: pf.classEvs(node, c),
    pot: hand.pot, toCall,
    evNote: "EV is in bb compared with folding now: what's already in the pot is gone either way.",
    leak: { cat: pf.spotCat(at.level, info.callers, info.limpers), seat },
    history: hand.history.slice(),
    key: hand.packId ? { id: `preflop|${hand.packId}|${hand.history.join(",")}|${hand.combo}`, src: "preflop", pack: hand.packId, history: hand.history.slice(), combo: hand.combo } : null,
    pre: { at, node, info },
  };
}

function autoFold(hand, d, f) {
  const { at, info } = d.pre;
  hand.history.push(f);
  hand.steps.push({ type: "pre", street: "preflop", seat: hand.seat, kind: "fold", to: 0, level: at.level, limpers: info.limpers, who: "auto" });
  hand.fastFolded = true;
  finish(hand, { how: "fold", won: false, net: -hand.put });
}

function actPreflop(hand, d, choice, env) {
  const rng = env.rng || Math.random;
  const { at, node, info } = d.pre;
  const reach = at.reach[hand.seat][hand.cls];
  const stands = (i) => node.a[i][0] === "fold" || (reach * d.freq[i] >= PRE_REACH && !hand.pack.nodes[node.c[i]]?.cut);
  let step = choice;
  if (!stands(choice)) {
    const open = d.freq.map((f, i) => (stands(i) ? f : 0));
    step = open.some((f) => f > 0) ? sampleIndex(open, rng) : node.a.findIndex((a) => a[0] === "fold");
    if (step < 0) step = choice;
  }
  const [kind, to] = node.a[step];
  hand.history.push(step);
  hand.acted = true;
  hand.steps.push({
    type: "pre", street: "preflop", seat: hand.seat, kind, to, level: at.level, limpers: info.limpers, who: "you",
    grade: d.grade, chose: step === choice ? null : { kind: node.a[choice][0], to: node.a[choice][1], level: at.level, limpers: info.limpers },
  });
  if (kind === "fold") finish(hand, { how: "fold", won: false, net: -hand.put, forced: step !== choice });
  return step;
}

// ---- The flop: the library ----------------------------------------------------------------------

const flopShareCache = new Map();

/** How much of all flops each solved flop of a spot stands for, worked out once per spot. */
export function spotFlopShares(spot, allFlops) {
  const key = `${spot.id}|${spot.flops.length}`;
  if (!flopShareCache.has(key)) flopShareCache.set(key, flopShares(spot.flops.map((f) => f.flop), allFlops || []));
  return flopShareCache.get(key);
}

/**
 * A flop for a spot: one of its solved flops, as often as the flops closest to it come up, in
 * random suits and without a dead card. Null when none fits.
 */
export function dealFlop(spot, shares, dead, rng = Math.random) {
  const flops = spot.flops.map((f) => f.flop);
  const weights = flops.map((f) => shares.get(f) || 0);
  const even = weights.some((w) => w > 0) ? weights : flops.map(() => 1);
  for (let tries = 0; tries < 400; tries++) {
    const flop = shuffleSuits(flops[sampleIndex(even, rng)], rng);
    if (!splitCards(flop).some((c) => dead.has(c))) return flop;
  }
  return null;
}

const remaining = (dead) => DECK.filter((c) => !dead.has(c));

/**
 * Runs the hand out to a showdown with no more betting. `players` are the seats in the pot in
 * the order they act after the flop, `combos` the hands already known ({seat: combo}); the
 * others get a hand from the range the chart gives them at this point (`reach`).
 */
function runOut(hand, env, { players, combos = {}, reach = null, pot, rake = null, why = null }) {
  const rng = env.rng || Math.random;
  const dead = deadOf(hand, Object.values(combos).join(""));
  const hands = {};
  for (const s of players) {
    if (s === hand.seat) hands[s] = hand.combo;
    else if (combos[s]) hands[s] = combos[s];
    else {
      const dealt = reach && dealFromReach(reach[s], dead, rng);
      if (!dealt) return finish(hand, { ...VOID, why: "deal" });
      hands[s] = dealt;
      for (const c of splitCards(dealt)) dead.add(c);
    }
  }
  const deck = remaining(dead);
  const from = splitCards(hand.board).length;
  let board = hand.board;
  while (splitCards(board).length < 5) board += deck.splice(Math.floor(rng() * deck.length), 1)[0];
  hand.board = board;
  const cards = splitCards(board);
  if (from < 3) hand.steps.push({ type: "card", street: "flop", cards: cards.slice(0, 3).join("") });
  if (from < 4) hand.steps.push({ type: "card", street: "turn", cards: cards[3] });
  if (from < 5) hand.steps.push({ type: "card", street: "river", cards: cards[4] });
  const sd = showdownOf(players.map((s) => hands[s]), board);
  const me = players.indexOf(hand.seat);
  const won = sd.winners.includes(me);
  const share = won ? (pot - rakeOf(pot, rake)) / sd.winners.length : 0;
  return finish(hand, {
    how: "showdown", why, won, split: won && sd.winners.length > 1, net: share - hand.put, pot,
    name: sd.names[me],
    shown: players.filter((s) => s !== hand.seat).map((s) => ({ seat: s, combo: hands[s], name: sd.names[players.indexOf(s)], won: sd.winners.includes(players.indexOf(s)) })),
  });
}

async function startFlop(hand, at, env) {
  const rng = env.rng || Math.random;
  const node = at.node;
  const players = node.p;
  const cfg = hand.pack.config;
  const base = { players, reach: at.reach, pot: node.pot, rake: cfg.rake };
  hand.pot = node.pot;
  if (!(node.spr > 0.01)) return runOut(hand, env, { ...base, why: "allin" });
  if (players.length !== 2) return runOut(hand, env, { ...base, why: "multiway" });
  const [oop, ip] = players;
  const spot = findSpot(env.index, { line: describeLine(at.line), oop, ip, pot: node.pot, stack: cfg.stack_bb - at.invested[oop], rake: cfg.rake?.rate });
  if (!spot) return runOut(hand, env, { ...base, why: "nospot" });
  const flop = dealFlop(spot, spotFlopShares(spot, env.index.flops), deadOf(hand), rng);
  if (!flop) return runOut(hand, env, { ...base, why: "nospot" });
  let sol;
  try {
    sol = await env.loadSolution(spot.id, flop);
  } catch {
    return runOut(hand, env, { ...base, why: "nospot" });
  }
  const side = spot.oop === pf.SEATS[hand.seat] ? "oop" : "ip";
  const vside = other(side);
  const start = sol.reach.get("");
  const mine = sol.hands[side].indexOf(hand.combo);
  if (mine < 0 || !(start[side][mine] > 1e-4)) return runOut(hand, env, { ...base, why: "range" });
  const mineCards = splitCards(hand.combo);
  const weights = Array.from(start[vside], (w, i) => (mineCards.some((c) => sol.hands[vside][i].includes(c)) ? 0 : w));
  if (!weights.some((w) => w > 0)) return runOut(hand, env, { ...base, why: "range" });
  const vi = sampleIndex(weights, rng);
  if (Math.abs((spot.rake?.rate || 0) - (cfg.rake?.rate || 0)) > 1e-9) hand.notes.push("rake");
  hand.post = {
    spot, sol, flop, side, vside,
    vseat: side === "oop" ? ip : oop,
    vcombo: sol.hands[vside][vi],
    vindex: vi,
    vreach: Float64Array.from(weights),
    reach: start[side][mine],
    node: sol.root,
    start: node.pot,
    put: { oop: 0, ip: 0 },
    aggressive: 0,
    sub: null,
    line: null,
    pending: null,
    last: null,
  };
  hand.street = "flop";
  hand.board = flop;
  hand.steps.push({ type: "card", street: "flop", cards: flop });
  return null;
}

function postType(node, aggressive) {
  if (node.to_call_bb > 0) return aggressive >= 2 ? "raise" : "bet";
  return node.player === "oop" ? "first" : "checked";
}

const rowOf = (node, combo) => {
  const i = node.combos.indexOf(combo);
  return i >= 0 ? node.hands[i] : null;
};

/** A hand's strategy at a node; one the solver has no row for (very rare) plays like the range. */
function strategyOr(node, row) {
  const k = node.actions.length;
  if (row) return row.slice(1, 1 + k);
  return frequencies(node.hands.map((r) => (r ? r[0] : 0)), node.hands.map((r) => (r ? r.slice(1, 1 + k) : null)), k);
}

async function stepPostflop(hand, env) {
  const P = hand.post;
  if (P.pending) return startTurn(hand, env);
  if (P.sub) return stepSubgame(hand, env);
  const node = P.node;
  hand.pot = node.pot_bb;
  if (node.player === P.side) {
    const row = rowOf(node, hand.combo);
    if (!row) return showdownEnds(hand, env, "lost");
    if (node.actions.length === 1) {
      applyPost(hand, env, node, 0, "forced");
      return null;
    }
    return postDecision(hand, node, row, {
      lib: true,
      key: hand.opponent ? null : { id: `flops|${P.spot.id}|${P.flop}|${node.path.join("/")}|${hand.combo}`, src: "flops", spot: P.spot.id, flop: P.flop, path: node.path.slice(), combo: hand.combo },
    });
  }
  // The other player: the solver's strategy for their hand, or the player type's.
  let strat;
  let typed = null;
  if (hand.opponent) {
    typed = typeStrategies(node, P.vreach, hand.opponent, hand.strength, "flop", P.aggressive);
    strat = typed[P.vindex] || strategyOr(node, null);
  } else {
    strat = strategyOr(node, rowOf(node, P.vcombo));
  }
  const i = sampleIndex(strat, env.rng || Math.random);
  if (typed) for (let h = 0; h < P.vreach.length; h++) P.vreach[h] *= typed[h] ? typed[h][i] : 0;
  applyPost(hand, env, node, i, "opp");
  return null;
}

function postDecision(hand, node, row, { key, lib, basis = "gto", gto = undefined }) {
  const P = hand.post;
  const k = node.actions.length;
  const street = hand.street;
  return {
    street, seat: hand.seat, hero: P.side, basis,
    title: `${P.spot.name} · ${street}`, spotName: P.spot.name,
    names: { oop: P.spot.oop, ip: P.spot.ip },
    actions: node.actions.map((a) => ({ type: a.type, text: actionText(a), color: actionColor(a, node.actions) })),
    freq: row.slice(1, 1 + k), ev: row.slice(1 + k, 1 + 2 * k), gtoFreq: gto,
    pot: node.pot_bb, toCall: node.to_call_bb,
    evNote: "EV is what the hand expects to win from here in bb, counting the chips already in the pot.",
    leak: { street, type: postType(node, P.aggressive), ...(basis === "exploit" ? { vs: hand.opponent.id } : {}) },
    aggressive: P.aggressive,
    key,
    post: { node, row, lib, board: hand.board },
  };
}

/** Whether an action of yours can stand: the solver plays it with your hand, or nothing after it needs a strategy for it. */
function standsPost(hand, d, i) {
  const { node, lib } = d.post;
  const a = node.actions[i];
  if (a.type === "fold") return true;
  if (hand.post.reach * d.freq[i] >= POST_REACH) return true;
  // On the flop, a call or check that goes to the turn (the turn is solved with your hand in);
  // later, a call or check that ends the betting.
  if (lib) return !node.children[i] && (a.type === "call" || a.type === "check");
  const river = splitCards(node.board).length === 5;
  if (a.type === "call") return river || !node.actions.some((x) => AGGRESSIVE.has(x.type));
  return a.type === "check" && river && node.player === "ip";
}

function actPostflop(hand, d, choice, env) {
  const rng = env.rng || Math.random;
  const { node } = d.post;
  let step = choice;
  if (!standsPost(hand, d, choice)) {
    const open = d.freq.map((f, i) => (standsPost(hand, d, i) ? f : 0));
    step = sampleIndex(open.some((f) => f > 0) ? open : d.freq, rng);
  }
  hand.post.reach *= Math.max(d.freq[step], step === choice ? 1e-3 : 0);
  applyPost(hand, env, node, step, "you", { grade: d.grade, chose: step === choice ? null : node.actions[choice] });
  return step;
}

/** One action after the flop: the chips, the log, and where the hand goes next. */
function applyPost(hand, env, node, i, who, extra = {}) {
  const P = hand.post;
  const a = node.actions[i];
  const side = node.player;
  const add = a.add_bb || 0;
  P.put[side] += add;
  if (side === P.side) hand.put += add;
  hand.pot = node.pot_bb + add;
  if (AGGRESSIVE.has(a.type)) P.aggressive++;
  P.last = { action: a, side };
  hand.steps.push({ type: "post", street: hand.street, side, seat: side === P.side ? hand.seat : P.vseat, action: a, who, ...extra });
  if (P.sub) {
    P.sub.history.push(i);
    return;
  }
  const child = node.children[i];
  if (child) {
    P.node = child;
    return;
  }
  if (a.type === "fold") return foldEnds(hand, side);
  if (node.turns[i]) {
    P.pending = { node, action: i, report: node.turns[i] };
    return;
  }
  // An all-in was called: no more betting.
  showdownEnds(hand, env);
}

const totalPot = (P) => P.start + P.put.oop + P.put.ip;

function foldEnds(hand, folder) {
  const P = hand.post;
  if (folder === P.side) return finish(hand, { how: "fold", won: false, net: -hand.put });
  const total = totalPot(P);
  const uncalled = Math.max(0, P.put[P.side] - P.put[P.vside]);
  const pot = total - uncalled;
  return finish(hand, { how: "fold", won: true, net: total - rakeOf(pot, P.spot.rake) - hand.put, pot });
}

/** The betting is over with both players in: the chips that weren't matched go back, and the rest of the board comes. */
function showdownEnds(hand, env, why = null) {
  const P = hand.post;
  const matched = Math.min(P.put.oop, P.put.ip);
  hand.put -= P.put[P.side] - matched;
  P.put.oop = matched;
  P.put.ip = matched;
  const players = P.side === "oop" ? [hand.seat, P.vseat] : [P.vseat, hand.seat];
  return runOut(hand, env, { players, combos: { [P.vseat]: P.vcombo }, pot: totalPot(P), rake: P.spot.rake, why });
}

// ---- Turn and river: pt-server solves what's left -----------------------------------------------

function floorCombo(list, combo) {
  const at = list.find((x) => x[0] === combo);
  if (at) at[1] = Math.max(at[1], FLOOR);
  else list.push([combo, FLOOR]);
  return at ? at[1] : FLOOR;
}

async function startTurn(hand, env) {
  const rng = env.rng || Math.random;
  const P = hand.post;
  const { node, action, report } = P.pending;
  P.pending = null;
  const card = pick(remaining(deadOf(hand, P.vcombo)), rng);
  const ranges = lineRanges(P.sol, node, action);
  const standard = (ranges[P.side].find((x) => x[0] === hand.combo)?.[1] || 0) >= 1e-3;
  if (hand.opponent) {
    ranges[P.vside] = [];
    P.sol.hands[P.vside].forEach((combo, h) => {
      const w = Math.round(Math.min(1, P.vreach[h]) * 1e4) / 1e4;
      if (w > 0) ranges[P.vside].push([combo, w]);
    });
  }
  P.reach = floorCombo(ranges[P.side], hand.combo);
  floorCombo(ranges[P.vside], P.vcombo);
  const spot = { ...turnSpot(P.spot, P.sol, node, action, report), ranges: { oop: rangeText(ranges.oop), ip: rangeText(ranges.ip) } };
  const opts = hand.opponent ? { profile: typeRequest(hand.opponent, hand.strength, P.vside) } : {};
  const sub = { spot, board: P.flop + card, key: null, opts, history: [], typed: false };
  hand.board = sub.board;
  hand.street = "turn";
  P.aggressive = 0;
  P.last = null;
  hand.steps.push({ type: "card", street: "turn", cards: card });
  try {
    const res = await env.solveSubgame(sub.spot, sub.board, opts);
    sub.key = res.key;
    sub.typed = !!(hand.opponent && res.profile);
  } catch (e) {
    return showdownEnds(hand, env, e.message === "no-server" ? "noserver" : "nosolve");
  }
  if (hand.opponent && !sub.typed) hand.notes.push("oldserver");
  P.sub = sub;
  P.line = { path: node.path.slice(), action, turn: card, standard };
  return null;
}

async function stepSubgame(hand, env) {
  const rng = env.rng || Math.random;
  const P = hand.post;
  const sub = P.sub;
  let node;
  try {
    node = await env.subgameNode(sub, sub.history);
  } catch (e) {
    return showdownEnds(hand, env, e.message === "no-server" ? "noserver" : "nosolve");
  }
  if (node.type === "terminal") {
    if (P.last?.action.type === "fold") return foldEnds(hand, P.last.side);
    return showdownEnds(hand, env);
  }
  if (node.type === "chance") {
    const dead = deadOf(hand, P.vcombo);
    const cards = (node.cards || []).filter((c) => c.card !== undefined && !dead.has(c.name));
    if (!cards.length) return showdownEnds(hand, env, "lost");
    const river = pick(cards, rng);
    sub.history.push(river.card);
    hand.board += river.name;
    hand.street = "river";
    P.aggressive = 0;
    P.last = null;
    hand.steps.push({ type: "card", street: "river", cards: river.name });
    return null;
  }
  hand.pot = node.pot_bb;
  if (node.player === P.side) {
    const row = rowOf(node, hand.combo);
    if (!row) return showdownEnds(hand, env, "lost");
    if (node.actions.length === 1) {
      applyPost(hand, env, node, 0, "forced");
      return null;
    }
    const k = node.actions.length;
    let gto;
    if (sub.typed && node.compare?.hands) {
      const g = node.compare.hands[node.combos.indexOf(hand.combo)];
      gto = g ? g.slice(1, 1 + k) : null;
    }
    const L = P.line;
    const key = !hand.opponent && L.standard
      ? {
        id: `flops|${P.spot.id}|${P.flop}|${L.path.join("/")}|${L.action}|${L.turn}|${sub.history.join(",")}|${hand.combo}`,
        src: "flops", spot: P.spot.id, flop: P.flop, path: L.path, action: L.action, turn: L.turn, history: sub.history.slice(), combo: hand.combo,
      }
      : null;
    return postDecision(hand, node, row, { key, lib: false, basis: sub.typed ? "exploit" : "gto", gto });
  }
  // With a player type built into the solve, the other player's row is already the type's play.
  applyPost(hand, env, node, sampleIndex(strategyOr(node, rowOf(node, P.vcombo)), rng), "opp");
  return null;
}

// ---- Your decisions -----------------------------------------------------------------------------

/**
 * Takes your action at a decision: grades it, plays it (or, when the solver has no strategy
 * after it, one of the solver's own actions) and keeps it with the hand. Returns the decision.
 */
export function act(hand, d, choice, env = {}) {
  const best = d.ev.indexOf(Math.max(...d.ev));
  const lossBb = Math.max(0, d.ev[best] - d.ev[choice]);
  d.choice = choice;
  d.best = best;
  d.lossBb = lossBb;
  d.grade = grade(lossBb, d.pot, d.freq[choice]);
  d.board = hand.board;
  d.combo = hand.combo;
  d.stood = d.street === "preflop" ? actPreflop(hand, d, choice, env) : actPostflop(hand, d, choice, env);
  hand.decisions.push(d);
  return d;
}

/** The entry a graded decision adds to the log the Progress tab reads (progress.js). */
export function logEntry(d, now = Date.now()) {
  const lp = d.pot > 0 ? (d.lossBb / d.pot) * 100 : 0;
  return {
    t: now, src: "play", ...d.leak, loss: +d.lossBb.toFixed(3), lp: +lp.toFixed(2), ok: d.grade.cls === "good" ? 1 : 0,
    g: GRADES.indexOf(d.grade.label), spot: d.spotName, ...(d.hero ? { pos: d.hero } : {}),
  };
}

// ---- Words for the hand log ---------------------------------------------------------------------

function preVerb(st, you) {
  const s = (third, second) => (you ? second : third);
  switch (st.kind) {
    case "fold": return s("folds", "fold");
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

function postVerb(a, you) {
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

/** What a step of the hand did, in words: "opens to 2.5bb", or for yours "call 1.8bb". */
export function stepVerb(step, you = step.who !== "opp") {
  return step.type === "pre" ? preVerb(step, you) : postVerb(step.action, you);
}

/** The action you picked, when the hand went on with another one. */
export function choseVerb(step) {
  if (!step.chose) return null;
  return step.type === "pre" ? preVerb(step.chose, true) : postVerb(step.chose, true);
}

/** Why a pot was run out with no more betting, or a hand dealt again. */
export const WHY = {
  allin: "All the chips went in before the flop.",
  multiway: "Three players saw the flop. The library only has heads-up pots, so the hand was run out with no more betting.",
  nospot: "The library has no solved flop for this pot, so the hand was run out with no more betting.",
  range: "The library's range for this pot doesn't have your hand, so the hand was run out with no more betting.",
  noserver: "The turn and river need the solver server (pt-server), so the hand was run out with no more betting.",
  nosolve: "The solver couldn't solve the turn, so the hand was run out with no more betting.",
  lost: "The solver has no strategy for your hand from here, so the hand was run out with no more betting.",
  rare: "This line is too rare for the chart to have kept, so the hand is dealt again.",
  nostrategy: "The chart has no strategy for your hand here, so the hand is dealt again.",
  deal: "Couldn't deal the other players a hand, so the hand is dealt again.",
};

/** Notes about how a hand was played. */
export const NOTES = {
  rake: "The library's flop solves for this pot are without rake, so the flop was played as if there were none. The rake still comes out of the pot.",
  oldserver: "This pt-server is too old to play player types on the turn and river, so they played GTO there. Rebuild it (see Run it in the README).",
};

// ---- Session numbers ----------------------------------------------------------------------------

export function emptyStats() {
  return { hands: 0, net: 0, loss: 0, decisions: 0, correct: 0, grades: [0, 0, 0, 0], flops: 0, showdowns: 0 };
}

/** Adds a finished hand to a stats object (a hand dealt again counts for nothing). */
export function addHand(stats, hand) {
  if (!hand.over || hand.result?.how === "void") return stats;
  stats.hands += 1;
  stats.net = +(stats.net + hand.result.net).toFixed(3);
  if (splitCards(hand.board).length >= 3) stats.flops += 1;
  if (hand.result.how === "showdown") stats.showdowns += 1;
  for (const d of hand.decisions) {
    stats.decisions += 1;
    stats.loss = +(stats.loss + d.lossBb).toFixed(3);
    if (d.grade.cls === "good") stats.correct += 1;
    const g = GRADES.indexOf(d.grade.label);
    if (g >= 0) stats.grades[g] += 1;
  }
  return stats;
}

/** Rates of a stats object: bb won and EV lost per 100 hands, and the share of decisions right. */
export function rates(stats) {
  const per = (x) => (stats.hands ? (x / stats.hands) * 100 : null);
  return { net100: per(stats.net), loss100: per(stats.loss), accuracy: stats.decisions ? stats.correct / stats.decisions : null };
}

/** A finished hand, short, for the list of hands played. */
export function handLine(hand, now = Date.now()) {
  return {
    t: now, seat: hand.seat, combo: hand.combo, board: hand.board, net: hand.result.net,
    loss: +hand.decisions.reduce((s, d) => s + d.lossBb, 0).toFixed(3),
    n: hand.decisions.length, bad: hand.decisions.filter((d) => d.grade.cls !== "good").length,
    how: hand.result.how, vs: hand.opponent?.id || null,
  };
}
