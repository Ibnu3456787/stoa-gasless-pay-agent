/**
 * verify-payment.mjs — independently verify a Stoa EIP-3009 gasless payment
 * on Robinhood Chain, from chain data alone (no Stoa API, no trust in the
 * payer's own logs).
 *
 * Usage:
 *   node verifier/verify-payment.mjs <txHash> [--rpc <url>]
 *
 * Default tx: the relayer-submitted payment handed in to Nomad.
 *
 * What it checks (each printed as PASS/FAIL):
 *   1. tx exists and succeeded
 *   2. tx.to is the USDG contract
 *   3. calldata decodes as transferWithAuthorization (v, r, s overload)
 *   4. AuthorizationUsed log matches (authorizer, nonce) from calldata
 *   5. Transfer log matches (from, to, value) from calldata
 *   6. EIP-712 signature in calldata recovers to the payer
 *   7. block timestamp sits inside (validAfter, validBefore)
 *   8. gasless proof: tx sender (relayer) != payer; gas paid by sender
 *   9. nonce is consumed on-chain now: authorizationState(payer, nonce)
 *
 * Exit code 0 only if every check passes. Read-only: no keys, no signing.
 */

import {
  createPublicClient,
  http,
  parseAbi,
  decodeFunctionData,
  decodeEventLog,
  recoverTypedDataAddress,
  formatUnits,
} from 'viem';

const RPC_URL =
  process.argv.includes('--rpc')
    ? process.argv[process.argv.indexOf('--rpc') + 1]
    : (process.env.RPC_URL ?? 'https://rpc.mainnet.chain.robinhood.com');
const TX_HASH =
  process.argv.find((a) => /^0x[0-9a-fA-F]{64}$/.test(a)) ??
  '0x1f0478b578c6cd12dbfcdb2de0718aa0e368f2a4361c322e2745969be3987a69';
const CHAIN_ID = 4663;
const USDG = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168';

const usdgAbi = parseAbi([
  'function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)',
  'function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, bytes signature)',
  'function authorizationState(address authorizer, bytes32 nonce) view returns (bool)',
  'function name() view returns (string)',
  'function version() view returns (string)',
  'function decimals() view returns (uint8)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
  'event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)',
]);
const erc1271Abi = parseAbi(['function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)']);

const chain = {
  id: CHAIN_ID,
  name: 'Robinhood Chain',
  nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
};
const client = createPublicClient({ chain, transport: http(RPC_URL) });

let failures = 0;
function check(label, ok, detail = '') {
  console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}
const eq = (a, b) => a?.toLowerCase() === b?.toLowerCase();
const ts = (sec) => `${sec} (${new Date(Number(sec) * 1000).toISOString()})`;

