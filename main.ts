// Two-sleeve paper-trading bot for the pumpfun-replay/v2 protocol.
//
// Sleeve "floor": a pump.fun bonding curve can never trade below its
// launch price (real quote reserves are floored at zero), so a young coin
// still close to launch has bounded downside against multi-x upside. We
// buy those only when the tape confirms real demand: several distinct
// buyers in the last half minute, buy volume dominating, net SOL flowing
// in, and the creator still holding a meaningful initial buy.
//
// Sleeve "dip": a mature curve holding several SOL that has fallen well
// below its recent high while buyers are stepping back in tends to bounce
// part of the way. We buy that dip small and sell into the rebound.
//
// Both sleeves pyramid only into strength (position already in profit and
// flow still positive), because the per-order cap of 1% of the real SOL
// reserve makes the first fill tiny on a young curve; size has to be
// earned as the reserve grows. Exits: take-profit, stop-loss, a trailing
// stop once comfortably up, a creator-sell exit on floor coins, and time
// stops so dead coins never squat on one of the five position slots.
//
// Guardrail pace: the run needs round trips of at least 0.01 SOL on at
// least 20 coins. If completed round trips plus open positions fall
// behind a pace line across the window, a tiny-stake probe sleeve trades
// looser setups purely to keep that count safely above the bar.
//
// Deterministic: no clock, no randomness, no environment, no network.
// Time comes from event block_time values inside the replay, iteration is
// over insertion-ordered maps, and every tie breaks on the mint string,
// so two executions emit byte-identical action logs.

const LAMPORTS = 1_000_000_000;
const LAUNCH_PRICE = 30 / 1.073e15; // virtual quote / virtual tokens at creation
const FEE_KEEP = 0.9875; // 1 - (95 + 30) bps curve fees, approximately
const MIN_STAKE = 10_500_000; // lamports; above the 0.01 SOL round-trip floor
const MAX_POSITIONS = 5;

// Floor sleeve entry filters.
const F_MAX_AGE = 180; // seconds since CreateEvent
const F_MAX_MULT = 1.3; // price at most this multiple of launch
const F_MIN_RQ = 1.2; // real SOL reserve needed (also sizes the cap)
const F_MIN_BUYERS = 11; // distinct buyers in the flow window
const F_WIN = 30; // flow window, seconds
const F_MIN_BUY_SHARE = 0.62;
const F_MIN_NET = 0.25; // net SOL inflow in window
const F_MIN_CREATOR = 0.4; // creator's own buys, SOL
const F_STAKE = 0.2; // SOL target per order, capped by 1% of reserve
const F_TP = 0.35;
const F_SL = 0.28;
const F_TIME = 300; // exit if not working after this many seconds
const F_MAX_HOLD = 1200;

// Dip sleeve entry filters.
const D_MIN_RQ = 3; // strong curves only
const D_DD_MIN = 0.3; // at least this far below the recent high
const D_DD_MAX = 0.55; // further is a collapse, not a dip
const D_HIGH_WIN = 900; // seconds of history for the recent high
const D_MIN_BUYERS = 4;
const D_STAKE = 0.25;
const D_TP = 0.2;
const D_SL = 0.14;
const D_TIME = 600;
const D_MAX_HOLD = 1800;

// Probe sleeve (guardrail pace only).
const P_MAX_AGE = 420;
const P_MAX_MULT = 1.45;
const P_MIN_BUYERS = 5;
const P_STAKE = 0.03;
const P_MAX_OPEN = 1; // probe positions allowed at once
const PACE_BASE = 6; // round trips wanted at window start
const PACE_PER_HOUR = 4.5; // ...growing this fast, capped below
const PACE_CAP = 30;
const P_TP = 0.18;
const P_SL = 0.18;
const P_TIME = 240;
const P_MAX_HOLD = 720;

const TRAIL_ARM = 0.22; // trailing stop arms once up this much
const TRAIL = 0.2; // ...and exits this far below the peak price
const ADD_MIN_GAIN = 0.06; // pyramid only a position already up this much
const ADD_GAP = 10; // seconds between add-on buys on one coin
const MAX_ADDS = 4;
const BUY_SLIP_BPS = 2500; // refuse buys that ran away during latency

