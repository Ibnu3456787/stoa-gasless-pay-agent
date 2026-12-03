/**
 * mcp/server.mjs — Model Context Protocol server for Stoa gasless payments.
 *
 * Exposes the payment capability as agent-native tools over stdio
 * (JSON-RPC 2.0, newline-delimited — the MCP stdio transport), so any
 * MCP-capable agent can discover services, quote, policy-check, pay,
 * batch-pay, verify, and read the signed receipt chain without shelling
 * out to scripts. Zero dependencies: the protocol surface used here
 * (initialize, tools/list, tools/call, ping) is implemented directly.
 *
 * Safety: payment tools are DRY-RUN by default. A live settlement
 * requires the caller to pass live:true explicitly, and every live path
 * still runs the policy gate, signature verification, simulation and
 * gas-ceiling check from lib/stoa.mjs. Keys never leave this process and
 * are never returned in tool results.
 *
 * Run: node mcp/server.mjs   (speaks MCP on stdin/stdout; logs to stderr)
 */

import { createInterface } from 'node:readline';
import {
  publicClient, loadPayer, loadRelayer, listServices, pickService, getTerms,
  signEoaAuthorization, sign1271Authorization, relaySingle, relayBatch,
  redeemService, verifyPayment, PolicyRefusal, USDG, usdgAbi, MULTICALL3, multicall3Abi,
} from '../lib/stoa.mjs';
import { loadPolicy, evaluatePolicy, measureVolumes } from '../lib/policy.mjs';
import { loadChain, saveChain, appendReceipt, verifyChainCrypto } from '../lib/receipts.mjs';
import { parseUnits, formatUnits, decodeFunctionData } from 'viem';

const log = (...a) => console.error('[stoa-mcp]', ...a);

const TOOLS = [
  {
    name: 'stoa_services',
    description: 'List Stoa agent services (id, name, price in USDG, seller, calls served, active). Read-only.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'stoa_quote',
    description: 'Get fresh x402 payment terms for one service call (payTo, amount, nonce, pay id) and cross-check the endpoint 402. Signs nothing, spends nothing.',
    inputSchema: {
      type: 'object',
      properties: {
        serviceId: { type: 'string', description: 'Service id (default: cheapest active)' },
        briefToken: { type: 'string', description: 'Token address the example brief reports on (default: USDG)' },
      },
    },
  },
  {
    name: 'stoa_policy_check',
    description: 'Evaluate a candidate payment against the agent policy (per-payment cap, daily cap measured from chain logs, payee allowlist, validity window, relayer rule, gas-price ceiling). Returns ALLOW or REFUSE with reasons. Signs nothing.',
    inputSchema: {
      type: 'object',
      properties: {
        payee: { type: 'string', description: 'Recipient address' },
        amountUsdg: { type: 'string', description: 'Amount in USDG, e.g. "0.01"' },
        validitySeconds: { type: 'number', description: 'Authorization validity window seconds (default 1800)' },
        payer: { type: 'string', description: 'Payer address (default: agent wallet)' },
      },
      required: ['payee', 'amountUsdg'],
    },
  },
  {
    name: 'stoa_pay',
    description: 'Pay for one Stoa service call gaslessly (EIP-3009; payer signs, relayer submits). DRY-RUN by default: pass live:true to settle on-chain and redeem the service result. method "erc1271" pays from the deployed Agent1271Wallet contract wallet (WALLET1271 env or wallet1271 arg).',
    inputSchema: {
      type: 'object',
      properties: {
        serviceId: { type: 'string' },
        briefToken: { type: 'string' },
        live: { type: 'boolean', description: 'true = settle on-chain (default false)' },
        method: { type: 'string', enum: ['eoa', 'erc1271'], description: 'Payment method (default eoa)' },
        wallet1271: { type: 'string', description: 'ERC-1271 contract wallet address (method erc1271)' },
      },
    },
  },
  {
    name: 'stoa_pay_batch',
    description: 'Settle N Stoa service payments in ONE Multicall3 relay transaction (all-or-nothing). DRY-RUN by default: pass live:true to settle and redeem every call.',
    inputSchema: {
      type: 'object',
      properties: {
        count: { type: 'number', description: 'Number of payments (2-5)' },
        briefTokens: { type: 'array', items: { type: 'string' }, description: 'Brief token per payment (cycled)' },
        serviceId: { type: 'string' },
        live: { type: 'boolean' },
      },
      required: ['count'],
    },
  },
  {
    name: 'stoa_verify_payment',
    description: 'Independently verify a settled payment tx from chain data alone (calldata decode, logs, gasless sender check, nonce consumed; batch txs decode every inner authorization). Read-only.',
    inputSchema: {
      type: 'object',
      properties: { txHash: { type: 'string' } },
      required: ['txHash'],
    },
  },
  {
    name: 'stoa_receipts',
    description: 'Return the signed receipt chain (every settled payment, hash-chained and EIP-712 signed by the agent wallet) plus its cryptographic verification result.',
    inputSchema: { type: 'object', properties: {} },
  },
];

