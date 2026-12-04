# Strategy — LaggardRotation-A

Rotates once a day into the recovering laggard: the asset down at least 1% over the trailing 96 steps whose last 8 steps are rising again, sized at 40% of holdings, with a 2.5% trailing stop and reviews every 96 steps. A 2.6% account drawdown guard ends the rotations and parks the bot in BTC.

## How decisions are made

The bot mirrors its account with the ledger's exact integer arithmetic (pBTC amounts, BigInt quantities, fills at the next candle's open of the same asset with the 0.3% fee, orders lapsing when the asset has no candle at the next step), so position sizes, trailing levels and the drawdown guard are computed on true holdings, never on estimates. It answers every candle line with exactly one decision and is fully deterministic.

## Practice result

Practice window: score 0.9881, final BTC 1.0020, worst drawdown 1.38%, 2 trades.
