// Quiet Tape Sniper — Pump.fun 6H Paper Sprint (Dec 17).
//
// Ranking is net PnL in SOL over six forward hours of chain replay.
// Guardrails: a round trip of at least 0.01 SOL on at least 20 distinct
// coins, and maximum drawdown no worse than 50%.
//
// Why "quiet tape": curve fees near 1.25% a side mean every round trip
// starts about 2.5% underwater, before price impact. The previous
// generation of this idea traded 49 coins and bled fees. This bot does
// the opposite — it sits still most of the time and only spends when
// the tape is unmistakably one-sided:
//
//   * the curve already holds 20–60 SOL of real reserve (past the
//     stillborn-launch zone, not yet so large that flow stops moving it)
//     and, when its creation was observed, is at least 600 slots old;
//   * over the last 30 slots at least 3.5 SOL was bought against a net
//     inflow of at least 3 SOL, from at least 10 different wallets, with
//     no wallet above 30% of buy flow and sells under 22% of gross;
//   * price has drifted only -1%..+8% across that window, so the bot is
//     joining early pressure, never chasing a candle that already ran;
//   * the pressure is still accelerating: the newest 12 slots alone
//     carry at least 1 SOL of net buying and at least a quarter of the
//     whole window's net — a wave that peaked 25 slots ago is over.
//
// Sizing is deliberately small and quality-scaled: 0.10 SOL for a
// just-qualifying tape up to 0.18 SOL for an exceptional one, never
// above the per-reply reserve cap, at most three positions open at
// once, at most one fresh entry per batch. Exits are quick and
// unsentimental — take profit +35% net of fees, stop -7%, a tight
// trail once up 12%, a flow-reversal cut, a stale-trade cut when 220
// slots pass without clearing +3%, or a 700-slot hard timeout. Each
// mint is bought at most once; a fading curve is never re-entered.
//
// Guardrail pacing is separate from alpha: if filled distinct coins
// fall behind one per ~1800 slots (target capped at 24), a 0.02 SOL
// probe round trip on the most liquid recently-seen curve keeps the
// 20-coin floor safe for a few ten-thousandths of a SOL in fees.
//
// Protocol: agent-fun/replay/v2 — read a hello line, answer every batch
// with one reply echoing its seq, stop on done/EOF. Fully deterministic:
// no clock, no randomness, no environment; ties break by mint address.

type Side = 'buy' | 'sell';

interface Coin {
  vQuoteSol: number;
  vTokens: number;
  realSol: number;
  graduated: boolean;
  bornSlot: number; // -1 when creation was not observed
}

interface Print {
  slot: number;
  sol: number;
  isBuy: boolean;
  wallet: string;
  px: number;
}

interface Window {
  bought: number;
  sold: number;
  wallets: number;
  dominantShare: number;
  prints: number;
  openPx: number;
}

interface Holding {
  sinceSlot: number;
  bestRatio: number;
  probe: boolean;
}

interface InFlight {
  mint: string;
  side: Side;
  probe: boolean;
}

const LAMPORTS_PER_SOL = 1_000_000_000;
const FEE_KEEP = 0.9875; // ~1.25% curve fee kept by the curve

// Entry gates.
const LOOKBACK = 30;
const REAL_MIN = 20;
const REAL_MAX = 60;
const AGE_MIN = 600;
const NET_MIN = 3.0;
const BUY_MIN = 3.5;
const WALLETS_MIN = 10;
const DOMINANT_MAX = 0.3;
const SELL_SHARE_MAX = 0.22;
const DRIFT_MIN = -0.01;
const DRIFT_MAX = 0.08;
const FRESH_SPAN = 12; // newest slice that must still be accelerating
const FRESH_NET_MIN = 1.0;
const FRESH_NET_SHARE = 0.25;

// Risk envelope.
const STAKE_MAX = 0.18;
const STAKE_BASE = 0.1; // a just-qualifying tape earns only this much
const STAKE_MIN = 0.04;
const CONCURRENT_MAX = 3;
const BUY_SLIPPAGE_BPS = 800;

// Exit rules (ratios are net-of-fee sell value over cost).
const TP_RATIO = 1.35;
const SL_RATIO = 0.93;
const TRAIL_ARM = 1.12;
const TRAIL_KEEP = 0.88;
const HOLD_MAX_SLOTS = 700;
const REVERSAL_NET = -0.5;
const REVERSAL_AFTER = 40;
const STALE_AFTER = 220; // no +3% by here means the thesis is dead
const STALE_RATIO = 1.03;

// Guardrail probe pacing.
const PROBE_SOL = 0.02;
const PROBE_REAL_MIN = 30;
const PACE_GOAL = 24;
const PACE_SLOTS_EACH = 1800;
const REJECT_COOLDOWN = 300;

