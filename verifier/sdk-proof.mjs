/**
 * verifier/sdk-proof.mjs — live dry-run / simulation proof for the SDK.
 *
 * Exercises sdk/ against the real Stoa API and Robinhood Chain with the
 * real payer/relayer accounts. NOTHING is broadcast: the payer's USDG
 * balance is 0 (the owner moved the funds out on 3 Dec 2026), and this
 * proof does not top anything up. Instead it proves, on live data:
 *
 *   1. SDK quote: /call terms cross-checked against the endpoint's 402.
 *   2. Real policy gate: REFUSE — the payer's rolling-24h USDG outflow
 *      (the owner's own 5.855224 USDG transfer on 3 Dec) busts the
 *      0.20 USDG daily cap. The gate measures this from chain logs.
 *   3. Under a proof-only policy (daily cap raised, labeled as such):
 *      policyCheck ALLOWs, and pay() dry-run refuses to sign because
 *      the payer is underfunded (fail-closed balance check).
 *   4. Simulation-only signature: an EIP-712 authorization over the
 *      live quoted terms, signed locally (never broadcast; production
 *      signing refuses when underfunded, as shown in 3), recovers to
 *      the payer, and an eth_call simulation reaches the token's
 *      balance check — reverting on insufficient balance, NOT on
 *      signature validity. A corrupted-signature control reverts
 *      differently, proving the good signature was accepted by the
 *      token contract's signature check. Same for a 2-payment batch.
 *   5. SDK verifyPaymentTx() passes the historical run-2 payment
 *      (tx 0x09ea8c12…, block 127870191) from chain data alone.
 *   6. SDK verifyReceipts({ onChain: true }) passes the 5-receipt
 *      signed chain.
 *
 * Writes verifier/evidence/sdk-proof.json. Exit 0 iff every assertion
 * passes. Keys are loaded from key files and never printed.
 *
 * Run: npm run sdk:proof
 */

import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  encodeFunctionData, decodeFunctionResult, decodeAbiParameters,
  keccak256, stringToHex, recoverTypedDataAddress, formatUnits,
} from 'viem';
import { createStoaPayClient, TRANSFER_TYPES, USDG, MULTICALL3, multicall3Abi, encodeAuthorizationCall } from '../sdk/src/index.mjs';
import { loadPayer, loadRelayer } from '../lib/stoa.mjs';
import { loadPolicy } from '../lib/policy.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const EVIDENCE_PATH = join(here, 'evidence', 'sdk-proof.json');
const RUN2_TX = '0x09ea8c12927dcccc9ac840145d4595b079f48e2c42e83de168d910bf6726bce4';

