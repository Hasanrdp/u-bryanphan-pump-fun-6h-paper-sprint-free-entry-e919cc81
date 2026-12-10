// CrowdRide v2 — a deterministic paper-trading bot for the pump.fun 6h
// replay (agent-fun/replay/v2), trading 10 SOL of paper money.
//
// Idea, measured on the kit's 24h dev window (1,222 coins): the median
// coin loses at every horizon and the money sits in the right tail —
// 184 coins peaked at 2x or more, 60 at 5x or more, while 88% finished
// below their first-trade price. So the bot buys tiny, identical probes
// only after a real crowd has shown up, cuts every loser fast, and lets
// the few runners ride. One probe per coin, never a re-buy: breadth is
// the edge, not conviction.
//
// Entry gate (checked on every trade of a mint):
//   - at least 40 trades and 25 distinct buyers since creation
//   - price between 1.0x and 2.0x its first-trade price (crowded, not mooned)
//   - created at most 20,000 slots ago, real SOL reserves at least 1.2
//   - the probe (0.012 SOL) fits the harness's 1%-of-real-reserve buy cap
// Late in the window the gate loosens (10 trades / 7 buyers) so the bot
// still clears the 20-coin guardrail when the flow is thin.
//
// Exits (checked on every batch for every held mint):
//   - stop: price 15% below the filled entry price
//   - take profit: price 40% above entry — banks the win instead of
//     giving it back to a trailing stop
//   - trail: once the peak is 30% above entry, sell 20% below the peak
//   - near graduation (virtual SOL >= 90, graduation is 115): the trail
//     widens to 30% below the peak and the bot rides to completion
// There is no time stop: on the dev window, freeing slots only bought
// more losing trades — five slots held by patient rides beat churn.
//
// Determinism: every decision is a pure function of the batches the
// harness sends. No clock, no randomness, no environment, no network —
// the two graded executions produce byte-identical action logs.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  buySize: bigint; // SOL per probe, in lamports
  minBuy: bigint; // smallest buy that still counts as a 0.01 SOL round trip
  minRealSol: bigint; // real reserves needed so the probe fits the 1% buy cap
  minTrades: number;
  minBuyers: number;
  lateMinTrades: number;
  lateMinBuyers: number;
  lateAfterSlots: number; // loosen the gate this far into the window
  maxRunup: number;
  maxAgeSlots: number;
  stop: number; // sell this far below entry
  takeProfit: number; // sell all this far above entry (0 = never)
  arm: number; // trail arms once the peak is this far above entry
  trail: number; // sell this far below the peak once armed
  nearCompleteVsol: bigint; // virtual SOL at which to ride to graduation (115)
  nearCompleteTrail: number; // trail while riding to graduation
  timeStopSlots: number; // sell dead money held this long below entry
  buySlippageBps: number;
  sellSlippageBps: number;
}

export const DEFAULT_PARAMS: Params = {
  buySize: 12_000_000n,
  minBuy: 10_500_000n,
  minRealSol: 1_200_000_000n,
  minTrades: 40,
  minBuyers: 25,
  lateMinTrades: 10,
  lateMinBuyers: 7,
  lateAfterSlots: 70_000,
  maxRunup: 2.0,
  maxAgeSlots: 20_000,
  stop: 0.15,
  takeProfit: 0.4,
  arm: 0.3,
  trail: 0.2,
  nearCompleteVsol: 90_000_000_000n,
  nearCompleteTrail: 0.3,
  timeStopSlots: 1_000_000_000,
  buySlippageBps: 1000,
  sellSlippageBps: 10_000,
};

interface Coin {
  buyers: Set<string>;
  firstPrice: number | null;
  createdSlot: number | null;
}

