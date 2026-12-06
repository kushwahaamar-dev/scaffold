import {
  getAddress,
  isAddress,
  keccak256,
  recoverMessageAddress,
  toBytes,
  type Address,
  type Hex,
} from 'viem';

export const SPEC_VERSION = 'scaffold-spec-v1' as const;
export const MAX_ARTIFACT_BYTES = 60_000;

const UTF8 = new TextEncoder();

export function jobIdFor(buyer: Address, nonce: bigint): Hex {
  const buf = new Uint8Array(52);
  buf.set(toBytes(buyer), 0);
  buf.set(toBytes(`0x${nonce.toString(16).padStart(64, '0')}`), 20);
  return keccak256(buf);
}

export type VerificationKind = 'measured' | 'opinion';

export type ScaffoldSpec = {
  version: typeof SPEC_VERSION;
  title: string;
  chain_id: number;
  escrow: Address;
  buyer: Address;
  worker: Address;
  arbiter: Address;
  token: Address;
  budget: string;
  deadline: string;
  quality_threshold_bps: number;
  checkpoints: Array<{
    id: string;
    title: string;
    weight_bps: number;
    rubric: string;
    verification: VerificationKind;
  }>;
};

export type SubmissionAuthorization = {
  version: 'scaffold-submission-v1';
  submission_id: string;
  job_id: Hex;
  spec_hash: Hex;
  artifact_hash: Hex;
  chain_id: number;
  escrow: Address;
};

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
}

export function validateSpec(value: unknown): ScaffoldSpec {
  if (!value || typeof value !== 'object') throw new Error('spec must be an object');
  const raw = value as ScaffoldSpec;
  if (raw.version !== SPEC_VERSION) throw new Error(`unsupported spec version: ${String(raw.version)}`);
  if (!raw.title || raw.title.length > 200) throw new Error('invalid spec title');
  if (!Number.isSafeInteger(raw.chain_id) || raw.chain_id <= 0) throw new Error('invalid chain_id');
  const addresses = {} as Record<'escrow' | 'buyer' | 'worker' | 'arbiter' | 'token', Address>;
  for (const key of ['escrow', 'buyer', 'worker', 'arbiter', 'token'] as const) {
    if (!isAddress(raw[key])) throw new Error(`invalid ${key}`);
    addresses[key] = getAddress(raw[key]);
  }
  if (!/^\d+$/.test(raw.budget) || BigInt(raw.budget) <= 0n) throw new Error('invalid budget');
  if (!/^\d+$/.test(raw.deadline) || BigInt(raw.deadline) <= 0n) throw new Error('invalid deadline');
  if (!Number.isInteger(raw.quality_threshold_bps) || raw.quality_threshold_bps < 0 || raw.quality_threshold_bps > 10_000) {
    throw new Error('invalid quality_threshold_bps');
  }
  if (!Array.isArray(raw.checkpoints) || raw.checkpoints.length < 1 || raw.checkpoints.length > 16) {
    throw new Error('checkpoint count must be 1..16');
  }
  const ids = new Set<string>();
  let totalWeight = 0;
  for (const checkpoint of raw.checkpoints) {
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(checkpoint.id) || ids.has(checkpoint.id)) throw new Error('checkpoint ids must be unique slugs');
    ids.add(checkpoint.id);
    if (!checkpoint.title || checkpoint.title.length > 200) throw new Error(`invalid title for ${checkpoint.id}`);
    if (!checkpoint.rubric || checkpoint.rubric.length > 2_000) throw new Error(`invalid rubric for ${checkpoint.id}`);
    if (!Number.isInteger(checkpoint.weight_bps) || checkpoint.weight_bps <= 0 || checkpoint.weight_bps > 10_000) {
      throw new Error(`invalid weight for ${checkpoint.id}`);
    }
    if (checkpoint.verification !== 'measured' && checkpoint.verification !== 'opinion') throw new Error(`invalid verification kind for ${checkpoint.id}`);
    totalWeight += checkpoint.weight_bps;
  }
  if (totalWeight !== 10_000) throw new Error(`checkpoint weights sum to ${totalWeight}, expected 10000`);
  return { ...raw, ...addresses };
}

export function specHash(spec: ScaffoldSpec): Hex {
  return keccak256(UTF8.encode(canonicalJson(validateSpec(spec))));
}

export function artifactHash(artifact: string): Hex {
  const bytes = UTF8.encode(artifact);
  if (bytes.byteLength > MAX_ARTIFACT_BYTES) throw new Error(`artifact exceeds ${MAX_ARTIFACT_BYTES} bytes`);
  return keccak256(bytes);
}

export function submissionMessage(auth: SubmissionAuthorization): string {
  return `Scaffold authorized artifact submission\n${canonicalJson(auth)}`;
}

export async function recoverSubmissionSigner(auth: SubmissionAuthorization, signature: Hex): Promise<Address> {
  return getAddress(await recoverMessageAddress({ message: submissionMessage(auth), signature }));
}

export function qualityToWeightedProgress(qualityBps: number, weightBps: number): number {
  if (!Number.isInteger(qualityBps) || qualityBps < 0 || qualityBps > 10_000) throw new Error('quality_bps must be an integer from 0 to 10000');
  if (!Number.isInteger(weightBps) || weightBps < 0 || weightBps > 10_000) throw new Error('weight_bps must be an integer from 0 to 10000');
  return Math.floor((qualityBps * weightBps) / 10_000);
}
