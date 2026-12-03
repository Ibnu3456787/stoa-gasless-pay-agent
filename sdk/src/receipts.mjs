/**
 * sdk/src/receipts.mjs — signed receipt-chain surface of the SDK.
 * Re-exports lib/receipts.mjs: EIP-712-signed, hash-chained payment
 * receipts with offline cryptographic verification.
 */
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
} from '../../lib/receipts.mjs';
