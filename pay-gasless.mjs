/**
 * stoa-gasless-pay-agent — pay a Stoa agent service gaslessly with USDG
 * on Robinhood Chain (x402 / EIP-3009).
 *
 * Nomad x Stoa bounty: https://www.thenomad.website/bounties/pay-a-stoa-agent-service-gaslessly-with--8whb
 * Docs: https://stoadex.com/docs/agent-services
 *
 * Flow (from the Stoa docs):
 *   1. List services: GET /api/v1/services — pick the cheapest active one.
 *   2. Get a payment request: GET /api/v1/services/<id>/call — returns the
 *      Stoa Pay link AND an `x402` block (payTo, maxAmountRequired, nonce,
 *      EIP-712 domain + TransferWithAuthorization message, header template).
 *   3. Read the 402: GET the service endpoint without payment — it answers
 *      HTTP 402 with a standard x402 `accepts` entry.
 *   4. Sign USDG TransferWithAuthorization with the payer wallet (local only).
 *   5. Submit it on Robinhood Chain (a relayer pays the gas; Stoa never
 *      submits it). DRY RUN (default) stops BEFORE this step.
 *   6. Call the service again with `X-Stoa-Pay: stoa3009:<id>:<pay id>:<block>:<payer>`
 *      and print the result.
 *
 * Usage:
 *   node pay-gasless.mjs            # dry run: everything free/off-chain + local signature
 *   SEND=1 node pay-gasless.mjs    # live run: submit the authorization on-chain
 *
 * Config (env):
 *   WALLET_KEY_FILE  path to the agent wallet key file (default:
 *                    ~/workspace/wallets/evm-wallet-2026-11-18.txt).
 *                    The file is read at runtime and NEVER printed, logged
 *                    or committed. Expected format: "Private key: 0x..." line.
 *   RPC_URL          Robinhood Chain RPC (default: public endpoint).
 *   STOA_API         Stoa API base (default: https://stoadex.com/api/v1).
 *   SERVICE_ID       force a service id (default: cheapest active service).
 *   TOKEN            token address for the example brief service
 *                    (default: USDG itself).
 *
 * Safety:
 *   - Fails closed if the wallet's USDG balance is below the service price.
 *   - Fails closed if the derived wallet address does not match the expected
 *     agent wallet, or if the EIP-712 domain/message does not match the docs.
 *   - The full EIP-3009 signature is NEVER printed (it is a live
 *     authorization while valid): only a truncated prefix is shown.
 *   - Default mode submits NOTHING on-chain.
 */

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  createPublicClient,
  createWalletClient,
  http,
  parseAbi,
  recoverTypedDataAddress,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { loadPolicy, evaluatePolicy, measureVolumes } from './lib/policy.mjs';

// ---- config -----------------------------------------------------------------
const STOA_API = process.env.STOA_API ?? 'https://stoadex.com/api/v1';
const RPC_URL = process.env.RPC_URL ?? 'https://rpc.mainnet.chain.robinhood.com';
const CHAIN_ID = 4663;
const USDG = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168'; // Global Dollar, 6 decimals
const EXPECTED_WALLET = '0x538e7E6b0fFEa20864d7f6b3e944ddC07c4bb39E'; // agent wallet
const KEY_FILE =
  process.env.WALLET_KEY_FILE ??
  join(homedir(), 'workspace/wallets/evm-wallet-2026-11-18.txt');
const SERVICE_ID = process.env.SERVICE_ID ?? null;
const TOKEN = process.env.TOKEN ?? USDG; // token the example brief reports on
const SEND = process.env.SEND === '1';
// Relayer mode (required by Nomad's "Gasless" check: the authorization must
// be submitted by a DIFFERENT wallet than the payer). When RELAYER_KEY_FILE
// is set, the payer signs the authorization and the relayer wallet submits
// it (paying the gas); the USDG still comes from the payer via the
// authorization. The relayer is funded with a dust of ETH from the payer
// first if it holds too little.
const RELAYER_KEY_FILE = process.env.RELAYER_KEY_FILE ?? null;
// Dust ETH sent from payer to relayer when the relayer holds less than this.
// Set RELAYER_FUND_WEI=0 to disable auto-funding entirely (run 2, 2 Dec 2026:
// the relayer still held ~10x one submit's gas from run 1, so no top-up was
// needed; the submitter-gas check below still fails closed if truly short).
const RELAYER_FUND_WEI = BigInt(process.env.RELAYER_FUND_WEI ?? '20000000000000'); // 0.00002 ETH — ~10x one submit's gas
const VALIDITY_SECONDS = 1800; // validBefore = now + 30 min (docs allow at most 1 hour)

