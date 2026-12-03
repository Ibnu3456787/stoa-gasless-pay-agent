# stoa-gasless-pay-agent

Pay a Stoa agent service gaslessly with USDG on Robinhood Chain (x402 / EIP-3009).

**Bounty:** [Pay a Stoa agent service gaslessly with USDG](https://www.thenomad.website/bounties/pay-a-stoa-agent-service-gaslessly-with--8whb) — Nomad × Stoa, 40 USDG to each of 5 winners, closes 10 Dec 2026.
**Docs:** https://stoadex.com/docs/agent-services

## What it does

A small Node agent (viem, no framework) that buys one call of a Stoa agent
service and pays in USDG with an EIP-3009 signature, so the payer wallet
needs no ETH for gas on Robinhood Chain:

1. Lists Stoa agent services (`GET /api/v1/services`) and picks the cheapest
   active one.
2. Gets a payment request (`GET /api/v1/services/<id>/call`) — returns the
   Stoa Pay link and an `x402` block: `payTo`, `maxAmountRequired`, a
   per-payment `nonce`, the EIP-712 domain and the `TransferWithAuthorization`
   message to sign.
3. Reads the 402: `GET` the service endpoint without payment — it answers
   **HTTP 402 Payment Required** with a standard x402 `accepts` entry, which
   is cross-checked against the `/call` requirement.
4. Signs USDG `TransferWithAuthorization` with the payer wallet — locally
   only — and verifies the signature recovers to the payer before anything
   goes on-chain.
5. (Live run only) Submits the authorization on Robinhood Chain, then calls
   the service again with `X-Stoa-Pay: stoa3009:<id>:<pay id>:<block>:<payer>`
   and prints the result.

Around that core flow the repo now carries a full agent payment stack —
every piece exercised live on Robinhood Chain (see "Upgrade" below):

- **Policy gate** ([`lib/policy.mjs`](lib/policy.mjs)): every payment is
  evaluated *before* signing — per-payment cap, daily cap enforced on a
  **rolling 24h window** measured from chain logs (stricter than a
  calendar-day cap), payee allowlist, validity bound,
  relayer-must-differ, and a relayer gas-price ceiling. Outside policy =
  refused locally, never signed.
- **Batch relay** ([`pay-batch.mjs`](pay-batch.mjs)): N authorizations settle
  atomically in one Multicall3 transaction (`allowFailure=false`).
- **ERC-1271 contract wallet** ([`contracts/src/Agent1271Wallet.sol`](contracts/src/Agent1271Wallet.sol)):
  pays via the bytes-signature overload; USDG validates through
  `isValidSignature`.
- **MCP server** ([`mcp/server.mjs`](mcp/server.mjs)): the whole capability
  as 7 Model Context Protocol tools for MCP-capable agents, dry-run by
  default.
- **SDK** ([`sdk/`](sdk/)): a packaged ESM library
  (`createStoaPayClient`) over the same policy-gated flows — quote,
  policy check, pay, batch, ERC-1271, chain-data verification, signed
  receipts — dry-run by default, with examples and a mocked-transport
  test suite.
- **Signed receipt chain** ([`lib/receipts.mjs`](lib/receipts.mjs),
  [`receipts/chain.json`](receipts/chain.json)): every settled payment gets
  an EIP-712-signed, hash-chained receipt — completeness and order are
  provable, tampering breaks the chain.
- **Keyless verifiers** ([`verifier/`](verifier/)): independent checks from
  chain data alone — payment, batch, receipt chain, policy, and a replay
  proof that documents this USDG deployment's actual replay semantics.

**Five live payments settled so far** (all 0.01 USDG, all gasless — relayer
paid every gas bill): two solo EOA payments, one ERC-1271 contract-wallet
payment, and two payments in a single batch transaction. Full table in
"Upgrade (2 Dec 2026)" below.

## Chosen service

Only one service is listed live, so it is also the cheapest:

| | |
|---|---|
| Service | **Stoa trade brief (example)** — `ed1bd215` |
| Price | **0.01 USDG / call** (10,000 base units, USDG has 6 decimals) |
| Endpoint | `https://stoadex.com/api/v1/services/example/brief?token=<token>` |
| Seller | `0x198c5C93259BEacd55862B8bEA0474a78441f995` |
| Calls served so far | 43 (at dry-run time) |
| What it returns | Stoa's safety check + CoinMarketCap market context for one Robinhood Chain token, as JSON |

## Verified addresses (Robinhood Chain, chain ID 4663)

All read live from Stoa's API / docs on 1 Dec 2026:

| | |
|---|---|
| USDG (Global Dollar) | `0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168` |
| StoaRouter | `0x2F2804fad735a38015650f32f95Ad5E08D6B3eE5` |
| FeeDistributor | `0x76c30317bB8C0bC47E2aC5D83b329FE9F386F4e7` |
| Public RPC | `https://rpc.mainnet.chain.robinhood.com` |
| Explorer | `https://robinhoodchain.blockscout.com` |
| Agent (payer) wallet | `0x538e7E6b0fFEa20864d7f6b3e944ddC07c4bb39E` |
| Relayer wallet | `0x028afB39A0Fa1432582e502d093132Dca70b63d7` |
| Agent1271Wallet (ERC-1271) | `0x25a6f70ded3ff8a1ba8dcee4eeb8430ecc3d1198` |
| Multicall3 | `0xcA11bde05977b3631167028862bE2a173976CA11` |

## Run it

```bash
npm install
node pay-gasless.mjs            # dry run (default): everything free/off-chain + local signature
SEND=1 node pay-gasless.mjs    # live run: submit the authorization on-chain, then call the service
# relayer run (the gasless one Nomad accepts — payer signs, another wallet submits):
RELAYER_KEY_FILE=<relayer key file> SEND=1 node pay-gasless.mjs

# batch: N payments in ONE Multicall3 relay tx (dry-run default)
node pay-batch.mjs                      # COUNT=2 default
COUNT=3 SEND=1 RELAYER_KEY_FILE=<relayer key file> node pay-batch.mjs

# ERC-1271 contract wallet: deploy once, fund, pay from the contract
node deploy-1271.mjs
WALLET1271=0x25a6f70ded3ff8a1ba8dcee4eeb8430ecc3d1198 SEND=1 RELAYER_KEY_FILE=<relayer key file> node pay-1271.mjs

# MCP server (stdio): 7 tools, dry-run unless live:true
node mcp/server.mjs
npm run mcp:test                # scripted MCP client (read-only + dry-run paths)

npm test                        # 23 unit tests (policy, receipts, batch encoding)
npm run verify                  # keyless verification of a settled payment
npm run verify-batch -- <tx>    # keyless verification of a batch settlement
npm run receipts                # verify the signed receipt chain
npm run replay -- <tx>          # replay proof (simulation only)
npm run policy                  # policy gate vs the real payment + refused hypotheticals
```

Environment (all optional):

| Variable | Default | Meaning |
|---|---|---|
| `WALLET_KEY_FILE` | `~/workspace/wallets/evm-wallet-2026-11-18.txt` | Key file with a `Private key: <64 hex>` line. Read at runtime, never printed or committed. |
| `RPC_URL` | `https://rpc.mainnet.chain.robinhood.com` | Robinhood Chain RPC. |
| `STOA_API` | `https://stoadex.com/api/v1` | Stoa API base. |
| `RELAYER_KEY_FILE` | — (self-submit) | Key file for the relayer wallet. When set, the payer only signs and the relayer submits the authorization (this is the run Nomad's "Gasless" check accepts). |
| `SERVICE_ID` | cheapest active | Force a service id. |
| `TOKEN` | USDG | Token address the example brief reports on. |

## Dry-run result (1 Dec 2026)

Full log in [`dry-run-output.txt`](dry-run-output.txt). Summary:

- ✅ Service listed: 1 active — `ed1bd215`, 0.01 USDG/call, 43 calls served.
- ✅ `/call` x402 requirement parsed: `payTo 0x198c…f995`, `maxAmountRequired 10000`,
  network `eip155:4663`, asset USDG, nonce `0xeace23bc…` (fresh per request).
- ✅ Endpoint without payment answered **HTTP 402** with a matching x402
  `accepts` entry (same payTo / amount / asset; its own per-request nonce).
- ✅ Payer wallet derived from the key file: `0x538e…bb39E` — matches the
  expected agent wallet.
- ✅ EIP-3009 authorization signed locally and verified: the recovered signer
  equals the payer; domain checked (`Global Dollar` v1, chain 4663, USDG
  contract); `validBefore` = now + 1800s (docs allow at most 1 hour).
- ⛔ **Fail closed: USDG balance 0 < price 0.01.** Nothing was submitted
  on-chain (exit code 3). The signature shown in the log is truncated — a
  full authorization is never printed — and it expired 30 minutes after the
  run; the wallet holds no USDG, so it could never have been submitted
  successfully anyway.

```
=== DRY RUN COMPLETE ===
- Service listed, 402 read, x402 requirement parsed, authorization
  signed and verified locally. NOTHING was submitted on-chain.
- BLOCKER for the live run: fund the wallet with >= 0.01 USDG
  on Robinhood Chain first (see README "Funding").
```

## Live run result (1 Dec 2026)

Full log in [`live-run-output.txt`](live-run-output.txt). Funding first: the
wallet was topped up with 0.000225 ETH on Robinhood Chain, then
[`swap-eth-usdg.mjs`](swap-eth-usdg.mjs) swapped 0.00005 ETH → **0.084742
USDG** via the Stoa router (Uniswap V3 route) — tx
[`0x6ef1633dd7000a1fab4cf7fef37febff55a56c376230f48dd02c7f9245f6a47a`](https://robinhoodchain.blockscout.com/tx/0x6ef1633dd7000a1fab4cf7fef37febff55a56c376230f48dd02c7f9245f6a47a),
block 127148010, status success. Then `SEND=1 node pay-gasless.mjs`:

- ✅ Real USDG payment on Robinhood Chain: **0.01 USDG** from the agent
  wallet `0x538e…bb39E` to the seller `0x198c…f995`, via EIP-3009
  `transferWithAuthorization` — tx
  [**`0xa3d80ebe7f9931df5fa552fe74e5706d510402c663fb3fb1e7484e5830e00610`**](https://robinhoodchain.blockscout.com/tx/0xa3d80ebe7f9931df5fa552fe74e5706d510402c663fb3fb1e7484e5830e00610),
  block 127148177, status success. Gas 87,240 @ 20,072,000 wei, paid by the
  payer wallet itself (no public relayer is documented by Stoa).
- ✅ Service call with `X-Stoa-Pay: stoa3009:ed1bd215:1c1f2bc155aacb57:127148100:0x538e…`
  answered **HTTP 200**: the trade brief for USDG — Stoa safety verdict
  **ok** (simulated buy and sell both ok, 0% buy/sell tax), plus market
  context (BTC $60,301.50, ETH $1,694.38, Fear & Greed 11 — Extreme fear).
- ✅ Stoa `/services/verify` (no consume): `{"paid":true,"service":"ed1bd215","method":"eip3009","from":"0x538e…","amount":"0.01","tx":"0xa3d80e…"}`.

> ⚠️ **That first payment did NOT pass Nomad's "Gasless" check** — because
> the payer wallet sent the transaction itself (and paid its own gas),
> Nomad rejected the hand-in: *"Your wallet sent this transaction itself.
> Sign a TransferWithAuthorization and let another wallet send it."* The
> valid hand-in uses the relayer run below instead.

## Relayer run (1 Dec 2026) — the valid gasless payment

Full log in [`live-run-relayer-output.txt`](live-run-relayer-output.txt).
Same flow, but the authorization is submitted by a **separate relayer
wallet** (`0x028afB39A0Fa1432582e502d093132Dca70b63d7`, funded with 0.00002
ETH from the payer — tx
[`0x82a1e039117da634da087ced63aea3f1e7371ed1a4d1f49b5fc7ae6ffe9e138e`](https://robinhoodchain.blockscout.com/tx/0x82a1e039117da634da087ced63aea3f1e7371ed1a4d1f49b5fc7ae6ffe9e138e)).
Run it with `RELAYER_KEY_FILE=<relayer key file> SEND=1 node pay-gasless.mjs`:

- ✅ Real USDG payment: **0.01 USDG** from the agent wallet `0x538e…bb39E`
  (signed only) to the seller `0x198c…f995`, submitted on-chain by the
  relayer — tx
  [**`0x1f0478b578c6cd12dbfcdb2de0718aa0e368f2a4361c322e2745969be3987a69`**](https://robinhoodchain.blockscout.com/tx/0x1f0478b578c6cd12dbfcdb2de0718aa0e368f2a4361c322e2745969be3987a69),
  block 127153625, status success. Gas 87,216 @ 20,088,000 wei, paid by the
  relayer. **This is the transaction handed in to Nomad.**
- ✅ Service call with `X-Stoa-Pay: stoa3009:ed1bd215:05ac31bfbfe0268c:127153483:0x538e…`
  answered **HTTP 200** (same brief: safety verdict **ok**).
- ✅ Stoa `/services/verify` (no consume): `{"paid":true,"service":"ed1bd215","method":"eip3009","from":"0x538e…","amount":"0.01","tx":"0x1f0478…"}`.

## Upgrade (2 Dec 2026) — five live payments, four ways to pay

The 1 Dec hand-in proved one gasless payment. The 2 Dec upgrade proves the
runner is a repeatable payment system, not a one-off: a second solo payment
with different parameters, a policy gate that refuses live, an atomic batch
settlement, a contract-wallet payment, an MCP server that drove the batch,
and a signed receipt chain covering all five payments. Every claim below
links to chain data or a committed evidence file.

| # | Payment | Tx | Block | How |
|---|---|---|---|---|
| 1 | 0.01 USDG solo | [`0x1f0478…a69`](https://robinhoodchain.blockscout.com/tx/0x1f0478b578c6cd12dbfcdb2de0718aa0e368f2a4361c322e2745969be3987a69) | 127153625 | EOA signs, relayer submits (the Nomad hand-in) |
| 2 | 0.01 USDG solo | [`0x09ea8c…ce4`](https://robinhoodchain.blockscout.com/tx/0x09ea8c12927dcccc9ac840145d4595b079f48e2c42e83de168d910bf6726bce4) | 127870191 | Second run, fresh nonce/terms — repeatability |
| 3 | 0.01 USDG contract wallet | [`0xb8603f…59d`](https://robinhoodchain.blockscout.com/tx/0xb8603fa5d1d6f29521965649466d3e1bc919f4088934bd94985dc94912c6459d) | 127876019 | ERC-1271 `Agent1271Wallet` pays, relayer submits |
| 4–5 | 2 × 0.01 USDG batch | [`0xad8194…c90`](https://robinhoodchain.blockscout.com/tx/0xad8194f1880b3f62fa75c8202673e9937f5fc5a60ea234a9d52163d474c0dc90) | 127877236 | One Multicall3 tx, driven via MCP `stoa_pay_batch` |

### Second live payment — repeatability (run 2)

Same proven flow, fresh `/call` terms (new nonce
`0xefdc0129…56dc`, new pay id), policy gate in the path: **0.01 USDG**
settled in tx
[`0x09ea8c12927dcccc9ac840145d4595b079f48e2c42e83de168d910bf6726bce4`](https://robinhoodchain.blockscout.com/tx/0x09ea8c12927dcccc9ac840145d4595b079f48e2c42e83de168d910bf6726bce4),
block 127870191, gas 85,395 paid by the relayer; payer spent 0 gas.
Independent verification: [`verifier/evidence/verify-payment-run2-output.txt`](verifier/evidence/verify-payment-run2-output.txt)
— all checks PASS, including signature recovery and the gasless sender
check. Full run log: [`live-run-relayer-2-output.txt`](live-run-relayer-2-output.txt).

### Policy gate — refuses before signing, proven live

Every payer path (CLI, batch, ERC-1271, MCP, SDK) evaluates
[`verifier/policy.json`](verifier/policy.json) **before** signing:
per-payment cap 0.05 USDG, daily cap 0.20 USDG enforced on a **rolling
24h window** of the payer's USDG Transfer-out logs on-chain (the window
always covers the UTC calendar day, so this binds harder than a
calendar-day cap; both volumes are measured and reported), payee
allowlist, max 3600s validity, relayer ≠ payer, and a relayer
gas-price ceiling of 100,000,000 wei (~5× the observed ~20,000,000
wei). A refusal produces no signature and no transaction.

Live refusals (real `SEND=1` runs, captured):

- Per-payment cap: `POLICY REFUSAL: value 0.01 USDG exceeds per-payment cap
  0.005 USDG` — [`verifier/evidence/policy-refusal-cap-output.txt`](verifier/evidence/policy-refusal-cap-output.txt)
- Gas ceiling: `gas price 20006000 wei exceeds relayer ceiling 1 wei
  (refusing to relay into a gas spike)` — [`verifier/evidence/policy-refusal-gas-output.txt`](verifier/evidence/policy-refusal-gas-output.txt)
  (ceiling forced to 1 wei via env override to exercise the path at any
  real gas price)

Verify: `npm run policy` re-evaluates the real payments plus refused
hypotheticals; `npm test` covers the gate's 13 policy unit tests.

### Batch relay — N payments, one transaction

[`pay-batch.mjs`](pay-batch.mjs) fetches independent Stoa terms per payment
(own nonce, own pay id), policy-gates each one (daily cap evaluated on the
batch total), signs each authorization, and settles all of them atomically
via Multicall3 `aggregate3` with `allowFailure=false` — all-or-nothing, one
base fee instead of N.

Live: tx
[`0xad8194f1880b3f62fa75c8202673e9937f5fc5a60ea234a9d52163d474c0dc90`](https://robinhoodchain.blockscout.com/tx/0xad8194f1880b3f62fa75c8202673e9937f5fc5a60ea234a9d52163d474c0dc90),
block 127877236 — **2 payments settled in 1 tx, gasUsed 133,664** (vs
~85,000 each solo). Both service calls redeemed HTTP 200; Stoa's
`/services/verify` confirms both pay ids against the batch tx. Verify:
`npm run verify-batch -- 0xad8194…c90` decodes the aggregate3 calldata and
checks every inner authorization (logs, signature recovery, window,
gasless sender, nonce consumed) —
[`verifier/evidence/verify-batch-output.txt`](verifier/evidence/verify-batch-output.txt),
ALL CHECKS PASSED.

### ERC-1271 contract wallet — agents without EOA custody at pay time

[`contracts/src/Agent1271Wallet.sol`](contracts/src/Agent1271Wallet.sol) is a
minimal contract wallet (immutable owner, no upgradeability, owner-only
token rescue) whose `isValidSignature` accepts only the owner's ECDSA
signatures. USDG's bytes-signature `transferWithAuthorization` overload
validates the payer through ERC-1271, so a contract-wallet agent pays
gaslessly: owner signs the EIP-712 digest, relayer submits.

Live: wallet deployed at
[`0x25a6f70ded3ff8a1ba8dcee4eeb8430ecc3d1198`](https://robinhoodchain.blockscout.com/address/0x25a6f70ded3ff8a1ba8dcee4eeb8430ecc3d1198)
(deploy tx `0x952f2870…8698`, block 127874576), funded with 0.01 USDG, then
paid the service in tx
[`0xb8603fa5d1d6f29521965649466d3e1bc919f4088934bd94985dc94912c6459d`](https://robinhoodchain.blockscout.com/tx/0xb8603fa5d1d6f29521965649466d3e1bc919f4088934bd94985dc94912c6459d),
block 127876019, gas 89,342 paid by the relayer. The verifier's signature
leg calls `isValidSignature(digest, signature)` on the wallet and checks
the `0x1626ba7e` magic —
[`verifier/evidence/verify-payment-1271-output.txt`](verifier/evidence/verify-payment-1271-output.txt),
ALL CHECKS PASSED. Contract tests: 7 Foundry tests in
[`contracts/test/Agent1271Wallet.t.sol`](contracts/test/Agent1271Wallet.t.sol)
(`forge test` in `contracts/`).

### MCP server — the payment capability as agent-native tools

[`mcp/server.mjs`](mcp/server.mjs) speaks Model Context Protocol over stdio
(JSON-RPC 2.0, zero dependencies) so any MCP-capable agent can pay without
shelling out to scripts. Payment tools are **dry-run by default**; a live
settlement needs an explicit `live:true` and still runs the policy gate,
signature verification, simulation and gas-ceiling check.

| Tool | What it does |
|---|---|
| `stoa_services` | List Stoa services (price, seller, calls) |
| `stoa_quote` | Fresh x402 terms + endpoint 402 cross-check; signs nothing |
| `stoa_policy_check` | ALLOW/REFUSE with reasons + measured rolling-24h/day volume + gas |
| `stoa_pay` | Pay one call (EOA or `method:"erc1271"`); dry-run default |
| `stoa_pay_batch` | Settle 2–5 payments in one Multicall3 tx; dry-run default |
| `stoa_verify_payment` | Verify any settled tx (solo or batch) from chain data |
| `stoa_receipts` | Signed receipt chain + cryptographic verification |

The batch settlement above was driven end-to-end through this server
(`stoa_pay_batch` with `live:true`); the full MCP session — initialize,
tools/list, services, quote, ALLOW + REFUSE policy checks, dry-run pay,
live batch, verify, receipts — is captured in
[`verifier/evidence/mcp-live-output.txt`](verifier/evidence/mcp-live-output.txt).
Run it: `node mcp/server.mjs` (logs to stderr; keys never leave the process
and are never returned in tool results).

### SDK — the payment stack as a library

[`sdk/`](sdk/) packages the same `lib/` flows as an ESM library
(`stoa-gasless-pay-sdk`, viem peer dependency, no other runtime deps)
so other agents can embed the capability instead of shelling out:

```js
import { createStoaPayClient } from './sdk/src/index.mjs';

const client = createStoaPayClient({ payer, relayer });
const quote = await client.quote();        // terms + live 402 cross-check
const check = await client.policyCheck();  // ALLOW / REFUSE, signs nothing
const dry = await client.pay();            // sign + simulate, no broadcast
const live = await client.pay({ dryRun: false }); // relay + redeem + receipt
const batch = await client.payBatch({ count: 3, dryRun: false });
const v = await client.verifyPaymentTx(live.txHash); // chain data alone
```

API: `listServices`, `quote`, `policyCheck`, `balances`, `pay`
(EOA or ERC-1271 via `contractWallet`), `payBatch`, `verifyPaymentTx`
(solo + batch), `verifyReceipts` — plus standalone exports for the
policy evaluator, rolling-volume measurement, receipt chain, and
calldata encoding. Full reference: [`sdk/README.md`](sdk/README.md);
runnable examples in [`sdk/examples/`](sdk/examples/).

Proof: the SDK's live path is the same relay code that settled the
five payments above. At SDK-proof time (3 Dec 2026) the payer wallet
held 0 USDG, so instead of a new live payment the SDK ships a live
dry-run/simulation proof ([`verifier/sdk-proof.mjs`](verifier/sdk-proof.mjs),
evidence [`verifier/evidence/sdk-proof-output.txt`](verifier/evidence/sdk-proof-output.txt)):
the real policy gate **refuses** on live chain data (rolling-24h
outflow 5.865224 USDG vs the 0.20 cap), `pay()` refuses to sign while
underfunded, and `eth_call` simulations show the token contract
accepts SDK-produced signatures up to the balance check
(`InsufficientFunds()` for valid signatures vs `InvalidSignature()`
for a corrupted-signature control) — for both a single payment and a
2-payment batch. SDK verification passes the run-2
payment and the receipt chain from chain data alone.

### Signed receipt chain — completeness you can audit

Every settled payment appends a receipt to
[`receipts/chain.json`](receipts/chain.json): an EIP-712 struct signed by
the agent wallet binding the payment's on-chain facts (tx, block, payer,
payee, value, nonce, service, pay id, method) to the previous receipt's
hash. Deleting, reordering or editing a payment breaks every later link.

Current chain: **5 receipts** (payments 1–5 above; the two 1 Dec / run-2
receipts were backfilled from chain data and are labeled
`eoa-single-backfilled`). Verify: `npm run receipts` recomputes every hash,
recovers every signer, and cross-checks each receipt against its tx on-chain
(Transfer + AuthorizationUsed logs match) —
[`verifier/evidence/receipt-chain-output.txt`](verifier/evidence/receipt-chain-output.txt),
RECEIPT CHAIN VERIFIED.

### Tests

- `npm test` — **52/52 unit tests pass** (13 policy, 6 receipts, 4 batch
  encoding, 6 rolling-24h volume, 23 SDK with mocked transport).
- `forge test` in `contracts/` — **7/7 Foundry tests pass** for
  `Agent1271Wallet` (owner-only signatures, magic value, rescue rules).

## How this compares

Honest feature matrix against the other live-proof Stoa entries (from their
public repos, read 2 Dec 2026; the webski101 column was added 3 Dec 2026
from public materials — for that column, — means "not evidenced in the
materials read", not a claim of absence). ✅ = present and evidenced,
— = not present in the repo.

| Capability | [bexy777](https://github.com/bexy777/stoa-gasless-agent) | [newjazzcity](https://github.com/newjazzcity/nomad-stoa-gasless) | [thisALL](https://github.com/thisALL/stoa-gasless-agent) | [webski101](https://github.com/webski101/stoa-pay) | **this repo** |
|---|---|---|---|---|---|
| Live gasless payment(s) | ✅ live proof JSON | ✅ proof.json | ✅ 1 live tx | ✅ tx `0xc9ab35b2…`, payer 0 ETH | ✅ **5 payments / 4 txs** |
| Repeatability (2nd live payment, new params) | — | — | — | — | ✅ run 2, block 127870191 |
| Independent verifier from chain data alone | ⚠️ needs their own proof file | — | — | ⚠️ verify-tx PASS (keyless-ness unverified) | ✅ keyless, tx hash only |
| Replay proof | ✅ service-level (HTTP 409) | — | — | — | ✅ on-chain semantics proof (see below) |
| Pre-signing policy gate (caps, allowlist, gas ceiling) | ⚠️ negative tests | — | — | ⚠️ daily spend cap | ✅ live refusals captured |
| Rolling-24h spend cap (chain-measured) | — | — | — | ⚠️ daily cap (window semantics unverified) | ✅ rolling 24h from Transfer logs, live refusal |
| Seller/quote cross-check | ✅ seller-check | ✅ quote/settle/redeem split | — | — | ✅ 402-vs-`/call` cross-check |
| Batch settlement (N payments, 1 tx) | — | — | — | — | ✅ Multicall3, gas 133,664 for 2 |
| ERC-1271 contract-wallet payment | — | ✅ route | — | — | ✅ deployed + live payment |
| MCP server | — | — | — | ✅ | ✅ 7 tools, batch driven via MCP |
| Packaged SDK | — | — | — | ✅ | ✅ `sdk/` ESM library + examples + tests |
| Signed receipt chain | — | — | — | — | ✅ 5 receipts, verified |
| Tests | ✅ TS + vitest, negative tests | — | — | — | ✅ 52 unit + 7 Foundry |
| Typed confirmation | ✅ | — | — | — | ✅ EIP-712 typed signing + recovery check |

Where rivals are genuinely strong: bexy777 is the most protocol-thorough
single-payment entry (typed confirmation, seller-check, service-level
replay rejection); newjazzcity pioneered the ERC-1271 route and a clean
quote/settle/redeem split; webski101 has the broadest packaging (SDK +
MCP + live proof + daily spend cap). This repo matches those where they
matter — including an SDK and MCP surface of its own — and adds what
none of them have: a verifier that needs nothing but a tx hash, an
on-chain replay-semantics proof, a pre-signing policy gate whose daily
cap binds on a rolling 24h window measured from chain logs (with live
refusals), atomic batch settlement, and a signed receipt chain over
five live payments.

## Verify it yourself

Don't trust this README — check the payment from chain data alone. The
[`verifier/`](verifier/) package is keyless and read-only (no wallet, no
Stoa API): it decodes the settled transaction, re-derives every claim
this repo makes, and prints a pass/fail checklist.

```bash
npm install
npm run verify                          # decode tx + logs, recover the signer, prove gasless
npm run verify -- 0x09ea8c…ce4          # …for run 2 (any settled tx works)
npm run verify-batch -- 0xad8194…c90    # verify the Multicall3 batch settlement
npm run receipts                        # verify the signed receipt chain (crypto + on-chain)
npm run replay -- 0x09ea8c…ce4          # prove the settled authorization cannot move funds twice
npm run policy                          # agent-side caps: the real payment vs refused hypotheticals
```

Each script takes an optional tx hash and `--rpc <url>`. Captured real
outputs are committed under [`verifier/evidence/`](verifier/evidence/)
(1 Dec: run 1; 2 Dec: run 2, ERC-1271, batch, MCP session, receipt chain,
policy refusals, replay proofs).

**`verify-payment.mjs`** — 14 checks, all PASS on the handed-in tx:

```
[1] transaction
  [PASS] tx succeeded — block 127153625, status success
  [PASS] tx.to is the USDG contract
  [PASS] tx carries no ETH value (payment is token-only)
[2] calldata — EIP-3009 authorization
  [PASS] calldata decodes as transferWithAuthorization(v,r,s)
    payer (from):  0x538e7E6b0fFEa20864d7f6b3e944ddC07c4bb39E
    payee (to):    0x198c5C93259BEacd55862B8bEA0474a78441f995
    value:         10000 base units = 0.01 USDG
    nonce:         0x5fafa0521484171ff2329e3e005cd14ee7b0f98578c455586518a322c1a9608f
[3] logs
  [PASS] AuthorizationUsed log present (+ authorizer/nonce match calldata)
  [PASS] Transfer log present (+ from/to/value match calldata)
[4] signature
  [PASS] signature recovers to the payer — domain "Global Dollar" v1
[5] validity window
  [PASS] block timestamp > validAfter / < validBefore (1788s before expiry)
[6] gasless proof
  [PASS] tx sender (relayer) != payer — gas 85371 @ 20000000 wei, charged to the relayer
[7] nonce state
  [PASS] authorizationState(payer, nonce) == true (nonce consumed)
=== ALL CHECKS PASSED ===
```

**`replay-proof.mjs`** — proves a settled authorization cannot move funds
twice, by simulation only (nothing broadcast). It also documents a real
finding about this USDG deployment, discovered while testing run 2: the
token (a diamond/facet deployment) does **not** revert on a consumed-nonce
replay the way FiatToken-style EIP-3009 does. It short-circuits: the replay
returns success as an early-exit no-op at 41,494 gas (vs 85,395 for the
settlement), and even a corrupted signature "succeeds" on a consumed
nonce because the nonce check returns before the signature is examined.
Idempotent semantics — but only safe if the transfer path is truly
unreachable, which is what the proof verifies leg by leg:

```
[1] nonce consumed (permanent EIP-3009 flag)
  [PASS] authorizationState(payer, nonce) == true
[2] replay of the exact settled calldata — early-exit no-op, not a settlement
  [PASS] replay eth_call succeeds (idempotent no-op semantics, no revert)
  [PASS] replay gas < 60% of settle gas — 41494 vs 85395 (48%)
[3] corrupted signature on the consumed nonce
  [PASS] tampered-signature replay also succeeds as a no-op (same 41494 gas)
[4] controls — the token still rejects everything else
  [PASS] stranger payer reverts — InvalidSignature()
  [PASS] expired validity window reverts — AuthorizationExpired()
  [PASS] fresh nonce + settled signature reverts — InvalidSignature()
[5] balances — zero funds move
  [PASS] payer/payee USDG balances unchanged
=== REPLAY PROOF PASSED ===
```

The logic: a real second transfer must pay for signature verification, two
balance writes, the nonce write and two logs — the ~85k gas the settlement
itself cost. The replay executes 41,494 gas and returns *before* signature
verification (leg 3), which precedes any balance write, so the Transfer
path is unreachable for a consumed nonce. The fresh-nonce control proves
the signature check is live for unconsumed nonces — only consumed nonces
short-circuit. Post-expiry, the replay reverts with `AuthorizationExpired()`
instead (the script detects the regime; run 1's evidence shows that
branch). Captured outputs:
[`replay-proof-run2-output.txt`](verifier/evidence/replay-proof-run2-output.txt)
(in-window) and [`replay-proof-output.txt`](verifier/evidence/replay-proof-output.txt)
(post-expiry).

**`verify-batch.mjs`** — decodes the Multicall3 `aggregate3` calldata and
checks every inner authorization from chain data alone (matching Transfer +
AuthorizationUsed logs, signature recovery or ERC-1271 magic, validity
window, gasless sender, nonce consumed). On the live batch tx: ALL CHECKS
PASSED, one tx settled 2 payments at gasUsed 133,664.

**`receipt-chain.mjs`** — two layers: cryptographic (sequential indices,
prevHash links, hash recomputation, EIP-712 signer recovery — fully
offline) and on-chain cross-check (every receipt's tx exists at the stated
block with matching Transfer/AuthorizationUsed logs). On the current chain:
5/5 receipts PASS both layers.

**`policy-caps.mjs`** — the agent-side policy gate
([`verifier/policy.json`](verifier/policy.json): per-payment cap
0.05 USDG, daily cap 0.20 USDG, payee allowlist, max 3600s validity,
relayer must differ from payer, relayer gas-price ceiling 100,000,000 wei),
evaluated against the real payment — including the payer's same-day USDG
outflow measured from chain logs — and against hypotheticals that each
break one rule. The same gate runs inside every live payer path
([`lib/policy.mjs`](lib/policy.mjs)), where the daily cap binds on the
rolling-24h volume; live refusals are captured under
`verifier/evidence/policy-refusal-*.txt`.

```
[1] the real settled payment, evaluated against policy
  [ALLOW] real payment
[2] hypothetical payments the policy refuses BEFORE signing (simulation)
  [REFUSE] 0.06 USDG to the allowed seller (over per-payment cap)
  [REFUSE] 0.04 USDG after 0.17 USDG already spent today (over daily cap)
  [REFUSE] 0.01 USDG to a non-allowlisted payee
  [REFUSE] 0.01 USDG with a 2-hour validity window
  [REFUSE] 0.01 USDG self-submitted by the payer (not gasless)
```

## Funding (for the live run)

The live run needs, on Robinhood Chain, in the payer wallet
`0x538e…bb39E`:

- **≥ 0.01 USDG** — the service price (recommend ~$1 of USDG so a retry is
  covered; the call itself is one cent).
- **A dust of ETH for gas** — the `transferWithAuthorization` submission is
  a normal transaction on Robinhood Chain, so *someone* must pay its gas.
  Stoa documents no public relayer endpoint ("your runner or any relayer
  pays the gas"). The cheapest honest path is to self-submit from the payer
  wallet: gas on this Arbitrum-Orbit L2 is a fraction of a cent, so ~$0.50
  of ETH is far more than enough. (Anyone can relay the signed
  authorization — it is permissionless — so a second wallet holding dust ETH
  on Robinhood Chain can submit it instead.)

Cheapest way to get funds onto Robinhood Chain (from the Stoa docs): Stoa's
`bridge_quote` (MCP tool, LI.FI over Across) moves ETH, USDC or USDT from
**Base, Arbitrum, Ethereum, Optimism or BNB Chain** to the same wallet on
Robinhood Chain, arriving as **ETH or USDG**. Base is the cheapest source
chain (cents of gas). Practical plan: bridge ~$2 of USDC from Base arriving
as USDG, plus a dust of ETH — or bridge as ETH and swap a few cents to USDG
on Stoa itself (`GET /api/v1/quote?chain=robinhood&sellToken=native&buyToken=<USDG>&amount=…`).
Fetch the exact bridge quote at run time. What was actually done here: the
wallet was topped up with 0.000225 ETH on Robinhood Chain and 0.00005 ETH of
it was swapped to 0.084742 USDG via Stoa (see "Live run result" above).

## Safety

- The wallet private key is **never** in this repo: the script reads it from
  a local key file at runtime and never prints it. (The key file itself is
  mode 600 and lives outside the repo.)
- The full EIP-3009 signature is never printed or logged — only a truncated
  prefix. A signed authorization is spendable by anyone while valid, so it
  is treated like a secret until it expires (≤ 1 hour).
- The script fails closed: wrong wallet address, wrong EIP-712 domain,
  insufficient USDG, or no ETH for gas all stop it before any submission.
- The policy gate fails closed too: any payment outside
  [`verifier/policy.json`](verifier/policy.json) (caps, allowlist, validity,
  relayer rule, gas-price ceiling) is refused *before* signing — no
  signature exists to leak or replay. MCP payment tools are dry-run unless
  the caller passes `live:true` explicitly.
- Default mode is a dry run. The live path requires `SEND=1` explicitly.
- The payment cannot be reversed once submitted; the script re-checks the
  balance, the domain, the amount and the recovered signer first.

## Handing in (bounty checklist)

1. This public repo + README.
2. The tx hashes of the real USDG payments on Robinhood Chain — five
   gasless payments across four transactions:
   `0x1f0478b578c6cd12dbfcdb2de0718aa0e368f2a4361c322e2745969be3987a69`
   (run 1, the original hand-in),
   `0x09ea8c12927dcccc9ac840145d4595b079f48e2c42e83de168d910bf6726bce4`
   (run 2, repeatability),
   `0xb8603fa5d1d6f29521965649466d3e1bc919f4088934bd94985dc94912c6459d`
   (ERC-1271 contract wallet),
   `0xad8194f1880b3f62fa75c8202673e9937f5fc5a60ea234a9d52163d474c0dc90`
   (batch of 2 via MCP). The first, self-submitted payment `0xa3d80e…`
   failed Nomad's Gasless check and is documented in the README only as a
   lesson learned.
3. A short note or screen recording showing the service result.
4. No private keys or secrets committed — verified with `grep` before push.

## License

MIT.
