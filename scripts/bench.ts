import { performance } from 'node:perf_hooks';
import { readFileSync } from 'node:fs';
import { privateKeyToAccount } from 'viem/accounts';
import type { Address, Hex } from 'viem';

import {
  artifactHash,
  specHash,
  submissionMessage,
  validateSpec,
  type ScaffoldSpec,
  type SubmissionAuthorization,
} from '../src/domain/protocol.js';
import { evaluateArtifact, type ScoreResult } from '../agents/lib/verification.js';
import { MemoryAuditStore } from '../agents/lib/audit-store.js';
import { processScoreRequest, type ChainGateway } from '../agents/verifier-server.js';

const buyer = privateKeyToAccount(`0x${'11'.repeat(32)}`);
const worker = privateKeyToAccount(`0x${'22'.repeat(32)}`);
const arbiter = privateKeyToAccount(`0x${'33'.repeat(32)}`);
const escrow = '0x0000000000000000000000000000000000000100' as Address;
const token = '0x0000000000000000000000000000000000000200' as Address;
const jobId = `0x${'44'.repeat(32)}` as Hex;

const template = JSON.parse(readFileSync('agents/spec.example.json', 'utf8')) as {
  title: string;
  checkpoints: ScaffoldSpec['checkpoints'];
};

const spec: ScaffoldSpec = validateSpec({
  version: 'scaffold-spec-v1',
  title: template.title,
  chain_id: 84532,
  escrow,
  buyer: buyer.address,
  worker: worker.address,
  arbiter: arbiter.address,
  token,
  budget: '25000000',
  deadline: '2000000000',
  quality_threshold_bps: 8000,
  checkpoints: template.checkpoints,
});

// Realistic ~42KB HTML artifact exercising all 7 measured checks.
const sectionChunk = '<section class="feature"><h2>Verified streaming escrow</h2><p>Deterministic milestone releases on Base with <a href="https://basescan.org">BaseScan</a> and <a href="#escrow">controls</a>.</p></section>\n';
const artifact = [
  '<!doctype html><html lang="en"><head>',
  '<meta charset="utf-8">',
  '<meta name="description" content="Scaffold payment protocol for verified work">',
  '<meta property="og:title" content="Scaffold">',
  '<title>Scaffold Launch Page</title>',
  '<style>@media (max-width: 768px) { main { width: clamp(320px, 90vw, 1200px); } }</style>',
  '</head><body><header><a href="#top">Top</a></header><main>',
  sectionChunk.repeat(200),
  '</main></body></html>',
].join('\n');

const committedHash = specHash(spec);
const artHash = artifactHash(artifact);

function stats(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const n = sorted.length;
  const median = n % 2 === 1 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
  const p25 = sorted[Math.floor(n * 0.25)];
  const p75 = sorted[Math.floor(n * 0.75)];
  return {
    runs: n,
    medianMs: Number(median.toFixed(3)),
    iqrMs: Number((p75 - p25).toFixed(3)),
    minMs: Number(sorted[0].toFixed(3)),
    maxMs: Number(sorted[n - 1].toFixed(3)),
  };
}

async function benchCpuProtocolAndVerification(runs: number) {
  const opinionResults = {
    results: spec.checkpoints
      .filter((c) => c.verification === 'opinion')
      .map((c) => ({ checkpoint_id: c.id, quality_bps: 9000, evidence: 'Strong rubric match.' })),
  };
  // Warmup
  for (let i = 0; i < 20; i++) {
    specHash(spec);
    artifactHash(artifact);
    await evaluateArtifact(spec, artifact, async () => opinionResults);
  }
  const samples: number[] = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    specHash(spec);
    artifactHash(artifact);
    await evaluateArtifact(spec, artifact, async () => opinionResults);
    samples.push(performance.now() - t0);
  }
  return stats(samples);
}

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function benchVerifierPipeline(runs: number, rpcLatencyMs: number) {
  const precomputedScores: ScoreResult[] = await evaluateArtifact(spec, artifact, async (cps) => ({
    results: cps.map((c) => ({ checkpoint_id: c.id, quality_bps: 10_000, evidence: 'Verified.' })),
  }));
  // Pre-sign bodies so we benchmark verifier server work, not client signing.
  const bodies = await Promise.all(
    Array.from({ length: runs + 3 }, async (_, i) => {
      const authorization: SubmissionAuthorization = {
        version: 'scaffold-submission-v1',
        submission_id: `bench-sub-${rpcLatencyMs}-${i}`,
        job_id: jobId,
        spec_hash: committedHash,
        artifact_hash: artHash,
        chain_id: spec.chain_id,
        escrow,
      };
      const signature = await worker.signMessage({ message: submissionMessage(authorization) });
      return { spec, artifact, authorization, signature };
    }),
  );

  const makeChain = (): ChainGateway => {
    const progress = spec.checkpoints.map((c) => c.weight_bps); // already released -> tests read-heavy validation + settlement path
    return {
      chainId: spec.chain_id,
      escrow,
      arbiter: arbiter.address,
      async readJob() {
        if (rpcLatencyMs > 0) await delay(rpcLatencyMs);
        return {
          buyer: buyer.address, worker: worker.address, arbiter: arbiter.address, token,
          budget: 25_000_000n, workerPaid: 25_000_000n, buyerRefunded: 0n, deadline: 2_000_000_000n,
          qualityThresholdBps: 8000, checkpointCount: spec.checkpoints.length,
          deposited: true, paused: false, finalized: false, specHash: committedHash,
        };
      },
      async readProgress(_jobId, index) {
        if (rpcLatencyMs > 0) await delay(rpcLatencyMs);
        return { weight: spec.checkpoints[index].weight_bps, progress: progress[index] };
      },
      async writeProgress() {
        if (rpcLatencyMs > 0) await delay(rpcLatencyMs);
        return `0x${'ab'.repeat(32)}` as Hex;
      },
      async receipt() {
        if (rpcLatencyMs > 0) await delay(rpcLatencyMs);
        return 'confirmed';
      },
    };
  };

  // Warmup
  for (let i = 0; i < 3; i++) {
    await processScoreRequest(bodies[i], {
      store: new MemoryAuditStore(),
      chain: makeChain(),
      model: async () => precomputedScores,
    });
  }

  const samples: number[] = [];
  for (let i = 0; i < runs; i++) {
    const store = new MemoryAuditStore();
    const chain = makeChain();
    const t0 = performance.now();
    await processScoreRequest(bodies[i + 3], {
      store,
      chain,
      model: async () => precomputedScores,
    });
    samples.push(performance.now() - t0);
  }
  return stats(samples);
}

async function main() {
  console.log(`Artifact size: ${Buffer.byteLength(artifact, 'utf8')} bytes, checkpoints: ${spec.checkpoints.length}`);
  const cpu = await benchCpuProtocolAndVerification(200);
  const pipelineRpc = await benchVerifierPipeline(15, 5);
  const pipelineZeroRpc = await benchVerifierPipeline(50, 0);
  console.log(JSON.stringify({ cpu_protocol_and_verify: cpu, pipeline_5ms_rpc: pipelineRpc, pipeline_0ms_rpc: pipelineZeroRpc }, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
