/**
 * pay-batch.mjs — settle N Stoa service payments in ONE relay transaction.
 *
 * Each payment keeps its own Stoa /call terms (own nonce, own pay id), is
 * policy-gated and signed independently, and all authorizations settle
 * atomically via Multicall3.aggregate3 (allowFailure=false: all-or-
 * nothing). One relayer tx therefore buys N service calls — the relayer
 * pays one base fee instead of N, and no batch can half-settle.
 *
 * Usage:
 *   node pay-batch.mjs            # dry run: terms + policy + signatures only
 *   SEND=1 node pay-batch.mjs     # live: one Multicall3 tx, then redeem all
 * Env: COUNT (default 2), TOKENS (comma-separated brief tokens),
 *      SERVICE_ID, WALLET_KEY_FILE, RELAYER_KEY_FILE, RPC_URL, STOA_API.
 */

import {
  publicClient, loadPayer, loadRelayer, listServices, pickService, getTerms,
  signEoaAuthorization, relayBatch, redeemService, verifyPayment, PolicyRefusal, USDG,
} from './lib/stoa.mjs';
import { loadChain, saveChain, appendReceipt } from './lib/receipts.mjs';

const SEND = process.env.SEND === '1';
const COUNT = Number(process.env.COUNT ?? 2);
const TOKENS = (process.env.TOKENS ?? USDG).split(',').map((t) => t.trim()).filter(Boolean);

async function main() {
  console.log('=== stoa batch relay — N payments, one transaction ===');
  console.log(`mode: ${SEND ? 'LIVE (SEND=1)' : 'DRY RUN — nothing submitted on-chain'}`);
  const client = publicClient();
  const payer = loadPayer();
  const relayer = loadRelayer();
  console.log(`payer: ${payer.address} | relayer: ${relayer.address} | count: ${COUNT}`);

  const services = await listServices();
  const service = pickService(services, process.env.SERVICE_ID ?? null);
  console.log(`service: ${service.id} "${service.name}" — ${service.price} USDG/call`);

  const auths = [];
  let extraDayVolume = 0n;
  for (let i = 0; i < COUNT; i++) {
    const briefToken = TOKENS[i % TOKENS.length];
    const terms = await getTerms(service, briefToken);
    console.log(`\n[${i + 1}] terms: pay id ${terms.pay.id}, nonce ${terms.x402.nonce}, brief token ${briefToken}`);
    // extraDayVolume accumulates this batch's earlier items so the daily
    // cap is evaluated against the batch total, not per item in isolation.
    const auth = await signEoaAuthorization(client, payer, terms, relayer, { extraDayVolume });
    extraDayVolume += auth.message.value;
    console.log(`    policy: ALLOW (day volume before ${auth.gate.dayVolumeBefore}, gas ${auth.gate.gasPriceWei} wei)`);
    console.log(`    signed: value ${auth.message.value}, validBefore ${auth.message.validBefore}, signature ${auth.signature.slice(0, 12)}…[redacted]`);
    auths.push(auth);
  }

  if (!SEND) {
    console.log('\n=== DRY RUN COMPLETE ===');
    console.log(`${COUNT} authorizations signed and policy-checked. NOTHING submitted. Re-run with SEND=1.`);
    return;
  }

  const payerUsdgBefore = await client.readContract({ address: USDG, abi: [{ type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] }], functionName: 'balanceOf', args: [payer.address] });
  const payerEthBefore = await client.getBalance({ address: payer.address });
  const relayerEthBefore = await client.getBalance({ address: relayer.address });

  const { hash, receipt, gasUsed, effectiveGasPrice } = await relayBatch(client, relayer, auths);
  console.log(`\nbatch settled: tx ${hash}`);
  console.log(`  block ${receipt.blockNumber}, gasUsed ${gasUsed} @ ${effectiveGasPrice} wei (one tx for ${COUNT} payments)`);

  const chain = loadChain();
  for (const [i, auth] of auths.entries()) {
    const redeemed = await redeemService(auth.terms, payer.address);
    console.log(`\n[${i + 1}] redeem: HTTP ${redeemed.status}`);
    console.log(`    result: ${JSON.stringify(redeemed.body).slice(0, 600)}`);
    if (redeemed.status !== 200) throw new Error(`redeem ${i + 1} failed: HTTP ${redeemed.status}`);
    const verify = await verifyPayment(service.id, redeemed.header);
    console.log(`    verify: ${JSON.stringify(verify).slice(0, 300)}`);
    const block = await client.getBlock({ blockNumber: receipt.blockNumber });
    const r = await appendReceipt(chain, payer, {
      txHash: hash,
      blockNumber: receipt.blockNumber,
      payer: auth.message.from,
      payee: auth.message.to,
      valueBaseUnits: auth.message.value,
      nonce: auth.message.nonce,
      serviceId: service.id,
      payId: auth.terms.pay.id,
      method: 'eoa-batch-multicall3',
      timestamp: block.timestamp,
    });
    console.log(`    receipt #${r.index} appended: ${r.hash}`);
  }
  saveChain(chain);

  const payerUsdgAfter = await client.readContract({ address: USDG, abi: [{ type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] }], functionName: 'balanceOf', args: [payer.address] });
  const payerEthAfter = await client.getBalance({ address: payer.address });
  const relayerEthAfter = await client.getBalance({ address: relayer.address });
  console.log('\n=== BATCH COMPLETE ===');
  console.log(`- tx: ${hash} (block ${receipt.blockNumber})`);
  console.log(`- payer USDG: ${payerUsdgBefore} -> ${payerUsdgAfter} (delta ${payerUsdgAfter - payerUsdgBefore})`);
  console.log(`- payer ETH: ${payerEthBefore} -> ${payerEthAfter} (delta ${payerEthAfter - payerEthBefore}; gasless = 0)`);
  console.log(`- relayer ETH: ${relayerEthBefore} -> ${relayerEthAfter} (paid ${relayerEthBefore - relayerEthAfter} wei gas)`);
  console.log(`- receipts: chain now holds ${chain.receipts.length} receipts`);
}

main().catch((e) => {
  if (e instanceof PolicyRefusal) {
    console.error(`\nPOLICY REFUSAL (nothing signed for submission, nothing broadcast):`);
    for (const r of e.reasons) console.error(`  - ${r}`);
    process.exit(4);
  }
  console.error(`\nFATAL: ${e.message}`);
  process.exit(1);
});
