// Momentum-with-pyramiding bot for the pump.fun bonding-curve paper replay.
//
// Read of the tape: a curve that is young, already holds a meaningful real SOL
// reserve, has taken net SOL in over the last few slots and is trading near its
// own high keeps climbing more often than a slow or faded one. So the bot opens
// a position when those filters line up, adds to it while the price keeps making
// new ground (each add is capped by the harness at 1% of the curve's real SOL),
// banks a slice once a first target is reached, and otherwise rides a trailing
// stop or exits on a hard stop, a stall, or a time limit. When the creator
// dumps, the position is closed at once.
//
// Everything is a pure function of the batch stream: no clock, no randomness,
// no I/O, so repeated graded executions give the same action log.

export interface Params {
  minAge: number;
  maxAge: number;
  minRqSol: number;
  maxRqSol: number;
  maxBuyers: number;
  flowSlots: number;
  flowMinSol: number;
  maxDipFromPeak: number;
  minRise: number;
  stakeSol: number;
  pressGain: number;
  maxAdds: number;
  coinCapSol: number;
  tp1Gain: number;
  tp1Frac: number;
  trailArm: number;
  trailPct: number;
  stopPct: number;
  earlyStopPct: number;
  maxHold: number;
  maxPositions: number;
  cooldown: number;
  exitOnDevSell: boolean;
  slippageBps: number;
  sellSlippageBps: number;
  minSpendSol: number;
  retryGap: number;
  stallSlots: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  maxAge: 60,
  minRqSol: 30,
  maxRqSol: 45,
  maxBuyers: 0,
  flowSlots: 10,
  flowMinSol: 18,
  maxDipFromPeak: 0.02,
  minRise: 0,
  stakeSol: 0.75,
  pressGain: 0.02,
  maxAdds: 15,
  coinCapSol: 6,
  tp1Gain: 0.4,
  tp1Frac: 0.5,
  trailArm: 0.2,
  trailPct: 0.35,
  stopPct: 0.3,
  earlyStopPct: 0.12,
  maxHold: 400,
  maxPositions: 5,
  cooldown: 200,
  exitOnDevSell: false,
  slippageBps: 800,
  sellSlippageBps: 4000,
  minSpendSol: 0.02,
  retryGap: 10,
  stallSlots: 40,
};

const LAMP = 1_000_000_000;
const UNIT = 10_000n;

const lamports = (solAmount: number): bigint => BigInt(Math.round(solAmount * LAMP));

const priceOf = (curve: any): number =>
  Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);

interface Trade {
  slot: number;
  sol: number;
  buy: boolean;
}

interface ReservePoint {
  slot: number;
  rq: number;
}

interface Coin {
  born: number;
  topPrice: number;
  buyers: Set<string>;
  creatorSoldAt: number;
  trades: Trade[];
  inflow: number;
  reserves: ReservePoint[];
  barredUntil: number;
  lastProbe: number;
  openedAt: number;
  lastBuyPrice: number;
  addsDone: number;
  invested: bigint;
  bankedOnce: boolean;
  bestGain: number;
  bestAt: number;
}

function freshCoin(slot: number, price: number): Coin {
  return {
    born: slot,
    topPrice: price,
    buyers: new Set<string>(),
    creatorSoldAt: -1,
    trades: [],
    inflow: 0,
    reserves: [{ slot, rq: 0 }],
    barredUntil: 0,
    lastProbe: -1,
    openedAt: -1,
    lastBuyPrice: 0,
    addsDone: 0,
    invested: 0n,
    bankedOnce: false,
    bestGain: -1,
    bestAt: slot,
  };
}

