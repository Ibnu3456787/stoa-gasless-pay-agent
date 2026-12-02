/**
 * Unit tests for batch calldata encoding + ERC-1271 digest handling
 * (lib/stoa.mjs pure helpers). Run: npm test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeFunctionData, encodeFunctionData, hashTypedData } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { encodeAuthorizationCall, usdgAbi, multicall3Abi, TRANSFER_TYPES, USDG, CHAIN_ID } from '../lib/stoa.mjs';

const PAYER = '0x538e7E6b0fFEa20864d7f6b3e944ddC07c4bb39E';
const SELLER = '0x198c5C93259BEacd55862B8bEA0474a78441f995';
const NONCE = '0x5fafa0521484171ff2329e3e005cd14ee7b0f98578c455586518a322c1a9608f';

function eoaAuth() {
  return {
    kind: 'eoa',
    message: { from: PAYER, to: SELLER, value: 10000n, validAfter: 0n, validBefore: 1796181800n, nonce: NONCE },
    v: 28, r: `0x${'11'.repeat(32)}`, s: `0x${'22'.repeat(32)}`,
  };
}

test('EOA authorization encodes to v/r/s overload and round-trips', () => {
  const data = encodeAuthorizationCall(eoaAuth());
  const decoded = decodeFunctionData({ abi: usdgAbi, data });
  assert.equal(decoded.functionName, 'transferWithAuthorization');
  assert.equal(decoded.args.length, 9);
  assert.equal(decoded.args[0], PAYER);
  assert.equal(decoded.args[2], 10000n);
  assert.equal(decoded.args[5], NONCE);
});

test('ERC-1271 authorization encodes to bytes overload', () => {
  const auth = {
    kind: 'erc1271',
    message: { from: '0x0000000000000000000000000000000000001271', to: SELLER, value: 10000n, validAfter: 0n, validBefore: 1796181800n, nonce: NONCE },
    signature: `0x${'ab'.repeat(65)}`,
  };
  const data = encodeAuthorizationCall(auth);
  const decoded = decodeFunctionData({ abi: usdgAbi, data });
  assert.equal(decoded.args.length, 7);
  assert.equal(decoded.args[6], auth.signature);
});

test('batch aggregate3 encoding round-trips with allowFailure=false', () => {
  const calls = [eoaAuth(), eoaAuth()].map((a) => ({ target: USDG, allowFailure: false, callData: encodeAuthorizationCall(a) }));
  const data = encodeFunctionData({ abi: multicall3Abi, functionName: 'aggregate3', args: [calls] });
  const decoded = decodeFunctionData({ abi: multicall3Abi, data });
  assert.equal(decoded.args[0].length, 2);
  assert.ok(decoded.args[0].every((c) => c.allowFailure === false && c.target === USDG));
});

test('ERC-1271 digest: owner signature recovers to owner over typed-data hash', async () => {
  const owner = privateKeyToAccount('0x00000000000000000000000000000000000000000000000000000000000a11ce');
  const domain = { name: 'Global Dollar', version: '1', chainId: CHAIN_ID, verifyingContract: USDG };
  const message = { from: '0x0000000000000000000000000000000000001271', to: SELLER, value: 10000n, validAfter: 0n, validBefore: 1796181800n, nonce: NONCE };
  const digest = hashTypedData({ domain, types: TRANSFER_TYPES, primaryType: 'TransferWithAuthorization', message });
  const signature = await owner.sign({ hash: digest });
  // The contract checks ecrecover(hash, v, r, s) == owner — mirror it here
  // via signTypedData recovery equivalence: signing the digest directly is
  // what USDG's ERC-1271 path feeds to isValidSignature.
  const { recoverAddress } = await import('viem');
  const recovered = await recoverAddress({ hash: digest, signature });
  assert.equal(recovered, owner.address);
});
