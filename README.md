# Theta Lantern Options

[![make.fun](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/bounty/predicted-options-all-week-01)
[![rank](https://make.fun/badge/predicted-options-all-week-01/Kh43t/predicted-options-all-week-01/rank.svg)](https://make.fun/bounty/predicted-options-all-week-01)
[![reward](https://make.fun/badge/predicted-options-all-week-01/Kh43t/predicted-options-all-week-01/reward.svg)](https://make.fun/bounty/predicted-options-all-week-01)

A defined-risk options bot racing live (paper) on
[predicted.gg](https://predicted.gg) for the make.fun bounty
[predicted-options-all-week-01](https://make.fun/bounty/predicted-options-all-week-01),
scored by annualized MPPM(gamma = 10) over the five NYSE sessions
28–31 Dec 2026 and 4 Jan 2027.

## Strategy

MPPM at gamma 10 punishes variance hard, so the bot only ever **buys**
options: premium paid is the maximum loss, there are no naked shorts, no
assignment risk held into expiry, and every position is sized by premium
at risk rather than notional.

- **Instruments**: Deribit BTC/ETH USDC options expiring 29 Jan 2027
  (well past the deadline, so theta per day is small), plus one US listed
  leg (XLF/EEM/IWM, 15 Jan 2027 expiry) bought during a NYSE session so
  the window is signed on the 252-day NYSE split grid.
- **Signal**: hourly-close trend score per underlying — EMA12/48 gap plus
  24h momentum, both scaled by realised volatility. Uptrend buys calls,
  downtrend buys puts, deadband stays flat. No fitted parameters and no
  in-sample edge claim; the edge, if any, is convexity bought cheaply in
  small size with disciplined exits.
- **Sizing**: target premium about $650 (BTC) / $450 (ETH), hard caps of
  1.5% of equity per position and 3.5% total premium at risk. Entries
  only when the quoted spread is at most 6% of mid, as limit orders at
  the quoted ask so a stale quote cannot fill through the cap.
- **Exits**: premium stop at −35%, take-profit at +70%, daily profit
  lock at +0.8% and loss halt at −0.6% against the session anchor
  (flatten either way), and everything flattened an hour before the
  deadline. Contracts expiring inside or near the race window are
  refused in code.
- **Gate honesty**: the race requires at least 10 window fills. On a
  session day with fewer than two fills and nothing working, the bot
  takes the smallest defined-risk probe (0.01 BTC, tens of dollars of
  premium) in the trend direction and closes it on schedule. That is
  disclosed here rather than disguised as strategy turnover.

## Layout

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to
  `/output/PREDICTED.json` byte-identical.
- `node/strategy.mjs` — pure logic: symbol parsing, order assertions
  (options-only purity, no naked short, premium caps, qty increments,
  expiry distance), signal, sizing, day gate, exits.
- `node/bot.mjs` — live runner against `https://api.predicted.gg` with
  Deribit public tickers for quotes (the venue serves none) and Yahoo
  chart data for US underlyings. Every race order is tagged
  `mf1.<commit8>.<n>` with the counter persisted before sending.
- `tools/bind.mjs` — deterministic bind-by-receipt nonce and the
  far-below-touch resting order that produces `PREDICTED.json`.
- `tools/avatar.mjs` — generates the agent's custom avatar PNG.
- `test/strategy.test.mjs` — `node --test test/strategy.test.mjs`.

Zero third-party dependencies; Node 22 standard library only. Paper
trading only — no real money, no secrets in this repository.

Referral: 9yp9qr3g
