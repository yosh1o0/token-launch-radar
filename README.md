[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/yosh1o0/token-launch-radar/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/yosh1o0/token-launch-radar/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

# Token Launch Radar

Which protocol that records no token yet is worth farming next, what would its launch
plausibly be worth, and exactly what should a farmer do?

## The model

Implied value is fitted at runtime from the snapshot itself — no hand-tuned constants per
protocol, no flat multiple of TVL:

1. **Comps fit.** Every protocol in the snapshot that already trades (market cap > 0,
   TVL >= $5M) is one observation. OLS on `log10(mcap) ~ log10(TVL)` finds how the market
   actually prices TVL; the slope comes out well under 1, so a flat multiple systematically
   overvalues the largest protocols.
2. **Category adjustment.** The median regression residual of the protocol's own category,
   shrunk toward zero by `n/(n+4)` so thin categories cannot swing the board.
3. **Momentum.** `1 + 0.35 * tanh(change_7d / 25)` — a week of TVL inflow is evidence, damped.
4. **Maturity.** `0.75 + 0.25 * min(age_days, 730) / 730` (unknown age: 0.90).
5. **Chain breadth.** `1 + 0.03 * min(chains - 1, 5)`.
6. **Tier haircut.** Protocols above the watchlist floor that the watchlist rule excluded are
   usually a parent protocol's product line; flagged and multiplied by 0.35, not hidden.

Validation is computed, not asserted: leave-one-out predictions for every traded protocol,
scored against the naive flat `0.25 x TVL` rule. The dashboard prints both error
distributions, and every row carries an uncertainty band from its category's residual spread.

## Coverage

Every protocol that records no token, is not a wrapped/staked/bridged product, not a CEX and
not a versioned pool: the whole watchlist, every clean pre-token protocol below the floor
(the early radar), and the flagged above-floor set. Each row has a category-specific farm
plan sized to the protocol, with multi-chain, hold-period and claim-safety steps.

## Run

Node 22.18 or later, standard library only:

```sh
mkdir -p out
MAKEFUN_OUTPUT_DIR=out node main.ts --input /path/to/snapshot.json
```

Writes `out/board.json`, `out/data.js`, copies `dashboard/` and `screenshots/` to `out/`,
and writes `out/dossier.json` with the vendored `vendor/makefun-board.ts`. Open
`out/dashboard/index.html` in a browser — it renders entirely offline from `data.js`.

Implied value is the model's claim about a hypothetical launch at today's record, not a
prediction that a token will launch, and not financial advice.
