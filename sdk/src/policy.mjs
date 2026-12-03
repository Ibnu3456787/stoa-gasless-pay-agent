/**
 * sdk/src/policy.mjs — policy-gate surface of the SDK.
 * Re-exports lib/policy.mjs: policy loading, the pure evaluator, and
 * chain-measured spend volumes (calendar-day + rolling-24h).
 */
export {
  loadPolicy,
  evaluatePolicy,
  measureVolumes,
  measureRollingVolume,
  measureDayVolume,
  transferEventAbi,
  DEFAULT_POLICY_PATH,
} from '../../lib/policy.mjs';
