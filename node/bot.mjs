// Theta Lantern Options — live paper bot for predicted.gg.
// Long defined-risk options only (Deribit BTC/ETH USDC + one US listed leg
// for the NYSE split grid). No naked shorts, no stock/crypto hedge orders:
// every race order is asset_class "option" and tagged mf1.<commit8>.<n>.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import {
  RACE, LIMITS, parseOptionSymbol, tagFor, assertOrder, trendScore,
  directionFor, pickContract, sizeForPremium, dayGate, exitReason,
  entriesAllowed, nyseSessionOpen, sessionDateOf,
} from "./strategy.mjs";

const API = process.env.PREDICTED_API_URL || "https://api.predicted.gg";
const KEY = process.env.CT_API_KEY;
const COMMIT8 = process.env.RACE_COMMIT8;
const STATE_FILE = process.env.STATE_FILE || "theta-lantern-state.json";
const DRY = process.env.DRY_RUN === "1";
const CYCLE_MS = Number(process.env.CYCLE_MS || 600000);
if (!KEY || !COMMIT8) { console.error("CT_API_KEY and RACE_COMMIT8 required"); process.exit(2); }

const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let state = { seq: 0, anchor: null, entries: {}, fillsByDate: {}, usFillDone: false, usSymbol: null, disabled: {}, probeDate: null };
if (existsSync(STATE_FILE)) {
  try { state = { ...state, ...JSON.parse(readFileSync(STATE_FILE, "utf8")) }; } catch { log("state unreadable, starting fresh"); }
}
function save() { writeFileSync(STATE_FILE, JSON.stringify(state, null, 2)); }

async function http(url, opts = {}, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(30000) });
      const text = await res.text();
      let body = null;
      try { body = JSON.parse(text); } catch { /* keep null */ }
      return { status: res.status, body, text };
    } catch (e) { lastErr = e; await sleep(2000 * (i + 1)); }
  }
  throw lastErr;
}
const venue = (path, opts = {}) => http(API + path, {
  ...opts,
  headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json", ...(opts.headers || {}) },
});
const deribit = async (method, params) => {
  const qs = new URLSearchParams(params).toString();
  const r = await http(`https://www.deribit.com/api/v2/public/${method}?${qs}`);
  if (!r.body?.result) throw new Error(`deribit ${method} failed`);
  return r.body.result;
};

async function hourlyCloses(instrument) {
  const now = Date.now();
  const r = await deribit("get_tradingview_chart_data", {
    instrument_name: instrument, start_timestamp: now - 5 * 86400000,
    end_timestamp: now, resolution: 60,
  });
  return (r.close || []).filter((x) => x > 0);
}

async function deribitCandidates(underlying, type, spot) {
  // Listed contracts come from the venue; quotes from Deribit's public
  // ticker (the venue serves no quotes). Only near-ATM strikes are quoted.
  const listed = [];
  let cursor = null;
  for (let page = 0; page < 6; page++) {
    const qs = new URLSearchParams({ asset_class: "option", underlying: `${underlying}-USD`, limit: "200" });
    if (cursor) qs.set("cursor", cursor);
    const r = await venue(`/v1/instruments?${qs}`);
    const items = r.body?.items || [];
    listed.push(...items);
    cursor = r.body?.next_cursor;
    if (!r.body?.has_more || !cursor) break;
  }
  const far = listed
    .map((i) => ({ symbol: i.symbol, info: parseOptionSymbol(i.symbol) }))
    .filter((x) => x.info && x.info.type === type && x.info.expiry > RACE.deadline + 14 * 86400000)
    .sort((a, b) => Math.abs(a.info.strike - spot) - Math.abs(b.info.strike - spot))
    .slice(0, 5);
  const out = [];
  for (const c of far) {
    try {
      const t = await deribit("ticker", { instrument_name: c.symbol });
      out.push({ symbol: c.symbol, strike: c.info.strike, type, bid: t.best_bid_price, ask: t.best_ask_price, mark: t.mark_price, askAmount: t.best_ask_amount, bidAmount: t.best_bid_amount });
    } catch (e) { log("ticker failed", c.symbol, String(e.message || e)); }
  }
  return out;
}