type Tape = { t: number; sol: number; user: string; price: number };
type Coin = {
  born: number;
  creator: string;
  creatorIn: number;
  creatorOut: boolean;
  vq: number; // virtual quote reserves, SOL
  vt: number; // virtual token reserves, raw units
  rq: number; // real quote reserves, SOL
  done: boolean;
  peak: number;
  peakT: number;
  tape: Tape[];
  ownQ: number; // own net quote flow into the curve, SOL
  ownT: number; // own net tokens taken out
};
type Held = {
  sleeve: string;
  entryT: number;
  entryPrice: number;
  peak: number;
  adds: number;
  lastAdd: number;
  paid: number; // SOL paid into this round trip so far
  tp: number;
  sl: number;
  timeStop: number;
  maxHold: number;
};

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const inflight = new Map<string, { side: string; mint: string; quote: number }>();
const finished = new Set<string>(); // mints with a >=0.01 SOL round trip done
let cash = 10 * LAMPORTS;
let positions = new Map<string, { tokens: number; cost: number }>();
let nowT = 0;
let startT = 0;
let seqNo = 0;
let txFee = 105_000;
let maxOrders = 16;

function coinOf(mint: string, t: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      born: t, creator: "", creatorIn: 0, creatorOut: false,
      vq: 30, vt: 1.073e15, rq: 0, done: false, peak: 0, peakT: t,
      tape: [], ownQ: 0, ownT: 0,
    };
    coins.set(mint, c);
  }
  return c;
}

// Spot price adjusted for our own fills, which the recorded reserves do
// not include: our buys added quote and removed tokens, sells the reverse.
function spot(c: Coin): number {
  return (c.vq + c.ownQ) / Math.max(1, c.vt - c.ownT);
}

// What selling `tokens` now would return, as a multiple of cost, after
// curve fees and the price impact of our own sell on the curve.
function exitMultiple(c: Coin, tokens: number, costLamports: number): number {
  const vq = c.vq + c.ownQ;
  const vt = Math.max(1, c.vt - c.ownT);
  const gross = (vq * tokens) / (vt + tokens);
  return (gross * FEE_KEEP * LAMPORTS) / Math.max(1, costLamports);
}

function flow(c: Coin, win: number) {
  let buyV = 0, sellV = 0, n = 0, firstPrice = 0, lastBuy = false;
  const buyers = new Set<string>();
  for (const h of c.tape) {
    if (h.t < nowT - win) continue;
    if (n === 0) firstPrice = h.price;
    n++;
    if (h.sol > 0) { buyV += h.sol; buyers.add(h.user); lastBuy = true; }
    else { sellV -= h.sol; lastBuy = false; }
  }
  return { buyV, sellV, n, buyers: buyers.size, firstPrice, lastBuy };
}

