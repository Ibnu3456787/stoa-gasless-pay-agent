/**
 * Unit tests for rolling-24h volume measurement + cap enforcement
 * (lib/policy.mjs measureVolumes, lib/stoa.mjs policyGate).
 * Uses a synthetic chain: 2s blocks, canned Transfer logs. No network.
 * Run: npm test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { measureVolumes, measureDayVolume, measureRollingVolume } from '../lib/policy.mjs';
import { policyGate } from '../lib/stoa.mjs';

const PAYER = '0x538e7E6b0fFEa20864d7f6b3e944ddC07c4bb39E';
const SELLER = '0x198c5C93259BEacd55862B8bEA0474a78441f995';
const RELAYER = '0x028afB39A0Fa1432582e502d093132Dca70b63d7';
const USDG = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168';
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

const T0 = Date.UTC(2026, 11, 1) / 1000; // 2026-12-01T00:00:00Z
const NOW = Date.UTC(2026, 11, 3, 10, 44) / 1000; // 2026-12-03T10:44:00Z
const blockAt = (ts) => BigInt((ts - T0) / 2);
const LATEST = blockAt(NOW);

function fakeClient(logs) {
  return {
    async getBlock({ blockNumber } = {}) {
      const n = blockNumber ?? LATEST;
      return { number: n, timestamp: BigInt(T0) + n * 2n, baseFeePerGas: 20000000n };
    },
    async getLogs({ fromBlock, toBlock, args }) {
      // Emulate the RPC's server-side indexed-from filtering.
      return logs.filter((l) => l.blockNumber >= fromBlock && l.blockNumber <= toBlock && l.args.from === args.from);
    },
    async readContract({ functionName }) {
      if (functionName === 'decimals') return 6;
      throw new Error(`unexpected readContract ${functionName}`);
    },
    async getGasPrice() { return 20000000n; },
  };
}

const log = (ts, value, { from = PAYER, topic = TRANSFER_TOPIC } = {}) => ({
  blockNumber: blockAt(ts),
  topics: [topic],
  args: { from, to: SELLER, value },
});

// 0.17 USDG spent yesterday 23:30 UTC (inside rolling 24h, outside the
// UTC calendar day), 0.01 today 09:00, 0.05 two days ago 09:00 (outside
// the rolling window), one wrong-topic log that must be ignored, one
// log from another payer that the RPC's from-filter excludes.
const LOGS = [
  log(Date.UTC(2026, 11, 2, 23, 30) / 1000, 170000n),
  log(Date.UTC(2026, 11, 3, 9, 0) / 1000, 10000n),
  log(Date.UTC(2026, 11, 2, 9, 0) / 1000, 50000n),
  log(Date.UTC(2026, 11, 3, 9, 30) / 1000, 999999n, { topic: '0x0000000000000000000000000000000000000000000000000000000000000000' }),
  log(Date.UTC(2026, 11, 3, 9, 15) / 1000, 777n, { from: RELAYER }),
];

test('measureVolumes splits calendar-day and rolling-24h volumes', async () => {
  const v = await measureVolumes(fakeClient(LOGS), USDG, PAYER);
  assert.equal(v.dayVolume, 10000n, 'only today 09:00 counts toward the UTC day');
  assert.equal(v.rollingVolume, 180000n, 'yesterday 23:30 + today count toward rolling 24h');
  assert.equal(v.windowStart, BigInt(NOW - 86400));
  assert.equal(v.dayStart, BigInt(Date.UTC(2026, 11, 3) / 1000));
  assert.ok(v.windowStartBlock < v.dayStartBlock);
});

test('measureDayVolume wrapper still returns the calendar figure', async () => {
  const { volume, note } = await measureDayVolume(fakeClient(LOGS), USDG, PAYER);
  assert.equal(volume, 10000n);
  assert.match(note, /UTC day starting/);
});

test('measureRollingVolume wrapper returns the rolling figure', async () => {
  const { volume } = await measureRollingVolume(fakeClient(LOGS), USDG, PAYER);
  assert.equal(volume, 180000n);
});

const POLICY = {
  allowedPayees: [SELLER],
  perPaymentCapUsdg: '0.05',
  dailyCapUsdg: '0.20',
  maxValiditySeconds: 3600,
  requireRelayerNotPayer: true,
  gasPriceCeilingWei: '100000000',
};

function gateArgs(value) {
  // policyGate evaluates the validity window against wall-clock now, while
  // volume measurement runs on chain time — anchor validBefore to the
  // wall clock so only the cap logic decides these tests.
  const wallNow = BigInt(Math.floor(Date.now() / 1000));
  return {
    payer: PAYER, payee: SELLER, value,
    validAfter: 0n, validBefore: wallNow + 1800n,
    submitter: RELAYER, policy: POLICY,
  };
}

test('policyGate refuses on rolling volume a calendar-day cap would allow', async () => {
  // Calendar view: 0.01 spent today + 0.04 = 0.05 <= 0.20 cap (allow).
  // Rolling view: 0.18 spent in 24h + 0.04 = 0.22 > 0.20 cap (refuse).
  const gate = await policyGate(fakeClient(LOGS), gateArgs(40000n));
  assert.equal(gate.ok, false);
  assert.match(gate.reasons.join('; '), /daily cap/);
  assert.equal(gate.dayVolumeBefore, 10000n);
  assert.equal(gate.rollingVolumeBefore, 180000n);
});

test('policyGate allows when rolling volume + value == cap', async () => {
  const gate = await policyGate(fakeClient(LOGS), gateArgs(20000n));
  assert.equal(gate.ok, true, gate.reasons.join('; '));
});

test('policyGate allows once the old spend ages out of the rolling window', async () => {
  const aged = [
    log(Date.UTC(2026, 11, 2, 9, 0) / 1000, 170000n), // >24h before NOW
    log(Date.UTC(2026, 11, 3, 9, 0) / 1000, 10000n),
  ];
  const gate = await policyGate(fakeClient(aged), gateArgs(40000n));
  assert.equal(gate.ok, true, gate.reasons.join('; '));
  assert.equal(gate.rollingVolumeBefore, 10000n);
});