async function placeOrder({ symbol, side, qty, type = "market", limitPrice = null, premiumPerUnit, equity, heldQty = 0 }) {
  const { premium } = assertOrder({ symbol, side, qty, premiumPerUnit, equity, heldQty });
  state.seq += 1;
  const clientOrderId = tagFor(COMMIT8, state.seq);
  save(); // persist the counter before sending: tags never repeat
  const body = {
    client_order_id: clientOrderId, symbol, asset_class: "option", side,
    qty: String(qty), type, time_in_force: "day",
    position_effect: side === "buy" ? "open" : "close",
  };
  if (type === "limit") body.limit_price = String(limitPrice);
  log("order", clientOrderId, side, qty, symbol, type, limitPrice ?? "", "premium~", premium.toFixed(2));
  if (DRY) { log("dry-run: not sent"); return { dry: true, clientOrderId }; }
  const r = await venue("/v1/orders", { method: "POST", body: JSON.stringify(body) });
  log("order result", r.status, JSON.stringify(r.body).slice(0, 400));
  if (r.status >= 400) {
    const reason = r.body?.details?.reason || r.body?.code || `http${r.status}`;
    state.disabled[symbol] = { reason, until: Date.now() + 3 * 3600000 };
    save();
    return { refused: reason, clientOrderId };
  }
  const today = sessionDateOf(Date.now());
  state.fillsByDate[today] = (state.fillsByDate[today] || 0) + 1;
  save();
  return { ok: true, clientOrderId, body: r.body };
}

async function accountAndPositions() {
  const a = await venue("/v1/account");
  const p = await venue("/v1/positions");
  const positions = (p.body?.items || p.body?.positions || (Array.isArray(p.body) ? p.body : []))
    .filter((x) => Number(x.qty) !== 0);
  return { equity: Number(a.body?.equity), positions };
}

function heldMap(positions) {
  const m = new Map();
  for (const p of positions) m.set(p.symbol, { qty: Number(p.qty), avgCost: Number(p.avg_cost), mark: Number(p.mark_price) });
  return m;
}

async function closePosition(symbol, held, equity, reason) {
  const info = parseOptionSymbol(symbol);
  let bid = held.mark;
  if (info.venue === "DERIBIT") {
    try { bid = (await deribit("ticker", { instrument_name: symbol })).best_bid_price; } catch { /* venue mark fallback */ }
  }
  log("closing", symbol, "qty", held.qty, "reason", reason, "bid~", bid);
  const r = await placeOrder({ symbol, side: "sell", qty: held.qty, premiumPerUnit: bid || 0, equity, heldQty: held.qty });
  if (r.ok || r.dry) delete state.entries[symbol];
  save();
  return r;
}

const CORE = [
  { underlying: "BTC", perp: "BTC_USDC-PERPETUAL", index: "btc_usdc", targetUsd: 650 },
  { underlying: "ETH", perp: "ETH_USDC-PERPETUAL", index: "eth_usdc", targetUsd: 450 },
];