function textResult(obj) {
  return { content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }] };
}

async function toolServices() {
  const services = await listServices();
  return textResult({ services });
}

async function toolQuote(args) {
  const services = await listServices();
  const service = pickService(services, args.serviceId ?? null);
  const terms = await getTerms(service, args.briefToken ?? USDG);
  return textResult({
    service: { id: service.id, name: service.name, priceUsdg: service.price, seller: service.wallet, calls: service.calls },
    terms: {
      payTo: terms.x402.payTo,
      amountBaseUnits: terms.x402.maxAmountRequired,
      amountUsdg: Number(terms.x402.maxAmountRequired) / 1e6,
      asset: terms.x402.asset,
      network: terms.x402.network,
      nonce: terms.x402.nonce,
      payId: terms.pay.id,
      payBlock: terms.pay.block,
    },
    note: '402 cross-check passed (payTo and amount match /call). Nothing signed.',
  });
}

async function toolPolicyCheck(args) {
  const client = publicClient();
  const policy = loadPolicy();
  const payer = args.payer ?? loadPayer().address;
  const decimals = await client.readContract({ address: USDG, abi: usdgAbi, functionName: 'decimals' });
  const volumes = await measureVolumes(client, USDG, payer);
  const gasPriceWei = await client.getGasPrice();
  const now = BigInt(Math.floor(Date.now() / 1000));
  const relayer = loadRelayer();
  // Daily cap binds on the rolling-24h volume (covers the UTC day).
  const result = evaluatePolicy(policy, {
    payer,
    payee: args.payee,
    value: parseUnits(String(args.amountUsdg), decimals),
    validAfter: 0n,
    validBefore: now + BigInt(args.validitySeconds ?? 1800),
    submitter: relayer.address,
    dayVolumeBefore: volumes.rollingVolume,
    now,
    gasPriceWei,
  }, decimals);
  return textResult({
    decision: result.ok ? 'ALLOW' : 'REFUSE',
    reasons: result.reasons,
    measured: {
      rolling24hVolumeBeforeUsdg: formatUnits(volumes.rollingVolume, decimals),
      dayVolumeBeforeUsdg: formatUnits(volumes.dayVolume, decimals),
      volumeNote: volumes.note,
      gasPriceWei: String(gasPriceWei),
      gasPriceCeilingWei: policy.gasPriceCeilingWei ?? null,
    },
    policy: {
      perPaymentCapUsdg: policy.perPaymentCapUsdg,
      dailyCapUsdg: policy.dailyCapUsdg,
      allowedPayees: policy.allowedPayees,
      maxValiditySeconds: policy.maxValiditySeconds,
    },
  });
}

async function settleAndRedeem(client, payer, relayer, service, auth, methodLabel) {
  const { hash, receipt, gasUsed, effectiveGasPrice } = await relaySingle(client, relayer, auth);
  const payerAddress = auth.message.from;
  const redeemed = await redeemService(auth.terms, payerAddress);
  if (redeemed.status !== 200) throw new Error(`redeem failed: HTTP ${redeemed.status}`);
  const verify = await verifyPayment(service.id, redeemed.header);
  const chain = loadChain();
  const block = await client.getBlock({ blockNumber: receipt.blockNumber });
  const r = await appendReceipt(chain, payer, {
    txHash: hash, blockNumber: receipt.blockNumber, payer: payerAddress,
    payee: auth.message.to, valueBaseUnits: auth.message.value, nonce: auth.message.nonce,
    serviceId: service.id, payId: auth.terms.pay.id, method: methodLabel, timestamp: block.timestamp,
  });
  saveChain(chain);
  return {
    txHash: hash, blockNumber: String(receipt.blockNumber), gasUsed: String(gasUsed),
    effectiveGasPriceWei: String(effectiveGasPrice), serviceHttpStatus: redeemed.status,
    serviceResult: redeemed.body, stoaVerify: verify, receiptIndex: r.index, receiptHash: r.hash,
  };
}

