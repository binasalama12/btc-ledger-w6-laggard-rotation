// BTC Ledger bot — variant w6 "LaggardRotation-A"
//
// Idea: sit in BTC and do nothing most of the time. Twice during the window
// (at steps 96 and 192) we look for a *laggard that is starting to turn*:
// an asset (ETH/SOL/RAY) that is still down at least 1% over the trailing
// 96 steps, but has already ticked up over the trailing 8 steps. If one
// qualifies we rotate our single dominant position into the worst laggard
// (lowest 96-step return) at 40% of total equity. If nothing qualifies we
// simply keep whatever we hold (or stay in BTC).
//
// Risk controls:
//  - Trailing stop: if the held asset closes 2.5% below the best close seen
//    since entry, sell everything and wait for the next review.
//  - Account guard: if mirrored equity falls more than 2.6% below its peak,
//    sell everything and stop rotating for the rest of the run.
//
// The bot keeps an exact integer mirror of the contest account (bigint
// pBTC / 1e-12-unit quantities, 0.3% fill fee, fills at the next candle's
// open) so every sizing decision uses the same equity the grader sees.

import { createInterface } from "node:readline";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const ONE = 1_000_000_000_000n; // starting BTC balance, in pBTC
const UNIT = 1_000_000_000_000n; // quantities are counted in 1e-12 units
const FEE_NUM = 9970n; // fills keep 99.70% (0.3% fee)
const FEE_DEN = 10000n;

const ASSETS = ["ETH", "SOL", "RAY"] as const;
type Asset = (typeof ASSETS)[number];

const REVIEW_STEPS = [96, 192]; // rotation reviews, at most once a day
const LONG_LOOKBACK = 96; // trailing window for the "laggard" test
const SHORT_LOOKBACK = 8; // trailing window for the "turning" test
const LAGGARD_MAX = -0.01; // 96-step return must be <= -1%
const BUY_PCT = 40; // rotation buys use 40% of total equity
const STOP_NUM = 975n; // trailing stop: close <= 97.5% of best close
const STOP_DEN = 1000n;
const GUARD_NUM = 9740n; // account guard: equity < 97.40% of peak equity
const GUARD_DEN = 10000n;

// ---------------------------------------------------------------------------
// Account mirror
// ---------------------------------------------------------------------------

interface PendingOrder {
  kind: "buy" | "sell";
  spend: bigint; // buy: pBTC committed at decision time
  qty: bigint; // sell: units to sell, fixed at decision time
  step: number; // step the order was decided on
}

interface AssetState {
  closes: bigint[]; // close price per step index (sparse if asset missing)
  mark: bigint; // latest close seen (0 before the first line)
  qty: bigint; // units currently held
  pending: PendingOrder | null;
  bestCloseSinceEntry: bigint; // best close observed while holding
}

function freshAsset(): AssetState {
  return { closes: [], mark: 0n, qty: 0n, pending: null, bestCloseSinceEntry: 0n };
}

const book: Record<Asset, AssetState> = {
  ETH: freshAsset(),
  SOL: freshAsset(),
  RAY: freshAsset(),
};

let btcBalance: bigint = ONE;
let peakEquity: bigint = ONE;

// Strategy state.
let desiredAsset: Asset | null = null; // asset the last review told us to own
let sellIntent: Asset | null = null; // held asset waiting for its own line to sell
let guardTripped = false; // once true: flat forever, no more rotation
const reviewsDone = new Set<number>();

// value of `qty` units at price `p`, floored exactly like the ledger does
function valueOf(qty: bigint, p: bigint): bigint {
  return (qty * p) / UNIT;
}

// total equity E: BTC balance plus every position marked at its latest close
function equity(): bigint {
  let e = btcBalance;
  for (const a of ASSETS) e += valueOf(book[a].qty, book[a].mark);
  return e;
}

// pBTC already committed to buy orders that have not filled yet
function reservedSpends(): bigint {
  let r = 0n;
  for (const a of ASSETS) {
    const p = book[a].pending;
    if (p && p.kind === "buy") r += p.spend;
  }
  return r;
}

function anyPending(): boolean {
  return ASSETS.some((a) => book[a].pending !== null);
}

function isFlat(): boolean {
  return ASSETS.every((a) => book[a].qty === 0n);
}

function heldAsset(): Asset | null {
  for (const a of ASSETS) if (book[a].qty > 0n) return a;
  return null;
}

// ---------------------------------------------------------------------------
// Fill settlement: called when a line for `asset` arrives at step `step`.
// A pending order fills at this line's open iff this step is exactly one
// after the decision step; a larger gap means the order lapsed.
// ---------------------------------------------------------------------------

function settle(asset: Asset, step: number, open: bigint): void {
  const st = book[asset];
  const p = st.pending;
  if (!p) return;
  st.pending = null;
  if (step !== p.step + 1) return; // lapsed — the asset had no next candle

  if (p.kind === "buy") {
    const afterFee = (p.spend * FEE_NUM) / FEE_DEN;
    const qty = (afterFee * UNIT) / open;
    btcBalance -= p.spend;
    st.qty += qty;
    // the trailing stop's "best close since entry" starts from the last
    // close known at fill time; later closes only raise it
    st.bestCloseSinceEntry = st.mark;
  } else {
    const proceeds = (valueOf(p.qty, open) * FEE_NUM) / FEE_DEN;
    btcBalance += proceeds;
    st.qty -= p.qty;
    if (st.qty === 0n) st.bestCloseSinceEntry = 0n;
  }
}

// ---------------------------------------------------------------------------
// Order placement (mirrors the ledger's decision-time sizing rules)
// ---------------------------------------------------------------------------

let currentStep = -1;
let lastT: string | null = null;

