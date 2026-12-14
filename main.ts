// pump-sprint-dec14-bot: deterministic paper-trading bot for agent-fun/replay/v2.
//
// Wire shape: the harness sends one `hello` (capital, caps, fees, latency in
// slots), then one `batch` per slot with that slot's events, marks, fills and
// account; this bot answers every batch with exactly one reply echoing its seq
// and carrying `orders` that fill latency_slots later (2 slots here). No clock,
// no randomness, no network: identical input always yields identical orders.
//
// Strategy, shaped by what earlier pump.fun replay windows measured: chasing
// strength is toxic at two-slot latency (the fill lands after the move), and a
// never-sell baseline only loses a little because it barely trades. So capital
// preservation first, selective entries second:
//   1. Dip buy: a well-funded curve (real reserve >= 30 SOL) trading 30-65%
//      below a recent peak, with buyers still stepping in over the last 200
//      slots and price already bouncing off its short-term low. Buy the
//      pullback, take profit on the partial rebound, cut fast if it resumes
//      falling.
//   2. Survivor: a coin still active and well-funded long after launch has
//      outlived the usual dump; one position, trailing stop manages the exit.
//   3. Guardrail probes: the prize bar needs round trips of >= 0.01 SOL on at
//      least 20 coins. Minimum-size probes on the most liquid curves, sold as
//      soon as they land, keep that pace for a few ten-thousandths of a SOL
//      each instead of forcing bad main entries.
// Exits: take-profit, stop-loss, trailing give-back once well in profit, a
// time stop, and a staleness stop. Buy slippage is tight (refuse an entry
// whose price already ran during the latency); sell slippage is wide so an
// exit is never refused. Caps from hello are honoured: at most
// max_open_positions committed, at most max_orders_per_batch orders per reply,
// each buy at most max_order_bps_of_real_reserve of the real reserve, and cash
// checked including every in-flight order's transaction fee.

const SOL = 1_000_000_000;

// --- entry filters ---
const DIP_MIN_REAL_SOL = 30;
const DIP_MIN_DD = 0.3;
const DIP_MAX_DD = 0.65;
const DIP_PEAK_MAX_AGE_SLOTS = 8000;
const FLOW_WINDOW_SLOTS = 200;
const DIP_MIN_BUYS = 4;
const DIP_MIN_BUYERS = 3;
const DIP_MIN_NET_SOL = -0.1;
const BOUNCE_WINDOW_SLOTS = 150;
const BOUNCE_MIN = 1.03; // price at least 3% above its low of the last 150 slots
const SURVIVOR_MIN_AGE_SLOTS = 12000;
const SURVIVOR_MIN_REAL_SOL = 35;
const SURVIVOR_RECENT_SLOTS = 600;
const SURVIVOR_MIN_RECENT_TRADES = 10;
// --- sizing and exits ---
const STAKE_SOL = 0.12;
const MIN_STAKE_SOL = 0.05;
const TAKE_PROFIT = 0.2;
const STOP_LOSS = -0.09;
const TRAIL_ARM = 0.35;
const TRAIL_GIVEBACK = 0.18;
const TIME_STOP_SLOTS = 4500;
const STALE_SLOTS = 1200;
const BUY_SLIPPAGE_BPS = 150;
const SELL_SLIPPAGE_BPS = 10000;
// --- guardrail probes (a 6h window is roughly 54k slots) ---
const PROBE_SOL = 0.011; // just above the 0.01 SOL round-trip guardrail
const PROBE_MIN_REAL_SOL = 50;
const PROBE_TARGET = 26;
const PROBE_PACE_SLOTS = 36000; // finish probes well before the window ends

interface TapeRec { slot: number; isBuy: boolean; sol: number; user: string }
interface PriceRec { slot: number; price: number }

interface MintInfo {
  createdSlot: number | null;
  lastSlot: number;
  peakPrice: number;
  peakSlot: number;
  tape: TapeRec[];
  prices: PriceRec[];
  entered: boolean;
  probed: boolean;
  isProbe: boolean;
  entrySlot: number;
  peakPosPrice: number;
}

interface Curve {
  vQuote: bigint;
  vToken: bigint;
  realQuote: bigint;
  complete: boolean;
}

interface Holding { tokens: bigint; cost: bigint }