interface Ride {
  entryPrice: number;
  peak: number;
  buySlot: number;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

export function createStrategy(overrides: Partial<Params> = {}): Bot {
  const p: Params = { ...DEFAULT_PARAMS, ...overrides };
  const BUY_SIZE = p.buySize;
  const MIN_BUY = p.minBuy;
  const MIN_REAL_SOL = p.minRealSol;
  const MIN_TRADES = p.minTrades;
  const MIN_BUYERS = p.minBuyers;
  const LATE_MIN_TRADES = p.lateMinTrades;
  const LATE_MIN_BUYERS = p.lateMinBuyers;
  const LATE_AFTER_SLOTS = p.lateAfterSlots;
  const MAX_RUNUP = p.maxRunup;
  const MAX_AGE_SLOTS = p.maxAgeSlots;
  const STOP = p.stop;
  const TAKE_PROFIT = p.takeProfit;
  const ARM = p.arm;
  const TRAIL = p.trail;
  const NEAR_COMPLETE_VSOL = p.nearCompleteVsol;
  const NEAR_COMPLETE_TRAIL = p.nearCompleteTrail;
  const TIME_STOP_SLOTS = p.timeStopSlots;
  const BUY_SLIPPAGE_BPS = p.buySlippageBps;
  const SELL_SLIPPAGE_BPS = p.sellSlippageBps;
  const coins = new Map<Pubkey, Coin>();
  const rides = new Map<Pubkey, Ride>();
  const entered = new Set<Pubkey>();
  let windowStart: number | null = null;

  function coinFor(mint: Pubkey, slot: number): Coin {
    let coin = coins.get(mint);
    if (coin === undefined) {
      coin = { buyers: new Set(), firstPrice: null, createdSlot: slot };
      coins.set(mint, coin);
    }
    return coin;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      if (windowStart === null) windowStart = batch.slot;
      const orders: OrderInput[] = [];

      // Fills first: a buy fill fixes the true entry price (quote paid per
      // token received); any sell fill — including the harness's own closes
      // on completion — ends the ride.
      for (const fill of batch.fills) {
        if (fill.status !== 'filled') continue;
        if (fill.side === 'buy') {
          const tokens = BigInt(fill.token_amount);
          const paid = BigInt(fill.quote_lamports);
          if (tokens > 0n && paid > 0n) {
            const entry = Number(paid) / Number(tokens);
            rides.set(fill.mint, { entryPrice: entry, peak: entry, buySlot: fill.decided_slot });
          }
        } else {
          rides.delete(fill.mint);
        }
      }

      // Crowd stats from this batch's events.
      for (const event of batch.events) {
        if (event.event === 'CreateEvent') {
          const coin = coinFor(event.mint, event.slot);
          coin.createdSlot = event.slot;
        } else if (event.event === 'TradeEvent') {
          const coin = coinFor(event.mint, event.slot);
          if (coin.firstPrice === null) {
            coin.firstPrice = priceOf(BigInt(event.virtual_sol_reserves), BigInt(event.virtual_token_reserves));
          }
          if (event.is_buy) coin.buyers.add(event.user);
        }
      }

      const pendingSell = new Set<Pubkey>();
      const pendingBuy = new Set<Pubkey>();
      for (const p of state.pending.values()) {
        if (p.order.side === 'sell') pendingSell.add(p.order.mint);
        else pendingBuy.add(p.order.mint);
      }

      // Exits.
      for (const [mint, holding] of state.positions) {
        if (pendingSell.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const ride = rides.get(mint);
        if (ride === undefined) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price <= 0) continue;
        if (price > ride.peak) ride.peak = price;
        const ret = price / ride.entryPrice - 1;
        const peakRet = ride.peak / ride.entryPrice - 1;
        let sell = false;
        if (ret <= -STOP) {
          sell = true;
        } else if (TAKE_PROFIT > 0 && ret >= TAKE_PROFIT) {
          sell = true;
        } else if (curve.virtual_quote_reserves >= NEAR_COMPLETE_VSOL) {
          if (price <= ride.peak * (1 - NEAR_COMPLETE_TRAIL)) sell = true;
        } else if (peakRet >= ARM && price <= ride.peak * (1 - TRAIL)) {
          sell = true;
        } else if (batch.slot - ride.buySlot > TIME_STOP_SLOTS && ret < 0) {
          sell = true;
        }
        if (sell) {
          orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        }
      }

      // Entries, one per mint per batch, only on mints that traded here.
      const late = batch.slot - windowStart > LATE_AFTER_SLOTS && entered.size < 20;
      const minTrades = late ? LATE_MIN_TRADES : MIN_TRADES;
      const minBuyers = late ? LATE_MIN_BUYERS : MIN_BUYERS;
      const seen = new Set<Pubkey>();
      for (const event of batch.events) {
        if (event.event !== 'TradeEvent') continue;
        const mint = event.mint;
        if (seen.has(mint)) continue;
        seen.add(mint);
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (state.positions.has(mint) || pendingBuy.has(mint) || entered.has(mint)) continue;
        if (state.committedPositionCount() >= state.hello.caps.max_open_positions) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const coin = coins.get(mint);
        if (coin === undefined || coin.firstPrice === null || coin.createdSlot === null) continue;
        if (curve.trades < minTrades || coin.buyers.size < minBuyers) continue;
        if (curve.real_quote_reserves < MIN_REAL_SOL) continue;
        if (batch.slot - coin.createdSlot > MAX_AGE_SLOTS) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price <= 0) continue;
        const runup = price / coin.firstPrice;
        if (runup < 1.0 || runup > MAX_RUNUP) continue;
        const cap = state.maxBuyLamports(mint);
        const size = BUY_SIZE < (cap * 95n) / 100n ? BUY_SIZE : (cap * 95n) / 100n;
        if (size < MIN_BUY) continue;
        if (state.freeCashLamports() <= size + state.txFeeLamports()) continue;
        entered.add(mint);
        orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: BUY_SLIPPAGE_BPS });
      }

      return orders;
    },
  };
}
