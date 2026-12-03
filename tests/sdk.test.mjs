/**
 * Unit tests for the SDK (sdk/src/*) with mocked transport: a fake Stoa
 * API (global fetch stub), a fake viem public client (synthetic chain),
 * and a fake sendTransaction. No network, no real keys.
 * Run: npm test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  encodeFunctionData, decodeFunctionData, encodeAbiParameters, pad,
  keccak256, stringToHex, recoverTypedDataAddress, formatUnits,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  createStoaPayClient, PolicyRefusal, USDG, MULTICALL3, CHAIN_ID,
  TRANSFER_TYPES, encodeAuthorizationCall, multicall3Abi,
  appendReceipt, loadChain,
} from '../sdk/src/index.mjs';

const API = 'https://stoadex.com/api/v1';
const SELLER = '0x198c5C93259BEacd55862B8bEA0474a78441f995';
const ENDPOINT = 'https://stoadex.com/api/v1/services/example/brief';
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const AUTH_USED_TOPIC = keccak256(stringToHex('AuthorizationUsed(address,bytes32)'));
const DOMAIN = { name: 'Global Dollar', version: '1', chainId: CHAIN_ID, verifyingContract: USDG };

const payer = privateKeyToAccount('0x00000000000000000000000000000000000000000000000000000000000a11ce');
const relayer = privateKeyToAccount(`0x${'00'.repeat(28)}be1a9e12`);
const CONTRACT_WALLET = '0x0000000000000000000000000000000000001271';

const NOW = Math.floor(Date.now() / 1000);
const LATEST_BLOCK = 1000000n;
const blockTs = (n) => BigInt(NOW) - (LATEST_BLOCK - n) * 2n;
const blockAtTs = (ts) => LATEST_BLOCK - BigInt(Math.floor((NOW - ts) / 2));

const POLICY = {
  allowedPayees: [SELLER],
  perPaymentCapUsdg: '0.05',
  dailyCapUsdg: '0.20',
  maxValiditySeconds: 3600,
  requireRelayerNotPayer: true,
  gasPriceCeilingWei: '100000000',
};

// ---------- fake Stoa API ----------
function makeFetch({ price = '10000', payTo = SELLER, mismatch402 = false } = {}) {
  let counter = 0;
  return async (url, opts = {}) => {
    const reply = (status, body) => ({ status, text: async () => JSON.stringify(body) });
    if (url === `${API}/services`) {
      return reply(200, {
        services: [{
          id: 'ed1bd215', name: 'Stoa trade brief (example)', price: '0.01',
          wallet: SELLER, calls: 43, active: true, endpoint: ENDPOINT,
        }],
      });
    }
    if (url === `${API}/services/ed1bd215/call`) {
      counter++;
      const nonce = `0x${counter.toString(16).padStart(64, '0')}`;
      return reply(200, {
        x402: {
          asset: USDG, network: `eip155:${CHAIN_ID}`, payTo, maxAmountRequired: price, nonce,
          sign: { domain: DOMAIN },
          header: { 'X-Stoa-Pay': `stoa3009:ed1bd215:pay${counter}:1000000:<payer address>` },
        },
        pay: { id: `pay${counter}`, block: 1000000 },
      });
    }
    if (url.startsWith(ENDPOINT)) {
      if (opts.headers?.['X-Stoa-Pay']) return reply(200, { result: 'brief-data' });
      return reply(402, {
        accepts: [{ payTo: mismatch402 ? '0x000000000000000000000000000000000000dEaD' : payTo, maxAmountRequired: price }],
      });
    }
    if (url.startsWith(`${API}/services/verify`)) return reply(200, { ok: true, verified: true });
    return reply(404, { error: `no fake route for ${url}` });
  };
}

// ---------- fake chain client ----------
function makeClient({ balances = {}, logs = [], magic = '0x1626ba7e', tx = null, receipt = null, simFail = false } = {}) {
  const balanceMap = new Map(Object.entries(balances).map(([k, v]) => [k.toLowerCase(), v]));
  const defaultReceipt = {
    status: 'success', blockNumber: LATEST_BLOCK, gasUsed: 61620n, effectiveGasPrice: 20000000n, logs: [],
  };
  return {
    async readContract({ address, functionName, args }) {
      if (functionName === 'decimals') return 6;
      if (functionName === 'name') return 'Global Dollar';
      if (functionName === 'version') throw new Error('execution reverted');
      if (functionName === 'balanceOf') return balanceMap.get(args[0].toLowerCase()) ?? 0n;
      if (functionName === 'authorizationState') return true;
      if (functionName === 'isValidSignature') return magic;
      throw new Error(`unexpected readContract ${functionName} on ${address}`);
    },
    async getGasPrice() { return 20000000n; },
    async getBlock({ blockNumber } = {}) {
      const n = blockNumber ?? LATEST_BLOCK;
      return { number: n, timestamp: blockTs(n), baseFeePerGas: 20000000n };
    },
    async getLogs({ fromBlock, toBlock, args }) {
      return logs.filter((l) => l.blockNumber >= fromBlock && l.blockNumber <= toBlock && l.args.from === args.from);
    },
    async getBalance() { return 10n ** 15n; },
    async estimateGas() {
      if (simFail) throw new Error('execution reverted: ERC20: transfer amount exceeds balance');
      return 65000n;
    },
    async waitForTransactionReceipt() { return receipt ?? defaultReceipt; },
    async getTransactionReceipt() { return receipt ?? defaultReceipt; },
    async getTransaction() {
      if (!tx) throw new Error('no fake tx configured');
      return tx;
    },
  };
}

function makeSend() {
  const calls = [];
  const send = async (tx) => {
    calls.push(tx);
    return `0x${'ab'.repeat(32)}`;
  };
  return { send, calls };
}

function setup(t, { fetchOpts, clientOpts, policy = POLICY } = {}) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = makeFetch(fetchOpts);
  t.after(() => { globalThis.fetch = realFetch; });
  const { send, calls } = makeSend();
  const chainPath = join(mkdtempSync(join(tmpdir(), 'stoa-sdk-')), 'chain.json');
  const client = createStoaPayClient({
    payer, relayer, policy,
    publicClient: makeClient(clientOpts),
    sendTransaction: send,
    receiptChainPath: chainPath,
  });
  return { client, calls, chainPath };
}

// ---------- exports / config ----------
test('SDK exports the documented surface', () => {
  assert.equal(typeof createStoaPayClient, 'function');
  assert.ok(PolicyRefusal.prototype instanceof Error);
  assert.equal(USDG, '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168');
});

test('policyCheck without a payer throws a clear error', async () => {
  const client = createStoaPayClient({ policy: POLICY, publicClient: makeClient() });
  await assert.rejects(() => client.policyCheck(), /no payer account/);
});

test('payBatch rejects out-of-range counts', async (t) => {
  const { client } = setup(t);
  await assert.rejects(() => client.payBatch({ count: 1 }), /count must be/);
  await assert.rejects(() => client.payBatch({ count: 11 }), /count must be/);
});

// ---------- quote ----------
test('quote returns terms after the 402 cross-check', async (t) => {
  const { client } = setup(t);
  const q = await client.quote();
  assert.equal(q.service.id, 'ed1bd215');
  assert.equal(q.terms.payTo, SELLER);
  assert.equal(q.terms.amountBaseUnits, 10000n);
  assert.equal(q.terms.amountUsdg, '0.01');
});

test('quote refuses when the live 402 disagrees with /call', async (t) => {
  const { client } = setup(t, { fetchOpts: { mismatch402: true } });
  await assert.rejects(() => client.quote(), /402 payTo does not match/);
});

// ---------- policyCheck ----------
test('policyCheck ALLOWs an in-policy payment and reports volumes', async (t) => {
  const { client } = setup(t);
  const check = await client.policyCheck();
  assert.equal(check.decision, 'ALLOW');
  assert.equal(check.ok, true);
  assert.equal(check.rollingVolumeBefore, 0n);
  assert.equal(check.dayVolumeBefore, 0n);
});

test('policyCheck REFUSEs over the per-payment cap without throwing', async (t) => {
  const { client } = setup(t);
  const check = await client.policyCheck({ payee: SELLER, value: 60000n });
  assert.equal(check.decision, 'REFUSE');
  assert.match(check.reasons.join('; '), /per-payment cap/);
});

test('policyCheck REFUSEs when rolling-24h volume busts the daily cap', async (t) => {
  const logs = [{
    blockNumber: blockAtTs(NOW - 3600),
    topics: [TRANSFER_TOPIC],
    args: { from: payer.address, to: SELLER, value: 180000n },
  }];
  const { client } = setup(t, { clientOpts: { logs } });
  const check = await client.policyCheck({ payee: SELLER, value: 40000n });
  assert.equal(check.decision, 'REFUSE');
  assert.match(check.reasons.join('; '), /daily cap/);
  assert.equal(check.rollingVolumeBefore, 180000n);
});

// ---------- balances ----------
test('balances reads USDG + ETH for the payer', async (t) => {
  const { client } = setup(t, { clientOpts: { balances: { [payer.address]: 100000n } } });
  const b = await client.balances();
  assert.equal(b.usdgBaseUnits, 100000n);
  assert.equal(b.usdg, '0.1');
  assert.equal(b.ethWei, 10n ** 15n);
});

// ---------- pay ----------
test('pay dry-run signs + simulates, broadcasts nothing', async (t) => {
  const { client, calls } = setup(t, { clientOpts: { balances: { [payer.address]: 100000n } } });
  const r = await client.pay();
  assert.equal(r.dryRun, true);
  assert.equal(r.signed, true);
  assert.equal(r.simulation.ok, true);
  assert.equal(r.simulation.gasEstimate, 65000n);
  assert.equal(calls.length, 0, 'dry run must not broadcast');
  const recovered = await recoverTypedDataAddress({
    domain: DOMAIN, types: TRANSFER_TYPES, primaryType: 'TransferWithAuthorization',
    message: {
      from: r.authorization.from, to: r.authorization.to, value: r.authorization.value,
      validAfter: r.authorization.validAfter, validBefore: r.authorization.validBefore, nonce: r.authorization.nonce,
    },
    signature: r.authorization.signature,
  });
  assert.equal(recovered, payer.address);
});

test('pay dry-run underfunded returns signed:false instead of throwing', async (t) => {
  const { client, calls } = setup(t, { clientOpts: { balances: { [payer.address]: 0n } } });
  const r = await client.pay();
  assert.equal(r.signed, false);
  assert.match(r.reason, /insufficient USDG/);
  assert.equal(calls.length, 0);
});

test('pay dry-run works without a relayer (simulation falls back to payer)', async (t) => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = makeFetch();
  t.after(() => { globalThis.fetch = realFetch; });
  const client = createStoaPayClient({
    payer, policy: POLICY,
    publicClient: makeClient({ balances: { [payer.address]: 100000n } }),
    receiptChainPath: null,
  });
  const r = await client.pay();
  assert.equal(r.signed, true);
  assert.equal(r.simulation.ok, true);
  await assert.rejects(() => client.pay({ dryRun: false }), /no relayer account/);
});

test('pay live relays once, redeems, verifies, appends a receipt', async (t) => {
  const { client, calls, chainPath } = setup(t, { clientOpts: { balances: { [payer.address]: 100000n } } });
  const r = await client.pay({ dryRun: false });
  assert.equal(r.dryRun, false);
  assert.equal(r.txHash, `0x${'ab'.repeat(32)}`);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].to, USDG);
  assert.equal(r.serviceResult.result, 'brief-data');
  assert.equal(r.stoaVerify.ok, true);
  assert.equal(r.receipt.index, 0);
  const chain = loadChain(chainPath);
  assert.equal(chain.receipts.length, 1);
  assert.equal(chain.receipts[0].method, 'sdk-eoa-single');
  const v = await client.verifyReceipts({ chain });
  assert.equal(v.ok, true, JSON.stringify(v.checks.filter((c) => !c.ok)));
});

test('pay throws PolicyRefusal over the per-payment cap, never broadcasts', async (t) => {
  const { client, calls } = setup(t, {
    fetchOpts: { price: '60000' },
    clientOpts: { balances: { [payer.address]: 100000n } },
  });
  await assert.rejects(() => client.pay({ dryRun: false }), PolicyRefusal);
  assert.equal(calls.length, 0);
});

test('pay ERC-1271 dry-run uses the contract-wallet path', async (t) => {
  const { client, calls } = setup(t, { clientOpts: { balances: { [CONTRACT_WALLET]: 100000n } } });
  const r = await client.pay({ contractWallet: CONTRACT_WALLET });
  assert.equal(r.signed, true);
  assert.equal(r.authorization.kind, 'erc1271');
  assert.equal(r.authorization.from, CONTRACT_WALLET);
  assert.equal(r.simulation.ok, true);
  assert.equal(calls.length, 0);
});

test('pay ERC-1271 refuses when isValidSignature returns the wrong magic', async (t) => {
  const { client } = setup(t, {
    clientOpts: { balances: { [CONTRACT_WALLET]: 100000n }, magic: '0xffffffff' },
  });
  await assert.rejects(() => client.pay({ contractWallet: CONTRACT_WALLET }), /isValidSignature returned/);
});

// ---------- payBatch ----------
test('payBatch dry-run signs N authorizations with accumulating volume', async (t) => {
  const { client, calls } = setup(t, { clientOpts: { balances: { [payer.address]: 100000n } } });
  const r = await client.payBatch({ count: 2 });
  assert.equal(r.signed, true);
  assert.equal(r.authorizations.length, 2);
  assert.notEqual(r.authorizations[0].nonce, r.authorizations[1].nonce);
  assert.equal(r.gates[0].enforcedVolumeBefore, 0n);
  assert.equal(r.gates[1].enforcedVolumeBefore, 10000n, 'second item sees the first in its cap volume');
  assert.equal(r.simulation.ok, true);
  assert.equal(calls.length, 0);
});

test('payBatch refuses when the batch total busts the daily cap', async (t) => {
  const { client, calls } = setup(t, {
    clientOpts: { balances: { [payer.address]: 100000n } },
    policy: { ...POLICY, dailyCapUsdg: '0.015' },
  });
  await assert.rejects(() => client.payBatch({ count: 2, dryRun: false }), PolicyRefusal);
  assert.equal(calls.length, 0);
});

test('payBatch live settles via one Multicall3 tx and appends N receipts', async (t) => {
  const { client, calls, chainPath } = setup(t, { clientOpts: { balances: { [payer.address]: 100000n } } });
  const r = await client.payBatch({ count: 2, dryRun: false });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].to, MULTICALL3);
  const decoded = decodeFunctionData({ abi: multicall3Abi, data: calls[0].data });
  assert.equal(decoded.args[0].length, 2);
  assert.ok(decoded.args[0].every((c) => c.allowFailure === false));
  assert.equal(r.payments.length, 2);
  const chain = loadChain(chainPath);
  assert.equal(chain.receipts.length, 2);
  assert.ok(chain.receipts.every((x) => x.method === 'sdk-batch'));
});

// ---------- verifyPaymentTx ----------
async function signedAuth(nonce, value = 10000n) {
  const message = {
    from: payer.address, to: SELLER, value, validAfter: 0n,
    validBefore: BigInt(NOW + 1800), nonce,
  };
  const signature = await payer.signTypedData({
    domain: DOMAIN, types: TRANSFER_TYPES, primaryType: 'TransferWithAuthorization', message,
  });
  const sig = signature.slice(2);
  return {
    kind: 'eoa', message,
    v: parseInt(sig.slice(128, 130), 16), r: `0x${sig.slice(0, 64)}`, s: `0x${sig.slice(64, 128)}`,
    signature,
  };
}

const transferLog = (from, to, value) => ({
  address: USDG,
  topics: [TRANSFER_TOPIC, pad(from), pad(to)],
  data: encodeAbiParameters([{ type: 'uint256' }], [value]),
});
const authUsedLog = (from, nonce) => ({
  address: USDG,
  topics: [AUTH_USED_TOPIC, pad(from), nonce],
  data: '0x',
});

test('verifyPaymentTx passes a well-formed settled payment', async (t) => {
  const nonce = `0x${'11'.repeat(32)}`;
  const auth = await signedAuth(nonce);
  const tx = { to: USDG, from: relayer.address, input: encodeAuthorizationCall(auth), value: 0n };
  const receipt = {
    status: 'success', blockNumber: LATEST_BLOCK, gasUsed: 61620n, effectiveGasPrice: 20000000n,
    logs: [transferLog(payer.address, SELLER, 10000n), authUsedLog(payer.address, nonce)],
  };
  const { client } = setup(t, { clientOpts: { tx, receipt } });
  const v = await client.verifyPaymentTx(`0x${'cd'.repeat(32)}`);
  assert.equal(v.ok, true, JSON.stringify(v.checks.filter((c) => !c.ok)));
  assert.equal(v.payments.length, 1);
  assert.equal(v.payments[0].valueUsdg, '0.01');
  assert.equal(formatUnits(v.payments[0].value, 6), '0.01');
});

test('verifyPaymentTx fails when the Transfer value is tampered', async (t) => {
  const nonce = `0x${'22'.repeat(32)}`;
  const auth = await signedAuth(nonce);
  const tx = { to: USDG, from: relayer.address, input: encodeAuthorizationCall(auth), value: 0n };
  const receipt = {
    status: 'success', blockNumber: LATEST_BLOCK, gasUsed: 61620n, effectiveGasPrice: 20000000n,
    logs: [transferLog(payer.address, SELLER, 9999n), authUsedLog(payer.address, nonce)],
  };
  const { client } = setup(t, { clientOpts: { tx, receipt } });
  const v = await client.verifyPaymentTx(`0x${'cd'.repeat(32)}`);
  assert.equal(v.ok, false);
  assert.ok(v.checks.some((c) => !c.ok && /Transfer log matches/.test(c.label)));
});

test('verifyPaymentTx verifies a Multicall3 batch tx', async (t) => {
  const n1 = `0x${'33'.repeat(32)}`;
  const n2 = `0x${'44'.repeat(32)}`;
  const a1 = await signedAuth(n1);
  const a2 = await signedAuth(n2);
  const calls = [a1, a2].map((a) => ({ target: USDG, allowFailure: false, callData: encodeAuthorizationCall(a) }));
  const input = encodeFunctionData({ abi: multicall3Abi, functionName: 'aggregate3', args: [calls] });
  const tx = { to: MULTICALL3, from: relayer.address, input, value: 0n };
  const receipt = {
    status: 'success', blockNumber: LATEST_BLOCK, gasUsed: 133664n, effectiveGasPrice: 20000000n,
    logs: [
      transferLog(payer.address, SELLER, 10000n), authUsedLog(payer.address, n1),
      transferLog(payer.address, SELLER, 10000n), authUsedLog(payer.address, n2),
    ],
  };
  const { client } = setup(t, { clientOpts: { tx, receipt } });
  const v = await client.verifyPaymentTx(`0x${'ef'.repeat(32)}`);
  assert.equal(v.ok, true, JSON.stringify(v.checks.filter((c) => !c.ok)));
  assert.equal(v.payments.length, 2);
});

// ---------- verifyReceipts ----------
test('verifyReceipts passes crypto + on-chain checks, fails on tamper', async (t) => {
  const nonce = `0x${'55'.repeat(32)}`;
  const txHash = `0x${'66'.repeat(32)}`;
  const receipt = {
    status: 'success', blockNumber: LATEST_BLOCK, gasUsed: 61620n, effectiveGasPrice: 20000000n,
    logs: [transferLog(payer.address, SELLER, 10000n), authUsedLog(payer.address, nonce)],
  };
  const { client } = setup(t, { clientOpts: { receipt } });
  const chain = { receipts: [] };
  await appendReceipt(chain, payer, {
    txHash, blockNumber: LATEST_BLOCK, payer: payer.address, payee: SELLER,
    valueBaseUnits: 10000n, nonce, serviceId: 'ed1bd215', payId: 'pay1',
    method: 'sdk-eoa-single', timestamp: NOW,
  });
  const ok = await client.verifyReceipts({ chain, onChain: true });
  assert.equal(ok.ok, true, JSON.stringify(ok.checks.filter((c) => !c.ok)));
  chain.receipts[0].valueBaseUnits = '99999';
  const bad = await client.verifyReceipts({ chain, onChain: true });
  assert.equal(bad.ok, false);
});
