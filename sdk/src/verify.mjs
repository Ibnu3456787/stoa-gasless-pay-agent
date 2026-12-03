/**
 * sdk/src/verify.mjs — chain-data verification for settled Stoa payments.
 *
 * verifyPaymentTx() independently re-derives every claim about a settled
 * payment from chain data alone (no Stoa API, no trust in payer logs):
 * tx success, calldata decode (direct USDG call or Multicall3 batch),
 * AuthorizationUsed + Transfer log matching, EIP-712 signature validity
 * (EOA recovery or ERC-1271 isValidSignature), validity window, gasless
 * proof (sender != payer), and nonce consumption. It is the structured
 * (non-printing) counterpart of verifier/verify-payment.mjs, extended to
 * batch transactions.
 *
 * verifyReceiptsOnChain() cross-checks each signed receipt in a receipt
 * chain against its transaction's logs.
 *
 * Both return { ok, checks: [{ label, ok, detail }], ... } and never
 * throw for a failed check — only for unreadable chain data.
 */

import {
  parseAbi,
  decodeFunctionData,
  decodeEventLog,
  recoverTypedDataAddress,
  hashTypedData,
  formatUnits,
} from 'viem';
import { USDG, MULTICALL3, CHAIN_ID, usdgAbi, multicall3Abi, TRANSFER_TYPES } from '../../lib/stoa.mjs';

const eventAbi = parseAbi([
  'event Transfer(address indexed from, address indexed to, uint256 value)',
  'event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)',
]);
const erc1271Abi = parseAbi(['function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)']);

const eq = (a, b) => a?.toLowerCase() === b?.toLowerCase();

function decodeUsdgLogs(receipt) {
  const transfers = [];
  const authUseds = [];
  for (const log of receipt.logs) {
    if (!eq(log.address, USDG)) continue;
    try {
      const d = decodeEventLog({ abi: eventAbi, data: log.data, topics: log.topics });
      if (d.eventName === 'Transfer') transfers.push(d.args);
      if (d.eventName === 'AuthorizationUsed') authUseds.push(d.args);
    } catch { /* not one of our events */ }
  }
  return { transfers, authUseds };
}

/**
 * Verify one settled payment transaction (solo USDG call or Multicall3
 * batch of transferWithAuthorization calls).
 */