const assertions = [];
function assert(name, ok, detail = '') {
  assertions.push({ name, ok, detail });
  console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}`);
  return ok;
}

// Custom-error selectors this proof discriminates (computed, not assumed):
// USDG reverts InsufficientFunds() when the balance check fails and
// InvalidSignature() when EIP-3009 signature validation fails.
const selectorOf = (sig) => keccak256(stringToHex(sig)).slice(0, 10);
const SEL = {
  insufficientFunds: selectorOf('InsufficientFunds()'),
  invalidSignature: selectorOf('InvalidSignature()'),
  errorString: '0x08c379a0',
  panic: '0x4e487b71',
};

function decodeRevertData(data) {
  if (typeof data !== 'string' || data.length < 10) return { selector: null, name: 'unknown', detail: String(data) };
  const selector = data.slice(0, 10).toLowerCase();
  if (selector === SEL.insufficientFunds) return { selector, name: 'InsufficientFunds()', detail: 'token balance check' };
  if (selector === SEL.invalidSignature) return { selector, name: 'InvalidSignature()', detail: 'EIP-3009 signature validation' };
  if (selector === SEL.errorString) {
    try {
      const [msg] = decodeAbiParameters([{ type: 'string' }], `0x${data.slice(10)}`);
      return { selector, name: 'Error(string)', detail: msg };
    } catch { return { selector, name: 'Error(string)', detail: '(undecodable)' }; }
  }
  if (selector === SEL.panic) return { selector, name: 'Panic(uint256)', detail: data.slice(10) };
  return { selector, name: 'unknown custom error', detail: data.slice(0, 66) };
}

function extractRevert(e) {
  let data = null;
  let cur = e;
  for (let depth = 0; cur && depth < 8; depth++) {
    const d = cur.data ?? cur.cause?.data;
    if (typeof d === 'string' && d.length > 2 && (!data || d.length > data.length)) data = d;
    cur = cur.cause;
  }
  const decoded = decodeRevertData(data);
  return { ...decoded, revertData: data, message: e.shortMessage ?? e.message?.slice(0, 200) };
}

async function simulateCall(client, { from, to, data }) {
  try {
    const res = await client.call({ account: from, to, data });
    return { reverted: false, returnData: res.data ?? '0x' };
  } catch (e) {
    return { reverted: true, ...extractRevert(e) };
  }
}

async function main() {
  console.log('=== SDK live dry-run / simulation proof ===');
  console.log('Nothing will be broadcast. Payer USDG balance is checked first;\nno top-up is performed.\n');

  const payer = loadPayer();
  const relayer = loadRelayer();
  const realPolicy = loadPolicy();
  const client = createStoaPayClient({ payer, relayer, receiptChainPath: null });
  const pub = client.client;

  const evidence = {
    proof: 'sdk-dry-run-simulation',
    generatedAt: new Date().toISOString(),
    chainId: 4663,
    payer: payer.address,
    relayer: relayer.address,
    livePaymentAttempted: false,
    steps: {},
  };

  // --- balances -----------------------------------------------------------
  console.log('[0] balances');
  const balances = await client.balances();
  const relayerEth = await pub.getBalance({ address: relayer.address });
  console.log(`  payer USDG: ${balances.usdg} (${balances.usdgBaseUnits} base units), payer ETH: ${balances.ethWei} wei`);
  console.log(`  relayer ETH: ${relayerEth} wei`);
  evidence.balances = {
    payerUsdgBaseUnits: String(balances.usdgBaseUnits),
    payerEthWei: String(balances.ethWei),
    relayerEthWei: String(relayerEth),
  };
  evidence.livePaymentSkippedReason =
    `payer USDG balance is ${balances.usdg}; a live 0.01 USDG payment needs funding the proof must not perform (no top-ups). Simulation proof instead.`;
  assert('payer USDG balance read from chain', balances.usdgBaseUnits === 0n,
    `${balances.usdg} USDG — live payment not attempted, simulation proof follows`);

  // --- 1. quote -----------------------------------------------------------
  console.log('\n[1] SDK quote (live Stoa API, 402 cross-check)');
  const quote = await client.quote();
  console.log(`  service ${quote.service.id} "${quote.service.name}" — ${quote.service.priceUsdg} USDG/call`);
  console.log(`  terms: pay ${quote.terms.amountUsdg} USDG to ${quote.terms.payTo}, nonce ${quote.terms.nonce}, pay id ${quote.terms.payId}`);
  evidence.steps.quote = { service: quote.service, terms: quote.terms };
  assert('quote cross-check passed (402 payTo + amount match /call)', quote.terms.payTo.toLowerCase() === quote.service.seller.toLowerCase());

  // --- 2. real policy gate ------------------------------------------------
  console.log('\n[2] real policy gate (committed policy, rolling-24h cap)');
  const realCheck = await client.policyCheck();
  console.log(`  decision: ${realCheck.decision}`);
  console.log(`  rolling-24h volume before: ${realCheck.rollingVolumeBefore} base units (${formatUnits(realCheck.rollingVolumeBefore, 6)} USDG)`);
  console.log(`  UTC-day volume before: ${realCheck.dayVolumeBefore} base units`);
  console.log(`  ${realCheck.volumeNote}`);
  for (const r of realCheck.reasons) console.log(`  - ${r}`);
  evidence.steps.realPolicyCheck = realCheck;
  assert('real gate REFUSEs: rolling-24h outflow busts the 0.20 USDG daily cap',
    realCheck.decision === 'REFUSE' && realCheck.rollingVolumeBefore > 200000n,
    `rolling ${formatUnits(realCheck.rollingVolumeBefore, 6)} USDG > cap ${realPolicy.dailyCapUsdg} USDG (owner's own 3 Dec transfer, measured from chain logs)`);

  // --- 3. proof policy: ALLOW + fail-closed signing -----------------------
  console.log('\n[3] proof-only policy (daily cap raised to 10 USDG for this proof only)');
  const proofPolicy = { ...realPolicy, dailyCapUsdg: '10' };
  const proofClient = createStoaPayClient({ payer, relayer, policy: proofPolicy, receiptChainPath: null });
  const proofCheck = await proofClient.policyCheck();
  console.log(`  decision: ${proofCheck.decision}`);
  evidence.steps.proofPolicyCheck = proofCheck;
  assert('proof-policy gate ALLOWs the 0.01 USDG payment', proofCheck.decision === 'ALLOW');

  const dry = await proofClient.pay();
  console.log(`  pay() dry-run: signed=${dry.signed}${dry.signed ? '' : ` — ${dry.reason}`}`);
  evidence.steps.proofPayDryRun = dry;
  assert('pay() dry-run refuses to sign while underfunded (fail-closed)',
    dry.signed === false && /insufficient USDG/.test(dry.reason));

  // --- 4. simulation-only signature ---------------------------------------
  console.log('\n[4] simulation-only signature over live terms (never broadcast)');
  const { raw } = await proofClient.quote();
  const terms = raw.terms;
  const now = Math.floor(Date.now() / 1000);
  const message = {
    from: payer.address,
    to: terms.x402.payTo,
    value: BigInt(terms.x402.maxAmountRequired),
    validAfter: 0n,
    validBefore: BigInt(now + 1800),
    nonce: terms.x402.nonce,
  };
  const signature = await payer.signTypedData({
    domain: terms.x402.sign.domain, types: TRANSFER_TYPES, primaryType: 'TransferWithAuthorization', message,
  });
  const recovered = await recoverTypedDataAddress({
    domain: terms.x402.sign.domain, types: TRANSFER_TYPES, primaryType: 'TransferWithAuthorization', message, signature,
  });
  console.log(`  signature recovers to: ${recovered}`);
  assert('simulation signature recovers to the payer', recovered.toLowerCase() === payer.address.toLowerCase());

  const sig = signature.slice(2);
  const auth = {
    kind: 'eoa', message,
    v: parseInt(sig.slice(128, 130), 16), r: `0x${sig.slice(0, 64)}`, s: `0x${sig.slice(64, 128)}`,
    signature,
  };
  const goodData = encodeAuthorizationCall(auth);
  const goodSim = await simulateCall(pub, { from: relayer.address, to: USDG, data: goodData });
  console.log(`  eth_call (valid signature): reverted=${goodSim.reverted} — ${goodSim.name} (${goodSim.selector})`);
  evidence.steps.simulationGoodSignature = goodSim;
  assert('eth_call with valid signature reverts InsufficientFunds() at the balance check',
    goodSim.reverted && goodSim.selector === SEL.insufficientFunds,
    `${goodSim.name} ${goodSim.selector} — signature, nonce and window checks all passed first`);

  // Control: corrupt the signature (flip a byte of s) — must revert at
  // the signature check instead.
  const badS = `0x${(BigInt(auth.s) ^ 1n).toString(16).padStart(64, '0')}`;
  const badData = encodeAuthorizationCall({ ...auth, s: badS });
  const badSim = await simulateCall(pub, { from: relayer.address, to: USDG, data: badData });
  console.log(`  eth_call (corrupted signature): reverted=${badSim.reverted} — ${badSim.name} (${badSim.selector})`);
  evidence.steps.simulationBadSignature = badSim;
  assert('corrupted-signature control reverts InvalidSignature() (signature check discriminates)',
    badSim.reverted && badSim.selector === SEL.invalidSignature,
    `good: ${goodSim.name} vs bad: ${badSim.name}`);

  // Batch simulation: two fresh quotes -> two sim-only signatures -> aggregate3.
  console.log('\n[4b] batch simulation (2 authorizations, one Multicall3 eth_call)');
  const batchAuths = [];
  for (let i = 0; i < 2; i++) {
    const { raw: rawI } = await proofClient.quote();
    const t = rawI.terms;
    const m = {
      from: payer.address, to: t.x402.payTo, value: BigInt(t.x402.maxAmountRequired),
      validAfter: 0n, validBefore: BigInt(now + 1800), nonce: t.x402.nonce,
    };
    const sI = await payer.signTypedData({
      domain: t.x402.sign.domain, types: TRANSFER_TYPES, primaryType: 'TransferWithAuthorization', message: m,
    });
    const h = sI.slice(2);
    batchAuths.push({
      kind: 'eoa', message: m,
      v: parseInt(h.slice(128, 130), 16), r: `0x${h.slice(0, 64)}`, s: `0x${h.slice(64, 128)}`, signature: sI,
    });
  }
  const batchData = encodeFunctionData({
    abi: multicall3Abi, functionName: 'aggregate3',
    args: [batchAuths.map((a) => ({ target: USDG, allowFailure: false, callData: encodeAuthorizationCall(a) }))],
  });
  const batchSim = await simulateCall(pub, { from: relayer.address, to: MULTICALL3, data: batchData });
  console.log(`  eth_call aggregate3 allowFailure=false (production shape): reverted=${batchSim.reverted} — ${batchSim.name}: ${batchSim.detail}`);
  evidence.steps.simulationBatch = batchSim;
  assert('production batch eth_call reverts (all-or-nothing Multicall3)',
    batchSim.reverted && /Multicall3: call failed/.test(batchSim.detail ?? ''),
    batchSim.detail ?? '');

  // Diagnostic: the same batch with allowFailure=true exposes each inner
  // call's revert data — both must be the balance check, proving the
  // production batch failed on funds, not on signature validity.
  const diagData = encodeFunctionData({
    abi: multicall3Abi, functionName: 'aggregate3',
    args: [batchAuths.map((a) => ({ target: USDG, allowFailure: true, callData: encodeAuthorizationCall(a) }))],
  });
  const diag = await simulateCall(pub, { from: relayer.address, to: MULTICALL3, data: diagData });
  let inner = [];
  if (!diag.reverted) {
    const results = decodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', data: diag.returnData });
    inner = results.map((r) => ({ success: r.success, ...decodeRevertData(r.returnData) }));
  }
  console.log(`  eth_call aggregate3 allowFailure=true (diagnostic): inner = ${inner.map((x) => `${x.success}/${x.name}`).join(', ')}`);
  evidence.steps.simulationBatchDiagnostic = { reverted: diag.reverted, inner };
  assert('diagnostic batch: both inner calls fail with InsufficientFunds()',
    !diag.reverted && inner.length === 2 && inner.every((x) => !x.success && x.selector === SEL.insufficientFunds),
    inner.map((x) => x.name).join(', '));

  // --- 5. verify historical payment ---------------------------------------
  console.log(`\n[5] SDK verifyPaymentTx on run-2 payment ${RUN2_TX}`);
  const v = await client.verifyPaymentTx(RUN2_TX);
  for (const c of v.checks) console.log(`  [${c.ok ? 'PASS' : 'FAIL'}] ${c.label}${c.detail ? ` — ${c.detail}` : ''}`);
  evidence.steps.verifyRun2 = { ok: v.ok, checks: v.checks, payments: v.payments, tx: v.tx };
  assert('verifyPaymentTx passes the run-2 payment from chain data alone', v.ok);

  // --- 6. verify receipt chain --------------------------------------------
  console.log('\n[6] SDK verifyReceipts (crypto + on-chain cross-check)');
  const r = await client.verifyReceipts({ onChain: true });
  for (const c of r.checks) console.log(`  [${c.ok ? 'PASS' : 'FAIL'}] ${c.label}${c.detail ? ` — ${c.detail}` : ''}`);
  evidence.steps.verifyReceipts = { ok: r.ok, receiptCount: r.receiptCount, checks: r.checks };
  assert('verifyReceipts passes the signed receipt chain', r.ok, `${r.receiptCount} receipts`);

  // --- verdict -------------------------------------------------------------
  evidence.assertions = assertions;
  evidence.ok = assertions.every((a) => a.ok);
  writeFileSync(EVIDENCE_PATH, JSON.stringify(evidence, (k, val) => (typeof val === 'bigint' ? String(val) : val), 2) + '\n');
  console.log(`\n=== ${evidence.ok ? 'SDK PROOF PASSED' : 'SDK PROOF FAILED'} (${assertions.filter((a) => a.ok).length}/${assertions.length} assertions) ===`);
  console.log(`evidence: ${EVIDENCE_PATH}`);
  console.log('No transaction was broadcast by this proof.');
  process.exit(evidence.ok ? 0 : 1);
}

main().catch((e) => {
  console.error(`FATAL: ${e.message}`);
  process.exit(2);
});
