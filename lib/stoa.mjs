/**
 * lib/stoa.mjs — shared Stoa x402 / EIP-3009 payment flow.
 *
 * Used by pay-gasless.mjs (single payment), pay-batch.mjs (Multicall3
 * batch settlement), pay-1271.mjs (ERC-1271 contract-wallet payment) and
 * the MCP server. Every path runs the same safety sequence:
 *   discover service -> /call terms -> 402 cross-check -> POLICY GATE ->
 *   sign locally -> verify signature -> simulate (gas estimation) ->
 *   gas-ceiling check -> relay -> redeem -> Stoa verify.
 * Nothing is signed before the policy gate passes; nothing is broadcast
 * before simulation passes. Keys are loaded from key files at runtime and
 * never printed.
 */

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  createPublicClient,
  createWalletClient,
  http,
  parseAbi,
  encodeFunctionData,
  recoverTypedDataAddress,
  hashTypedData,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { loadPolicy, evaluatePolicy, measureVolumes } from './policy.mjs';

export const CHAIN_ID = 4663;
export const USDG = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168';
export const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
export const EXPECTED_WALLET = '0x538e7E6b0fFEa20864d7f6b3e944ddC07c4bb39E';
export const RPC_URL = process.env.RPC_URL ?? 'https://rpc.mainnet.chain.robinhood.com';
export const STOA_API = process.env.STOA_API ?? 'https://stoadex.com/api/v1';
export const VALIDITY_SECONDS = 1800;

export const chain = {
  id: CHAIN_ID,
  name: 'Robinhood Chain',
  nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
};

export const usdgAbi = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function name() view returns (string)',
  'function version() view returns (string)',
  'function authorizationState(address authorizer, bytes32 nonce) view returns (bool)',
  'function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)',
  'function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, bytes signature)',
]);

export const multicall3Abi = parseAbi([
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)',
]);

export const TRANSFER_TYPES = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
};

export function publicClient(rpcUrl = RPC_URL) {
  return createPublicClient({ chain, transport: http(rpcUrl) });
}

export function walletClient(account, rpcUrl = RPC_URL) {
  return createWalletClient({ account, chain, transport: http(rpcUrl) });
}

export function loadKeyAccount(keyFile) {
  const raw = readFileSync(keyFile, 'utf8');
  for (const line of raw.split('\n')) {
    const m = line.match(/^\s*private key\s*:\s*(?:0x)?([0-9a-fA-F]{64})\s*$/i);
    if (m) return privateKeyToAccount(`0x${m[1]}`);
  }
  throw new Error(`no "Private key: <64 hex>" line found in key file (${keyFile})`);
}

export const PAYER_KEY_FILE =
  process.env.WALLET_KEY_FILE ?? join(homedir(), 'workspace/wallets/evm-wallet-2026-11-18.txt');
export const RELAYER_KEY_FILE =
  process.env.RELAYER_KEY_FILE ?? join(homedir(), 'workspace/wallets/stoa-relayer-key.txt');

export function loadPayer() {
  const account = loadKeyAccount(PAYER_KEY_FILE);
  if (account.address.toLowerCase() !== EXPECTED_WALLET.toLowerCase()) {
    throw new Error(`key file wallet ${account.address} != expected agent wallet ${EXPECTED_WALLET} — refusing`);
  }
  return account;
}

export function loadRelayer() {
  return loadKeyAccount(RELAYER_KEY_FILE);
}

async function getJson(url, { headers } = {}) {
  // Retry transient network failures (egress-proxy keep-alive drops);
  // HTTP error statuses are real answers and are not retried.
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { headers });
      const text = await res.text();
      let body;
      try { body = JSON.parse(text); } catch { body = text; }
      return { status: res.status, body };
    } catch (e) {
      lastErr = e;
      if (attempt < 3) await new Promise((r) => setTimeout(r, 500 * attempt));
    }
  }
  throw lastErr;
}

export async function listServices(apiBase = STOA_API) {
  const list = await getJson(`${apiBase}/services`);
  if (list.status !== 200 || !Array.isArray(list.body?.services)) {
    throw new Error(`service list failed: HTTP ${list.status}`);
  }
  return list.body.services;
}