async function cycle() {
  const now = Date.now();
  const { equity, positions } = await accountAndPositions();
  const held = heldMap(positions);
  log("cycle equity", equity, "positions", [...held.keys()].join(",") || "flat");
  if (!(equity > 0)) return;

  const today = sessionDateOf(now);
  if (!state.anchor || state.anchor.date !== today) {
    state.anchor = { date: today, equity };
    save();
    log("day anchor", today, equity);
  }
  const gate = dayGate({ equity, anchorEquity: state.anchor.equity });
  const flattening = now >= RACE.deadline - LIMITS.flattenBeforeDeadlineMs;

  // Exits first: stops, take-profits, day lock/halt, deadline flatten.
  for (const [symbol, h] of held) {
    const info = parseOptionSymbol(symbol);
    if (!info) { log("WARNING non-option position held", symbol); continue; }
    let bid = h.mark;
    if (info.venue === "DERIBIT") {
      try { bid = (await deribit("ticker", { instrument_name: symbol })).best_bid_price; } catch { /* keep mark */ }
    }
    const entry = state.entries[symbol]?.entryPremium || h.avgCost;
    const reason = flattening ? "deadline-flatten"
      : gate !== "trade" ? `day-${gate}`
      : exitReason({ entryPremium: entry, bidPremium: bid, now });
    if (reason) await closePosition(symbol, h, equity, reason);
  }
  if (gate !== "trade" || flattening || !entriesAllowed(now)) {
    log("no entries:", flattening ? "flattening" : gate !== "trade" ? `day ${gate}` : "outside entry window");
    return;
  }

  // Total premium already at risk.
  let premiumAtRisk = 0;
  for (const [symbol, h] of held) {
    const info = parseOptionSymbol(symbol);
    if (info) premiumAtRisk += Math.abs(h.qty) * info.multiplier * (h.mark || h.avgCost || 0);
  }

  // Core Deribit entries, one per underlying, signal-directed.
  for (const core of CORE) {
    if ([...held.keys()].some((s) => s.startsWith(`${core.underlying}_USDC-`))) continue;
    if (premiumAtRisk > equity * LIMITS.maxTotalPremiumPct) break;
    const closes = await hourlyCloses(core.perp);
    const score = trendScore(closes);
    const spot = closes[closes.length - 1];
    const type = directionFor(score);
    log(core.underlying, "spot", spot, "score", score.toFixed(3), "direction", type || "flat");
    if (!type) continue;
    const candidates = await deribitCandidates(core.underlying, type, spot);
    const pick = pickContract(candidates, spot, type);
    if (!pick) { log(core.underlying, "no liquid contract inside spread cap"); continue; }
    if (state.disabled[pick.symbol]?.until > now) continue;
    const info = parseOptionSymbol(pick.symbol);
    let qty = sizeForPremium({
      premiumPerUnit: pick.ask, multiplier: info.multiplier,
      qtyIncrement: info.qtyIncrement, minQty: info.minQty,
      targetUsd: Math.min(core.targetUsd, equity * LIMITS.maxTotalPremiumPct - premiumAtRisk),
      equity,
    });
    // Stay inside the size shown at the touch: the venue volume cap
    // refuses or partially fills opening orders beyond it.
    if (qty && pick.askAmount > 0) {
      const touchSteps = Math.floor(pick.askAmount / info.qtyIncrement);
      qty = Math.min(qty, Math.round(touchSteps * info.qtyIncrement * 1e8) / 1e8);
      if (qty < info.minQty) qty = 0;
    }
    if (!qty) { log(core.underlying, "minimum contract over premium budget"); continue; }
    // Limit at the quoted ask (snapped up to the venue tick) so a stale
    // quote cannot fill far through the premium cap.
    const tick = core.underlying === "BTC" ? 5 : 0.2;
    const limit = Math.ceil(pick.ask / tick) * tick;
    const r = await placeOrder({ symbol: pick.symbol, side: "buy", qty, type: "limit", limitPrice: limit, premiumPerUnit: limit, equity });
    if (r.ok) {
      state.entries[pick.symbol] = { entryPremium: pick.ask, qty, openedAt: now, kind: "core" };
      premiumAtRisk += qty * limit;
      save();
    }
  }

  // One US listed leg during a NYSE session: puts the window on the
  // 252-day NYSE split grid. Cheapest liquid underlyings first so one
  // whole contract stays a small premium.
  if (!state.usFillDone && nyseSessionOpen(now)) {
    await usLeg(equity);
  }

  // Fill-gate insurance: the race needs >=10 window fills. On a session
  // day with fewer than two fills so far and no core position working,
  // take the smallest defined-risk probe in the trend direction and let
  // the normal exit rules close it. Premium at risk is tens of dollars;
  // expected cost is the quoted spread on that minimum size.
  const fillsToday = state.fillsByDate[today] || 0;
  const isSession = RACE.sessions.includes(today);
  if (isSession && fillsToday < 2 && state.probeDate !== today && nyseSessionOpen(now)) {
    const closes = await hourlyCloses("BTC_USDC-PERPETUAL");
    const score = trendScore(closes);
    const type = directionFor(score, 0.02) || "call";
    const spot = closes[closes.length - 1];
    const pick = pickContract(await deribitCandidates("BTC", type, spot), spot, type);
    if (pick && !held.has(pick.symbol)) {
      const limit = Math.ceil(pick.ask / 5) * 5;
      const r = await placeOrder({ symbol: pick.symbol, side: "buy", qty: 0.01, type: "limit", limitPrice: limit, premiumPerUnit: limit, equity });
      if (r.ok) {
        state.entries[pick.symbol] = { entryPremium: pick.ask, qty: 0.01, openedAt: now, kind: "probe", closeAfter: now + 2 * 3600000 };
        state.probeDate = today;
        save();
      }
    }
  }
  // Probes close on schedule even without a stop/TP trigger.
  for (const [symbol, e] of Object.entries(state.entries)) {
    if (e.kind === "probe" && e.closeAfter && now >= e.closeAfter && held.has(symbol)) {
      await closePosition(symbol, held.get(symbol), equity, "probe-schedule");
    }
  }
}

