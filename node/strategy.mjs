// Theta Lantern Options — pure strategy logic (no I/O).
// Defined-risk only: long options, never naked short. Premium paid is the
// maximum loss on every position, and sizing caps that premium hard.

export const RACE = {
  slug: "predicted-options-all-week-01",
  opensAt: Date.parse("2026-12-27T18:38:00Z"),
  deadline: Date.parse("2027-01-04T21:30:00Z"),
  sessions: ["2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31", "2027-01-04"],
};

export const LIMITS = {
  maxPremiumPerPositionPct: 0.015, // 1.5% of equity, hard cap per position
  maxTotalPremiumPct: 0.035, // 3.5% of equity across all long premium
  venueOrderCapPct: 0.25, // venue: one opening order <= 25% of equity
  stopPremiumPct: -0.35, // exit when bid is 35% under entry premium
  takeProfitPremiumPct: 0.7, // exit when bid is 70% over entry premium
  dayLockPct: 0.008, // +0.8% on the session anchor: flatten, lock the day
  dayHaltPct: -0.006, // -0.6% on the session anchor: flatten, halt the day
  maxSpreadPct: 0.06, // refuse entries quoted wider than 6% of mid
  minDaysToExpiry: 10, // never hold a contract expiring near the deadline
  flattenBeforeDeadlineMs: 60 * 60 * 1000,
  noEntryBeforeDeadlineMs: 3.5 * 60 * 60 * 1000,
};

const DERIBIT_RE = /^(BTC|ETH)_USDC-(\d{1,2})([A-Z]{3})(\d{2})-(\d+(?:\.\d+)?)-([CP])$/;
const OCC_RE = /^([A-Z]{1,6})(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/;
const MONTHS = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };

export function parseOptionSymbol(symbol) {
  let m = DERIBIT_RE.exec(symbol);
  if (m) {
    const expiry = Date.UTC(2000 + Number(m[4]), MONTHS[m[3]], Number(m[2]), 8, 0, 0);
    return { venue: "DERIBIT", underlying: m[1], expiry, strike: Number(m[5]), type: m[6] === "C" ? "call" : "put", multiplier: 1, qtyIncrement: m[1] === "BTC" ? 0.01 : 0.1, minQty: m[1] === "BTC" ? 0.01 : 0.1 };
  }
  m = OCC_RE.exec(symbol);
  if (m) {
    const expiry = Date.UTC(2000 + Number(m[2]), Number(m[3]) - 1, Number(m[4]), 21, 0, 0);
    return { venue: "ALPACA_OPRA", underlying: m[1], expiry, strike: Number(m[6]) / 1000, type: m[5] === "C" ? "call" : "put", multiplier: 100, qtyIncrement: 1, minQty: 1 };
  }
  return null;
}

export function tagFor(commit8, n) {
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error("bad commit8");
  if (!Number.isInteger(n) || n < 1) throw new Error("bad counter");
  return `mf1.${commit8}.${n}`;
}

// Assert every race order before it is sent. Throws on any violation so a
// bug can never silently send an out-of-class, naked-short, oversized or
// near-expiry order.
export function assertOrder({ symbol, side, qty, premiumPerUnit, equity, heldQty = 0, now = Date.now() }) {
  const info = parseOptionSymbol(symbol);
  if (!info) throw new Error(`not an option symbol: ${symbol}`);
  if (side !== "buy" && side !== "sell") throw new Error(`bad side ${side}`);
  if (!(qty > 0)) throw new Error("qty must be positive");
  const steps = qty / info.qtyIncrement;
  if (Math.abs(steps - Math.round(steps)) > 1e-9) throw new Error(`qty ${qty} off increment ${info.qtyIncrement}`);
  if (qty < info.minQty - 1e-12) throw new Error(`qty ${qty} under minimum ${info.minQty}`);
  if (side === "sell" && qty > heldQty + 1e-12) throw new Error("naked short refused: sell exceeds holding");
  const premium = qty * info.multiplier * premiumPerUnit;
  if (side === "buy") {
    if (premium > equity * LIMITS.maxPremiumPerPositionPct + 1e-9) throw new Error(`premium ${premium} over per-position cap`);
    if (premium > equity * LIMITS.venueOrderCapPct) throw new Error("premium over venue 25% order cap");
    const days = (info.expiry - now) / 86400000;
    if (days < LIMITS.minDaysToExpiry) throw new Error(`expiry too close: ${days.toFixed(1)}d`);
    if (info.expiry <= RACE.deadline) throw new Error("expiry inside race window refused");
  }
  return { info, premium };
}