function onBatch(batch: any): any[] {
  const orders: any[] = [];
  const touched: string[] = [];

  for (const f of batch.fills ?? []) {
    inflight.delete(f.client_id);
    if (f.status !== "filled") continue;
    const c = coinOf(f.mint, nowT);
    const quoteSol = Number(f.quote_lamports) / LAMPORTS;
    const tokens = Number(f.token_amount);
    if (f.side === "buy") {
      c.ownQ += quoteSol / 1.0125;
      c.ownT += tokens;
      const h = held.get(f.mint);
      if (h) h.paid += quoteSol;
    } else {
      c.ownQ -= quoteSol / FEE_KEEP;
      c.ownT -= tokens;
    }
  }

  cash = Number(batch.account.cash_lamports);
  const next = new Map<string, { tokens: number; cost: number }>();
  for (const pos of batch.account.positions ?? []) {
    const tokens = Number(pos.token_amount);
    if (tokens > 0) next.set(pos.mint, { tokens, cost: Number(pos.cost_lamports) });
  }
  for (const mint of positions.keys()) {
    if (!next.has(mint)) {
      const h = held.get(mint);
      if (h && h.paid >= 0.01) finished.add(mint);
      held.delete(mint);
    }
  }
  positions = next;

  for (const mark of batch.marks ?? []) {
    const c = coinOf(mark.mint, nowT);
    c.vq = Number(mark.virtual_quote_reserves) / LAMPORTS;
    c.vt = Number(mark.virtual_token_reserves);
    c.rq = Number(mark.real_quote_reserves) / LAMPORTS;
  }

  for (const e of batch.events ?? []) {
    const t = Number(e.block_time ?? nowT);
    if (t > nowT) nowT = t;
    if (startT === 0 && nowT > 0) startT = nowT;
    const c = coinOf(e.mint, t);
    if (e.event === "CreateEvent") {
      c.born = t;
      c.creator = e.creator ?? e.user ?? "";
      c.vq = Number(e.virtual_quote_reserves) / LAMPORTS;
      c.vt = Number(e.virtual_token_reserves);
      c.rq = 0;
    } else if (e.event === "TradeEvent") {
      c.vq = Number(e.virtual_quote_reserves) / LAMPORTS;
      c.vt = Number(e.virtual_token_reserves);
      c.rq = Number(e.real_quote_reserves) / LAMPORTS;
      const sol = Number(e.sol_amount) / LAMPORTS;
      const p = spot(c);
      if (p > c.peak) { c.peak = p; c.peakT = t; }
      if (e.user === c.creator) {
        if (e.is_buy) c.creatorIn += sol;
        else c.creatorOut = true;
      }
      c.tape.push({ t, sol: e.is_buy ? sol : -sol, user: e.user, price: p });
      while (c.tape.length > 0 && c.tape[0].t < nowT - D_HIGH_WIN) c.tape.shift();
      touched.push(e.mint);
    } else if (e.event === "CompleteEvent") {
      c.done = true;
    }
  }

  const busy = new Set<string>();
  let pendingQuote = 0;
  for (const p of inflight.values()) {
    busy.add(p.mint);
    if (p.side === "buy") pendingQuote += p.quote;
  }
  let freeCash = cash - pendingQuote - inflight.size * txFee;

  const send = (order: any): boolean => {
    if (orders.length >= maxOrders) return false;
    seqNo++;
    order.client_id = "o" + seqNo;
    orders.push(order);
    inflight.set(order.client_id, {
      side: order.side,
      mint: order.mint,
      quote: order.side === "buy" ? Number(order.quote_lamports) : 0,
    });
    busy.add(order.mint);
    freeCash -= (order.side === "buy" ? Number(order.quote_lamports) : 0) + txFee;
    return true;
  };

  const capOf = (c: Coin) => Math.floor((c.rq + c.ownQ) * 0.01 * LAMPORTS);

  // Exits first, so slots free up for entries in later batches.
  for (const [mint, pos] of positions) {
    if (busy.has(mint)) continue;
    const c = coins.get(mint);
    if (!c || c.done) continue;
    let h = held.get(mint);
    if (!h) {
      h = {
        sleeve: "floor", entryT: nowT, entryPrice: spot(c), peak: spot(c),
        adds: 0, lastAdd: nowT, paid: pos.cost / LAMPORTS,
        tp: F_TP, sl: F_SL, timeStop: F_TIME, maxHold: F_MAX_HOLD,
      };
      held.set(mint, h);
    }
    const p = spot(c);
    if (p > h.peak) h.peak = p;
    const mult = exitMultiple(c, pos.tokens, pos.cost);
    const age = nowT - h.entryT;
    let reason = "";
    if (mult >= 1 + h.tp) reason = "tp";
    else if (mult <= 1 - h.sl) reason = "sl";
    else if (h.sleeve === "floor" && c.creatorOut && mult < 1.05) reason = "creator";
    else if (h.peak >= h.entryPrice * (1 + TRAIL_ARM) && p <= h.peak * (1 - TRAIL)) reason = "trail";
    else if (age >= h.timeStop && mult < 1.03) reason = "time";
    else if (age >= h.maxHold) reason = "maxhold";
    if (reason && freeCash >= txFee) {
      // Profit-taking exits go out as zero-slippage limits: they fill only
      // if the price holds through the latency window and are otherwise
      // rejected for free, then retried on the next batch. Protective
      // exits are market orders so capital never waits on a limit.
      const protective = reason === "sl" || reason === "creator" || reason === "maxhold";
      send({
        side: "sell", mint, token_amount: String(Math.floor(pos.tokens)),
        max_slippage_bps: protective ? 10000 : 0,
      });
    }
  }

  // Pyramid winners while demand is still arriving.
  for (const [mint, pos] of positions) {
    if (busy.has(mint)) continue;
    const c = coins.get(mint);
    const h = held.get(mint);
    if (!c || !h || c.done || h.sleeve === "probe") continue;
    if (h.adds >= MAX_ADDS || nowT - h.lastAdd < ADD_GAP) continue;
    if (exitMultiple(c, pos.tokens, pos.cost) < 1 + ADD_MIN_GAIN) continue;
    const w = flow(c, 60);
    if (w.buyers < 5 || w.buyV - w.sellV < 0.4) continue;
    const stake = Math.min(capOf(c), Math.floor((h.sleeve === "dip" ? D_STAKE : F_STAKE) * LAMPORTS));
    if (stake < MIN_STAKE || freeCash < stake + txFee) continue;
    if (send({ side: "buy", mint, quote_lamports: String(stake), max_slippage_bps: BUY_SLIP_BPS })) {
      h.adds++;
      h.lastAdd = nowT;
    }
  }

  // New entries.
  const committed = new Set<string>(positions.keys());
  for (const p of inflight.values()) if (p.side === "buy") committed.add(p.mint);
  if (committed.size < MAX_POSITIONS) {
    type Cand = { prio: number; score: number; mint: string; sleeve: string; stakeSol: number };
    const cands: Cand[] = [];
    const seen = new Set<string>();
    // Probe sleeve only when the round-trip pace risks the 20-coin bar.
    const elapsedH = startT > 0 ? (nowT - startT) / 3600 : 0;
    const paceTarget = Math.min(PACE_CAP, PACE_BASE + elapsedH * PACE_PER_HOUR);
    const probeActive = finished.size + positions.size < paceTarget;
    const probesOpen = [...held.values()].filter((x) => x.sleeve === "probe").length;

    for (const mint of touched) {
      if (seen.has(mint)) continue;
      seen.add(mint);
      if (positions.has(mint) || busy.has(mint) || finished.has(mint)) continue;
      const c = coins.get(mint);
      if (!c || c.done) continue;
      const age = nowT - c.born;
      const p = spot(c);
      const mult = p / LAUNCH_PRICE;
      const w = flow(c, F_WIN);
      const total = w.buyV + w.sellV;
      const buyShare = total > 0 ? w.buyV / total : 0;
      const mom = w.firstPrice > 0 ? p / w.firstPrice : 1;

      const floorOk =
        age <= F_MAX_AGE && mult <= F_MAX_MULT && c.rq >= F_MIN_RQ &&
        w.buyers >= F_MIN_BUYERS && buyShare >= F_MIN_BUY_SHARE &&
        w.buyV - w.sellV >= F_MIN_NET && mom >= 0.85 && mom <= 2.2 &&
        !c.creatorOut && c.creatorIn >= F_MIN_CREATOR &&
        (c.peak === 0 || p >= c.peak * 0.72);
      if (floorOk) {
        const score = (w.buyV - w.sellV) * Math.sqrt(w.buyers) * Math.min(mom, 1.5);
        cands.push({ prio: 2, score, mint, sleeve: "floor", stakeSol: F_STAKE });
        continue;
      }

      // Dip: well below a recent high on a strong curve, buyers returning.
      if (c.rq >= D_MIN_RQ && c.peak > 0 && nowT - c.peakT <= D_HIGH_WIN) {
        const dd = 1 - p / c.peak;
        const w60 = flow(c, 60);
        const dipOk =
          dd >= D_DD_MIN && dd <= D_DD_MAX && age >= 240 &&
          w60.buyers >= D_MIN_BUYERS && w60.buyV > w60.sellV && w60.lastBuy &&
          !c.creatorOut;
        if (dipOk) {
          cands.push({ prio: 1, score: dd * Math.sqrt(w60.buyers), mint, sleeve: "dip", stakeSol: D_STAKE });
          continue;
        }
      }

      if (probeActive && probesOpen < P_MAX_OPEN) {
        const probeOk =
          age <= P_MAX_AGE && mult <= P_MAX_MULT && c.rq >= 1 &&
          w.buyers >= P_MIN_BUYERS && buyShare >= 0.58 && !c.creatorOut;
        if (probeOk) cands.push({ prio: 0, score: w.buyers, mint, sleeve: "probe", stakeSol: P_STAKE });
      }
    }

    cands.sort((x, y) => y.prio - x.prio || y.score - x.score || (x.mint < y.mint ? -1 : 1));
    let slots = MAX_POSITIONS - committed.size;
    for (const cand of cands) {
      if (slots <= 0) break;
      const c = coins.get(cand.mint);
      if (!c) continue;
      const stake = Math.min(capOf(c), Math.floor(cand.stakeSol * LAMPORTS));
      if (stake < MIN_STAKE) continue;
      if (freeCash < stake + txFee + LAMPORTS / 2) break;
      if (send({ side: "buy", mint: cand.mint, quote_lamports: String(stake), max_slippage_bps: BUY_SLIP_BPS })) {
        slots--;
        const s = cand.sleeve;
        held.set(cand.mint, {
          sleeve: s, entryT: nowT, entryPrice: spot(c), peak: spot(c),
          adds: 0, lastAdd: nowT, paid: 0,
          tp: s === "floor" ? F_TP : s === "dip" ? D_TP : P_TP,
          sl: s === "floor" ? F_SL : s === "dip" ? D_SL : P_SL,
          timeStop: s === "floor" ? F_TIME : s === "dip" ? D_TIME : P_TIME,
          maxHold: s === "floor" ? F_MAX_HOLD : s === "dip" ? D_MAX_HOLD : P_MAX_HOLD,
        });
      }
    }
  }

  return orders;
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let idx: number;
  while ((idx = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "hello") {
      cash = Number(msg.capital.lamports);
      maxOrders = Number(msg.caps.max_orders_per_batch);
      txFee = Number(msg.fees.base_fee_lamports) + Number(msg.fees.priority_fee_lamports);
    } else if (msg.type === "batch") {
      const orders = onBatch(msg);
      process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    }
  }
});
