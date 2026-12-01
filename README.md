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

## Run it

```bash
npm install
node pay-gasless.mjs            # dry run (default): everything free/off-chain + local signature
SEND=1 node pay-gasless.mjs    # live run: submit the authorization on-chain, then call the service
# relayer run (the gasless one Nomad accepts — payer signs, another wallet submits):
RELAYER_KEY_FILE=<relayer key file> SEND=1 node pay-gasless.mjs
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

## Verify it yourself

Don't trust this README — check the payment from chain data alone. The
[`verifier/`](verifier/) package is keyless and read-only (no wallet, no
Stoa API): it decodes the settled transaction, re-derives every claim
this repo makes, and prints a pass/fail checklist.

```bash
npm install
npm run verify   # decode tx + logs, recover the signer, prove gasless
npm run replay   # prove the settled authorization cannot be replayed
npm run policy   # agent-side caps: the real payment vs refused hypotheticals
```

Each script takes an optional tx hash (default: the handed-in relayer
payment `0x1f0478…a69`) and `--rpc <url>`. Captured real outputs from
1 Dec 2026 are committed under
[`verifier/evidence/`](verifier/evidence/).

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

**`replay-proof.mjs`** — re-submits the exact settled calldata via
`eth_call` (free, nothing broadcast) and shows it is dead:

```
[1] nonce consumed (permanent EIP-3009 flag)
  [PASS] authorizationState(payer, nonce) == true
[2] replay of the exact settled calldata at the latest block
  [PASS] replay reverts — revert: AuthorizationExpired() (selector 0x0f05f5bf)
[3] RPC capability controls …
=== REPLAY PROOF PASSED — the settled authorization is dead ===
```

Leg 3 is deliberately honest about RPC limits: this public RPC has no
archive state and its block-time overrides don't execute (both proven by
controls in the script), so the in-window case rests on the
consumed-nonce flag — set inside the payment tx itself and never reset —
while the post-expiry case is shown by the live revert. The two
rejections overlap with no gap.

**`policy-caps.mjs`** — the agent-side policy gate
([`verifier/policy.json`](verifier/policy.json): per-payment cap
0.05 USDG, daily cap 0.20 USDG, payee allowlist, max 3600s validity,
relayer must differ from payer), evaluated against the real payment —
including the payer's same-day USDG outflow measured from chain logs
(0.01 USDG: the earlier self-submitted attempt) — and against five
hypotheticals that each break one rule:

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
- Default mode is a dry run. The live path requires `SEND=1` explicitly.
- The payment cannot be reversed once submitted; the script re-checks the
  balance, the domain, the amount and the recovered signer first.

## Handing in (bounty checklist)

1. This public repo + README.
2. The tx hash of the real USDG payment on Robinhood Chain — the **relayer**
   run: `0x1f0478b578c6cd12dbfcdb2de0718aa0e368f2a4361c322e2745969be3987a69`
   (the first, self-submitted payment `0xa3d80e…` failed Nomad's Gasless
   check and is documented in the README only as a lesson learned).
3. A short note or screen recording showing the service result.
4. No private keys or secrets committed — verified with `grep` before push.

## License

MIT.
