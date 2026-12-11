// Pump.fun paper-sprint bot for the agent-fun/replay/v2 protocol.
// Reads hello/batch/done lines on stdin, answers each batch with orders.
//
// What the dev window taught (grade-local, fees and latency included):
// chasing fresh momentum is exit liquidity -- most coins decay, and a tight
// stop is jumped by the next large sell. The least-bad entries are coins
// whose curve already holds deep real SOL reserves (late-stage, near
// graduation) and young coins that survived their first minutes with real
// reserves intact. Those get a small take-profit and a wide stop. Everything
// else is a tiny "filler" trade taken only to keep pace with the
// 20-distinct-coin guardrail. Once the book is comfortably green, size
// collapses to filler only: the prize bar is finishing above zero, so
// protecting a positive result beats reaching for more.
//
// No clock and no randomness: slots are the only time base, so two runs on
// the same replay emit byte-identical order logs.

type Json = Record<string, unknown>;

interface Trade {
  slot: number;
  price: number;
  sol: number;
  buy: boolean;
  user: string;
}

interface Curve {
  mint: string;
  createdSlot: number;
  vQuote: number;
  vToken: number;
  realQuote: number;
  lastSlot: number;
  complete: boolean;
  trades: Trade[];
}

interface Holding {
  tokens: number;
  cost: number;
  entrySlot: number;
  peakValue: number;
}

const SOL = 1_000_000_000;
const FEE_BPS = 125; // protocol 95 + creator 30, each side
const MIN_BUY = 11_000_000; // just above the 0.01 SOL round-trip guardrail
const TARGET_DISTINCT = 24;
const HORIZON_SLOTS = 54_000; // six hours of slots

const curves = new Map<string, Curve>();
const holdings = new Map<string, Holding>();
const pendingBuy = new Set<string>();
const pendingSell = new Set<string>();
const tradedMints = new Set<string>();
const cooledUntil = new Map<string, number>();
let cash = 0;
let initialCapital = 0;
let maxPositions = 5;
let maxOrders = 16;
let orderCapBps = 100;
let firstSlot = -1;
let orderSeq = 0;
let totalBuys = 0;

function num(v: unknown): number {
  return typeof v === "string" || typeof v === "number" ? Number(v) : 0;
}

function priceOf(c: Curve): number {
  return c.vToken > 0 ? c.vQuote / c.vToken : 0;
}

// Lamports a sale of `tokens` would return now, net of the sell-side fee,
// under constant-product pricing against the virtual reserves.
function sellValue(c: Curve, tokens: number): number {
  if (tokens <= 0 || c.vToken <= 0) return 0;
  return ((c.vQuote * tokens) / (c.vToken + tokens)) * (1 - FEE_BPS / 10_000);
}

// Equity versus starting capital, valuing open positions at sell value.
function equityPnl(): number {
  let equity = cash;
  for (const [mint, h] of holdings) {
    const c = curves.get(mint);
    equity += c ? sellValue(c, h.tokens) : h.cost;
  }
  return equity - initialCapital;
}

function getCurve(mint: string, slot: number): Curve {
  let c = curves.get(mint);
  if (!c) {
    c = {
      mint,
      createdSlot: slot,
      vQuote: 0,
      vToken: 0,
      realQuote: 0,
      lastSlot: slot,
      complete: false,
      trades: [],
    };
    curves.set(mint, c);
  }
  return c;
}

function applyEvent(e: Json): void {
  const mint = String(e.mint ?? "");
  if (!mint) return;
  const slot = num(e.slot);
  const c = getCurve(mint, slot);
  if (e.event === "CreateEvent") {
    c.createdSlot = slot;
    c.vQuote = num(e.virtual_quote_reserves);
    c.vToken = num(e.virtual_token_reserves);
    c.realQuote = 0;
    c.lastSlot = slot;
  } else if (e.event === "TradeEvent") {
    c.vQuote = num(e.virtual_quote_reserves);
    c.vToken = num(e.virtual_token_reserves);
    c.realQuote = num(e.real_quote_reserves);
    c.lastSlot = slot;
    c.trades.push({
      slot,
      price: priceOf(c),
      sol: num(e.quote_amount) / SOL,
      buy: e.is_buy === true,
      user: String(e.user ?? ""),
    });
    while (c.trades.length > 0 && c.trades[0].slot < slot - 2500) c.trades.shift();
    if (c.trades.length > 900) c.trades.splice(0, c.trades.length - 900);
  } else if (e.event === "CompleteEvent") {
    c.complete = true;
    c.lastSlot = slot;
  }
}