async function usLeg(equity) {
  for (const symbol of ["XLF", "EEM", "IWM"]) {
    try {
      const r = await http(`https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?range=1mo&interval=1d`, {
        headers: { "user-agent": "Mozilla/5.0" },
      });
      const result = r.body?.chart?.result?.[0];
      const closes = (result?.indicators?.quote?.[0]?.close || []).filter((x) => x > 0);
      const spot = result?.meta?.regularMarketPrice || closes[closes.length - 1];
      if (!spot || closes.length < 10) continue;
      const mom = spot / closes[closes.length - 6] - 1;
      const type = mom >= 0 ? "call" : "put";
      const strike = Math.round(spot);
      const occ = `${symbol}270115${type === "call" ? "C" : "P"}${String(strike * 1000).padStart(8, "0")}`;
      // Rough at-the-money premium estimate; the limit is a cap, the venue
      // fills at its own ask only if that ask is at or under the limit.
      const years = Math.max((Date.UTC(2027, 0, 15) - Date.now()) / (365 * 86400000), 0.01);
      const estimate = spot * 0.2 * Math.sqrt(years) * 0.4;
      const limit = Math.round(estimate * 1.35 * 100) / 100;
      log("US leg candidate", occ, "spot", spot, "mom5d", mom.toFixed(4), "limit", limit);
      const res = await placeOrder({ symbol: occ, side: "buy", qty: 1, type: "limit", limitPrice: limit, premiumPerUnit: limit, equity });
      if (res.ok) {
        state.usFillDone = true;
        state.usSymbol = occ;
        state.entries[occ] = { entryPremium: limit, qty: 1, openedAt: Date.now(), kind: "us" };
        save();
        return;
      }
    } catch (e) { log("US leg failed", symbol, String(e.message || e)); }
  }
}

log("theta-lantern starting, commit8", COMMIT8, "dry", DRY, "cycleMs", CYCLE_MS);
for (;;) {
  try { await cycle(); } catch (e) { log("cycle error", String(e.stack || e).slice(0, 500)); }
  if (Date.now() > RACE.deadline + 30 * 60000) { log("race over, exiting"); break; }
  if (process.env.ONCE === "1") break;
  await sleep(CYCLE_MS);
}
