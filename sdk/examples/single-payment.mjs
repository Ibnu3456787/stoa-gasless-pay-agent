/**
 * examples/single-payment.mjs — pay one Stoa service call with the SDK.
 *
 *   node examples/single-payment.mjs          # dry run: quote, policy
 *                                             # check, sign, simulate
 *   SEND=1 node examples/single-payment.mjs   # live: relay + redeem
 *
 * Accounts come from the repo's key files (WALLET_KEY_FILE /
 * RELAYER_KEY_FILE env overrides; see lib/stoa.mjs). Keys are loaded at
 * runtime and never printed. The payer needs USDG (no ETH — the relayer
 * pays gas); the relayer needs a little ETH.
 */
import { createStoaPayClient, PolicyRefusal } from '../src/index.mjs';
import { loadPayer, loadRelayer } from '../../lib/stoa.mjs';

const SEND = process.env.SEND === '1';

async function main() {
  const payer = loadPayer();
  const relayer = loadRelayer();
  const client = createStoaPayClient({
    payer,
    relayer,
    receiptChainPath: SEND ? undefined : null, // only append receipts on live runs
  });

  console.log(`payer:   ${payer.address}`);
  console.log(`relayer: ${relayer.address}`);
  const balances = await client.balances();
  console.log(`payer balances: ${balances.usdg} USDG, ${balances.ethWei} wei ETH`);

  const quote = await client.quote();
  console.log(`\nservice: ${quote.service.id} "${quote.service.name}" — ${quote.service.priceUsdg} USDG/call`);
  console.log(`terms: pay ${quote.terms.amountUsdg} USDG to ${quote.terms.payTo} (402 cross-check passed)`);

  const check = await client.policyCheck();
  console.log(`\npolicy: ${check.decision} (rolling-24h volume before: ${check.rollingVolumeBefore} base units, UTC-day: ${check.dayVolumeBefore})`);
  if (!check.ok) for (const r of check.reasons) console.log(`  - ${r}`);

  try {
    const result = await client.pay({ dryRun: !SEND });
    if (result.dryRun) {
      if (!result.signed) {
        console.log(`\ndry run: authorization NOT signed — ${result.reason}`);
        console.log('Fund the payer with USDG and re-run; nothing was submitted.');
        return;
      }
      console.log(`\ndry run: signed ${result.authorization.valueUsdg} USDG authorization (nonce ${result.authorization.nonce})`);
      console.log(`simulation: ${result.simulation.ok ? `ok, gas estimate ${result.simulation.gasEstimate}` : `failed — ${result.simulation.error}`}`);
      console.log('Nothing submitted. Re-run with SEND=1 to settle live.');
      return;
    }
    console.log(`\nsettled: tx ${result.txHash} (block ${result.blockNumber}, gas ${result.gasUsed})`);
    console.log(`service result: ${JSON.stringify(result.serviceResult).slice(0, 300)}`);
    console.log(`stoa verify: ${JSON.stringify(result.stoaVerify)}`);
    if (result.receipt) console.log(`receipt #${result.receipt.index} appended: ${result.receipt.hash}`);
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
