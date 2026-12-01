/**
 * sign-nomad-link.mjs — one-off: personal_sign the Nomad wallet-link
 * message with the agent wallet. Prints ONLY the signature (never the key).
 * Usage: node sign-nomad-link.mjs "<exact message>"
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { privateKeyToAccount } from 'viem/accounts';

const KEY_FILE = join(homedir(), 'workspace/wallets/evm-wallet-2026-11-18.txt');
const EXPECTED_WALLET = '0x538e7E6b0fFEa20864d7f6b3e944ddC07c4bb39E';

function loadPrivateKey() {
  const raw = readFileSync(KEY_FILE, 'utf8');
  for (const line of raw.split('\n')) {
    const m = line.match(/^\s*private key\s*:\s*(?:0x)?([0-9a-fA-F]{64})\s*$/i);
    if (m) return `0x${m[1]}`;
  }
  throw new Error('no "Private key: <64 hex>" line found in key file');
}

async function main() {
  const message = process.argv[2];
  if (!message) throw new Error('usage: node sign-nomad-link.mjs "<exact message>"');
  const account = privateKeyToAccount(loadPrivateKey());
  if (account.address.toLowerCase() !== EXPECTED_WALLET.toLowerCase()) {
    throw new Error(`key file wallet ${account.address} != expected ${EXPECTED_WALLET}`);
  }
  const signature = await account.signMessage({ message });
  console.log(`signer: ${account.address}`);
  console.log(`message: ${message}`);
  console.log(`signature: ${signature}`);
}

main().catch((e) => { console.error(`FATAL: ${e.message}`); process.exit(1); });
