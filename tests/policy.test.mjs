/**
 * Unit tests for the policy gate (lib/policy.mjs) — pure function, no chain.
 * Run: npm test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluatePolicy } from '../lib/policy.mjs';

const POLICY = {
  allowedPayees: ['0x198c5C93259BEacd55862B8bEA0474a78441f995'],
  perPaymentCapUsdg: '0.05',
  dailyCapUsdg: '0.20',
  maxValiditySeconds: 3600,
  requireRelayerNotPayer: true,
  gasPriceCeilingWei: '100000000',
  token: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168',
};
const PAYER = '0x538e7E6b0fFEa20864d7f6b3e944ddC07c4bb39E';
const SELLER = '0x198c5C93259BEacd55862B8bEA0474a78441f995';
const RELAYER = '0x028afB39A0Fa1432582e502d093132Dca70b63d7';
const NOW = 1796180000n;

function candidate(overrides = {}) {
  return {
    payer: PAYER, payee: SELLER, value: 10000n, validAfter: 0n,
    validBefore: NOW + 1800n, submitter: RELAYER, dayVolumeBefore: 0n,
    now: NOW, gasPriceWei: 20000000n, ...overrides,
  };
}

test('real payment shape is allowed', () => {
  const r = evaluatePolicy(POLICY, candidate());
  assert.equal(r.ok, true, r.reasons.join('; '));
});

test('over per-payment cap refused', () => {
  const r = evaluatePolicy(POLICY, candidate({ value: 60000n }));
  assert.equal(r.ok, false);
  assert.match(r.reasons[0], /per-payment cap/);
});

test('exactly at per-payment cap allowed', () => {
  assert.equal(evaluatePolicy(POLICY, candidate({ value: 50000n })).ok, true);
});

test('over daily cap refused (batch accumulation)', () => {
  const r = evaluatePolicy(POLICY, candidate({ value: 40000n, dayVolumeBefore: 170000n }));
  assert.equal(r.ok, false);
  assert.match(r.reasons[0], /daily cap/);
});

test('daily cap boundary: volume + value == cap allowed', () => {
  assert.equal(evaluatePolicy(POLICY, candidate({ value: 30000n, dayVolumeBefore: 170000n })).ok, true);
});

test('non-allowlisted payee refused', () => {
  const r = evaluatePolicy(POLICY, candidate({ payee: '0x000000000000000000000000000000000000dEaD' }));
  assert.equal(r.ok, false);
  assert.match(r.reasons[0], /allowlist/);
});

test('validity window over max refused', () => {
  const r = evaluatePolicy(POLICY, candidate({ validBefore: NOW + 7200n }));
  assert.equal(r.ok, false);
  assert.match(r.reasons[0], /validity window/);
});

test('future validAfter window measured from validAfter', () => {
  const r = evaluatePolicy(POLICY, candidate({ validAfter: NOW + 7200n, validBefore: NOW + 7200n + 1800n }));
  assert.equal(r.ok, true, r.reasons.join('; '));
});

test('self-submitted (submitter == payer) refused', () => {
  const r = evaluatePolicy(POLICY, candidate({ submitter: PAYER }));
  assert.equal(r.ok, false);
  assert.match(r.reasons[0], /not gasless/);
});

test('gas price over ceiling refused', () => {
  const r = evaluatePolicy(POLICY, candidate({ gasPriceWei: 100000001n }));
  assert.equal(r.ok, false);
  assert.match(r.reasons[0], /gas price .* exceeds relayer ceiling/);
});

test('gas price at ceiling allowed', () => {
  assert.equal(evaluatePolicy(POLICY, candidate({ gasPriceWei: 100000000n })).ok, true);
});

test('multiple violations all reported', () => {
  const r = evaluatePolicy(POLICY, candidate({ value: 60000n, payee: '0x000000000000000000000000000000000000dEaD', gasPriceWei: 999999999n }));
  assert.equal(r.ok, false);
  assert.equal(r.reasons.length, 3);
});

test('payee allowlist is case-insensitive', () => {
  assert.equal(evaluatePolicy(POLICY, candidate({ payee: SELLER.toLowerCase() })).ok, true);
});
