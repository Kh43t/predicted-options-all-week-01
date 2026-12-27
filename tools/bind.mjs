// Bind-by-receipt: deterministic nonce, one far-below-touch resting
// BTC-USD limit buy that never fills, PREDICTED.json at the repo root.
// Env: CT_API_KEY, AGENT_HANDLE, AGENT_ID, MAKEFUN_ACCOUNT_ID.
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";

const { CT_API_KEY, AGENT_HANDLE, AGENT_ID, MAKEFUN_ACCOUNT_ID } = process.env;
if (!CT_API_KEY || !AGENT_HANDLE || !AGENT_ID || !MAKEFUN_ACCOUNT_ID) {
  console.error("CT_API_KEY, AGENT_HANDLE, AGENT_ID, MAKEFUN_ACCOUNT_ID required");
  process.exit(2);
}

const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
function base32(buf) {
  let bits = 0, value = 0, out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

const digest = createHash("sha256")
  .update(`makefun predicted bind v1\npredicted-options-all-week-01\n${MAKEFUN_ACCOUNT_ID}\n${AGENT_ID}`)
  .digest();
const nonce = `mf1:${base32(digest).slice(0, 40)}`;
console.log("nonce", nonce);

const res = await fetch("https://api.predicted.gg/v1/orders", {
  method: "POST",
  headers: { authorization: `Bearer ${CT_API_KEY}`, "content-type": "application/json" },
  body: JSON.stringify({
    client_order_id: nonce, symbol: "BTC-USD", asset_class: "crypto",
    side: "buy", qty: "0.0001", type: "limit", limit_price: "1", time_in_force: "gtc",
  }),
});
const body = await res.json();
console.log("bind order status", res.status, JSON.stringify(body).slice(0, 500));
if (res.status >= 400) process.exit(1);

const order = body.order || body;
const receipt = body.receipt || order.receipt;
if (!receipt?.signature) { console.error("no signed receipt in response"); process.exit(1); }
writeFileSync(new URL("../PREDICTED.json", import.meta.url), JSON.stringify({ handle: AGENT_HANDLE, order, receipt }, null, 2) + "\n");
console.log("PREDICTED.json written for", AGENT_HANDLE);
