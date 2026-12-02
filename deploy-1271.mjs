/**
 * deploy-1271.mjs — deploy Agent1271Wallet (owner = agent EOA) and fund it
 * with USDG for one service payment. Reads bytecode from the Foundry build
 * (contracts/out). Simulates deployment via gas estimation first; prints
 * the wallet address and funding tx. The deployer key comes from the key
 * file and is never printed.
 *
 * Usage: node deploy-1271.mjs   (FUND_USDG=0.01 default)
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseAbi, parseUnits, encodeDeployData } from 'viem';
import { publicClient, walletClient, loadPayer, USDG } from './lib/stoa.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const FUND = parseUnits(process.env.FUND_USDG ?? '0.01', 6);

async function main() {
  const artifact = JSON.parse(readFileSync(join(here, 'contracts/out/Agent1271Wallet.sol/Agent1271Wallet.json'), 'utf8'));
  const client = publicClient();
  const owner = loadPayer();
  console.log(`deployer/owner: ${owner.address}`);

  const data = encodeDeployData({ abi: artifact.abi, bytecode: artifact.bytecode.object, args: [owner.address] });
  const gas = await client.estimateGas({ account: owner.address, data });
  const gasPrice = await client.getGasPrice();
  const eth = await client.getBalance({ address: owner.address });
  console.log(`deploy simulation: gas ${gas} @ ${gasPrice} wei = ${gas * gasPrice} wei; deployer ETH ${eth} wei`);
  if (eth < gas * gasPrice) throw new Error('deployer ETH insufficient for deployment — refusing');

  const hash = await walletClient(owner).deployContract({ abi: artifact.abi, bytecode: artifact.bytecode.object, args: [owner.address] });
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success' || !receipt.contractAddress) throw new Error(`deploy failed: ${hash}`);
  const wallet = receipt.contractAddress;
  console.log(`deployed Agent1271Wallet: ${wallet}`);
  console.log(`  deploy tx ${hash}, block ${receipt.blockNumber}, gasUsed ${receipt.gasUsed}`);

  const ownerOnChain = await client.readContract({
    address: wallet, abi: parseAbi(['function owner() view returns (address)']), functionName: 'owner',
  });
  if (ownerOnChain.toLowerCase() !== owner.address.toLowerCase()) throw new Error(`owner mismatch: ${ownerOnChain}`);
  console.log(`  owner() on-chain: ${ownerOnChain} OK`);

  if (FUND > 0n) {
    const fundHash = await walletClient(owner).writeContract({
      address: USDG,
      abi: parseAbi(['function transfer(address to, uint256 value) returns (bool)']),
      functionName: 'transfer',
      args: [wallet, FUND],
    });
    const fundReceipt = await client.waitForTransactionReceipt({ hash: fundHash });
    if (fundReceipt.status !== 'success') throw new Error(`funding tx reverted: ${fundHash}`);
    const bal = await client.readContract({
      address: USDG, abi: parseAbi(['function balanceOf(address) view returns (uint256)']), functionName: 'balanceOf', args: [wallet],
    });
    console.log(`funded ${FUND} base units USDG: tx ${fundHash}; wallet USDG balance ${bal}`);
  }
  console.log(`\nWALLET1271=${wallet}`);
}

main().catch((e) => {
  console.error(`FATAL: ${e.message}`);
  process.exit(1);
});
