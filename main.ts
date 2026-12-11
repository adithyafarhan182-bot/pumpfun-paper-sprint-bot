// Pump.fun paper-sprint bot: momentum scalper on the agent-fun/replay/v2 protocol.
// Reads hello/batch/done lines on stdin, answers each batch with orders on stdout.
// Strategy: buy coins showing fresh, broad-based buy pressure on a curve that
// already holds real SOL (so the 1%-of-reserve order cap allows a meaningful
// size), then exit on take-profit, a trailing stop, a hard stop, inactivity,
// or a time limit. No randomness, no clock: slots are the only time base, so
// two runs on the same replay produce byte-identical order logs.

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
  vQuote: number; // virtual SOL reserves, lamports
  vToken: number; // virtual token reserves, base units
  realQuote: number; // real SOL reserves, lamports
  lastSlot: number;
  complete: boolean;
  trades: Trade[];
  peakPrice: number;
}

interface Holding {
  tokens: number;
  cost: number; // lamports spent, fees included
  entrySlot: number;
  peakValue: number; // best estimated sell value since entry, lamports
}

const SOL = 1_000_000_000;
const FEE_BPS = 125; // protocol 95 + creator 30, charged on each side
const MIN_BUY = 11_000_000; // just above the 0.01 SOL round-trip guardrail
const MAX_BUY = 650_000_000; // 0.65 SOL ceiling per entry
const TARGET_DISTINCT = 26; // round trips on distinct coins to clear the bar

const curves = new Map<string, Curve>();
const holdings = new Map<string, Holding>();
const pendingBuy = new Set<string>();
const pendingSell = new Set<string>();
const tradedMints = new Set<string>(); // mints with a filled buy
const cooledUntil = new Map<string, number>();
let cash = 0;
let maxPositions = 5;
let maxOrders = 16;
let orderCapBps = 100;
let firstSlot = -1;
let orderSeq = 0;

function num(v: unknown): number {
  return typeof v === "string" || typeof v === "number" ? Number(v) : 0;
}

function priceOf(c: Curve): number {
  return c.vToken > 0 ? c.vQuote / c.vToken : 0;
}

// Estimated lamports received for selling `tokens` into the curve now,
// after the sell-side fee. Constant-product against virtual reserves.
function sellValue(c: Curve, tokens: number): number {
  if (tokens <= 0 || c.vToken <= 0) return 0;
  const gross = (c.vQuote * tokens) / (c.vToken + tokens);
  return gross * (1 - FEE_BPS / 10_000);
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
      peakPrice: 0,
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
    const p = priceOf(c);
    if (p > c.peakPrice) c.peakPrice = p;
    c.trades.push({
      slot,
      price: p,
      sol: num(e.quote_amount) / SOL,
      buy: e.is_buy === true,
      user: String(e.user ?? ""),
    });
    // Keep roughly the last 2500 slots of tape per coin.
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
          cooledUntil.set(mint, slot + 600);
        }
      }
    }
  }
  const account = (batch.account ?? {}) as Json;
  cash = num(account.cash_lamports);
  // Reconcile holdings with the authoritative account snapshot.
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

