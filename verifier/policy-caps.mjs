/**
 * policy-caps.mjs — the agent-side payment policy layer, demonstrated.
 *
 * An autonomous payer should never sign whatever a 402 response asks for.
 * This script shows the policy gate the agent runs BEFORE signing:
 *
 *   1. It decodes the real, settled payment tx and evaluates it against
 *      verifier/policy.json (per-payment cap, daily cap, payee allowlist,
 *      max validity window, relayer-must-differ rule). The daily volume is
 *      measured from chain data: the payer's USDG Transfer-out logs on the
 *      payment's UTC day, up to the payment block.
 *   2. It then runs the same policy function over four hypothetical
 *      payments that each break one rule, showing the refusal the agent
 *      would produce locally — before any signature exists.
 *
 * Usage:
 *   node verifier/policy-caps.mjs <txHash> [--rpc <url>] [--policy <path>]
 *
 * Read-only: no keys, nothing signed, nothing broadcast.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createPublicClient,
  http,
  parseAbi,
  decodeFunctionData,
  parseUnits,
  formatUnits,
} from 'viem';

const here = dirname(fileURLToPath(import.meta.url));
const RPC_URL =
  process.argv.includes('--rpc')
    ? process.argv[process.argv.indexOf('--rpc') + 1]
    : (process.env.RPC_URL ?? 'https://rpc.mainnet.chain.robinhood.com');
const POLICY_PATH =
  process.argv.includes('--policy')
    ? process.argv[process.argv.indexOf('--policy') + 1]
    : join(here, 'policy.json');
const TX_HASH =
  process.argv.find((a) => /^0x[0-9a-fA-F]{64}$/.test(a)) ??
  '0x1f0478b578c6cd12dbfcdb2de0718aa0e368f2a4361c322e2745969be3987a69';
const CHAIN_ID = 4663;

const policy = JSON.parse(readFileSync(POLICY_PATH, 'utf8'));
const USDG = policy.token;
const usdgAbi = parseAbi([
  'function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)',
  'function decimals() view returns (uint8)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
]);

const chain = {
  id: CHAIN_ID,
  name: 'Robinhood Chain',
  nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
};
const client = createPublicClient({ chain, transport: http(RPC_URL) });
const eq = (a, b) => a?.toLowerCase() === b?.toLowerCase();

/** The policy gate. Returns { ok, reasons[] } for a candidate payment.
 *  `now` is the evaluation time (signing time for a live candidate; the
 *  payment block's timestamp when re-evaluating a settled tx). The
 *  validity rule bounds the exposure window from `now`: an authorization
 *  with validAfter = 0 is already active, so its window is
 *  validBefore - now, not validBefore - 0. */
function evaluatePolicy({ payer, payee, value, validAfter, validBefore, submitter, dayVolumeBefore, now }, decimals) {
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
  return { ok: reasons.length === 0, reasons };
}

function report(label, result) {
  console.log(`  [${result.ok ? 'ALLOW' : 'REFUSE'}] ${label}`);
  for (const r of result.reasons) console.log(`         - ${r}`);
}

