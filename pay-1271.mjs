/**
 * pay-1271.mjs — pay a Stoa service from an ERC-1271 contract wallet.
 *
 * The payer is contracts/src/Agent1271Wallet.sol (owner = agent EOA). The
 * owner signs the EIP-712 authorization digest; USDG validates it through
 * the wallet's isValidSignature (bytes-signature EIP-3009 overload); a
 * relayer submits. The contract wallet needs USDG but no ETH — the same
 * gasless property as the EOA path, for agents whose funds sit in a
 * contract wallet (smart-account agents).
 *
 * Usage:
 *   WALLET1271=0x… node pay-1271.mjs            # dry run
 *   WALLET1271=0x… SEND=1 node pay-1271.mjs     # live
 * Deploy the wallet first: node deploy-1271.mjs (prints the address).
 */

import {
  publicClient, loadPayer, loadRelayer, listServices, pickService, getTerms,
  sign1271Authorization, relaySingle, redeemService, verifyPayment, PolicyRefusal, USDG,
} from './lib/stoa.mjs';
import { loadChain, saveChain, appendReceipt } from './lib/receipts.mjs';

const SEND = process.env.SEND === '1';
const WALLET1271 = process.env.WALLET1271;
const TOKEN = process.env.TOKEN ?? USDG;

async function main() {
  if (!WALLET1271) throw new Error('set WALLET1271=0x… (deploy first: node deploy-1271.mjs)');
  console.log('=== stoa ERC-1271 contract-wallet payment ===');
  console.log(`mode: ${SEND ? 'LIVE (SEND=1)' : 'DRY RUN — nothing submitted on-chain'}`);
  const client = publicClient();
  const owner = loadPayer();
  const relayer = loadRelayer();
  console.log(`contract wallet (payer): ${WALLET1271}`);
  console.log(`owner (signer): ${owner.address} | relayer: ${relayer.address}`);

  const services = await listServices();
  const service = pickService(services, process.env.SERVICE_ID ?? null);
  console.log(`service: ${service.id} "${service.name}" — ${service.price} USDG/call`);

  const terms = await getTerms(service, TOKEN);
  console.log(`terms: pay id ${terms.pay.id}, nonce ${terms.x402.nonce}, payTo ${terms.x402.payTo}`);

  const auth = await sign1271Authorization(client, owner, WALLET1271, terms, relayer);
  console.log(`policy: ALLOW (day volume before ${auth.gate.dayVolumeBefore}, gas ${auth.gate.gasPriceWei} wei)`);
  console.log(`signed digest ${auth.digest} with owner key; wallet isValidSignature pre-flight: 0x1626ba7e OK`);
  console.log(`signature: ${auth.signature.slice(0, 12)}…[redacted while valid]`);

  if (!SEND) {
    console.log('\n=== DRY RUN COMPLETE ===');
    console.log('Authorization signed and ERC-1271-validated locally. NOTHING submitted. Re-run with SEND=1.');
    return;
  }

  const walletUsdgBefore = await client.readContract({ address: USDG, abi: [{ type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] }], functionName: 'balanceOf', args: [WALLET1271] });
  const walletEthBefore = await client.getBalance({ address: WALLET1271 });
  const relayerEthBefore = await client.getBalance({ address: relayer.address });

  const { hash, receipt, gasUsed, effectiveGasPrice } = await relaySingle(client, relayer, auth);
  console.log(`\nsettled: tx ${hash}`);
  console.log(`  block ${receipt.blockNumber}, gasUsed ${gasUsed} @ ${effectiveGasPrice} wei (relayer paid)`);

  const redeemed = await redeemService(terms, WALLET1271);
  console.log(`redeem: HTTP ${redeemed.status}`);
  console.log(`  result: ${JSON.stringify(redeemed.body).slice(0, 800)}`);
  if (redeemed.status !== 200) throw new Error(`redeem failed: HTTP ${redeemed.status}`);
  const verify = await verifyPayment(service.id, redeemed.header);
  console.log(`verify: ${JSON.stringify(verify).slice(0, 300)}`);

  const chain = loadChain();
  const block = await client.getBlock({ blockNumber: receipt.blockNumber });
  const r = await appendReceipt(chain, owner, {
    txHash: hash,
    blockNumber: receipt.blockNumber,
    payer: WALLET1271,
    payee: auth.message.to,
    valueBaseUnits: auth.message.value,
    nonce: auth.message.nonce,
    serviceId: service.id,
    payId: terms.pay.id,
    method: 'erc1271-contract-wallet',
    timestamp: block.timestamp,
  });
  saveChain(chain);
  console.log(`receipt #${r.index} appended: ${r.hash}`);

  const walletUsdgAfter = await client.readContract({ address: USDG, abi: [{ type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] }], functionName: 'balanceOf', args: [WALLET1271] });
  const walletEthAfter = await client.getBalance({ address: WALLET1271 });
  const relayerEthAfter = await client.getBalance({ address: relayer.address });
  console.log('\n=== ERC-1271 PAYMENT COMPLETE ===');
  console.log(`- tx: ${hash} (block ${receipt.blockNumber})`);
  console.log(`- contract wallet USDG: ${walletUsdgBefore} -> ${walletUsdgAfter} (delta ${walletUsdgAfter - walletUsdgBefore})`);
  console.log(`- contract wallet ETH: ${walletEthBefore} -> ${walletEthAfter} (delta ${walletEthAfter - walletEthBefore}; gasless = 0)`);
  console.log(`- relayer ETH: ${relayerEthBefore} -> ${relayerEthAfter} (paid ${relayerEthBefore - relayerEthAfter} wei gas)`);
}

main().catch((e) => {
  if (e instanceof PolicyRefusal) {
    console.error(`\nPOLICY REFUSAL (nothing broadcast):`);
    for (const r of e.reasons) console.error(`  - ${r}`);
    process.exit(4);
  }
  console.error(`\nFATAL: ${e.message}`);
  process.exit(1);
});
