# Upgrade log

## 2026-12-03 — SDK packaging + rolling-24h spend cap

Trigger: rival watch found webski101/stoa-pay live with a packaged SDK,
MCP server, and a daily spend cap. This repo already had the MCP
server, batch relay, ERC-1271 path, receipt chain, and policy gate;
the remaining gaps were a packaged SDK and cap-window strength.

### Rolling-24h spend cap (lib/policy.mjs)

- The daily cap previously bound on UTC calendar-day volume, which
  allows up to 2× the cap across a midnight boundary. It now binds on
  a **rolling 24h window** measured from chain `Transfer`-out logs
  (`measureVolumes` returns both volumes from one scan; the rolling
  window always covers the calendar day, so enforcement is strictly
  stronger). All existing refusal behavior is preserved; batch items
  still accumulate into the enforced volume.
- Enforced in every payer path: `policyGate` (lib/stoa.mjs, used by
  CLI/batch/ERC-1271/MCP/SDK), `pay-gasless.mjs`, and the MCP
  `stoa_policy_check` tool (now reports both volumes).
- Tests: `tests/rolling-volume.test.mjs` (6 tests, synthetic chain) —
  volume split, topic-leak guard, wrapper compatibility, rolling
  refusal where a calendar cap would allow, boundary allow, aged-out
  allow.

### SDK (sdk/)

- `sdk/` — ESM library `stoa-gasless-pay-sdk` (viem peer dependency,
  no other runtime deps) wrapping `lib/`: `createStoaPayClient` with
  `listServices`, `quote`, `policyCheck`, `balances`, `pay` (EOA +
  ERC-1271, dry-run by default), `payBatch`, `verifyPaymentTx` (solo +
  Multicall3 batch), `verifyReceipts` (crypto + on-chain). Standalone
  exports for the policy evaluator, volume measurement, receipt chain,
  and calldata encoding. `sdk/README.md` (install, quickstart, API
  reference, safety model) and `sdk/examples/` (single payment, batch,
  verify receipt).
- `lib/stoa.mjs` gained backward-compatible config threading for the
  SDK (optional `apiBase` / `rpcUrl` / `sendTransaction` parameters;
  defaults unchanged).
- Tests: `tests/sdk.test.mjs` (23 tests, mocked Stoa API + synthetic
  chain + fake sender): quote cross-check, policy ALLOW/REFUSE
  (incl. rolling-cap refusal), dry-run signing + simulation, live
  relay/redeem/receipt flow, PolicyRefusal propagation, ERC-1271 path
  + wrong-magic refusal, batch accumulation + daily-cap refusal,
  `verifyPaymentTx` (solo, tampered, batch), receipt verification.

### Proof

- `npm test`: **52/52 pass** (13 policy, 6 receipts, 4 batch encoding,
  6 rolling volume, 23 SDK). Foundry suite unchanged (7/7).
- Keyless verifiers re-run 3 Dec: verify-payment, verify-batch,
  receipt-chain, replay-proof, policy-caps — all PASS.
- Live payment: **not attempted** — payer USDG balance was 0 (owner
  moved funds out 3 Dec); no top-up performed. Instead
  `verifier/sdk-proof.mjs` ran the SDK against the live Stoa API and
  chain (`verifier/evidence/sdk-proof-output.txt`,
  `verifier/evidence/sdk-proof.json`): live 402 cross-checked quote;
  real policy gate REFUSE measured from chain logs (rolling-24h
  outflow 5.865224 USDG vs the 0.20 cap; UTC-day 5.855224 USDG);
  proof-policy ALLOW with fail-closed underfunded signing refusal;
  `eth_call` simulations showing the token contract accepts
  SDK-produced signatures up to the balance check (`InsufficientFunds()`
  0x356680b7 for valid signatures vs `InvalidSignature()` 0x8baa579f
  for a corrupted-signature control; batch inner calls likewise);
  SDK verification of the run-2 payment and the 5-receipt chain from
  chain data alone. **12/12 assertions passed.** Nothing was
  broadcast.

### Comparison update

README comparison table gained a webski101 column (public materials
read 3 Dec 2026; — = not evidenced there) plus rows for the packaged
SDK and the rolling-24h cap. Net position: SDK/MCP parity with
webski101, rolling-24h cap strictly stronger than a calendar daily
cap, and this repo keeps the keyless verifier, on-chain replay proof,
atomic batch settlement, ERC-1271 live payment, signed receipt chain,
and 5 live payments / 4 txs.
