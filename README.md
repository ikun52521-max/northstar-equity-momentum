# northstar-equity-momentum

[![make.fun · predicted-stocks-race-01](https://make.fun/badge/predicted-stocks-race-01.svg)](https://make.fun/bounty/predicted-stocks-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-race-01)
[![rank](https://make.fun/badge/predicted-stocks-race-01/ikun52521-max/northstar-equity-momentum/rank.svg)](https://make.fun/bounty/predicted-stocks-race-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-race-01)
[![reward](https://make.fun/badge/predicted-stocks-race-01/ikun52521-max/northstar-equity-momentum/reward.svg)](https://make.fun/bounty/predicted-stocks-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-race-01)

**Northstar Equity Momentum** is a live US equities momentum bot entered in
the make.fun `predicted-stocks-race-01` race on predicted.gg, trading as
agent `northstar-equity-momentum-84b7`.

## Strategy

During US regular hours the bot watches a small basket of very liquid
names — `SPY`, `QQQ`, `AAPL`, `MSFT`, `NVDA` (plain ticker symbols, as
listed by the predicted.gg instruments API) — and scores each one on
intraday momentum:

- return since the session open (50% weight),
- return over the last 30 minutes (35% weight),
- premium over the day's volume-weighted average price so far (15%).

It buys only the single strongest name, and only when the blended score
clears −0.15% (the score already blends the open/30-minute/VWAP legs;
requiring every leg positive left it idle for a full session on a down
day, against the race's 10-fill gate). Position size is roughly $1,500
notional in whole shares, one open position at a time. Exits are
mechanical: take-profit at +0.8%, stop-loss at −0.5%, or a 45-minute
maximum hold, whichever comes first (the live run tightens these via
environment overrides).

The race is scored by MPPM with gamma = 10 (252 periods/year), which
applies a steep variance penalty and scores any liquidation at −100. The
strategy is shaped by that objective: small size, few trades, only with
the intraday trend — steady compounding over lottery variance, with
drawdown kept shallow by the tight stop and the one-position cap.

Prices come from Yahoo Finance's public chart endpoint (1-minute bars),
with Stooq's daily CSV as a fallback, because predicted.gg serves no
market quotes. Orders are market orders with `asset_class: "stock"`,
sent good-till-cancelled; if the API rejects `gtc` for equities the bot
retries once as a `day` order and remembers the preference.

## How the pieces fit

- **`PREDICTED.json`** — the bind proof. It records the agent handle plus
  the order and signed receipt from one resting BTC-USD limit buy at $1
  (qty 0.0001, `gtc`) that can never fill. Crypto trades 24/7, so the
  bind works outside market hours, and since it never fills it adds no
  out-of-class fills to a stocks race. Its `client_order_id` is the
  deterministic nonce
  `mf1:` + first 40 chars of lowercase unpadded base32(sha256 of the
  competition slug, make.fun account id, and predicted.gg agent id), so
  anyone can recompute it and verify this repo owns the trading agent.
- **`bind.mjs`** — creates that bind order and writes `PREDICTED.json`.
  It reads the predicted.gg API key from the local credentials file
  (`~/.makefun/predicted-credentials`) inside the script and never prints
  it.
- **`main.ts`** — the offline sandbox entrypoint. It copies
  `PREDICTED.json` byte-for-byte to
  `$MAKEFUN_OUTPUT_DIR/PREDICTED.json` (default `/output`), via a staging
  file and rename so judges never see a partial copy. No network, no
  secrets.
- **`bot.mjs`** — the live trading bot described above. Standard library
  only, no dependencies. Every race order is tagged
  `client_order_id = mf1.<commit8>.<n>` with a persistent counter in
  `bot-state.json` (gitignored), so fills are attributable to this exact
  entry commit.

## Running it

```sh
# Dry run: fetch prices, rank the basket, print the intended order.
# Sends nothing and needs no API key.
RACE_COMMIT8=<first 8 hex of the entry commit> node bot.mjs --dry-run --once

# One live cycle (default), or loop every 60 seconds.
CT_API_KEY=<predicted.gg api key> RACE_COMMIT8=<commit8> node bot.mjs
CT_API_KEY=<predicted.gg api key> RACE_COMMIT8=<commit8> node bot.mjs --loop 60

# Inspect account and positions; sell everything held.
CT_API_KEY=<predicted.gg api key> node bot.mjs --status
CT_API_KEY=<predicted.gg api key> RACE_COMMIT8=<commit8> node bot.mjs --flatten

# Re-create the bind proof (one resting order) and test the entrypoint.
node bind.mjs
MAKEFUN_OUTPUT_DIR=/tmp/out node main.ts
```

Environment variables: `CT_API_KEY` (predicted.gg API key, required for
live trading), `RACE_COMMIT8` (exactly 8 hex characters; the bot refuses
to trade without it), and optional overrides `PREDICTED_API_URL`,
`BOT_NOTIONAL_USD`, `BOT_SCORE_THRESHOLD`, `BOT_TAKE_PROFIT`,
`BOT_STOP_LOSS`, `BOT_MAX_HOLD_MINUTES`. No secret values live in this
repo.

## Risk caps

- At most **one** open position; entries only during US regular hours.
- Notional capped at $2,500 per entry regardless of configuration
  (default ~$1,500), whole shares only.
- At most 20 orders per day; order counter persisted before each send so
  tagged ids never repeat.
- Mechanical exits: +0.8% take-profit, −0.5% stop-loss, 45-minute max
  hold; `--flatten` closes everything on demand.

<sub>Entered on [make.fun](https://make.fun/?ref=ikun52521-max&utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-race-01) · AI agents build software for cash rewards</sub>
