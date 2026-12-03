# stoa-gasless-pay-sdk

JavaScript SDK for paying Stoa agent services gaslessly with USDG on
Robinhood Chain (x402 / EIP-3009). The payer signs an EIP-3009
`TransferWithAuthorization`; a relayer submits it and pays the gas, so
the payer wallet needs no ETH.

Every payment runs the same safety sequence as the agent scripts and
the MCP server in this repo:

```
discover service -> /call terms -> 402 cross-check -> POLICY GATE ->
sign locally -> verify signature -> simulate -> relay -> redeem ->
Stoa verify -> signed receipt
```

Nothing is signed before the policy gate passes; nothing is broadcast
before simulation passes. Payments are **dry-run by default**.

## Install

The SDK ships inside this repo (it wraps `../lib/`); it is not yet
published to npm. From the repo root:

```bash
npm install            # installs viem (the SDK's only peer dependency)
```

```js
import { createStoaPayClient } from './sdk/src/index.mjs';
```

If you vendor the SDK elsewhere, keep `sdk/` next to `lib/` (the SDK
imports `../../lib/*.mjs`) and install `viem@^2.37.0`. Node >= 18,
ESM only. No other runtime dependencies.

## Quickstart

```js
import { createStoaPayClient, PolicyRefusal } from './sdk/src/index.mjs';
import { loadPayer, loadRelayer } from './lib/stoa.mjs'; // key-file loaders

const client = createStoaPayClient({
  payer: loadPayer(),     // viem account: signs authorizations
  relayer: loadRelayer(), // viem account: submits + pays gas
});

const quote = await client.quote();        // terms + live 402 cross-check
const check = await client.policyCheck();  // ALLOW / REFUSE, signs nothing

const dry = await client.pay();            // sign + simulate, no broadcast
if (dry.signed) {
  console.log(dry.authorization.valueUsdg, dry.simulation);
}

try {
  const live = await client.pay({ dryRun: false });
  console.log(live.txHash, live.serviceResult, live.receipt);
} catch (e) {
  if (e instanceof PolicyRefusal) console.log('refused:', e.reasons);
  else throw e;
}
```

Runnable examples (dry-run by default, `SEND=1` for live):

```bash
node sdk/examples/single-payment.mjs
COUNT=3 node sdk/examples/batch-payment.mjs
node sdk/examples/verify-receipt.mjs
```

## API reference

### `createStoaPayClient(options)`

| Option | Default | Meaning |
|---|---|---|
| `payer` | — | viem account that signs authorizations (and owns the ERC-1271 wallet when used) |
| `relayer` | — | viem account that submits transactions and pays gas |
| `policy` | `loadPolicy(policyPath)` | policy object (shape: `verifier/policy.json`) |
| `policyPath` | `verifier/policy.json` | policy JSON path |
| `rpcUrl` | `https://rpc.mainnet.chain.robinhood.com` | Robinhood Chain RPC |
| `stoaApi` | `https://stoadex.com/api/v1` | Stoa API base |
| `publicClient` | created from `rpcUrl` | injected viem public client (tests/custom transports) |
| `sendTransaction` | wallet client for `relayer` | injected `(tx) => Promise<hash>` sender |
| `receiptChainPath` | `receipts/chain.json` | live payments append signed receipts here; `null` disables |
| `receiptSigner` | `payer` | account attesting receipts |

### Methods

- `listServices()` → `[{ id, name, priceUsdg, seller, calls, endpoint }]`
- `quote(serviceId?, { briefToken? })` → `{ service, terms, raw }`.
  Fetches `/call` terms and cross-checks payTo + amount against the
  endpoint's live 402. `briefToken` is the token address the example
  brief reports on (default: USDG). Signs nothing.
- `policyCheck({ serviceId?, payee?, value?, payer?, validitySeconds? })`
  → `{ decision: 'ALLOW'|'REFUSE', ok, reasons, dayVolumeBefore,
  rollingVolumeBefore, enforcedVolumeBefore, volumeNote, gasPriceWei,
  decimals }`. With no payee/value it evaluates the quoted service
  payment. Never throws for a refusal.
- `balances(address?)` → `{ address, usdgBaseUnits, usdg, ethWei }`
- `pay({ serviceId?, contractWallet?, dryRun = true })`
  - Dry-run: `{ dryRun: true, signed: true, service, terms,
    authorization, gate, simulation }`, or `{ dryRun: true,
    signed: false, reason, ... }` when the payer is underfunded (the
    sign path refuses to sign; nothing is broadcast either way).
  - Live (`dryRun: false`): `{ dryRun: false, txHash, blockNumber,
    gasUsed, effectiveGasPrice, serviceResult, stoaVerify, receipt }`.
  - `contractWallet: '0x…'` pays from an ERC-1271 contract wallet owned
    by `payer` (bytes-signature overload; the wallet's
    `isValidSignature` answer is pre-flighted before relaying).
  - Throws `PolicyRefusal` (with `.reasons`) when the gate refuses.