async function toolPay(args) {
  const client = publicClient();
  const payer = loadPayer();
  const relayer = loadRelayer();
  const services = await listServices();
  const service = pickService(services, args.serviceId ?? null);
  const terms = await getTerms(service, args.briefToken ?? USDG);
  const method = args.method ?? 'eoa';
  let auth;
  if (method === 'erc1271') {
    const wallet = args.wallet1271 ?? process.env.WALLET1271;
    if (!wallet) throw new Error('method erc1271 needs wallet1271 arg or WALLET1271 env');
    auth = await sign1271Authorization(client, payer, wallet, terms, relayer);
  } else {
    auth = await signEoaAuthorization(client, payer, terms, relayer);
  }
  const summary = {
    service: service.id, method, payer: auth.message.from, payee: auth.message.to,
    amountBaseUnits: String(auth.message.value), nonce: auth.message.nonce,
    validBefore: String(auth.message.validBefore), policy: 'ALLOW',
  };
  if (!args.live) {
    return textResult({ ...summary, dryRun: true, note: 'Authorization signed locally and policy-checked; nothing submitted. Pass live:true to settle.' });
  }
  const settled = await settleAndRedeem(client, payer, relayer, service, auth, method === 'erc1271' ? 'erc1271-contract-wallet' : 'eoa-single');
  return textResult({ ...summary, dryRun: false, ...settled });
}

async function toolPayBatch(args) {
  const count = Number(args.count);
  if (!Number.isInteger(count) || count < 2 || count > 5) throw new Error('count must be an integer 2-5');
  const client = publicClient();
  const payer = loadPayer();
  const relayer = loadRelayer();
  const services = await listServices();
  const service = pickService(services, args.serviceId ?? null);
  const tokens = (args.briefTokens?.length ? args.briefTokens : [USDG]);
  const auths = [];
  let extraDayVolume = 0n;
  for (let i = 0; i < count; i++) {
    const terms = await getTerms(service, tokens[i % tokens.length]);
    const auth = await signEoaAuthorization(client, payer, terms, relayer, { extraDayVolume });
    extraDayVolume += auth.message.value;
    auths.push(auth);
  }
  const summary = {
    service: service.id, count, payer: payer.address, relayer: relayer.address,
    payments: auths.map((a) => ({ payId: a.terms.pay.id, nonce: a.message.nonce, amountBaseUnits: String(a.message.value) })),
    totalBaseUnits: String(extraDayVolume), policy: 'ALLOW (daily cap evaluated on batch total)',
  };
  if (!args.live) {
    return textResult({ ...summary, dryRun: true, note: `${count} authorizations signed; nothing submitted. Pass live:true to settle in one Multicall3 tx.` });
  }
  const { hash, receipt, gasUsed, effectiveGasPrice } = await relayBatch(client, relayer, auths);
  const chain = loadChain();
  const block = await client.getBlock({ blockNumber: receipt.blockNumber });
  const redeemedAll = [];
  for (const auth of auths) {
    const redeemed = await redeemService(auth.terms, payer.address);
    if (redeemed.status !== 200) throw new Error(`redeem failed for pay id ${auth.terms.pay.id}: HTTP ${redeemed.status}`);
    const verify = await verifyPayment(service.id, redeemed.header);
    const r = await appendReceipt(chain, payer, {
      txHash: hash, blockNumber: receipt.blockNumber, payer: auth.message.from,
      payee: auth.message.to, valueBaseUnits: auth.message.value, nonce: auth.message.nonce,
      serviceId: service.id, payId: auth.terms.pay.id, method: 'eoa-batch-multicall3', timestamp: block.timestamp,
    });
    redeemedAll.push({ payId: auth.terms.pay.id, serviceHttpStatus: redeemed.status, stoaVerify: verify, receiptIndex: r.index, receiptHash: r.hash, serviceResult: redeemed.body });
  }
  saveChain(chain);
  return textResult({
    ...summary, dryRun: false, txHash: hash, blockNumber: String(receipt.blockNumber),
    gasUsed: String(gasUsed), effectiveGasPriceWei: String(effectiveGasPrice),
    note: `one transaction settled ${count} payments`, redeemed: redeemedAll,
  });
}

