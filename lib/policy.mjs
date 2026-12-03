/**
 * lib/policy.mjs — the agent payment policy gate, shared by every payer path.
 *
 * The agent evaluates a candidate payment against verifier/policy.json
 * BEFORE signing the EIP-3009 authorization. Anything outside policy is
 * refused locally: no signature is produced, nothing goes on-chain.
 * Rules: per-payment cap, daily cap (enforced on a rolling 24h window
 * measured from chain Transfer-out logs — strictly stronger than a
 * calendar-day cap, which would allow 2x the cap across a midnight
 * boundary), payee allowlist, max validity window, relayer-must-differ,
 * and a relayer gas-price ceiling (the relayer refuses to submit when the
 * chain gas price exceeds the configured cap, so a gas spike cannot
 * drain it).
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseAbi, parseUnits, formatUnits } from 'viem';

const here = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_POLICY_PATH = join(here, '..', 'verifier', 'policy.json');

export const transferEventAbi = parseAbi([
  'event Transfer(address indexed from, address indexed to, uint256 value)',
]);

const eq = (a, b) => a?.toLowerCase() === b?.toLowerCase();

export function loadPolicy(path = process.env.POLICY_PATH ?? DEFAULT_POLICY_PATH) {
  const policy = JSON.parse(readFileSync(path, 'utf8'));
  // Env overrides exist so refusal paths can be exercised in tests/demos
  // without editing the committed policy (e.g. GAS_CEILING_WEI=1 forces a
  // gas-ceiling refusal at any real gas price).
  if (process.env.PER_PAYMENT_CAP_USDG) policy.perPaymentCapUsdg = process.env.PER_PAYMENT_CAP_USDG;
  if (process.env.GAS_CEILING_WEI) policy.gasPriceCeilingWei = process.env.GAS_CEILING_WEI;
  return policy;
}

/**
 * Evaluate one candidate payment. Pure function (chain reads happen in the
 * caller). Returns { ok, reasons[] }.
 * `dayVolumeBefore` is the payer's already-spent volume in the cap
 * enforcement window — callers pass the rolling-24h figure (see
 * measureVolumes), so the daily cap binds on any rolling 24h span, not
 * just within one UTC calendar day.
 * `now` is the evaluation time (seconds, BigInt). The validity rule bounds
 * the exposure window from `now`: an authorization with validAfter = 0 is
 * already active, so its window is validBefore - now.
 * `gasPriceWei` (optional) is checked against policy.gasPriceCeilingWei.
 */
export function evaluatePolicy(policy, candidate, decimals = 6) {
  const { payer, payee, value, validAfter, validBefore, submitter, dayVolumeBefore = 0n, now, gasPriceWei } = candidate;
  const reasons = [];
  const perPaymentCap = parseUnits(policy.perPaymentCapUsdg, decimals);
  const dailyCap = parseUnits(policy.dailyCapUsdg, decimals);
  if (value > perPaymentCap) {
    reasons.push(`value ${formatUnits(value, decimals)} USDG exceeds per-payment cap ${policy.perPaymentCapUsdg} USDG`);
  }
  if (dayVolumeBefore + value > dailyCap) {
    reasons.push(`spend volume would reach ${formatUnits(dayVolumeBefore + value, decimals)} USDG, over daily cap ${policy.dailyCapUsdg} USDG`);
  }
  if (!policy.allowedPayees.some((p) => eq(p, payee))) {
    reasons.push(`payee ${payee} is not on the allowlist`);
  }
  const windowStart = validAfter > now ? validAfter : now;
  const window = validBefore - windowStart;
  if (window > BigInt(policy.maxValiditySeconds)) {
    reasons.push(`validity window ${window}s (from evaluation time) exceeds max ${policy.maxValiditySeconds}s`);
  }
  if (policy.requireRelayerNotPayer && submitter && eq(submitter, payer)) {
    reasons.push('submitter == payer (not gasless; a relayer must submit)');
  }
  if (gasPriceWei !== undefined && policy.gasPriceCeilingWei !== undefined) {
    const ceiling = BigInt(policy.gasPriceCeilingWei);
    if (gasPriceWei > ceiling) {
      reasons.push(`gas price ${gasPriceWei} wei exceeds relayer ceiling ${ceiling} wei (refusing to relay into a gas spike)`);
    }
  }
  return { ok: reasons.length === 0, reasons };
}

const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

/**
 * First block whose timestamp is >= targetTs, by binary search on block
 * timestamps (~20 reads), searching back at most maxBlocks from latest.
 */