export function ema(values, period) {
  if (!values.length) return NaN;
  const k = 2 / (period + 1);
  let out = values[0];
  for (let i = 1; i < values.length; i++) out = values[i] * k + out * (1 - k);
  return out;
}

// Trend score in [-1, 1] from hourly closes: EMA spread plus 24h momentum,
// both scaled by realised hourly volatility so quiet and wild markets
// produce comparable scores. No fitted parameters, no in-sample claim.
export function trendScore(hourlyCloses) {
  if (!hourlyCloses || hourlyCloses.length < 50) return 0;
  const closes = hourlyCloses.slice(-96);
  const last = closes[closes.length - 1];
  const rets = [];
  for (let i = 1; i < closes.length; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const sd = Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length) || 1e-9;
  const emaGap = Math.log(ema(closes, 12) / ema(closes, 48)) / (sd * Math.sqrt(12));
  const mom24 = Math.log(last / closes[closes.length - 25]) / (sd * Math.sqrt(24));
  const raw = 0.6 * emaGap + 0.4 * mom24;
  return Math.max(-1, Math.min(1, raw / 2));
}

export function directionFor(score, deadband = 0.15) {
  if (score > deadband) return "call";
  if (score < -deadband) return "put";
  return null;
}

// Pick the listed strike nearest spot (slightly out of the money in the
// direction of the trade, where premium per unit of delta is cheaper),
// from a candidate list of {symbol, strike, type, bid, ask}.
export function pickContract(candidates, spot, type) {
  const usable = candidates.filter((c) => c.type === type && c.ask > 0 && c.bid > 0);
  if (!usable.length) return null;
  const target = type === "call" ? spot * 1.01 : spot * 0.99;
  usable.sort((a, b) => Math.abs(a.strike - target) - Math.abs(b.strike - target));
  const best = usable[0];
  const mid = (best.bid + best.ask) / 2;
  if ((best.ask - best.bid) / mid > LIMITS.maxSpreadPct) return null;
  return best;
}

// Whole increments of qty whose premium fits the target budget, never
// above the per-position cap; returns 0 when even the minimum is too dear.
export function sizeForPremium({ premiumPerUnit, multiplier, qtyIncrement, minQty, targetUsd, equity }) {
  const cap = Math.min(targetUsd, equity * LIMITS.maxPremiumPerPositionPct);
  const unitCost = premiumPerUnit * multiplier * qtyIncrement;
  if (!(unitCost > 0)) return 0;
  const steps = Math.floor(cap / unitCost + 1e-9);
  const qty = Math.round(steps * qtyIncrement * 1e8) / 1e8;
  return qty >= minQty ? qty : 0;
}

export function dayGate({ equity, anchorEquity }) {
  if (!anchorEquity) return "trade";
  const r = equity / anchorEquity - 1;
  if (r >= LIMITS.dayLockPct) return "lock";
  if (r <= LIMITS.dayHaltPct) return "halt";
  return "trade";
}

export function exitReason({ entryPremium, bidPremium, now }) {
  if (now >= RACE.deadline - LIMITS.flattenBeforeDeadlineMs) return "deadline-flatten";
  if (!(entryPremium > 0) || !(bidPremium >= 0)) return null;
  const r = bidPremium / entryPremium - 1;
  if (r <= LIMITS.stopPremiumPct) return "premium-stop";
  if (r >= LIMITS.takeProfitPremiumPct) return "take-profit";
  return null;
}

export function entriesAllowed(now) {
  return now >= RACE.opensAt && now < RACE.deadline - LIMITS.noEntryBeforeDeadlineMs;
}

// NYSE regular session in UTC for these winter dates: 14:30-21:00 UTC
// (9:30-16:00 ET, EST). Session dates are the five race splits.
export function nyseSessionOpen(now) {
  const d = new Date(now);
  const date = d.toISOString().slice(0, 10);
  if (!RACE.sessions.includes(date)) return false;
  const mins = d.getUTCHours() * 60 + d.getUTCMinutes();
  return mins >= 14 * 60 + 30 && mins < 21 * 60;
}

export function sessionDateOf(now) {
  const d = new Date(now);
  // Anchor a trading day by its ET calendar date (UTC-5 in winter).
  return new Date(now - 5 * 3600000).toISOString().slice(0, 10);
}
