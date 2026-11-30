# PokerTrainer

A free, self-hosted study tool in the spirit of GTO Wizard, for No-Limit Hold'em cash games.

It has three parts:

1. **Solver engine** (`solver/`): a small Rust CLI built on the open-source
   [postflop-solver](https://github.com/b-inary/postflop-solver). It solves one flop for one
   spot and exports every flop decision (strategy and EV for every combo) as JSON. It also
   has its own 6-max preflop solver (see [Preflop solver](#preflop-solver)).
2. **Solution library** (`spots/`, `flops/`, `scripts/`, `web/data/library/`): every common
   heads-up 6-max pot, with ranges from the preflop solver's 100bb chart, solved ahead of time on
   a spread of flops that covers every texture, so any spot and any flop opens at once (see
   [The solution library](#the-solution-library)).
3. **Web app** (`web/`): a static site with no build step.
   - **Drill** deals you spots from the solvers, preflop and postflop, and scores every
     decision by the EV it loses against the solution. It can play whole hands against your own
     solve, shows which situations cost you the most, and replays the hands you got wrong (see
     [Drill](#drill)).
   - **Play** deals you whole 6-max hands against the solver, from the first preflop decision
     to the river, and grades every decision you make as you go. The other seats play a preflop
     chart, the flop is played from the solution library, and the turn and river are solved on
     the local server. The player left in the pot can play GTO or like a player type such as a
     calling station or a nit (see [Play](#play)).
   - **Progress** is a dashboard of your drill results over time: accuracy and EV lost per day
     or week, the situations that cost you the most and whether each one is getting better,
     your grades, streets, seats and sessions (see [Progress](#progress)).
   - **Plan** builds you a study week from your leaks: the situations that cost you the most
     in your imported hands and the Drill, drills on them for each day you study, the mistakes
     due for review, and a check at the end of the week of what got better (see
     [Study plan](#study-plan)).
   - **Hands** imports your own hand histories (PokerStars, GGPoker) and grades every decision
     you made against the solver: preflop against the charts at once, and after the flop by
     solving the hand's flop on the local server. It lists your costliest hands and situations,
     replays each hand with the solver's play at your decisions, and sends your mistakes to the
     Drill (see [Hands](#hands)).
   - **Bankroll** tracks your real results: every session from your hand histories (and the
     live ones you log), by stake and date, with your win rate, the rake you paid, how lucky your
     all-ins were, and what the leaks the solver finds in the same hands cost you in money (see
     [Bankroll](#bankroll)).
   - **Variance** turns your real win rate into a risk of ruin, the swings to expect, the
     bankroll your stake needs and what it takes to move up (see [Variance](#variance)).
   - **Opponents** profiles every player in your imported hands: VPIP, PFR, 3-bet, c-bets,
     folds to c-bets, aggression and showdowns, the player type each one plays like and what to
     do against them (see [Opponents](#opponents)).
   - **The review coach** explains every decision you drill or replay in plain language: the
     board, both ranges and who has the strongest hands, your hand and where it sits in your
     range, why the solver plays it the way it does (value or bluff, the price, the folds a bet
     gets, the bet size), what your cards block, and how far your play was from the solver's in
     EV (see [Review coach](#review-coach)).
   - **Study** browses the library like a solver: pick a spot and type any flop (or deal a
     random one) and it opens at once, in your suits, or shows the closest solved flop. The
     13×13 grid shows each hand class's action mix (or its EV or equity), you step through the
     action tree, and hovering a cell shows every combo's frequencies, EVs and equity. Each line
     that reaches the turn has a report of every turn card, and with the local server running,
     any turn card opens the turn and the river hand by hand in well under a second.
   - **Reports** compares one decision (e.g. the c-bet after a check) across every solved flop,
     sortable by action frequency, equity and EV and filterable by texture, with averages that
     count every flop, so you can learn the patterns instead of memorizing single boards.
   - **Simplify** turns the solver's play at one decision into a few rules you can use at the
     table (one bet size, and bet, check or mix by hand type), per board texture across every
     solved flop, and shows how much EV the rules give up. The **Simple** tab in Study and the
     Postflop solver does the same for the decision on screen (see
     [Simple strategies](#simple-strategies)).
   - **Preflop solver** shows GTO preflop ranges for 6-max cash games: every seat's opens,
     3-bets, 4-bets and calls as 13×13 grids, with the EV of every hand and action. Browse the
     bundled charts, or solve your own stack depth, bet sizes and rake with the local server.
     Any heads-up pot it reaches opens in the Postflop solver with both ranges filled in.
   - **Postflop solver** solves any spot you set up (ranges, board, pot, stacks, bet sizes,
     rake: pick no rake, the charts' rake or the rake measured at each stake in your hands, or
     type one in; a cap of 0 means no cap) on your own machine and lets you browse the whole
     tree: flop, turn and river, on any turn or river card, with a report of the strategy on
     every card. You can also **lock** how a player plays at any decision (see
     [Node locking](#node-locking)), or make them play like a common **player type** such as a
     calling station or a nit everywhere (see [Player types](#player-types)), and solve again
     to find the best exploit, side by side with GTO. Needs the local server below.
   - **Ranges** puts two ranges against each other on any board: equity, the equity
     distribution, the nut advantage, hand types, which turn or river cards help whom and which
     flop textures favor whom (see [Range vs range](#range-vs-range)).
   - **Multiway solver** solves three-way pots, the ones you see all the time in live and
     low-stakes games: set up three ranges and a board, then browse every player's strategy,
     EV and equity on every street (see [Multiway solver](#multiway-solver)). Needs the local
     server too.

## Run it

With the solver server (everything, including both solvers):

```sh
cd solver
cargo run --release --bin pt-server
# open http://127.0.0.1:8080
```

Options: `--port 8080`, `--threads N`, `--max-memory-gb 8` (solves whose tree needs more memory
than this are refused instead of swapping your machine to death), `--web <path to web/>`.
The server only listens on 127.0.0.1.

Without Rust, everything except solving works from any static file server (the Preflop solver
tab still shows the bundled charts):

```sh
cd web
python3 -m http.server 8000
# open http://localhost:8000
```

Any static file server works (the page fetches `data/`, so opening `index.html` directly from
disk won't). You can also publish the `web/` folder with GitHub Pages. Study needs the local
server only to play turns and rivers hand by hand; the flops and the turn reports are static.

### On your phone

The app works on a phone: the tabs are one row you swipe, wide tables scroll inside their
panel, the Drill's **Next hand** button stays at the bottom of the screen once you've
answered, and grids say "tap" instead of "hover". To open it on your phone, serve `web/` on
your home network and open your computer's address from the phone:

```sh
cd web
python3 -m http.server 8000 --bind 0.0.0.0
# on the phone: http://<your computer's local IP>:8000
```

Or publish `web/` with GitHub Pages. Everything that doesn't solve works this way: the Drill's
preflop and flop library spots, your imported hands and their review, Progress, Bankroll and
the Ranges tab. pt-server only listens on 127.0.0.1, so the solver tabs and solving your hands
after the flop stay on the computer it runs on. Your hands, drill history and bankroll are kept
in each browser, so the phone has its own.

The web app's tests run with Node 22 or later, from the repo root:

```sh
node --test "tests/*.test.mjs"
```

## Drill

The **Drill** tab deals you decisions and scores each one by the EV it loses against the
solver. Pick where the spots come from:

- **Preflop**: any decision in a Preflop solver chart: opens, facing an open, squeezes, facing
  a 3-bet and facing a 4-bet or more. Pick the chart (or your last preflop solve on pt-server),
  the situations and your seat. **Close decisions** (the default) deals only the hands the
  solver mixes with or that sit at the edge of a range; **Every hand** deals hands as often as
  they reach the spot.
- **Flops**: decisions from the solution library on the flop, the turn, the river or any
  street: the first decision on the street, facing a bet or raise, or any. Spots come up as
  often as they do at the table, and flops as often as the flops each solved one stands for, in
  random suits. For the turn and river, the flop line to the turn is picked as often as the
  ranges take it, the turn card at random, and pt-server solves the rest of the hand from the
  ranges the line leaves (well under a second); the turn and river are played the way that solve
  plays the ranges until a decision on your street comes up. Turn and river mistakes come back
  for review like flop ones (solved again when they do). The turn and river need the server.
- **Your solve**: whole hands, flop to river, on the spot you solved in the Postflop solver
  tab. The other player is dealt a real hand from their range and plays the solver's strategy
  for it, turn and river cards come at random, and at showdown you see what they had. Pick
  your seat and the streets you decide on; the solver plays your hand on the others. Needs
  pt-server.
- **Your hands**: the decisions you got wrong in the hands you imported in the Hands tab,
  preflop and (for hands you analyzed) after the flop. Spots that cost you more come up more
  often, dealt with the hand you had or another hand in the same spot.

**Play against** picks who the other player is in **Your solve**:

- **GTO**: the solver's strategy.
- **Your locks**: if you've solved with locks, the locked player plays them.
- **A player type** (calling station, nit, maniac, and more; see [Player types](#player-types)):
  the other player plays like that type at every decision. Pick the type, its strength and
  your seat, then click **Solve against a calling station** (or whichever type): it sets the
  type on the other seat and solves for the best way to exploit it, which is usually quicker
  than the GTO solve. The hands start when it's done.

Against your locks or a player type you're scored against the best exploit, not GTO, so the
right play is often one GTO wouldn't make. The result shows GTO's frequencies with your hand
next to the exploit's and says when they differ, and the range view adds a GTO row for each
hand class. The Leaks panel keeps decisions against each player type apart (e.g. "River,
facing a bet · vs Nit"), and clicking one drills against that type again.

After each decision you get every action's solver frequency, EV and EV lost, the coach's
explanation of why the solver plays your hand that way (see [Review coach](#review-coach)), how
the solver plays every hand at that point, and a link to the same spot in the Preflop solver,
Study or Postflop solver. A whole hand on your solve ends with the coach's review of each of
your decisions, street by street. Keys 1 to 9 pick an action and Space goes on.

- **Grades.** An action is **Correct** if the solver takes it at least 20% of the time with
  your hand, or it loses at most 0.5% of the pot. Otherwise it's a **Small mistake** (up to 3%
  of the pot), a **Mistake** (up to 10%) or a **Blunder**.
- **Leaks.** The Leaks panel groups your decisions by situation (BB facing an open, flop
  facing a bet, river checked to you, and so on), the costliest first; click one to drill only
  that. **Summary** shows the session's grades, its most expensive decisions and the same
  breakdown.
- **Review mistakes** brings back the decisions you got wrong on a spaced-repetition schedule:
  10 minutes after the mistake, then 1, 3, 7, 16 and 35 days after each right answer, and then
  it's learned and leaves the queue. A wrong answer starts it over, and a right answer in the
  first half of the wait doesn't move it on, so reviewing early can't rush it. The tab counts
  what's due; when nothing is, you can review the next ones early. With **Mix in due reviews**
  (on by default), New hands deals a due mistake every few hands too.
- **From the solver tabs.** **Drill this spot** in the Preflop solver and **Drill this
  decision** in the Postflop solver drill that exact decision; **Play whole hands in the
  Drill** starts hands on the Postflop solver's spot.

If you take an action the solver never takes with your hand, it has no strategy for your hand
after it, so a whole hand goes on as if you'd made the solver's play (the hand log shows
both). A fold always ends the hand. Stats and saved mistakes are kept in your browser.

## Play

The **Play** tab deals you whole hands at a 6-max table, one after another, and grades every
decision you make against the solver as the hand goes on.

- **Before the flop** every seat plays a bundled preflop chart (100bb, or 50bb and 200bb with
  rake): each other seat picks its action at the chart's frequencies for its range, with the
  combos your cards block taken out. Your decisions are graded against the chart's EVs. Your seat
  can move round like the button, or stay in one seat.
- **On the flop** a heads-up pot is played on the solution library's spot for that line (same
  seats, pot and stacks): the flop is dealt by how much of all flops each solved flop stands
  for, in random suits, and the other player is dealt a hand from their range there and plays
  the solver's strategy for it. With the 100bb chart, the library has a spot for about 99% of
  the heads-up flops you'll see.
- **On the turn and the river** the local server solves the turn and river from the ranges the
  flop line leaves (well under a second; see [Run it](#run-it)). Without the server, a hand that
  reaches the turn is run out with no more betting.
- **Pots the library has no spot for** (three-way pots, all-in before the flop, rare lines) are
  run out with no more betting, and the hand says why.
- **Opponents.** The player left in the pot after the flop can play GTO or like a player type
  (calling station, nit, maniac, and more; see [Player types](#player-types)). On the flop the
  library's strategy is moved toward the type the way the Postflop solver's player types are;
  on the turn and river the server solves the best play against the type, and your decisions
  there are graded against it (with GTO's mix shown beside it). Flop decisions against a type
  are graded against GTO, since a live flop solve takes half a minute.
- **Grades.** Show the grade after every decision, only after a mistake, or at the end of the
  hand. Each grade has the solver's frequencies and EVs and the review coach's reasons. At the
  end of the hand there's a summary of your decisions and the EV each one lost, and the coach
  goes through them one by one.
- **Where the decisions go.** Every graded decision goes into the Drill's log, so the Progress
  tab and the Drill's leak report count them (as "Played hands"), and against GTO your mistakes
  go into the Drill's **Review mistakes**.
- **Numbers.** Hands, bb won (luck plays a big part), the EV your decisions gave up per 100
  hands (the number to bring down) and your share of correct decisions: this session, all
  time and against each player type.
- **Fast fold.** By default, a hand the chart always folds at your first decision is folded for
  you, and the next one is dealt.

If you pick an action the solver never takes with your hand, the hand goes on as if you'd made
the solver's play (the hand log shows both), since the solver has no strategy for your hand
after it. Keys 1 to 9 pick an action and Space goes on.

## Progress

The **Progress** tab shows how your drilling is going, from the same decisions the Drill scores.
Pick the window (7, 30 or 90 days, or all time) and the drills to count; everything on the page
follows that choice.

- **Tiles**: decisions, how many were correct, and the EV you lost per decision in bb and as a
  share of the pot, with the change against the window before (e.g. the 30 days before).
- **Charts**: correct answers and EV lost per decision, per day (per week or month over longer
  windows). Hover for the numbers, or show either chart as a table.
- **Where you lose the most**: every situation you drilled (BB facing an open, river facing a
  bet, and so on), costliest first, with your accuracy, the bb you lost per decision and in
  total, and a trend: your accuracy in your later decisions there against your earlier ones
  ("Better, +12 pts"). Open a situation to see its spots (e.g. BB vs BTN open and BB vs CO
  open), click it to show only that situation in the tiles and charts, or press **Drill** to
  drill it.
- **Grades, streets and seats**: your mix of correct answers, small mistakes, mistakes and
  blunders, and how you do on each street and in each seat (in or out of position after the
  flop).
- **Recent sessions**: runs of decisions with less than 30 minutes between them.
- **Mistakes to review**: how many saved mistakes are due now and in the next 7 days, how many
  you've learned, how often you answered reviews right in the window, and per drill a
  **Review** button that opens Review mistakes.

The Drill keeps your last 10,000 decisions in full. Older ones are folded into daily totals, so
the tiles and charts keep counting them, while the situation breakdowns cover the last 10,000.
If you've imported hands, an **At the table** panel shows how you played them in the same
window.

## Study plan

The **Plan** tab turns your results into a week of practice.

- **What you work on.** The situations that cost you the most EV (BB facing an open, flop
  facing a bet, and so on, as in the Progress tab's leaks): in your imported hands over the last
  90 days, which count in full since they're real money, and in the Drill over the last 30 days,
  which count half. A situation needs 3 graded decisions in your hands or 8 in the Drill. Until
  you have enough of your own, core spots of 6-max cash games fill the plan (BB defense, button
  opens, c-betting, facing a c-bet, facing a 3-bet, facing turn and river bets). Pick 1 to 4.
- **The week.** Pick the days you study and the time a day (at about 2 decisions a minute).
  Each study day gets the mistakes due for review in the Drill (up to half the day), then drills
  on one of your situations in turn, and the first time a situation comes up, something to read
  about it: the chart in the Preflop solver, the simple rules in Simplify, or a turn and river
  in Study. **Drill it** opens the Drill on exactly that situation.
- **What's done** is counted from the Drill's log as you go: drills in the day's situation and
  reviews of saved mistakes. Reading is ticked by hand, and you can tick anything done.
- **The progress check** compares each situation's Drill results since the plan started with
  the 30 days before it (and your imported hands, if any are new): learned (85% correct or
  better), getting better, about the same, worse, or not enough practice yet (under 15
  decisions). The last study day asks you to look at it.
- **Next week.** When the week is over, **Make next week's plan**: what you learned leaves the
  plan (the Drill's review keeps it fresh), what you haven't stays, and your costliest new leaks
  join. Past weeks are listed with how much you did and how each situation went.

The plan is kept in your browser.

## Hands

The **Hands** tab grades the hands you actually played. Drop in the hand history files your
site saves (or paste hands): PokerStars (including Zoom) and GGPoker's PokerCraft exports,
No-Limit Hold'em cash games. Other sites that write the PokerStars format often work too.
Hands are kept in your browser (IndexedDB), and importing the same file twice adds nothing.

- **Preflop**, every decision you made is found in a Preflop solver chart and graded by the EV
  it lost there, like a Drill answer. The chart is the one closest to the hand's stack depth
  (raked if the stake takes rake), or one you pick. Sizes the chart doesn't have are taken as
  its nearest size (a 3bb open is played as the chart's 2.5bb open), and the hand says so when
  they differ a lot. A hand with a UTG straddle is graded against the straddle chart and one
  with antes against the ante chart ([Straddles and antes](#straddles-and-antes)). Hands that
  don't fit a 6-max chart aren't graded and are counted with the reason: heads-up, a straddle
  from another seat, extra blinds, an early seat of a full-ring table entering the pot, or a line the chart doesn't have (a limp in a raise-or-fold chart, a cold call of a
  3-bet).
- **After the flop**, a hand that sees a flop heads-up can be solved on pt-server: **Analyze
  the flop, turn and river** sets up the spot with both ranges from the chart, the hand's real
  pot and stacks, the usual bet sizes plus the ones the hand used, and the rake of the hand's
  stake (below; the chart's rake until there are enough hands to measure it), solves it (a
  minute or a few) and grades each of your decisions in it. **Analyze the next 5** does the
  biggest pots first. If the chart never plays your hand that way preflop, it's added to your
  range at a low weight so the solver has a strategy for it. Analyzing replaces the solve that's
  open in the Postflop solver tab (and needs no other solve to be running).
- **Rake**, measured from your hands for every stake you played: the share of the pot taken
  below the cap, the cap (the most taken from one pot, once two pots that would have paid more
  were taken exactly that), whether pots that end before the flop are raked ("no flop, no
  drop"), and the rake you paid, shared by what you put in each pot ("weighted contributed"),
  per 100 hands once you have 100. A stake counts as raked if any of its hands was, so hands
  that end before the flop at a no-flop-no-drop table still get a raked chart. The numbers are
  marked rough under 20 raked hands, and flops are only solved with them from 20 on.
- **The page**: tiles for your hands, preflop EV lost (per 100 hands once you have 100),
  preflop accuracy, EV lost per analyzed hand after the flop and your result; the situations
  where you lose the most, with **Drill**; and your hands, sorted by EV lost (or newest, pot
  size or result). Click a hand to replay it street by street: each of your decisions shows its
  grade, the solver's frequencies and EVs for your hand and the coach's explanation, with
  **Drill this spot** and a link to the same spot in the Preflop or Postflop solver. The replay
  opens with the coach's take on the hand, and each street says what the board is like (see
  [Review coach](#review-coach)).

Your mistakes go to the Drill's **Your hands** source, and drilling them shows up on the
Progress tab like any other drill.

## Bankroll

The **Bankroll** tab tracks whether you're actually winning, and what your leaks cost you at the
table.

- **Sessions from your hands.** Every hand you import in the Hands tab is counted: hands at one
  site with less than 30 minutes between them make a session. Each one has its stakes, length,
  result in money and big blinds, the rake you paid, and all-in luck: when you were all-in
  against one player before the river and their cards were shown, the result you'd expect from
  your equity at that moment against what you got. Open a session for the solver's grades of
  your decisions in it (mistakes, EV lost, the situations that cost the most, the costliest
  hands, which open in the Hands tab) and **Drill this session's mistakes**.
- **Sessions you log.** For live games, or sites the import can't read: date, start, hours,
  where, stakes (`$1/$2`, `0.25/0.5` or `NL50`), buy-in, cash-out and, if you know it, the
  number of hands. Don't log online sessions you also import, or they count twice.
- **Tags and notes.** Tag any session (tired, tilted, A-game, or your own) and add a note.
  **By how you played** shows your results per tag.
- **The page**: your result, win rate in bb per 100 hands (sessions with a hand count) and per
  hour (sessions with a time), the win rate of your hand histories without all-in luck, and the
  EV the solver says your decisions gave up per 100 hands; your bankroll over time (with a
  starting amount, deposits and withdrawals) or your running result; **By stake** with each
  stake's win rates, its spread (± one standard deviation per 100 hands, from your sessions) and
  rake; **What your leaks cost**, each situation where you lose EV in bb per 100 hands and in
  money per 1,000 hands at the stake you play most, with **Drill it**; and **Mistakes and
  results**, your sessions split by how many mistakes you made, with each half's win rate.
- **Bankroll rule**: how many buy-ins (100 big blinds) your bankroll is at each stake you play,
  against the number you want behind you (30 by default).

Logged sessions, tags, notes and the bankroll are kept in your browser (localStorage). **Save a
backup** downloads them as JSON, which **Import a backup** merges back in (on another browser
too), and **Spreadsheet (CSV)** saves every session shown. **Your risk of ruin and the roll to
move up** opens the Variance tab.

## Variance

The **Variance** tab shows how far your real win rate can swing, and what bankroll it needs. It
starts from your numbers in the Bankroll tab: your win rate (or the one without all-in luck), its
standard deviation from your sessions, the hands it's measured over, your bankroll, the stake you
play most and your hands an hour. Change any of them, or set your own; **Back to your numbers**
undoes it.

- **Risk of ruin**: the chance of ever losing the bankroll, exp(−2 × win rate × bankroll ÷
  standard deviation²) with both in bb per 100 hands. With **Allow for how sure the win rate
  is** (on by default), it's averaged over the win rates your sample could really be: 3bb per
  100 over 20,000 hands could be anywhere from −9 to +15, and any chance you're not a winner is
  a chance of going broke.
- **A simulation** of 1,000 runs of 10,000 to a million hands: the chance of going broke within
  them, the chance of being down at the end, the worst downswing (in a typical run and in 1 run
  in 20) and the longest stretch without a new high, in hands and hours. The chart shows the
  middle half and 90% of the runs, the typical run, the expected line, 20 single runs and where
  you'd be broke, in buy-ins (100bb). **Run again** deals new runs.
- **How sure your win rate is**: the range the true win rate is in 95% of the time, and how
  many hands it takes to tell it from breaking even.
- **Bankroll for your stake**: the buy-ins for a 10%, 5%, 1% and 0.1% risk of ruin.
- **Moving up**: the bankroll the next stake needs for a 5% and a 1% risk of ruin at the win
  rate you expect there (three quarters of yours to start with, since games get tougher), how
  much more that is and how many hands at today's stake win it, and your risk of ruin if you
  moved up today.

Results are modeled as a random walk with your win rate and standard deviation, the usual model
for cash games. It leaves out tilt, game changes and moving down after losses, so real swings
are, if anything, wilder.

## Opponents

The **Opponents** tab profiles every player in the hands you import in the Hands tab (only the
hands you were dealt into, so the stats are from your tables).

- **The list**: each player's hands with you, VPIP, PFR, 3-bet, fold to c-bet, aggression
  factor and WTSD, the player type their stats match, and your result in the hands you both
  played. Sort by any column, find a player by name, and pick how many hands a player needs to
  show up.
- **The profile**: their style (tight or loose, passive or aggressive), the player type they
  play like (calling station, nit, maniac, gives up on the turn, rarely bluffs the river: the
  same types as [Player types](#player-types)), their result and yours against them.
- **What to do against them**: every stat that's outside what a solid winning regular shows,
  biggest miss first, with what to do about it ("Folds to flop c-bets too often: c-bet most of
  your range, small"). Reads on few chances are marked as early.
- **Stats**: preflop (VPIP, PFR, 3-bet, fold to 3-bet, steal, big blind folds to steals, limp,
  opens by seat) and after the flop (c-bet, fold to c-bet, turn barrel, fold to a turn barrel,
  check-raise, river bet, fold to a river bet, WTSD, W$SD, AF), each with how many chances it
  rests on and the range a regular shows.
- **Practice**: drill the hands you played against them, or drill against their player type in
  the Drill (on the solve on the local server, scored against the best exploit).
- **Notes**: a note on each player and a player type of your own, saved in your browser.

## Range vs range

The Ranges tab compares two ranges on any board, without a solve. Pick a pot: a presolved spot,
a heads-up line of a preflop chart (BTN open BB call, BTN open BB 3-bet BTN call, CO open BTN
call and more, in every chart), or type two ranges in solver syntax. Then type a board, deal a
random flop, or add a turn and river. It shows:

- **Equity**: each range's share of the pot at showdown, exact over every runout, with card
  removal (a combo counts as often as it can be dealt against the other range).
- **Equity distribution**: each range's hands from best to worst against the other range, and
  how much of each range has 80% or more, 60 to 80%, and so on. The side with more hands over
  80% has the **nut advantage**.
- **Hand types**: two pair or better, overpairs, top pair, weaker pairs, draws and air, with
  each type's share of the range and its equity.
- **Turn or river cards**: the first range's equity on every card that can come next, and the
  ranks that help each side most. Click a card to deal it.
- **Equity by hand**: both ranges on the 13x13 grid, colored by equity. Click a hand for its
  combos.
- **Flop textures**: how the two ranges do on monotone, paired, ace-high, broadway, connected
  and dry flops, over 150 random flops (each with 40 random runouts, so about 10 seconds and
  within about a point).

When the pot comes from a spot or a chart, **Solve this board in the Postflop solver** opens it
there with the ranges, the pot, the stacks and the rake.

## Review coach

The coach explains a decision in plain language: in the Drill under each result, and in the
Hands tab inside each of your decisions. It reads the same solution the decision was graded
with (the library's flop solves, your solve on pt-server, a Preflop solver chart or the solve of
an imported hand), so its numbers are the solver's, and it grades your play the way the Drill
does.

After the flop it covers:

- **Board**: the texture (dry to very wet, high or low, flush and straight draws, pairs), and on
  the turn and river what the new card does and how it moves your range's equity, against the
  average card that could have come.
- **Ranges**: whose range has the equity edge, who has more of the strongest hands (two pair or
  better: the nut advantage), and where the two ranges differ most.
- **Your hand**: what you have, its equity against the other range, where it sits in your range,
  and whether the solver plays your other hands of that type the same way.
- **Why**: the reason for the solver's play with your hand: a value bet, a thin value bet or a
  bluff (the folds a bluff needs to break even against the folds it gets, and your equity when
  called), checking to trap, to keep the pot small or to give up, calling on the price, folding
  or raising. When the solver mixes two plays that are worth the same it says so, and when your
  play is a mistake it says what your play does worse.
- **Sizing**, or **Price** when you face a bet: how your range bets, what each size is made of
  (polarized or merged) and why the size fits; facing a bet, the pot odds, the minimum defense
  and what the bets are made of.
- **Blockers**: how your cards change how often the other player folds to your bet, or how much
  of their range is strong.
- **EV**: what each option is worth with your hand, and what your play gave up.
- **Caution**: on lines a solve rarely reaches, the strategy can be rough, so hands there lose
  part of the pot against their own best play. When that's more than 5% of the pot, the coach
  says so and suggests trusting the EVs or solving longer.

Preflop it covers the spot (the raise you face and the share of hands it's made with, the price
and your position after the flop), where your hand sits in your seat's range, its equity against
the raiser's range and how often it's dominated, each action's EV against folding, how often a
raise makes everyone fold, blockers and rake.

In the Hands tab, a replay opens with the **coach's take**: how many of your decisions match the
solver, and the costliest mistake with its reason. Each street describes the board, and each
action of the other player says what it shows about their hand ("BTN makes this 66% bet 40% of
the time here, mostly with ace high and air (38%), top pairs (27%) and weaker pairs (19%)"). The
coach's facts are saved with a hand's analysis, so a hand analyzed before the coach gets a
shorter explanation until you **Solve again**. In the Drill's **Your hands** source, your own
cards use those saved facts; another hand dealt in the same spot asks the hand's solve on
pt-server while it's still the one loaded, and otherwise gets a shorter explanation from the
strategy saved with the analysis (no folds or equity when called).

## Node locking

Node locking answers "what if my opponent doesn't play GTO here?". You fix how one player plays
at a decision, solve again, and the solver finds the best way to exploit it. Use it to turn
reads on real players (overfolds to river bets, never raises the turn, always c-bets) into a
strategy.

1. Solve a spot in the Postflop solver tab and click through to the decision, e.g. BB facing a river bet.
2. Click **Lock BB's play here** and set how often BB takes each action, e.g. fold 70%. You
   pick which hands switch first: the ones that lose the least EV doing so (the default),
   the weakest, or the strongest. You can also **paint** hands in the grid to fix them to one
   action, e.g. "always calls with top pair"; the frequencies are then met with the rest of the
   range. The grid previews the locked strategy as you go.
3. On the turn or river, tick **On every river card** to lock the same decision on every card
   that can come, not just the one shown ("BB overfolds rivers" rather than "BB overfolds the
   2d river").
4. **Keep BB's earlier decisions on this line as they are now** is on by default. A real player doesn't
   change their flop and turn play to make up for a river leak, but a solver would, which
   would also change which hands get to the locked spot. Turn it off to let the solver adjust
   them.
5. Save the lock, add more if you like, and click **Solve with this lock**.

The solve with locks is kept next to the GTO solve, so you can switch between **Exploit** and
**GTO** at any node. The locks panel shows how much EV each player gains or loses over the whole
hand, every action shows its frequency in the other solution, and the hand detail adds the
other solution's row for the hovered hand class. Locks belong to the spot and board they were
made on: solving a different spot clears them, and they're kept in the server's memory, so
restarting pt-server clears them too. Both solutions have to fit under `--max-memory-gb`.

## Player types

Locking decisions one at a time is slow when what you know is how a kind of player plays
everywhere. A **player type** locks every decision of one player at once:

| Type | Plays like this |
| --- | --- |
| Calling station | Calls far too often, rarely raises, and bets less, almost never as a bluff. |
| Nit | Folds too often to bets and raises, and bets and raises only with strong hands. |
| Maniac | Bets and raises far too often, mostly as bluffs, and rarely folds. |
| Gives up on the turn | Calls flop bets too often, then folds too much when you keep betting the turn and river. |
| Rarely bluffs the river | Plays like GTO until the river, where their bets and raises are almost always value. |

1. Solve the spot in the Postflop solver tab (the type starts from that GTO solve).
2. In the Locks panel, pick the **Player type**, who plays it, and its **Strength**: **Mild**,
   **Typical** or **Extreme**. **How they play compared with GTO** shows the type as a table.
3. Click **Solve against a calling station** (or whichever type). The type is set up at every
   decision first, with its own progress bar, then the other player is solved to exploit it.
4. Switch between **Exploit** and **GTO** at any node like with locks, or click **Drill against
   a calling station** to play hands against it in the Drill.

How a type is built. A type says how often the player folds, checks or calls, and bets or
raises compared with GTO, for each street and for what they face: nothing to call, a bet or a
raise. The calling station, for example, folds 0.3 times as often as GTO facing a turn bet. At
each of the player's decisions, from the flop down, pt-server takes the GTO strategy, scales
each kind of action by its weight, scales the frequencies back to 100%, and then moves hands
between actions until the range plays those frequencies. The strongest hands (by equity) are
the first to call, bet or raise more and the weakest the first to fold or check more, except
that a type that bluffs too much (the maniac) makes its extra bets and raises with its weakest
hands. Each decision starts from the range the player really brings there after playing the
type on the earlier streets. Strength raises every weight to a power, so Mild is about half as
far from GTO as Typical and Extreme about 1.6 times as far.

A type works together with your own locks: a lock you saved on one of the type's decisions
wins over the type there (the type still plays the earlier decisions on that line), and you
can lock the other player too. Locks, the type and the GTO solve all belong to the same spot
and board.

Limits:

- An action GTO never takes at a decision stays at 0%. A calling station can only call more
  where GTO calls at all.
- The GTO solve has to stay in memory to build from, and the type's locks take memory too,
  about half the solve's size again. The GTO solve, the exploit solve and the locks all have
  to fit under `--max-memory-gb`: on the BTN vs BB single-raised pot on Ks7d2c that's 2.1 GB
  plus 3.0 GB.
- Setting the type up walks the whole tree once: about a second on the BB vs BTN 3-bet pot and
  about 40 seconds on that single-raised pot. The exploit solve after it is quick (about 25
  seconds there), since only one player is still free.
- Hand strength is equity against the other player's starting range on the current board, not
  against their range on the line, so it's a ranking of raw strength, draws included.

## Simple strategies

A solver mixes most hands between several sizes, which you can't copy at the table. The
simplifier finds a strategy you can actually play and tells you what it costs:

- **One bet size, by hand type**: drop the other sizes and give each hand type one rule.
- **Every size, by hand type**: the same rules, keeping every size the solver uses.
- **One action with every hand**: e.g. a range bet, when that's nearly as good.

Hand types are two pair or better, overpairs, top pair with a good kicker (one of the three best
kickers not on the board) or a weak one, second pair, weak pairs, strong draws (flush draws and
open-enders), weak draws (gutshots and backdoor flush draws), ace high and air. A hand type gets
the action the solver takes most with it. If that leaves the range's frequencies more than 5
points off the solver's, the hand types that help most get a closer rule: a split on something
you can see at a glance ("bet with a backdoor flush draw, otherwise check") or a mix in quarters
("bet half the time"). The **Rules** option picks fewer or more of those. Hands that the solver
bets in a size you dropped bet the kept size instead, or check if that's worth more to them.

**Simple tab.** In Study and the Postflop solver, the Simple tab above the grid shows each
simple strategy with the EV it gives up, and recommends the simplest one within 1% of the pot
(0.5% and 2% are options). The grid colors every hand by its rule, hovering a cell shows each
combo's hand type, the solver's play and the rule's, and the hand type table shows how the
solver plays each type, the rule, and what it costs. **Copy rules** copies them as text.

**Simplify tab.** Pick a spot and a decision (e.g. BTN's c-bet after BB checks) to get one set
of rules for every solved flop, and one per board texture: monotone, paired, ace high, two or
more broadways, connected, king to jack high and dry, ten high or lower and dry. Each texture's
rules are made from the solver's play on all its flops, and scored on each one: the card shows
the average and the worst flop, and **Each flop** opens any of them in Study.

**What "gives up" means.** The solver exports every hand's EV for every action, so the loss is
what each hand gets with the rule against what it gets with the solver's mix, weighted by how
often it gets there, as a share of the pot. That holds the other player's strategy fixed. A
player who adjusts to your simple strategy can take back more, so treat it as a lower bound;
a note appears when a rule moves your range's frequencies 20 points or more, or puts 10% or
more of the range in a size the solver hardly uses. A solve that isn't fully converged can make
a simple rule look as good as the solver or slightly better: below the solve's own precision
the numbers say "within the solve's precision", and decisions the solver rarely reaches get a
warning that their numbers are rough.

**Check it against an opponent who adjusts.** In the Postflop solver, **Lock this simple
strategy** on the Simple tab saves a lock (see [Node locking](#node-locking)) with every combo
on its rule. Click **Solve with this lock**, and the Locks panel shows each player's EV for the
whole hand, GTO against the solve where the other player adjusts to your rules.

## Preflop solver

The **Preflop solver** tab shows a whole 6-max preflop solution: for every seat and every line
(opens, 3-bets, squeezes, 4-bets, all-ins, cold calls), how each of the 169 hand classes plays
and what each action is worth. Pick a chart under **Solution**, then click actions to play the
hand out. The seat strip shows who's still in (click a seat to see its range at that point),
**Jump to** goes straight to every open, every answer to an open and every answer to a 3-bet,
and the **EV** tab colors the grid by each hand's EV instead of its strategy. When the hand
reaches a flop you get every player's range, and a heads-up pot that isn't all-in has
**Open in postflop Solver**, which fills in the Postflop solver's ranges, pot, stacks and rake
(and bet sizes from the matching bundled spot) so you only pick a board. A three-way pot has
**Open in Multiway solver** instead, which does the same in the Multiway solver.

Under each chart, **Compared with published charts** shows how often each seat plays on (calls
or raises) in the spots where most of the money changes hands: the CO, BTN and SB opens, the BB
and SB against a BTN open, the BB against an SB open, and the BTN and SB against a 3-bet. Each
sits next to the range published solver charts give for raked 100bb games, marked within,
tighter or looser; click one to open it. A raked chart also gets a **No rake** column, from
the bundled chart with the same settings and no rake, showing what the rake changes in each
spot. The straddle and ante charts are compared with the 100bb chart instead (**Compared
without the straddle**, **without the antes**), since the published numbers are for games
with neither. The published numbers and their sources are in
`web/data/preflop/reference.json`, and `python3 scripts/calibration/preflop_check.py
web/data/preflop/100bb-rake.json` prints the same comparison for any chart.

The bundled charts in `web/data/preflop/` all use 2.5bb opens (3bb from the SB, which raises
or folds), 3-bets to 3x the open in position and 4x out of position (plus one open per caller
when squeezing), 4-bets to 2.2x in position and 2.5x out, and all-in as an option from the
4-bet on:

| Chart | Stacks | Rake |
| --- | --- | --- |
| 100bb, no rake | 100bb | none |
| 100bb, rake | 100bb | 5%, capped at 3bb |
| 50bb, rake | 50bb | 5%, capped at 3bb |
| 200bb, rake | 200bb | 5%, capped at 3bb |
| 100bb, UTG straddle | 100bb | none; 2bb straddle, 5bb opens (SB 6bb) |
| 100bb, big blind ante | 100bb | none; 1bb big blind ante |

To solve other settings, run pt-server and use **New solve** in the tab (its **Rake** picker has
the same presets as the Postflop solver's), or the command line:

```sh
cd solver
cargo run --release --bin pt-preflop -- --set stack_bb=60 --set rake.rate=0.05 --set rake.cap_bb=3 \
  --out ../web/data/preflop/60bb.json --summary
```

`--set` changes any setting below (`rake.rate` style for nested ones) and `--config file.json`
reads several at once. `--summary` prints every seat's opening range and the answers to it;
add the file to `web/data/preflop/index.json` to list it in the tab. `--iters` and `--target`
(in mbb per hand) say when to stop. The first run builds the all-in equity tables (heads-up and
three-way, about 30 seconds on 4 cores) and caches them in `solver/cache/`; after that a 100bb
solve takes under a minute.

| Setting | Default | Meaning |
| --- | --- | --- |
| `stack_bb` | 100 | everyone's stack, in bb (5 to 400) |
| `open_bb`, `sb_open_bb` | 2.5, 3 | the open size, and from the SB |
| `sb_limp`, `iso_bb` | false, 3.5 | whether the SB may limp, and the BB's raise over a limp |
| `threebet_ip`, `threebet_oop` | 3, 4 | 3-bet size as a multiple of the open, in and out of position |
| `squeeze_per_caller` | 1 | opens added to a 3-bet for each caller |
| `fourbet_ip`, `fourbet_oop`, `fivebet` | 2.2, 2.5, 2.2 | later raises, as a multiple of the raise before |
| `allin_from` | 3 | the raise from which all-in is always an option: 1 the open, 2 the 3-bet, 3 the 4-bet, 4 the 5-bet |
| `allin_spr` | 1 | a raise that would leave less than this stack-to-pot ratio behind is an all-in instead |
| `cold_call_3bet` | false | whether a player who hasn't put money in yet may call a 3-bet |
| `max_flop_players` | 3 | how many players may see a flop (2 or 3) |
| `rake` | none | e.g. `{"rate": 0.05, "cap_bb": 3}`, taken from pots that see a flop |
| `postflop` | `calibrated` | how pots that see a flop are shared (below), or `equity` for raw all-in equity |
| `start_seat` | `UTG` | the first seat to act; the seats before it fold, so `SB` solves blind against blind |
| `straddle_bb` | 0 | a straddle posted by UTG (2 or more, below the stack); needs `start_seat` `UTG` |
| `ante_bb`, `bb_ante_bb` | 0, 0 | an ante from every seat dealt in, and a big blind ante from the BB |

### Straddles and antes

A **straddle** is a blind UTG posts before the cards, usually 2bb. It makes UTG the last to act
before the flop, like a big blind, and HJ the first, and
every open has to be bigger: the bundled straddle chart opens to 5bb (6bb from the SB), which
is the same 2.5 times the biggest blind as a normal 2.5bb open. Open sizes stay in bb, so set
`open_bb` and `sb_open_bb` with `straddle_bb`. Ranges tighten across the board, the blinds
most: they're now out of position with the straddle still to act behind them.

**Antes** are dead money in the pot: they count toward the pot but not toward anyone's bet, so
a 1bb big blind ante makes the pot 2.5bb before anyone acts and stealing it pays more. Stacks
are counted after the antes (a 100bb chart has 100bb behind for everyone, the big blind ante
included). The bundled chart has a 1bb big blind ante, the usual live and online format; set
`ante_bb` for an ante from every seat instead. With either, the opens and the defense against
them widen a lot (the BTN opens about half its hands, against 40% without).

Both work everywhere a chart does: the Preflop solver, the Drill, Play, the review coach, and
graded hand histories, which pick the straddle chart for a hand with a UTG straddle and the ante
chart for a hand with antes (with a note when the hand's antes or straddle differ from the
chart's). The postflop model wasn't fit on straddled or anted pots, so these charts lean on it a
little further than the others. The library has no spots for them yet: `python3
scripts/make_spots.py --chart web/data/preflop/100bb-straddle.json` writes their spots (ids end
in `_straddle` or `_ante`) for the library build to solve, and until then Play runs those pots
out to showdown.

### How it works

- **Tree.** Every player can fold, call or make one raise of the set size at each level, plus
  all-in where it's allowed. Only the SB can limp. At 100bb that's about 2,700 decisions.
- **Solving.** Discounted CFR updates all 169 hand classes of a seat at once, on every core.
  Exploitability, how much the seats would win on average by best-responding to the solution,
  is computed exactly; the bundled charts are at about 0.1 mbb (a ten-thousandth of a bb) per
  hand.
- **Cards.** Your hand removes cards from every other player's range. Between two other
  players hands are treated as independent, except in three-way all-ins, which use exact
  three-way equity.
- **After the flop.** A preflop solver can't play the flop, so a hand's share of the pot when
  it sees one comes from a model fit to this repo's own postflop solves. Per matchup, with
  `x = equity - 1/2`:

  ```text
  share = 1/2 + alpha * x + cubic * x^3 ± position ± initiative + play(you) - play(opponent)
  ```

  Close matchups end up nearer to even than their equity, hands that dominate win more than
  theirs, the player in position gets about 5% of the pot from the one out of position, the
  preflop raiser gets a little more (much more in 3-bet pots), and pairs and suited hands play
  better than offsuit ones. The model is fit separately for single-raised and 3-bet pots and
  slides toward raw equity as the stack-to-pot ratio gets smaller; three-way pots use
  three-way equity with two thirds of the position and playability terms. The numbers are in
  `solver/src/preflop/model.rs`, fit to eleven spots solved on 9 to 18 flops each: six with
  hand-written ranges in `scripts/calibration/` (three of them the library's spots before it
  took its ranges from the chart), and five blind and
  button pots whose ranges both come from the bundled 100bb chart (`*_chart.json`: the BTN and
  SB opening against the BB, and 3-bet pots BB against BTN, SB against BTN and BB against SB),
  so the model is fit where the chart's own ranges meet. To refit it, solve the spots with
  `scripts/calibration/run.sh DIR`, run `python3 scripts/fit_realization.py --extract DIR`
  (spots without solves in `DIR` keep their saved data), copy the new numbers into `model.rs`,
  rebuild and re-solve the charts. `preflop_check.py CHART --spots scripts/calibration` writes
  the chart-based spots again from a new chart.

## Multiway solver

The **Multiway solver** tab solves pots with three players from the flop, turn or river, on
your own machine, and lets you browse the whole tree like the Postflop solver: the 13×13 grid
of the player to act (strategy, EV or equity per hand, every combo on hover), a strip with
each player's stack, chips in, range EV and equity at that point, and a report of the next
player's strategy and everyone's equity on every turn or river card.

1. Pick a preset under **Start from** (CO opens and BTN and BB call, BTN opens and the blinds
   call, UTG opens and BTN and BB call, or a limped pot), or open a three-way pot from the
   Preflop solver. Players are listed in the order they act after the flop.
2. Set the board, pot, stacks, rake (a preset, as in the Postflop solver) and bet sizes. Each
   player has their own bet sizes per street; an empty box means that player only checks there
   (no leads). Raises are shared, and **Raises per street** caps them. The line under the
   sizes shows how big the tree is and how much memory it needs, as you type.
3. Press **Solve**. The progress line shows the accuracy (exploitability, % of the pot) as it
   drops; **Stop** keeps the strategy so far. When it's done, click actions to walk the tree.

Three-way trees are big, so the presets keep them lean: on the flop only the preflop raiser
bets (one 33% size) and the others can call, raise 3x or fold (in the limped pot everyone can
bet 50% and nobody raises); on the turn and river everyone can bet one size and there are no
raises. The presets need 3 to 5.3 GB of memory. On 4 cores the CO preset on Ks7d2c (2 million
nodes, 3.8 GB) takes about 7 seconds per iteration and gets to 1.8% of the pot after 40
iterations (5 minutes) and 0.74% after 60 (7 minutes); the limped pot, with wider ranges,
takes about 10 seconds per iteration. A turn spot solves in a few seconds at most and a river
spot in well under one. Every option multiplies the tree: on that preset, a second flop size
for the raiser makes it about 1.9 times bigger, letting everyone bet the flop about 2.6 times,
and raises on the turn and river about 4 times. A tree over `--max-memory-gb` is refused, and
when a solve doesn't fit next to the last heads-up solve (or the other way round), the older
one is dropped to make room.

From the command line, `pt-multiway` solves one spot and prints its size, progress and each
player's EV:

```sh
cd solver
cargo run --release --bin pt-multiway -- --spot ../web/data/multiway/presets.json \
  --preset co_btn_bb_srp --board Ks7d2c --accuracy 1
```

`--spot` takes one spot or a file of them (then `--preset` picks one by id), `--count` only
prints the tree size and memory, and `--iters`, `--accuracy`, `--check-every` and
`--threads` work as in the other tools. A spot has the shape of the presets in
`web/data/multiway/presets.json`: `players` and `ranges` in postflop order, `pot_bb`,
`stack_bb`, `bets` per street (`bet`, one string per player, and `raise`), `max_raises` and
`rake`.

### How it works

- **Solving.** Discounted CFR with the same discounts as postflop-solver, alternating between
  the three players, on every core. Accuracy is the average over the players of what each
  would gain by best-responding to the others, as a % of the starting pot. Three-player games
  have no guarantee of converging to an equilibrium, but poker trees do in practice: the
  exploitability falls steadily to well under 1% of the pot.
- **Cards.** Every player's hand removes cards from the other two ranges, and the two
  opponents' hands from each other's, exactly: each hand's sums over pairs of opponent hands
  use inclusion-exclusion over the cards they share, and a sweep through the hands in order of
  strength splits the pot on ties (three-way ties included). A player who folds still holds
  their cards. The terminal values match a brute-force check, and with two players a solve
  comes to the same values as postflop-solver (both are tested).
- **Speed.** When an opponent's strategy never takes an action with any hand, nothing after it
  matters to the others and it's skipped; the card loops run 8 values at a time on CPUs with
  AVX2.
- **Limits.** Everyone starts with the same stack (no side pots), rake is taken from the pot
  minus any uncalled bet, there is no node locking or drilling of multiway solves yet, and
  turn and river cards that are the same up to suits are solved separately (no suit
  isomorphism), so two-tone and monotone flops cost the same as rainbow ones.

## The solution library

The library is every heads-up pot at a 6-max table that the 100bb preflop chart reaches the
flop with: 15 single-raised pots, 15 3-bet pots and 18 4-bet pots, 92% of all flops. Each is
solved on as many flops as the time spent building it allowed, the spots that matter most getting
the most. `web/data/library/index.json` lists the spots and their solved flops; the Study tab
shows how many each one has.

The library has two homes. `web/data/library/` in this branch is the copy the app ships with.
The `library-data` branch is where GitHub's runners grow it (`.github/workflows/library.yml`).
The app reads both and uses, for each spot, whichever copy has more flops solved, fetching
`library-data` files from `raw.githubusercontent.com` as you open them. Offline, the local copy
works on its own.

- **Spots** (`spots/*.json`, written by `scripts/make_spots.py --min-share 0.0005`): who raised
  and who called, the pot, the stacks and both ranges, taken from the 100bb no-rake preflop chart
  (`web/data/preflop/100bb.json`), with how often each pot comes up and its stack-to-pot ratio.
  Bet sizes follow the ratio: 33% and 75% of the pot on the flop in single-raised pots, 33% and
  66% in 3-bet pots, for the preflop raiser and for the player in position, raises to 3x, one
  size on the turn (66%) and the river (75%) with no raises there. 4-bet pots, with about two
  pots behind, bet 33% on the flop with all-in as the only raise, 50% on the turn and all-in on
  the river. Pots deeper than 20 times the pot (stacks over about 150bb) add a 150% overbet on
  the turn and river. The preflop caller out of position checks the flop to the raiser: leading
  is rare in solver play, and leaving it out halves the tree.
- **Flops.** Of the 22,100 flops, 1,755 are different up to suits (Ks7d2c plays exactly like
  Kh7c2s), so each is solved once and any flop you type is read from it with the suits renamed.
  `flops/library.txt` (from `scripts/flops.py`) puts all 1,755 in the order to solve them: each
  one is the flop that brings the rest closest to a solved flop, judged by pairing, suits, high
  card, connectedness and the lower cards. So whatever a spot has solved is a good spread of
  textures, and a flop that isn't solved is shown through the closest one that is.
- **Turn reports.** Every flop line that reaches the turn has a report of every turn card: how
  the first player on the turn plays it with their whole range, and both ranges' equity and EV.
- **Files.** Each solve is packed into `web/data/library/<spot>/<flop>.bin` (about 25 KB for a
  single-raised pot, see `scripts/libformat.py`): every flop decision with each combo's
  strategy, EV and equity, and the turn reports. `web/data/library/<spot>/reports.json` has
  the summaries the Reports tab compares.

### Build or grow it

You need Rust (https://rustup.rs) and Python 3 with NumPy.

```sh
cd solver && cargo build --release && cd ..
python3 scripts/build_library.py --hours 8      # solve what's worth the most for 8 hours
python3 scripts/build_library.py --solves 200   # or for the next 200 solves
python3 scripts/build_library.py --status       # how many flops each spot has
python3 scripts/build_library.py --spots btn_vs_bb_srp --flops 100   # one spot, its first 100 flops
```

Every spot first gets 25 flops, one spot at a time, most common spots first. After that the next
solve is the one worth the most per second: how often the spot comes up, times its pot, times
what its next flop adds (how much it improves the spread of textures, plus the chance that a
hand's flop is exactly that one), over how long that spot takes to solve. Stop it whenever
you like: what's solved stays, and the next run carries on. Each solve takes 10 seconds to two
minutes on 4 cores to 0.5% of the pot. The full solves are also kept in `solver/cache/library/`
(not in git), so `--repack` can pack them again after a change to the file format.

### Grow it on GitHub's runners

Edit `.github/library-run.json` (which spots, how many flops each, how many machines, how long)
and push it to the `library-build` branch. `.github/workflows/library.yml` builds pt-solver,
splits the spots across up to that many runners (`scripts/plan_shards.py`, one spot never on two
machines), solves them with `build_library.py --no-index`, pushes each machine's files to the
`library-data` branch (`scripts/push_library.sh` retries when another machine pushed first) and
then rewrites the index and reports there. Standard runners are free in public repositories:
4 cores and 16 GB each, up to 6 hours a job.

### Add your own spot

`python3 scripts/make_spots.py` writes the spots from a chart: `--chart` picks another one
(e.g. `web/data/preflop/100bb-rake.json` with `--suffix _rake` for a raked library),
`--min-share` how common a pot has to be, and `--dry-run` lists them without writing. Or copy a
file in `spots/` and change it:

- `ranges.oop` / `ranges.ip`: preflop ranges in solver syntax, e.g. `22+,A2s+,KQo,QJs:0.5`
  (`:0.5` means half the combos).
- `pot_bb`, `stack_bb`: pot and effective stack at the start of the flop.
- `bets`: sizes per street and player, as `%` of pot, `e` (geometric), `a` (all-in),
  and raise sizes like `3x`. An empty string means no bets (or no raises) on that street.
  Every extra size makes the tree, and the solve time, much bigger.
- `rake.rate` / `rake.cap_bb` (optional): e.g. `{"rate": 0.05, "cap_bb": 3}`.
- `share` (optional): how often the spot comes up, which the build script uses to share out
  its time.

Then run the build script with `--spots <your id>`.

## Accuracy and limits

- The library targets 0.5% of the pot exploitability. Lower `--accuracy` for tighter
  solutions at the cost of time.
- The trees are simplified (two flop sizes, one turn and river size, no turn or river raises,
  no flop leads from the preflop caller) so they solve on a laptop. Treat the output as a solid
  baseline, not the final word in every spot.
- A flop that isn't solved is shown through the closest solved flop: close in texture, but not
  the same flop. **Solve it exactly** sends it to the Postflop solver.
- The library stores every flop decision and a report of every turn card. Turns and rivers hand
  by hand are solved when you open them, from the ranges the flop line leaves (rounded to 1/255
  per action in the library files), so they can differ slightly from a full solve of the flop.
- The library's ranges come from the preflop solver's 100bb chart without rake, so they share
  its limits (below).
- The Preflop solver's charts are only as good as its postflop model: it values each hand from
  a fit to postflop solves instead of playing the flop out, so expect them to differ from
  full-game solvers by a few percent of hands at the edges of ranges. At 100bb without rake
  it opens 16% of hands UTG, 20% HJ, 26% CO, 40% BTN and 42% SB, and the BB defends 55%
  against a BTN open (40% calls, 15% 3-bets), both within published ranges.
- With rake the model carries a correction fit to published raked charts, not to postflop
  solves. Charged the full expected rake (the rate times the pot the flop pot is expected to
  grow to, capped), the model played much tighter than published raked 100bb charts in the
  blind and button spots: the BB defended 42% against a BTN open (published: 52% to 58%), the
  BTN continued 35% against an SB 3-bet (45% to 50%) and opened 39% (40% to 50%), even though
  raked postflop solves of those pots take about the rake the model charges. So at 5% rake it
  charges half the expected rake, values position at 0.030 of the pot in single-raised pots
  (0.052 without rake) and 0.075 in 3-bet pots (0.058), and gives the 3-bet pot's raiser no
  initiative edge (0.041 without rake); below 5% the correction shrinks in proportion to the
  rate, and without rake there is none. Those numbers are the best fit to the bands in
  `web/data/preflop/reference.json` over a grid of solves, so the raked charts agreeing with
  them is by design: at 100bb the BTN opens 40%, the BB defends 58% against a BTN open and 62%
  against an SB open, the SB plays 20% against a BTN open, and the BTN continues 43% against a
  BB 3-bet, all within the bands; the BTN still continues only 44% against an SB 3-bet (45% to
  50%). The splits inside those totals were not part of the fit and are rougher: the SB flats
  9% of hands against a BTN open where published charts 3-bet or fold, and the BB 3-bets 22%
  against an SB open (published: 13% to 16%). The 50bb and 200bb raked charts use the same
  correction; the bands are for 100bb, so they are only a rough check there. The correction
  is `RAKE_IMPACT`, `RAKED_POSITION` and `RAKED_INITIATIVE` in `solver/src/preflop/model.rs`,
  and the Preflop solver tab shows the comparison for every chart.
- The preflop tree leaves out some lines: one raise size per level, limps only from the SB,
  and at most three players see a flop.

## Solver API

`pt-server` exposes a small JSON API the two solver tabs use; you can script against it too.

| Request | Body | Returns |
| --- | --- | --- |
| `POST /api/solve` | `{spot, board, accuracy, max_iters, locks}`; `spot` has the same shape as `spots/*.json`; `locks: true` applies the saved locks | starts a solve (replacing any current one) |
| `GET /api/status` | | state, iteration, exploitability, time, memory, the finished solutions, the saved locks and the player type; while a type is set up before a solve, `phase` is `"profile"` and `phase_progress` goes from 0 to 1 |
| `POST /api/stop` | | stops early and keeps the current strategy |
| `POST /api/node` | `{history, solution}` | the node after `history`: a decision (strategy, EV and equity per combo, and the same decision in the other solution), a chance node (a summary for every card that can come), or terminal |
| `POST /api/subgame` | `{spot, board, accuracy, max_iters, profile}`; a board of 4 or 5 cards; `profile` (optional) is `{player, profile}` as `/api/profile` | solves a turn or river spot while the request waits (the Study tab sends the ranges a library flop line leaves, combo by combo) and returns its `key`; the last 8 are kept. With a `profile`, that player plays the type and the solve is the best play against it, with GTO kept beside it (`compare` on its nodes), as the Play tab uses |
| `POST /api/subgame/node` | `{key, history}` | a node of that solve, like `/api/node` |
| `POST /api/coach` | `{history, solution}` | what the review coach needs at the decision after `history`: the decision as `/api/node` gives it, the other player's range there with each hand's equity (`other`), and how they answer each action (`answers`): their strategy per combo, each of your hands' equity against the ones that call, and `unsettled`, how much their hands lose on average against their own best play, as a share of the pot |
| `POST /api/lock/preview` | `{history, solution, targets, hands, order}` | the strategy per combo a lock would set, and the frequencies before and after |
| `POST /api/locks/add` | `{history, solution, targets, hands, order, wild, keep_path, label}` | saves a lock (replacing one on the same decision) and returns all locks |
| `POST /api/locks/remove` | `{id}` | removes a lock |
| `POST /api/locks/clear` | | removes every lock and the player type |
| `POST /api/profile` | `{player, profile}`; `player` is `"oop"` or `"ip"` | sets the player type the next solve with locks uses (needs the GTO solve of the spot) and returns all locks |
| `POST /api/profile/clear` | | removes the player type |
| `POST /api/preflop/solve` | `{config, max_iters, target_mbb}`; `config` takes the settings in [Preflop solver](#preflop-solver) | starts a preflop solve (replacing any current one) |
| `GET /api/preflop/status` | | state (`tables` while building the equity tables), iteration, exploitability and its history, time |
| `POST /api/preflop/stop` | | stops early and keeps the current strategy |
| `GET /api/preflop/solution` | | the last preflop solve, in the same format as `web/data/preflop/*.json` |
| `POST /api/multiway/preview` | `{spot, board}`; `spot` has the shape of the presets in `web/data/multiway/presets.json` | the tree's size, hands per player and memory |
| `POST /api/multiway/solve` | `{spot, board, accuracy, max_iters}` | starts a multiway solve (replacing any current one) |
| `GET /api/multiway/status` | | state, iteration, exploitability and its history, time, memory, and each player's EV once solved |
| `POST /api/multiway/stop` | | stops early and keeps the current strategy |
| `POST /api/multiway/node` | `{history}` | the node after `history`: a decision (strategy, EV and equity per combo of the player to act, and every player's stack, chips in, range EV and equity), a chance node (the next player's strategy and everyone's equity on every card), or terminal |

`history` lists action indexes at decision nodes and card ids (0 to 51, `4 * rank + suit` with
2 = 0 and clubs, diamonds, hearts, spades = 0 to 3) at chance nodes. `solution` is `"gto"` or
`"exploit"` (the last solve without or with locks); it defaults to the latest.

A lock's `targets` are the range-wide action frequencies, one per action; `order` is which
hands change first to reach them: `"ev"` (least EV lost, the default), `"weak"` or `"strong"`
(by equity). `hands` fixes hand classes or combos to a mix, e.g. `{"AKs": [0, 1], "QhJh": [1, 0]}`.
`wild` lists the steps of `history` that are cards to treat as any card, and `keep_path`
also locks the same player's earlier decisions on the line as they are.

A player type's `profile` is `{id, name, strength, rules}`. Each rule is
`{street, facing, fold, passive, aggressive, bluff}`: `street` is `"flop"`, `"turn"` or
`"river"`, `facing` is `"none"`, `"bet"` or `"raise"`, the three weights (0 to 100, 1 is GTO)
scale how often the player folds, checks or calls, and bets or raises, and `bluff: true` makes
the extra bets and raises come from the weakest hands. Situations without a rule play GTO, and
`strength` (0 to 3) raises every weight to that power. The presets are in `web/js/profiles.js`.

## Roadmap

- A raked library, and spots at other stack depths.
- Replace the raked-game correction in the preflop solver's postflop model (fit to published
  charts) with one fit to raked postflop solves, once those explain the gap.
- Aggregated turn and river reports across many flops.
- Multiway: node locking and drills on three-way solves, and suit isomorphism to make
  two-tone and monotone flops faster.

## License

The solver crate links postflop-solver, which is AGPL-3.0, so `solver/` is AGPL-3.0 as well.
That's fine for personal use; if you ever run it as a public service, the AGPL applies.