export function pickService(services, serviceId = null) {
  const active = services.filter((s) => s.active !== false).sort((a, b) => Number(a.price) - Number(b.price));
  const service = serviceId ? active.find((s) => s.id === serviceId) : active[0];
  if (!service) throw new Error('no usable service found');
  return service;
}

/** Fetch /call terms and cross-check them against the endpoint's live 402. */
export async function getTerms(service, briefToken, apiBase = STOA_API) {
  const call = await getJson(`${apiBase}/services/${service.id}/call`);
  if (call.status !== 200 || !call.body?.x402) throw new Error(`/call failed: HTTP ${call.status}`);
  const x = call.body.x402;
  if (x.asset.toLowerCase() !== USDG.toLowerCase()) throw new Error('x402 asset is not the expected USDG contract');
  if (x.network !== `eip155:${CHAIN_ID}`) throw new Error('x402 network is not eip155:4663');
  const briefUrl = `${service.endpoint}?token=${briefToken}`;
  const fourOhTwo = await getJson(briefUrl);
  if (fourOhTwo.status !== 402) throw new Error(`service did not answer 402 without payment (HTTP ${fourOhTwo.status})`);
  const accepts = fourOhTwo.body.accepts?.[0];
  if (accepts?.payTo?.toLowerCase() !== x.payTo.toLowerCase()) throw new Error('402 payTo does not match /call payTo');
  if (accepts?.maxAmountRequired !== x.maxAmountRequired) throw new Error('402 amount does not match /call amount');
  return { x402: x, pay: call.body.pay, briefUrl };
}

function checkDomain(domain) {
  if (domain.name !== 'Global Dollar' || domain.version !== '1' ||
      Number(domain.chainId) !== CHAIN_ID ||
      domain.verifyingContract.toLowerCase() !== USDG.toLowerCase()) {
    throw new Error(`EIP-712 domain mismatch: ${JSON.stringify(domain)}`);
  }
}

/**
 * Run the policy gate for a candidate authorization. Measures the payer's
 * outflow from chain logs and the current gas price. The daily cap is
 * enforced against the rolling-24h volume (which always covers the UTC
 * calendar day), plus extraDayVolume (this batch's earlier items, for
 * batch signing). Throws PolicyRefusal (with .reasons) when refused —
 * callers must not sign after a refusal.
 */
export class PolicyRefusal extends Error {
  constructor(reasons) {
    super(`policy refusal: ${reasons.join('; ')}`);
    this.reasons = reasons;
  }
}

export async function policyGate(client, { payer, payee, value, validAfter, validBefore, submitter, policy = loadPolicy(), extraDayVolume = 0n }) {
  const decimals = await client.readContract({ address: USDG, abi: usdgAbi, functionName: 'decimals' });
  const volumes = await measureVolumes(client, USDG, payer);
  const gasPriceWei = await client.getGasPrice();
  const now = BigInt(Math.floor(Date.now() / 1000));
  const enforcedVolumeBefore = volumes.rollingVolume + extraDayVolume;
  const result = evaluatePolicy(policy, {
    payer, payee, value, validAfter, validBefore, submitter,
    dayVolumeBefore: enforcedVolumeBefore, now, gasPriceWei,
  }, decimals);
  return {
    ...result,
    dayVolumeBefore: volumes.dayVolume,
    rollingVolumeBefore: volumes.rollingVolume,
    enforcedVolumeBefore,
    dayVolumeNote: volumes.note,
    gasPriceWei,
    decimals,
  };
}

function assertPolicy(result) {
  if (!result.ok) throw new PolicyRefusal(result.reasons);
}

