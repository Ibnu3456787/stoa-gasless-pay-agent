/**
 * swap-eth-usdg.mjs — one-off helper: swap a little ETH -> USDG on
 * Robinhood Chain via the Stoa router quote API, so the agent wallet can
 * pay the Stoa agent service (0.01 USDG/call).
 *
 * NOT part of the bounty entry itself (the entry is pay-gasless.mjs);
 * kept in the repo for transparency. NEVER prints the private key.
 * Usage: node swap-eth-usdg.mjs   (amountIn fixed below, ~0.00005 ETH)
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createPublicClient, createWalletClient, http, parseAbi } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const STOA_API = 'https://stoadex.com/api/v1';
const RPC_URL = 'https://rpc.mainnet.chain.robinhood.com';
const CHAIN_ID = 4663;
const USDG = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168';
const EXPECTED_WALLET = '0x538e7E6b0fFEa20864d7f6b3e944ddC07c4bb39E';
const KEY_FILE = join(homedir(), 'workspace/wallets/evm-wallet-2026-11-18.txt');
const AMOUNT_IN = 50000000000000n; // 0.00005 ETH -> ~0.08 USDG at last quote
const MIN_OUT = 20000n; // require >= 0.02 USDG (2x the service price)

const usdgAbi = parseAbi(['function balanceOf(address) view returns (uint256)']);

function loadPrivateKey() {
  const raw = readFileSync(KEY_FILE, 'utf8');
  for (const line of raw.split('\n')) {
    const m = line.match(/^\s*private key\s*:\s*(?:0x)?([0-9a-fA-F]{64})\s*$/i);
    if (m) return `0x${m[1]}`;
  }
  throw new Error('no "Private key: <64 hex>" line found in key file');
}

async function main() {
  const pk = loadPrivateKey();
  const account = privateKeyToAccount(pk);
  if (account.address.toLowerCase() !== EXPECTED_WALLET.toLowerCase()) {
    throw new Error(`key file wallet ${account.address} != expected ${EXPECTED_WALLET}`);
  }
  const chain = { id: CHAIN_ID, name: 'Robinhood Chain', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC_URL] } } };
  const publicClient = createPublicClient({ chain, transport: http(RPC_URL) });
  const walletClient = createWalletClient({ account, chain, transport: http(RPC_URL) });

  const ethBefore = await publicClient.getBalance({ address: account.address });
  const usdgBefore = await publicClient.readContract({ address: USDG, abi: usdgAbi, functionName: 'balanceOf', args: [account.address] });
  console.log(`wallet: ${account.address}`);
  console.log(`before: ETH ${ethBefore} wei | USDG ${usdgBefore} (= ${Number(usdgBefore) / 1e6})`);
  if (ethBefore < AMOUNT_IN + 100000000000000n) throw new Error('not enough ETH for swap + gas reserve');

  const q = await fetch(
    `${STOA_API}/quote?chain=robinhood&sellToken=native&buyToken=${USDG}` +
    `&amount=${AMOUNT_IN}&slippageBps=100&taker=${account.address}&referrer=${account.address}`
  );
  const quote = await q.json();
  if (!quote?.tx?.data) throw new Error(`quote failed: ${JSON.stringify(quote).slice(0, 300)}`);
  const amountOut = BigInt(quote.amountOut);
  console.log(`quote: ${AMOUNT_IN} wei ETH -> ${amountOut} USDG units (= ${Number(amountOut) / 1e6} USDG), minOut ${quote.minOut}, route ${quote.route?.legs?.[0]?.name}`);
  if (amountOut < MIN_OUT) throw new Error(`amountOut ${amountOut} < minimum ${MIN_OUT} — refusing`);
  if (quote.tx.to.toLowerCase() !== '0x2f2804fad735a38015650f32f95ad5e08d6b3ee5') throw new Error(`unexpected router ${quote.tx.to}`);

  // Simulate first (eth_call, free).
  await publicClient.call({ account, to: quote.tx.to, data: quote.tx.data, value: BigInt(quote.tx.value) });
  console.log('simulation OK — broadcasting swap...');
  const hash = await walletClient.sendTransaction({ to: quote.tx.to, data: quote.tx.data, value: BigInt(quote.tx.value) });
  console.log(`swap tx: ${hash}`);
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  console.log(`mined in block ${receipt.blockNumber}, status ${receipt.status}`);
  if (receipt.status !== 'success') throw new Error(`swap reverted: ${hash}`);
  const usdgAfter = await publicClient.readContract({ address: USDG, abi: usdgAbi, functionName: 'balanceOf', args: [account.address] });
  const ethAfter = await publicClient.getBalance({ address: account.address });
  console.log(`after: ETH ${ethAfter} wei | USDG ${usdgAfter} (= ${Number(usdgAfter) / 1e6})`);
  console.log(`explorer: https://robinhoodchain.blockscout.com/tx/${hash}`);
}

main().catch((e) => { console.error(`FATAL: ${e.message}`); process.exit(1); });