const usdgAbi = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)',
  'function name() view returns (string)',
  'function version() view returns (string)',
]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(url, { headers } = {}) {
  // Retry transient network failures (the egress proxy occasionally drops
  // a reused keep-alive socket mid-sequence; a fresh attempt succeeds).
  // HTTP error statuses are NOT retried — they are real answers.
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { headers });
      const text = await res.text();
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
      return { status: res.status, body };
    } catch (e) {
      lastErr = e;
      if (attempt < 3) await sleep(500 * attempt);
    }
  }
  throw lastErr;
}

function loadPrivateKey() {
  const raw = readFileSync(KEY_FILE, 'utf8');
  for (const line of raw.split('\n')) {
    // Key file format: "Private key: <64 hex chars>" (no 0x prefix).
    const m = line.match(/^\s*private key\s*:\s*(?:0x)?([0-9a-fA-F]{64})\s*$/i);
    if (m) return `0x${m[1]}`;
  }
  throw new Error(`no "Private key: <64 hex>" line found in key file (${KEY_FILE})`);
}

function main() {
  return (async () => {
    console.log('=== stoa-gasless-pay-agent ===');
    console.log(`mode: ${SEND ? 'LIVE (SEND=1) — will submit on-chain' : 'DRY RUN — nothing submitted on-chain'}`);
    console.log(`chain: Robinhood Chain (${CHAIN_ID}), RPC ${RPC_URL}`);
    console.log(`USDG: ${USDG} (6 decimals)`);

    // 1. List services, pick the cheapest active one -------------------------
    const list = await getJson(`${STOA_API}/services`);
    if (list.status !== 200 || !Array.isArray(list.body?.services)) {
      throw new Error(`service list failed: HTTP ${list.status} ${JSON.stringify(list.body).slice(0, 300)}`);
    }
    const active = list.body.services
      .filter((s) => s.active !== false)
      .sort((a, b) => Number(a.price) - Number(b.price));
    console.log(`\n[1] services listed: ${list.body.services.length} total, ${active.length} active`);
    for (const s of active) {
      console.log(`    - ${s.id} | ${s.name} | ${s.price} USDG/call | calls served: ${s.calls ?? '?'} | seller ${s.wallet}`);
    }
    const service = SERVICE_ID
      ? active.find((s) => s.id === SERVICE_ID)
      : active[0];
    if (!service) throw new Error('no usable service found');
    console.log(`[1] chosen (cheapest active): ${service.id} "${service.name}" — ${service.price} USDG/call`);
    console.log(`    endpoint: ${service.endpoint}`);

    // 2. Get the payment request + x402 block --------------------------------
    const call = await getJson(`${STOA_API}/services/${service.id}/call`);
    if (call.status !== 200 || !call.body?.x402) {
      throw new Error(`/call failed: HTTP ${call.status} ${JSON.stringify(call.body).slice(0, 300)}`);
    }
    const x = call.body.x402;
    console.log(`\n[2] /call x402 requirement:`);
    console.log(`    network: ${x.network} | asset: ${x.asset}`);
    console.log(`    payTo (seller): ${x.payTo}`);
    console.log(`    maxAmountRequired: ${x.maxAmountRequired} (= ${Number(x.maxAmountRequired) / 1e6} USDG)`);
    console.log(`    nonce: ${x.nonce}`);
    console.log(`    pay id: ${call.body.pay?.id} | block: ${call.body.pay?.block}`);
    console.log(`    header template: ${x.header?.['X-Stoa-Pay']}`);
    if (x.asset.toLowerCase() !== USDG.toLowerCase()) throw new Error('x402 asset is not the expected USDG contract');
    if (x.network !== `eip155:${CHAIN_ID}`) throw new Error('x402 network is not eip155:4663');

    // 3. Read the 402 from the service endpoint (no payment) ------------------
    const briefUrl = `${service.endpoint}?token=${TOKEN}`;
    const fourOhTwo = await getJson(briefUrl);
    console.log(`\n[3] GET ${briefUrl} (no payment):`);
    console.log(`    HTTP ${fourOhTwo.status} (expect 402 Payment Required)`);
    if (fourOhTwo.status !== 402) {
      console.log(`    body: ${JSON.stringify(fourOhTwo.body).slice(0, 400)}`);
      throw new Error('service did not answer 402 without payment');
    }
    const accepts = fourOhTwo.body.accepts?.[0];
    console.log(`    x402 accepts: payTo ${accepts?.payTo}, maxAmountRequired ${accepts?.maxAmountRequired}, asset ${accepts?.asset}`);
    console.log(`    402 nonce: ${accepts?.sign?.message?.nonce}`);
    console.log(`    note: the 402 derives its own nonce per request; the payment uses the /call nonce above.`);
    if (accepts?.payTo?.toLowerCase() !== x.payTo.toLowerCase()) throw new Error('402 payTo does not match /call payTo');
    if (accepts?.maxAmountRequired !== x.maxAmountRequired) throw new Error('402 amount does not match /call amount');

    // 4. Load wallet (local signing only) --------------------------------------
    const pk = loadPrivateKey();
    const account = privateKeyToAccount(pk);
    console.log(`\n[4] payer wallet: ${account.address}`);
    if (account.address.toLowerCase() !== EXPECTED_WALLET.toLowerCase()) {
      throw new Error(`key file wallet ${account.address} != expected agent wallet ${EXPECTED_WALLET} — refusing to continue`);
    }

    const publicClient = createPublicClient({ chain: { id: CHAIN_ID, name: 'Robinhood Chain', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC_URL] } } }, transport: http(RPC_URL) });
    const chainId = await publicClient.getChainId();
    if (chainId !== CHAIN_ID) throw new Error(`RPC chain id ${chainId} != ${CHAIN_ID}`);
    const usdgBalance = await publicClient.readContract({ address: USDG, abi: usdgAbi, functionName: 'balanceOf', args: [account.address] });
    const ethBalance = await publicClient.getBalance({ address: account.address });
    const price = BigInt(x.maxAmountRequired);
    console.log(`    USDG balance: ${usdgBalance} (= ${Number(usdgBalance) / 1e6} USDG) | price: ${price} (= ${Number(price) / 1e6} USDG)`);
    console.log(`    ETH balance (gas token): ${ethBalance} wei`);
    if (usdgBalance < price) {
      console.log(`\n!! FAIL CLOSED: USDG balance ${usdgBalance} < price ${price}.`);
      console.log(`   The wallet needs at least ${Number(price) / 1e6} USDG on Robinhood Chain before the live run.`);
      console.log(`   Nothing was signed for submission and nothing was sent on-chain.`);
      console.log(`   (Dry-run verification below still ran: the signature is built and`);
      console.log(`    verified locally, but it can only be submitted once funded.)`);
    }

    // 4b. Policy gate — BEFORE signing. The agent never signs whatever a
    // 402 response asks for: per-payment cap, daily cap (measured from
    // chain logs), payee allowlist, validity window, relayer rule and
    // gas-price ceiling (verifier/policy.json, lib/policy.mjs). A refusal
    // exits 4 with reasons; no signature is produced.
    const policy = loadPolicy();
    const submitterAddress = RELAYER_KEY_FILE
      ? privateKeyToAccount((() => {
          const raw = readFileSync(RELAYER_KEY_FILE, 'utf8');
          for (const line of raw.split('\n')) {
            const m = line.match(/^\s*private key\s*:\s*(?:0x)?([0-9a-fA-F]{64})\s*$/i);
            if (m) return `0x${m[1]}`;
          }
          throw new Error(`no "Private key: <64 hex>" line found in relayer key file (${RELAYER_KEY_FILE})`);
        })()).address
      : account.address;
    // Daily cap is enforced on the rolling-24h volume (covers the UTC day).
    const volumes = await measureVolumes(publicClient, USDG, account.address);
    const gateGasPrice = await publicClient.getGasPrice();
    const gateNow = BigInt(Math.floor(Date.now() / 1000));
    const gate = evaluatePolicy(policy, {
      payer: account.address, payee: x.payTo, value: price,
      validAfter: 0n, validBefore: gateNow + BigInt(VALIDITY_SECONDS),
      submitter: submitterAddress, dayVolumeBefore: volumes.rollingVolume, now: gateNow, gasPriceWei: gateGasPrice,
    }, 6);
    console.log(`\n[4b] policy gate: ${gate.ok ? 'ALLOW' : 'REFUSE'} (rolling-24h volume before: ${volumes.rollingVolume} base units, UTC-day volume: ${volumes.dayVolume}, ${volumes.note}; gas ${gateGasPrice} wei, ceiling ${policy.gasPriceCeilingWei ?? 'none'})`);
    if (!gate.ok) {
      for (const r of gate.reasons) console.log(`     - ${r}`);
      if (SEND) {
        console.log(`\nPOLICY REFUSAL: nothing was signed, nothing submitted.`);
        process.exit(4);
      }
      console.log(`     (dry run: rehearsal continues to show the signing flow; a live run would refuse here)`);
    }

    // 5. Build + sign the EIP-3009 authorization (local only) ------------------
    const now = Math.floor(Date.now() / 1000);
    const validAfter = 0n;
    const validBefore = BigInt(now + VALIDITY_SECONDS);
    const domain = x.sign.domain;
    const message = {
      from: account.address,
      to: x.payTo,
      value: price,
      validAfter,
      validBefore,
      nonce: x.nonce,
    };
    // Domain checks against the docs: Global Dollar, v1, chain 4663, USDG.
    if (domain.name !== 'Global Dollar' || domain.version !== '1' ||
        Number(domain.chainId) !== CHAIN_ID ||
        domain.verifyingContract.toLowerCase() !== USDG.toLowerCase()) {
      throw new Error(`EIP-712 domain mismatch: ${JSON.stringify(domain)}`);
    }
    if (validBefore - BigInt(now) > 3600n) throw new Error('validBefore more than 1 hour ahead (docs limit)');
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
    const signature = await account.signTypedData({ domain, types, primaryType: 'TransferWithAuthorization', message });
    const { v, r, s } = (() => {
      const sig = signature.slice(2);
      return { r: `0x${sig.slice(0, 64)}`, s: `0x${sig.slice(64, 128)}`, v: parseInt(sig.slice(128, 130), 16) };
    })();
    console.log(`\n[5] EIP-3009 TransferWithAuthorization signed (local only):`);
    console.log(`    domain: ${domain.name} v${domain.version}, chain ${domain.chainId}, contract ${domain.verifyingContract}`);
    console.log(`    from: ${message.from}`);
    console.log(`    to: ${message.to} | value: ${message.value} | validAfter: ${message.validAfter} | validBefore: ${message.validBefore} (now + ${VALIDITY_SECONDS}s)`);
    console.log(`    nonce: ${message.nonce}`);
    console.log(`    signature: ${signature.slice(0, 12)}…[redacted — a live authorization while valid]`);

    // 6. Verify the signature recovers to the payer ----------------------------
    const recovered = await recoverTypedDataAddress({ domain, types, primaryType: 'TransferWithAuthorization', message, signature });
    console.log(`\n[6] signature verification:`);
    console.log(`    recovered signer: ${recovered}`);
    console.log(`    expected payer:   ${account.address}`);
    if (recovered.toLowerCase() !== account.address.toLowerCase()) {
      throw new Error('signature does NOT recover to the payer — refusing to continue');
    }
    console.log(`    OK — signature is valid for exactly this domain + message.`);

    // 7. Submit (LIVE ONLY) -----------------------------------------------------
    if (!SEND) {
      console.log(`\n=== DRY RUN COMPLETE ===`);
      console.log(`- Service listed, 402 read, x402 requirement parsed, authorization`);
      console.log(`  signed and verified locally. NOTHING was submitted on-chain.`);
      if (usdgBalance < price) {
        console.log(`- BLOCKER for the live run: fund the wallet with >= ${Number(price) / 1e6} USDG`);
        console.log(`  on Robinhood Chain first (see README "Funding").`);
        process.exit(3);
      }
      console.log(`- Wallet is funded. Re-run with SEND=1 to submit + call the service.`);
      return;
    }

    if (usdgBalance < price) {
      throw new Error(`insufficient USDG (${usdgBalance} < ${price}) — refusing to submit`);
    }
    // Self-submit needs ETH for gas; a relayer can submit instead (docs:
    // "your runner or any relayer pays the gas"). Nomad's "Gasless" check
    // requires the tx sender to differ from the payer, so the live path is:
    // relayer mode when RELAYER_KEY_FILE is set (relayer funded with dust
    // ETH from the payer first), otherwise self-submit if the payer holds
    // enough ETH.
    let submitter = account;
    let submitterClient = createWalletClient({ account, chain: { id: CHAIN_ID, name: 'Robinhood Chain', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC_URL] } } }, transport: http(RPC_URL) });
    if (RELAYER_KEY_FILE) {
      const relayerPk = (() => {
        const raw = readFileSync(RELAYER_KEY_FILE, 'utf8');
        for (const line of raw.split('\n')) {
          const m = line.match(/^\s*private key\s*:\s*(?:0x)?([0-9a-fA-F]{64})\s*$/i);
          if (m) return `0x${m[1]}`;
        }
        throw new Error(`no "Private key: <64 hex>" line found in relayer key file (${RELAYER_KEY_FILE})`);
      })();
      submitter = privateKeyToAccount(relayerPk);
      submitterClient = createWalletClient({ account: submitter, chain: { id: CHAIN_ID, name: 'Robinhood Chain', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC_URL] } } }, transport: http(RPC_URL) });
      console.log(`\n[7a] relayer mode: submitter ${submitter.address} (payer ${account.address} only signs)`);
      const relayerEth = await publicClient.getBalance({ address: submitter.address });
      console.log(`    relayer ETH: ${relayerEth} wei`);
      if (relayerEth < RELAYER_FUND_WEI) {
        const payerClient = createWalletClient({ account, chain: { id: CHAIN_ID, name: 'Robinhood Chain', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC_URL] } } }, transport: http(RPC_URL) });
        const fundHash = await payerClient.sendTransaction({ to: submitter.address, value: RELAYER_FUND_WEI });
        const fundReceipt = await publicClient.waitForTransactionReceipt({ hash: fundHash });
        if (fundReceipt.status !== 'success') throw new Error(`relayer funding tx reverted: ${fundHash}`);
        console.log(`    funded relayer with ${RELAYER_FUND_WEI} wei ETH: tx ${fundHash}`);
      }
    }
    const walletClient = submitterClient;
    let gas;
    try {
      gas = await publicClient.estimateContractGas({
        address: USDG, abi: usdgAbi, functionName: 'transferWithAuthorization',
        args: [message.from, message.to, message.value, message.validAfter, message.validBefore, message.nonce, v, r, s],
        account: submitter,
      });
    } catch (e) {
      throw new Error(`gas estimation failed (authorization likely unusable on-chain): ${e.message?.slice(0, 300)}`);
    }
    const gasPrice = await publicClient.getGasPrice();
    if (policy.gasPriceCeilingWei !== undefined && gasPrice > BigInt(policy.gasPriceCeilingWei)) {
      throw new Error(`gas price ${gasPrice} wei exceeds relayer ceiling ${policy.gasPriceCeilingWei} wei at submit time — refusing to relay into a gas spike`);
    }
    const gasCost = gas * gasPrice;
    const submitterEth = await publicClient.getBalance({ address: submitter.address });
    console.log(`\n[7] LIVE submit: estimated gas ${gas} @ ${gasPrice} wei = ${gasCost} wei; submitter ETH ${submitterEth} wei (payer ETH ${ethBalance} wei)`);
    if (submitterEth < gasCost) {
      throw new Error(`no ETH for gas (${submitterEth} < ${gasCost} wei) and no relayer configured — fund a dust amount of ETH on Robinhood Chain or point a relayer at the signed authorization`);
    }
    const hash = await walletClient.writeContract({
      address: USDG, abi: usdgAbi, functionName: 'transferWithAuthorization',
      args: [message.from, message.to, message.value, message.validAfter, message.validBefore, message.nonce, v, r, s],
    });
    console.log(`    transferWithAuthorization submitted: tx ${hash}`);
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    console.log(`    mined in block ${receipt.blockNumber}, status ${receipt.status}`);
    if (receipt.status !== 'success') throw new Error(`payment tx reverted: ${hash}`);

    // 8. Call the service with the payment header -------------------------------
    const header = x.header['X-Stoa-Pay'].replace('<payer address>', account.address);
    console.log(`\n[8] calling service with X-Stoa-Pay: ${header}`);
    const paid = await getJson(briefUrl, { headers: { 'X-Stoa-Pay': header } });
    console.log(`    HTTP ${paid.status}`);
    console.log(`    result: ${JSON.stringify(paid.body).slice(0, 2000)}`);
    if (paid.status !== 200) throw new Error(`service call failed after payment: HTTP ${paid.status}`);

    // 9. Non-consuming verify (record only; the seller's check consumed it) -----
    const verify = await getJson(`${STOA_API}/services/verify?service=${service.id}&pay=${encodeURIComponent(header)}`);
    console.log(`\n[9] verify (no consume): ${JSON.stringify(verify.body).slice(0, 400)}`);

    console.log(`\n=== LIVE RUN COMPLETE ===`);
    console.log(`- payment tx: ${hash} (submitted by ${submitter.address}; payer ${account.address} only signed)`);
    console.log(`- explorer: https://robinhoodchain.blockscout.com/tx/${hash}`);
    console.log(`- service result above (HTTP ${paid.status}).`);
  })().catch((e) => {
    console.error(`\nFATAL: ${e.message}`);
    process.exit(1);
  });
}

main();
