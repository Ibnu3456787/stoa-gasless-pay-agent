/**
 * stoa-gasless-pay-sdk — gasless Stoa agent-service payments with USDG
 * on Robinhood Chain (x402 / EIP-3009).
 *
 * Quickstart:
 *   import { createStoaPayClient } from 'stoa-gasless-pay-sdk';
 *   const client = createStoaPayClient({ payer, relayer });
 *   const quote = await client.quote();          // terms + 402 cross-check
 *   const check = await client.policyCheck();    // ALLOW/REFUSE, no signing
 *   const dry = await client.pay();              // sign + simulate, no broadcast
 *   const live = await client.pay({ dryRun: false });
 *
 * Every payment is policy-gated before signing (per-payment cap,
 * rolling-24h cap measured from chain logs, payee allowlist, validity
 * bound, relayer-must-differ, gas-price ceiling) and simulated before
 * broadcast. See sdk/README.md for the full API reference.
 */

export { StoaPayClient, createStoaPayClient } from './client.mjs';
export { verifyPaymentTx, verifyReceiptsOnChain } from './verify.mjs';
export {
  loadPolicy,
  evaluatePolicy,
  measureVolumes,
  measureRollingVolume,
  measureDayVolume,
  DEFAULT_POLICY_PATH,
} from './policy.mjs';
export {
  RECEIPT_DOMAIN,
  RECEIPT_TYPES,
  GENESIS_PREV,
  CHAIN_PATH,
  receiptHash,
  loadChain,
  saveChain,
  appendReceipt,
  verifyChainCrypto,
} from './receipts.mjs';
export {
  CHAIN_ID,
  USDG,
  MULTICALL3,
  RPC_URL,
  STOA_API,
  VALIDITY_SECONDS,
  chain,
  usdgAbi,
  multicall3Abi,
  TRANSFER_TYPES,
  PolicyRefusal,
  encodeAuthorizationCall,
  loadKeyAccount,
  publicClient,
  walletClient,
} from '../../lib/stoa.mjs';
