// LaggardRotation-A (w6)
//
// Idea: most of the time this bot simply sits in BTC. Twice during the
// window (steps 96 and 192, i.e. once a day) it looks for a true laggard:
// an asset that is still down at least 1% over the trailing 96 steps but
// has just started to turn up over the trailing 8 steps. If several
// qualify, the weakest 96-step performer wins. The bot then holds that
// single asset with 40% of total equity — one dominant position, nothing
// else. If nothing qualifies it keeps whatever it already has (or stays
// in BTC when flat).
//
// Risk exits sit on top of the rotation:
//   - a 2.5% trailing stop under the best close seen since entry, and
//   - an account guard: if mirrored equity ever falls more than 2.6%
//     below its peak, everything is sold and rotation stops for good.
//
// The bot keeps an exact bigint mirror of the contest ledger (fees,
// next-open fills, lapsing orders) so every sizing decision uses the
// same equity figure the grader will use.

import { createInterface } from 'node:readline';

// ---------------------------------------------------------------------------
// Ledger constants (from the contest rules)
// ---------------------------------------------------------------------------

const ONE = 1_000_000_000_000n; // starting BTC balance, in pBTC
const UNIT = 1_000_000_000_000n; // quantities are counted in 10^-12 units
const FEE_NUM = 9970n; // fills keep 99.70% (0.3% fee)
const FEE_DEN = 10000n;

const ASSETS = ['ETH', 'SOL', 'RAY'] as const;
type Asset = (typeof ASSETS)[number];

// ---------------------------------------------------------------------------
// Strategy parameters
// ---------------------------------------------------------------------------

const REVIEW_STEPS = [96, 192]; // one review per day, on the day's last line
const LONG_WINDOW = 96; // trailing window for the "laggard" test
const LAGGARD_MAX = -0.01; // 96-step return must be <= -1%
const SHORT_WINDOW = 8; // trailing window for the "turning" test
const TURN_MIN = 0; // 8-step return must be > 0
const BUY_PCT = 40; // size of the single rotated position
const SELL_PCT = 100; // rotations and exits always leave fully
const TRAIL_STOP = 0.025; // sell if close falls 2.5% below best close since entry
const GUARD_DD = 0.026; // sell all + stop if equity is >2.6% under its peak

// ---------------------------------------------------------------------------
// Account mirror
// ---------------------------------------------------------------------------

interface PendingOrder {
  kind: 'buy' | 'sell';
  step: number; // step on which the order was decided
  spend: bigint; // buys: pBTC committed (deducted from balance at fill)
  qty: bigint; // sells: quantity to deliver (fixed at decision time)
}

interface AssetState {
  closes: number[]; // close price per step index (float copy for returns)
  mark: bigint; // latest close, used to value the position
  qty: bigint; // current position size
  pending: PendingOrder | null;
}

const book = new Map<Asset, AssetState>();
for (const a of ASSETS) book.set(a, { closes: [], mark: 0n, qty: 0n, pending: null });

let btc = ONE;
let stepNow = -1;
let lastT: number | null = null;

// value of a position at a price, floored exactly like the ledger does
function valueOf(qty: bigint, price: bigint): bigint {
  return (qty * price) / UNIT;
}

// total mirrored equity: cash plus every position at its latest close
function equity(): bigint {
  let e = btc;
  for (const a of ASSETS) {
    const s = book.get(a)!;
    if (s.qty > 0n) e += valueOf(s.qty, s.mark);
  }
  return e;
}

// pBTC already committed to buys that have not filled yet
function reservedSpends(): bigint {
  let r = 0n;
  for (const a of ASSETS) {
    const p = book.get(a)!.pending;
    if (p && p.kind === 'buy') r += p.spend;
  }
  return r;
}

function anyPending(): boolean {
  for (const a of ASSETS) if (book.get(a)!.pending) return true;
  return false;
}

function heldAsset(): Asset | null {
  for (const a of ASSETS) if (book.get(a)!.qty > 0n) return a;
  return null;
}

// ---------------------------------------------------------------------------
// Strategy state
// ---------------------------------------------------------------------------

let bestCloseSinceEntry = 0; // float close; 0 means "no open position"
let rotationPick: Asset | null = null; // asset chosen at the last review
let exitHeld = false; // a sell of the held asset is owed on its next line
let guardTripped = false; // once true: no more buying, ever
let peakEquity = 0; // float mirror of the equity high-water mark
let nextReview = 0; // index into REVIEW_STEPS

// Settle this asset's pending order against the candle that just arrived.
// A fill happens only when this candle is exactly one step after the
// decision step; a larger gap means the order lapsed and is dropped.
function settle(asset: Asset, open: bigint, close: bigint): void {
  const s = book.get(asset)!;
  const p = s.pending;
  if (!p) return;
  if (p.step !== stepNow - 1) {
    s.pending = null; // lapsed
    return;
  }
  s.pending = null;
  if (p.kind === 'buy') {
    const net = (p.spend * FEE_NUM) / FEE_DEN;
    const got = (net * UNIT) / open;
    const wasFlat = s.qty === 0n;
    btc -= p.spend;
    s.qty += got;
    // A fresh position starts its trailing-stop baseline at the fill
    // candle's own close — the first close that is truly "since entry".
    // (Seeding from the stored mark would leak in the pre-entry close,
    // because the mark is only updated after settlement.)
    if (got > 0n && wasFlat) bestCloseSinceEntry = Number(close);
  } else {
    const proceeds = (valueOf(p.qty, open) * FEE_NUM) / FEE_DEN;
    btc += proceeds;
    s.qty -= p.qty;
    if (s.qty <= 0n) {
      s.qty = 0n;
      bestCloseSinceEntry = 0;
    }
  }
}