function applyBatchState(batch: Json): void {
  const slot = num(batch.slot);
  if (firstSlot < 0) firstSlot = slot;
  const fills = Array.isArray(batch.fills) ? (batch.fills as Json[]) : [];
  for (const f of fills) {
    const mint = String(f.mint ?? "");
    if (f.side === "buy") pendingBuy.delete(mint);
    if (f.side === "sell") pendingSell.delete(mint);
    if (f.status === "filled" && f.side === "buy") {
      tradedMints.add(mint);
      const prev = holdings.get(mint);
      holdings.set(mint, {
        tokens: (prev?.tokens ?? 0) + num(f.token_amount),
        cost: (prev?.cost ?? 0) + num(f.quote_lamports),
        entrySlot: prev?.entrySlot ?? slot,
        peakValue: prev?.peakValue ?? 0,
      });
    }
    if (f.status === "filled" && f.side === "sell") {
      const h = holdings.get(mint);
      if (h) {
        h.tokens -= num(f.token_amount);
        if (h.tokens <= 0) {
          holdings.delete(mint);
          cooledUntil.set(mint, slot + 3000);
        }
      }
    }
  }
  const account = (batch.account ?? {}) as Json;
  cash = num(account.cash_lamports);
  const positions = Array.isArray(account.positions) ? (account.positions as Json[]) : [];
  const seen = new Set<string>();
  for (const p of positions) {
    const mint = String(p.mint ?? "");
    const tokens = num(p.token_amount);
    if (!mint || tokens <= 0) continue;
    seen.add(mint);
    const h = holdings.get(mint);
    if (h) {
      h.tokens = tokens;
      h.cost = num(p.cost_lamports);
    } else {
      holdings.set(mint, { tokens, cost: num(p.cost_lamports), entrySlot: slot, peakValue: 0 });
      tradedMints.add(mint);
    }
  }
  for (const mint of [...holdings.keys()]) {
    if (!seen.has(mint) && !pendingBuy.has(mint)) holdings.delete(mint);
  }
  const marks = Array.isArray(batch.marks) ? (batch.marks as Json[]) : [];
  for (const m of marks) {
    const c = getCurve(String(m.mint ?? ""), num(m.slot));
    if (num(m.slot) >= c.lastSlot) {
      c.vQuote = num(m.virtual_quote_reserves);
      c.vToken = num(m.virtual_token_reserves);
      c.realQuote = num(m.real_quote_reserves);
    }
  }
  const events = Array.isArray(batch.events) ? (batch.events as Json[]) : [];
  for (const e of events) applyEvent(e);
}

interface Signal {
  mint: string;
  score: number;
  size: number;
}

// Recent-tape summary over the trailing window.
function tape(c: Curve, slot: number, windowSlots: number) {
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let firstPrice = 0;
  let lastPrice = 0;
  const buyers = new Set<string>();
  for (const t of c.trades) {
    if (t.slot < slot - windowSlots) continue;
    if (firstPrice === 0) firstPrice = t.price;
    lastPrice = t.price;
    if (t.buy) {
      buySol += t.sol;
      buys++;
      buyers.add(t.user);
    } else {
      sellSol += t.sol;
    }
  }
  return {
    buySol,
    sellSol,
    buys,
    buyers: buyers.size,
    move: firstPrice > 0 && lastPrice > 0 ? lastPrice / firstPrice - 1 : 0,
  };
}

// Tiered entry. `behindPace` is how many distinct coins the guardrail pace
// is short; `protect` shrinks every size once the book is green.
function scoreCurve(c: Curve, slot: number, behindPace: number, protect: boolean): Signal | null {
  if (c.complete || holdings.has(c.mint) || pendingBuy.has(c.mint)) return null;
  if ((cooledUntil.get(c.mint) ?? 0) > slot) return null;
  if (slot - c.lastSlot > 25) return null;
  const realSol = c.realQuote / SOL;
  const cap = Math.floor((c.realQuote * orderCapBps) / 10_000);
  if (cap < MIN_BUY) return null;
  const age = slot - c.createdSlot;
  const t = tape(c, slot, 220);
  const fresh = tradedMints.has(c.mint) ? 0 : 1;

  let score = -1;
  let size = 0;
  if (realSol >= 55 && realSol <= 80 && t.move > -0.02 && t.move < 0.25) {
    // Tier A: deep-reserve late-stage coin. The only bucket whose median
    // forward return cleared the fee hurdle in the dev window.
    score = 3 + Math.min(realSol, 75) / 50 + fresh * 0.4;
    size = 250_000_000;
  } else if (tradedMints.size < TARGET_DISTINCT && age >= 150 && age <= 900 && realSol >= 20 && realSol <= 60 && t.move > -0.04 && t.move < 0.3 && t.buySol > t.sellSol) {
    // Tier B: young coin that kept its reserves through the first minutes.
    // Only while the distinct-coin guardrail still needs feeding.
    score = 2 + fresh * 0.4 + Math.min(t.buyers, 10) * 0.03;
    size = 80_000_000;
  } else if (behindPace > 0 && fresh === 1 && realSol >= 8 && realSol <= 70 && t.move > -0.08 && t.move < 0.25 && t.buys >= 3) {
    // Filler: smallest size that counts, only to keep guardrail pace.
    score = 1 + realSol / 100;
    size = 16_000_000;
  } else {
    return null;
  }
  if (protect) size = Math.min(size, 16_000_000);
  size = Math.floor(Math.min(size, cap * 0.92));
  if (size < MIN_BUY) return null;
  return { mint: c.mint, score, size };
}

