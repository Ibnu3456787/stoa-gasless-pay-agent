/**
 * mcp/test-client.mjs — drive the MCP server end-to-end.
 *
 * Spawns mcp/server.mjs, performs the MCP handshake, lists tools, then
 * calls: stoa_services, stoa_quote, stoa_policy_check (one ALLOW + one
 * REFUSE), stoa_pay (dry-run), and — with LIVE=1 — stoa_pay_batch
 * (live:true) which settles real payments through the MCP surface.
 * Finally stoa_verify_payment on the batch tx and stoa_receipts.
 *
 * Usage:
 *   node mcp/test-client.mjs           # dry-run tour (spends nothing)
 *   LIVE=1 node mcp/test-client.mjs    # + live batch settlement via MCP
 * Env: BATCH_COUNT (default 2), BATCH_TOKENS (comma-separated).
 */

import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';

const here = dirname(fileURLToPath(import.meta.url));
const LIVE = process.env.LIVE === '1';
const BATCH_COUNT = Number(process.env.BATCH_COUNT ?? 2);
const BATCH_TOKENS = (process.env.BATCH_TOKENS ?? '').split(',').map((t) => t.trim()).filter(Boolean);

const server = spawn('node', [join(here, 'server.mjs')], { stdio: ['pipe', 'pipe', 'inherit'], env: process.env });
const rl = createInterface({ input: server.stdout });
let nextId = 1;
const pending = new Map();
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id !== undefined && pending.has(msg.id)) {
    pending.get(msg.id)(msg);
    pending.delete(msg.id);
  }
});

function rpc(method, params) {
  const id = nextId++;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}
function notify(method, params) {
  server.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
}
async function callTool(name, args) {
  const res = await rpc('tools/call', { name, arguments: args });
  const text = res.result?.content?.[0]?.text ?? '';
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { isError: res.result?.isError ?? false, parsed };
}
function show(label, value) {
  console.log(`\n=== ${label} ===`);
  console.log(typeof value === 'string' ? value : JSON.stringify(value, null, 2).slice(0, 3000));
}

async function main() {
  const init = await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'stoa-test-client', version: '1.0.0' } });
  show('initialize', init.result);
  notify('notifications/initialized', {});

  const tools = await rpc('tools/list', {});
  show('tools/list', tools.result.tools.map((t) => t.name));

  show('stoa_services', (await callTool('stoa_services', {})).parsed);
  show('stoa_quote', (await callTool('stoa_quote', {})).parsed);
  show('stoa_policy_check ALLOW (0.01 to seller)', (await callTool('stoa_policy_check', { payee: '0x198c5C93259BEacd55862B8bEA0474a78441f995', amountUsdg: '0.01' })).parsed);
  show('stoa_policy_check REFUSE (0.06 over per-payment cap)', (await callTool('stoa_policy_check', { payee: '0x198c5C93259BEacd55862B8bEA0474a78441f995', amountUsdg: '0.06' })).parsed);
  show('stoa_pay dry-run', (await callTool('stoa_pay', {})).parsed);

  if (LIVE) {
    const batch = await callTool('stoa_pay_batch', { count: BATCH_COUNT, briefTokens: BATCH_TOKENS, live: true });
    show('stoa_pay_batch LIVE', batch.parsed);
    if (batch.isError) throw new Error('live batch failed');
    const txHash = batch.parsed.txHash;
    show('stoa_verify_payment (batch tx)', (await callTool('stoa_verify_payment', { txHash })).parsed);
    const receipts = await callTool('stoa_receipts', {});
    show('stoa_receipts', {
      receiptCount: receipts.parsed.receipts.length,
      cryptoOk: receipts.parsed.cryptoVerification.ok,
      receipts: receipts.parsed.receipts.map((r) => ({ index: r.index, txHash: r.txHash, method: r.method, hash: r.hash })),
    });
  } else {
    show('stoa_pay_batch dry-run', (await callTool('stoa_pay_batch', { count: BATCH_COUNT, briefTokens: BATCH_TOKENS })).parsed);
    show('stoa_verify_payment (run 1 tx)', (await callTool('stoa_verify_payment', { txHash: '0x1f0478b578c6cd12dbfcdb2de0718aa0e368f2a4361c322e2745969be3987a69' })).parsed);
  }

  server.stdin.end();
  server.kill();
  console.log('\n=== MCP TEST CLIENT COMPLETE ===');
}

main().catch((e) => {
  console.error(`FATAL: ${e.message}`);
  server.kill();
  process.exit(1);
});
