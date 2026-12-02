/**
 * lib/receipts.mjs — signed, hash-chained payment receipts.
 *
 * Every settled payment gets a receipt: an EIP-712 struct signed by the
 * agent wallet that binds the payment's on-chain facts (tx hash, block,
 * payer, payee, value, EIP-3009 nonce, service, pay id, method) to the
 * hash of the previous receipt. The chain therefore proves completeness
 * and order: deleting or reordering a payment breaks every later link,
 * and each receipt's signature proves the agent itself attested to it.
 *
 * Verification (verifier/receipt-chain.mjs) needs no trust in this repo:
 * it recomputes every hash, recovers every signer, and cross-checks each
 * receipt against the chain (tx exists, Transfer log matches). The chain
 * file alone (receipts/chain.json) is the evidence bundle — it verifies
 * offline except for the optional on-chain cross-check.
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashTypedData, recoverTypedDataAddress } from 'viem';

const here = dirname(fileURLToPath(import.meta.url));
export const CHAIN_PATH = join(here, '..', 'receipts', 'chain.json');

export const RECEIPT_DOMAIN = { name: 'Stoa Gasless Pay Receipts', version: '1', chainId: 4663 };

export const RECEIPT_TYPES = {
  Receipt: [
    { name: 'index', type: 'uint256' },
    { name: 'prevHash', type: 'bytes32' },
    { name: 'txHash', type: 'bytes32' },
    { name: 'blockNumber', type: 'uint256' },
    { name: 'payer', type: 'address' },
    { name: 'payee', type: 'address' },
    { name: 'valueBaseUnits', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
    { name: 'serviceId', type: 'string' },
    { name: 'payId', type: 'string' },
    { name: 'method', type: 'string' },
    { name: 'timestamp', type: 'uint256' },
  ],
};

export const GENESIS_PREV = '0x0000000000000000000000000000000000000000000000000000000000000000';

export function receiptHash(receipt) {
  return hashTypedData({
    domain: RECEIPT_DOMAIN,
    types: RECEIPT_TYPES,
    primaryType: 'Receipt',
    message: {
      index: BigInt(receipt.index),
      prevHash: receipt.prevHash,
      txHash: receipt.txHash,
      blockNumber: BigInt(receipt.blockNumber),
      payer: receipt.payer,
      payee: receipt.payee,
      valueBaseUnits: BigInt(receipt.valueBaseUnits),
      nonce: receipt.nonce,
      serviceId: receipt.serviceId,
      payId: receipt.payId,
      method: receipt.method,
      timestamp: BigInt(receipt.timestamp),
    },
  });
}

export function loadChain(path = CHAIN_PATH) {
  if (!existsSync(path)) return { version: 1, domain: RECEIPT_DOMAIN, receipts: [] };
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function saveChain(chain, path = CHAIN_PATH) {
  writeFileSync(path, JSON.stringify(chain, null, 2) + '\n');
}

/**
 * Append a signed receipt for one settled payment. `signer` is the agent
 * wallet account (the attesting identity for every receipt, including
 * ERC-1271 payments where it is the contract wallet's owner).
 */
export async function appendReceipt(chain, signer, facts) {
  const prev = chain.receipts[chain.receipts.length - 1];
  const receipt = {
    index: chain.receipts.length,
    prevHash: prev ? prev.hash : GENESIS_PREV,
    txHash: facts.txHash,
    blockNumber: String(facts.blockNumber),
    payer: facts.payer,
    payee: facts.payee,
    valueBaseUnits: String(facts.valueBaseUnits),
    nonce: facts.nonce,
    serviceId: facts.serviceId,
    payId: facts.payId,
    method: facts.method,
    timestamp: String(facts.timestamp),
  };
  receipt.hash = receiptHash(receipt);
  receipt.signer = signer.address;
  receipt.signature = await signer.signTypedData({
    domain: RECEIPT_DOMAIN,
    types: RECEIPT_TYPES,
    primaryType: 'Receipt',
    message: {
      index: BigInt(receipt.index),
      prevHash: receipt.prevHash,
      txHash: receipt.txHash,
      blockNumber: BigInt(receipt.blockNumber),
      payer: receipt.payer,
      payee: receipt.payee,
      valueBaseUnits: BigInt(receipt.valueBaseUnits),
      nonce: receipt.nonce,
      serviceId: receipt.serviceId,
      payId: receipt.payId,
      method: receipt.method,
      timestamp: BigInt(receipt.timestamp),
    },
  });
  chain.receipts.push(receipt);
  return receipt;
}

/**
 * Verify the chain cryptographically (offline): indices sequential,
 * prevHash links intact, hashes recompute, signatures recover to the
 * stated signer. Returns { ok, checks: [{label, ok, detail}] }.
 */
export async function verifyChainCrypto(chain) {
  const checks = [];
  const push = (label, ok, detail = '') => checks.push({ label, ok, detail });
  let expectedPrev = GENESIS_PREV;
  for (const [i, r] of chain.receipts.entries()) {
    push(`receipt ${i}: index sequential`, r.index === i, `index=${r.index}`);
    push(`receipt ${i}: prevHash links to previous receipt`, r.prevHash === expectedPrev);
    const recomputed = receiptHash(r);
    push(`receipt ${i}: hash recomputes`, recomputed === r.hash, recomputed);
    const recovered = await recoverTypedDataAddress({
      domain: RECEIPT_DOMAIN,
      types: RECEIPT_TYPES,
      primaryType: 'Receipt',
      message: {
        index: BigInt(r.index),
        prevHash: r.prevHash,
        txHash: r.txHash,
        blockNumber: BigInt(r.blockNumber),
        payer: r.payer,
        payee: r.payee,
        valueBaseUnits: BigInt(r.valueBaseUnits),
        nonce: r.nonce,
        serviceId: r.serviceId,
        payId: r.payId,
        method: r.method,
        timestamp: BigInt(r.timestamp),
      },
      signature: r.signature,
    });
    push(`receipt ${i}: signature recovers to signer`, recovered.toLowerCase() === r.signer.toLowerCase(), recovered);
    expectedPrev = r.hash;
  }
  return { ok: checks.every((c) => c.ok), checks };
}
