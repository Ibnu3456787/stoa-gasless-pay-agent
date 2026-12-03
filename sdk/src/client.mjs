/**
 * sdk/src/client.mjs — StoaPayClient: the packaged SDK surface over
 * lib/stoa.mjs + lib/policy.mjs + lib/receipts.mjs.
 *
 * Every payment path runs the same safety sequence as the scripts and
 * the MCP server: discover service -> /call terms -> 402 cross-check ->
 * POLICY GATE (per-payment cap, rolling-24h cap measured from chain
 * logs, payee allowlist, validity bound, relayer-must-differ, gas-price
 * ceiling) -> sign locally -> verify signature -> simulate -> relay ->
 * redeem -> Stoa verify -> signed receipt. Nothing is signed before the
 * policy gate passes; nothing is broadcast before simulation passes.
 *
 * Payments are dry-run by default: pay()/payBatch() sign and simulate
 * but do not broadcast unless called with { dryRun: false }. A policy
 * refusal throws PolicyRefusal in both modes. In dry-run mode an
 * underfunded payer returns { signed: false, reason } instead of
 * throwing (the production sign path refuses to sign when underfunded);
 * in live mode it throws.
 *
 * Accounts are viem accounts (anything with .address and the viem
 * signing methods). The SDK never loads or prints private keys itself;
 * loadKeyAccount() from lib/stoa.mjs is re-exported for key-file users.
 */

import { formatUnits } from 'viem';
import {
  USDG,
  MULTICALL3,
  RPC_URL,
  STOA_API,
  publicClient,
  listServices,
  pickService,
  getTerms,
  policyGate,
  signEoaAuthorization,
  sign1271Authorization,
  encodeAuthorizationCall,
  relaySingle,
  relayBatch,
  redeemService,
  verifyPayment,
  PolicyRefusal,
  usdgAbi,
  multicall3Abi,
} from '../../lib/stoa.mjs';
import { encodeFunctionData } from 'viem';
import { loadPolicy } from '../../lib/policy.mjs';
import { loadChain, saveChain, appendReceipt, verifyChainCrypto, CHAIN_PATH } from '../../lib/receipts.mjs';
import { verifyPaymentTx, verifyReceiptsOnChain } from './verify.mjs';

const summarizeService = (s) => ({
  id: s.id, name: s.name, priceUsdg: s.price, seller: s.wallet, calls: s.calls, endpoint: s.endpoint,
});

const summarizeTerms = (terms) => ({
  payTo: terms.x402.payTo,
  amountBaseUnits: BigInt(terms.x402.maxAmountRequired),
  amountUsdg: formatUnits(BigInt(terms.x402.maxAmountRequired), 6),
  asset: terms.x402.asset,
  network: terms.x402.network,
  nonce: terms.x402.nonce,
  payId: terms.pay.id,
  payBlock: terms.pay.block,
});

const summarizeGate = (gate) => ({
  ok: gate.ok,
  reasons: gate.reasons,
  dayVolumeBefore: gate.dayVolumeBefore,
  rollingVolumeBefore: gate.rollingVolumeBefore,
  enforcedVolumeBefore: gate.enforcedVolumeBefore,
  volumeNote: gate.dayVolumeNote,
  gasPriceWei: gate.gasPriceWei,
  decimals: gate.decimals,
});

const summarizeAuth = (auth) => ({
  kind: auth.kind,
  from: auth.message.from,
  to: auth.message.to,
  value: auth.message.value,
  valueUsdg: formatUnits(auth.message.value, 6),
  validAfter: auth.message.validAfter,
  validBefore: auth.message.validBefore,
  nonce: auth.message.nonce,
  signature: auth.signature,
});

const isBalanceRefusal = (e) =>
  !(e instanceof PolicyRefusal) && /insufficient USDG|contract wallet USDG/.test(e.message ?? '');