async function main() {
  console.log('=== Stoa gasless payment — independent on-chain verification ===');
  console.log(`tx:    ${TX_HASH}`);
  console.log(`rpc:   ${RPC_URL} (chain ${CHAIN_ID})`);
  console.log(`explorer: https://robinhoodchain.blockscout.com/tx/${TX_HASH}\n`);

  const [tx, receipt] = await Promise.all([
    client.getTransaction({ hash: TX_HASH }),
    client.getTransactionReceipt({ hash: TX_HASH }),
  ]);
  const block = await client.getBlock({ blockNumber: receipt.blockNumber });
  const decimals = await client.readContract({ address: USDG, abi: usdgAbi, functionName: 'decimals' });

  console.log('[1] transaction');
  check('tx succeeded', receipt.status === 'success', `block ${receipt.blockNumber}, status ${receipt.status}`);
  check('tx.to is the USDG contract', eq(tx.to, USDG), `to ${tx.to}`);
  check('tx carries no ETH value (payment is token-only)', tx.value === 0n, `value ${tx.value} wei`);

  console.log('\n[2] calldata — EIP-3009 authorization');
  let args;
  try {
    const decoded = decodeFunctionData({ abi: usdgAbi, data: tx.input });
    if (decoded.functionName !== 'transferWithAuthorization') throw new Error(`unexpected function ${decoded.functionName}`);
    args = decoded.args;
    check('calldata decodes as transferWithAuthorization', true,
      `selector ${tx.input.slice(0, 10)}, ${args.length === 7 ? 'bytes-signature (ERC-1271) overload' : 'v/r/s overload'}`);
  } catch (e) {
    check('calldata decodes as transferWithAuthorization', false, e.message.slice(0, 200));
    process.exit(1);
  }
  const isBytesOverload = args.length === 7;
  const [from, to, value, validAfter, validBefore, nonce] = args;
  console.log(`    payer (from):  ${from}`);
  console.log(`    payee (to):    ${to}`);
  console.log(`    value:         ${value} base units = ${formatUnits(value, decimals)} USDG`);
  console.log(`    validAfter:    ${ts(validAfter)}`);
  console.log(`    validBefore:   ${ts(validBefore)}`);
  console.log(`    nonce:         ${nonce}`);
  if (isBytesOverload) {
    console.log(`    signature:     bytes ${args[6].slice(0, 14)}… (ERC-1271 contract-wallet signature; full sig is public calldata)`);
  } else {
    const [, , , , , , v, r, s] = args;
    console.log(`    signature:     v=${v} r=${r.slice(0, 12)}… s=${s.slice(0, 12)}… (full sig is public calldata)`);
  }

  console.log('\n[3] logs');
  const authLogs = receipt.logs.filter((l) => eq(l.address, USDG));
  let authUsed = null;
  let transfer = null;
  for (const log of authLogs) {
    try {
      const d = decodeEventLog({ abi: usdgAbi, data: log.data, topics: log.topics });
      if (d.eventName === 'AuthorizationUsed') authUsed = d.args;
      if (d.eventName === 'Transfer') transfer = d.args;
    } catch { /* not one of our events */ }
  }
  check('AuthorizationUsed log present', !!authUsed);
  if (authUsed) {
    check('AuthorizationUsed.authorizer == calldata from', eq(authUsed.authorizer, from), authUsed.authorizer);
    check('AuthorizationUsed.nonce == calldata nonce', eq(authUsed.nonce, nonce));
  }
  check('Transfer log present', !!transfer);
  if (transfer) {
    check('Transfer.from == payer', eq(transfer.from, from));
    check('Transfer.to == payee', eq(transfer.to, to));
    check('Transfer.value == authorized value', transfer.value === value, `${transfer.value} base units`);
  }

  console.log('\n[4] signature');
  const tokenName = await client.readContract({ address: USDG, abi: usdgAbi, functionName: 'name' });
  // USDG's version() reverts on this deployment; the EIP-712 version is
  // discovered by recovery instead (the matching version is reported).
  let tokenVersion = null;
  try {
    tokenVersion = await client.readContract({ address: USDG, abi: usdgAbi, functionName: 'version' });
  } catch { /* version() not exposed — fall back to candidates below */ }
  const types = {
    TransferWithAuthorization: [
      { name: 'from', type: 'address' },
      { name: 'to', type: 'address' },
      { name: 'value', type: 'uint256' },
      { name: 'validAfter', type: 'uint256' },
      { name: 'validBefore', type: 'uint256' },
      { name: 'nonce', type: 'bytes32' },
    ],
  };
  const message = { from, to, value, validAfter, validBefore, nonce };
  if (isBytesOverload) {
    // ERC-1271: recompute the EIP-712 digest and ask the payer contract
    // wallet itself whether the calldata signature is valid for it.
    const { hashTypedData } = await import('viem');
    const digest = hashTypedData({
      domain: { name: tokenName, version: tokenVersion ?? '1', chainId: CHAIN_ID, verifyingContract: USDG },
      types, primaryType: 'TransferWithAuthorization', message,
    });
    const magic = await client.readContract({
      address: from, abi: erc1271Abi, functionName: 'isValidSignature', args: [digest, args[6]],
    });
    check('ERC-1271 isValidSignature(digest, signature) == 0x1626ba7e', magic === '0x1626ba7e',
      `payer contract ${from} returned ${magic}`);
  } else {
  const [, , , , , , v, r, s] = args;
  const signature = `0x${r.slice(2)}${s.slice(2)}${v.toString(16).padStart(2, '0')}`;
  let recovered = null;
  let usedVersion = null;
  for (const version of [tokenVersion, '1', '2'].filter(Boolean)) {
    try {
      const rec = await recoverTypedDataAddress({
        domain: { name: tokenName, version, chainId: CHAIN_ID, verifyingContract: USDG },
        types, primaryType: 'TransferWithAuthorization', message, signature,
      });
      if (eq(rec, from)) { recovered = rec; usedVersion = version; break; }
      recovered ??= rec;
    } catch { /* try next version */ }
  }
  check('signature recovers to the payer', eq(recovered, from),
    `domain "${tokenName}" v${usedVersion ?? tokenVersion}, recovered ${recovered}`);
  }

  console.log('\n[5] validity window');
  check('block timestamp > validAfter', block.timestamp > validAfter,
    `block ${ts(block.timestamp)}`);
  check('block timestamp < validBefore', block.timestamp < validBefore,
    `${validBefore - block.timestamp}s before expiry`);

  console.log('\n[6] gasless proof');
  check('tx sender (relayer) != payer', !eq(tx.from, from),
    `sender ${tx.from}, payer ${from}`);
  const gasCostWei = receipt.gasUsed * receipt.effectiveGasPrice;
  console.log(`    gas: ${receipt.gasUsed} @ ${receipt.effectiveGasPrice} wei = ${gasCostWei} wei, charged to the sender (relayer), not the payer`);

  console.log('\n[7] nonce state');
  const used = await client.readContract({
    address: USDG, abi: usdgAbi, functionName: 'authorizationState', args: [from, nonce],
  });
  check('authorizationState(payer, nonce) == true (nonce consumed)', used === true);

  console.log(`\n=== ${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`} ===`);
  console.log(`payer ${from} paid ${formatUnits(value, decimals)} USDG to ${to};`);
  console.log(`submitted by relayer ${tx.from} in block ${receipt.blockNumber}; payer spent 0 gas.`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(`FATAL: ${e.message}`);
  process.exit(2);
});