const coins = new Map<string, Coin>();
const prints = new Map<string, Print[]>();
const bag = new Map<string, { tokens: string; costSol: number }>();
const holding = new Map<string, Holding>();
const inFlight = new Map<string, InFlight>();
const everBought = new Set<string>();
const filledCoins = new Set<string>();
const coolUntil = new Map<string, number>();

let capPositions = 5;
let capOrders = 16;
let capBpsOfReal = 100;
let txFeeSol = 0.000105;
let cashSol = 10;
let startSlot = -1;
let idCounter = 0;

function coinOf(mint: string): Coin {
  let coin = coins.get(mint);
  if (!coin) {
    coin = { vQuoteSol: 30, vTokens: 1073000000000000, realSol: 0, graduated: false, bornSlot: -1 };
    coins.set(mint, coin);
  }
  return coin;
}

function spotPx(coin: Coin): number {
  return coin.vTokens > 0 ? coin.vQuoteSol / coin.vTokens : 0;
}

function notePrint(mint: string, print: Print): void {
  let list = prints.get(mint);
  if (!list) {
    list = [];
    prints.set(mint, list);
  }
  list.push(print);
  while (list.length > 0 && list[0].slot < print.slot - 240) list.shift();
}

function windowOf(mint: string, slot: number, span: number): Window {
  const w: Window = { bought: 0, sold: 0, wallets: 0, dominantShare: 0, prints: 0, openPx: 0 };
  const list = prints.get(mint);
  if (!list) return w;
  const byWallet = new Map<string, number>();
  for (const p of list) {
    if (p.slot < slot - span) continue;
    w.prints += 1;
    if (w.openPx === 0) w.openPx = p.px;
    if (p.isBuy) {
      w.bought += p.sol;
      byWallet.set(p.wallet, (byWallet.get(p.wallet) ?? 0) + p.sol);
    } else {
      w.sold += p.sol;
    }
  }
  w.wallets = byWallet.size;
  if (w.bought > 0) {
    for (const amount of byWallet.values()) {
      const share = amount / w.bought;
      if (share > w.dominantShare) w.dominantShare = share;
    }
  }
  return w;
}

// What selling `tokens` would net right now, fees and tx cost included.
function liquidationSol(coin: Coin, tokens: number): number {
  if (tokens <= 0 || coin.vTokens <= 0) return 0;
  const gross = (coin.vQuoteSol * tokens) / (coin.vTokens + tokens);
  return gross * FEE_KEEP - txFeeSol;
}

function busyMints(): Set<string> {
  const busy = new Set<string>();
  for (const order of inFlight.values()) busy.add(order.mint);
  return busy;
}

function spendableSol(): number {
  let free = cashSol;
  for (const order of inFlight.values()) {
    free -= txFeeSol;
    if (order.side === 'buy') free -= STAKE_MAX;
  }
  return free;
}

function placeBuy(mint: string, stakeSol: number, probe: boolean): object {
  idCounter += 1;
  const clientId = 'q' + idCounter;
  inFlight.set(clientId, { mint, side: 'buy', probe });
  everBought.add(mint);
  return {
    side: 'buy',
    client_id: clientId,
    mint,
    quote_lamports: String(Math.round(stakeSol * LAMPORTS_PER_SOL)),
    max_slippage_bps: probe ? 1000 : BUY_SLIPPAGE_BPS,
  };
}

function placeSell(mint: string, tokens: string): object {
  idCounter += 1;
  const clientId = 'q' + idCounter;
  inFlight.set(clientId, { mint, side: 'sell', probe: false });
  return {
    side: 'sell',
    client_id: clientId,
    mint,
    token_amount: tokens,
    max_slippage_bps: 10000,
  };
}

function exitWanted(mint: string, slot: number): boolean {
  const position = bag.get(mint);
  const hold = holding.get(mint);
  if (!position) return false;
  const coin = coinOf(mint);
  if (coin.graduated) return false;
  const ratio = position.costSol > 0 ? liquidationSol(coin, Number(position.tokens)) / position.costSol : 1;
  if (hold && ratio > hold.bestRatio) hold.bestRatio = ratio;
  if (hold?.probe) return true;
  if (ratio >= TP_RATIO) return true;
  if (ratio <= SL_RATIO) return true;
  if (hold && hold.bestRatio >= TRAIL_ARM && ratio <= hold.bestRatio * TRAIL_KEEP) return true;
  if (hold && slot - hold.sinceSlot >= HOLD_MAX_SLOTS) return true;
  if (hold && slot - hold.sinceSlot >= STALE_AFTER && ratio < STALE_RATIO) return true;
  if (hold && slot - hold.sinceSlot >= REVERSAL_AFTER && ratio < 1.02) {
    const w = windowOf(mint, slot, LOOKBACK);
    if (w.bought - w.sold <= REVERSAL_NET) return true;
  }
  return false;
}