export class StoaPayClient {
  /**
   * @param {object} [options]
   * @param {object} [options.payer] viem account that signs authorizations
   *   (and owns the ERC-1271 wallet when contractWallet is used).
   * @param {object} [options.relayer] viem account that submits + pays gas.
   * @param {object} [options.policy] policy object (see verifier/policy.json);
   *   defaults to loadPolicy(policyPath).
   * @param {string} [options.policyPath] policy JSON path.
   * @param {string} [options.rpcUrl] Robinhood Chain RPC URL.
   * @param {string} [options.stoaApi] Stoa API base URL.
   * @param {object} [options.publicClient] injected viem public client
   *   (tests / custom transports); overrides rpcUrl.
   * @param {Function} [options.sendTransaction] injected sender
   *   (tx) => Promise<hash>; defaults to a wallet client for the relayer.
   * @param {string|null} [options.receiptChainPath] when set, live payments
   *   append signed receipts to this chain file. Default: the repo chain
   *   (receipts/chain.json). Pass null to disable receipt appends.
   * @param {object} [options.receiptSigner] account attesting receipts;
   *   defaults to payer.
   */
  constructor(options = {}) {
    this.payer = options.payer ?? null;
    this.relayer = options.relayer ?? null;
    this.policy = options.policy ?? loadPolicy(options.policyPath);
    this.rpcUrl = options.rpcUrl ?? RPC_URL;
    this.stoaApi = options.stoaApi ?? STOA_API;
    this.client = options.publicClient ?? publicClient(this.rpcUrl);
    this.sendTransaction = options.sendTransaction;
    this.receiptChainPath = options.receiptChainPath === undefined ? CHAIN_PATH : options.receiptChainPath;
    this.receiptSigner = options.receiptSigner ?? this.payer;
  }

