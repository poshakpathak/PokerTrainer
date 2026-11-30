// The review coach: explains in plain language why the solver plays a hand the way it does, from
// the solver's own numbers. For a decision it works out
//   - the board's texture, and what the turn or river card changed;
//   - who has the range advantage (equity) and the nut advantage (two pair or better);
//   - where your hand stands: what it is, its equity, how high it is in your range;
//   - how the other player answers each action, against your hand and on average (the gap is
//     your blockers), and your equity when a bet is called;
//   - what each bet size is made of (value, medium hands, draws and air), the price it lays and
//     the folds a pure bluff needs; facing a bet, the equity you need and how often you defend;
//   - how far your action was from the solver's best, in bb and as a share of the pot.
//
// The numbers come from the library's flop solves (fromLibrary), from pt-server's /api/coach
// (both ranges and the other player's answer to every action) or from a preflop chart. Facts are
// plain JSON, so a hand's analysis can keep them; the words are made from the facts each time
// they're shown. Text marks cards as {Ks7d2c} for the view to draw. No DOM here: coachview.js
// draws it.

import { splitCards, handClass, expandClass } from "./cards.js";
import { handFeatures } from "./simplify.js";
import { equityVsRange, scoreIds, idsOf } from "./handeval.js";
import { grade } from "./progress.js";
import * as pf from "./pfpack.js";

export const VERSION = 1;

// ---- Small helpers -----------------------------------------------------------------------------

const LOW = "23456789TJQKA";
const rankOf = (c) => LOW.indexOf(c[0]);
const RANK_NAME = ["deuce", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "jack", "queen", "king", "ace"];
const RANK_PLURAL = ["deuces", "threes", "fours", "fives", "sixes", "sevens", "eights", "nines", "tens", "jacks", "queens", "kings", "aces"];
const SUIT_PLURAL = { s: "spades", h: "hearts", d: "diamonds", c: "clubs" };
const SUIT_ONE = { s: "spade", h: "heart", d: "diamond", c: "club" };
const STREET_OF = { 3: "flop", 4: "turn", 5: "river" };
const AGGRESSIVE = new Set(["bet", "raise", "allin"]);

const r3 = (x) => Math.round(x * 1000) / 1000;
const r4 = (x) => Math.round(x * 10000) / 10000;
const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const pc = (x) => `${Math.round(x * 100)}%`;
const pc1 = (x) => `${(x * 100).toFixed(1)}%`;
const num = (x) => String(Math.round(x * 100) / 100);
const bbText = (x) => `${num(x)}bb`;
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
const an = (word) => (/^[aeiou8]/i.test(word) ? `an ${word}` : `a ${word}`);
const argmax = (xs) => xs.reduce((b, x, i) => (x > xs[b] ? i : b), 0);
const overlaps = (a, b) => {
  const x = [a.slice(0, 2), a.slice(2, 4)];
  return x.includes(b.slice(0, 2)) || x.includes(b.slice(2, 4));
};
const join = (items, word) => (items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} ${word} ${items.at(-1)}`);
const andList = (items) => join(items, "and");
const orList = (items) => join(items, "or");

// ---- Hand groups -------------------------------------------------------------------------------

/** The hand types of simplify.js in six groups, strongest first, for range breakdowns. */
export const GROUPS = [
  { id: "nuts", name: "Two pair or better", short: "two pair or better", cats: ["strong"] },
  { id: "over", name: "Overpairs", short: "overpairs", cats: ["overpair"] },
  { id: "top", name: "Top pair", short: "top pairs", cats: ["tpgk", "tpwk"] },
  { id: "pair", name: "Weaker pairs", short: "weaker pairs", cats: ["second", "weak"] },
  { id: "draw", name: "Draws", short: "draws", cats: ["draw", "weakdraw"] },
  { id: "air", name: "Ace high and air", short: "ace high and air", cats: ["acehigh", "air"] },
];
const GROUP_OF = Object.fromEntries(GROUPS.flatMap((g) => g.cats.map((c) => [c, g.id])));
const groupOf = (combo, board) => GROUP_OF[handFeatures(combo, board).cat];

/** Shares of a weighted list of combos ([{combo, w}]) by group: {shares: {group: share}, total}. */
export function breakdown(list, board) {
  const shares = Object.fromEntries(GROUPS.map((g) => [g.id, 0]));
  let total = 0;
  for (const { combo, w } of list) {
    if (!(w > 0)) continue;
    shares[groupOf(combo, board)] += w;
    total += w;
  }
  for (const g of GROUPS) shares[g.id] = total > 0 ? r4(shares[g.id] / total) : 0;
  return { shares, total: r3(total) };
}

/** Top pair or better, weaker pairs, and draws and air: the three parts of a bet or a range. */
const strongPart = (b) => b.shares.nuts + b.shares.over + b.shares.top;
const bluffPart = (b) => b.shares.draw + b.shares.air;

// ---- Board texture -----------------------------------------------------------------------------

function hasRun(set, hi) {
  for (let r = hi; r > hi - 5; r--) if (!set.has(r < 0 ? 12 : r)) return false;
  return true;
}

function straightTops(set) {
  const out = [];
  for (let hi = 12; hi >= 3; hi--) if (hasRun(set, hi)) out.push(hi);
  return out;
}

/** Whether adding these ranks to the board's makes a straight the board doesn't have alone. */
function makesStraight(boardSet, extra) {
  const own = new Set(straightTops(boardSet));
  return straightTops(new Set([...boardSet, ...extra])).some((t) => !own.has(t));
}

/**
 * The texture of a board of 3 to 5 cards: {street, n, suits (most of one suit), suit, paired
 * (most of one rank), pairs, high (top rank, 2 = 0), broadways, made (two-rank holdings that make
 * a straight), example (one of them, like "JT"), oneCard (single ranks that make one), draws
 * (holdings with an open-ended or double gutshot draw), guts (with a gutshot), wet (0 to 3)}.
 */
export function boardTexture(board) {
  const cards = splitCards(board);
  const n = cards.length;
  const ranks = cards.map(rankOf);
  const set = new Set(ranks);
  const bySuit = {};
  for (const c of cards) bySuit[c[1]] = (bySuit[c[1]] || 0) + 1;
  const [suit, suits] = Object.entries(bySuit).sort((a, b) => b[1] - a[1])[0];
  const byRank = {};
  for (const r of ranks) byRank[r] = (byRank[r] || 0) + 1;
  const paired = Math.max(...Object.values(byRank));
  const pairs = Object.values(byRank).filter((x) => x >= 2).length;
  const pairRank = +Object.keys(byRank).find((r) => byRank[r] === paired);
  let made = 0;
  let example = null;
  let draws = 0;
  let guts = 0;
  for (let a = 12; a >= 0; a--) {
    if (set.has(a)) continue;
    for (let b = a - 1; b >= 0; b--) {
      if (set.has(b)) continue;
      if (makesStraight(set, [a, b])) {
        made++;
        example ??= LOW[a] + LOW[b];
        continue;
      }
      if (n === 5) continue;
      let outs = 0;
      for (let r = 0; r < 13; r++) if (r !== a && r !== b && !set.has(r) && makesStraight(set, [a, b, r])) outs++;
      if (outs >= 2) draws++;
      else if (outs === 1) guts++;
    }
  }
  let oneCard = 0;
  for (let r = 0; r < 13; r++) if (!set.has(r) && makesStraight(set, [r])) oneCard++;
  let wet = 0;
  if (n === 3) wet += suits === 3 ? 1.5 : suits === 2 ? 0.8 : 0;
  else if (n === 4) wet += suits >= 3 ? 1.3 : Object.values(bySuit).filter((x) => x === 2).length * 0.5;
  else wet += suits >= 3 ? 1.2 : 0;
  wet += Math.min(1.5, made * 0.35 + (n < 5 ? draws * 0.1 : 0) + (n >= 4 && oneCard ? 0.6 : 0));
  if (paired >= 2) wet -= 0.3;
  wet = Math.max(0, Math.min(3, wet));
  return {
    street: STREET_OF[n], n, suits, suit, paired, pairs, pairRank, high: Math.max(...ranks),
    broadways: [...set].filter((r) => r >= 8).length, made, example, oneCard, draws, guts, wet: r3(wet),
  };
}

function wetWord(t) {
  if (t.wet < 0.5) return "dry";
  if (t.wet < 1.2) return "fairly dry";
  if (t.wet < 2) return "wet";
  return "very wet";
}

/**
 * A few sentences on a board's texture: "{Ks7d2c} is dry and king high. It's rainbow, so there
 * are no flush draws. There are no straight draws."
 */
export function textureText(board) {
  const t = boardTexture(board);
  const out = [];
  const top = RANK_NAME[t.high];
  const high = t.high === 12 ? "ace high" : t.high <= 7 ? `low (${top} high)` : t.broadways >= 2 ? `${top} high with ${t.broadways} broadway cards` : `${top} high`;
  out.push(`{${splitCards(board).join("")}} is ${wetWord(t)} and ${high}.`);
  if (t.n === 3) {
    if (t.suits === 3) out.push(`It's monotone: any two ${SUIT_PLURAL[t.suit]} make a flush, and a single ${SUIT_ONE[t.suit]} is a flush draw.`);
    else if (t.suits === 2) out.push("It's two-tone, so flush draws are possible.");
    else out.push("It's rainbow, so there are no flush draws.");
  } else if (t.suits >= 4) out.push(`There are four ${SUIT_PLURAL[t.suit]}: any ${SUIT_ONE[t.suit]} makes a flush.`);
  else if (t.suits === 3) out.push(`There are three ${SUIT_PLURAL[t.suit]}, so flushes are possible.`);
  else if (t.n === 4 && t.suits === 2) out.push("Flush draws are possible, but no flush yet.");
  else out.push("No flush is possible.");
  if (t.paired >= 3) out.push("There are trips on the board.");
  else if (t.pairs >= 2) out.push("There are two pairs on the board.");
  else if (t.paired === 2) out.push(`The board is paired (${RANK_PLURAL[t.pairRank]}).`);
  const draws = t.n === 5 || (t.n >= 4 && t.oneCard > 0) ? ""
    : t.draws >= 6 ? "lots of straight draws" : t.draws > 0 ? "some straight draws" : t.guts > 0 ? "only gutshot straight draws" : "no straight draws";
  if (t.n >= 4 && t.oneCard > 0) out.push("A single card makes a straight.");
  else if (t.made >= 3) out.push(`It's connected: ${t.made} different holdings make a straight, like ${t.example}${draws ? `, and there are ${draws}` : ""}.`);
  else if (t.made > 0) out.push(`A straight is possible with ${t.example}${t.made > 1 ? " and one other holding" : ""}${draws ? `, and there are ${draws}` : ""}.`);
  else if (t.n === 5) out.push("No straight is possible.");
  else out.push(`There are ${draws}.`);
  return out.join(" ");
}