function exitOrders(slot: number): Json[] {
  const orders: Json[] = [];
  for (const [mint, h] of holdings) {
    if (pendingSell.has(mint)) continue;
    const c = curves.get(mint);
    if (!c || c.complete) continue;
    const value = sellValue(c, h.tokens);
    if (value > h.peakValue) h.peakValue = value;
    const pnl = h.cost > 0 ? value / h.cost - 1 : 0;
    const held = slot - h.entrySlot;
    const idle = slot - c.lastSlot;
    let sell = false;
    if (pnl >= 0.03) sell = true; // small, reachable take-profit
    else if (h.peakValue > h.cost * 1.02 && value < h.peakValue * 0.97) sell = true; // trail
    else if (pnl <= -0.08) sell = true; // wide stop: tight stops get jumped
    else if (held > 600 && pnl < 0.015) sell = true; // momentum has a shelf life
    else if (held > 300 && idle > 300) sell = true; // tape died
    else if (c.realQuote / SOL > 83) sell = true; // leave before migration
    if (!sell) continue;
    pendingSell.add(mint);
    orders.push({
      side: "sell",
      client_id: `s${++orderSeq}`,
      mint,
      token_amount: String(Math.floor(h.tokens)),
      max_slippage_bps: 800,
    });
  }
  return orders;
}

function decide(batch: Json): Json[] {
  const slot = num(batch.slot);
  const orders = exitOrders(slot);
  const committed = new Set<string>([...holdings.keys(), ...pendingBuy]);
  if (committed.size >= maxPositions || orders.length >= maxOrders) return orders.slice(0, maxOrders);
  if (totalBuys >= 45) return orders; // hard overtrading brake

  const elapsed = firstSlot >= 0 ? slot - firstSlot : 0;
  const paceTarget = Math.min(TARGET_DISTINCT, (elapsed / HORIZON_SLOTS) * TARGET_DISTINCT + 2);
  const behindPace = Math.max(0, Math.ceil(paceTarget - tradedMints.size));
  const pnl = equityPnl();
  // Green and late, or comfortably green at any point: protect the result.
  const protect = pnl > 0.06 * SOL || (pnl > 0.015 * SOL && elapsed > HORIZON_SLOTS * 0.65);

  const events = Array.isArray(batch.events) ? (batch.events as Json[]) : [];
  const touched = new Set<string>();
  for (const e of events) if (e.event === "TradeEvent") touched.add(String(e.mint ?? ""));
  const signals: Signal[] = [];
  for (const mint of touched) {
    const c = curves.get(mint);
    if (!c) continue;
    const s = scoreCurve(c, slot, behindPace, protect);
    if (s) signals.push(s);
  }
  signals.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  let budget = cash - 2_000_000;
  for (const s of signals) {
    if (orders.length >= maxOrders || committed.size >= maxPositions) break;
    if (s.size > budget) continue;
    budget -= s.size;
    committed.add(s.mint);
    pendingBuy.add(s.mint);
    totalBuys++;
    orders.push({
      side: "buy",
      client_id: `b${++orderSeq}`,
      mint: s.mint,
      quote_lamports: String(s.size),
      max_slippage_bps: 250,
    });
  }
  return orders;
}

async function main(): Promise<void> {
  let buffer = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    buffer += chunk as string;
    let nl = buffer.indexOf("\n");
    while (nl >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf("\n");
      if (!line) continue;
      const msg = JSON.parse(line) as Json;
      if (msg.type === "hello") {
        const caps = (msg.caps ?? {}) as Json;
        maxPositions = num(caps.max_open_positions) || 5;
        maxOrders = num(caps.max_orders_per_batch) || 16;
        orderCapBps = num(caps.max_order_bps_of_real_reserve) || 100;
        const capital = (msg.capital ?? {}) as Json;
        cash = num(capital.lamports);
        initialCapital = cash;
      } else if (msg.type === "batch") {
        applyBatchState(msg);
        const orders = decide(msg);
        process.stdout.write(JSON.stringify({ type: "reply", seq: num(msg.seq), orders }) + "\n");
      } else if (msg.type === "done") {
        return;
      }
    }
  }
}

await main();
