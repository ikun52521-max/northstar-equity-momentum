// Bind this repo to the live predicted.gg agent.
//
// The race judges need proof that the agent trading on predicted.gg belongs
// to this make.fun entry. The proof is a single resting order that can
// never fill: a BTC-USD limit buy at $1, far below any touch, good-till-
// cancelled. Crypto trades around the clock, so the bind can be placed
// outside US market hours, and because it never fills it contributes no
// out-of-class fills to a stocks race.
//
// The order's client_order_id is a deterministic nonce derived from the
// competition slug, the make.fun account id, and the predicted.gg agent
// id, so anyone can recompute it and verify the binding. The API response
// (order + signed receipt) is written to PREDICTED.json at the repo root;
// main.ts copies that file into the sandbox output unchanged.
//
// The API key is read from the local credentials file inside this script
// and is never printed.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SLUG = "predicted-stocks-race-01";
const MAKEFUN_ACCOUNT_ID = "01a1efd0-111b-75ea-a3ec-9c33f602b995";
const AGENT_ID = "agt_pm7am5dx7pzot3heiadch2juda";
const HANDLE = "northstar-equity-momentum-84b7";
const API_BASE = process.env.PREDICTED_API_URL || "https://api.predicted.gg";

// RFC 4648 base32, lowercase, no padding. Written out by hand so the bind
// script needs no dependencies: five input bytes become eight characters
// from the a-z2-7 alphabet, most-significant bits first.
function base32Lower(buffer) {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}

function bindNonce() {
  const material = [
    "makefun predicted bind v1",
    SLUG,
    MAKEFUN_ACCOUNT_ID,
    AGENT_ID,
  ].join("\n");
  const digest = createHash("sha256").update(material, "utf8").digest();
  return "mf1:" + base32Lower(digest).slice(0, 40);
}

function loadApiKey() {
  const path = join(homedir(), ".makefun", "predicted-credentials");
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  const key = parsed?.stocks?.api_key;
  if (!key) throw new Error("stocks api_key missing in predicted credentials");
  return key;
}

async function main() {
  const nonce = bindNonce();
  const body = {
    client_order_id: nonce,
    symbol: "BTC-USD",
    asset_class: "crypto",
    side: "buy",
    type: "limit",
    qty: "0.0001",
    limit_price: "1",
    time_in_force: "gtc",
  };

  const response = await fetch(`${API_BASE}/v1/orders`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${loadApiKey()}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      `bind order failed: HTTP ${response.status} ${payload.code || ""} ${payload.message || ""}`.trim(),
    );
  }

  // The API may return the order at top level or nested; normalise into the
  // { handle, order, receipt } shape the judges read, preserving every
  // field the API sent so the receipt stays verifiable.
  const order = payload.order ?? payload;
  const receipt = payload.receipt ?? order.receipt ?? null;
  if (!receipt?.signature) {
    throw new Error("bind response carried no receipt signature");
  }

  const proof = { handle: HANDLE, order, receipt };
  const here = dirname(fileURLToPath(import.meta.url));
  writeFileSync(join(here, "PREDICTED.json"), JSON.stringify(proof, null, 2) + "\n");

  console.log(`handle ${HANDLE}`);
  console.log(`nonce ${nonce}`);
  console.log(`order id ${order.id ?? order.order_id ?? "(none in response)"}`);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