/** What the last card of `board` did, as "{Ah} is an overcard and brings a third heart". */
export function cardText(board) {
  const cards = splitCards(board);
  const card = cards.at(-1);
  const before = cards.slice(0, -1);
  const r = rankOf(card);
  const prev = before.map(rankOf);
  const t0 = boardTexture(before.join(""));
  const t1 = boardTexture(cards.join(""));
  const parts = [];
  if (prev.includes(r)) parts.push("pairs the board");
  else if (r > Math.max(...prev)) parts.push("is an overcard");
  const same = before.filter((c) => c[1] === card[1]).length;
  if (same === 2) parts.push(`brings a third ${SUIT_ONE[card[1]]}, so flushes are possible now`);
  else if (same >= 3) parts.push(`is a fourth ${SUIT_ONE[card[1]]}`);
  else if (same === 1 && cards.length === 4) parts.push("adds a flush draw");
  if (t1.oneCard > 0 && t0.oneCard === 0 && cards.length === 4) parts.push("puts four to a straight on the board");
  else if (t1.made > t0.made && t0.made === 0) parts.push("makes straights possible");
  else if (t1.made > t0.made + 1) parts.push("completes more straights");
  if (!parts.length) parts.push(r <= 6 ? "is a low card that changes little" : "changes little");
  return `{${card}} ${andList(parts)}`;
}

// ---- Your hand ---------------------------------------------------------------------------------

/** Whether a combo holds the best card of `suit` that isn't on the board. */
function holdsTopOfSuit(combo, board, suit) {
  const on = new Set(splitCards(board).filter((c) => c[1] === suit).map(rankOf));
  let top = 12;
  while (on.has(top)) top--;
  return [combo.slice(0, 2), combo.slice(2, 4)].some((c) => c[1] === suit && rankOf(c) === top);
}

/** "top pair", "second pair", "third pair", "bottom pair (deuces)": the pair a hole card makes. */
function pairName(rank, board) {
  const distinct = [...new Set(splitCards(board).map(rankOf))].sort((a, b) => b - a);
  const i = distinct.indexOf(rank);
  if (i === 0) return "top pair";
  if (i === 1) return "second pair";
  if (i === distinct.length - 1) return `bottom pair (${RANK_PLURAL[rank]})`;
  return i === 2 ? "third pair" : `a pair of ${RANK_PLURAL[rank]}`;
}

/** Plain words for a hand: "top pair with a jack kicker", "a set of sevens", "the nut flush draw". */
export function describeHand(combo, board) {
  const f = handFeatures(combo, board);
  const hole = [combo.slice(0, 2), combo.slice(2, 4)];
  const cards = splitCards(board);
  const ranks = cards.map(rankOf);
  const [hi, lo] = hole.map(rankOf).sort((a, b) => b - a);
  const pairWords = () => {
    if (f.pocket) return `pocket ${RANK_PLURAL[hi]}`;
    const r = [hi, lo].find((x) => ranks.includes(x));
    return r === undefined ? null : pairName(r, board);
  };
  const drawWords = () => {
    const d = [];
    if (f.fd) {
      const s = "shdc".split("").find((x) => hole.some((c) => c[1] === x) && hole.filter((c) => c[1] === x).length + cards.filter((c) => c[1] === x).length === 4);
      d.push(s && holdsTopOfSuit(combo, board, s) ? "the nut flush draw" : "a flush draw");
    }
    if (f.oesd) d.push("an open-ended straight draw");
    else if (f.gutshot) d.push("a gutshot");
    return d;
  };
  switch (f.cat) {
    case "strong": {
      const cat = scoreIds(idsOf(combo + board)) >>> 26;
      if (cat >= 8) return "a straight flush";
      if (cat === 7) return "four of a kind";
      if (cat === 6) return "a full house";
      if (cat === 5) {
        const s = "shdc".split("").find((x) => cards.filter((c) => c[1] === x).length >= 3);
        return s && holdsTopOfSuit(combo, board, s) ? "the nut flush" : "a flush";
      }
      if (cat === 4) return "a straight";
      if (cat === 3) return f.pocket ? `a set of ${RANK_PLURAL[hi]}` : `trips (${RANK_PLURAL[ranks.find((r) => r === hi || r === lo)]})`;
      if (cat === 2) return "two pair";
      return "a strong hand";
    }
    case "overpair": return `an overpair (pocket ${RANK_PLURAL[hi]})`;
    case "tpgk": return `top pair with ${an(RANK_NAME[f.kicker])} kicker`;
    case "tpwk": return `top pair with a weak kicker (${an(RANK_NAME[f.kicker])})`;
    case "second": return f.pocket ? `pocket ${RANK_PLURAL[hi]}, between the top two cards` : "second pair";
    case "weak": return f.pocket ? `pocket ${RANK_PLURAL[hi]}, a weak pair` : pairWords() || "a weak pair";
    case "draw": {
      const p = pairWords();
      const d = drawWords();
      return p ? `${p} and ${andList(d)}` : `${andList(d)}${d.length > 1 ? " (a combo draw)" : ""}`;
    }
    case "weakdraw": {
      const d = f.gutshot ? ["a gutshot"] : [];
      if (f.bdfd) d.push("a backdoor flush draw");
      return `${hi === 12 ? "ace high" : f.overcards ? "two overcards" : `${RANK_NAME[hi]} high`} and ${andList(d)}`;
    }
    default: {
      // Ace high or nothing: overcards and a backdoor flush draw (with one card) are what it has.
      const extras = [...(f.overcards ? ["two overcards"] : []), ...(f.bdfd ? ["a backdoor flush draw"] : [])];
      const high = f.cat === "acehigh" ? "ace high" : `${RANK_NAME[hi]} high`;
      if (f.bdfd) return `${high} with ${andList(extras)}`;
      return `${high}${f.overcards ? " with two overcards" : ""}${f.cat === "acehigh" ? "" : " and no draw"}`;
    }
  }
}

const CAT_NAMES = {
  strong: "hands of two pair or better", overpair: "overpairs", tpgk: "top pairs with a good kicker", tpwk: "top pairs with a weak kicker",
  second: "second pairs", weak: "weak pairs", draw: "strong draws", weakdraw: "weak draws", acehigh: "ace-high hands", air: "hands with nothing",
};

// ---- Reading a decision ------------------------------------------------------------------------

/** The hands that reach a decision: [{i, combo, w, strat, ev, eq}]. */
function rowsOf(node) {
  const k = node.actions.length;
  const out = [];
  node.hands.forEach((row, i) => {
    if (!row || !(row[0] > 0)) return;
    out.push({ i, combo: node.combos[i], w: row[0], strat: row.slice(1, 1 + k), ev: row.slice(1 + k, 1 + 2 * k), eq: row.length > 1 + 2 * k ? row[1 + 2 * k] : null });
  });
  return out;
}

/**
 * How far the hands at a decision are from their own best play, on average: the EV of the best
 * action minus the EV of the solver's mix, weighted by reach, in bb. At equilibrium every action
 * a hand takes is worth the same, so this is about zero where the solve has settled and large on
 * lines it rarely reached.
 */
function regretOf(rows) {
  let total = 0;
  let w = 0;
  for (const h of rows) {
    const best = Math.max(...h.ev);
    const mix = h.strat.reduce((t, s, a) => t + s * h.ev[a], 0);
    total += h.w * Math.max(0, best - mix);
    w += h.w;
  }
  return w > 0 ? total / w : 0;
}

function rangeFreq(rows, k) {
  const f = new Array(k).fill(0);
  let t = 0;
  for (const h of rows) {
    t += h.w;
    for (let a = 0; a < k; a++) f[a] += h.w * h.strat[a];
  }
  return f.map((x) => (t > 0 ? r4(x / t) : 0));
}

/**
 * The coach's inputs for a decision of the library's flop solves (data.js loadSolution), in the
 * shape of pt-server's /api/coach: {other, answers}. The other player's range comes from their
 * last decision on the way here (their reach there times the action they took), and so does
 * their equity, which is against the same range of yours. Before they've acted, their range is
 * the one they start with, with no equity per hand.
 */
export function fromLibrary(sol, node) {
  const villain = node.player === "oop" ? "ip" : "oop";
  const combos = sol.hands[villain];
  let reach = null;
  let eq = null;
  const d = node.path.length - 1;
  const at = d >= 0 ? sol.byPath.get(node.path.slice(0, d).join(" / ")) : null;
  if (at && at.player === villain) {
    const a = at.labels.indexOf(node.path[d]);
    const k = at.actions.length;
    reach = new Array(combos.length).fill(0);
    eq = new Array(combos.length).fill(null);
    at.hands.forEach((row, i) => {
      if (!row) return;
      reach[i] = row[0] * row[1 + a];
      eq[i] = row.length > 1 + 2 * k ? row[1 + 2 * k] : null;
    });
  } else {
    const first = node.children.find((c) => c && c.player === villain) || sol.nodes.find((x) => x.player === villain && x.path.length <= 1);
    reach = new Array(combos.length).fill(0);
    if (first) first.hands.forEach((row, i) => row && (reach[i] = row[0]));
  }
  const other = { player: villain, combos, hands: reach.map((w, i) => (w > 1e-4 ? [r3(w), eq?.[i] ?? null] : null)) };
  const answers = node.actions.map((a, j) => {
    const child = node.children[j];
    if (!child || child.player !== villain) return { type: a.type === "fold" ? "terminal" : "chance" };
    const k = child.actions.length;
    return {
      type: "decision", player: villain, actions: child.actions, pot_bb: child.pot_bb, to_call_bb: child.to_call_bb,
      freq: rangeFreq(rowsOf(child), k), hands: child.hands.map((row) => (row ? row.slice(1, 1 + k) : null)),
      unsettled: r3(regretOf(rowsOf(child)) / (child.pot_bb || 1)),
    };
  });
  return { other, answers };
}

/**
 * The facts the coach explains a postflop decision from.
 * input: {
 *   node       the decision: {player, actions, pot_bb, to_call_bb, combos, hands, equity, ev_bb, board}
 *   combo      your hand, e.g. "AsKd"
 *   board      the board at the decision (default node.board)
 *   names      {oop, ip}: the seats' names
 *   chosen     the action you took (index), or null
 *   facing     "bet" or "raise" when facing one (default: "bet" when there's something to call)
 *   aggressor  "oop" or "ip": who raised last before the flop, if known
 *   other      the other player's range: {combos, hands: [[reach, equity] | null]}, equity optional
 *   answers    per action: {type: "decision", actions, freq, hands, called?} | {type: "chance" | "terminal"}
 *   change     {before, after, better, of}: your range's equity before and after this street's
 *              card, and how many of the cards that could come are better for you
 * }
 * Works without `other` and `answers` too, with less to say.
 */