/** Build + sign an EOA authorization (v/r/s overload). Policy-gated. */
export async function signEoaAuthorization(client, payerAccount, terms, submitter, { policy, extraDayVolume = 0n } = {}) {
  const x = terms.x402;
  checkDomain(x.sign.domain);
  const now = Math.floor(Date.now() / 1000);
  const message = {
    from: payerAccount.address,
    to: x.payTo,
    value: BigInt(x.maxAmountRequired),
    validAfter: 0n,
    validBefore: BigInt(now + VALIDITY_SECONDS),
    nonce: x.nonce,
  };
  const gate = await policyGate(client, {
    payer: message.from, payee: message.to, value: message.value,
    validAfter: message.validAfter, validBefore: message.validBefore,
    submitter: submitter?.address, policy, extraDayVolume,
  });
  assertPolicy(gate);
  const balance = await client.readContract({ address: USDG, abi: usdgAbi, functionName: 'balanceOf', args: [message.from] });
  if (balance < message.value) throw new Error(`insufficient USDG (${balance} < ${message.value}) — refusing to sign`);
  const signature = await payerAccount.signTypedData({
    domain: x.sign.domain, types: TRANSFER_TYPES, primaryType: 'TransferWithAuthorization', message,
  });
  const recovered = await recoverTypedDataAddress({
    domain: x.sign.domain, types: TRANSFER_TYPES, primaryType: 'TransferWithAuthorization', message, signature,
  });
  if (recovered.toLowerCase() !== message.from.toLowerCase()) throw new Error('signature does not recover to payer — refusing');
  const sig = signature.slice(2);
  const v = parseInt(sig.slice(128, 130), 16);
  const r = `0x${sig.slice(0, 64)}`;
  const s = `0x${sig.slice(64, 128)}`;
  return { kind: 'eoa', message, v, r, s, signature, gate, terms };
}

/**
 * Build + sign an ERC-1271 authorization: the payer is a contract wallet;
 * the owner EOA signs the EIP-712 digest and USDG validates it through the
 * wallet's isValidSignature via the bytes-signature overload. Policy-gated
 * (daily volume measured for the contract wallet).
 */
export async function sign1271Authorization(client, ownerAccount, walletAddress, terms, submitter, { policy, extraDayVolume = 0n } = {}) {
  const x = terms.x402;
  checkDomain(x.sign.domain);
  const now = Math.floor(Date.now() / 1000);
  const message = {
    from: walletAddress,
    to: x.payTo,
    value: BigInt(x.maxAmountRequired),
    validAfter: 0n,
    validBefore: BigInt(now + VALIDITY_SECONDS),
    nonce: x.nonce,
  };
  const gate = await policyGate(client, {
    payer: message.from, payee: message.to, value: message.value,
    validAfter: message.validAfter, validBefore: message.validBefore,
    submitter: submitter?.address, policy, extraDayVolume,
  });
  assertPolicy(gate);
  const balance = await client.readContract({ address: USDG, abi: usdgAbi, functionName: 'balanceOf', args: [walletAddress] });
  if (balance < message.value) throw new Error(`contract wallet USDG ${balance} < ${message.value} — refusing to sign`);
  const digest = hashTypedData({ domain: x.sign.domain, types: TRANSFER_TYPES, primaryType: 'TransferWithAuthorization', message });
  const signature = await ownerAccount.sign({ hash: digest });
  // Pre-flight the wallet's ERC-1271 answer locally before anything is relayed.
  const magic = await client.readContract({
    address: walletAddress,
    abi: parseAbi(['function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)']),
    functionName: 'isValidSignature',
    args: [digest, signature],
  });
  if (magic !== '0x1626ba7e') throw new Error(`wallet isValidSignature returned ${magic}, expected 0x1626ba7e — refusing`);
  return { kind: 'erc1271', message, signature, digest, gate, terms };
}

export function encodeAuthorizationCall(auth) {
  const m = auth.message;
  if (auth.kind === 'erc1271') {
    return encodeFunctionData({
      abi: usdgAbi, functionName: 'transferWithAuthorization',
      args: [m.from, m.to, m.value, m.validAfter, m.validBefore, m.nonce, auth.signature],
    });
  }
  return encodeFunctionData({
    abi: usdgAbi, functionName: 'transferWithAuthorization',
    args: [m.from, m.to, m.value, m.validAfter, m.validBefore, m.nonce, auth.v, auth.r, auth.s],
  });
}

/**
 * Simulate then relay ONE authorization. Simulation = gas estimation
 * (reverts if the authorization is unusable). Gas-ceiling re-checked at
 * submit time. Returns { hash, receipt, gasUsed, effectiveGasPrice }.
 */
/**
 * Compute EIP-1559 fees with headroom over the current base fee, bounded
 * by the policy gas-price ceiling. Pinning maxFeePerGas to a stale
 * eth_gasPrice races the base fee (observed live: baseFee 20104000 >
 * fetched 20058000 -> node rejection), so the cap is
 * max(gasPrice, baseFee * 1.1), refused if it exceeds the ceiling.
 */