function placeBuy(asset: Asset, pct: number): string {
  const st = book[asset];
  const spend = (equity() * BigInt(pct)) / 100n;
  // the ledger rejects a buy that over-commits the free BTC balance
  if (spend <= 0n || spend > btcBalance - reservedSpends()) {
    return JSON.stringify({ action: "hold" });
  }
  st.pending = { kind: "buy", spend, qty: 0n, step: currentStep };
  return JSON.stringify({ action: "buy", pct });
}

function placeSell(asset: Asset, pct: number): string {
  const st = book[asset];
  // amount is fixed at decision time from equity and the latest close
  let amount = (((equity() * BigInt(pct)) / 100n) * UNIT) / st.mark;
  if (amount >= st.qty) amount = st.qty; // sell the whole position
  if (amount <= 0n) return JSON.stringify({ action: "hold" });
  st.pending = { kind: "sell", spend: 0n, qty: amount, step: currentStep };
  return JSON.stringify({ action: "sell", pct });
}

// ---------------------------------------------------------------------------
// Review: run once per review step, on the last asset line of that step so
// every asset's close for the step is known. Picks the worst true laggard
// that has started to turn, and turns that into rotation intent.
// ---------------------------------------------------------------------------

function runReview(reviewStep: number): void {
  reviewsDone.add(reviewStep);
  if (guardTripped) return;

  let pick: Asset | null = null;
  let pickReturn = Infinity;

  for (const a of ASSETS) {
    const closes = book[a].closes;
    const now = closes[reviewStep];
    const longAgo = closes[reviewStep - LONG_LOOKBACK];
    const shortAgo = closes[reviewStep - SHORT_LOOKBACK];
    if (now === undefined || longAgo === undefined || shortAgo === undefined) {
      continue; // not enough history for this asset
    }
    const longRet = Number(now) / Number(longAgo) - 1;
    const shortRet = Number(now) / Number(shortAgo) - 1;
    const isLaggard = longRet <= LAGGARD_MAX;
    const isTurning = shortRet > 0;
    if (isLaggard && isTurning && longRet < pickReturn) {
      pick = a;
      pickReturn = longRet;
    }
  }

  if (pick === null) return; // no candidate: stay in BTC / keep holding

  desiredAsset = pick;
  const held = heldAsset();
  if (held !== null && held !== pick) {
    // rotate out of the old position on that asset's own line
    sellIntent = held;
  }
}

// ---------------------------------------------------------------------------
// Per-line decision
// ---------------------------------------------------------------------------

function decide(asset: Asset, t: string, open: bigint, close: bigint): string {
  // step counting: distinct t values in arrival order, first line is step 0
  if (t !== lastT) {
    lastT = t;
    currentStep += 1;
  }
  const st = book[asset];

  // 1) settle any pending order for this asset at this candle's open
  const hadPending = st.pending !== null;
  settle(asset, currentStep, open);

  // 2) record this candle in the mirror
  st.closes[currentStep] = close;
  st.mark = close;
  if (st.qty > 0n && close > st.bestCloseSinceEntry) {
    st.bestCloseSinceEntry = close;
  }

  // 3) review handling: evaluate on the LAST asset line of a review step
  //    (RAY is last in the step order). If RAY was missing that step, fall
  //    back to evaluating on the first line of the following step — the
  //    closes used are still exactly those of the review step.
  for (const rs of REVIEW_STEPS) {
    if (reviewsDone.has(rs)) continue;
    if (currentStep === rs && asset === "RAY") runReview(rs);
    else if (currentStep === rs + 1) runReview(rs);
  }

  // 4) account guard: equity down more than 2.6% from its peak ends the run
  const eq = equity();
  if (eq > peakEquity) peakEquity = eq;
  if (!guardTripped && eq * GUARD_DEN < peakEquity * GUARD_NUM) {
    guardTripped = true;
    desiredAsset = null;
    sellIntent = null;
  }

  // while an order for this asset is (or was, at line start) pending: hold
  if (hadPending) return JSON.stringify({ action: "hold" });

  // 5) guard exit: sell whatever this line's asset is, on its own line
  if (guardTripped) {
    if (st.qty > 0n) return placeSell(asset, 100);
    return JSON.stringify({ action: "hold" });
  }

  if (st.qty > 0n) {
    // 6) trailing stop: 2.5% below the best close since entry
    if (
      st.bestCloseSinceEntry > 0n &&
      close * STOP_DEN <= st.bestCloseSinceEntry * STOP_NUM
    ) {
      // stopped out: do not re-enter this asset until a later review
      if (desiredAsset === asset) desiredAsset = null;
      return placeSell(asset, 100);
    }
    // 7) rotation exit: a review picked something else; sell on own line
    if (sellIntent === asset) {
      sellIntent = null;
      return placeSell(asset, 100);
    }
    return JSON.stringify({ action: "hold" });
  }

  // 8) rotation entry: flat, nothing pending anywhere, this line is the
  //    pick's own line → buy at 40% of equity
  if (
    desiredAsset === asset &&
    sellIntent === null &&
    isFlat() &&
    !anyPending()
  ) {
    return placeBuy(asset, BUY_PCT);
  }

  return JSON.stringify({ action: "hold" });
}

// ---------------------------------------------------------------------------
// Main loop: one JSON candle line in, exactly one JSON decision line out
// ---------------------------------------------------------------------------

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

for await (const line of rl) {
  const trimmed = line.trim();
  if (trimmed === "") continue;
  const candle = JSON.parse(trimmed);
  const answer = decide(
    candle.asset as Asset,
    String(candle.t),
    BigInt(candle.open),
    BigInt(candle.close),
  );
  process.stdout.write(answer + "\n");
}
