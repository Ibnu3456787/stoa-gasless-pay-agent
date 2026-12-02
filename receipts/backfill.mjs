/**
 * receipts/backfill.mjs — create receipts for payments settled before the
 * receipt chain existed (run 1: 0x1f0478… relayer payment; run 2:
 * 0x09ea8c… repeatability payment).
 *
 * Every on-chain fact (block, timestamp, payer, payee, value, nonce) is
 * decoded from the transaction calldata + block header at backfill time;
 * only the Stoa pay id comes from the run logs (it is not encoded
 * on-chain — the same limitation bexy777's verifier documents). The
 * receipts are signed now, and say so: method labels carry "-backfilled"
 * and the receipt timestamp is the payment block's timestamp.
 *
 * Usage: node receipts/backfill.mjs
 */

import { decodeFunctionData } from 'viem';
import { publicClient, loadPayer, usdgAbi } from '../lib/stoa.mjs';
import { loadChain, saveChain, appendReceipt } from '../lib/receipts.mjs';

const PAYMENTS = [
  {
    txHash: '0x1f0478b578c6cd12dbfcdb2de0718aa0e368f2a4361c322e2745969be3987a69',
    payId: '05ac31bfbfe0268c', // from live-run-relayer-output.txt
    method: 'eoa-single-backfilled',
  },
  {
    txHash: '0x09ea8c12927dcccc9ac840145d4595b079f48e2c42e83de168d910bf6726bce4',
    payId: '4129db7080055c47', // from live-run-relayer-2-output.txt
    method: 'eoa-single-backfilled',
  },
];

async function main() {
  const client = publicClient();
  const payer = loadPayer();
  const chain = loadChain();
  if (chain.receipts.length > 0) throw new Error('chain already has receipts — backfill only runs on an empty chain');

  for (const p of PAYMENTS) {
    const [tx, receipt] = await Promise.all([
      client.getTransaction({ hash: p.txHash }),
      client.getTransactionReceipt({ hash: p.txHash }),
    ]);
    if (receipt.status !== 'success') throw new Error(`tx ${p.txHash} not successful`);
    const decoded = decodeFunctionData({ abi: usdgAbi, data: tx.input });
    const [from, to, value, , , nonce] = decoded.args;
    const block = await client.getBlock({ blockNumber: receipt.blockNumber });
    const r = await appendReceipt(chain, payer, {
      txHash: p.txHash,
      blockNumber: receipt.blockNumber,
      payer: from,
      payee: to,
      valueBaseUnits: value,
      nonce,
      serviceId: 'ed1bd215',
      payId: p.payId,
      method: p.method,
      timestamp: block.timestamp,
    });
    console.log(`receipt #${r.index}: tx ${p.txHash} block ${receipt.blockNumber} hash ${r.hash}`);
  }
  saveChain(chain);
  console.log(`chain saved with ${chain.receipts.length} receipts`);
}

main().catch((e) => {
  console.error(`FATAL: ${e.message}`);
  process.exit(1);
});