async function toolVerifyPayment(args) {
  const client = publicClient();
  const txHash = args.txHash;
  const [tx, receipt] = await Promise.all([
    client.getTransaction({ hash: txHash }),
    client.getTransactionReceipt({ hash: txHash }),
  ]);
  const checks = [];
  const push = (label, ok, detail = '') => checks.push({ label, ok, detail });
  push('tx succeeded', receipt.status === 'success', `block ${receipt.blockNumber}`);

  let auths = [];
  if (tx.to?.toLowerCase() === MULTICALL3.toLowerCase()) {
    const decoded = decodeFunctionData({ abi: multicall3Abi, data: tx.input });
    const calls = decoded.args[0];
    push('tx is Multicall3 aggregate3 batch', true, `${calls.length} inner calls`);
    for (const c of calls) {
      if (c.target.toLowerCase() !== USDG.toLowerCase()) continue;
      const inner = decodeFunctionData({ abi: usdgAbi, data: c.callData });
      auths.push(inner.args);
    }
  } else if (tx.to?.toLowerCase() === USDG.toLowerCase()) {
    const decoded = decodeFunctionData({ abi: usdgAbi, data: tx.input });
    auths.push(decoded.args);
    push('tx is a direct USDG transferWithAuthorization', true);
  } else {
    push('tx target recognized (USDG or Multicall3)', false, `to=${tx.to}`);
  }

  const transfers = receipt.logs.filter((l) => l.topics[0] === '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef');
  const payments = [];
  for (const a of auths) {
    const [from, to, value, , , nonce] = a;
    const consumed = await client.readContract({ address: USDG, abi: usdgAbi, functionName: 'authorizationState', args: [from, nonce] });
    const matchingTransfer = transfers.some((l) =>
      l.topics[1]?.toLowerCase().endsWith(from.slice(2).toLowerCase()) &&
      l.topics[2]?.toLowerCase().endsWith(to.slice(2).toLowerCase()) &&
      BigInt(l.data) === value);
    payments.push({
      payer: from, payee: to, valueBaseUnits: String(value), nonce,
      transferLogMatches: matchingTransfer, nonceConsumed: consumed,
      gaslessSenderDiffersFromPayer: tx.from.toLowerCase() !== from.toLowerCase(),
    });
    push(`payment ${nonce.slice(0, 10)}…: Transfer log matches calldata`, matchingTransfer);
    push(`payment ${nonce.slice(0, 10)}…: nonce consumed on-chain`, consumed);
    push(`payment ${nonce.slice(0, 10)}…: sender (relayer) != payer`, tx.from.toLowerCase() !== from.toLowerCase(), `sender ${tx.from}`);
  }
  return textResult({ txHash, blockNumber: String(receipt.blockNumber), sender: tx.from, payments, checks, allPassed: checks.every((c) => c.ok) });
}

async function toolReceipts() {
  const chain = loadChain();
  const verification = await verifyChainCrypto(chain);
  return textResult({ receipts: chain.receipts, cryptoVerification: { ok: verification.ok, checks: verification.checks } });
}

const HANDLERS = {
  stoa_services: toolServices,
  stoa_quote: toolQuote,
  stoa_policy_check: toolPolicyCheck,
  stoa_pay: toolPay,
  stoa_pay_batch: toolPayBatch,
  stoa_verify_payment: toolVerifyPayment,
  stoa_receipts: toolReceipts,
};

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

async function handle(msg) {
  const { id, method, params } = msg;
  try {
    if (method === 'initialize') {
      send({
        jsonrpc: '2.0', id,
        result: {
          protocolVersion: params?.protocolVersion ?? '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'stoa-gasless-pay', version: '1.0.0' },
        },
      });
    } else if (method === 'notifications/initialized' || method?.startsWith('notifications/')) {
      // notifications get no response
    } else if (method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} });
    } else if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    } else if (method === 'tools/call') {
      const name = params?.name;
      const handler = HANDLERS[name];
      if (!handler) {
        send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `unknown tool: ${name}` }], isError: true } });
        return;
      }
      try {
        const result = await handler(params?.arguments ?? {});
        send({ jsonrpc: '2.0', id, result });
      } catch (e) {
        const payload = e instanceof PolicyRefusal
          ? { decision: 'REFUSE', reasons: e.reasons, note: 'policy refusal: nothing was signed for submission or broadcast' }
          : { error: e.message };
        send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], isError: true } });
      }
    } else {
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } });
    }
  } catch (e) {
    log('handler error:', e.message);
    if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32603, message: e.message } });
  }
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { log('unparseable line ignored'); return; }
  handle(msg);
});
log('stoa-gasless-pay MCP server ready (stdio)');