async function firstBlockAtOrAfter(client, targetTs, latest, maxBlocks) {
  let lo = latest.number > maxBlocks ? latest.number - maxBlocks : 0n;
  let hi = latest.number;
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    const b = await client.getBlock({ blockNumber: mid });
    if (b.timestamp < targetTs) lo = mid + 1n;
    else hi = mid;
  }
  return lo;
}

/**
 * Sum the payer's token outflow over [fromBlock, toBlock] from Transfer
 * logs. The scan is chunked; the public RPC rate-limits eth_getLogs, so
 * chunks pause briefly and 429s get a backoff retry. Robinhood Chain's
 * RPC leaks wrong-topic logs under topic filtering, so topics[0] is
 * re-checked client-side for every log.
 */
async function scanVolume(client, token, payer, fromBlock, toBlock) {
  if (fromBlock > toBlock) return 0n;
  let volume = 0n;
  const CHUNK = 10000n;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let from = fromBlock; from <= toBlock; from += CHUNK) {
    const to = from + CHUNK - 1n > toBlock ? toBlock : from + CHUNK - 1n;
    let logs;
    for (let attempt = 1; ; attempt++) {
      try {
        logs = await client.getLogs({
          address: token,
          event: transferEventAbi[0],
          args: { from: payer },
          fromBlock: from,
          toBlock: to,
        });
        break;
      } catch (e) {
        if (attempt >= 3 || !/429|Too Many Requests/i.test(e.message)) throw e;
        await sleep(3000 * attempt);
      }
    }
    for (const log of logs) {
      if (log.topics[0] !== TRANSFER_TOPIC) continue; // RPC topic-filter leak guard
      volume += log.args.value;
    }
    if (to < toBlock) await sleep(300);
  }
  return volume;
}

/**
 * Measure the payer's token outflow in two windows from Transfer logs:
 * the current UTC calendar day and a rolling window (default 24h ending
 * at the latest block). The rolling window always contains the calendar
 * day (midnight is <24h ago), so rollingVolume >= dayVolume; enforcing
 * the daily cap against the rolling figure is strictly stronger than a
 * calendar-day cap. One scan serves both: [windowStartBlock,
 * dayStartBlock) counts only toward rolling, [dayStartBlock, latest]
 * counts toward both. The returned note states exactly what was scanned.
 * maxBlocks bounds the backward search (1M blocks ≈ 42h at the chain's
 * current ~24k blocks/hour, comfortably covering a 24h window).
 */
export async function measureVolumes(client, token, payer, { windowSeconds = 86400, maxBlocks = 1000000n } = {}) {
  const latest = await client.getBlock();
  const dayStart = BigInt(Math.floor(Number(latest.timestamp) / 86400) * 86400);
  const windowStart = latest.timestamp - BigInt(windowSeconds);
  const dayStartBlock = await firstBlockAtOrAfter(client, dayStart, latest, maxBlocks);
  const windowStartBlock = windowStart >= dayStart
    ? dayStartBlock
    : await firstBlockAtOrAfter(client, windowStart, latest, maxBlocks);
  const dayVolume = await scanVolume(client, token, payer, dayStartBlock, latest.number);
  const preDayVolume = windowStartBlock < dayStartBlock
    ? await scanVolume(client, token, payer, windowStartBlock, dayStartBlock - 1n)
    : 0n;
  return {
    dayVolume,
    rollingVolume: preDayVolume + dayVolume,
    dayStart,
    windowStart,
    dayStartBlock,
    windowStartBlock,
    latestBlock: latest.number,
    note: `scanned blocks ${windowStartBlock}..${latest.number}; UTC day from ${dayStart} (block ${dayStartBlock}), rolling ${windowSeconds}s window from ${windowStart} (block ${windowStartBlock})`,
  };
}

/** Rolling-window outflow only (default 24h). */
export async function measureRollingVolume(client, token, payer, opts = {}) {
  const v = await measureVolumes(client, token, payer, opts);
  return { volume: v.rollingVolume, note: v.note };
}

/**
 * Calendar-UTC-day outflow only. Kept for callers that report the
 * calendar figure; cap enforcement uses the rolling volume (see
 * measureVolumes).
 */
export async function measureDayVolume(client, token, payer, { maxBlocks = 1000000n } = {}) {
  const v = await measureVolumes(client, token, payer, { maxBlocks });
  return {
    volume: v.dayVolume,
    note: `scanned blocks ${v.dayStartBlock}..${v.latestBlock} for UTC day starting ${v.dayStart}`,
  };
}
