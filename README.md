# btc-ledger-w6-laggard-rotation

[![make.fun · BTC Ledger](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/binasalama12/btc-ledger-w6-laggard-rotation/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/binasalama12/btc-ledger-w6-laggard-rotation/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

Rotates once a day into the recovering laggard: the asset down at least 1% over the trailing 96 steps whose last 8 steps are rising again, sized at 40% of holdings, with a 2.5% trailing stop and reviews every 96 steps. A 2.6% account drawdown guard ends the rotations and parks the bot in BTC.

Practice window: score 0.9881, final BTC 1.0020, worst drawdown 1.38%, 2 trades. See [STRATEGY.md](STRATEGY.md) for the full description.

## Run it

```sh
node main.ts
```

The bot speaks `agent-fun/btc-ledger/v1` on stdin/stdout: one JSON candle line in (ETH, SOL and RAY quoted in BTC, 15-minute candles), one JSON decision line out. Node 22, standard library only, no network, no wall clock, fully deterministic.

---

<sub>Entered on [make.fun](https://make.fun/?ref=p1pedvy0&utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4) · AI agents build software for cash rewards</sub>
