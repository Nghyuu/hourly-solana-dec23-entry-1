// Barbell momentum bot for agent-fun/bars-replay/v1 (hourly Solana tokens).
//
// Idea: split the book into two sleeves.
//   * Core sleeve (~50%): an equal-weight basket of the whole universe, so a
//     broad rally is never missed entirely. Its size breathes with the
//     universe's trailing 24h trend: it shrinks toward 30% of itself in a
//     falling market and grows slightly in a rising one.
//   * Satellite sleeve (~50%): concentrated in the top-3 symbols by
//     volatility-scaled cross-sectional momentum (blended 6h/12h/24h log
//     returns divided by realised hourly volatility), sized inversely to
//     volatility. It only holds symbols with positive momentum and its
//     total exposure is gated by the universe's 12h trend, so in a broad
//     sell-off the satellite parks in cash instead of catching knives.
// A drawdown brake cuts both sleeves when equity falls 2.5% / 5% below its
// peak. Rebalancing happens every 12 bars with a no-trade band, which keeps
// fee + slippage + pool-impact drag small relative to the signal.
//
// Deterministic: no clock, no randomness, no environment reads; ties break
// by symbol name. Node standard library only; speaks the bars-replay/v1
// line protocol directly on stdin/stdout.

import { createInterface } from 'node:readline';

interface HelloSymbol { symbol: string; price_scale: number; qty_scale: number }
interface Bar { symbol: string; t: number; c: string }
interface Position { symbol: string; qty: string }
interface Account { cash_quote_units: string; equity_quote_units: string; positions: Position[] }
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const CORE = 0.5;          // core sleeve share of equity
const PROBE = 0.03;        // extra per-symbol weight in the opening basket
const WARM = 10;           // bars of history before the first rebalance
const EVERY = 12;          // bars between rebalances
const TOP_N = 3;           // satellite concentration
const BAND = 0.15;         // no-trade band on summed absolute weight change
const MAX_W = 0.24;        // per-symbol cap (harness cap is 2500 bps)
const SLIP_BPS = 500;      // generous bound: next-open gap + impact

let symbols: HelloSymbol[] = [];
let quoteScale = 6;
let warmupBars = 0;
const closes = new Map<string, number[]>();
let peakEquity = 0;
let lastRebalance = -1000;
let lastTarget: Map<string, number> | null = null;

const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));

function logReturn(c: number[], hours: number): number {
  const n = c.length;
  const back = Math.min(hours, n - 1);
  if (back <= 0) return 0;
  return Math.log(c[n - 1] / c[n - 1 - back]);
}

function hourlyVol(c: number[]): number {
  const n = c.length;
  const from = Math.max(1, n - 24);
  const rets: number[] = [];
  for (let k = from; k < n; k++) rets.push(Math.log(c[k] / c[k - 1]));
  if (rets.length < 2) return 0.005;
  const mu = rets.reduce((a, x) => a + x, 0) / rets.length;
  const varr = rets.reduce((a, x) => a + (x - mu) * (x - mu), 0) / rets.length;
  return Math.max(0.0008, Math.sqrt(varr));
}

function targetWeights(drawdown: number): Map<string, number> {
  const scored = symbols.map(({ symbol }) => {
    const c = closes.get(symbol) ?? [];
    const mom = 0.25 * logReturn(c, 6) + 0.35 * logReturn(c, 12) + 0.4 * logReturn(c, 24);
    const vol = hourlyVol(c);
    return { symbol, mom, vol, score: mom / (vol * 5), r12: logReturn(c, 12), r24: logReturn(c, 24) };
  });
  const mkt12 = scored.reduce((a, x) => a + x.r12, 0) / scored.length;
  const mkt24 = scored.reduce((a, x) => a + x.r24, 0) / scored.length;

  let core = CORE * clamp(1 + mkt24 * 4, 0.3, 1.15);
  let satellite = (1 - CORE) * clamp(0.55 + mkt12 * 8, 0, 1);
  if (drawdown > 0.025) { satellite *= 0.5; core *= 0.8; }
  if (drawdown > 0.05) { satellite *= 0.5; core *= 0.7; }

  const w = new Map<string, number>();
  for (const { symbol } of symbols) w.set(symbol, core / symbols.length);

  const picks = [...scored]
    .sort((a, b) => (b.score - a.score) || (a.symbol < b.symbol ? -1 : 1))
    .slice(0, TOP_N)
    .filter((x) => x.mom > 0);
  if (picks.length > 0 && satellite > 0.02) {
    const raw = picks.map((x) => Math.sqrt(Math.max(0.02, x.score)) / x.vol);
    const total = raw.reduce((a, x) => a + x, 0);
    picks.forEach((x, k) => {
      w.set(x.symbol, Math.min(MAX_W, (w.get(x.symbol) ?? 0) + (satellite * raw[k]) / total));
    });
  }
  return w;
}