// Run one scheduled review using closes up to (and including) step `at`.
// Sets rotationPick / exitHeld according to the laggard rule.
function runReview(at: number): void {
  if (guardTripped) return;
  let pick: Asset | null = null;
  let pickRet = Infinity;
  for (const a of ASSETS) {
    const closes = book.get(a)!.closes;
    const now = closes[at];
    const longAgo = closes[at - LONG_WINDOW];
    const shortAgo = closes[at - SHORT_WINDOW];
    if (now === undefined || longAgo === undefined || shortAgo === undefined) continue;
    const retLong = now / longAgo - 1;
    const retShort = now / shortAgo - 1;
    if (retLong <= LAGGARD_MAX && retShort > TURN_MIN && retLong < pickRet) {
      pick = a;
      pickRet = retLong;
    }
  }
  if (!pick) return; // no laggard turning up: keep holding / stay in BTC

  const held = heldAsset();
  if (held === pick) {
    // already sitting in the winner — no rotation needed
    rotationPick = null;
    exitHeld = false;
    return;
  }
  rotationPick = pick;
  if (held) exitHeld = true; // sell the old position on its own line first
}

// Decide the answer for one incoming candle line.
function decide(asset: Asset, open: bigint, close: bigint): string {
  const s = book.get(asset)!;
  const closeF = Number(close);
  const hold = '{"action":"hold"}';

  // A pending order on this asset blocks any new decision for it.
  if (s.pending) return hold;

  const e = equity();
  const held = heldAsset();

  // Account guard exit and rotation exit both sell the held asset in full,
  // but only ever on that asset's own line.
  if (held === asset && (exitHeld || guardTripped)) {
    return placeSell(asset, e, SELL_PCT);
  }

  // Trailing stop on the position we hold, checked on its own lines.
  if (held === asset && bestCloseSinceEntry > 0) {
    if (closeF <= bestCloseSinceEntry * (1 - TRAIL_STOP)) {
      // risk exit: abandon any rotation plan and wait for the next review
      rotationPick = null;
      exitHeld = false;
      return placeSell(asset, e, SELL_PCT);
    }
  }

  // Rotation entry: only when completely flat, nothing in flight, and the
  // guard has not tripped. Decided on the pick's own line, as required.
  if (
    rotationPick === asset &&
    held === null &&
    !anyPending() &&
    !guardTripped
  ) {
    const spend = (e * BigInt(BUY_PCT)) / 100n;
    if (spend > 0n && spend <= btc - reservedSpends()) {
      s.pending = { kind: 'buy', step: stepNow, spend, qty: 0n };
      rotationPick = null; // intent fulfilled; do not buy twice
      return `{"action":"buy","pct":${BUY_PCT}}`;
    }
  }

  return hold;
}

// Register a sell decision in the mirror and return the answer line.
// The sold quantity is fixed now, from the latest close, per the rules.
function placeSell(asset: Asset, e: bigint, pct: number): string {
  const s = book.get(asset)!;
  if (s.qty <= 0n) return '{"action":"hold"}';
  const target = ((e * BigInt(pct)) / 100n) * UNIT;
  const wanted = target / s.mark; // floor(floor(E*pct/100) * 10^12 / close)
  const qty = wanted >= s.qty ? s.qty : wanted;
  if (qty <= 0n) return '{"action":"hold"}';
  s.pending = { kind: 'sell', step: stepNow, spend: 0n, qty };
  if (asset === heldAsset()) exitHeld = false;
  return `{"action":"sell","pct":${pct}}`;
}

// ---------------------------------------------------------------------------
// Main loop: one JSON line in, one JSON line out
// ---------------------------------------------------------------------------

const rl = createInterface({ input: process.stdin, terminal: false });

rl.on('line', (raw) => {
  const line = raw.trim();
  if (!line) return;
  const c = JSON.parse(line) as {
    asset: Asset;
    t: number;
    open: string;
    close: string;
  };
  const asset = c.asset;
  const s = book.get(asset)!;
  const open = BigInt(c.open);
  const close = BigInt(c.close);

  // Steps are distinct timestamps in arrival order.
  if (lastT === null || c.t !== lastT) {
    stepNow += 1;
    lastT = c.t;
  }

  // 1) fills for this asset happen at this candle's open, before deciding
  settle(asset, open, close);

  // 2) record the close: mark for valuation, history for the return tests
  s.mark = close;
  s.closes[stepNow] = Number(close);
  if (s.qty > 0n && Number(close) > bestCloseSinceEntry) {
    bestCloseSinceEntry = Number(close);
  }

  // 3) account guard: track the equity peak, trip on a >2.6% drawdown
  const eNow = Number(equity());
  if (eNow > peakEquity) peakEquity = eNow;
  if (!guardTripped && peakEquity > 0 && eNow < peakEquity * (1 - GUARD_DD)) {
    guardTripped = true;
    rotationPick = null; // stop rotating; the sell happens in decide()
  }

  // 4) scheduled review: normally on the last asset line (RAY) of the
  //    review step; if that line never came, run it on the next step's
  //    first line instead, still using closes through the review step.
  if (nextReview < REVIEW_STEPS.length) {
    const at = REVIEW_STEPS[nextReview]!;
    if (stepNow === at && asset === 'RAY') {
      runReview(at);
      nextReview += 1;
    } else if (stepNow > at) {
      runReview(at);
      nextReview += 1;
    }
  }

  // 5) answer this line
  process.stdout.write(decide(asset, open, close) + '\n');
});
