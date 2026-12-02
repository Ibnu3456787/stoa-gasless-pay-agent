/**
 * lib/policy.mjs — the agent payment policy gate, shared by every payer path.
 *
 * The agent evaluates a candidate payment against verifier/policy.json
 * BEFORE signing the EIP-3009 authorization. Anything outside policy is
 * refused locally: no signature is produced, nothing goes on-chain.
 * Rules: per-payment cap, daily cap (measured from chain Transfer-out
 * logs), payee allowlist, max validity window, relayer-must-differ, and a
 * relayer gas-price ceiling (the relayer refuses to submit when the chain
 * gas price exceeds the configured cap, so a gas spike cannot drain it).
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
    reasons.push(`day volume would reach ${formatUnits(dayVolumeBefore + value, decimals)} USDG, over daily cap ${policy.dailyCapUsdg} USDG`);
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

/**
 * Measure the payer's USDG outflow so far in the current UTC day, from
 * Transfer logs, scanning backwards from the latest block. The scan is
 * chunked and capped; the returned note states exactly what was scanned.
 * Robinhood Chain's RPC leaks wrong-topic logs under topic filtering, so
 * topics[0] is re-checked client-side for every log.
 */
export async function measureDayVolume(client, token, payer, { maxBlocks = 200000n } = {}) {
  const latest = await client.getBlock();
  const dayStart = BigInt(Math.floor(Number(latest.timestamp) / 86400) * 86400);
  const transferTopic = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
  // Find the first block of the current UTC day by binary search on block
  // timestamps (~17 reads), instead of fetching a block per log. The public
  // RPC rate-limits eth_getLogs, so keep the scan to a handful of chunks
  // with pauses and one backoff retry on 429.
  let lo = latest.number > maxBlocks ? latest.number - maxBlocks : 0n;
  let hi = latest.number;
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    const b = await client.getBlock({ blockNumber: mid });
    if (b.timestamp < dayStart) lo = mid + 1n;
    else hi = mid;
  }
  const dayStartBlock = lo;
  let volume = 0n;
  const CHUNK = 10000n;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let from = dayStartBlock; from <= latest.number; from += CHUNK) {
    const to = from + CHUNK - 1n > latest.number ? latest.number : from + CHUNK - 1n;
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
      if (log.topics[0] !== transferTopic) continue; // RPC topic-filter leak guard
      volume += log.args.value;
    }
    if (to < latest.number) await sleep(300);
  }
  return { volume, note: `scanned blocks ${dayStartBlock}..${latest.number} for UTC day starting ${dayStart}` };
}
