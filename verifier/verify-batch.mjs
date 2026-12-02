/**
 * verify-batch.mjs — independently verify a Multicall3 batch settlement.
 *
 * Decodes the aggregate3 calldata, then for EVERY inner EIP-3009
 * authorization checks, from chain data alone:
 *   1. batch tx succeeded, target is Multicall3, every inner call targets
 *      USDG with allowFailure=false (all-or-nothing)
 *   2. inner calldata decodes as transferWithAuthorization
 *   3. a matching Transfer log AND AuthorizationUsed log exist in the
 *      receipt (from/to/value/nonce all match calldata)
 *   4. the signature is valid: EOA signatures recover to the payer;
 *      contract-wallet (bytes) signatures pass the wallet's ERC-1271
 *      isValidSignature for the recomputed EIP-712 digest
 *   5. block timestamp inside (validAfter, validBefore)
 *   6. gasless: tx sender (relayer) != every payer; gas charged to sender
 *   7. every nonce consumed: authorizationState(payer, nonce) == true
 *
 * Usage: node verifier/verify-batch.mjs <txHash> [--rpc <url>]
 * Exit 0 only if every check passes. Read-only: no keys, no signing.
 */

import {
  createPublicClient, http, parseAbi, decodeFunctionData, decodeEventLog,
  recoverTypedDataAddress, hashTypedData, formatUnits,
} from 'viem';

const RPC_URL =
  process.argv.includes('--rpc')
    ? process.argv[process.argv.indexOf('--rpc') + 1]
    : (process.env.RPC_URL ?? 'https://rpc.mainnet.chain.robinhood.com');
const TX_HASH = process.argv.find((a) => /^0x[0-9a-fA-F]{64}$/.test(a));
if (!TX_HASH) { console.error('usage: node verifier/verify-batch.mjs <txHash> [--rpc <url>]'); process.exit(2); }

const CHAIN_ID = 4663;
const USDG = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168';
const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';

const usdgAbi = parseAbi([
  'function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)',
  'function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, bytes signature)',
  'function authorizationState(address authorizer, bytes32 nonce) view returns (bool)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
  'event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)',
]);
const multicall3Abi = parseAbi([
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)',
]);
const erc1271Abi = parseAbi(['function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)']);

const TYPES = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' }, { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' },
  ],
};
const DOMAIN = { name: 'Global Dollar', version: '1', chainId: CHAIN_ID, verifyingContract: USDG };

const chain = { id: CHAIN_ID, name: 'Robinhood Chain', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC_URL] } } };
const client = createPublicClient({ chain, transport: http(RPC_URL) });
const eq = (a, b) => a?.toLowerCase() === b?.toLowerCase();

let failures = 0;
function check(label, ok, detail = '') {
  console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}

async function main() {
  console.log('=== Stoa batch settlement — independent on-chain verification ===');
  console.log(`tx:    ${TX_HASH}`);
  console.log(`rpc:   ${RPC_URL} (chain ${CHAIN_ID})`);
  console.log(`explorer: https://robinhoodchain.blockscout.com/tx/${TX_HASH}\n`);

  const [tx, receipt] = await Promise.all([
    client.getTransaction({ hash: TX_HASH }),
    client.getTransactionReceipt({ hash: TX_HASH }),
  ]);
  const block = await client.getBlock({ blockNumber: receipt.blockNumber });

  console.log('[1] batch transaction');
  check('tx succeeded', receipt.status === 'success', `block ${receipt.blockNumber}, status ${receipt.status}`);
  check('tx.to is Multicall3', eq(tx.to, MULTICALL3), `to ${tx.to}`);
  check('tx carries no ETH value', tx.value === 0n, `value ${tx.value} wei`);

  const decoded = decodeFunctionData({ abi: multicall3Abi, data: tx.input });
  const calls = decoded.args[0];
  check('calldata decodes as aggregate3', decoded.functionName === 'aggregate3', `${calls.length} inner calls`);
  check('every inner call targets USDG with allowFailure=false (all-or-nothing)',
    calls.every((c) => eq(c.target, USDG) && c.allowFailure === false));

  // Decode receipt logs once (filter topics[0] client-side: this RPC leaks
  // wrong-topic logs under topic filtering).
  const transfers = [];
  const authUsed = [];
  for (const log of receipt.logs) {
    if (!eq(log.address, USDG)) continue;
    try {
      const d = decodeEventLog({ abi: usdgAbi, data: log.data, topics: log.topics });
      if (d.eventName === 'Transfer') transfers.push(d.args);
      if (d.eventName === 'AuthorizationUsed') authUsed.push(d.args);
    } catch { /* not a USDG event we decode */ }
  }

  for (const [i, call] of calls.entries()) {
    console.log(`\n[${i + 2}] inner authorization ${i + 1}/${calls.length}`);
    const inner = decodeFunctionData({ abi: usdgAbi, data: call.callData });
    const [from, to, value, validAfter, validBefore, nonce] = inner.args;
    const isBytes = inner.args.length === 7;
    check('calldata decodes as transferWithAuthorization', inner.functionName === 'transferWithAuthorization',
      isBytes ? 'bytes-signature (ERC-1271) overload' : 'v/r/s overload');
    console.log(`    payer (from):  ${from}`);
    console.log(`    payee (to):    ${to}`);
    console.log(`    value:         ${value} base units = ${formatUnits(value, 6)} USDG`);
    console.log(`    nonce:         ${nonce}`);

    check('matching Transfer log present',
      transfers.some((t) => eq(t.from, from) && eq(t.to, to) && t.value === value));
    check('matching AuthorizationUsed log present',
      authUsed.some((a) => eq(a.authorizer, from) && a.nonce === nonce));

    const message = { from, to, value, validAfter, validBefore, nonce };
    if (isBytes) {
      const digest = hashTypedData({ domain: DOMAIN, types: TYPES, primaryType: 'TransferWithAuthorization', message });
      const magic = await client.readContract({ address: from, abi: erc1271Abi, functionName: 'isValidSignature', args: [digest, inner.args[6]] });
      check('ERC-1271 isValidSignature returns magic 0x1626ba7e', magic === '0x1626ba7e', `got ${magic}`);
    } else {
      const [, , , , , , v, r, s] = inner.args;
      const signature = `${r}${s.slice(2)}${v.toString(16).padStart(2, '0')}`;
      const recovered = await recoverTypedDataAddress({ domain: DOMAIN, types: TYPES, primaryType: 'TransferWithAuthorization', message, signature });
      check('signature recovers to the payer', eq(recovered, from), recovered);
    }

    check('block timestamp inside validity window',
      block.timestamp > validAfter && block.timestamp < validBefore,
      `block ts ${block.timestamp}, window (${validAfter}, ${validBefore})`);
    check('sender (relayer) != payer — gasless', !eq(tx.from, from), `sender ${tx.from}`);
    const consumed = await client.readContract({ address: USDG, abi: usdgAbi, functionName: 'authorizationState', args: [from, nonce] });
    check('authorizationState(payer, nonce) == true (nonce consumed)', consumed === true);
  }

  console.log(`\n[gas] one tx settled ${calls.length} payments: gasUsed ${receipt.gasUsed} @ ${receipt.effectiveGasPrice} wei, charged to relayer ${tx.from}`);

  console.log(failures === 0 ? '\n=== ALL CHECKS PASSED ===' : `\n=== ${failures} CHECK(S) FAILED ===`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(`FATAL: ${e.message}`);
  process.exit(2);
});