interface Candidate {
  mint: string;
  quality: number;
  stake: number;
}

function scanCandidates(slot: number, touched: Set<string>, busy: Set<string>): Candidate[] {
  const found: Candidate[] = [];
  for (const mint of touched) {
    if (everBought.has(mint) || busy.has(mint) || bag.has(mint)) continue;
    if (slot < (coolUntil.get(mint) ?? 0)) continue;
    const coin = coinOf(mint);
    if (coin.graduated) continue;
    if (coin.realSol < REAL_MIN || coin.realSol > REAL_MAX) continue;
    if (coin.bornSlot >= 0 && slot - coin.bornSlot < AGE_MIN) continue;
    const w = windowOf(mint, slot, LOOKBACK);
    const net = w.bought - w.sold;
    if (net < NET_MIN || w.bought < BUY_MIN) continue;
    if (w.wallets < WALLETS_MIN) continue;
    if (w.dominantShare > DOMINANT_MAX) continue;
    const gross = w.bought + w.sold;
    if (gross > 0 && w.sold / gross > SELL_SHARE_MAX) continue;
    if (w.openPx > 0) {
      const drift = spotPx(coin) / w.openPx - 1;
      if (drift < DRIFT_MIN || drift > DRIFT_MAX) continue;
    }
    // Acceleration gate: the newest slice must still be carrying the
    // move, not coasting on buying that already finished.
    const fresh = windowOf(mint, slot, FRESH_SPAN);
    const freshNet = fresh.bought - fresh.sold;
    if (freshNet < FRESH_NET_MIN || freshNet < net * FRESH_NET_SHARE) continue;
    // Quality blends net inflow with breadth; breadth is what separates
    // a crowd from one wallet painting the tape.
    const quality = net * (1 + Math.min(w.wallets, 25) / 25);
    // Stake scales with quality: base size at the gate, full size only
    // when quality is roughly double the minimum qualifying tape.
    const scaled = STAKE_BASE + (STAKE_MAX - STAKE_BASE) * Math.min(1, Math.max(0, (quality - 4) / 5));
    const cap = (coin.realSol * capBpsOfReal) / 10000;
    const stake = Math.min(cap, scaled);
    if (stake < STAKE_MIN) continue;
    found.push({ mint, quality, stake });
  }
  found.sort((a, b) => b.quality - a.quality || (a.mint < b.mint ? -1 : 1));
  return found;
}

function probeMint(slot: number, touched: Set<string>, busy: Set<string>): string {
  let best = '';
  let bestReal = 0;
  for (const mint of touched) {
    if (everBought.has(mint) || busy.has(mint) || bag.has(mint)) continue;
    if (slot < (coolUntil.get(mint) ?? 0)) continue;
    const coin = coinOf(mint);
    if (coin.graduated || coin.realSol < PROBE_REAL_MIN) continue;
    if (windowOf(mint, slot, 90).prints < 3) continue;
    if (coin.realSol > bestReal || (coin.realSol === bestReal && mint < best)) {
      bestReal = coin.realSol;
      best = mint;
    }
  }
  if (best === '') return '';
  const cap = (bestReal * capBpsOfReal) / 10000;
  return cap >= PROBE_SOL ? best : '';
}

function decide(slot: number, touched: Set<string>): object[] {
  const orders: object[] = [];
  const busy = busyMints();

  // Exits always go first; freeing a slot matters more than a new entry.
  for (const mint of bag.keys()) {
    if (orders.length >= capOrders) break;
    if (busy.has(mint)) continue;
    if (exitWanted(mint, slot)) {
      orders.push(placeSell(mint, bag.get(mint)!.tokens));
      busy.add(mint);
    }
  }

  const room = Math.min(capPositions, CONCURRENT_MAX) - bag.size - inFlight.size;
  if (room > 0 && orders.length < capOrders) {
    // One fresh entry per batch, the single best candidate only.
    const best = scanCandidates(slot, touched, busy)[0];
    if (best && spendableSol() >= best.stake + txFeeSol) {
      orders.push(placeBuy(best.mint, best.stake, false));
      busy.add(best.mint);
    }
  }

  // Guardrail pacing: probe only while distinct filled coins lag pace.
  const elapsed = startSlot >= 0 ? slot - startSlot : 0;
  const paceGoal = Math.min(PACE_GOAL, 2 + Math.floor(elapsed / PACE_SLOTS_EACH));
  let probeRunning = false;
  for (const order of inFlight.values()) if (order.probe) probeRunning = true;
  for (const hold of holding.values()) if (hold.probe) probeRunning = true;
  const committed = filledCoins.size + inFlight.size;
  if (
    !probeRunning &&
    committed < paceGoal &&
    room > 0 &&
    orders.length < capOrders &&
    spendableSol() > PROBE_SOL + txFeeSol
  ) {
    const mint = probeMint(slot, touched, busy);
    if (mint !== '') orders.push(placeBuy(mint, PROBE_SOL, true));
  }

  return orders;
}

