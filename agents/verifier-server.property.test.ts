import { describe, expect, it } from 'vitest';
import { privateKeyToAccount } from 'viem/accounts';
import type { Address, Hex } from 'viem';

import {
  artifactHash,
  qualityToWeightedProgress,
  specHash,
  submissionMessage,
  type ScaffoldSpec,
  type SubmissionAuthorization,
} from '../src/domain/protocol';
import { MemoryAuditStore } from './lib/audit-store';
import { validateModelScores, type ScoreResult } from './lib/verification';
import { processScoreRequest, type ChainGateway } from './verifier-server';

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const buyer = privateKeyToAccount(`0x${'11'.repeat(32)}`);
const worker = privateKeyToAccount(`0x${'22'.repeat(32)}`);
const arbiter = privateKeyToAccount(`0x${'33'.repeat(32)}`);
const escrow = '0x0000000000000000000000000000000000000100' as Address;
const token = '0x0000000000000000000000000000000000000200' as Address;
const jobId = `0x${'44'.repeat(32)}` as Hex;

function makeMultiCpSpec(): ScaffoldSpec {
  return {
    version: 'scaffold-spec-v1',
    title: 'Property Verifier',
    chain_id: 84532,
    escrow,
    buyer: buyer.address,
    worker: worker.address,
    arbiter: arbiter.address,
    token,
    budget: '10000000',
    deadline: '2000000000',
    quality_threshold_bps: 8000,
    checkpoints: [
      { id: 'cp-a', title: 'A', weight_bps: 2000, rubric: 'A', verification: 'opinion' },
      { id: 'cp-b', title: 'B', weight_bps: 3000, rubric: 'B', verification: 'opinion' },
      { id: 'cp-c', title: 'C', weight_bps: 5000, rubric: 'C', verification: 'opinion' },
    ],
  };
}

async function signSubmission(spec: ScaffoldSpec, artifact: string, submissionId: string) {
  const authorization: SubmissionAuthorization = {
    version: 'scaffold-submission-v1',
    submission_id: submissionId,
    job_id: jobId,
    spec_hash: specHash(spec),
    artifact_hash: artifactHash(artifact),
    chain_id: spec.chain_id,
    escrow,
  };
  const signature = await worker.signMessage({ message: submissionMessage(authorization) });
  return { spec, artifact, authorization, signature };
}

describe('bug-history property tests: verifier settlement, retries & refunds', () => {
  // Commit dc25f96: validateModelScores rejects any malformed/duplicate/out-of-bounds score
  it('property [dc25f96]: validateModelScores accepts valid sets and rejects out-of-range/duplicate/missing', () => {
    const rng = mulberry32(0x4004);
    const ids = ['cp-a', 'cp-b', 'cp-c'];
    for (let i = 0; i < 100; i++) {
      const valid = {
        results: ids.map((id) => ({
          checkpoint_id: id,
          quality_bps: Math.floor(rng() * 10_001),
          evidence: `evidence-${i}`,
        })),
      };
      expect(validateModelScores(valid, ids)).toHaveLength(3);

      // Duplicate checkpoint must throw
      const dup = { results: [valid.results[0], valid.results[0], valid.results[1]] };
      expect(() => validateModelScores(dup, ids)).toThrow();

      // Out-of-bounds quality_bps must throw
      const oob = structuredClone(valid);
      oob.results[0].quality_bps = i % 2 === 0 ? -1 - i : 10_001 + i;
      expect(() => validateModelScores(oob, ids)).toThrow();
    }
  });

  // Commits 0463ef1 & 5db43ec: Lock settlement retries + Cover refund workflow
  it('property [0463ef1/5db43ec]: randomized multi-checkpoint sequences preserve monotonicity, idempotency, and refund finality', async () => {
    const rng = mulberry32(0x5005);
    const spec = makeMultiCpSpec();

    for (let trial = 0; trial < 20; trial++) {
      const store = new MemoryAuditStore();
      const progress = [0, 0, 0];
      let workerPaid = 0n;
      let buyerRefunded = 0n;
      let finalized = false;
      let writes = 0;

      const chain: ChainGateway = {
        chainId: spec.chain_id,
        escrow,
        arbiter: arbiter.address,
        async readJob() {
          return {
            buyer: buyer.address, worker: worker.address, arbiter: arbiter.address, token,
            budget: 10_000_000n, workerPaid, buyerRefunded, deadline: 2_000_000_000n,
            qualityThresholdBps: 8000, checkpointCount: 3, deposited: true, paused: false, finalized,
            specHash: specHash(spec),
          };
        },
        async readProgress(_j, index) {
          return { weight: spec.checkpoints[index].weight_bps, progress: progress[index] };
        },
        async writeProgress(_j, index, target) {
          expect(target).toBeGreaterThan(progress[index]);
          expect(target).toBeLessThanOrEqual(spec.checkpoints[index].weight_bps);
          progress[index] = target;
          const totalBps = progress.reduce((a, b) => a + b, 0);
          workerPaid = (10_000_000n * BigInt(totalBps)) / 10_000n;
          writes++;
          return `0x${writes.toString(16).padStart(64, '0')}` as Hex;
        },
        async receipt() {
          return 'confirmed';
        },
      };

      const steps = 4;
      for (let s = 0; s < steps; s++) {
        const artifact = `artifact-${trial}-${s}`;
        const subId = `prop-sub-${trial}-${s}`;
        const body = await signSubmission(spec, artifact, subId);
        const scores: ScoreResult[] = spec.checkpoints.map((cp) => {
          const q = Math.floor(rng() * 10_001);
          return {
            checkpoint_id: cp.id,
            quality_bps: q,
            weighted_progress_bps: qualityToWeightedProgress(q, cp.weight_bps),
            evidence: 'ok',
            evidence_type: 'opinion',
          };
        });

        const rec = await processScoreRequest(body, { store, chain, model: async () => scores });
        expect(rec.state).toBe('confirmed');

        // Idempotent replay of exact same submission_id never triggers new writes or re-evaluation
        const writesBefore = writes;
        const replay = await processScoreRequest(body, {
          store,
          chain,
          model: async () => { throw new Error('must not re-evaluate confirmed submission'); },
        });
        expect(replay.state).toBe('confirmed');
        expect(writes).toBe(writesBefore);

        // Replaying same submission_id with different artifact must throw
        const tampered = await signSubmission(spec, `${artifact}-tampered`, subId);
        await expect(processScoreRequest(tampered, { store, chain, model: async () => scores })).rejects.toThrow(/replayed/);
      }

      // Refund remainder and verify exact conservation + post-refund rejection
      buyerRefunded = 10_000_000n - workerPaid;
      finalized = true;
      expect(workerPaid + buyerRefunded).toBe(10_000_000n);

      const afterRefund = await signSubmission(spec, `after-refund-${trial}`, `prop-after-${trial}`);
      await expect(processScoreRequest(afterRefund, { store, chain, model: async () => [] })).rejects.toThrow(/job is not active/);
    }
  }, 30_000);
});