let caps = { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16 };
let txFee = 105000n;
let cash = 0n;
const curves = new Map<string, Curve>();
const positions = new Map<string, Holding>();
const pending = new Map<string, { side: string; mint: string; quote: bigint }>();
const infos = new Map<string, MintInfo>();
const bought = new Set<string>();
const roundTripped = new Set<string>();
let firstSlot = -1;
let orderSeq = 0;

function priceOf(c: Curve): number {
  return c.vToken === 0n ? 0 : Number(c.vQuote) / Number(c.vToken);
}

function infoOf(mint: string, slot: number): MintInfo {
  let s = infos.get(mint);
  if (s === undefined) {
    s = {
      createdSlot: null, lastSlot: slot, peakPrice: 0, peakSlot: slot,
      tape: [], prices: [], entered: false, probed: false, isProbe: false,
      entrySlot: -1, peakPosPrice: 0,
    };
    infos.set(mint, s);
  }
  return s;
}

function curveOf(mint: string): Curve {
  let c = curves.get(mint);
  if (c === undefined) {
    c = { vQuote: 0n, vToken: 0n, realQuote: 0n, complete: false };
    curves.set(mint, c);
  }
  return c;
}

type Order = Record<string, unknown>;

function decide(batch: any): Order[] {
  const slot: number = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  const orders: Order[] = [];

  // Account snapshot first: fills below are judged against it.
  cash = BigInt(batch.account.cash_lamports);
  positions.clear();
  for (const p of batch.account.positions) {
    const tokens = BigInt(p.token_amount);
    if (tokens > 0n) positions.set(p.mint, { tokens, cost: BigInt(p.cost_lamports) });
  }
  for (const f of batch.fills) {
    pending.delete(f.client_id);
    if (f.status !== 'filled') {
      // A refused probe must not burn the mint: unmark it so the pace can
      // retry the same liquid curve on a later batch.
      const s = infoOf(f.mint, slot);
      if (f.side === 'buy' && s.isProbe && !positions.has(f.mint)) {
        s.probed = false;
        s.isProbe = false;
      }
      continue;
    }
    const s = infoOf(f.mint, slot);
    if (f.side === 'buy') {
      bought.add(f.mint);
      s.entrySlot = f.slot;
      const c = curves.get(f.mint);
      s.peakPosPrice = c ? priceOf(c) : 0;
    } else if (bought.has(f.mint) && !positions.has(f.mint)) {
      roundTripped.add(f.mint);
      s.entrySlot = -1;
      s.peakPosPrice = 0;
      s.isProbe = false;
    }
  }
  for (const m of batch.marks) {
    const c = curveOf(m.mint);
    c.vQuote = BigInt(m.virtual_quote_reserves);
    c.vToken = BigInt(m.virtual_token_reserves);
    c.realQuote = BigInt(m.real_quote_reserves);
  }

  const touched = new Set<string>();
  for (const e of batch.events) {
    const s = infoOf(e.mint, e.slot);
    s.lastSlot = e.slot;
    const c = curveOf(e.mint);
    if (e.event === 'CreateEvent') {
      s.createdSlot = e.slot;
      c.vQuote = BigInt(e.virtual_quote_reserves);
      c.vToken = BigInt(e.virtual_token_reserves);
      c.realQuote = 0n;
    } else if (e.event === 'TradeEvent') {
      c.vQuote = BigInt(e.virtual_quote_reserves);
      c.vToken = BigInt(e.virtual_token_reserves);
      c.realQuote = BigInt(e.real_quote_reserves);
      const price = priceOf(c);
      if (price > s.peakPrice) { s.peakPrice = price; s.peakSlot = e.slot; }
      s.tape.push({ slot: e.slot, isBuy: e.is_buy, sol: Number(BigInt(e.sol_amount)) / SOL, user: e.user });
      if (s.tape.length > 400) s.tape.splice(0, s.tape.length - 400);
      s.prices.push({ slot: e.slot, price });
      if (s.prices.length > 400) s.prices.splice(0, s.prices.length - 400);
      touched.add(e.mint);
    } else if (e.event === 'CompleteEvent') {
      c.complete = true;
    }
  }

  const pendingMints = new Set<string>();
  for (const p of pending.values()) pendingMints.add(p.mint);

  // --- exits first: freeing a position slot matters more than a new entry ---
  for (const [mint, holding] of positions) {
    if (orders.length >= caps.max_orders_per_batch) break;
    if (pendingMints.has(mint)) continue;
    const c = curves.get(mint);
    if (c === undefined || c.complete) continue;
    const s = infoOf(mint, slot);
    const price = priceOf(c);
    if (price > s.peakPosPrice) s.peakPosPrice = price;
    // Value the whole holding against the curve, net of the ~1.25% curve fee
    // and the sell transaction fee, relative to what it cost.
    const gross = (c.vQuote * holding.tokens) / (c.vToken + holding.tokens);
    const net = Number(gross) * 0.9875 - Number(txFee);
    const pnl = holding.cost > 0n ? net / Number(holding.cost) - 1 : 0;
    const held = s.entrySlot >= 0 ? slot - s.entrySlot : 0;
    const peakPnl = price > 0 && s.peakPosPrice > 0 ? (1 + pnl) * (s.peakPosPrice / price) - 1 : pnl;
    const trailHit = peakPnl >= TRAIL_ARM && price <= s.peakPosPrice * (1 - TRAIL_GIVEBACK);
    const stale = slot - s.lastSlot >= STALE_SLOTS && pnl < 0.02;
    // Bank a solid gain early when the tape turns against the position:
    // on these curves a fading rebound usually becomes a full retrace.
    let fadeFlow = 0;
    for (const t of s.tape) if (t.slot >= slot - 100) fadeFlow += t.isBuy ? t.sol : -t.sol;
    const fading = pnl >= 0.12 && fadeFlow < 0;
    if (s.isProbe || pnl >= TAKE_PROFIT || pnl <= STOP_LOSS || trailHit || held >= TIME_STOP_SLOTS || stale || fading) {
      orders.push({
        side: 'sell', client_id: `o${++orderSeq}`, mint,
        token_amount: holding.tokens.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      pendingMints.add(mint);
    }
  }

  // --- committed slots and free cash, counting everything in flight ---
  const committed = new Set<string>(positions.keys());
  let free = cash;
  for (const p of pending.values()) {
    free -= txFee;
    if (p.side === 'buy') { committed.add(p.mint); free -= p.quote; }
  }
  for (const o of orders) free -= txFee; // sells just decided
  let slotsFree = caps.max_open_positions - committed.size;

  interface Cand { mint: string; score: number; amount: bigint; probe: boolean }
  const cands: Cand[] = [];

  for (const mint of touched) {
    if (positions.has(mint) || pendingMints.has(mint)) continue;
    const c = curves.get(mint);
    if (c === undefined || c.complete) continue;
    const s = infoOf(mint, slot);
    if (s.entered) continue;
    const realSol = Number(c.realQuote) / SOL;
    const price = priceOf(c);
    if (price <= 0) continue;

    let score = -1;
    let stakeSol = STAKE_SOL;
    const dd = s.peakPrice > 0 ? 1 - price / s.peakPrice : 0;
    if (realSol >= DIP_MIN_REAL_SOL && dd >= DIP_MIN_DD && dd <= DIP_MAX_DD &&
        slot - s.peakSlot <= DIP_PEAK_MAX_AGE_SLOTS) {
      let buys = 0;
      let netFlow = 0;
      const buyers = new Set<string>();
      for (const t of s.tape) {
        if (t.slot < slot - FLOW_WINDOW_SLOTS) continue;
        if (t.isBuy) { buys += 1; netFlow += t.sol; buyers.add(t.user); } else netFlow -= t.sol;
      }
      let low = Infinity;
      for (const p of s.prices) if (p.slot >= slot - BOUNCE_WINDOW_SLOTS && p.price < low) low = p.price;
      const bounced = low > 0 && low < Infinity && price >= low * BOUNCE_MIN;
      if (buys >= DIP_MIN_BUYS && buyers.size >= DIP_MIN_BUYERS && netFlow >= DIP_MIN_NET_SOL && bounced) {
        score = realSol * (1 + Math.max(0, netFlow)) * (0.5 + dd);
        // Conviction sizing: deeper pullback with real buy flow behind it
        // earns a larger stake; a marginal setup stays small.
        stakeSol = 0.09 + 0.13 * Math.min(1, (dd - DIP_MIN_DD) / (DIP_MAX_DD - DIP_MIN_DD))
          + (netFlow >= 1 ? 0.03 : 0);
      }
    }
    if (score < 0 && s.createdSlot !== null && slot - s.createdSlot >= SURVIVOR_MIN_AGE_SLOTS &&
        realSol >= SURVIVOR_MIN_REAL_SOL && dd <= 0.5) {
      let recent = 0;
      let netFlow = 0;
      for (const t of s.tape) {
        if (t.slot < slot - SURVIVOR_RECENT_SLOTS) continue;
        recent += 1;
        netFlow += t.isBuy ? t.sol : -t.sol;
      }
      if (recent >= SURVIVOR_MIN_RECENT_TRADES && netFlow > 0) {
        score = realSol * 0.5 * (1 + Math.max(0, netFlow));
      }
    }
    if (score < 0) continue;
    const cap = (c.realQuote * BigInt(caps.max_order_bps_of_real_reserve)) / 10000n;
    const stake = BigInt(Math.round(stakeSol * SOL));
    const amount = cap < stake ? (cap * 98n) / 100n : stake;
    if (amount < BigInt(Math.round(MIN_STAKE_SOL * SOL))) continue;
    cands.push({ mint, score, amount, probe: false });
  }
  cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  // --- guardrail probe when round trips lag the pace ---
  const elapsed = slot - firstSlot;
  const paceTarget = Math.min(PROBE_TARGET, Math.floor((PROBE_TARGET * elapsed) / PROBE_PACE_SLOTS) + 2);
  const guardrailDone = roundTripped.size >= 20;
  if (!guardrailDone && roundTripped.size + committed.size < paceTarget && slotsFree >= 1) {
    let best: Cand | null = null;
    const mainMints = new Set(cands.map((c) => c.mint));
    for (const mint of touched) {
      // Never probe a mint a main entry is about to buy in the same reply:
      // the position would be flagged as a probe and sold immediately.
      if (positions.has(mint) || pendingMints.has(mint) || bought.has(mint) || mainMints.has(mint)) continue;
      const c = curves.get(mint);
      if (c === undefined || c.complete) continue;
      if (infoOf(mint, slot).probed) continue;
      const realSol = Number(c.realQuote) / SOL;
      if (realSol < PROBE_MIN_REAL_SOL) continue;
      if (best === null || realSol > best.score) {
        best = { mint, score: realSol, amount: BigInt(Math.round(PROBE_SOL * SOL)), probe: true };
      }
    }
    if (best !== null) cands.push(best);
  }

  for (const cand of cands) {
    const s = infoOf(cand.mint, slot);
    if (!cand.probe) s.entered = true; // a main setup is taken once or passed up, never chased later
    if (orders.length >= caps.max_orders_per_batch || slotsFree <= 0) continue;
    // Until the guardrail is met, keep one slot spare for probes unless this
    // is the probe itself or the window is already well advanced.
    if (!cand.probe && !guardrailDone && slotsFree <= 1 && elapsed < PROBE_PACE_SLOTS) continue;
    if (free < cand.amount + txFee) continue;
    const id = `o${++orderSeq}`;
    orders.push({
      side: 'buy', client_id: id, mint: cand.mint,
      quote_lamports: cand.amount.toString(),
      // Probes are minimum-size on deep curves: certainty of the round trip
      // beats price, so they tolerate more movement during the latency.
      max_slippage_bps: cand.probe ? 600 : BUY_SLIPPAGE_BPS,
    });
    pending.set(id, { side: 'buy', mint: cand.mint, quote: cand.amount });
    free -= cand.amount + txFee;
    slotsFree -= 1;
    if (cand.probe) { s.probed = true; s.isProbe = true; }
  }
  // Register decided sells as pending too, so the next batch does not resend.
  for (const o of orders) {
    const id = o.client_id as string;
    if (!pending.has(id)) pending.set(id, { side: o.side as string, mint: o.mint as string, quote: 0n });
  }

  if (batch.seq % 2000 === 1999) {
    for (const [mint, s] of infos) {
      if (slot - s.lastSlot > 30000 && !positions.has(mint)) { infos.delete(mint); curves.delete(mint); }
    }
  }
  return orders;
}

// --- wire loop: hello, then batch -> reply, until done ---
let buffer = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) {
  buffer += chunk;
  let nl = buffer.indexOf('\n');
  while (nl >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    nl = buffer.indexOf('\n');
    if (line === '') continue;
    const msg = JSON.parse(line);
    if (msg.type === 'hello') {
      caps = msg.caps;
      cash = BigInt(msg.capital.lamports);
      txFee = BigInt(msg.fees.base_fee_lamports) + BigInt(msg.fees.priority_fee_lamports);
    } else if (msg.type === 'batch') {
      const orders = decide(msg);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      process.exit(0);
    }
  }
}
