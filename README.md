# PokerTrainer solution library

The solved flops of the PokerTrainer library, kept apart from the code so they never weigh down
`main`'s history. GitHub's runners add to this branch (`.github/workflows/library.yml` on the
`library-build` branch), and the web app reads it next to its own `web/data/library`
(`web/js/data.js`), fetching each file from `raw.githubusercontent.com` as it's opened.

- `index.json`: every spot with its ranges, bet sizes, share of flops and solved flops.
- `<spot>/<flop>.bin`: one packed solve per flop (`scripts/libformat.py`), written once.
- `<spot>/reports.json`: the strategy summaries the Reports tab compares.

Spot ids name the preflop raiser, the caller and the pot (`co_vs_btn_4bp`). Depths other than
100bb add the depth (`btn_vs_bb_srp_150bb`).

To clone the code without this branch: `git clone --single-branch -b main <repo>`.