export function createStrategy(params: Params) {
  const p = params;
  const book = new Map<string, Coin>();

  const coinFor = (mint: string, slot: number): Coin => {
    let c = book.get(mint);
    if (c === undefined) {
      c = freshCoin(slot, 0);
      book.set(mint, c);
    }
    return c;
  };

  const ingest = (e: any): void => {
    if (e.event === 'CreateEvent') {
      const c = coinFor(e.mint, e.slot);
      c.born = e.slot;
      c.topPrice = priceOf(e);
      c.reserves = [{ slot: e.slot, rq: 0 }];
      return;
    }
    if (e.event !== 'TradeEvent') return;
    const c = coinFor(e.mint, e.slot);
    const price = priceOf(e);
    const size = Number(e.sol_amount) / LAMP;
    if (price > c.topPrice) c.topPrice = price;
    if (e.is_buy) {
      c.buyers.add(e.user);
    } else if (e.user === e.creator) {
      c.creatorSoldAt = e.slot;
    }
    c.trades.push({ slot: e.slot, sol: e.is_buy ? size : -size, buy: e.is_buy });
    c.inflow += e.is_buy ? size : -size;
    c.reserves.push({ slot: e.slot, rq: Number(e.real_quote_reserves) / LAMP });
  };

  const prune = (slot: number): void => {
    for (const c of book.values()) {
      let cut = 0;
      while (cut < c.trades.length && c.trades[cut].slot < slot - p.flowSlots) {
        c.inflow -= c.trades[cut].sol;
        cut += 1;
      }
      if (cut > 0) c.trades.splice(0, cut);
      let old = 0;
      while (old < c.reserves.length && c.reserves[old].slot < slot - 2 * p.flowSlots) {
        old += 1;
      }
      if (old > 1) c.reserves.splice(0, old - 1);
    }
  };

  const worthEntering = (c: Coin, curve: any, slot: number): boolean => {
    if (curve === undefined || curve.complete) return false;
    if (slot < c.barredUntil) return false;
    if (slot - c.lastProbe < p.retryGap) return false;
    const age = slot - c.born;
    if (age < p.minAge || age > p.maxAge) return false;
    const rq = Number(curve.real_quote_reserves) / LAMP;
    if (rq < p.minRqSol || rq > p.maxRqSol) return false;
    if (p.maxBuyers > 0 && c.buyers.size > p.maxBuyers) return false;
    if (c.inflow < p.flowMinSol) return false;
    if (c.topPrice <= 0) return false;
    const price = priceOf(curve);
    if (price < c.topPrice * (1 - p.maxDipFromPeak)) return false;
    if (p.minRise > 0 && c.reserves.length > 1) {
      const back = c.reserves.find((r) => r.slot >= slot - p.flowSlots) ?? c.reserves[0];
      if (back.rq > 0 && rq < back.rq * (1 + p.minRise)) return false;
    }
    return true;
  };

  return {
    onBatch(state: any, batch: any): any[] {
      const slot: number = batch.slot;
      for (const e of batch.events) ingest(e);
      prune(slot);

      const orders: any[] = [];
      const held: Map<string, { token_amount: bigint; cost_lamports: bigint }> = state.positions;
      const fee = state.txFeeLamports();
      let cash = state.freeCashLamports();

      const busy = new Map<string, string>();
      for (const [, order] of state.pending) busy.set(order.order.mint, order.order.side);

      const touched = new Set<string>();
      for (const e of batch.events) touched.add(e.mint);

      // ---- exits, then adds, on positions already open ----
      for (const [mint, pos] of held) {
        touched.add(mint);
        const curve = state.curves.get(mint);
        const c = book.get(mint);
        if (curve === undefined || curve.complete || c === undefined) continue;
        const tokens: bigint = pos.token_amount;
        const cost = Number(pos.cost_lamports);
        if (tokens <= 0n || cost <= 0) continue;
        const price = priceOf(curve);
        const gain = (Number(tokens) * price) / cost - 1;
        if (gain > c.bestGain) {
          c.bestGain = gain;
          c.bestAt = slot;
        }
        if (c.openedAt < 0) c.openedAt = slot;
        if (busy.get(mint) === 'sell') continue;

        const armed = c.bestGain >= p.trailArm;
        const floorHit = gain <= -(armed ? p.stopPct : p.earlyStopPct);
        const devHit = p.exitOnDevSell && c.creatorSoldAt >= slot - 3;
        const stale = p.stallSlots > 0 && slot - c.bestAt >= p.stallSlots;
        const faded = armed && gain <= c.bestGain - p.trailPct;
        const tooLong = slot - c.openedAt >= p.maxHold;
        let amount = 0n;
        if (devHit || floorHit || tooLong || faded || stale) {
          amount = tokens;
        } else if (!c.bankedOnce && gain >= p.tp1Gain) {
          amount = (tokens * BigInt(Math.round(p.tp1Frac * 10_000))) / UNIT;
        }
        if (amount > 0n) {
          orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: p.sellSlippageBps });
          if (amount === tokens) {
            c.barredUntil = slot + p.cooldown;
            c.openedAt = -1;
            c.addsDone = 0;
            c.invested = 0n;
            c.bankedOnce = false;
            c.bestGain = -1;
            c.bestAt = slot;
          } else {
            c.bankedOnce = true;
          }
          continue;
        }

        // Pyramid: the curve is above our last buy, so press the winner.
        const rising = c.lastBuyPrice > 0 && price >= c.lastBuyPrice * (1 + p.pressGain);
        if (busy.get(mint) === undefined && rising && c.addsDone < p.maxAdds) {
          let spend = state.maxBuyLamports(mint);
          const room = lamports(p.coinCapSol) - c.invested;
          const cap = lamports(p.stakeSol);
          if (spend > cap) spend = cap;
          if (spend > room) spend = room;
          const afford = cash - fee;
          if (spend > afford) spend = afford;
          if (spend >= lamports(p.minSpendSol)) {
            orders.push({ side: 'buy', mint, quote_lamports: spend, max_slippage_bps: p.slippageBps });
            cash -= spend + fee;
            c.addsDone += 1;
            c.invested += spend;
            c.lastBuyPrice = price;
          }
        }
      }

      // ---- new entries, strongest inflow first ----
      const candidates: { mint: string; c: Coin }[] = [];
      for (const mint of touched) {
        if (held.has(mint) || busy.has(mint)) continue;
        const c = book.get(mint);
        const curve = state.curves.get(mint);
        if (c === undefined || curve === undefined) continue;
        if (worthEntering(c, curve, slot)) candidates.push({ mint, c });
      }
      candidates.sort((a, b) => b.c.inflow - a.c.inflow);

      let open = state.committedPositionCount();
      for (const { mint, c } of candidates) {
        if (open >= p.maxPositions) break;
        const curve = state.curves.get(mint);
        let spend = state.maxBuyLamports(mint);
        const cap = lamports(p.stakeSol);
        if (spend > cap) spend = cap;
        const afford = cash - fee;
        if (spend > afford) spend = afford;
        if (spend < lamports(p.minSpendSol)) continue;
        orders.push({ side: 'buy', mint, quote_lamports: spend, max_slippage_bps: p.slippageBps });
        cash -= spend + fee;
        c.lastProbe = slot;
        c.openedAt = slot;
        c.lastBuyPrice = priceOf(curve);
        c.addsDone = 0;
        c.invested = spend;
        c.bankedOnce = false;
        c.bestGain = -1;
        c.bestAt = slot;
        open += 1;
      }

      return orders;
    },
  };
}
