/**
 * Unit tests for the signed receipt chain (lib/receipts.mjs).
 * Uses a throwaway test key (never a real wallet). Run: npm test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { privateKeyToAccount } from 'viem/accounts';
import { appendReceipt, verifyChainCrypto, receiptHash, GENESIS_PREV } from '../lib/receipts.mjs';

const signer = privateKeyToAccount('0x00000000000000000000000000000000000000000000000000000000000a11ce');
const facts = (i) => ({
  txHash: `0x${String(i).padStart(64, '0')}`,
  blockNumber: 127000000 + i,
  payer: signer.address,
  payee: '0x198c5C93259BEacd55862B8bEA0474a78441f995',
  valueBaseUnits: 10000n,
  nonce: `0x${String(i + 100).padStart(64, '0')}`,
  serviceId: 'ed1bd215',
  payId: `pay${i}`,
  method: 'eoa-single',
  timestamp: 1796180000 + i * 100,
});

test('empty chain verifies', async () => {
  const v = await verifyChainCrypto({ receipts: [] });
  assert.equal(v.ok, true);
});

test('two-receipt chain verifies and links', async () => {
  const chain = { receipts: [] };
  const r0 = await appendReceipt(chain, signer, facts(1));
  const r1 = await appendReceipt(chain, signer, facts(2));
  assert.equal(r0.prevHash, GENESIS_PREV);
  assert.equal(r1.prevHash, r0.hash);
  assert.equal(r0.hash, receiptHash(r0));
  const v = await verifyChainCrypto(chain);
  assert.equal(v.ok, true, JSON.stringify(v.checks.filter((c) => !c.ok)));
});

test('tampered value breaks hash check', async () => {
  const chain = { receipts: [] };
  await appendReceipt(chain, signer, facts(1));
  chain.receipts[0].valueBaseUnits = '99999';
  const v = await verifyChainCrypto(chain);
  assert.equal(v.ok, false);
});

test('deleted middle receipt breaks the link', async () => {
  const chain = { receipts: [] };
  await appendReceipt(chain, signer, facts(1));
  await appendReceipt(chain, signer, facts(2));
  await appendReceipt(chain, signer, facts(3));
  chain.receipts.splice(1, 1);
  const v = await verifyChainCrypto(chain);
  assert.equal(v.ok, false);
});

test('reordered receipts break verification', async () => {
  const chain = { receipts: [] };
  await appendReceipt(chain, signer, facts(1));
  await appendReceipt(chain, signer, facts(2));
  [chain.receipts[0], chain.receipts[1]] = [chain.receipts[1], chain.receipts[0]];
  const v = await verifyChainCrypto(chain);
  assert.equal(v.ok, false);
});

test('forged signature (wrong signer) rejected', async () => {
  const chain = { receipts: [] };
  const r = await appendReceipt(chain, signer, facts(1));
  const impostor = privateKeyToAccount(`0x${'00'.repeat(28)}bad5eed1`);
  const forged = { receipts: [{ ...r, signer: impostor.address }] };
  const v = await verifyChainCrypto(forged);
  assert.equal(v.ok, false);
});
