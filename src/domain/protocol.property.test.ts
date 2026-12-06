import { describe, expect, it } from 'vitest';
import type { Address, Hex } from 'viem';
import {
  MAX_ARTIFACT_BYTES,
  artifactHash,
  canonicalJson,
  qualityToWeightedProgress,
  specHash,
  validateSpec,
  type ScaffoldSpec,
} from './protocol';
import { deriveContract } from '../App';
import { evaluateContract } from './scaffold';

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function randomWeightsPartition(rng: () => number, count: number): number[] {
  // Partition 10_000 into `count` positive integers summing to 10_000.
  const cuts = new Set<number>();
  while (cuts.size < count - 1) cuts.add(randInt(rng, 1, 9_999));
  const sorted = [0, ...[...cuts].sort((a, b) => a - b), 10_000];
  return Array.from({ length: count }, (_, i) => sorted[i + 1] - sorted[i]);
}

const ADDR = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Address;

describe('bug-history property tests: protocol & dashboard totals', () => {
  // Commit dc25f96: Bind verifier payouts — qualityToWeightedProgress bounds & monotonicity
  it('property [dc25f96]: qualityToWeightedProgress is bounded, monotonic, and sums <= 10000', () => {
    const rng = mulberry32(0x1001);
    for (let trial = 0; trial < 200; trial++) {
      const count = randInt(rng, 1, 16);
      const weights = randomWeightsPartition(rng, count);
      let totalWeighted = 0;
      for (const w of weights) {
        const q1 = randInt(rng, 0, 10_000);
        const q2 = randInt(rng, q1, 10_000);
        const p1 = qualityToWeightedProgress(q1, w);
        const p2 = qualityToWeightedProgress(q2, w);
        expect(p1).toBeGreaterThanOrEqual(0);
        expect(p1).toBeLessThanOrEqual(p2);
        expect(p2).toBeLessThanOrEqual(w);
        expect(qualityToWeightedProgress(0, w)).toBe(0);
        expect(qualityToWeightedProgress(10_000, w)).toBe(w);
        totalWeighted += p2;
      }
      expect(totalWeighted).toBeLessThanOrEqual(10_000);
    }
  });

  // Commit dc25f96: canonicalJson key-order invariance & specHash tamper detection
  it('property [dc25f96]: canonicalJson is permutation-invariant and specHash detects any mutation', () => {
    const rng = mulberry32(0x2002);
    for (let trial = 0; trial < 100; trial++) {
      const keys = ['z', 'a', 'm', 'b', 'k', 'c'];
      const shuffled = [...keys].sort(() => rng() - 0.5);
      const obj1: Record<string, unknown> = {};
      const obj2: Record<string, unknown> = {};
      for (const k of keys) obj1[k] = { y: trial, x: k };
      for (const k of shuffled) obj2[k] = { x: k, y: trial };
      expect(canonicalJson(obj1)).toBe(canonicalJson(obj2));

      const count = randInt(rng, 1, 8);
      const weights = randomWeightsPartition(rng, count);
      const spec: ScaffoldSpec = {
        version: 'scaffold-spec-v1',
        title: `Job ${trial}`,
        chain_id: 84532,
        escrow: ADDR(1),
        buyer: ADDR(2),
        worker: ADDR(3),
        arbiter: ADDR(4),
        token: ADDR(5),
        budget: String(randInt(rng, 1, 10_000_000)),
        deadline: String(1_800_000_000 + trial),
        quality_threshold_bps: randInt(rng, 0, 10_000),
        checkpoints: weights.map((w, i) => ({
          id: `cp-${i}`,
          title: `Checkpoint ${i}`,
          weight_bps: w,
          rubric: `Rubric ${i}-${trial}`,
          verification: i % 2 === 0 ? 'measured' : 'opinion',
        })),
      };
      const h1 = specHash(spec);
      const mutated = structuredClone(spec);
      mutated.checkpoints[0].rubric += '!';
      expect(specHash(mutated)).not.toBe(h1);
      // validateSpec must not mutate caller input
      const lower = { ...spec, buyer: spec.buyer.toLowerCase() as Address };
      const validated = validateSpec(lower);
      expect(validated.buyer).toBe(spec.buyer);
    }
  });

  // Commit dc25f96: artifactHash size boundary
  it('property [dc25f96]: artifactHash enforces MAX_ARTIFACT_BYTES boundary strictly', () => {
    expect(artifactHash('a'.repeat(MAX_ARTIFACT_BYTES))).toMatch(/^0x[0-9a-f]{64}$/);
    expect(() => artifactHash('a'.repeat(MAX_ARTIFACT_BYTES + 1))).toThrow(/exceeds/);
    // Multi-byte UTF-8 character (4 bytes) near boundary
    expect(() => artifactHash('a'.repeat(MAX_ARTIFACT_BYTES - 2) + '🚀')).toThrow(/exceeds/);
  });

  // Commits d54d480 & 1eab9ac: Show escrow balances & Test dashboard totals
  it('property [d54d480/1eab9ac]: deriveContract + evaluateContract conserves on-chain balances and weights', () => {
    const rng = mulberry32(0x3003);
    for (let trial = 0; trial < 150; trial++) {
      const count = randInt(rng, 1, 16);
      const weights = randomWeightsPartition(rng, count);
      const budget = BigInt(randInt(rng, 1, 50_000)) * 1_000_000n;
      const bpsReleasedPerCp = weights.map((w) => randInt(rng, 0, w));
      const totalBps = bpsReleasedPerCp.reduce((a, b) => a + b, 0);
      const workerPaid = (budget * BigInt(totalBps)) / 10_000n;
      const deposited = rng() > 0.1;
      const paused = deposited && rng() > 0.5;
      const finalized = deposited && rng() > 0.5;
      const buyerRefunded = finalized ? budget - workerPaid : 0n;

      const contract = deriveContract({
        jobId: `0x${'11'.repeat(32)}` as Hex,
        buyer: ADDR(1),
        worker: ADDR(2),
        arbiter: ADDR(3),
        budget,
        workerPaid: deposited ? workerPaid : 0n,
        buyerRefunded: deposited ? buyerRefunded : 0n,
        deadline: 2_000_000_000n,
        qualityThresholdBps: 8000,
        checkpointCount: count,
        deposited,
        paused,
        finalized,
        specHash: `0x${'22'.repeat(32)}` as Hex,
        weights,
        bpsReleasedPerCp,
      });

      const settlement = evaluateContract(contract);
      const total = settlement.releasedAmount + settlement.refundableAmount + settlement.lockedAmount;
      expect(Math.abs(total - contract.budget)).toBeLessThan(1e-6);
      expect(settlement.verifiedWeight).toBeGreaterThanOrEqual(0);
      expect(settlement.verifiedWeight).toBeLessThanOrEqual(100);
      expect(contract.checkpoints.map((c) => Math.round(c.weight * 100))).toEqual(weights);

      if (!deposited) expect(settlement.status).toBe('unfunded');
      else if (finalized) expect(settlement.status).toBe(buyerRefunded > 0n ? 'refunded' : 'finalized');
      else if (paused) expect(settlement.status).toBe('paused');
      else expect(settlement.status).toBe('active');
    }
  });
});
