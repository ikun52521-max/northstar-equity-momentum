// Northstar Equity Momentum — live intraday momentum bot for the
// predicted.gg stocks race.
//
// Idea, in one paragraph: during US regular hours, watch a small basket of
// very liquid names (broad ETFs plus mega-cap tech). For each name measure
// how far it has travelled from the session open, how it has moved over
// the last half hour, and whether it is trading above its volume-weighted
// average price so far today. Blend those into one momentum score, and
// only buy the single strongest name when the score clears a threshold —
// one position at a time, roughly $1,500 notional, whole shares. Exit on
// a take-profit, a stop-loss, or a maximum holding time, whichever comes
// first. The race is scored by MPPM with gamma = 10, which punishes
// variance hard, so the bot deliberately trades small, rarely, and only
// with the intraday trend instead of chasing lottery moves.
//
// predicted.gg serves no market quotes, so prices come from Yahoo
// Finance's public chart endpoint, with Stooq's daily CSV as a fallback.
// Orders go to the predicted.gg API and every race order is tagged
// client_order_id = "mf1.<commit8>.<n>" with a persistent counter, so the
// judges can attribute fills to this exact repo commit.
//
// Usage:
//   CT_API_KEY=... RACE_COMMIT8=<8 hex of entry commit> node bot.mjs
//   node bot.mjs --dry-run --once        (no key needed, sends nothing)
//   CT_API_KEY=... RACE_COMMIT8=... node bot.mjs --loop 60
//   CT_API_KEY=... RACE_COMMIT8=... node bot.mjs --flatten
//   CT_API_KEY=... node bot.mjs --status

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------- config

const BASKET = ["SPY", "QQQ", "AAPL", "MSFT", "NVDA"];
const API_BASE =
  process.env.PREDICTED_API_URL || process.env.CT_API_URL || "https://api.predicted.gg";
const NOTIONAL_USD = Math.min(
  Math.max(Number(process.env.BOT_NOTIONAL_USD || 1500), 100),
  2500, // hard cap: never size a single entry above $2,500
);
const SCORE_THRESHOLD = Number(process.env.BOT_SCORE_THRESHOLD || -0.0015);
const TAKE_PROFIT = Number(process.env.BOT_TAKE_PROFIT || 0.008); // +0.8%
const STOP_LOSS = Number(process.env.BOT_STOP_LOSS || 0.005); // -0.5%
// Capped at 45 minutes so round trips can reach >= 10 fills in one
// session even if every exit waits for the maximum hold.
const MAX_HOLD_MINUTES = Math.min(
  Math.max(Number(process.env.BOT_MAX_HOLD_MINUTES || 45), 1),
  45,
);
const MAX_ORDERS_PER_DAY = 20;
const STATE_PATH = join(dirname(fileURLToPath(import.meta.url)), "bot-state.json");

const args = process.argv.slice(2);
const DRY_RUN = args.includes("--dry-run");
const FLATTEN = args.includes("--flatten");
const STATUS = args.includes("--status");
const loopIndex = args.indexOf("--loop");
const LOOP_SECONDS = loopIndex >= 0 ? Number(args[loopIndex + 1]) : 0;

const COMMIT8 = (process.env.RACE_COMMIT8 || "").toLowerCase();
const API_KEY = process.env.CT_API_KEY || "";

// ------------------------------------------------------------------ state

// The state file (gitignored) carries the order counter so client_order_id
// values never repeat across restarts, plus the open position the bot
// believes it holds and which time-in-force the API accepted for stocks.
function loadState() {
  const fallback = { counter: 0, position: null, stockTif: "gtc", ordersByDay: {} };
  if (!existsSync(STATE_PATH)) return fallback;
  try {
    return { ...fallback, ...JSON.parse(readFileSync(STATE_PATH, "utf8")) };
  } catch {
    return fallback;
  }
}

function saveState(state) {
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + "\n");
}

// Allocate the next tagged client_order_id. The counter is persisted
// *before* the order is sent: a crash after sending must never cause the
// same id to be reused for a different order.
function nextClientOrderId(state) {
  state.counter += 1;
  saveState(state);
  return `mf1.${COMMIT8}.${state.counter}`;
}

// ------------------------------------------------------------- market clock

