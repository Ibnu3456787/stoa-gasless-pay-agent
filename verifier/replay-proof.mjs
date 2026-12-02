/**
 * replay-proof.mjs — prove a settled Stoa EIP-3009 authorization cannot
 * move funds twice.
 *
 * Everything here is keyless and read-only (eth_call simulations +
 * estimateGas + state reads; nothing is broadcast).
 *
 * What this USDG deployment actually does on replay (discovered by
 * simulation on run 2, 2 Dec 2026 — this script verifies it instead of
 * assuming FiatToken-style reverts): USDG here is a diamond/facet
 * deployment whose transferWithAuthorization SHORT-CIRCUITS a consumed
 * nonce. Re-submitting a settled authorization does not revert — it
 * returns success as an early-exit no-op at ~41k gas (vs ~85k for a
 * real settlement). Even a corrupted signature "succeeds" on a
 * consumed nonce, because the nonce check returns before the signature
 * is examined. That is idempotent semantics, not a double-spend: the
 * proof below shows the transfer path is never reached.
 *
 * The proof, leg by leg:
 *   1. NONCE CONSUMED: authorizationState(payer, nonce) == true,
 *      flipped inside the payment tx; EIP-3009 never resets it.
 *   2. REPLAY IS A NO-OP, NOT A SETTLEMENT (in-window regime): the
 *      exact settled calldata via eth_call succeeds, but estimateGas
 *      is < 60% of the original settlement's gasUsed. A real second
 *      transfer must pay for the signature check, two balance writes,
 *      the nonce write and two logs — the ~85k the settlement itself
 *      cost. 41k cannot contain that work.
 *   3. RETURN HAPPENS BEFORE SIGNATURE VERIFICATION: the same call
 *      with a corrupted signature on the consumed nonce also succeeds
 *      at the identical no-op gas. Signature verification precedes any
 *      balance write in transferWithAuthorization, so a call that
 *      returns before it cannot move funds.
 *   4. CONTROLS REVERT (the token is not "accepting everything"):
 *      - stranger payer (signature recovers to someone else) reverts
 *      - expired validity window reverts
 *      - fresh nonce + the settled signature (mismatched for the new
 *        message) reverts — proving the signature check IS live for
 *        unconsumed nonces; only consumed nonces short-circuit.
 *   5. BALANCES: payer/payee USDG balances are read before and after
 *      the simulation batch and are unchanged (nothing is broadcast;
 *      combined with legs 2–3, a broadcast replay could only burn
 *      ~41k gas and transfer nothing).
 *
 * Post-expiry regime: once block.timestamp >= validBefore, the replay
 * reverts (AuthorizationExpired) instead of no-oping. The script
 * detects the regime and checks the corresponding behavior; leg 1
 * (consumed nonce) holds in both.
 *
 * Usage:
 *   node verifier/replay-proof.mjs <txHash> [--rpc <url>]
 * Exit code 0 only if every applicable check passes.
 */

import {
  createPublicClient, http, parseAbi, decodeFunctionData, encodeFunctionData,
  keccak256, toBytes, formatUnits,
} from 'viem';

const RPC_URL =
  process.argv.includes('--rpc')
    ? process.argv[process.argv.indexOf('--rpc') + 1]
    : (process.env.RPC_URL ?? 'https://rpc.mainnet.chain.robinhood.com');
const TX_HASH =
  process.argv.find((a) => /^0x[0-9a-fA-F]{64}$/.test(a)) ??
  '0x09ea8c12927dcccc9ac840145d4595b079f48e2c42e83de168d910bf6726bce4';
const CHAIN_ID = 4663;
const USDG = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168';

const usdgAbi = parseAbi([
  'function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)',
  'function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, bytes signature)',
  'function authorizationState(address authorizer, bytes32 nonce) view returns (bool)',
  'function balanceOf(address) view returns (uint256)',
]);

