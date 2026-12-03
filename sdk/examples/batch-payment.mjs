/**
 * examples/batch-payment.mjs — settle N service payments in ONE
 * Multicall3 transaction with the SDK (all-or-nothing).
 *
 *   node examples/batch-payment.mjs                 # dry run (COUNT=2)
 *   COUNT=3 SEND=1 node examples/batch-payment.mjs  # live
 *
 * Each authorization is policy-gated with the batch's earlier items
 * accumulated into the rolling-24h volume, so the daily cap binds on
 * the batch total. Accounts come from the repo's key files; keys are
 * never printed.
 */
import { createStoaPayClient, PolicyRefusal } from '../src/index.mjs';
import { loadPayer, loadRelayer } from '../../lib/stoa.mjs';

const SEND = process.env.SEND === '1';
const COUNT = Number(process.env.COUNT ?? 2);

async function main() {
  const payer = loadPayer();
  const relayer = loadRelayer();
  const client = createStoaPayClient({
    payer,
    relayer,
    receiptChainPath: SEND ? undefined : null,
  });

  console.log(`payer: ${payer.address}, relayer: ${relayer.address}, batch size: ${COUNT}`);
  try {
    const result = await client.payBatch({ count: COUNT, dryRun: !SEND });
    if (result.dryRun) {
      if (!result.signed) {
        console.log(`\ndry run: batch NOT signed — ${result.reason}`);
        console.log('Fund the payer with USDG and re-run; nothing was submitted.');
        return;
      }
      for (const [i, a] of result.authorizations.entries()) {
        console.log(`  [${i + 1}] signed ${a.valueUsdg} USDG, nonce ${a.nonce} (rolling volume before: ${result.gates[i].rollingVolumeBefore})`);
      }
      console.log(`\nsimulation: ${result.simulation.ok ? `ok, gas estimate ${result.simulation.gasEstimate} for ${COUNT} payments in 1 tx` : `failed — ${result.simulation.error}`}`);
      console.log('Nothing submitted. Re-run with SEND=1 to settle live.');
      return;
    }
    console.log(`\nbatch settled: tx ${result.txHash} (block ${result.blockNumber}, gas ${result.gasUsed} for ${COUNT} payments)`);
    for (const [i, p] of result.payments.entries()) {
      console.log(`  [${i + 1}] pay id ${p.payId}, stoa verify: ${JSON.stringify(p.stoaVerify)}${p.receipt ? `, receipt #${p.receipt.index}` : ''}`);
    }
  } catch (e) {
    if (e instanceof PolicyRefusal) {
      console.log(`\nPOLICY REFUSAL: ${e.reasons.join('; ')}`);
      console.log('Nothing was signed, nothing submitted.');
      process.exit(4);
    }
    throw e;
  }
}

main().catch((e) => {
  console.error(`FATAL: ${e.message}`);
  process.exit(2);
});