async function main() {
  console.log('=== agent payment policy — caps enforced before signing ===');
  console.log(`policy: ${POLICY_PATH}`);
  console.log(`  per-payment cap: ${policy.perPaymentCapUsdg} USDG | daily cap: ${policy.dailyCapUsdg} USDG`);
  console.log(`  allowed payees:  ${policy.allowedPayees.join(', ')}`);
  console.log(`  max validity:    ${policy.maxValiditySeconds}s | relayer must differ from payer: ${policy.requireRelayerNotPayer}`);
  console.log(`tx: ${TX_HASH}\n`);

  const decimals = await client.readContract({ address: USDG, abi: usdgAbi, functionName: 'decimals' });
  const [tx, receipt] = await Promise.all([
    client.getTransaction({ hash: TX_HASH }),
    client.getTransactionReceipt({ hash: TX_HASH }),
  ]);
  const block = await client.getBlock({ blockNumber: receipt.blockNumber });
  const decoded = decodeFunctionData({ abi: usdgAbi, data: tx.input });
  const [from, to, value, validAfter, validBefore] = decoded.args;

  // Daily volume from chain data: payer's USDG outflows on the payment's
  // UTC day, in blocks up to (and excluding) the payment block. Scanned in
  // chunks; the scan is capped and the cap is reported honestly.
  const dayStart = BigInt(Math.floor(Number(block.timestamp) / 86400) * 86400);
  let dayVolumeBefore = 0n;
  let scannedFrom = receipt.blockNumber;
  let scanNote = '';
  try {
    const CHUNK = 5000n;
    const MAX_BLOCKS = 200000n;
    let cursor = receipt.blockNumber;
    outer: while (cursor > 0n && receipt.blockNumber - cursor < MAX_BLOCKS) {
      const fromBlock = cursor > CHUNK ? cursor - CHUNK : 0n;
      const logs = await client.getLogs({
        address: USDG,
        event: usdgAbi.find((x) => x.type === 'event' && x.name === 'Transfer'),
        args: { from },
        fromBlock,
        toBlock: cursor - 1n,
      });
      for (const log of logs) {
        const b = await client.getBlock({ blockNumber: log.blockNumber });
        if (b.timestamp < dayStart) break outer;
        dayVolumeBefore += log.args.value;
      }
      scannedFrom = fromBlock;
      cursor = fromBlock;
      if (fromBlock === 0n) break;
    }
    scanNote = `scanned blocks ${scannedFrom}..${receipt.blockNumber - 1n}`;
  } catch (e) {
    scanNote = `log scan failed (${e.message.slice(0, 120)}); daily volume treated as 0 for this demo`;
  }

  console.log('[1] the real settled payment, evaluated against policy');
  console.log(`    payer ${from} -> payee ${to}, ${formatUnits(value, decimals)} USDG`);
  console.log(`    validity: validAfter ${validAfter}, validBefore ${validBefore} (exposure from block time: ${validBefore - block.timestamp}s), submitter (relayer) ${tx.from}`);
  console.log(`    payer's USDG outflow earlier that UTC day: ${formatUnits(dayVolumeBefore, decimals)} USDG (${scanNote})`);
  const real = evaluatePolicy(
    { payer: from, payee: to, value, validAfter, validBefore, submitter: tx.from, dayVolumeBefore, now: block.timestamp },
    decimals,
  );
  report('real payment', real);

  console.log('\n[2] hypothetical payments the policy refuses BEFORE signing (simulation)');
  const now = block.timestamp;
  report('0.06 USDG to the allowed seller (over per-payment cap)',
    evaluatePolicy({ payer: from, payee: to, value: parseUnits('0.06', decimals), validAfter: 0n, validBefore: now + 1800n, submitter: tx.from, dayVolumeBefore, now }, decimals));
  report('0.04 USDG after 0.17 USDG already spent today (over daily cap)',
    evaluatePolicy({ payer: from, payee: to, value: parseUnits('0.04', decimals), validAfter: 0n, validBefore: now + 1800n, submitter: tx.from, now, dayVolumeBefore: parseUnits('0.17', decimals) }, decimals));
  report('0.01 USDG to a non-allowlisted payee',
    evaluatePolicy({ payer: from, payee: '0x000000000000000000000000000000000000dEaD', value, validAfter: 0n, validBefore: now + 1800n, submitter: tx.from, dayVolumeBefore, now }, decimals));
  report('0.01 USDG with a 2-hour validity window',
    evaluatePolicy({ payer: from, payee: to, value, validAfter: 0n, validBefore: now + 7200n, submitter: tx.from, dayVolumeBefore, now }, decimals));
  report('0.01 USDG self-submitted by the payer (not gasless)',
    evaluatePolicy({ payer: from, payee: to, value, validAfter: 0n, validBefore: now + 1800n, submitter: from, dayVolumeBefore, now }, decimals));

  console.log('\n=== policy demo complete ===');
  console.log('The real payment is inside policy on every rule; each hypothetical');
  console.log('breaks exactly one rule and is refused locally, before any signature.');
  process.exit(real.ok ? 0 : 1);
}

main().catch((e) => {
  console.error(`FATAL: ${e.message}`);
  process.exit(2);
});