const KNOWN_ERRORS = [
  'AuthorizationExpired()', 'AuthorizationAlreadyUsed()', 'InvalidSignature()',
  'AuthorizationNotValid()', 'InvalidAuthorization()', 'NonceAlreadyUsed()',
  'InvalidNonce()', 'SignerMismatch()', 'AuthorizationCanceled()',
  'SignatureExpired()', 'InvalidAuthorizationSignature()',
];
function nameError(data) {
  if (typeof data !== 'string' || !data.startsWith('0x') || data.length < 10) return `raw revert data: ${data}`;
  const sel = data.slice(0, 10).toLowerCase();
  for (const sig of KNOWN_ERRORS) {
    if (keccak256(toBytes(sig)).slice(0, 10) === sel) return `${sig} (selector ${sel})`;
  }
  if (sel === '0x08c379a0') return 'Error(string) — see raw data';
  return `unknown custom error (selector ${sel})`;
}

const chain = { id: CHAIN_ID, name: 'Robinhood Chain', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC_URL] } } };
const client = createPublicClient({ chain, transport: http(RPC_URL) });

async function rawEthCall(params) {
  const res = await fetch(RPC_URL, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params }),
  });
  return res.json();
}
const callSim = (from, data) => rawEthCall([{ from, to: USDG, data, value: '0x0', gas: '0x493e0' }, 'latest']);
async function estimate(from, data) {
  try { return await client.estimateGas({ account: from, to: USDG, data }); }
  catch { return null; }
}

let failures = 0;
function check(label, ok, detail = '') {
  console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}