export function postflopFacts(input) {
  const { node, combo, names = { oop: "OOP", ip: "IP" }, chosen = null, other = null, answers = null, change = null } = input;
  const board = input.board || node.board;
  const hero = node.player;
  const villain = hero === "oop" ? "ip" : "oop";
  const k = node.actions.length;
  const side = (p) => (p === "oop" ? 0 : 1);
  const pot = node.pot_bb;
  const toCall = node.to_call_bb || 0;
  const mine = rowsOf(node);
  const me = mine.find((h) => h.combo === combo || h.combo === combo.slice(2, 4) + combo.slice(0, 2)) || null;
  const theirs = other
    ? other.combos.map((c, i) => other.hands[i] && { i, combo: c, w: other.hands[i][0], eq: other.hands[i][1] ?? null }).filter(Boolean)
    : null;

  const facts = {
    v: VERSION, kind: "post", street: STREET_OF[splitCards(board).length], board, hero, villain,
    names: { oop: names.oop, ip: names.ip }, aggressor: input.aggressor || null,
    pot, toCall, combo, chosen, facing: toCall > 0 ? input.facing || "bet" : null,
    actions: node.actions.map((a) => Object.fromEntries(["type", "add_bb", "to_bb", "pct"].filter((k) => a[k] != null).map((k) => [k, a[k]]))),
    eq: node.equity ? [node.equity[side(hero)], node.equity[side(villain)]] : null,
    mine: breakdown(mine, board),
    theirs: theirs?.length ? breakdown(theirs, board) : null,
    freq: rangeFreq(mine, k),
    change,
    unsettled: r3(regretOf(mine) / (pot || 1)),
  };

  // What each action of your range is made of; for bets, how much of it is ahead when called.
  facts.parts = node.actions.map((a, j) => {
    const b = breakdown(mine.map((h) => ({ combo: h.combo, w: h.w * h.strat[j] })), board);
    const called = answers?.[j]?.called;
    let ahead = null;
    if (called && AGGRESSIVE.has(a.type)) {
      let v = 0;
      let t = 0;
      for (const h of mine) {
        const e = called[h.i];
        const w = h.w * h.strat[j];
        if (e == null || !(w > 0)) continue;
        t += w;
        if (e >= 0.5) v += w;
      }
      ahead = t > 0 ? r3(v / t) : null;
    }
    return { ...b, ahead };
  });

  // Your hand.
  const f = handFeatures(combo, board);
  facts.hand = { cat: f.cat, group: GROUP_OF[f.cat], desc: describeHand(combo, board), draw: !!(f.fd || f.oesd), gutshot: !!f.gutshot, bdfd: !!f.bdfd, inRange: !!me };
  if (me) {
    const sameType = mine.filter((h) => handFeatures(h.combo, board).cat === f.cat);
    const total = sum(mine.map((h) => h.w));
    Object.assign(facts.hand, {
      eq: me.eq, strat: me.strat.map(r3), ev: me.ev, best: argmax(me.ev), main: argmax(me.strat),
      above: me.eq != null && total > 0 ? r3(sum(mine.filter((h) => h.eq != null && h.eq > me.eq + 1e-9).map((h) => h.w)) / total) : null,
      typeFreq: rangeFreq(sameType, k), typeShare: total > 0 ? r3(sum(sameType.map((h) => h.w)) / total) : 0,
    });
  } else if (theirs?.length) {
    // The solver never has the hand here, but its equity is still worth knowing.
    const e = equityVsRange(combo, board, theirs.map((t) => [t.combo, t.w]));
    if (e) facts.hand.eq = r3(e.eq);
  }

  // How the other player answers each action: against your hand (the hands your cards remove
  // taken out) and on average, and your equity against the hands that call.
  facts.answers = node.actions.map((a, j) => {
    const ans = answers?.[j];
    if (!ans) return null;
    if (ans.type !== "decision" || !theirs) return { type: ans.type };
    const n = ans.actions.length;
    const you = new Array(n).fill(0);
    const avg = new Array(n).fill(0);
    let wy = 0;
    let wa = 0;
    const calling = [];
    const callAt = ans.actions.findIndex((x) => x.type === "call");
    for (const t of theirs) {
      const row = ans.hands[t.i];
      if (!row) continue;
      wa += t.w;
      for (let x = 0; x < n; x++) avg[x] += t.w * row[x];
      if (overlaps(t.combo, combo)) continue;
      wy += t.w;
      for (let x = 0; x < n; x++) you[x] += t.w * row[x];
      if (callAt >= 0 && row[callAt] > 0) calling.push([t.combo, t.w * row[callAt]]);
    }
    let called = null;
    if (callAt >= 0 && AGGRESSIVE.has(a.type) && calling.length) {
      const e = equityVsRange(combo, board, calling);
      called = e ? r3(e.eq) : null;
    }
    return {
      type: "decision", kinds: ans.actions.map((x) => x.type),
      you: you.map((x) => (wy > 0 ? r4(x / wy) : 0)), avg: avg.map((x) => (wa > 0 ? r4(x / wa) : 0)), called,
      unsettled: ans.unsettled ?? null,
    };
  });

  // Facing a bet: the price, and how often your range goes on.
  if (toCall > 0) {
    facts.need = r4(toCall / (pot + toCall));
    facts.mdf = facts.facing === "bet" ? r4((pot - toCall) / pot) : null;
    facts.defend = r4(sum(node.actions.map((a, j) => (a.type === "fold" ? 0 : facts.freq[j]))));
    if (theirs?.length && facts.street === "river") {
      const e = equityVsRange(combo, board, theirs.map((t) => [t.combo, t.w]));
      if (e) facts.showdown = { win: r3(e.win), tie: r3(e.tie) };
    }
  }

  // Blockers: how much of the other player's range your cards remove, by hand group, and the
  // share of their range that's strong (60%+ against your range) or weak (under 40%), with your
  // cards out and on average.
  if (theirs?.length) {
    const total = sum(theirs.map((t) => t.w));
    const byGroup = {};
    for (const g of GROUPS) {
      const inG = theirs.filter((t) => groupOf(t.combo, board) === g.id);
      const w = sum(inG.map((t) => t.w));
      byGroup[g.id] = w > 0 ? [r3(w / total), r3(sum(inG.filter((t) => overlaps(t.combo, combo)).map((t) => t.w)) / w)] : [0, 0];
    }
    facts.block = { removed: total > 0 ? r3(sum(theirs.filter((t) => overlaps(t.combo, combo)).map((t) => t.w)) / total) : 0, byGroup, cards: blockerCards(combo, board) };
    if (theirs.every((t) => t.eq != null)) {
      const split = (list) => {
        const w = sum(list.map((t) => t.w)) || 1;
        return [r3(sum(list.filter((t) => t.eq >= 0.6).map((t) => t.w)) / w), r3(sum(list.filter((t) => t.eq < 0.4).map((t) => t.w)) / w)];
      };
      facts.block.avg = split(theirs);
      facts.block.you = split(theirs.filter((t) => !overlaps(t.combo, combo)));
    }
  }
  return facts;
}

/** Cards in your hand worth naming as blockers: the best card left of a flush suit, a card of top pair. */
function blockerCards(combo, board) {
  const cards = splitCards(board);
  const out = [];
  const bySuit = {};
  for (const c of cards) bySuit[c[1]] = (bySuit[c[1]] || 0) + 1;
  for (const [s, n] of Object.entries(bySuit)) {
    if (!holdsTopOfSuit(combo, board, s)) continue;
    if (n >= 3) out.push({ kind: "nutflush", suit: s });
    else if (n === 2 && cards.length < 5) out.push({ kind: "nutdraw", suit: s });
  }
  const top = Math.max(...cards.map(rankOf));
  if ([combo.slice(0, 2), combo.slice(2, 4)].some((c) => rankOf(c) === top)) out.push({ kind: "toppair", rank: top });
  return out;
}

// ---- Words for a postflop decision ---------------------------------------------------------------

/** An action as a verb: "check", "bet 75%", "raise to 22bb"; `s3` for "checks", "bets 75%". */
export function verb(a, s3 = false) {
  const s = (base, third) => (s3 ? third : base);
  switch (a.type) {
    case "fold": return s("fold", "folds");
    case "check": return s("check", "checks");
    case "call": return s("call", "calls");
    case "bet": return `${s("bet", "bets")} ${a.pct}%`;
    case "raise": return `${s("raise", "raises")} to ${num(a.to_bb)}bb`;
    case "allin": return s("go all-in", "goes all-in");
    default: return a.type;
  }
}

/** An action as a noun: "check", "75% bet", "raise to 22bb", "all-in". */
function noun(a) {
  switch (a.type) {
    case "bet": return `${a.pct}% bet`;
    case "raise": return `raise to ${num(a.to_bb)}bb`;
    case "allin": return "all-in";
    default: return a.type;
  }
}

/** "checks (87%) or bets 33% (10%)", or "always checks": how a hand mixes its actions. */
export function mixText(actions, freq, { s3 = true, min = 0.05 } = {}) {
  const items = actions.map((a, i) => [a, freq[i]]).filter(([, f]) => f >= min).sort((x, y) => y[1] - x[1]);
  if (!items.length) return "";
  if (items[0][1] >= 0.98) return `${s3 ? "always " : ""}${verb(items[0][0], s3)}`;
  if (items.length === 1) return `${verb(items[0][0], s3)} ${pc(items[0][1])} of the time`;
  return orList(items.map(([a, f]) => `${verb(a, s3)} (${pc(f)})`));
}

const aggressiveOf = (facts) => facts.actions.map((a, i) => (AGGRESSIVE.has(a.type) ? i : -1)).filter((i) => i >= 0);
/** Whether an EV gap is within the solve's precision: the same line the grades draw. */
const tiny = (facts, d) => Math.abs(d) <= Math.max(0.02, facts.pot * 0.005);

/** How the other player answers action i: shares of folds, calls and raises (bets after a check), and your equity when called. */
function reply(facts, i) {
  const ans = facts.answers?.[i];
  if (!ans || ans.type !== "decision") return null;
  const share = (kinds, which = "you") => sum(ans.kinds.map((k, x) => (kinds.includes(k) ? ans[which][x] : 0)));
  const canFold = ans.kinds.includes("fold");
  return {
    fold: canFold ? share(["fold"]) : null,
    foldAvg: canFold ? share(["fold"], "avg") : null,
    call: share(["call"]),
    raise: share(["raise", "allin"]),
    bet: share(["bet", "allin"]),
    called: ans.called ?? null,
  };
}

/** Value, thin or bluff: what a bet with your hand is, from your equity when called. */
function betKind(facts, i) {
  const c = reply(facts, i)?.called;
  const e = facts.hand.eq ?? 0.5;
  if (c != null) return c >= 0.55 ? "value" : c < 0.42 ? "bluff" : "thin";
  return e >= 0.62 ? "value" : e < 0.38 ? "bluff" : "thin";
}

/** Strong, medium or weak: where a hand that checks stands. */
function checkTier(facts) {
  const h = facts.hand;
  const e = h.eq ?? 0.5;
  if (e >= 0.7 || ((h.group === "nuts" || h.group === "over") && e >= 0.6)) return "strong";
  if (e >= 0.45 || ((h.group === "top" || h.group === "pair") && e >= 0.35)) return "medium";
  return "weak";
}

/** The bet your hand likes best (or least badly), for "why not bet". */
function bestBet(facts) {
  const bets = aggressiveOf(facts);
  if (!bets.length) return -1;
  return bets.reduce((x, i) => (facts.hand.ev[i] > facts.hand.ev[x] ? i : x), bets[0]);
}

/**
 * The explanation of a postflop decision: {headline, items: [{key, label, text}]}. `opts.board`
 * false leaves out the board item (when the street's first decision already showed it).
 */