// Score a coin's recent tape. Returns null when the setup is not worth the
// ~2.5% round-trip fee hurdle. `urgency` (0..1) relaxes the bar late in the
// run while the distinct-coin guardrail is still unmet.
function scoreCurve(c: Curve, slot: number, urgency: number): Signal | null {
  if (c.complete || holdings.has(c.mint) || pendingBuy.has(c.mint)) return null;
  if ((cooledUntil.get(c.mint) ?? 0) > slot) return null;
  const realSol = c.realQuote / SOL;
  if (realSol < 6 || realSol > 78) return null; // cap too small below, migration risk above
  if (slot - c.lastSlot > 25) return null; // tape must be live right now
  const cap = Math.floor((c.realQuote * orderCapBps) / 10_000);
  if (cap < MIN_BUY) return null;

  const windowSlots = 220; // ~90 seconds of slots
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let sells = 0;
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
      sells++;
    }
  }
  if (buys < 4 || firstPrice <= 0 || lastPrice <= 0) return null;
  const move = lastPrice / firstPrice - 1;
  const netFlow = buySol - sellSol;
  const flowRatio = buySol / Math.max(0.001, buySol + sellSol);

  // Core momentum gates, eased only by guardrail urgency.
  const minMove = 0.025 - 0.015 * urgency;
  const minFlow = 1.2 - 0.8 * urgency; // SOL of net buying in the window
  if (move < minMove || move > 0.45) return null; // too flat, or already parabolic
  if (netFlow < minFlow) return null;
  if (flowRatio < 0.68 - 0.1 * urgency) return null;
  if (buyers.size < 3) return null; // one wallet painting the tape is not demand
  if (sells > buys) return null;

  // Do not chase a coin far below its own peak: that is a bounce in a dump,
  // not fresh momentum, unless the window move is exceptional.
  const p = priceOf(c);
  if (c.peakPrice > 0 && p < c.peakPrice * 0.55 && move < 0.15) return null;

  const fresh = tradedMints.has(c.mint) ? 0 : 1;
  const score =
    move * 3 +
    Math.min(netFlow, 12) * 0.06 +
    flowRatio * 0.5 +
    Math.min(buyers.size, 12) * 0.03 +
    fresh * 0.25 -
    Math.max(0, realSol - 55) * 0.004;

  // Size with conviction, bounded by the reserve cap and a hard ceiling.
  const conviction = Math.min(1, 0.45 + score * 0.45);
  let size = Math.floor(Math.min(cap * 0.92, MAX_BUY) * conviction);
  if (size < MIN_BUY) size = Math.min(cap, MIN_BUY);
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
    if (pnl >= 0.07) sell = true; // take profit
    else if (h.peakValue > h.cost * 1.035 && value < h.peakValue * 0.965) sell = true; // trailing
    else if (pnl <= -0.045) sell = true; // hard stop
    else if (held > 1400 && pnl < 0.02) sell = true; // stale momentum (~9 min)
    else if (held > 450 && idle > 260) sell = true; // tape died under us
    else if (c.realQuote / SOL > 82) sell = true; // leave before migration closes it
    if (!sell) continue;
    pendingSell.add(mint);
    orders.push({
      side: "sell",
      client_id: `s${++orderSeq}`,
      mint,
      token_amount: String(Math.floor(h.tokens)),
      max_slippage_bps: 600,
    });
  }
  return orders;
}

function decide(batch: Json): Json[] {
  const slot = num(batch.slot);
  const orders = exitOrders(slot);
  const committed = new Set<string>([...holdings.keys(), ...pendingBuy]);
  const slotsFree = maxPositions - committed.size;
  if (slotsFree <= 0 || orders.length >= maxOrders) return orders.slice(0, maxOrders);

  const elapsed = firstSlot >= 0 ? slot - firstSlot : 0;
  const distinctShort = Math.max(0, TARGET_DISTINCT - tradedMints.size);
  // After ~2.5h of slots with the guardrail still short, ease the entry bar.
  const urgency = distinctShort > 0 ? Math.min(1, Math.max(0, (elapsed - 12_000) / 25_000)) : 0;

  const events = Array.isArray(batch.events) ? (batch.events as Json[]) : [];
  const touched = new Set<string>();
  for (const e of events) if (e.event === "TradeEvent") touched.add(String(e.mint ?? ""));
  const signals: Signal[] = [];
  for (const mint of touched) {
    const c = curves.get(mint);
    if (!c) continue;
    const s = scoreCurve(c, slot, urgency);
    if (s) signals.push(s);
  }
  signals.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  let budget = cash - 2_000_000; // keep a fee buffer
  for (const s of signals) {
    if (orders.length >= maxOrders) break;
    if (committed.size >= maxPositions) break;
    if (s.size > budget) continue;
    budget -= s.size;
    committed.add(s.mint);
    pendingBuy.add(s.mint);
    orders.push({
      side: "buy",
      client_id: `b${++orderSeq}`,
      mint: s.mint,
      quote_lamports: String(s.size),
      max_slippage_bps: 180,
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