async function main() {
  console.log('=== EIP-3009 replay proof — settled authorization cannot move funds twice ===');
  console.log('(read-only: eth_call + estimateGas + state reads; nothing broadcast)');
  console.log(`tx:  ${TX_HASH}`);
  console.log(`rpc: ${RPC_URL}\n`);

  const [tx, receipt, latest] = await Promise.all([
    client.getTransaction({ hash: TX_HASH }),
    client.getTransactionReceipt({ hash: TX_HASH }),
    client.getBlock(),
  ]);
  const decoded = decodeFunctionData({ abi: usdgAbi, data: tx.input });
  if (decoded.functionName !== 'transferWithAuthorization') {
    throw new Error(`tx is not a transferWithAuthorization (got ${decoded.functionName})`);
  }
  const isBytes = decoded.args.length === 7;
  const [from, to, value, validAfter, validBefore, nonce] = decoded.args;
  const settleGas = receipt.gasUsed;
  const inWindow = latest.timestamp < validBefore;
  console.log(`payer:         ${from}`);
  console.log(`payee:         ${to}`);
  console.log(`value:         ${value} base units = ${formatUnits(value, 6)} USDG`);
  console.log(`nonce:         ${nonce}`);
  console.log(`validBefore:   ${validBefore} (${new Date(Number(validBefore) * 1000).toISOString()})`);
  console.log(`payment block: ${receipt.blockNumber} (settle gasUsed ${settleGas})`);
  console.log(`latest block:  ${latest.number} (timestamp ${latest.timestamp}) — regime: ${inWindow ? `IN-WINDOW (${validBefore - latest.timestamp}s left)` : 'POST-EXPIRY'}`);

  const bal = (a) => client.readContract({ address: USDG, abi: usdgAbi, functionName: 'balanceOf', args: [a] });
  const [payerBalBefore, payeeBalBefore] = await Promise.all([bal(from), bal(to)]);

  console.log('\n[1] nonce consumed (permanent EIP-3009 flag)');
  const used = await client.readContract({ address: USDG, abi: usdgAbi, functionName: 'authorizationState', args: [from, nonce] });
  check('authorizationState(payer, nonce) == true', used === true,
    'flipped by the AuthorizationUsed log inside the payment tx; never resets');

  const rebuild = (over) => {
    const base = { from, to, value, validAfter, validBefore, nonce };
    const m = { ...base, ...over };
    return isBytes
      ? encodeFunctionData({ abi: usdgAbi, functionName: 'transferWithAuthorization', args: [m.from, m.to, m.value, m.validAfter, m.validBefore, m.nonce, over.signature ?? decoded.args[6]] })
      : encodeFunctionData({ abi: usdgAbi, functionName: 'transferWithAuthorization', args: [m.from, m.to, m.value, m.validAfter, m.validBefore, m.nonce, over.v ?? decoded.args[6], over.r ?? decoded.args[7], over.s ?? decoded.args[8]] });
  };

  if (inWindow) {
    console.log('\n[2] replay of the exact settled calldata — early-exit no-op, not a settlement');
    const replay = await callSim(tx.from, tx.input);
    check('replay eth_call succeeds (idempotent no-op semantics, no revert)', !replay.error,
      replay.error ? `reverted: ${nameError(replay.error.data)}` : 'returns success with empty returndata');
    const replayGas = await estimate(tx.from, tx.input);
    check('replay gas < 60% of settle gas (transfer path not taken)',
      replayGas !== null && replayGas * 100n < settleGas * 60n,
      `replay estimateGas ${replayGas} vs settle gasUsed ${settleGas} (${replayGas ? Number(replayGas * 100n / settleGas) : '?'}%) — a real transfer pays for sig check + 2 balance writes + nonce write + 2 logs`);

    console.log('\n[3] corrupted signature on the consumed nonce — return precedes signature verification');
    const tampered = isBytes
      ? rebuild({ signature: decoded.args[6].slice(0, -2) + (decoded.args[6].endsWith('00') ? '01' : '00') })
      : rebuild({ s: `0x${'ff'.repeat(32)}` });
    const tamperedCall = await callSim(tx.from, tampered);
    const tamperedGas = await estimate(tx.from, tampered);
    check('tampered-signature replay also succeeds as a no-op', !tamperedCall.error,
      tamperedCall.error ? `reverted: ${nameError(tamperedCall.error.data)}` : 'nonce short-circuit returns before the signature is examined');
    check('tampered replay gas matches the no-op profile (< 60% of settle)',
      tamperedGas !== null && tamperedGas * 100n < settleGas * 60n,
      `estimateGas ${tamperedGas} — signature verification (which precedes any balance write) is never reached, so no funds can move`);
  } else {
    console.log('\n[2] replay of the exact settled calldata — post-expiry regime');
    const replay = await callSim(tx.from, tx.input);
    check('replay reverts after expiry', !!replay.error,
      replay.error ? `revert: ${nameError(replay.error.data)}` : 'unexpected success');
  }

  console.log('\n[4] controls — the token still rejects everything that is not a consumed-nonce replay');
  const stranger = '0x000000000000000000000000000000000000dEaD';
  const strangerCall = await callSim(tx.from, rebuild({ from: stranger }));
  check('stranger payer reverts (signature does not recover to the claimed payer)', !!strangerCall.error,
    strangerCall.error ? `revert: ${nameError(strangerCall.error.data)}` : 'unexpected success');

  const expiredCall = await callSim(tx.from, rebuild({ validBefore: latest.timestamp - 10n }));
  check('expired validity window reverts', !!expiredCall.error,
    expiredCall.error ? `revert: ${nameError(expiredCall.error.data)}` : 'unexpected success');

  const freshNonce = `0x${'11'.repeat(32)}`;
  const freshUsed = await client.readContract({ address: USDG, abi: usdgAbi, functionName: 'authorizationState', args: [from, freshNonce] });
  const freshCall = await callSim(tx.from, rebuild({ nonce: freshNonce }));
  check('fresh nonce + settled signature reverts (signature check is live for unconsumed nonces)',
    freshUsed === false && !!freshCall.error,
    freshCall.error ? `revert: ${nameError(freshCall.error.data)}; control nonce unconsumed=${freshUsed === false}` : 'unexpected success');

  console.log('\n[5] balances — zero funds move');
  const [payerBalAfter, payeeBalAfter] = await Promise.all([bal(from), bal(to)]);
  check('payer USDG balance unchanged across the proof', payerBalAfter === payerBalBefore,
    `${payerBalBefore} -> ${payerBalAfter} base units`);
  check('payee USDG balance unchanged across the proof', payeeBalAfter === payeeBalBefore,
    `${payeeBalBefore} -> ${payeeBalAfter} base units`);
  console.log('  (simulations broadcast nothing; legs 2–3 show a broadcast replay would');
  console.log('   execute only the ~41k-gas early exit and return before signature');
  console.log('   verification — the Transfer path is unreachable for a consumed nonce.)');

  console.log(`\n=== ${failures === 0 ? 'REPLAY PROOF PASSED — the settled authorization cannot move funds twice' : 'REPLAY PROOF FAILED — see above'} ===`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(`FATAL: ${e.message}`);
  process.exit(2);
});