  #requirePayer() {
    if (!this.payer) throw new Error('StoaPayClient: no payer account configured');
    return this.payer;
  }

  #requireRelayer() {
    if (!this.relayer) throw new Error('StoaPayClient: no relayer account configured (required for live payments)');
    return this.relayer;
  }

  /** List Stoa agent services. */
  async listServices() {
    return (await listServices(this.stoaApi)).map(summarizeService);
  }

  /**
   * Fetch fresh x402 terms for a service (default: cheapest active) and
   * cross-check them against the endpoint's live 402. Signs nothing.
   * briefToken is the token address the example brief reports on.
   */
  async quote(serviceId = null, { briefToken = USDG } = {}) {
    const services = await listServices(this.stoaApi);
    const service = pickService(services, serviceId);
    const terms = await getTerms(service, briefToken, this.stoaApi);
    return { service: summarizeService(service), terms: summarizeTerms(terms), raw: { service, terms } };
  }

  /**
   * Evaluate the policy gate for a candidate payment without signing.
   * Pass payee+value (base units) directly, or omit them to evaluate the
   * quoted service payment. Returns the gate result including measured
   * calendar-day and rolling-24h volumes.
   */
  async policyCheck({ serviceId = null, payee = null, value = null, payer = null, validitySeconds = 1800 } = {}) {
    const payerAddress = payer ?? this.#requirePayer().address;
    let candidatePayee = payee;
    let candidateValue = value === null ? null : BigInt(value);
    if (candidatePayee === null || candidateValue === null) {
      const { terms } = await this.quote(serviceId);
      candidatePayee ??= terms.payTo;
      candidateValue ??= terms.amountBaseUnits;
    }
    const now = BigInt(Math.floor(Date.now() / 1000));
    const gate = await policyGate(this.client, {
      payer: payerAddress,
      payee: candidatePayee,
      value: candidateValue,
      validAfter: 0n,
      validBefore: now + BigInt(validitySeconds),
      submitter: this.relayer?.address,
      policy: this.policy,
    });
    return { ...summarizeGate(gate), decision: gate.ok ? 'ALLOW' : 'REFUSE' };
  }

  /** USDG + ETH balances for an address (default: payer). */
  async balances(address = null) {
    const addr = address ?? this.#requirePayer().address;
    const [usdgBaseUnits, ethWei, decimals] = await Promise.all([
      this.client.readContract({ address: USDG, abi: usdgAbi, functionName: 'balanceOf', args: [addr] }),
      this.client.getBalance({ address: addr }),
      this.client.readContract({ address: USDG, abi: usdgAbi, functionName: 'decimals' }),
    ]);
    return { address: addr, usdgBaseUnits, usdg: formatUnits(usdgBaseUnits, decimals), ethWei };
  }

  async #sign(terms, { contractWallet = null, extraDayVolume = 0n } = {}) {
    const payer = this.#requirePayer();
    return contractWallet
      ? sign1271Authorization(this.client, payer, contractWallet, terms, this.relayer, { policy: this.policy, extraDayVolume })
      : signEoaAuthorization(this.client, payer, terms, this.relayer, { policy: this.policy, extraDayVolume });
  }

  async #simulate(auths) {
    // Simulation sender does not affect transferWithAuthorization
    // validity; fall back to the payer when no relayer is configured
    // (dry-run-only clients).
    const from = this.relayer?.address ?? this.#requirePayer().address;
    try {
      if (auths.length === 1) {
        const gasEstimate = await this.client.estimateGas({
          account: from, to: USDG, data: encodeAuthorizationCall(auths[0]),
        });
        return { ok: true, gasEstimate };
      }
      const calls = auths.map((a) => ({ target: USDG, allowFailure: false, callData: encodeAuthorizationCall(a) }));
      const data = encodeFunctionData({ abi: multicall3Abi, functionName: 'aggregate3', args: [calls] });
      const gasEstimate = await this.client.estimateGas({ account: from, to: MULTICALL3, data });
      return { ok: true, gasEstimate };
    } catch (e) {
      return { ok: false, error: e.message?.slice(0, 300) };
    }
  }

  async #appendReceipt(facts) {
    if (!this.receiptChainPath) return null;
    const signer = this.receiptSigner ?? this.#requirePayer();
    const chain = loadChain(this.receiptChainPath);
    const receipt = await appendReceipt(chain, signer, facts);
    saveChain(chain, this.receiptChainPath);
    return receipt;
  }

  /**
   * Pay for one service call. Dry-run by default: signs (policy-gated)
   * and simulates, broadcasts nothing. With dryRun:false the relayer
   * submits the authorization, the service call is redeemed, Stoa's
   * verify runs, and a signed receipt is appended (unless disabled).
   * Set contractWallet to pay from an ERC-1271 contract wallet owned by
   * the payer account.
   */
  async pay({ serviceId = null, contractWallet = null, dryRun = true } = {}) {
    const { raw } = await this.quote(serviceId);
    const { service, terms } = raw;
    let auth;
    try {
      auth = await this.#sign(terms, { contractWallet });
    } catch (e) {
      if (dryRun && isBalanceRefusal(e)) {
        return {
          dryRun: true, signed: false, reason: e.message,
          service: summarizeService(service), terms: summarizeTerms(terms),
        };
      }
      throw e;
    }
    if (dryRun) {
      return {
        dryRun: true, signed: true,
        service: summarizeService(service), terms: summarizeTerms(terms),
        authorization: summarizeAuth(auth), gate: summarizeGate(auth.gate),
        simulation: await this.#simulate([auth]),
      };
    }
    const relayer = this.#requireRelayer();
    const { hash, receipt, gasUsed, effectiveGasPrice } = await relaySingle(this.client, relayer, auth, {
      rpcUrl: this.rpcUrl, sendTransaction: this.sendTransaction,
    });
    const redeemed = await redeemService(terms, auth.message.from);
    if (redeemed.status !== 200) throw new Error(`redeem failed: HTTP ${redeemed.status}`);
    const stoaVerify = await verifyPayment(service.id, redeemed.header, this.stoaApi);
    const block = await this.client.getBlock({ blockNumber: receipt.blockNumber });
    const receiptRecord = await this.#appendReceipt({
      txHash: hash, blockNumber: receipt.blockNumber, payer: auth.message.from,
      payee: auth.message.to, valueBaseUnits: auth.message.value, nonce: auth.message.nonce,
      serviceId: service.id, payId: terms.pay.id,
      method: contractWallet ? 'sdk-erc1271' : 'sdk-eoa-single', timestamp: block.timestamp,
    });
    return {
      dryRun: false, signed: true, txHash: hash, blockNumber: receipt.blockNumber,
      gasUsed, effectiveGasPrice, serviceResult: redeemed.body, stoaVerify,
      receipt: receiptRecord ? { index: receiptRecord.index, hash: receiptRecord.hash } : null,
    };
  }

  /**
   * Settle `count` service payments atomically in one Multicall3
   * transaction (allowFailure=false). Each authorization is signed
   * against the policy gate with the batch's earlier items accumulated
   * into the rolling-cap volume, so the cap binds on the batch total.
   * Dry-run by default.
   */
  async payBatch({ serviceId = null, count = 2, briefTokens = null, dryRun = true } = {}) {
    if (!Number.isInteger(count) || count < 2 || count > 10) {
      throw new Error('payBatch: count must be an integer between 2 and 10');
    }
    const services = await listServices(this.stoaApi);
    const service = pickService(services, serviceId);
    const tokens = briefTokens?.length ? briefTokens : [USDG];
    const auths = [];
    let extraDayVolume = 0n;
    for (let i = 0; i < count; i++) {
      const terms = await getTerms(service, tokens[i % tokens.length], this.stoaApi);
      let auth;
      try {
        auth = await this.#sign(terms, { extraDayVolume });
      } catch (e) {
        if (dryRun && isBalanceRefusal(e) && auths.length === 0) {
          return {
            dryRun: true, signed: false, reason: e.message,
            service: summarizeService(service), terms: summarizeTerms(terms),
          };
        }
        throw e;
      }
      extraDayVolume += auth.message.value;
      auths.push(auth);
    }
    if (dryRun) {
      return {
        dryRun: true, signed: true, service: summarizeService(service),
        authorizations: auths.map(summarizeAuth),
        gates: auths.map((a) => summarizeGate(a.gate)),
        simulation: await this.#simulate(auths),
      };
    }
    const relayer = this.#requireRelayer();
    const { hash, receipt, gasUsed, effectiveGasPrice } = await relayBatch(this.client, relayer, auths, {
      rpcUrl: this.rpcUrl, sendTransaction: this.sendTransaction,
    });
    const block = await this.client.getBlock({ blockNumber: receipt.blockNumber });
    const results = [];
    for (const auth of auths) {
      const redeemed = await redeemService(auth.terms, auth.message.from);
      if (redeemed.status !== 200) throw new Error(`redeem failed: HTTP ${redeemed.status}`);
      const stoaVerify = await verifyPayment(service.id, redeemed.header, this.stoaApi);
      const receiptRecord = await this.#appendReceipt({
        txHash: hash, blockNumber: receipt.blockNumber, payer: auth.message.from,
        payee: auth.message.to, valueBaseUnits: auth.message.value, nonce: auth.message.nonce,
        serviceId: service.id, payId: auth.terms.pay.id, method: 'sdk-batch', timestamp: block.timestamp,
      });
      results.push({
        payId: auth.terms.pay.id, serviceResult: redeemed.body, stoaVerify,
        receipt: receiptRecord ? { index: receiptRecord.index, hash: receiptRecord.hash } : null,
      });
    }
    return {
      dryRun: false, signed: true, txHash: hash, blockNumber: receipt.blockNumber,
      gasUsed, effectiveGasPrice, payments: results,
    };
  }

  /** Verify a settled payment tx from chain data alone (solo or batch). */
  async verifyPaymentTx(txHash) {
    return verifyPaymentTx(this.client, txHash);
  }

  /**
   * Verify a signed receipt chain: cryptographic checks (hashes, links,
   * signatures) and, with onChain:true, per-receipt log cross-checks.
   * Defaults to the configured receipt chain file.
   */
  async verifyReceipts({ chain = null, onChain = false } = {}) {
    const c = chain ?? loadChain(this.receiptChainPath ?? CHAIN_PATH);
    const crypto = await verifyChainCrypto(c);
    const result = { ok: crypto.ok, receiptCount: c.receipts.length, checks: crypto.checks };
    if (onChain) {
      const cross = await verifyReceiptsOnChain(this.client, c);
      result.checks = [...crypto.checks, ...cross.checks];
      result.ok = crypto.ok && cross.ok;
    }
    return result;
  }
}

/** Create a StoaPayClient. See StoaPayClient constructor options. */
export function createStoaPayClient(options = {}) {
  return new StoaPayClient(options);
}