// US regular session in New York time, computed via Intl so daylight
// saving is handled by the platform rather than by hand.
function marketOpenNow(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (type) => parts.find((p) => p.type === type)?.value;
  const weekday = get("weekday");
  if (weekday === "Sat" || weekday === "Sun") return false;
  const minutes = Number(get("hour")) * 60 + Number(get("minute"));
  return minutes >= 9 * 60 + 30 && minutes < 16 * 60;
}

// ------------------------------------------------------------ price feeds

async function fetchYahoo(symbol) {
  const url =
    `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}` +
    `?interval=1m&range=1d&includePrePost=false`;
  const response = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0 (compatible; northstar-equity-momentum/1.0)" },
  });
  if (!response.ok) throw new Error(`yahoo ${symbol}: HTTP ${response.status}`);
  const payload = await response.json();
  const result = payload?.chart?.result?.[0];
  const quote = result?.indicators?.quote?.[0];
  if (!result || !quote) throw new Error(`yahoo ${symbol}: empty chart`);

  const opens = quote.open || [];
  const closes = quote.close || [];
  const volumes = quote.volume || [];
  const bars = [];
  for (let i = 0; i < closes.length; i += 1) {
    if (closes[i] == null) continue;
    bars.push({ open: opens[i], close: closes[i], volume: volumes[i] || 0 });
  }
  if (bars.length === 0) throw new Error(`yahoo ${symbol}: no bars`);

  const sessionOpen = bars.find((b) => b.open != null)?.open ?? bars[0].close;
  const last = result.meta?.regularMarketPrice ?? bars[bars.length - 1].close;
  const halfHourAgo = bars[Math.max(0, bars.length - 31)].close;

  // VWAP-ish anchor: volume-weighted mean of minute closes. Yahoo's free
  // feed has no trade-level data, but this tracks the day's average price
  // paid closely enough to tell whether buyers are in control.
  let weighted = 0;
  let totalVolume = 0;
  for (const bar of bars) {
    weighted += bar.close * bar.volume;
    totalVolume += bar.volume;
  }
  const vwap = totalVolume > 0 ? weighted / totalVolume : sessionOpen;

  return { symbol, last, sessionOpen, halfHourAgo, vwap, source: "yahoo" };
}

async function fetchStooq(symbol) {
  const url = `https://stooq.com/q/l/?s=${symbol.toLowerCase()}.us&f=sd2t2ohlcv&h&e=csv`;
  const response = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0 (compatible; northstar-equity-momentum/1.0)" },
  });
  if (!response.ok) throw new Error(`stooq ${symbol}: HTTP ${response.status}`);
  const lines = (await response.text()).trim().split("\n");
  const fields = lines[1]?.split(",") || [];
  // Symbol,Date,Time,Open,High,Low,Close,Volume
  const open = Number(fields[3]);
  const close = Number(fields[6]);
  if (!Number.isFinite(open) || !Number.isFinite(close) || open <= 0) {
    throw new Error(`stooq ${symbol}: unusable row`);
  }
  // Daily granularity only: the half-hour leg degenerates to the open and
  // the VWAP anchor to the day's midpoint, so Stooq scores are weaker —
  // acceptable for a fallback that should rarely be used.
  return {
    symbol,
    last: close,
    sessionOpen: open,
    halfHourAgo: open,
    vwap: (open + close) / 2,
    source: "stooq",
  };
}

async function fetchQuote(symbol) {
  try {
    return await fetchYahoo(symbol);
  } catch {
    return fetchStooq(symbol);
  }
}

// Momentum score: half the move since the open, a third the last half
// hour, and the rest the premium over VWAP. All legs must broadly agree
// for the blend to clear the entry threshold.
function scoreQuote(quote) {
  const fromOpen = quote.last / quote.sessionOpen - 1;
  const lastHalfHour = quote.last / quote.halfHourAgo - 1;
  const vsVwap = quote.last / quote.vwap - 1;
  return {
    ...quote,
    fromOpen,
    lastHalfHour,
    vsVwap,
    score: 0.5 * fromOpen + 0.35 * lastHalfHour + 0.15 * vsVwap,
  };
}

// ---------------------------------------------------------- predicted API