async function feeCap(client) {
  const [gasPrice, block] = await Promise.all([client.getGasPrice(), client.getBlock()]);
  const baseFee = block.baseFeePerGas ?? gasPrice;
  const withHeadroom = (baseFee * 11n) / 10n;
  const cap = gasPrice > withHeadroom ? gasPrice : withHeadroom;
  const policy = loadPolicy();
  if (policy.gasPriceCeilingWei !== undefined && cap > BigInt(policy.gasPriceCeilingWei)) {
    throw new PolicyRefusal([`fee cap ${cap} wei (base fee ${baseFee}) exceeds relayer ceiling ${policy.gasPriceCeilingWei} wei at submit time`]);
  }
  return { cap, baseFee, gasPrice };
}

export async function relaySingle(client, relayerAccount, auth, { rpcUrl = RPC_URL, sendTransaction } = {}) {
  const data = encodeAuthorizationCall(auth);
  let gas;
  try {
    gas = await client.estimateGas({ account: relayerAccount.address, to: USDG, data });
  } catch (e) {
    throw new Error(`simulation failed (authorization unusable on-chain): ${e.message?.slice(0, 300)}`);
  }
  const { cap } = await feeCap(client);
  const relayerEth = await client.getBalance({ address: relayerAccount.address });
  if (relayerEth < gas * cap) {
    throw new Error(`relayer ETH ${relayerEth} wei < estimated cost ${gas * cap} wei — refusing (no auto top-up)`);
  }
  const send = sendTransaction ?? ((tx) => walletClient(relayerAccount, rpcUrl).sendTransaction(tx));
  const hash = await send({ to: USDG, data, gas, maxFeePerGas: cap, maxPriorityFeePerGas: cap });
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`payment tx reverted: ${hash}`);
  return { hash, receipt, gasUsed: receipt.gasUsed, effectiveGasPrice: receipt.effectiveGasPrice };
}

/**
 * Relay N authorizations in ONE Multicall3 aggregate3 transaction.
 * allowFailure=false for every call: the batch is all-or-nothing, so a
 * dead authorization can never half-settle a batch. Simulated first via
 * gas estimation (a reverting inner call fails estimation).
 */
export async function relayBatch(client, relayerAccount, auths, { rpcUrl = RPC_URL, sendTransaction } = {}) {
  if (auths.length < 2) throw new Error('batch needs at least 2 authorizations');
  const calls = auths.map((a) => ({ target: USDG, allowFailure: false, callData: encodeAuthorizationCall(a) }));
  const data = encodeFunctionData({ abi: multicall3Abi, functionName: 'aggregate3', args: [calls] });
  let gas;
  try {
    gas = await client.estimateGas({ account: relayerAccount.address, to: MULTICALL3, data });
  } catch (e) {
    throw new Error(`batch simulation failed: ${e.message?.slice(0, 300)}`);
  }
  const { cap } = await feeCap(client);
  const relayerEth = await client.getBalance({ address: relayerAccount.address });
  if (relayerEth < gas * cap) {
    throw new Error(`relayer ETH ${relayerEth} wei < estimated cost ${gas * cap} wei — refusing (no auto top-up)`);
  }
  const send = sendTransaction ?? ((tx) => walletClient(relayerAccount, rpcUrl).sendTransaction(tx));
  const hash = await send({ to: MULTICALL3, data, gas, maxFeePerGas: cap, maxPriorityFeePerGas: cap });
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`batch tx reverted: ${hash}`);
  return { hash, receipt, gasUsed: receipt.gasUsed, effectiveGasPrice: receipt.effectiveGasPrice };
}

/** Redeem one paid service call with its X-Stoa-Pay header. */
export async function redeemService(terms, payerAddress) {
  const header = terms.x402.header['X-Stoa-Pay'].replace('<payer address>', payerAddress);
  const paid = await getJson(terms.briefUrl, { headers: { 'X-Stoa-Pay': header } });
  return { header, status: paid.status, body: paid.body };
}

/** Non-consuming Stoa verify for one payment header. */
export async function verifyPayment(serviceId, header, apiBase = STOA_API) {
  const res = await getJson(`${apiBase}/services/verify?service=${serviceId}&pay=${encodeURIComponent(header)}`);
  return res.body;
}
