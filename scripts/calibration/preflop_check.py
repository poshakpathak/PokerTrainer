#!/usr/bin/env python3
"""Checks a preflop chart against published solver charts, and makes calibration spots from it.

The preflop solver values every pot that sees a flop with a model fit to postflop solves
(solver/src/preflop/model.rs). This script measures what matters most for blind against button
play in a chart from web/data/preflop/ (or any pack pt-preflop writes) and compares it with
published numbers for raked 100bb games in web/data/preflop/reference.json (the Preflop solver
tab shows the same comparison):

    python3 scripts/calibration/preflop_check.py web/data/preflop/100bb.json
    python3 scripts/calibration/preflop_check.py web/data/preflop/100bb.json --json out.json

--spots DIR writes postflop spots (the format of spots/*.json) for the blind and button pots,
with both ranges taken from the chart, for scripts/calibration/run.sh to solve:

    python3 scripts/calibration/preflop_check.py web/data/preflop/100bb.json --spots scripts/calibration
"""

import argparse
import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
REFERENCE = os.path.join(ROOT, "web", "data", "preflop", "reference.json")
SEATS = ["UTG", "HJ", "CO", "BTN", "SB", "BB"]
RANKS = "AKQJT98765432"


def class_name(i):
    r, c = divmod(i, 13)
    if r == c:
        return RANKS[r] * 2
    return RANKS[min(r, c)] + RANKS[max(r, c)] + ("s" if r < c else "o")


CLASSES = [class_name(i) for i in range(169)]
COMBOS = [6 if len(c) == 2 else 4 if c.endswith("s") else 12 for c in CLASSES]


def class_freqs(node, c):
    total = sum(f[c] for f in node["f"])
    return [f[c] / total if total else 0.0 for f in node["f"]]


def first_seat(pack):
    start = str(pack["config"].get("start_seat", "UTG")).upper()
    return SEATS.index(start) if start in SEATS else 0


class State:
    """Where a line of the chart leads: the node, every seat's range and the money in."""

    def __init__(self, pack):
        self.pack = pack
        self.id = 0
        self.reach = [[1.0] * 169 for _ in range(6)]
        # The blinds and any UTG straddle. Antes are dead money: they're in the flop node's pot
        # but not in what a seat has put in, and stacks are counted after them.
        straddle = pack["config"].get("straddle_bb") or 0
        self.invested = [straddle, 0, 0, 0, 0.5, 1.0]
        self.folded = {s for s in range(first_seat(pack))}
        self.level = 0
        self.history = []

    @property
    def node(self):
        return self.pack["nodes"][self.id]

    def play(self, i):
        node = self.node
        kind, to = node["a"][i]
        s = node["s"]
        for c in range(169):
            if self.reach[s][c]:
                self.reach[s][c] *= class_freqs(node, c)[i]
        if kind == "fold":
            self.folded.add(s)
        elif kind != "check":
            self.invested[s] = to
        if kind in ("raise", "allin"):
            self.level += 1
        self.history.append(i)
        self.id = node["c"][i]


def follow(pack, steps):
    """Plays (seat, kind) steps, every seat in between folding. None if the line isn't there."""
    st = State(pack)
    for seat, kind in steps:
        while True:
            node = st.node
            if node.get("t") or node.get("cut"):
                return None
            want = kind if node["s"] == seat else "fold"
            i = next((j for j, a in enumerate(node["a"]) if a[0] == want), None)
            if i is None:
                return None
            acting = node["s"]
            st.play(i)
            if acting == seat:
                break
    return st


def decision(pack, steps, seat):
    """The state at `seat`'s decision after `steps`, everyone in between folding."""
    st = follow(pack, steps + [(seat, "fold")])
    if st is None:
        return None
    # Step back over the fold: replay without it.
    return follow_history(pack, st.history[:-1])


def follow_history(pack, history):
    st = State(pack)
    for i in history:
        st.play(i)
    return st


def frequencies(st):
    """How often the acting seat's whole range takes each kind of action (by combos)."""
    node = st.node
    s = node["s"]
    out = {}
    total = 0.0
    for c in range(169):
        w = COMBOS[c] * st.reach[s][c]
        if not w:
            continue
        total += w
        for (kind, _), f in zip(node["a"], class_freqs(node, c)):
            key = "raise" if kind in ("raise", "allin") else kind
            out[key] = out.get(key, 0.0) + w * f
    return {k: v / total for k, v in out.items()}, total / 1326


# The spots compared with published charts: (id, name, steps to the decision, acting seat).
# web/js/pfpack.js (CHECKS) measures the same ones for the Preflop solver tab.
CHECKS = [
    ("btn_open", "BTN opens", [], 3),
    ("sb_open", "SB opens", [], 4),
    ("co_open", "CO opens", [], 2),
    ("bb_vs_btn", "BB vs a BTN open", [(3, "raise")], 5),
    ("sb_vs_btn", "SB vs a BTN open", [(3, "raise")], 4),
    ("bb_vs_sb", "BB vs a SB open", [(4, "raise")], 5),
    ("btn_vs_bb_3bet", "BTN vs a BB 3-bet", [(3, "raise"), (5, "raise")], 3),
    ("btn_vs_sb_3bet", "BTN vs a SB 3-bet", [(3, "raise"), (4, "raise")], 3),
    ("sb_vs_bb_3bet", "SB vs a BB 3-bet", [(4, "raise"), (5, "raise")], 4),
]