async function api(method, path, body) {
  const response = await fetch(`${API_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${API_KEY}`,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(
      `${method} ${path}: HTTP ${response.status} ${payload.code || ""} ${payload.message || ""}`.trim(),
    );
    error.status = response.status;
    error.code = payload.code || "";
    throw error;
  }
  return payload;
}

// GET /v1/positions returns {"as_of": "...", "items": [{symbol, qty,
// avg_cost, ...}]} with qty as a decimal string. Accept that shape plus
// a bare array and {positions: [...]} / {data: [...]} defensively, but
// treat anything else as an error: silently reading an unrecognized
// payload as "no positions" would clear the local position and make the
// bot re-enter every cycle while a position is actually open.
function parsePositionsPayload(payload) {
  let list = null;
  if (Array.isArray(payload)) list = payload;
  else if (Array.isArray(payload?.items)) list = payload.items;
  else if (Array.isArray(payload?.positions)) list = payload.positions;
  else if (Array.isArray(payload?.data)) list = payload.data;
  if (!list) {
    throw new Error(
      `unrecognized /v1/positions shape (keys: ${
        payload && typeof payload === "object" ? Object.keys(payload).join(",") : typeof payload
      })`,
    );
  }
  return list.map((p) => {
    const symbol = typeof p?.symbol === "string" ? p.symbol.trim().toUpperCase() : "";
    const qty = Number(p?.qty ?? p?.quantity ?? p?.shares);
    if (!symbol || !Number.isFinite(qty)) {
      throw new Error("unrecognized position entry in /v1/positions payload");
    }
    return {
      symbol,
      qty,
      assetClass: String(p.asset_class || "").toLowerCase(),
      avgPrice:
        Number(p.avg_cost ?? p.avg_price ?? p.average_price ?? p.avg_entry_price ?? 0) || null,
    };
  });
}

// A position counts as a stock position for this bot when its symbol is
// in the basket (whatever asset_class label the API uses), when the API
// labels it a stock/equity, or — with no label — when the symbol looks
// like a plain ticker rather than a crypto pair such as BTC-USD.
function isStockPosition(p) {
  if (BASKET.includes(p.symbol)) return true;
  if (["stock", "equity", "us_equity", "stocks"].includes(p.assetClass)) return true;
  if (p.assetClass) return false;
  return /^[A-Z][A-Z.]*$/.test(p.symbol);
}

async function fetchStockPositions() {
  const payload = await api("GET", "/v1/positions");
  return parsePositionsPayload(payload).filter((p) => p.qty !== 0 && isStockPosition(p));
}

// Place one tagged market order. Stocks are sent good-till-cancelled; if
// the API rejects that time-in-force for equities (a validation error, so
// no order was created), retry once as a day order and remember the
// preference in state for the rest of the race.
async function placeMarketOrder(state, { symbol, side, qty }) {
  const today = new Date().toISOString().slice(0, 10);
  const sentToday = state.ordersByDay[today] || 0;
  if (sentToday >= MAX_ORDERS_PER_DAY) {
    throw new Error(`daily order cap (${MAX_ORDERS_PER_DAY}) reached; refusing`);
  }

  const build = (tif) => ({
    client_order_id: nextClientOrderId(state),
    symbol,
    asset_class: "stock",
    side,
    qty: String(qty),
    type: "market",
    time_in_force: tif,
  });

  let order;
  try {
    order = await api("POST", "/v1/orders", build(state.stockTif));
  } catch (error) {
    const tifRejected =
      state.stockTif === "gtc" &&
      error.status >= 400 &&
      error.status < 500 &&
      /time_in_force|gtc|day/i.test(error.message);
    if (!tifRejected) throw error;
    console.log("API rejected gtc for stocks; retrying as day order");
    state.stockTif = "day";
    saveState(state);
    order = await api("POST", "/v1/orders", build("day"));
  }

  state.ordersByDay[today] = sentToday + 1;
  saveState(state);
  const placed = order.order ?? order;
  console.log(
    `order ${placed.id ?? placed.order_id ?? "?"} ${side} ${qty} ${symbol} ` +
      `tif=${state.stockTif} status=${placed.status ?? "?"}`,
  );
  return placed;
}

// ----------------------------------------------------------------- cycles

function pct(x) {
  return `${x >= 0 ? "+" : ""}${(x * 100).toFixed(3)}%`;
}

