import type { ScaffoldSpec, VerificationKind } from '../../src/domain/protocol.js';
import { qualityToWeightedProgress } from '../../src/domain/protocol.js';

export type RawScore = { checkpoint_id: string; quality_bps: number; evidence: string };
export type ScoreResult = RawScore & {
  weighted_progress_bps: number;
  evidence_type: VerificationKind;
};

const UTF8 = new TextEncoder();
const RE_LANDMARK = /<(header|main|section)\b/i;
const RE_VIEWPORT_CSS = /@media|\b(vw|vh|clamp|min|max)\(/i;
const RE_ANCHOR_HREF = /<a\b[^>]*\bhref=["']([^"']*)["']/gi;
const RE_VALID_HREF = /^(https?:|mailto:|#[a-z0-9_-]+)/i;
const RE_CSS_IMPORT = /@import\b/i;
const RE_DOCTYPE = /^\s*<!doctype html>/i;
const RE_TITLE = /<title>[^<]+<\/title>/i;
const RE_META_DESC = /<meta\s+[^>]*name=["']description["']/i;
const RE_META_OG = /<meta\s+[^>]*property=["']og:title["']/i;
const RE_UNSAFE_JS = /\son[a-z]+\s*=|\beval\s*\(/i;

export function validateModelScores(value: unknown, expectedIds: string[]): RawScore[] {
  if (!value || typeof value !== 'object' || !Array.isArray((value as { results?: unknown }).results)) throw new Error('model output must contain results[]');
  const rows = (value as { results: unknown[] }).results;
  if (rows.length !== expectedIds.length) throw new Error('model output is incomplete');
  const expected = new Set(expectedIds);
  const seen = new Set<string>();
  const parsed = rows.map((row) => {
    if (!row || typeof row !== 'object') throw new Error('model result must be an object');
    const result = row as RawScore;
    if (!expected.has(result.checkpoint_id) || seen.has(result.checkpoint_id)) throw new Error('model returned unknown or duplicate checkpoint');
    if (!Number.isInteger(result.quality_bps) || result.quality_bps < 0 || result.quality_bps > 10_000) throw new Error('model quality_bps is invalid');
    if (typeof result.evidence !== 'string' || result.evidence.length < 1 || result.evidence.length > 2_000) throw new Error('model evidence is invalid');
    seen.add(result.checkpoint_id);
    return result;
  });
  if (seen.size !== expected.size) throw new Error('model output is incomplete');
  return parsed;
}

function measuredQuality(id: string, artifact: string): RawScore | null {
  const pass = (ok: boolean, evidence: string): RawScore => ({ checkpoint_id: id, quality_bps: ok ? 10_000 : 0, evidence });
  switch (id) {
    case 'spec': return pass(true, 'Verifier validated the committed versioned specification, checkpoint order, and weights.');
    case 'responsive': return pass(RE_LANDMARK.test(artifact) && RE_VIEWPORT_CSS.test(artifact), 'Static HTML check for semantic landmarks and viewport-aware CSS.');
    case 'links': {
      let count = 0;
      let allValid = true;
      for (const m of artifact.matchAll(RE_ANCHOR_HREF)) {
        count++;
        const href = m[1];
        if (href === '#' || !RE_VALID_HREF.test(href)) { allValid = false; break; }
      }
      return pass(count > 0 && allValid, 'Parsed anchor href values and rejected empty placeholders.');
    }
    case 'performance': return pass(UTF8.encode(artifact).byteLength < 50_000 && !RE_CSS_IMPORT.test(artifact), 'Measured artifact bytes and checked CSS imports.');
    case 'deploy': return pass(RE_DOCTYPE.test(artifact) && RE_TITLE.test(artifact), 'Parsed required doctype and title markers.');
    case 'handoff': return pass(RE_META_DESC.test(artifact) && RE_META_OG.test(artifact), 'Parsed description and Open Graph title metadata.');
    case 'audit': return pass(!RE_UNSAFE_JS.test(artifact), 'Scanned for inline event handlers and eval calls.');
    default: return null;
  }
}

export async function evaluateArtifact(
  spec: ScaffoldSpec,
  artifact: string,
  runModel: (checkpoints: ScaffoldSpec['checkpoints']) => Promise<unknown>,
): Promise<ScoreResult[]> {
  const measured = new Map<string, RawScore>();
  const opinion = [];
  for (const checkpoint of spec.checkpoints) {
    if (checkpoint.verification === 'measured') {
      const result = measuredQuality(checkpoint.id, artifact);
      if (!result) throw new Error(`no deterministic check implemented for measured checkpoint ${checkpoint.id}`);
      measured.set(checkpoint.id, result);
    } else {
      opinion.push(checkpoint);
    }
  }
  const modelRows = opinion.length === 0 ? [] : validateModelScores(await runModel(opinion), opinion.map((c) => c.id));
  const model = new Map(modelRows.map((row) => [row.checkpoint_id, row]));
  return spec.checkpoints.map((checkpoint) => {
    const raw = checkpoint.verification === 'measured' ? measured.get(checkpoint.id)! : model.get(checkpoint.id)!;
    return {
      ...raw,
      weighted_progress_bps: qualityToWeightedProgress(raw.quality_bps, checkpoint.weight_bps),
      evidence_type: checkpoint.verification,
    };
  });
}
