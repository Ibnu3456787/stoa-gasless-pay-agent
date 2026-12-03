/**
 * examples/verify-receipt.mjs — verify a settled payment and the signed
 * receipt chain from chain data alone, using only the SDK's read paths
 * (no keys needed).
 *
 *   node examples/verify-receipt.mjs [txHash]
 *
 * Default tx: the run-2 solo payment (block 127870191). Exit code 0
 * only if every check passes.
 */
import { createStoaPayClient } from '../src/index.mjs';

const TX_HASH = process.argv.find((a) => /^0x[0-9a-fA-F]{64}$/.test(a))
  ?? '0x09ea8c12927dcccc9ac840145d4595b079f48e2c42e83de168d910bf6726bce4';

async function main() {
  const client = createStoaPayClient(); // read-only: no accounts needed

  console.log(`=== verify payment tx ${TX_HASH} ===`);
  const v = await client.verifyPaymentTx(TX_HASH);
  for (const c of v.checks) console.log(`  [${c.ok ? 'PASS' : 'FAIL'}] ${c.label}${c.detail ? ` — ${c.detail}` : ''}`);
  for (const p of v.payments) {
    console.log(`  payment: ${p.payer} -> ${p.payee}, ${p.valueUsdg} USDG (${p.kind}), nonce ${p.nonce}`);
  }
  console.log(`  gas: ${v.tx.gasUsed} @ ${v.tx.effectiveGasPrice} wei, paid by relayer ${v.tx.from}`);

  console.log('\n=== verify signed receipt chain (crypto + on-chain cross-check) ===');
  const r = await client.verifyReceipts({ onChain: true });
  for (const c of r.checks) console.log(`  [${c.ok ? 'PASS' : 'FAIL'}] ${c.label}${c.detail ? ` — ${c.detail}` : ''}`);
  console.log(`  ${r.receiptCount} receipts`);

  const ok = v.ok && r.ok;
  console.log(`\n=== ${ok ? 'ALL CHECKS PASSED' : 'CHECKS FAILED'} ===`);
  process.exit(ok ? 0 : 1);
}

main().catch((e) => {
  console.error(`FATAL: ${e.message}`);
  process.exit(2);
});