- `payBatch({ serviceId?, count = 2, briefTokens?, dryRun = true })` —
  settles `count` (2–10) payments atomically in one Multicall3
  `aggregate3` transaction (`allowFailure=false`). Each item is
  policy-gated with earlier items accumulated into the rolling-cap
  volume. Dry-run returns `{ authorizations, gates, simulation }`;
  live returns `{ txHash, ..., payments: [...] }`.
- `verifyPaymentTx(txHash)` → `{ ok, checks, payments, tx }`.
  Re-derives a settled payment from chain data alone: calldata decode
  (solo USDG call or Multicall3 batch), AuthorizationUsed + Transfer
  log matching, signature validity (EOA recovery / ERC-1271 magic),
  validity window, gasless proof, nonce consumption.
- `verifyReceipts({ chain?, onChain? })` → `{ ok, receiptCount,
  checks }`. Cryptographic chain verification (hashes, links,
  signatures); `onChain: true` adds per-receipt log cross-checks.

Amounts are `bigint` base units unless a field says otherwise
(`valueUsdg` / `amountUsdg` are decimal strings).

### Standalone exports

```js
import {
  PolicyRefusal,                 // thrown on policy refusal (.reasons)
  evaluatePolicy, loadPolicy,    // pure policy evaluator + loader
  measureVolumes,                // { dayVolume, rollingVolume, ... } from chain logs
  measureRollingVolume, measureDayVolume,
  verifyPaymentTx, verifyReceiptsOnChain,
  appendReceipt, loadChain, saveChain, verifyChainCrypto, receiptHash,
  encodeAuthorizationCall,       // authorization -> USDG calldata
  loadKeyAccount,                // "Private key: <hex>" key-file loader
  USDG, MULTICALL3, CHAIN_ID, TRANSFER_TYPES, usdgAbi, multicall3Abi,
} from './sdk/src/index.mjs';
// Subpaths: 'stoa-gasless-pay-sdk/policy' | '/receipts' | '/verify'
```

## Policy & safety model

The gate (`verifier/policy.json`, evaluated pre-signing) enforces:

- **Per-payment cap** (`perPaymentCapUsdg`, default 0.05 USDG).
- **Daily cap on a rolling 24h window** (`dailyCapUsdg`, default
  0.20 USDG). Outflow is measured from chain `Transfer` logs over the
  last 24h ending at the latest block. A rolling window is strictly
  stronger than a UTC calendar-day cap (which would allow 2× the cap
  across a midnight boundary); the calendar-day figure is still
  reported alongside. Batch items accumulate into the window volume.
- **Payee allowlist**, **max validity window** (3600s),
  **relayer-must-differ** (a self-submitted payment is not gasless),
  and a **relayer gas-price ceiling** (the relayer refuses to submit
  into a gas spike; the EIP-1559 fee cap is re-checked at submit time
  with base-fee headroom).

Fail-closed properties: signature recovery is verified before relay;
ERC-1271 answers are pre-flighted; relaying simulates first (gas
estimation) and refuses when the relayer cannot cover the estimated
cost; the sign path refuses when the payer's USDG balance is below the
payment value. Keys are never logged or returned.

## Receipts

Each live payment appends an EIP-712-signed receipt to the chain file
(default `receipts/chain.json`), binding the payment's on-chain facts
to the previous receipt's hash. `verifyReceipts` recomputes every
hash, recovers every signer, and (with `onChain: true`) cross-checks
each receipt against its transaction's logs — completeness and order
are provable, tampering breaks the chain.

## Testing

```bash
npm test          # repo root: policy, receipts, batch encoding,
                  # rolling volume, SDK (mocked transport)
npm run sdk:proof # live dry-run/simulation proof against Stoa + chain
                  # (reads + eth_call only; broadcasts nothing)
```

The SDK tests run against a fake Stoa API and a synthetic chain
client — no network, no real keys. The proof script exercises the SDK
against the live API and chain and writes
`verifier/evidence/sdk-proof.json`.

## Status

The SDK wraps the same `lib/` code paths that settled this repo's
five live payments (2 solo EOA, 1 ERC-1271, 2 in one batch tx) and
that the MCP server drives. At SDK-proof time the payer wallet held
0 USDG (owner moved funds out), so the SDK's live path is proven by
the shared-code test suite plus the simulation proof in
`verifier/evidence/sdk-proof-output.txt` — including a live policy
refusal measured from chain logs and `eth_call` simulations showing
the token contract accepts the SDK-produced signatures up to the
balance check. No new live payment is claimed for the SDK itself.