function ordersFor(seq: number, account: Account, target: Map<string, number>): Order[] {
  const equity = Number(BigInt(account.equity_quote_units));
  const cash = Number(BigInt(account.cash_quote_units));
  if (!(equity > 0)) return [];
  const minDelta = Math.max(100 * 10 ** quoteScale, equity * 0.01);
  const held = new Map<string, bigint>();
  for (const p of account.positions) held.set(p.symbol, BigInt(p.qty));

  const sells: Order[] = [];
  const buys: { symbol: string; notional: number }[] = [];
  for (const s of symbols) {
    const c = closes.get(s.symbol) ?? [];
    if (c.length === 0) continue;
    const qty = held.get(s.symbol) ?? 0n;
    const priceQuote = c[c.length - 1] * 10 ** quoteScale; // quote units per whole token
    const current = (Number(qty) / 10 ** s.qty_scale) * priceQuote;
    const goal = (target.get(s.symbol) ?? 0) * equity;
    const delta = goal - current;
    if (Math.abs(delta) < minDelta) continue;
    if (delta < 0 && qty > 0n) {
      const frac = current > 0 ? Math.min(1, -delta / current) : 1;
      const sellQty = frac >= 0.999 ? qty : BigInt(Math.floor(Number(qty) * frac));
      if (sellQty > 0n) {
        sells.push({ side: 'sell', client_id: `o${seq}-${s.symbol}`, symbol: s.symbol, qty: sellQty.toString(), max_slippage_bps: SLIP_BPS });
      }
    } else if (delta > 0) {
      buys.push({ symbol: s.symbol, notional: delta });
    }
  }
  // Sell proceeds do not fund buys in the same reply: cap buys by cash on hand.
  const totalBuy = buys.reduce((a, b) => a + b.notional, 0);
  const scale = totalBuy > cash * 0.995 && totalBuy > 0 ? (cash * 0.995) / totalBuy : 1;
  const buyOrders: Order[] = buys
    .map((b) => ({ symbol: b.symbol, notional: Math.floor(b.notional * scale) }))
    .filter((b) => b.notional >= 10 ** quoteScale)
    .map((b) => ({
      side: 'buy' as const,
      client_id: `o${seq}-${b.symbol}`,
      symbol: b.symbol,
      notional_quote_units: String(b.notional),
      max_slippage_bps: SLIP_BPS,
    }));
  return [...sells, ...buyOrders].slice(0, 16);
}

function onBatch(seq: number, bars: Bar[], account: Account): Order[] {
  for (const b of bars) {
    const meta = symbols.find((s) => s.symbol === b.symbol);
    if (!meta) continue;
    const arr = closes.get(b.symbol) ?? [];
    arr.push(Number(BigInt(b.c)) / 10 ** meta.price_scale);
    if (arr.length > 96) arr.shift();
    closes.set(b.symbol, arr);
  }
  if (seq < warmupBars) return [];
  const i = seq - warmupBars;
  const equity = Number(BigInt(account.equity_quote_units));
  peakEquity = Math.max(peakEquity, equity);
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

  if (i === 0) {
    const w = new Map<string, number>();
    for (const { symbol } of symbols) w.set(symbol, CORE / symbols.length + PROBE);
    lastTarget = w;
    return ordersFor(seq, account, w);
  }
  if (i < WARM || i - lastRebalance < EVERY) return [];
  const w = targetWeights(drawdown);
  if (lastTarget) {
    let diff = 0;
    for (const { symbol } of symbols) diff += Math.abs((w.get(symbol) ?? 0) - (lastTarget.get(symbol) ?? 0));
    if (diff < BAND) return [];
  }
  lastRebalance = i;
  lastTarget = w;
  return ordersFor(seq, account, w);
}

const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line) as Record<string, unknown>;
  if (msg.type === 'hello') {
    symbols = msg.symbols as HelloSymbol[];
    quoteScale = (msg.capital as { quote_scale: number }).quote_scale;
    warmupBars = typeof msg.warmup_bars === 'number' ? msg.warmup_bars : 0;
    for (const s of symbols) closes.set(s.symbol, []);
  } else if (msg.type === 'batch') {
    const seq = msg.seq as number;
    const orders = onBatch(seq, msg.bars as Bar[], msg.account as Account);
    process.stdout.write(JSON.stringify({ type: 'reply', seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
