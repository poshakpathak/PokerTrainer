// Tests for straddle and ante games: the charts' blinds and dead money (web/js/pfpack.js),
// grading imported straddle and ante hands (web/js/hands.js) and the pots of hands played
// against the solver in those games (web/js/play.js).
//
// Run from the repo root with: node --test "tests/*.test.mjs"

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as pf from "../web/js/pfpack.js";
import * as H from "../web/js/hands.js";
import * as P from "../web/js/play.js";
import { parseHand } from "../web/js/hhparse.js";

const read = (f) => readFileSync(new URL(f, import.meta.url), "utf8");
const pack = (id) => JSON.parse(read(`../web/data/preflop/${id}.json`));
const IDS = ["100bb", "100bb-rake", "100bb-straddle", "100bb-ante"];
const CHARTS = IDS.map((id) => ({ id, pack: pack(id) }));
const [PLAIN, , STRADDLE, ANTE] = CHARTS.map((c) => c.pack);

/** A 6-handed PokerStars hand at $0.05/$0.10 with the hero on the button. */
function stars(posts, actions) {
  return parseHand([
    "PokerStars Hand #1:  Hold'em No Limit ($0.05/$0.10 USD) - 2026/11/12 15:23:45 ET",
    "Table 'Test' 6-max Seat #4 is the button",
    ...["utg", "hj", "co", "Hero", "sb", "bb"].map((s, i) => `Seat ${i + 1}: ${s} ($10 in chips)`),
    "sb: posts small blind $0.05", "bb: posts big blind $0.10", ...posts,
    "*** HOLE CARDS ***", "Dealt to Hero [As Ks]", ...actions,
    "*** SUMMARY ***", "Total pot $1 | Rake $0",
  ].join("\n")).hand;
}

test("the straddle and ante charts are listed and say what they are", () => {
  const index = JSON.parse(read("../web/data/preflop/index.json"));
  for (const id of ["100bb-straddle", "100bb-ante"]) {
    const entry = index.packs.find((p) => p.id === id);
    assert.ok(entry, id);
    assert.equal(pack(id).config.stack_bb, 100);
  }
  assert.equal(STRADDLE.config.straddle_bb, 2);
  assert.equal(STRADDLE.config.open_bb, 5);
  assert.equal(ANTE.config.bb_ante_bb, 1);
  assert.match(pf.configSummary(STRADDLE.config), /2bb straddle/);
  assert.match(pf.configSummary(ANTE.config), /1bb big blind ante/);
  assert.doesNotMatch(pf.configSummary(PLAIN.config), /straddle|ante/);
});

test("blinds, straddles and antes: what each seat posts and the dead money", () => {
  assert.deepEqual(pf.posted(PLAIN.config), [0, 0, 0, 0, 0.5, 1]);
  assert.deepEqual(pf.posted(STRADDLE.config), [2, 0, 0, 0, 0.5, 1]);
  assert.equal(pf.deadMoney(PLAIN.config), 0);
  assert.equal(pf.deadMoney(ANTE.config), 1);
  assert.ok(Math.abs(pf.deadMoney({ ante_bb: 0.1 }) - 0.6) < 1e-9);
  assert.ok(Math.abs(pf.deadMoney({ ante_bb: 0.1, start_seat: "BTN" }) - 0.3) < 1e-9, "only the seats dealt in ante");
  assert.equal(pf.anteOf(ANTE.config, 5), 1);
  assert.equal(pf.anteOf(ANTE.config, 3), 0);
  assert.equal(pf.anteOf({ ante_bb: 0.2, bb_ante_bb: 1 }, 5), 1.2);
});

test("walking a straddle chart: HJ acts first, facing 2bb, and UTG closes the action", () => {
  const root = pf.walk(STRADDLE, []);
  assert.equal(root.node.s, 1, "HJ is first to act");
  assert.equal(root.bet, 2);
  assert.equal(pf.potOf(root), 3.5);
  const open = root.node.a.find(([k]) => k === "raise");
  assert.equal(open[1], 5);
  // Folded round to the straddle after a BTN open: UTG acts last, with 2bb in.
  const line = pf.findLine(STRADDLE, [[3, "raise"], [4, "fold"], [5, "fold"], [0, "call"]]);
  assert.ok(line, "BTN opens, the blinds fold, UTG calls");
  const flop = pf.walk(STRADDLE, line);
  assert.equal(flop.node.t, "flop");
  assert.equal(flop.node.pot, 11.5);
  assert.equal(pf.potOf(flop), 11.5);
});