export function explainPostflop(facts, opts = {}) {
  const items = [];
  const hand = facts.hand;
  const known = hand.strat != null;

  let headline;
  if (known) {
    headline = / with /.test(hand.desc)
      ? `You have ${hand.desc}. The solver ${mixText(facts.actions, hand.strat)}.`
      : `With ${hand.desc}, the solver ${mixText(facts.actions, hand.strat)}.`;
  }
  else headline = "The solver never has this hand here: it plays it differently earlier in the hand, so there's no solver play to compare yours with.";
  if (known && facts.chosen != null) headline += ` ${verdict(facts)}`;

  const caution = cautionItem(facts);
  if (caution) items.push({ key: "caution", label: "Caution", text: caution });
  if (opts.board !== false) items.push({ key: "board", label: "Board", text: boardItem(facts) });
  const ranges = rangesItem(facts);
  if (ranges) items.push({ key: "ranges", label: "Ranges", text: ranges });
  if (hand.eq != null) items.push({ key: "hand", label: "Your hand", text: handItem(facts) });
  if (known) {
    const why = whyItem(facts);
    if (why) items.push({ key: "why", label: "Why", text: why });
  }
  const size = facts.toCall > 0 ? priceItem(facts) : sizingItem(facts);
  if (size) items.push({ key: facts.toCall > 0 ? "price" : "sizing", label: facts.toCall > 0 ? "Price" : "Sizing", text: size });
  const block = blockerItem(facts);
  if (block) items.push({ key: "blockers", label: "Blockers", text: block });
  if (known && facts.chosen != null) items.push({ key: "ev", label: "EV", text: evItem(facts) });
  return { headline, items };
}

/** Hands at a decision losing more than this share of the pot to their own best play: the solve hasn't settled there. */
const UNSETTLED = 0.05;

/** A warning when the solve hasn't settled at this decision or in the answers to it. */
function cautionItem(facts) {
  const V = facts.names[facts.villain];
  const h = facts.hand;
  const bits = [];
  if (facts.unsettled > UNSETTLED) bits.push(`at this decision, hands lose ${pc(facts.unsettled)} of the pot on average against their own best play`);
  const watch = new Set([facts.chosen, h.main, ...facts.freq.map((f, i) => (f >= 0.1 ? i : null))].filter((i) => i != null));
  const off = [...watch].filter((i) => facts.answers[i]?.unsettled > UNSETTLED).sort((x, y) => facts.answers[y].unsettled - facts.answers[x].unsettled);
  if (off.length) bits.push(`in ${V}'s answer to a ${noun(facts.actions[off[0]])}, hands lose ${pc(facts.answers[off[0]].unsettled)} of the pot against their own best play`);
  let text = bits.length
    ? `The solve hasn't settled here: ${andList(bits)}. That happens on lines a solve rarely reaches, so the frequencies here are rough: trust the EVs more, or solve with more iterations.`
    : "";
  if (h.strat && h.main !== h.best) {
    const gap = h.ev[h.best] - h.ev[h.main];
    if (gap > Math.max(0.5, facts.pot * 0.03)) {
      text += `${text ? " " : ""}With this hand the solver's EVs disagree with its own frequencies: ${verb(facts.actions[h.best])} is worth ${bbText(gap)} more than the ${noun(facts.actions[h.main])} it mostly plays.`;
    }
  }
  return text;
}

/** The verdict on your action, graded the way the Drill and the Hands tab grade it. */
function verdict(facts) {
  const h = facts.hand;
  const i = facts.chosen;
  const a = facts.actions[i];
  const loss = Math.max(0, h.ev[h.best] - h.ev[i]);
  const g = grade(loss, facts.pot, h.strat[i]);
  if (g.cls === "good") {
    if (h.strat[i] >= 0.98) return `You ${verb(a)}: that's the solver's play.`;
    if (h.strat[i] >= 0.2) return `You ${verb(a)}, one of the solver's plays.`;
    return `You ${verb(a)}: the solver ${h.strat[i] < 0.005 ? "doesn't" : `rarely does (${pc(h.strat[i])})`}, but it's worth about the same.`;
  }
  return `Your ${noun(a)} is ${an(g.label.toLowerCase())}: it gives up ${bbText(loss)}, ${pc1(loss / facts.pot)} of the pot.`;
}

function boardItem(facts) {
  return boardText(facts.board, facts.change);
}

/**
 * The board of a street in words: its texture, and on the turn and river what the new card did,
 * with `change` ({before, after, better, of}, see cardChange) for how it moved your range's equity.
 */
export function boardText(board, change = null) {
  let text = textureText(board);
  const street = STREET_OF[splitCards(board).length];
  if (street === "flop") return text;
  text += ` The ${street} ${cardText(board)}`;
  const ch = change;
  if (ch && Math.abs(ch.after - ch.before) < 0.015) text += `, and it barely moves your range's equity (${pc(ch.before)} before it, ${pc(ch.after)} now)`;
  else if (ch) {
    const up = ch.after > ch.before;
    text += `, and it ${up ? "helps" : "hurts"} your range: ${pc(ch.before)} equity before it, ${pc(ch.after)} now`;
    if (ch.of > 1 && up && ch.better <= ch.of * 0.15) text += ch.better === 0 ? ", the best card for you" : `, one of the best cards for you (${ch.better} of ${ch.of} are better)`;
    else if (ch.of > 1 && !up && ch.better >= ch.of * 0.85) text += ", one of the worst cards for you";
  }
  return `${text}.`;
}

/**
 * How a turn or river card moved one player's range equity: {before (the average over every card
 * that could come), after, better (cards that would have been better for them), of (cards)}.
 * `chance` is pt-server's chance node (with `cards`), `card` the id of the card dealt.
 */
export function cardChange(chance, card, side) {
  const list = (chance?.cards || []).filter((c) => c.equity);
  const dealt = list.find((c) => c.card === card);
  if (!dealt || list.length < 2) return null;
  const i = side === "oop" ? 0 : 1;
  const before = sum(list.map((c) => c.equity[i])) / list.length;
  return { before: r3(before), after: r3(dealt.equity[i]), better: list.filter((c) => c.equity[i] > dealt.equity[i] + 1e-9).length, of: list.length };
}

function rangesItem(facts) {
  if (!facts.eq) return "";
  const V = facts.names[facts.villain];
  const [mine, theirs] = facts.eq;
  const d = Math.abs(mine - theirs);
  const edge = d < 0.025 ? null : d < 0.06 ? "a small edge" : d < 0.12 ? "a clear edge" : "a big edge";
  let text = edge
    ? `${mine > theirs ? "Your" : `${V}'s`} range has ${edge}: ${pc(Math.max(mine, theirs))} equity against ${pc(Math.min(mine, theirs))}.`
    : `The ranges are about even: ${pc(mine)} equity for yours, ${pc(theirs)} for ${V}'s.`;
  if (facts.theirs) {
    const a = facts.mine.shares.nuts;
    const b = facts.theirs.shares.nuts;
    if (Math.max(a, b) < 0.04) text += ` Neither range has many hands of two pair or better (${pc(a)} of yours, ${pc(b)} of ${V}'s).`;
    else if (a >= 1.4 * b && a - b >= 0.025) text += ` You also have the nut advantage: two pair or better is ${pc(a)} of your range and ${pc(b)} of ${V}'s.`;
    else if (b >= 1.4 * a && b - a >= 0.025) text += ` ${mine >= theirs ? "But" : "And"} ${V} has the nut advantage: two pair or better is ${pc(b)} of their range and ${pc(a)} of yours.`;
    else text += ` The strongest hands are split about evenly: two pair or better is ${pc(a)} of your range and ${pc(b)} of ${V}'s.`;
    const [g, gap] = GROUPS.filter((x) => x.id !== "nuts")
      .map((x) => [x, facts.mine.shares[x.id] - facts.theirs.shares[x.id]])
      .sort((x, y) => Math.abs(y[1]) - Math.abs(x[1]))[0];
    if (Math.abs(gap) >= 0.08) text += ` The biggest difference is in ${g.short}: ${pc(facts.mine.shares[g.id])} of your range, ${pc(facts.theirs.shares[g.id])} of ${V}'s.`;
  }
  return text;
}

function handItem(facts) {
  const h = facts.hand;
  const V = facts.names[facts.villain];
  let text = `${cap(h.desc)}: ${pc(h.eq)} equity against ${V}'s ${facts.toCall > 0 ? "betting " : ""}range`;
  if (h.above != null) {
    const t = h.above;
    if (t <= 0.2) text += `, in the top ${Math.max(1, Math.round(t * 100))}% of your range`;
    else if (t >= 0.75) text += `, in the bottom ${Math.max(1, Math.round((1 - t) * 100))}% of your range`;
    else text += `, in the middle of your range (${pc(t)} of it is stronger)`;
  }
  text += ".";
  if (h.strat && h.typeShare >= 0.03) {
    const type = CAT_NAMES[h.cat] || "hands like it";
    const d = Math.abs(h.typeFreq[h.main] - h.strat[h.main]);
    const mix = mixText(facts.actions, h.typeFreq, { s3: false });
    text += d < 0.12
      ? ` The solver plays its other ${type} the same way: ${mix}.`
      : argmax(h.typeFreq) === h.main
        ? ` The solver plays its other ${type} mostly the same way: ${mix}.`
        : ` Its other ${type} mostly play differently: ${mix}. The exact cards matter here, like kickers, draws and blockers.`;
  }
  return text;
}

/** Why the solver's main play is best for this hand; the mix; why your play is worse. */
function whyItem(facts) {
  const h = facts.hand;
  const V = facts.names[facts.villain];
  const out = [];
  const also = facts.actions.map((a, i) => i).filter((i) => i !== h.main && h.strat[i] >= 0.15).sort((x, y) => h.strat[y] - h.strat[x]);
  const second = also[0];
  if (second !== undefined && tiny(facts, h.ev[h.main] - h.ev[second])) {
    // A real mix: say so, then why the more telling of the two plays works.
    const [m, s] = [h.main, second].map((i) => facts.actions[i]);
    out.push(`The solver mixes ${verb(m)} and ${verb(s)}: with this hand they're worth the same (${bbText(h.ev[h.main])} and ${bbText(h.ev[second])}), and mixing keeps ${V} from reading your hand from your action.`);
    const telling = [h.main, second].find((i) => AGGRESSIVE.has(facts.actions[i].type)) ?? [h.main, second].find((i) => facts.actions[i].type === "call") ?? h.main;
    out.push(reason(facts, telling, true));
  } else {
    out.push(reason(facts, h.main, true));
    if (also.length) out.push(`It also ${andList(also.map((i) => `${verb(facts.actions[i], true)} (${pc(h.strat[i])})`))}.`);
  }
  const c = facts.chosen;
  if (c != null && c !== h.main && !also.includes(c)) {
    const loss = Math.max(0, h.ev[h.best] - h.ev[c]);
    if (grade(loss, facts.pot, h.strat[c]).cls !== "good") out.push(reason(facts, c, false));
  }
  return out.filter(Boolean).join(" ");
}

/** The reasoning for action i with this hand: for it (`good`) or against it. */
function reason(facts, i, good) {
  return facts.toCall > 0 ? facingReason(facts, i, good) : openReason(facts, i, good);
}