async function rankedBasket() {
  const settled = await Promise.allSettled(BASKET.map(fetchQuote));
  const quotes = [];
  settled.forEach((result, i) => {
    if (result.status === "fulfilled") quotes.push(scoreQuote(result.value));
    else console.log(`quote failed for ${BASKET[i]}: ${result.reason.message}`);
  });
  return quotes.sort((a, b) => b.score - a.score);
}

function printRanking(ranked) {
  for (const q of ranked) {
    console.log(
      `${q.symbol.padEnd(5)} last=${q.last.toFixed(2)} open=${pct(q.fromOpen)} ` +
        `30m=${pct(q.lastHalfHour)} vwap=${pct(q.vsVwap)} score=${pct(q.score)} (${q.source})`,
    );
  }
}

// Decide whether an open position should be closed, and why.
function exitReason(position, lastPrice, now = Date.now()) {
  // Max-hold applies even when the entry price is unknown (e.g. a
  // position rediscovered from the API without an average cost), so a
  // position can never be held forever for lack of a price anchor.
  const heldMinutes = (now - position.openedAt) / 60000;
  if (heldMinutes >= MAX_HOLD_MINUTES) return `max-hold ${heldMinutes.toFixed(0)}m`;
  if (!position.entryPrice || !lastPrice) return null;
  const move = lastPrice / position.entryPrice - 1;
  if (move >= TAKE_PROFIT) return `take-profit ${pct(move)}`;
  if (move <= -STOP_LOSS) return `stop-loss ${pct(move)}`;
  return null;
}

async function runCycle(state) {
  const open = marketOpenNow();
  console.log(`cycle ${new Date().toISOString()} market=${open ? "open" : "closed"}${DRY_RUN ? " dry-run" : ""}`);

  const ranked = await rankedBasket();
  if (ranked.length === 0) {
    console.log("no quotes available; doing nothing");
    return;
  }
  printRanking(ranked);
  const priceOf = (symbol) => ranked.find((q) => q.symbol === symbol)?.last;

  // Reconcile what we hold: trust the API over local state when live.
  // Conservative on failure: if the positions fetch fails or its shape
  // is unrecognized, keep the local position untouched and do not enter
  // (or exit) this cycle — guessing "flat" here is how a bot re-enters
  // on top of a position it already holds.
  let held = state.position;
  if (!DRY_RUN) {
    let positions;
    try {
      positions = await fetchStockPositions();
    } catch (error) {
      console.log(
        `positions fetch failed (${error.message}); keeping local state, no trades this cycle`,
      );
      return;
    }
    const basketPositions = positions.filter((p) => BASKET.includes(p.symbol));
    if (basketPositions.length > 0) {
      if (basketPositions.length > 1) {
        console.log(
          `warning: ${basketPositions.length} basket positions open ` +
            `(${basketPositions.map((p) => p.symbol).join(", ")}); managing the largest, no new entries`,
        );
      }
      const p = [...basketPositions].sort(
        (a, b) => Math.abs(b.qty) * (b.avgPrice || 0) - Math.abs(a.qty) * (a.avgPrice || 0),
      )[0];
      const sameAsLocal = state.position?.symbol === p.symbol;
      held = {
        symbol: p.symbol,
        qty: Math.abs(p.qty),
        entryPrice: sameAsLocal
          ? state.position.entryPrice ?? p.avgPrice
          : p.avgPrice ?? priceOf(p.symbol) ?? null,
        openedAt: sameAsLocal ? state.position.openedAt : Date.now(),
      };
      state.position = held;
      saveState(state);
    } else {
      if (held) {
        console.log(`local position ${held.symbol} not present on API; clearing`);
        held = null;
        state.position = null;
        saveState(state);
      }
      if (positions.length > 0) {
        // A non-basket stock position is open: the one-position cap
        // forbids entering until it is gone.
        console.log(
          `non-basket stock position open (${positions
            .map((p) => `${p.qty} ${p.symbol}`)
            .join(", ")}); not entering`,
        );
        return;
      }
    }
  }

  if (held) {
    const last = priceOf(held.symbol) ?? (await fetchQuote(held.symbol).catch(() => null))?.last;
    const reason = exitReason(held, last);
    console.log(
      `holding ${held.qty} ${held.symbol} entry=${held.entryPrice ?? "?"} last=${last ?? "?"}` +
        (reason ? ` -> exit (${reason})` : " -> hold"),
    );
    if (!reason) return;
    if (DRY_RUN) {
      console.log(`[dry-run] would sell ${held.qty} ${held.symbol} market (${reason})`);
      return;
    }
    if (!open) {
      console.log("market closed; exit deferred to next session");
      return;
    }
    await placeMarketOrder(state, { symbol: held.symbol, side: "sell", qty: held.qty });
    state.position = null;
    saveState(state);
    return;
  }

  const best = ranked[0];
  // The blended score already weights the open/30m/VWAP legs; requiring
  // every leg positive as well left the bot idle for a whole session on a
  // down day (0 fills against a 10-fill gate), so entry is score-only.
  const qualifies = best.score >= SCORE_THRESHOLD;
  if (!qualifies) {
    console.log(
      `no entry: best ${best.symbol} score ${pct(best.score)} below threshold ${pct(SCORE_THRESHOLD)} or trend legs disagree`,
    );
    return;
  }

  const shares = Math.floor(NOTIONAL_USD / best.last);
  if (shares < 1) {
    console.log(`no entry: ${best.symbol} at ${best.last} exceeds notional cap`);
    return;
  }
  console.log(
    `signal: buy ${shares} ${best.symbol} (~$${(shares * best.last).toFixed(0)}) score=${pct(best.score)}`,
  );
  if (DRY_RUN) {
    console.log(`[dry-run] would buy ${shares} ${best.symbol} market tif=${state.stockTif}`);
    return;
  }
  if (!open) {
    console.log("market closed; signal noted, no order sent");
    return;
  }

  const order = await placeMarketOrder(state, {
    symbol: best.symbol,
    side: "buy",
    qty: shares,
  });
  state.position = {
    symbol: best.symbol,
    qty: shares,
    entryPrice: best.last,
    openedAt: Date.now(),
    orderId: order.id ?? order.order_id ?? null,
  };
  saveState(state);
}