function onHello(msg: any): void {
  if (msg.caps) {
    capPositions = msg.caps.max_open_positions ?? capPositions;
    capOrders = msg.caps.max_orders_per_batch ?? capOrders;
    capBpsOfReal = msg.caps.max_order_bps_of_real_reserve ?? capBpsOfReal;
  }
  if (msg.fees) {
    txFeeSol =
      (Number(msg.fees.base_fee_lamports ?? 5000) + Number(msg.fees.priority_fee_lamports ?? 100000)) /
      LAMPORTS_PER_SOL;
  }
  if (msg.capital) cashSol = Number(msg.capital.lamports ?? 10000000000) / LAMPORTS_PER_SOL;
}

function onBatch(msg: any): object[] {
  const slot: number = msg.slot;
  if (startSlot < 0) startSlot = slot;
  const touched = new Set<string>();

  for (const fill of msg.fills ?? []) {
    const order = inFlight.get(fill.client_id);
    inFlight.delete(fill.client_id);
    if (!order) continue;
    if (fill.side === 'buy' && fill.status === 'filled') {
      filledCoins.add(fill.mint);
      holding.set(fill.mint, { sinceSlot: slot, bestRatio: 1, probe: order.probe });
    } else if (fill.side === 'buy') {
      // A buy that never landed never traded; allow one later retry.
      everBought.delete(fill.mint);
      coolUntil.set(fill.mint, slot + REJECT_COOLDOWN);
    } else if (fill.side === 'sell' && fill.status === 'filled') {
      holding.delete(fill.mint);
    }
  }

  if (msg.account) {
    cashSol = Number(msg.account.cash_lamports) / LAMPORTS_PER_SOL;
    bag.clear();
    for (const position of msg.account.positions ?? []) {
      if (Number(position.token_amount) > 0) {
        bag.set(position.mint, {
          tokens: String(position.token_amount),
          costSol: Number(position.cost_lamports) / LAMPORTS_PER_SOL,
        });
        if (!holding.has(position.mint)) {
          holding.set(position.mint, { sinceSlot: slot, bestRatio: 1, probe: false });
        }
      }
    }
    const busy = busyMints();
    for (const mint of [...holding.keys()]) {
      if (!bag.has(mint) && !busy.has(mint)) holding.delete(mint);
    }
  }

  for (const mark of msg.marks ?? []) {
    const coin = coinOf(mark.mint);
    coin.vQuoteSol = Number(mark.virtual_quote_reserves) / LAMPORTS_PER_SOL;
    coin.vTokens = Number(mark.virtual_token_reserves);
    coin.realSol = Number(mark.real_quote_reserves) / LAMPORTS_PER_SOL;
    touched.add(mark.mint);
  }

  for (const event of msg.events ?? []) {
    const coin = coinOf(event.mint);
    touched.add(event.mint);
    if (event.event === 'CreateEvent') {
      coin.bornSlot = event.slot;
      coin.vQuoteSol = Number(event.virtual_quote_reserves) / LAMPORTS_PER_SOL;
      coin.vTokens = Number(event.virtual_token_reserves);
      coin.realSol = 0;
    } else if (event.event === 'TradeEvent') {
      coin.vQuoteSol = Number(event.virtual_quote_reserves) / LAMPORTS_PER_SOL;
      coin.vTokens = Number(event.virtual_token_reserves);
      coin.realSol = Number(event.real_quote_reserves) / LAMPORTS_PER_SOL;
      notePrint(event.mint, {
        slot: event.slot,
        sol: Number(event.quote_amount ?? event.sol_amount ?? 0) / LAMPORTS_PER_SOL,
        isBuy: event.is_buy === true,
        wallet: String(event.user ?? ''),
        px: spotPx(coin),
      });
    } else if (event.event === 'CompleteEvent') {
      coin.graduated = true;
    }
  }

  return decide(slot, touched);
}

let pendingText = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  pendingText += chunk;
  let cut = pendingText.indexOf('\n');
  while (cut >= 0) {
    const line = pendingText.slice(0, cut).trim();
    pendingText = pendingText.slice(cut + 1);
    cut = pendingText.indexOf('\n');
    if (line === '') continue;
    const msg = JSON.parse(line);
    if (msg.type === 'hello') {
      onHello(msg);
    } else if (msg.type === 'batch') {
      const orders = onBatch(msg);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      process.exit(0);
    }
  }
});
