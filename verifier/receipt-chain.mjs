/**
 * receipt-chain.mjs — verify the signed receipt chain end to end.
 *
 * Two layers, both from data anyone can fetch:
 *   1. Cryptographic (offline): indices sequential, every prevHash links
 *      to the previous receipt's hash, every hash recomputes from the
 *      receipt fields, every EIP-712 signature recovers to the agent
 *      wallet. Deleting, reordering or editing any payment breaks this.
 *   2. On-chain cross-check: every receipt's tx exists and succeeded at
 *      the stated block, and its receipt contains a Transfer log
 *      (payer -> payee, exact value) and an AuthorizationUsed log with
 *      the receipt's nonce. A receipt cannot attest to a payment that
 *      did not happen.
 *
 * Usage: node verifier/receipt-chain.mjs [--rpc <url>] [--offline]
 * Exit 0 only if every check passes. Read-only: no keys, no signing.
 */

import { createPublicClient, http, parseAbi, decodeEventLog } from 'viem';
import { loadChain, verifyChainCrypto } from '../lib/receipts.mjs';

const RPC_URL =
  process.argv.includes('--rpc')
    ? process.argv[process.argv.indexOf('--rpc') + 1]
    : (process.env.RPC_URL ?? 'https://rpc.mainnet.chain.robinhood.com');
const OFFLINE = process.argv.includes('--offline');
const CHAIN_ID = 4663;
const USDG = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168';

const usdgAbi = parseAbi([
  'event Transfer(address indexed from, address indexed to, uint256 value)',
  'event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)',
]);
const chainDef = { id: CHAIN_ID, name: 'Robinhood Chain', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC_URL] } } };
const eq = (a, b) => a?.toLowerCase() === b?.toLowerCase();

async function main() {
  const chain = loadChain();
  console.log('=== signed receipt chain — verification ===');
  console.log(`receipts: ${chain.receipts.length} | domain: ${chain.domain.name} v${chain.domain.version} (chain ${chain.domain.chainId})\n`);

  console.log('[1] cryptographic layer (offline)');
  const crypto = await verifyChainCrypto(chain);
  for (const c of crypto.checks) console.log(`  [${c.ok ? 'PASS' : 'FAIL'}] ${c.label}${c.detail ? ` — ${c.detail}` : ''}`);

  let chainOk = true;
  if (!OFFLINE) {
    console.log('\n[2] on-chain cross-check (every receipt vs its tx)');
    const client = createPublicClient({ chain: chainDef, transport: http(RPC_URL) });
    for (const r of chain.receipts) {
      const receipt = await client.getTransactionReceipt({ hash: r.txHash });
      const atBlock = String(receipt.blockNumber) === r.blockNumber;
      const transfers = [];
      const authUsed = [];
      for (const log of receipt.logs) {
        if (!eq(log.address, USDG)) continue;
        try {
          const d = decodeEventLog({ abi: usdgAbi, data: log.data, topics: log.topics });
          if (d.eventName === 'Transfer') transfers.push(d.args);
          if (d.eventName === 'AuthorizationUsed') authUsed.push(d.args);
        } catch { /* ignore non-USDG events */ }
      }
      const transferOk = transfers.some((t) => eq(t.from, r.payer) && eq(t.to, r.payee) && t.value === BigInt(r.valueBaseUnits));
      const nonceOk = authUsed.some((a) => eq(a.authorizer, r.payer) && a.nonce === r.nonce);
      const ok = receipt.status === 'success' && atBlock && transferOk && nonceOk;
      chainOk &&= ok;
      console.log(`  [${ok ? 'PASS' : 'FAIL'}] receipt ${r.index} (${r.method}): tx ${r.txHash.slice(0, 18)}… block ${r.blockNumber} — success=${receipt.status === 'success'}, blockMatch=${atBlock}, transferMatch=${transferOk}, nonceMatch=${nonceOk}`);
    }
  } else {
    console.log('\n[2] on-chain cross-check skipped (--offline)');
  }

  const ok = crypto.ok && chainOk;
  console.log(ok ? '\n=== RECEIPT CHAIN VERIFIED ===' : '\n=== RECEIPT CHAIN VERIFICATION FAILED ===');
  process.exit(ok ? 0 : 1);
}

main().catch((e) => {
  console.error(`FATAL: ${e.message}`);
  process.exit(2);
});
