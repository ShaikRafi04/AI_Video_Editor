import { AveError, Id, isId } from '@ave/schema';
import { describe, expect, it } from 'vitest';
import { canonicalJson, computeParamsHash, deriveAssetId, deriveTranscriptId } from '../src/index';

const FP = 'a'.repeat(64);
const FP_OTHER = 'b'.repeat(64);
const HASH = 'c'.repeat(64);
const HASH_OTHER = 'd'.repeat(64);

const aveError = (action: () => unknown): AveError => {
  try {
    action();
  } catch (error) {
    if (error instanceof AveError) return error;
    throw error;
  }
  throw new Error('expected an AveError');
};

describe('canonicalJson', () => {
  it('sorts object keys recursively without changing array order or input', () => {
    const input = Object.freeze({
      z: 1,
      a: Object.freeze({
        y: [3, undefined as never],
        b: true,
      }),
    });
    const value = {
      z: 1,
      a: { y: [3, { d: 4, c: 2 }], b: true },
      m: null,
    };
    expect(canonicalJson(value)).toBe('{"a":{"b":true,"y":[3,{"c":2,"d":4}]},"m":null,"z":1}');
    expect(canonicalJson({ b: 2, a: 1 })).toBe(canonicalJson({ a: 1, b: 2 }));
    expect(canonicalJson(value)).toBe(canonicalJson(value));
    expect(input.a.b).toBe(true);
  });

  it('handles strings, Unicode, booleans, null and negative zero deterministically', () => {
    expect(canonicalJson({ text: 'नमस्ते "AVE" \\\n', ok: false })).toBe(
      '{"ok":false,"text":"नमस्ते \\"AVE\\" \\\\\\n"}',
    );
    expect(canonicalJson({ n: -0 })).toBe('{"n":0}');
    expect(canonicalJson([])).toBe('[]');
    expect(canonicalJson({})).toBe('{}');
  });

  it.each([
    ['undefined object value', { a: undefined }],
    ['undefined array element', [1, undefined]],
    ['sparse array', Array(2)],
    ['NaN', { a: Number.NaN }],
    ['Infinity', [Number.POSITIVE_INFINITY]],
    ['negative Infinity', { a: Number.NEGATIVE_INFINITY }],
    ['function', { a: () => 1 }],
    ['symbol', { a: Symbol('x') }],
    ['bigint', { a: 1n }],
    ['non-plain object', new Date(0)],
  ])('rejects invalid values (%s) with a fixed error and no leaked value', (_label, bad) => {
    const secret = 'C:\\Users\\private\\clip.mp4 sk-secret transcript words';
    const error = aveError(() => canonicalJson(bad));
    expect(error.code).toBe('E_INTERNAL');
    expect(error.reason).toBe('invalid canonical json');
    expect(error.message).not.toContain(secret);
    expect(error.message).not.toContain('private');
    expect(error.message).not.toContain('sk-secret');
  });
});

describe('computeParamsHash', () => {
  const input = {
    pipelineVersion: 1,
    kind: 'energy' as const,
    assetFingerprint: FP,
    stageParams: { windowMs: 10, sampleRate: 8000 },
    dependencyHashes: [HASH, HASH_OTHER],
  };

  it('returns a deterministic lowercase 64-hex SHA-256 over canonical params', () => {
    const first = computeParamsHash(input);
    const second = computeParamsHash({
      ...input,
      stageParams: { sampleRate: 8000, windowMs: 10 },
      dependencyHashes: [HASH_OTHER, HASH],
    });
    expect(first).toMatch(/^[a-f0-9]{64}$/);
    expect(second).toBe(first);
    expect(computeParamsHash({ ...input, stageParams: { sampleRate: 16000 } })).not.toBe(first);
    expect(computeParamsHash({ ...input, kind: 'probe' })).not.toBe(first);
    expect(computeParamsHash({ ...input, assetFingerprint: FP_OTHER })).not.toBe(first);
    expect(computeParamsHash({ ...input, pipelineVersion: 2 })).not.toBe(first);
    expect(computeParamsHash({ ...input, dependencyHashes: [HASH] })).not.toBe(first);
  });

  it('defaults omitted stageParams and dependencyHashes deterministically', () => {
    expect(computeParamsHash({ pipelineVersion: 1, kind: 'probe', assetFingerprint: FP })).toBe(
      computeParamsHash({
        pipelineVersion: 1,
        kind: 'probe',
        assetFingerprint: FP,
        stageParams: null,
        dependencyHashes: [],
      }),
    );
  });

  it('validates inputs without leaking raw secrets or paths', () => {
    const sentinel = 'sk-live-secret at C:\\Users\\me\\clip.mp4';
    const cases: unknown[] = [
      null,
      { ...input, pipelineVersion: '' },
      { ...input, pipelineVersion: Number.NaN },
      { ...input, kind: sentinel },
      { ...input, assetFingerprint: '' },
      { ...input, stageParams: { token: () => sentinel } },
      { ...input, dependencyHashes: [HASH, sentinel] },
      { ...input, dependencyHashes: 'not-an-array' },
    ];
    for (const bad of cases) {
      const error = aveError(() => computeParamsHash(bad as never));
      expect(error.code).toBe('E_INTERNAL');
      expect(error.reason).toBe('invalid params hash input');
      expect(error.message).not.toContain('sk-live-secret');
      expect(error.message).not.toContain('Users');
      expect(error.message).not.toContain('clip.mp4');
    }
  });
});

describe('deterministic entity IDs', () => {
  it('derives schema-valid deterministic ast_ and trn_ IDs', () => {
    const asset = deriveAssetId(FP);
    const transcript = deriveTranscriptId(FP, HASH);
    expect(asset).toMatch(/^ast_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(transcript).toMatch(/^trn_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(isId('ast', asset)).toBe(true);
    expect(isId('trn', transcript)).toBe(true);
    expect(Id.safeParse(asset).success).toBe(true);
    expect(Id.safeParse(transcript).success).toBe(true);
    expect(asset).toBe(deriveAssetId(FP));
    expect(transcript).toBe(deriveTranscriptId(FP, HASH));
    expect(asset).not.toBe(deriveAssetId(FP_OTHER));
    expect(transcript).not.toBe(deriveTranscriptId(FP_OTHER, HASH));
    expect(transcript).not.toBe(deriveTranscriptId(FP, HASH_OTHER));
    expect(asset.slice(4)).not.toBe(transcript.slice(4));
  });

  it('rejects blank inputs with fixed errors and no leakage', () => {
    const secret = 'C:\\Users\\private\\secret.webm';
    for (const action of [
      () => deriveAssetId(''),
      () => deriveAssetId(secret + ' '),
      () => deriveTranscriptId('', HASH),
      () => deriveTranscriptId(FP, secret + ' '),
    ]) {
      const error = aveError(action);
      expect(error.code).toBe('E_INTERNAL');
      expect(error.reason).toBe('invalid id input');
      expect(error.message).not.toContain(secret);
      expect(error.message).not.toContain('private');
    }
  });
});