export async function verifyPaymentTx(client, txHash) {
  const checks = [];
  const push = (label, ok, detail = '') => checks.push({ label, ok, detail });
  const payments = [];

  const [tx, receipt] = await Promise.all([
    client.getTransaction({ hash: txHash }),
    client.getTransactionReceipt({ hash: txHash }),
  ]);
  const block = await client.getBlock({ blockNumber: receipt.blockNumber });
  const decimals = await client.readContract({ address: USDG, abi: usdgAbi, functionName: 'decimals' });
  const tokenName = await client.readContract({ address: USDG, abi: usdgAbi, functionName: 'name' });
  // USDG's version() reverts on this deployment; the EIP-712 version is
  // discovered by recovery instead (the matching version is reported).
  let tokenVersion = null;
  try {
    tokenVersion = await client.readContract({ address: USDG, abi: usdgAbi, functionName: 'version' });
  } catch { /* version() not exposed — fall back to candidates below */ }

  push('tx succeeded', receipt.status === 'success', `block ${receipt.blockNumber}, status ${receipt.status}`);
  push('tx carries no ETH value (payment is token-only)', tx.value === 0n, `value ${tx.value} wei`);

  // Collect the authorization calldatas: direct USDG call, or every
  // USDG-targeted inner call of a Multicall3 aggregate3 batch.
  let calldatas = [];
  if (eq(tx.to, USDG)) {
    push('tx.to is the USDG contract', true, `to ${tx.to}`);
    calldatas = [tx.input];
  } else if (eq(tx.to, MULTICALL3)) {
    push('tx.to is Multicall3 (batch settlement)', true, `to ${tx.to}`);
    try {
      const decoded = decodeFunctionData({ abi: multicall3Abi, data: tx.input });
      const calls = decoded.args[0];
      push('batch is all-or-nothing (allowFailure=false for every call)',
        calls.every((c) => c.allowFailure === false), `${calls.length} inner calls`);
      calldatas = calls.filter((c) => eq(c.target, USDG)).map((c) => c.callData);
      push('every inner call targets USDG', calldatas.length === calls.length, `${calldatas.length}/${calls.length}`);
    } catch (e) {
      push('calldata decodes as Multicall3 aggregate3', false, e.message.slice(0, 200));
    }
  } else {
    push('tx.to is the USDG contract or Multicall3', false, `to ${tx.to}`);
  }

  const { transfers, authUseds } = decodeUsdgLogs(receipt);

  for (const [i, data] of calldatas.entries()) {
    const tag = calldatas.length > 1 ? `payment ${i}: ` : '';
    let args;
    try {
      const decoded = decodeFunctionData({ abi: usdgAbi, data });
      if (decoded.functionName !== 'transferWithAuthorization') throw new Error(`unexpected function ${decoded.functionName}`);
      args = decoded.args;
      push(`${tag}calldata decodes as transferWithAuthorization`, true,
        `${args.length === 7 ? 'bytes-signature (ERC-1271) overload' : 'v/r/s overload'}`);
    } catch (e) {
      push(`${tag}calldata decodes as transferWithAuthorization`, false, e.message.slice(0, 200));
      continue;
    }
    const isBytesOverload = args.length === 7;
    const [from, to, value, validAfter, validBefore, nonce] = args;
    payments.push({
      index: i,
      kind: isBytesOverload ? 'erc1271' : 'eoa',
      payer: from,
      payee: to,
      value,
      valueUsdg: formatUnits(value, decimals),
      validAfter,
      validBefore,
      nonce,
    });

    const authUsed = authUseds.find((a) => eq(a.authorizer, from) && eq(a.nonce, nonce));
    push(`${tag}AuthorizationUsed log matches (authorizer, nonce)`, !!authUsed,
      authUsed ? `authorizer ${authUsed.authorizer}` : 'no matching log');
    const transfer = transfers.find((t) => eq(t.from, from) && eq(t.to, to) && t.value === value);
    push(`${tag}Transfer log matches (from, to, value)`, !!transfer,
      transfer ? `${transfer.value} base units` : 'no matching log');

    const message = { from, to, value, validAfter, validBefore, nonce };
    if (isBytesOverload) {
      const digest = hashTypedData({
        domain: { name: tokenName, version: tokenVersion ?? '1', chainId: CHAIN_ID, verifyingContract: USDG },
        types: TRANSFER_TYPES, primaryType: 'TransferWithAuthorization', message,
      });
      const magic = await client.readContract({
        address: from, abi: erc1271Abi, functionName: 'isValidSignature', args: [digest, args[6]],
      });
      push(`${tag}ERC-1271 isValidSignature(digest, signature) == 0x1626ba7e`, magic === '0x1626ba7e',
        `payer contract ${from} returned ${magic}`);
    } else {
      const [, , , , , , v, r, s] = args;
      const signature = `0x${r.slice(2)}${s.slice(2)}${v.toString(16).padStart(2, '0')}`;
      let recovered = null;
      let usedVersion = null;
      for (const version of [tokenVersion, '1', '2'].filter(Boolean)) {
        try {
          const rec = await recoverTypedDataAddress({
            domain: { name: tokenName, version, chainId: CHAIN_ID, verifyingContract: USDG },
            types: TRANSFER_TYPES, primaryType: 'TransferWithAuthorization', message, signature,
          });
          if (eq(rec, from)) { recovered = rec; usedVersion = version; break; }
          recovered ??= rec;
        } catch { /* try next version */ }
      }
      push(`${tag}signature recovers to the payer`, eq(recovered, from),
        `domain "${tokenName}" v${usedVersion ?? tokenVersion}, recovered ${recovered}`);
    }

    push(`${tag}block timestamp inside (validAfter, validBefore)`,
      block.timestamp > validAfter && block.timestamp < validBefore,
      `block ${block.timestamp}, window (${validAfter}, ${validBefore})`);
    push(`${tag}gasless: tx sender (relayer) != payer`, !eq(tx.from, from),
      `sender ${tx.from}, payer ${from}`);
    const used = await client.readContract({
      address: USDG, abi: usdgAbi, functionName: 'authorizationState', args: [from, nonce],
    });
    push(`${tag}authorizationState(payer, nonce) == true (nonce consumed)`, used === true);
  }

  return {
    ok: checks.every((c) => c.ok),
    checks,
    payments,
    tx: {
      hash: txHash,
      blockNumber: receipt.blockNumber,
      blockTimestamp: block.timestamp,
      from: tx.from,
      to: tx.to,
      gasUsed: receipt.gasUsed,
      effectiveGasPrice: receipt.effectiveGasPrice,
    },
  };
}

/**
 * Cross-check every receipt in a chain against chain data: the tx exists
 * and succeeded, and its Transfer + AuthorizationUsed logs match the
 * receipt's payer/payee/value/nonce. (Cryptographic chain verification —
 * hashes, links, signatures — is verifyChainCrypto in lib/receipts.mjs.)
 */
export async function verifyReceiptsOnChain(client, chain) {
  const checks = [];
  const push = (label, ok, detail = '') => checks.push({ label, ok, detail });
  for (const r of chain.receipts) {
    let receipt;
    try {
      receipt = await client.getTransactionReceipt({ hash: r.txHash });
    } catch (e) {
      push(`receipt ${r.index}: tx ${r.txHash} readable`, false, e.message.slice(0, 160));
      continue;
    }
    push(`receipt ${r.index}: tx succeeded`, receipt.status === 'success', `block ${receipt.blockNumber}`);
    push(`receipt ${r.index}: block matches`, String(receipt.blockNumber) === String(r.blockNumber),
      `chain ${receipt.blockNumber}, receipt ${r.blockNumber}`);
    const { transfers, authUseds } = decodeUsdgLogs(receipt);
    const transfer = transfers.find((t) => eq(t.from, r.payer) && eq(t.to, r.payee) && t.value === BigInt(r.valueBaseUnits));
    push(`receipt ${r.index}: Transfer log matches payer/payee/value`, !!transfer);
    const authUsed = authUseds.find((a) => eq(a.authorizer, r.payer) && eq(a.nonce, r.nonce));
    push(`receipt ${r.index}: AuthorizationUsed log matches nonce`, !!authUsed);
  }
  return { ok: checks.every((c) => c.ok), checks };
}
