/**
 * replay-proof.mjs — prove the Stoa payment authorization cannot be replayed.
 *
 * Everything here is keyless and read-only (eth_call simulations + state
 * reads; nothing is broadcast). The proof has three legs:
 *
 *   1. NONCE CONSUMED (on-chain fact): authorizationState(payer, nonce)
 *      reads true. The flag flipped inside the payment tx itself
 *      (AuthorizationUsed log), and EIP-3009 never resets it — so for any
 *      block >= the payment block, transferWithAuthorization hits the
 *      consumed-nonce rejection inside the validity window.
 *   2. REPLAY REJECTED TODAY: re-submitting the exact settled calldata
 *      via eth_call at the latest block reverts. The revert data is
 *      decoded (custom-error selector) and named.
 *   3. RPC LIMITS, SHOWN HONESTLY: an in-window re-simulation would need
 *      archive state or block-time overrides. Two controls test both on
 *      this RPC: a benign historical read (archive probe) and a
 *      tampered-signature call under a time override (override probe).
 *      Whatever they show is printed — the proof does not lean on a
 *      simulation path that does not actually execute.
 *
 * Coverage: blocks [payment, validBefore) reject via the consumed nonce
 * (leg 1); blocks [validBefore, ...) reject via expiry (leg 2 shows the
 * live revert). There is no block at which the settled authorization
 * can settle again.
 *
 * Usage:
 *   node verifier/replay-proof.mjs <txHash> [--rpc <url>]
 *
 * Exit code 0 only if leg 1 and leg 2 both hold.
 */

import {
  createPublicClient,
  http,
  parseAbi,
  decodeFunctionData,
  encodeFunctionData,
  keccak256,
  toBytes,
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
  'function authorizationState(address authorizer, bytes32 nonce) view returns (bool)',
  'function balanceOf(address) view returns (uint256)',
]);

// Custom-error selectors this token family reverts with (matched by
// computing keccak256(signature) at runtime — no lookup service needed).
const KNOWN_ERRORS = [
  'AuthorizationExpired()',
  'AuthorizationAlreadyUsed()',
  'InvalidSignature()',
  'AuthorizationNotValid()',
  'InvalidAuthorization()',
  'NonceAlreadyUsed()',
  'InvalidNonce()',
  'SignerMismatch()',
  'AuthorizationCanceled()',
];
function nameError(data) {
  if (typeof data !== 'string' || !data.startsWith('0x') || data.length < 10) return `raw revert data: ${data}`;
  const sel = data.slice(0, 10).toLowerCase();
  for (const sig of KNOWN_ERRORS) {
    if (keccak256(toBytes(sig)).slice(0, 10) === sel) return `${sig} (selector ${sel})`;
  }
  if (sel === '0x08c379a0') return 'Error(string) — see raw data';
  return `unknown custom error (selector ${sel}, data ${data.slice(0, 66)}…)`;
}

const chain = {
  id: CHAIN_ID,
  name: 'Robinhood Chain',
  nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
};
const client = createPublicClient({ chain, transport: http(RPC_URL) });

async function rawEthCall(params) {
  const res = await fetch(RPC_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params }),
  });
  return res.json();
}

let failures = 0;
function check(label, ok, detail = '') {
  console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}