test("walking an ante chart: the antes are in the pot but in no one's bet", () => {
  const root = pf.walk(ANTE, []);
  assert.equal(root.node.s, 0);
  assert.equal(root.bet, 1);
  assert.equal(root.dead, 1);
  assert.equal(pf.potOf(root), 2.5);
  const line = pf.findLine(ANTE, [[3, "raise"], [4, "fold"], [5, "call"]]);
  const flop = pf.walk(ANTE, line);
  assert.equal(flop.node.t, "flop");
  assert.equal(flop.node.pot, 6.5);
  assert.equal(pf.potOf(flop), 6.5);
  assert.deepEqual(flop.invested, [0, 0, 0, 2.5, 0.5, 2.5]);
});

test("antes widen the ranges: more opens with a big blind ante, and a straddle tightens them", () => {
  const share = (p, seat) => {
    const line = pf.findLine(p, [[seat, "raise"]]);
    const st = pf.walk(p, line.slice(0, -1));
    const i = st.node.a.findIndex(([k]) => k === "raise");
    return pf.actionFrequencies(st.node, st.reach[seat])[i];
  };
  assert.ok(share(ANTE, 3) > share(PLAIN, 3), `BTN opens ${share(ANTE, 3)} with antes, ${share(PLAIN, 3)} without`);
  assert.ok(share(STRADDLE, 3) < share(PLAIN, 3), `BTN opens ${share(STRADDLE, 3)} into a straddle, ${share(PLAIN, 3)} without`);
});

test("imported straddle hands are graded against the straddle chart", () => {
  const h = stars(["utg: posts straddle $0.20"], ["hj: folds", "co: folds", "Hero: raises $0.40 to $0.50", "sb: folds", "bb: folds", "utg: folds"]);
  const pos = H.positions(h);
  assert.equal(pos.problem, null);
  assert.equal(pos.straddle, 2);
  const chart = H.chooseChart(h, CHARTS);
  assert.equal(chart.id, "100bb-straddle");
  const pre = H.gradePreflop(h, chart.pack);
  assert.equal(pre.reason, null);
  assert.equal(pre.decisions.length, 1);
  const d = pre.decisions[0];
  assert.equal(d.spot, "BTN first in");
  assert.equal(d.pot, 3.5);
  assert.equal(d.toCall, 2);
  assert.ok(d.graded);
  // Against a chart without a straddle the hand isn't graded, and says why.
  assert.match(H.gradePreflop(h, PLAIN).reason, /straddle/);
  // A straddle from any seat but the 6-handed UTG can't be graded.
  const late = stars(["co: posts straddle $0.20"], ["utg: folds"]);
  assert.match(H.positions(late).problem, /straddle/);
});

test("imported ante hands are graded against the ante chart, with a note when the antes differ", () => {
  const h = stars(["bb: posts the ante $0.10"], ["utg: folds", "hj: folds", "co: folds", "Hero: raises $0.15 to $0.25", "sb: folds", "bb: folds"]);
  const pos = H.positions(h);
  assert.equal(pos.problem, null);
  assert.equal(pos.antes, 1);
  const chart = H.chooseChart(h, CHARTS);
  assert.equal(chart.id, "100bb-ante");
  const pre = H.gradePreflop(h, chart.pack);
  assert.equal(pre.reason, null);
  assert.deepEqual(pre.notes, []);
  assert.equal(pre.decisions[0].pot, 2.5);
  assert.match(H.gradePreflop(h, PLAIN).reason, /[Aa]ntes/);
  const every = stars(["utg: posts the ante $0.05", "hj: posts the ante $0.05", "co: posts the ante $0.05", "Hero: posts the ante $0.05", "sb: posts the ante $0.05", "bb: posts the ante $0.05"],
    ["utg: folds", "hj: folds", "co: folds", "Hero: raises $0.15 to $0.25", "sb: folds", "bb: folds"]);
  const graded = H.gradePreflop(every, H.chooseChart(every, CHARTS).pack);
  assert.equal(graded.reason, null);
  assert.match(graded.notes.join(" "), /antes came to 3bb/);
  // A hand with no straddle or antes never picks those charts.
  const plain = stars([], ["utg: folds", "hj: folds", "co: folds", "Hero: raises $0.15 to $0.25", "sb: folds", "bb: folds"]);
  assert.ok(["100bb", "100bb-rake"].includes(H.chooseChart(plain, CHARTS).id));
});

test("playing a straddle or ante game: the pot starts with the straddle and the antes", () => {
  const s = P.newHand({ pack: STRADDLE, seat: 0, combo: "AsKs" });
  assert.equal(s.pot, 3.5);
  assert.equal(s.put, 2, "the straddler has 2bb in");
  const a = P.newHand({ pack: ANTE, seat: 5, combo: "AsKs" });
  assert.equal(a.pot, 2.5);
  assert.equal(a.put, 2, "the big blind has the blind and the ante in");
  assert.equal(P.newHand({ pack: ANTE, seat: 3, combo: "AsKs" }).put, 0);
});
