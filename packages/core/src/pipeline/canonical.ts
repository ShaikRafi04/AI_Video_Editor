import { createHash } from 'node:crypto';
import { AveError } from '@ave/schema';
import { isArtifactKind, type ArtifactKind } from './types.js';

const HASH_PATTERN = /^[a-f0-9]{64}$/;
const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** Input to {@link computeParamsHash}. */
export interface ParamsHashInput {
  /** Pipeline cache-key version; bumped whenever stage semantics change. */
  pipelineVersion: string | number;
  kind: ArtifactKind;
  assetFingerprint: string;
  /** Stage options hashed via canonical JSON; never persisted in manifests. */
  stageParams?: unknown;
  /** Params hashes of artifacts this artifact depends on; order is ignored. */
  dependencyHashes?: readonly string[];
}

function invalidCanonicalJson(): AveError {
  return new AveError('E_INTERNAL', 'The value cannot be serialized canonically.', {
    reason: 'invalid canonical json',
  });
}

function invalidParamsHashInput(): AveError {
  return new AveError('E_INTERNAL', 'The params hash input is invalid.', {
    reason: 'invalid params hash input',
  });
}

function invalidIdInput(): AveError {
  return new AveError('E_INTERNAL', 'The deterministic ID input is invalid.', {
    reason: 'invalid id input',
  });
}

/**
 * Serialize a JSON value deterministically: object keys are sorted recursively
 * using code-unit order (never locale APIs), array order is preserved, and
 * `undefined`, functions, symbols, bigints, non-finite numbers, sparse arrays
 * and non-plain objects are rejected. `-0` is normalized to `0`. The input is
 * never mutated and invalid values produce a fixed `E_INTERNAL` error without
 * echoing the value.
 */
export function canonicalJson(value: unknown): string {
  try {
    return serialize(value);
  } catch (error) {
    if (error instanceof AveError) throw error;
    throw invalidCanonicalJson();
  }
}

function serialize(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'string') return serializeString(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw invalidCanonicalJson();
    return String(value === 0 ? 0 : value);
  }
  if (Array.isArray(value)) {
    if (Object.getOwnPropertySymbols(value).length > 0) throw invalidCanonicalJson();
    const parts: string[] = [];
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.hasOwn(value, index)) throw invalidCanonicalJson();
      parts.push(serialize(value[index]));
    }
    return `[${parts.join(',')}]`;
  }
  if (typeof value === 'object') {
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) throw invalidCanonicalJson();
    const record = value as Record<string, unknown>;
    if (Object.getOwnPropertySymbols(record).length > 0) throw invalidCanonicalJson();
    const keys = Object.keys(record);
    keys.sort();
    const parts = keys.map((key) => `${serializeString(key)}:${serialize(record[key])}`);
    return `{${parts.join(',')}}`;
  }
  throw invalidCanonicalJson();
}

function serializeString(value: string): string {
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw invalidCanonicalJson();
  return encoded;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function isValidPipelineVersion(value: unknown): value is string | number {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 1;
  return isNonBlankString(value);
}

function normalizeDependencyHashes(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const hashes: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    if (!(index in value)) return null;
    const entry: unknown = value[index];
    if (typeof entry !== 'string' || !HASH_PATTERN.test(entry)) return null;
    hashes.push(entry);
  }
  hashes.sort();
  return hashes;
}

/**
 * Compute the cache-key params hash: lowercase SHA-256 hex over canonical JSON
 * containing the pipeline version, artifact kind, asset fingerprint, stage
 * parameters and sorted dependency hashes. Raw parameters are never stored or
 * returned, only hashed.
 */
export function computeParamsHash(input: ParamsHashInput): string {
  try {
    if (!isPlainRecord(input)) throw invalidParamsHashInput();
    const { pipelineVersion, kind, assetFingerprint, stageParams, dependencyHashes } = input;
    if (!isValidPipelineVersion(pipelineVersion)) throw invalidParamsHashInput();
    if (!isArtifactKind(kind)) throw invalidParamsHashInput();
    if (typeof assetFingerprint !== 'string' || !HASH_PATTERN.test(assetFingerprint)) {
      throw invalidParamsHashInput();
    }
    const dependencies = normalizeDependencyHashes(dependencyHashes);
    if (dependencies === null) throw invalidParamsHashInput();
    const resolvedStageParams = stageParams === undefined ? null : stageParams;
    const serialized = canonicalJson({
      assetFingerprint,
      dependencyHashes: dependencies,
      kind,
      pipelineVersion,
      stageParams: resolvedStageParams,
    });
    return createHash('sha256').update(serialized, 'utf8').digest('hex');
  } catch {
    throw invalidParamsHashInput();
  }
}

function validateIdPart(value: unknown): string {
  if (typeof value !== 'string' || !HASH_PATTERN.test(value)) {
    throw invalidIdInput();
  }
  return value;
}

function encode130BitDigest(digest: Buffer): string {
  // The first 17 bytes hold 136 bits; shifting away the low 6 leaves exactly
  // 130 bits, which map to 26 Crockford Base32 characters (5 bits each).
  const value = BigInt(`0x${digest.subarray(0, 17).toString('hex')}`) >> 6n;
  let encoded = '';
  for (let index = 0; index < 26; index += 1) {
    const shift = BigInt(5 * (25 - index));
    const symbol = Number((value >> shift) & 31n);
    encoded += CROCKFORD_ALPHABET.charAt(symbol);
  }
  return encoded;
}

/**
 * Derive a deterministic, schema-valid `ast_` ID from an asset fingerprint.
 * Uses a domain-separated SHA-256 digest truncated to 130 bits and encoded as
 * 26 Crockford Base32 characters.
 */
export function deriveAssetId(assetFingerprint: string): string {
  const part = validateIdPart(assetFingerprint);
  const digest = createHash('sha256')
    .update('ave:asset-id:v1\0', 'utf8')
    .update(part, 'utf8')
    .digest();
  return `ast_${encode130BitDigest(digest)}`;
}

/**
 * Derive a deterministic, schema-valid `trn_` ID from the asset fingerprint
 * and transcript params hash. Domain-separated from {@link deriveAssetId}.
 */
export function deriveTranscriptId(assetFingerprint: string, transcriptParamsHash: string): string {
  const assetPart = validateIdPart(assetFingerprint);
  const paramsPart = validateIdPart(transcriptParamsHash);
  const digest = createHash('sha256')
    .update('ave:transcript-id:v1\0', 'utf8')
    .update(assetPart, 'utf8')
    .update('\0', 'utf8')
    .update(paramsPart, 'utf8')
    .digest();
  return `trn_${encode130BitDigest(digest)}`;
}