/** Not facing a bet: checking or betting. */
function openReason(facts, i, good) {
  const a = facts.actions[i];
  const h = facts.hand;
  const V = facts.names[facts.villain];
  const river = facts.street === "river";
  const ip = facts.hero === "ip";
  if (AGGRESSIVE.has(a.type)) {
    const r = reply(facts, i);
    const kind = betKind(facts, i);
    const need = a.add_bb / (facts.pot + a.add_bb);
    const f = r?.fold;
    const c = r?.called;
    const answer = f != null ? `${V} folds ${pc(f)}${r.raise >= 0.03 ? `, raises ${pc(r.raise)}` : ""} and calls the rest` : "";
    const m = facts.actions[h.main];
    if (!good && h.main !== i && AGGRESSIVE.has(m.type) && AGGRESSIVE.has(a.type)) return sizeReason(facts, i, h.main);
    if (kind === "value") {
      if (good) return `Bet for value: worse hands call${c != null ? `, and against the hands that call you still have ${pc(c)} equity` : ""}.${answer ? ` ${answer}.` : ""}`;
      return `A ${noun(a)} gets called by hands that leave you ${c != null ? pc(c) : "plenty of"} equity, but it folds out ${f != null ? `${pc(f)} of ${V}'s range` : "the weakest hands"}: hands that would bet or call later if you checked.`;
    }
    if (kind === "thin") {
      if (good) {
        return river
          ? `A thin value bet: against the hands that call you have ${c != null ? pc(c) : "a little better than even"}, just enough for the bet to gain.${answer ? ` ${answer}.` : ""}`
          : `A bet for thin value and protection: you have ${c != null ? `${pc(c)} equity when called` : `${pc(h.eq)} equity`}, and the ${f != null ? `${pc(f)} that fold` : "hands that fold"} include hands that could outdraw you on a free card.`;
      }
      return `A ${noun(a)} is too thin: ${f != null ? `${V} folds ${pc(f)}, mostly hands you already beat, and` : V} calls with hands that leave you ${c != null ? pc(c) : "little"} equity.`;
    }
    const semi = h.draw || h.gutshot || (h.bdfd && !river);
    if (good) {
      const why = c != null ? `against the hands that call you have only ${pc(c)}, so the bet makes its money when ${V} folds` : `your hand wins too rarely at showdown, so the bet wins by making ${V} fold`;
      let text = `${semi ? "A semi-bluff" : "A bluff"}: ${why}. As a pure bluff, a ${noun(a)} needs ${pc(need)} folds to break even`;
      if (f != null) text += f >= need ? `, and ${V} folds ${pc(f)}: enough on its own` : `; ${V} folds ${pc(f)}, and your ${c != null ? `${pc(c)} equity when called` : "equity when called"} makes up the rest`;
      return `${text}.`;
    }
    if (f != null && f < need) return `A ${noun(a)} as a bluff needs ${V} to fold ${pc(need)} of the time, and ${V} folds only ${pc(f)}${c != null ? `; when called you have ${pc(c)}` : ""}.`;
    return `A ${noun(a)} ${f != null ? `makes ${V} fold ${pc(f)} (a pure bluff needs ${pc(need)}), but` : "earns less:"} checking is worth more with your hand: ${bbText(h.ev[h.main])} against ${bbText(h.ev[i])}.`;
  }

  // Checking.
  const b = bestBet(facts);
  if (b < 0) return good ? "Check: there's no bet to make here." : "";
  const r = reply(facts, b);
  const bet = facts.actions[b];
  const f = r?.fold;
  const c = r?.called;
  if (!good) {
    const kind = betKind(facts, h.main);
    const rm = reply(facts, h.main);
    if (kind === "value") {
      return river
        ? `Checking gives up value: ${V} calls a bet with worse hands${rm?.called != null ? ` (you have ${pc(rm.called)} against the hands that call)` : ""}, and won't bet them for you.`
        : `Checking lets ${V} ${ip ? "see the next card for free" : "check behind"} with the worse hands that would have called a bet${rm?.called != null ? ` (you have ${pc(rm.called)} against the hands that call)` : ""}.`;
    }
    if (kind === "thin") return `Checking misses the value from worse hands that would call${river ? "" : `, and gives ${V} a free card to catch up`}.`;
    return `Checking gives up the pot: your hand rarely wins at showdown, while a bet makes ${V} fold ${rm?.fold != null ? pc(rm.fold) : "often enough"}.`;
  }
  const tier = checkTier(facts);
  const after = reply(facts, i);
  const alsoBet = tiny(facts, h.ev[b] - h.ev[i]) ? ` A ${noun(bet)} is worth about the same (${bbText(h.ev[b])} against ${bbText(h.ev[i])}), but the solver checks this hand.` : "";
  const ifBet = f != null ? `${V} folds ${pc(f)} to a ${noun(bet)}` : null;
  if (tier === "strong") {
    if (!ip) {
      return `Check to trap: ${after?.bet != null ? `${V} bets ${pc(after.bet)} of the time when you check, and you can raise or call then` : "you can raise or call when they bet"}. ${ifBet ? `${ifBet}: hands that can't call but might bet themselves.` : "A bet folds out the hands that might bet themselves."}`;
    }
    if (river) return `Check back: ${c != null && c < 0.5 ? `if you bet, ${V} only goes on with hands that leave you ${pc(c)}` : `a bet doesn't gain here (${bbText(h.ev[b])} against ${bbText(h.ev[i])} for checking)`}.`;
    return `Check back to slowplay: ${ifBet ? `${ifBet}, hands that would pay you nothing now` : "a bet folds out the hands that would pay you nothing now"}. Checking keeps them in to bluff or to catch up to a second-best hand on the next card.`;
  }
  if (tier === "medium") {
    let text = `Check: your hand is ${river ? "a bluff catcher" : "a medium-strength hand"}`;
    text += c == null || c < 0.5 ? `, ahead of ${V}'s bluffs and weaker hands but not of the hands that would call a bet.` : ".";
    if (f != null) {
      text += ` If you ${verb(bet)}, ${V} folds ${pc(f)}, mostly hands you beat`;
      if (c != null && c < 0.5) text += `, and you have only ${pc(c)} when called`;
      else if (c != null && !alsoBet) text += `, and you have ${pc(c)} when called, so the bet gains little: ${bbText(h.ev[b])} against ${bbText(h.ev[i])} for checking`;
      text += ".";
    }
    if (!river) text += ` Checking keeps the pot small${ip ? " and takes a free card" : ""}.`;
    return text + alsoBet;
  }
  const need = bet.add_bb / (facts.pot + bet.add_bb);
  const even = tiny(facts, h.ev[b] - h.ev[i]);
  let text = even ? "Check" : "Check and give up for now";
  if (f != null) {
    if (f < need) {
      text += `: as a bluff, a ${noun(bet)} needs ${pc(need)} folds and ${V} folds only ${pc(f)}${c != null ? `; you'd have ${pc(c)} when called` : ""}`;
      text += even ? `, so betting and checking come out about the same (${bbText(h.ev[b])} and ${bbText(h.ev[i])}).` : ".";
    } else text += `: ${V} folds ${pc(f)} to a ${noun(bet)}, enough for a bluff, but checking is worth as much with your hand (${bbText(h.ev[i])} against ${bbText(h.ev[b])}).`;
  } else text += ": your hand is too weak to bet for value, and a bet wouldn't fold out enough.";
  if (!river && (h.draw || h.gutshot || h.bdfd)) text += ` ${h.draw ? "Your draw" : h.gutshot ? "Your gutshot" : "Your backdoor flush draw"} can still come in${ip ? " on the free card" : ""}.`;
  return text;
}

/** Why the solver's bet size beats yours, for the same hand. */
function sizeReason(facts, mine, theirs) {
  const V = facts.names[facts.villain];
  const [a, b] = [facts.actions[mine], facts.actions[theirs]];
  const [ra, rb] = [reply(facts, mine), reply(facts, theirs)];
  const bigger = (a.add_bb ?? 0) > (b.add_bb ?? 0);
  const folds = ra?.fold != null && rb?.fold != null ? ` (${V} folds ${pc(ra.fold)} to the ${noun(a)} and ${pc(rb.fold)} to the ${noun(b)})` : "";
  const kind = betKind(facts, theirs);
  if (kind === "bluff") {
    return bigger
      ? `A ${noun(a)} risks more for few extra folds${folds}: the ${noun(b)} wins the pot about as often for less.`
      : `A ${noun(a)} doesn't fold out enough${folds}: as a bluff, this hand needs the ${noun(b)}.`;
  }
  return bigger
    ? `A ${noun(a)} is too big for this hand${folds}: ${V} calls it mostly with hands that leave you ${ra?.called != null ? pc(ra.called) : "less"} equity.`
    : `The ${noun(b)} wins more: ${V} still calls it with enough worse hands (you'd have ${rb?.called != null ? pc(rb.called) : "the edge"} against the hands that call), so a ${noun(a)} leaves money behind.`;
}