def measure(pack):
    out = {}
    for key, name, steps, seat in CHECKS:
        st = decision(pack, steps, seat)
        if st is None:
            continue
        freq, share = frequencies(st)
        play = 1 - freq.get("fold", 0.0)
        out[key] = {"name": name, "fold": freq.get("fold", 0.0), "call": freq.get("call", 0.0) + freq.get("check", 0.0),
                    "raise": freq.get("raise", 0.0), "play": play, "range": share}
    return out


def range_string(reach):
    parts = []
    for c, w in enumerate(reach):
        if w < 0.0005:
            continue
        parts.append(CLASSES[c] if w >= 0.9995 else f"{CLASSES[c]}:{w:.3f}".rstrip("0"))
    return ",".join(parts)


SRP_BETS = {
    "flop": {"oop": "33%, 75%", "ip": "33%, 75%", "raise": "3x"},
    "turn": {"oop": "66%", "ip": "66%", "raise": ""},
    "river": {"oop": "75%", "ip": "75%", "raise": ""},
}
THREE_BET_BETS = {
    "flop": {"oop": "33%, 66%", "ip": "33%, 66%", "raise": "3x"},
    "turn": {"oop": "66%", "ip": "66%", "raise": ""},
    "river": {"oop": "75%", "ip": "75%", "raise": ""},
}

# Calibration pots: (id, name, line, pot type). Lines are (seat, kind) with the folds left out.
POTS = [
    ("btn_vs_bb_srp_chart", "BTN vs BB, single-raised pot", [(3, "raise"), (4, "fold"), (5, "call")], "srp"),
    ("sb_vs_bb_srp_chart", "SB vs BB, single-raised pot", [(4, "raise"), (5, "call")], "srp"),
    ("bb_vs_btn_3bp_chart", "BB vs BTN, 3-bet pot", [(3, "raise"), (4, "fold"), (5, "raise"), (3, "call")], "3bp"),
    ("sb_vs_btn_3bp_chart", "SB vs BTN, 3-bet pot", [(3, "raise"), (4, "raise"), (5, "fold"), (3, "call")], "3bp"),
    ("bb_vs_sb_3bp_chart", "BB vs SB, 3-bet pot", [(4, "raise"), (5, "raise"), (4, "call")], "3bp"),
]


def flop_spot(pack, pot_id, name, steps, pot_type, source):
    st = follow(pack, steps)
    if st is None or st.node.get("t") != "flop":
        raise SystemExit(f"{pot_id}: the line doesn't reach a flop in {source}")
    node = st.node
    oop, ip = node["p"]
    stack = pack["config"]["stack_bb"] - st.invested[oop]
    line = ", ".join(f"{SEATS[s]} {k}" for s, k in steps if k != "fold")
    return {
        "id": pot_id,
        "name": name,
        "description": f"{line}, with both ranges from the preflop chart {os.path.basename(source)}. "
                       "Used to fit the preflop solver's postflop model.",
        "oop": SEATS[oop],
        "ip": SEATS[ip],
        "pot_bb": round(node["pot"], 2),
        "stack_bb": round(stack, 2),
        "ranges": {"oop": range_string(st.reach[oop]), "ip": range_string(st.reach[ip])},
        "bets": SRP_BETS if pot_type == "srp" else THREE_BET_BETS,
    }


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("pack", help="a preflop chart, e.g. web/data/preflop/100bb.json")
    ap.add_argument("--json", metavar="FILE", help="also write the measurements and the comparison as JSON")
    ap.add_argument("--spots", metavar="DIR", help="write calibration spots for the blind and button pots to DIR")
    args = ap.parse_args()
    pack = json.load(open(args.pack))
    got = measure(pack)
    ref = json.load(open(REFERENCE)) if os.path.exists(REFERENCE) else {"checks": {}}
    rows = []
    print(f"{os.path.basename(args.pack)}: {pack['config']['stack_bb']}bb, rake {pack['config'].get('rake')}")
    band = lambda b: f"{b[0] * 100:.0f}-{b[1] * 100:.0f}%"
    print(f"{'spot':20} {'fold':>6} {'call':>6} {'raise':>6} {'plays':>6}   published plays (call, raise)")
    for key, m in got.items():
        r = ref["checks"].get(key)
        rtext = ""
        if r:
            lo, hi = r["play"]
            where = "tighter" if m["play"] < lo - 0.005 else "looser" if m["play"] > hi + 0.005 else "within"
            parts = [f"{k} {band(r[k])}" for k in ("call", "raise") if k in r]
            split = f" ({', '.join(parts)})" if parts else ""
            rtext = f"{band(r['play'])}{split}: {where}"
        print(f"{m['name']:20} {m['fold'] * 100:5.1f}% {m['call'] * 100:5.1f}% {m['raise'] * 100:5.1f}% {m['play'] * 100:5.1f}%   {rtext}")
        rows.append({"id": key, **m, "reference": r})
    if args.json:
        json.dump({"pack": os.path.basename(args.pack), "config": pack["config"], "checks": rows}, open(args.json, "w"), indent=1)
    if args.spots:
        os.makedirs(args.spots, exist_ok=True)
        for pot_id, name, steps, pot_type in POTS:
            spot = flop_spot(pack, pot_id, name, steps, pot_type, args.pack)
            path = os.path.join(args.spots, f"{pot_id}.json")
            json.dump(spot, open(path, "w"), indent=2)
            print(f"wrote {path}: {spot['oop']} vs {spot['ip']}, pot {spot['pot_bb']}bb, {spot['stack_bb']}bb behind")


if __name__ == "__main__":
    sys.exit(main())