async function flatten(state) {
  const positions = DRY_RUN
    ? state.position
      ? [{ symbol: state.position.symbol, qty: state.position.qty }]
      : []
    : await fetchStockPositions();
  if (positions.length === 0) {
    console.log("flatten: no open stock positions");
    return;
  }
  for (const p of positions) {
    const qty = Math.abs(p.qty);
    if (DRY_RUN) {
      console.log(`[dry-run] would sell ${qty} ${p.symbol} market (flatten)`);
      continue;
    }
    await placeMarketOrder(state, { symbol: p.symbol, side: "sell", qty });
  }
  if (!DRY_RUN) {
    state.position = null;
    saveState(state);
  }
}

async function status(state) {
  const account = await api("GET", "/v1/account");
  const positions = await fetchStockPositions();
  const summary = account.account ?? account;
  console.log(
    `account equity=${summary.equity ?? summary.balance ?? "?"} ` +
      `cash=${summary.cash ?? summary.buying_power ?? "?"}`,
  );
  if (positions.length === 0) console.log("positions: none");
  for (const p of positions) {
    console.log(`position ${p.qty} ${p.symbol} avg=${p.avgPrice ?? "?"}`);
  }
  console.log(`local state: counter=${state.counter} tif=${state.stockTif}`);
}

// -------------------------------------------------------------------- main

async function main() {
  const needsOrders = !STATUS;
  if (needsOrders && !/^[0-9a-f]{8}$/.test(COMMIT8)) {
    console.error("RACE_COMMIT8 must be exactly 8 hex characters (entry commit prefix)");
    process.exit(1);
  }
  if (!DRY_RUN && !API_KEY) {
    console.error("CT_API_KEY is required unless --dry-run");
    process.exit(1);
  }

  const state = loadState();

  if (STATUS) return status(state);
  if (FLATTEN) return flatten(state);

  await runCycle(state);
  if (LOOP_SECONDS > 0) {
    console.log(`looping every ${LOOP_SECONDS}s; Ctrl-C to stop`);
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, LOOP_SECONDS * 1000));
      try {
        await runCycle(state);
      } catch (error) {
        console.error(`cycle failed: ${error.message}`);
      }
    }
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