/** Facing a bet: folding, calling or raising. */
function facingReason(facts, i, good) {
  const a = facts.actions[i];
  const h = facts.hand;
  const V = facts.names[facts.villain];
  const river = facts.street === "river";
  const e = h.eq ?? 0;
  const need = facts.need;
  const sd = facts.showdown;
  const eqText = sd
    ? `you beat ${pc(sd.win)} of ${V}'s betting range${sd.tie >= 0.02 ? ` and tie ${pc(sd.tie)}` : ""}`
    : `you have ${pc(e)} equity against ${V}'s betting range`;
  const have = sd ? sd.win + sd.tie / 2 : e;
  if (a.type === "fold") {
    if (!good) {
      // The main play's reason has already given the equity and the price when it's a call.
      const main = facts.actions[h.main];
      if (main.type === "call") return have >= need ? "Folding throws that equity away." : "Folding gives up what the hand wins on later streets.";
      return have >= need ? `Folding gives up a hand that's worth more: ${eqText}, and the price needs ${pc(need)}.` : `Folding gives up a hand that's worth more as a ${noun(main)}.`;
    }
    if (have < need) return `Fold: the price needs ${pc(need)} equity, and ${eqText}.`;
    if (river) return `Fold: ${eqText}, about what the price needs (${pc(need)}), so calling and folding are worth about the same.`;
    return `Fold, even though ${eqText} and the price needs ${pc(need)}: you'd realize too little of it, because ${V} keeps betting on later streets and your hand rarely improves to the best one.`;
  }
  if (a.type === "call") {
    if (!good) {
      // The fold's reason has already said why calling loses.
      if (facts.actions[h.main].type === "fold") return "";
      const rr = reply(facts, h.main);
      return betKind(facts, h.main) === "bluff"
        ? `Just calling doesn't work with this hand (${eqText}): the solver turns it into a raise because ${V} folds ${rr?.fold != null ? pc(rr.fold) : "often"} to one.`
        : `Just calling leaves value behind: ${V}'s betting range has worse hands that would call a raise.`;
    }
    let text;
    if (river) text = have >= need ? `Call as a bluff catcher: ${eqText}, and the price needs ${pc(need)}.` : `Call: ${eqText}, close to the ${pc(need)} the price needs.`;
    else if (have >= need) text = `Call: ${eqText}, more than the ${pc(need)} the price needs.${h.draw ? " Your draw also wins a bigger pot when it comes in." : ""}`;
    else text = `Call even though ${eqText} and the price needs ${pc(need)}: ${h.draw || h.gutshot ? "your draw wins a bigger pot when it comes in (implied odds)" : `the solver expects to win more on later streets, when ${V} gives up with some of the bluffs`}.`;
    const raise = facts.actions.findIndex((x) => x.type === "raise" || x.type === "allin");
    const rr = raise >= 0 ? reply(facts, raise) : null;
    if (raise >= 0 && e >= 0.6 && rr?.fold != null && h.strat[raise] < 0.15) {
      text += rr.called != null && rr.called >= 0.5
        ? ` A raise gets called by worse hands too (you'd have ${pc(rr.called)} when called), but it also folds out ${pc(rr.fold)} of ${V}'s range: bluffs that would keep betting into you if you just call.`
        : ` Raising would fold out ${pc(rr.fold)} of ${V}'s range, mostly hands you beat, and keep in the ones that beat you${rr.called != null ? ` (you'd have ${pc(rr.called)} when called)` : ""}.`;
    }
    return text;
  }
  // A raise.
  const r = reply(facts, i);
  const f = r?.fold;
  const c = r?.called;
  const semi = h.draw || h.gutshot || (h.bdfd && !river);
  if (!good) {
    const m = facts.actions[h.main];
    if (h.main !== i && AGGRESSIVE.has(m.type)) return sizeReason(facts, i, h.main);
    if (e < 0.5 && f != null) {
      // A weak hand raises as a bluff: weigh the folds it gets against what a bluff needs.
      const needF = a.add_bb / (facts.pot + a.add_bb);
      const when = c != null ? `; when called you have ${pc(c)}` : "";
      return f < needF
        ? `As a ${semi ? "semi-bluff" : "bluff"}, a ${noun(a)} needs ${V} to fold ${pc(needF)} of the time, and ${V} folds only ${pc(f)}${when}.`
        : `A ${noun(a)} makes ${V} fold ${pc(f)} (a pure bluff needs ${pc(needF)}), but ${m.type === "call" ? "calling" : "folding"} is worth more with your hand: ${bbText(h.ev[h.main])} against ${bbText(h.ev[i])}.`;
    }
    return `A ${noun(a)} ${f != null ? `makes ${V} fold ${pc(f)}, mostly hands you already beat, and ` : ""}gets called by hands that leave you ${c != null ? pc(c) : "less"} equity.`;
  }
  if (e >= 0.6 || (c != null && c >= 0.55)) return `Raise for value: ${eqText}${c != null ? `, and against the hands that call the raise you still have ${pc(c)}` : ""}.`;
  if (e < 0.45) return `Raise as a ${semi ? "semi-bluff" : "bluff"}: ${f != null ? `${V} folds ${pc(f)} to it` : `${V} has to fold often`}${c != null ? `, and you have ${pc(c)} when called` : ""}${have < need ? ", which does better than calling with a hand that can't call on its own" : ""}.`;
  return `Raise: ${eqText}; the raise takes the pot right away ${f != null ? `${pc(f)} of the time` : "often"} and builds it when you're ahead.`;
}

/** How the range sizes its bets, what each size is made of and why, and the price it lays. */
function sizingItem(facts) {
  const bets = aggressiveOf(facts);
  if (!bets.length) return "";
  const V = facts.names[facts.villain];
  const h = facts.hand;
  const betting = sum(bets.map((i) => facts.freq[i]));
  const handBets = !!h.strat && bets.some((i) => h.strat[i] >= 0.2);
  const choseBet = facts.chosen != null && bets.includes(facts.chosen);
  if (betting < 0.08 && !handBets && !choseBet) {
    const why = facts.aggressor === facts.villain && facts.street === "flop" && facts.hero === "oop"
      ? `as the preflop caller out of position you check to the raiser${facts.eq && facts.eq[0] < facts.eq[1] ? ", whose range is stronger on this board" : ""}`
      : facts.eq && facts.eq[0] < facts.eq[1] ? `${V}'s range is stronger on this board` : "no part of it gains enough by betting";
    return `Your range checks ${pc(1 - betting)} of the time here: ${why}.`;
  }
  const out = [`Your range ${mixText(facts.actions, facts.freq, { min: 0.01 })}.`];
  const ranked = (score) => bets.reduce((x, i) => (score(i) > score(x) ? i : x), bets[0]);
  const main = choseBet && !handBets ? facts.chosen : handBets ? ranked((i) => h.strat[i]) : ranked((i) => facts.freq[i]);
  const a = facts.actions[main];
  const part = facts.parts[main];
  if (part.total > 0 && facts.freq[main] >= 0.01) {
    const strong = strongPart(part);
    const medium = part.shares.pair;
    const bluff = bluffPart(part);
    const shape = medium < 0.15 && strong >= 0.1 && bluff >= 0.15
      ? "polarized: strong hands and bluffs, few in between"
      : medium >= 0.3 || (strong + medium >= 0.75 && bluff < 0.15)
        ? "merged: many medium hands bet for thin value and protection"
        : "a mix of strong hands, medium hands and bluffs";
    out.push(`The ${noun(a)} is ${pc(strong)} top pair or better, ${pc(medium)} weaker pairs and ${pc(bluff)} ${facts.street === "river" ? "ace high or worse" : "draws and air"}${part.ahead != null ? ` (${pc(part.ahead)} of it is ahead when called)` : ""}. That's ${shape}.`);
    const big = a.type !== "bet" || a.pct >= 60;
    const nm = facts.mine.shares.nuts;
    const nt = facts.theirs?.shares.nuts;
    if (big && nt != null && nm >= nt * 1.3 && nm - nt >= 0.03) {
      out.push(`A big size fits because you have more of the strongest hands (${pc(nm)} two pair or better against ${pc(nt)}): ${V}'s medium hands can't call it often, and ${V} has few hands to raise with.`);
    } else if (!big && betting >= 0.5 && facts.eq && facts.eq[0] > facts.eq[1]) {
      out.push(`Betting small and often works because your whole range is ahead: even a small bet makes ${V}'s weakest hands fold or pay, and it risks little when ${V} has something.`);
    } else if (!big && nt != null && nt > nm) {
      out.push(`The size stays small because ${V} has more of the strongest hands, so a big bet would run into them too often.`);
    }
    if (a.type === "bet") {
      const add = a.add_bb;
      const r = reply(facts, main);
      const callNeed = add / (facts.pot + 2 * add);
      // The Why already weighed this bet as a bluff when it's your hand's bet and a bluff.
      const saidBluff = !!h.strat && (main === h.main || main === facts.chosen) && betKind(facts, main) === "bluff";
      const folds = r?.foldAvg != null ? ` ${V} folds ${pc(r.foldAvg)} to it on average.` : "";
      out.push(saidBluff
        ? `${V} needs ${pc(callNeed)} equity to call it.${folds}`
        : `${V} needs ${pc(callNeed)} equity to call it, and as a pure bluff it needs ${pc(add / (facts.pot + add))} folds to break even.${folds}`);
      if (facts.street === "river" && part.ahead != null) {
        const behind = 1 - part.ahead;
        const breakEven = add / (facts.pot + add);
        const lead = `On the river, a bet that makes ${V}'s bluff catchers indifferent is about ${pc(callNeed)} bluffs; ${pc(behind)} of these ${noun(a)}s are behind when called`;
        if (Math.abs(behind - callNeed) <= 0.1) out.push(`${lead}, close to that.`);
        else if (behind > callNeed && r?.foldAvg != null && r.foldAvg > breakEven) out.push(`${lead}: more bluffs, because ${V} folds ${pc(r.foldAvg)}, more than the ${pc(breakEven)} that would make bluffing break even.`);
        else if (behind < callNeed && r?.foldAvg != null && r.foldAvg < breakEven) out.push(`${lead}: fewer bluffs, because ${V} folds only ${pc(r.foldAvg)}, less than the ${pc(breakEven)} that would make bluffing break even.`);
        else out.push(`${lead}.`);
      }
    }
  }
  return out.join(" ");
}

/** Facing a bet: the pot odds, the minimum defense and what the bets are made of. */
function priceItem(facts) {
  const V = facts.names[facts.villain];
  const out = [`Calling costs ${bbText(facts.toCall)} to win ${bbText(facts.pot)}, so you need ${pc(facts.need)} equity.`];
  if (facts.mdf != null) {
    const d = facts.defend;
    out.push(`If you defended less than ${pc(facts.mdf)} of your range, any bluff of ${V}'s would make money; the solver goes on with ${pc(d)}${d < facts.mdf - 0.05 ? ", less than that, because not all of their bets are bluffs" : d > facts.mdf + 0.05 ? ", more than that, because your range is strong here" : ""}.`);
  }
  if (facts.theirs) {
    const t = facts.theirs;
    out.push(`${V}'s bets here are ${pc(strongPart(t))} top pair or better (${pc(t.shares.nuts)} two pair or better), ${pc(t.shares.pair)} weaker pairs and ${pc(bluffPart(t))} ${facts.street === "river" ? "ace high or worse" : "draws and air"}.`);
  }
  return out.join(" ");
}

function blockerItem(facts) {
  const b = facts.block;
  if (!b) return "";
  const V = facts.names[facts.villain];
  const h = facts.hand;
  const out = [];
  const bets = aggressiveOf(facts);
  const relevant = bets.filter((i) => (h.strat && h.strat[i] >= 0.1) || i === facts.chosen);
  for (const i of relevant.slice(0, 1)) {
    const r = reply(facts, i);
    if (r?.fold == null) continue;
    const d = r.fold - r.foldAvg;
    if (Math.abs(d) < 0.02) continue;
    const kind = h.strat || h.eq != null ? betKind(facts, i) : "thin";
    const means = kind === "bluff"
      ? (d > 0 ? "which makes your hand a better bluff" : "which makes your hand a worse bluff")
      : kind === "value"
        ? (d > 0 ? "which costs your value bet a few calls" : "so more of their range is left to call your value bet")
        : (d > 0 ? "which helps a bluff and hurts a value bet" : "which helps a value bet and hurts a bluff");
    out.push(`With your cards out, ${V} folds ${pc(r.fold)} to a ${noun(facts.actions[i])}, against ${pc(r.foldAvg)} on average: you remove some of the hands they'd ${d > 0 ? "call with" : "fold"}, ${means}.`);
  }
  if (facts.toCall > 0 && b.you && b.avg) {
    const dv = b.you[0] - b.avg[0];
    if (Math.abs(dv) >= 0.02) {
      out.push(dv < 0
        ? `Your cards remove more of ${V}'s strong hands than their weak ones: ${pc(b.you[0])} of their bets are strong hands once your cards are out, against ${pc(b.avg[0])} without them, which makes calling better.`
        : `Your cards remove more of ${V}'s weak hands than their strong ones: ${pc(b.you[0])} of their bets are strong hands once your cards are out, against ${pc(b.avg[0])} without them, which makes calling worse.`);
    }
  }
  if (!out.length) {
    const hit = GROUPS.map((g) => [g, ...b.byGroup[g.id]]).filter(([, share, gone]) => share >= 0.05 && gone >= Math.max(0.2, b.removed * 2)).sort((x, y) => y[2] - x[2])[0];
    if (hit) out.push(`Your cards remove ${pc(hit[2])} of ${V}'s ${hit[0].short}, against ${pc(b.removed)} of their range overall.`);
  }
  for (const c of b.cards) {
    if (c.kind === "nutflush" && (facts.toCall > 0 || relevant.length) && h.group !== "nuts") out.push(`You hold the best ${SUIT_ONE[c.suit]} left, so ${V} can't have the nut flush.`);
    if (c.kind === "nutdraw" && relevant.length && !h.draw) out.push(`You hold the best ${SUIT_ONE[c.suit]} left, so ${V} can't have the nut flush draw.`);
  }
  return out.join(" ");
}

function evItem(facts) {
  const h = facts.hand;
  const i = facts.chosen;
  const A = facts.actions;
  const loss = Math.max(0, h.ev[h.best] - h.ev[i]);
  const list = A.map((a, j) => `${verb(a)} ${bbText(h.ev[j])}`).join(", ");
  if (i === h.best || loss < 0.005) return `Your ${noun(A[i])} has the highest EV: ${list}.`;
  if (h.strat[i] >= 0.2) return `Your ${noun(A[i])} is worth ${bbText(h.ev[i])} and a ${noun(A[h.best])} ${bbText(h.ev[h.best])}, ${bbText(loss)} more, but the solver plays your line ${pc(h.strat[i])} of the time, so it counts as correct: in a fully solved game, the plays a hand mixes are worth the same (${list}).`;
  return `Your ${noun(A[i])} is worth ${bbText(h.ev[i])} and a ${noun(A[h.best])} ${bbText(h.ev[h.best])}, so the ${noun(A[i])} gives up ${bbText(loss)}, ${pc1(loss / facts.pot)} of the pot. Every option: ${list}.`;
}

// ---- What the other player's actions say ---------------------------------------------------------

/**
 * What an action at a decision says about the player's hand: {freq (how often their range takes
 * it), comp (its breakdown by hand group)}. `node` has every hand of the player to act.
 */
export function actionRange(node, a, board) {
  const rows = rowsOf(node);
  return { freq: rangeFreq(rows, node.actions.length)[a], comp: breakdown(rows.map((h) => ({ combo: h.combo, w: h.w * h.strat[a] })), board).shares };
}

/** "BB checks 62% of the time here, mostly with weaker pairs (40%) and ace high and air (35%)." Bets: "BB makes this 66% bet 40% of the time here, ..." */
export function actionRangeText(who, a, info) {
  const how = a.type === "bet" ? `makes this ${a.pct}% bet` : a.type === "raise" ? "makes this raise" : verb(a, true);
  // A line the solve almost never takes: the hands it has there carry next to no weight.
  if (info.freq < 0.01) return `${who} almost never ${how} here (under 1% of the time), so the solve can't say much about what they have.`;
  const top = GROUPS.map((g) => [g, info.comp[g.id]]).filter(([, s]) => s >= 0.12).sort((x, y) => y[1] - x[1]).slice(0, 3);
  const made = top.length ? `, mostly with ${andList(top.map(([g, s]) => `${g.short} (${pc(s)})`))}` : "";
  return `${who} ${how} ${pc(info.freq)} of the time here${made}.`;
}

// ---- Preflop -----------------------------------------------------------------------------------

/** Combos of every class left once your cards are out. */
function liveCombos(combo) {
  return pf.CLASSES.map((cls) => expandClass(cls).filter((c) => !overlaps(c, combo)).length);
}

/** A seeded random generator, so the same hand always gets the same estimate. */
function rng(seed) {
  let a = 2166136261;
  for (const ch of seed) a = Math.imul(a ^ ch.charCodeAt(0), 16777619);
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A hand's all-in equity before the flop against a range (reach per class), by sampling boards. */
export function preflopEquity(combo, reach, samples = 4000) {
  const hero = idsOf(combo);
  const hands = [];
  const cum = [];
  let total = 0;
  for (let c = 0; c < 169; c++) {
    if (!(reach[c] > 0.001)) continue;
    for (const x of expandClass(pf.CLASSES[c])) {
      if (overlaps(x, combo)) continue;
      total += reach[c];
      hands.push(idsOf(x));
      cum.push(total);
    }
  }
  if (!hands.length) return null;
  const rand = rng(combo + hands.length);
  let win = 0;
  const used = new Uint8Array(52);
  for (let s = 0; s < samples; s++) {
    const x = rand() * total;
    let lo = 0;
    let hi = cum.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cum[mid] < x) lo = mid + 1;
      else hi = mid;
    }
    const v = hands[lo];
    used.fill(0);
    for (const id of [...hero, ...v]) used[id] = 1;
    const board = [];
    while (board.length < 5) {
      const id = Math.floor(rand() * 52);
      if (!used[id]) {
        used[id] = 1;
        board.push(id);
      }
    }
    const a = scoreIds([...hero, ...board]);
    const b = scoreIds([...v, ...board]);
    win += a > b ? 1 : a === b ? 0.5 : 0;
  }
  return r3(win / samples);
}

