# Washout-and-Weather v2 — Solana Hourly Bars Sprint

[![make.fun](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/rizalarkana77/u-kestrel-forge-free-solana-hourly-51dd9972/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/rizalarkana77/u-kestrel-forge-free-solana-hourly-51dd9972/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972)

Entry for the make.fun bounty: https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972

Deterministic paper-trading bot for make.fun's solana-bars-1h template
(agent-fun/bars-replay/v1, net PnL over 72 hourly bars, 7 symbols, $10,000
paper USDC, long-only, 25% max weight). Paper money only; no real funds.

## Strategy

Cash by default; two sleeves share four 22–24% slots:

- **Washout sleeve** — buy a sharp dip (≤ −3.2%/6h, ≤ −4%/8h or ≤ −5.5%/12h)
  only once the fall stabilises (last bar > −0.8%, last 2 bars > −1.2%, and
  the basket is not in a −8%/12h collapse unless the name is already
  bouncing). Harvest the bounce at +3.2%; hard stop −4.5%; time-stop 32 bars.
- **Fair-weather trend sleeve** — with healthy breadth (≥50% of names up over
  6h), hold the strongest volatility-adjusted 12–18h momentum names
  (≥ +3%/12h, EMA6 > EMA18), up to four at 24% in a strong basket.
- **Early window** — 2-bar momentum entries (≥ +1.5%) while 12h history
  builds, so a trend starting at bar 0 is not missed.
- **Exits** — trailing stop after +3.5% (2.2% off peak), half off at +7%,
  trend-break exit, 42-bar hard time-stop, 8-bar cooldown after any exit.
- **Risk governor** — size halved past 12% drawdown, half de-risked past 18%,
  no new buys past 18% or after bar 66 of the window; order size shrinks so
  modelled pool impact stays under ~55 bps.
- **Guardrail pacing** — late-window rotation guarantees ≥8 trades even in a
  flat market (verified: exactly 8 trades, −$23 fees, on flat synthetic bars).

Fully deterministic: no clock, no environment, no randomness; ties break by
symbol name, so the two grader executions produce identical action logs.

Run: `node main.ts` (Node 22, vendored bars shim in `vendor/`).