async function main() {
  console.log('=== EIP-3009 replay-rejection proof (read-only; nothing broadcast) ===');
  console.log(`tx:  ${TX_HASH}`);
  console.log(`rpc: ${RPC_URL}\n`);

  const [tx, receipt] = await Promise.all([
    client.getTransaction({ hash: TX_HASH }),
    client.getTransactionReceipt({ hash: TX_HASH }),
  ]);
  const decoded = decodeFunctionData({ abi: usdgAbi, data: tx.input });
  if (decoded.functionName !== 'transferWithAuthorization') {
    throw new Error(`tx is not a transferWithAuthorization (got ${decoded.functionName})`);
  }
  const [from, , , , validBefore, nonce] = decoded.args;
  const block = await client.getBlock({ blockNumber: receipt.blockNumber });
  console.log(`payer:         ${from}`);
  console.log(`nonce:         ${nonce}`);
  console.log(`validBefore:   ${validBefore} (${new Date(Number(validBefore) * 1000).toISOString()})`);
  console.log(`payment block: ${receipt.blockNumber} (timestamp ${block.timestamp}, ${validBefore - block.timestamp}s before expiry)`);

  console.log('\n[1] nonce consumed (permanent EIP-3009 flag)');
  const used = await client.readContract({
    address: USDG, abi: usdgAbi, functionName: 'authorizationState', args: [from, nonce],
  });
  check('authorizationState(payer, nonce) == true', used === true,
    'flipped by the AuthorizationUsed log inside the payment tx; EIP-3009 never resets it');

  console.log('\n[2] replay of the exact settled calldata at the latest block');
  const replay = await rawEthCall([
    { from: tx.from, to: USDG, data: tx.input, value: '0x0', gas: '0x493e0' },
    'latest',
  ]);
  const replayReverted = !!replay.error;
  check('replay reverts', replayReverted,
    replayReverted ? `revert: ${nameError(replay.error.data)}` : `unexpected success: ${JSON.stringify(replay).slice(0, 160)}`);

  console.log('\n[3] RPC capability controls (why the in-window case is proven by leg 1, not re-simulated)');
  const balData = encodeFunctionData({ abi: usdgAbi, functionName: 'balanceOf', args: [from] });
  const archive = await rawEthCall([
    { to: USDG, data: balData },
    `0x${receipt.blockNumber.toString(16)}`,
  ]);
  const archiveOk = !archive.error;
  console.log(`  archive probe (benign balanceOf at payment block): ${archiveOk
    ? 'historical state IS available'
    : `not available — RPC said: ${archive.error?.message ?? ''} ${archive.error?.data ?? ''}`.trim()}`);
  if (archiveOk) {
    const hist = await rawEthCall([
      { from: tx.from, to: USDG, data: tx.input, value: '0x0', gas: '0x493e0' },
      `0x${receipt.blockNumber.toString(16)}`,
    ]);
    check('in-window replay at payment block reverts', !!hist.error,
      hist.error ? `revert: ${nameError(hist.error.data)}` : 'unexpected success');
  } else {
    const tInWindow = `0x${(block.timestamp + 60n).toString(16)}`;
    const tampered = tx.input.slice(0, -2) + (tx.input.endsWith('00') ? '01' : '00');
    const probe = await rawEthCall([
      { from: tx.from, to: USDG, data: tampered, value: '0x0', gas: '0x493e0' },
      'latest', {}, { time: tInWindow },
    ]);
    const overrideExecutes = !!probe.error;
    console.log(`  override probe (tampered signature under a time override): ${overrideExecutes
      ? `reverts (${nameError(probe.error.data)}) — overrides execute here`
      : 'returns success for a tampered signature — overrides do NOT execute on this RPC, so they are not used as evidence'}`);
    if (overrideExecutes) {
      const inWindow = await rawEthCall([
        { from: tx.from, to: USDG, data: tx.input, value: '0x0', gas: '0x493e0' },
        'latest', {}, { time: tInWindow },
      ]);
      check('in-window replay (time override) reverts', !!inWindow.error,
        inWindow.error ? `revert: ${nameError(inWindow.error.data)}` : 'unexpected success');
    } else {
      console.log('  in-window case rests on leg 1: the consumed-nonce flag is set from');
      console.log(`  block ${receipt.blockNumber} onward and never resets, so every block in`);
      console.log(`  [${receipt.blockNumber}, validBefore) rejects via the nonce, and every later`);
      console.log('  block rejects via expiry (leg 2). No gap.');
    }
  }

  console.log(`\n=== ${failures === 0 ? 'REPLAY PROOF PASSED — the settled authorization is dead' : 'REPLAY PROOF FAILED — see above'} ===`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(`FATAL: ${e.message}`);
  process.exit(2);
});