const POSTFLOP_ORDER = [4, 5, 0, 1, 2, 3]; // who acts first after the flop: SB, BB, UTG, HJ, CO, BTN

/** The share of a range that dominates a hand (shares a card with it, with a better other card), and the pairs above it. */
function domination(combo, reach, live) {
  const [hi, lo] = [combo[0], combo[2]].map((r) => LOW.indexOf(r)).sort((a, b) => b - a);
  let dom = 0;
  let pairs = 0;
  let total = 0;
  for (let k = 0; k < 169; k++) {
    if (!(reach[k] > 0)) continue;
    const w = live[k] * reach[k];
    total += w;
    const cl = pf.CLASSES[k];
    const a = LOW.indexOf(cl[0]);
    const b = LOW.indexOf(cl[1]);
    if (a === b) {
      if (a > hi) pairs += w;
      continue;
    }
    if (hi === lo) continue;
    if ((a === hi && b !== lo && b > lo) || (b === hi && a > lo) || (b === lo && a !== hi && a > hi)) dom += w;
  }
  return total > 0 ? { dominates: r3(dom / total), pairs: r3(pairs / total) } : null;
}

/**
 * The facts the coach explains a preflop decision from: the line, the price, your seat's range
 * and where your hand is in it, how often the others fold to each raise (with your cards out and
 * on average: your blockers), your equity against the last raiser's range, and the EVs.
 */
export function preflopFacts({ pack, history, combo, chosen = null }) {
  const st = pf.walk(pack, history);
  if (!st || !st.node || st.node.t || st.node.cut) return null;
  const node = st.node;
  const seat = node.s;
  const cls = handClass(combo);
  const c = pf.CLASS_INDEX.get(cls);
  const reach = st.reach[seat];
  const pot = pf.potOf(st);
  const toCall = Math.max(0, st.bet - st.invested[seat]);
  const raises = st.line.filter((s) => s.kind === "raise" || s.kind === "allin");
  const last = raises.at(-1) || null;
  const firstRaise = raises[0]?.id ?? Infinity;
  const limpers = st.line.filter((s) => s.kind === "call" && s.id < firstRaise).map((s) => s.seat);
  const callers = last ? st.line.filter((s) => s.kind === "call" && s.id > last.id).map((s) => s.seat) : [];
  const acted = new Set(st.line.map((s) => s.seat));
  const behind = [0, 1, 2, 3, 4, 5].filter((s) => s > seat && !st.folded.has(s) && !acted.has(s));
  const combos = pf.rangeCombos(reach);
  const bestEv = (k) => Math.max(...pf.classEvs(node, k));
  const mine = bestEv(c);
  let above = 0;
  for (let k = 0; k < 169; k++) if (reach[k] > 0 && bestEv(k) > mine + 1e-9) above += pf.COMBOS[k] * reach[k];
  const live = liveCombos(combo);
  // How often everyone left folds to each raise, along the folds, until the hand ends or comes back.
  const folds = node.a.map(([kind], a) => {
    if (kind !== "raise" && kind !== "allin") return null;
    let id = node.c[a];
    let you = 1;
    let avg = 1;
    const seats = [];
    for (let guard = 0; guard < 8; guard++) {
      const n = pack.nodes[id];
      if (!n || n.t || n.cut || n.s === seat) break;
      const fi = n.a.findIndex((x) => x[0] === "fold");
      if (fi < 0) break;
      const r = st.reach[n.s];
      let wy = 0, fy = 0, wa = 0, fa = 0;
      for (let k = 0; k < 169; k++) {
        if (!(r[k] > 0)) continue;
        const f = pf.classFreqs(n, k)[fi];
        wa += pf.COMBOS[k] * r[k];
        fa += pf.COMBOS[k] * r[k] * f;
        wy += live[k] * r[k];
        fy += live[k] * r[k] * f;
      }
      if (wa > 0) {
        you *= wy > 0 ? fy / wy : 1;
        avg *= fa / wa;
        seats.push(n.s);
      }
      id = n.c[fi];
    }
    return seats.length ? { seats, you: r4(you), avg: r4(avg) } : null;
  });
  const vs = last && last.seat !== seat ? last.seat : null;
  return {
    v: VERSION, kind: "pre", seat, cls, combo, chosen, history: history.slice(), level: st.level,
    actions: node.a.map(([kind, to]) => ({ kind, to })),
    pot: r3(pot), toCall: r3(toCall), need: toCall > 0 ? r4(toCall / (pot + toCall)) : null,
    last: last ? { seat: last.seat, to: last.to, range: r4(pf.rangeCombos(st.reach[last.seat]) / 1326) } : null,
    limpers, callers, behind, line: pf.lineText(st.line),
    ip: vs != null ? POSTFLOP_ORDER.indexOf(seat) > POSTFLOP_ORDER.indexOf(vs) : null,
    inRange: reach[c] > 0.001, range: r4(combos / 1326), rangeFreq: pf.actionFrequencies(node, reach).map(r4),
    freq: pf.classFreqs(node, c).map(r4), ev: pf.classEvs(node, c), above: combos > 0 ? r3(above / combos) : null,
    folds, equity: vs != null ? preflopEquity(combo, st.reach[vs]) : null, dominated: vs != null ? domination(combo, st.reach[vs], live) : null,
    stack: pack.config.stack_bb, rake: pack.config.rake?.rate > 0,
  };
}

const SEAT = (s) => pf.SEATS[s];

/** "open", "3-bet", "call", "limp": a preflop action as a verb; `s3` for "opens", "3-bets". */
function preVerb(facts, i, s3 = false) {
  const { kind } = facts.actions[i];
  const s = (base, third) => (s3 ? third : base);
  if (kind === "fold") return s("fold", "folds");
  if (kind === "check") return s("check", "checks");
  if (kind === "call") return facts.level === 0 ? s("limp", "limps") : s("call", "calls");
  if (kind === "allin") return s("go all-in", "goes all-in");
  if (facts.level === 0) return facts.limpers.length ? s("raise", "raises") : s("open", "opens");
  return s(`${facts.level + 2}-bet`, `${facts.level + 2}-bets`);
}

/** "opening", "calling", "3-betting", "going all-in". */
function preGerund(facts, i) {
  const v = preVerb(facts, i);
  if (v === "go all-in") return "going all-in";
  if (/-bet$/.test(v)) return `${v}ting`;
  return { fold: "folding", check: "checking", call: "calling", limp: "limping", open: "opening", raise: "raising" }[v] || v;
}

const preNoun = (facts, i) => {
  const v = preVerb(facts, i);
  return v === "go all-in" ? "all-in" : v;
};

