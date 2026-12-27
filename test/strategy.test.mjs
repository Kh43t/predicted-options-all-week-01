import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseOptionSymbol, tagFor, assertOrder, trendScore, directionFor,
  pickContract, sizeForPremium, dayGate, exitReason, entriesAllowed,
  nyseSessionOpen, RACE,
} from "../node/strategy.mjs";

const NOW = Date.parse("2026-12-28T15:00:00Z");
const EQ = 100000;

test("parses Deribit and OCC option symbols, rejects non-options", () => {
  const d = parseOptionSymbol("BTC_USDC-29JAN27-50000-C");
  assert.equal(d.venue, "DERIBIT");
  assert.equal(d.multiplier, 1);
  assert.equal(d.qtyIncrement, 0.01);
  const u = parseOptionSymbol("XLF270115C00056000");
  assert.equal(u.venue, "ALPACA_OPRA");
  assert.equal(u.multiplier, 100);
  assert.equal(u.strike, 56);
  assert.equal(parseOptionSymbol("BTC-USD"), null);
  assert.equal(parseOptionSymbol("SPY"), null);
});

test("tag format mf1.<commit8>.<n>", () => {
  assert.equal(tagFor("0123abcd", 7), "mf1.0123abcd.7");
  assert.throws(() => tagFor("nope", 1));
  assert.throws(() => tagFor("0123abcd", 0));
});

test("purity: non-option symbols refused", () => {
  assert.throws(() => assertOrder({ symbol: "BTC-USD", side: "buy", qty: 0.01, premiumPerUnit: 1, equity: EQ, now: NOW }));
  assert.throws(() => assertOrder({ symbol: "SPY", side: "buy", qty: 1, premiumPerUnit: 1, equity: EQ, now: NOW }));
});

test("naked short refused, closing a holding allowed", () => {
  assert.throws(() => assertOrder({ symbol: "BTC_USDC-29JAN27-50000-C", side: "sell", qty: 0.01, premiumPerUnit: 3700, equity: EQ, heldQty: 0, now: NOW }), /naked short/);
  const ok = assertOrder({ symbol: "BTC_USDC-29JAN27-50000-C", side: "sell", qty: 0.01, premiumPerUnit: 3700, equity: EQ, heldQty: 0.01, now: NOW });
  assert.equal(ok.premium, 37);
});

test("premium cap and qty increment enforced", () => {
  // 1 BTC coin of premium 3700 = 3.7% of equity, over the 1.5% cap.
  assert.throws(() => assertOrder({ symbol: "BTC_USDC-29JAN27-50000-C", side: "buy", qty: 1, premiumPerUnit: 3700, equity: EQ, now: NOW }), /cap/);
  assert.throws(() => assertOrder({ symbol: "BTC_USDC-29JAN27-50000-C", side: "buy", qty: 0.015, premiumPerUnit: 3700, equity: EQ, now: NOW }), /increment/);
  assert.throws(() => assertOrder({ symbol: "ETH_USDC-29JAN27-1600-P", side: "buy", qty: 0.05, premiumPerUnit: 90, equity: EQ, now: NOW }), /minimum|increment/);
  assert.throws(() => assertOrder({ symbol: "XLF270115C00056000", side: "buy", qty: 1.5, premiumPerUnit: 2, equity: EQ, now: NOW }), /increment/);
});

test("expiry too close to the deadline refused for entries", () => {
  assert.throws(() => assertOrder({ symbol: "BTC_USDC-1JAN27-50000-C", side: "buy", qty: 0.01, premiumPerUnit: 900, equity: EQ, now: NOW }), /expiry/);
  assert.throws(() => assertOrder({ symbol: "XLF270102C00056000", side: "buy", qty: 1, premiumPerUnit: 1, equity: EQ, now: NOW }), /expiry/);
});

test("signal direction follows trend, flat in the deadband", () => {
  const up = Array.from({ length: 96 }, (_, i) => 100 * Math.exp(0.0012 * i));
  const down = Array.from({ length: 96 }, (_, i) => 100 * Math.exp(-0.0012 * i));
  const flat = Array.from({ length: 96 }, (_, i) => 100 + (i % 2 ? 0.05 : -0.05));
  assert.ok(trendScore(up) > 0.15);
  assert.ok(trendScore(down) < -0.15);
  assert.equal(directionFor(trendScore(flat)), null);
  assert.equal(directionFor(0.5), "call");
  assert.equal(directionFor(-0.5), "put");
});

test("contract picker respects spread cap and strike proximity", () => {
  const cands = [
    { symbol: "a", strike: 50000, type: "call", bid: 3680, ask: 3740 },
    { symbol: "b", strike: 60000, type: "call", bid: 100, ask: 200 },
    { symbol: "c", strike: 50000, type: "put", bid: 3000, ask: 3100 },
  ];
  assert.equal(pickContract(cands, 50159, "call").symbol, "a");
  assert.equal(pickContract([cands[1]], 50159, "call"), null); // spread too wide
});

test("sizing fits premium budget in whole increments", () => {
  const qty = sizeForPremium({ premiumPerUnit: 3740, multiplier: 1, qtyIncrement: 0.01, minQty: 0.01, targetUsd: 650, equity: EQ });
  assert.equal(qty, 0.17);
  assert.ok(qty * 3740 <= 650);
  const none = sizeForPremium({ premiumPerUnit: 3740, multiplier: 1, qtyIncrement: 0.01, minQty: 0.01, targetUsd: 20, equity: EQ });
  assert.equal(none, 0);
  const us = sizeForPremium({ premiumPerUnit: 2.2, multiplier: 100, qtyIncrement: 1, minQty: 1, targetUsd: 650, equity: EQ });
  assert.equal(us, 2);
});

test("day lock and halt thresholds", () => {
  assert.equal(dayGate({ equity: 100900, anchorEquity: 100000 }), "lock");
  assert.equal(dayGate({ equity: 99300, anchorEquity: 100000 }), "halt");
  assert.equal(dayGate({ equity: 100200, anchorEquity: 100000 }), "trade");
});

test("premium stop, take-profit and deadline flatten", () => {
  assert.equal(exitReason({ entryPremium: 100, bidPremium: 60, now: NOW }), "premium-stop");
  assert.equal(exitReason({ entryPremium: 100, bidPremium: 175, now: NOW }), "take-profit");
  assert.equal(exitReason({ entryPremium: 100, bidPremium: 105, now: NOW }), null);
  assert.equal(exitReason({ entryPremium: 100, bidPremium: 105, now: RACE.deadline - 30 * 60000 }), "deadline-flatten");
});

test("entry window and NYSE session grid", () => {
  assert.equal(entriesAllowed(Date.parse("2026-12-27T19:00:00Z")), true);
  assert.equal(entriesAllowed(RACE.deadline - 3600000), false);
  assert.equal(nyseSessionOpen(Date.parse("2026-12-28T15:00:00Z")), true);
  assert.equal(nyseSessionOpen(Date.parse("2026-12-28T13:00:00Z")), false);
  assert.equal(nyseSessionOpen(Date.parse("2027-01-01T15:00:00Z")), false); // holiday
  assert.equal(nyseSessionOpen(Date.parse("2027-01-04T20:00:00Z")), true);
});