/** The explanation of a preflop decision: {headline, items}. */
export function explainPreflop(facts) {
  const items = [];
  const me = SEAT(facts.seat);
  const taken = facts.freq.map((f, i) => [f, i]).filter(([f]) => f >= 0.05).sort((a, b) => b[0] - a[0]);
  let headline;
  if (!facts.inRange) headline = `The ${me} doesn't get here with ${facts.cls}: the chart plays it differently earlier in the hand.`;
  else if (taken.length === 1 && taken[0][0] >= 0.98) headline = `The solver always ${preVerb(facts, taken[0][1], true)} ${facts.cls} here.`;
  else headline = `The solver ${orList(taken.map(([f, i]) => `${preVerb(facts, i, true)} (${pc(f)})`))} with ${facts.cls} here.`;
  const best = argmax(facts.ev);
  if (facts.chosen != null && facts.inRange) {
    const loss = Math.max(0, facts.ev[best] - facts.ev[facts.chosen]);
    const g = grade(loss, facts.pot, facts.freq[facts.chosen]);
    const f = facts.freq[facts.chosen];
    headline += g.cls === "good"
      ? ` You ${preVerb(facts, facts.chosen)}: ${f >= 0.98 ? "that's the solver's play" : f >= 0.2 ? "one of the solver's plays" : "the solver rarely does, but it's worth about the same"}.`
      : ` Your ${preNoun(facts, facts.chosen)} is ${an(g.label.toLowerCase())}: it gives up ${bbText(loss)}.`;
  }

  // The spot.
  let spot;
  const fold = facts.actions.findIndex((a) => a.kind === "fold");
  if (!facts.last) {
    const left = facts.behind.map(SEAT);
    const plays = fold >= 0 ? 1 - facts.rangeFreq[fold] : 1;
    spot = facts.limpers.length
      ? `${andList(facts.limpers.map(SEAT))} limped in front of you.`
      : `Everyone folded to you on the ${me}, with ${left.length ? `${andList(left)} still to act` : "nobody behind"}.`;
    spot += ` The ${me} plays ${pc(plays)} of its hands here.`;
    if (!facts.limpers.length && me === "SB" && left.length === 1) spot += " Only the BB is left to get through, so the SB plays wide, even though it will be out of position after the flop.";
    else if (!facts.limpers.length && left.length && left.every((s) => s === "SB" || s === "BB")) spot += " Only the blinds are left, and you'll have position on them after the flop, so the range is wide.";
    else if (!facts.limpers.length && left.length >= 4) spot += ` With ${left.length} players behind who can wake up with a strong hand, the range is tight.`;
  } else {
    const L = SEAT(facts.last.seat);
    const what = facts.level === 1 ? "open" : `${facts.level + 1}-bet`;
    spot = `The ${L}'s ${what} to ${bbText(facts.last.to)} is ${pc(facts.last.range)} of hands${facts.callers.length ? `, and ${andList(facts.callers.map(SEAT))} called` : ""}.`;
    if (facts.need != null) spot += ` Calling costs ${bbText(facts.toCall)} to win ${bbText(facts.pot)}, so you need ${pc(facts.need)} equity`;
    spot += facts.ip == null ? "." : facts.ip ? ", and you'll have position after the flop." : ", and you'll be out of position after the flop, which makes your equity harder to realize.";
  }
  items.push({ key: "spot", label: "Spot", text: spot });

  // The hand: how high it is in the range, and whether it's in what the seat plays.
  let hand = facts.cls;
  const plays = fold >= 0 ? 1 - facts.rangeFreq[fold] : 1;
  const bestPlay = facts.actions.map((a, i) => i).filter((i) => i !== fold).reduce((x, i) => (facts.ev[i] > facts.ev[x] ? i : x), fold === 0 ? 1 : 0);
  if (!facts.inRange) hand += ".";
  else if (fold >= 0 && facts.ev[bestPlay] <= 0.005) {
    const options = facts.actions.filter((a, i) => i !== fold).length;
    const way = options > 1 ? `even the best way to play it, ${preGerund(facts, bestPlay)},` : preGerund(facts, bestPlay);
    hand += ` isn't strong enough to play here: the ${me} plays ${pc(plays)} of its hands, and ${way} loses ${bbText(-facts.ev[bestPlay])} compared with folding.`;
  } else if (facts.above != null) {
    const t = facts.above;
    const where = plays > 0 && t <= plays * 0.3 ? "one of the strongest hands it plays" : plays > 0 && t >= plays * 0.85 ? "near the bottom of what it plays" : "comfortably inside what it plays";
    hand += ` is in the top ${Math.max(1, Math.round(t * 100))}% of the ${me}'s range here, and the ${me} plays ${pc(plays)} of it: ${where}.`;
  } else hand += ".";
  if (facts.equity != null && facts.last) {
    hand += ` Against the ${SEAT(facts.last.seat)}'s range it has ${pc(facts.equity)} equity if all five cards came out${facts.need != null ? ` (you need ${pc(facts.need)})` : ""}`;
    const d = facts.dominated;
    const word = facts.need != null && facts.equity < facts.need ? "and" : "but";
    if (d && d.dominates >= 0.15) hand += `, ${word} ${pc(d.dominates)} of that range dominates it: hands that share a card with it and have a better kicker`;
    else if (d && d.pairs >= 0.2 && facts.cls.length === 2) hand += `, ${word} ${pc(d.pairs)} of that range is a bigger pair`;
    hand += ".";
  }
  const pair = facts.cls.length === 2;
  const suited = facts.cls.endsWith("s");
  const gap = pair ? 0 : Math.abs(LOW.indexOf(facts.cls[0]) - LOW.indexOf(facts.cls[1]));
  const connected = !pair && gap <= 2;
  const folds = fold >= 0 && facts.ev[bestPlay] <= 0.005;
  if (facts.last && !folds && !pair && (suited || connected)) {
    hand += ` Being ${suited && connected ? "suited and connected, it makes flushes and straights" : suited ? "suited, it makes flushes" : "connected, it makes straights"} that win big pots, which is worth more than its equity alone.`;
  } else if (facts.last && !folds && pair && LOW.indexOf(facts.cls[0]) <= 5) hand += " Small pairs win mostly by making a set, so they want cheap prices and deep stacks.";
  else if (facts.last && folds && facts.equity != null && facts.need != null && facts.equity >= facts.need) {
    hand += ` Its raw equity is above the price, but it still folds: ${facts.dominated?.dominates >= 0.15 ? "dominated hands" : "hands like it"} win small pots and lose big ones, and the equity is hard to realize after the flop.`;
  }
  items.push({ key: "hand", label: "Your hand", text: hand });

  // Why: the EVs, and the folds a raise gets.
  const evs = facts.actions.map((a, i) => i).filter((i) => i !== fold).map((i) => `${preVerb(facts, i)} ${facts.ev[i] >= 0 ? "+" : ""}${facts.ev[i].toFixed(2)}bb`);
  const why = [fold >= 0 ? `Compared with folding: ${evs.join(", ")}.` : `EVs: ${evs.join(", ")}.`];
  const mixed = taken.filter(([f]) => f >= 0.15).map(([, i]) => i);
  if (mixed.length >= 2 && Math.abs(facts.ev[mixed[0]] - facts.ev[mixed[1]]) <= 0.02) {
    why.push(`${cap(preVerb(facts, mixed[0]))} and ${preVerb(facts, mixed[1])} are worth the same with ${facts.cls}, so the solver mixes them.`);
  }
  const raiseAt = taken.map(([, i]) => i).find((i) => facts.folds[i]) ?? (facts.chosen != null && facts.folds[facts.chosen] ? facts.chosen : -1);
  const value = facts.last ? facts.equity != null && facts.equity >= 0.55 : facts.above != null && facts.above <= 0.05;
  if (raiseAt >= 0) {
    const fo = facts.folds[raiseAt];
    const who = fo.seats.length === 1 ? `the ${SEAT(fo.seats[0])} folds` : "everyone left folds";
    const lead = `When you ${preVerb(facts, raiseAt)}, ${who} ${pc(fo.you)} of the time with your cards out`;
    const strong = facts.last ? `with ${pc(facts.equity)} equity against the ${SEAT(facts.last.seat)}'s range` : "with one of the strongest hands";
    const foldsBest = facts.actions[best]?.kind === "fold";
    why.push(foldsBest
      ? `${lead}, not enough to make up for how the hand does when ${fo.seats.length === 1 ? "called" : "someone calls or plays back"}.`
      : value
        ? `${lead}, and ${strong} you want more money in the pot when they don't.`
        : fo.you >= 0.45 ? `${lead}, so the raise often wins the pot before the flop.`
          : fo.you >= 0.25 ? `${lead}: the raise wins the pot before the flop some of the time, and the hand has equity to fall back on when called.`
            : `${lead}: the raise rarely wins the pot right away, so it's played for how the hand does when called.`);
  }
  if (facts.actions[best]?.kind === "fold" && facts.chosen != null && facts.chosen !== fold && (facts.last || raiseAt < 0)) {
    const behind = facts.behind.length;
    const counts = [
      facts.ip === false ? "being out of position" : "",
      behind === 1 ? `the ${SEAT(facts.behind[0])} still to act` : behind ? "the players still to act" : "",
      facts.dominated?.dominates >= 0.15 ? "how often you're dominated" : "",
    ].filter(Boolean);
    why.push(facts.last
      ? `Playing on costs more than it wins: ${facts.equity != null ? `${pc(facts.equity)} equity isn't enough` : "the hand isn't strong enough"}${counts.length ? ` once you count ${andList(counts)}` : " to make up for how the hand plays after the flop"}.`
      : `Playing costs more than it wins: ${behind >= 3 ? "too many players behind can raise" : behind ? "the players behind can raise" : "the hand does poorly after the flop"}${behind ? ", and the hand does poorly when called" : ""}.`);
  }
  items.push({ key: "why", label: "Why", text: why.join(" ") });

  // Blockers, for raises.
  const br = facts.folds.map((x, i) => [x, i]).find(([x, i]) => x && (facts.freq[i] >= 0.1 || i === facts.chosen) && Math.abs(x.you - x.avg) >= 0.015);
  if (br) {
    const [x] = br;
    const high = [facts.combo[0], facts.combo[2]].filter((r) => "AK".includes(r));
    const cards = high.length ? andList(high.map((r) => (r === "A" ? "ace" : "king"))) : "cards";
    items.push({
      key: "blockers", label: "Blockers",
      text: x.you > x.avg
        ? `Your ${cards} ${high.length === 1 ? "removes" : "remove"} some of the hands that would play back, so the others fold ${pc(x.you)} instead of ${pc(x.avg)}${value ? ", a little less action for a hand this strong" : ", which helps the raise"}.`
        : `Your cards remove some of the hands that would fold, so the others fold ${pc(x.you)} instead of ${pc(x.avg)}${value ? ", more action for a hand this strong" : ", which hurts the raise as a bluff"}.`,
    });
  }
  if (facts.rake && facts.last && facts.seat >= 4) {
    items.push({ key: "rake", label: "Rake", text: "This chart has rake, which comes out of pots that see a flop: calling from the blinds wins less than without rake, so the blinds defend tighter." });
  }
  return { headline, items };
}
