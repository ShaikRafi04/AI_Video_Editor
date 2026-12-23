import { randomBytes } from 'node:crypto';
import { AveError, Patch as PatchSchema, type TimelineOpInput } from '@ave/schema';
import { executeBatch, type ExecuteResult, type HistoryMeta } from '../history/index.js';
import type { ProjectStore } from '../store/project-store.js';
import type { Patch, PatchTimestamp } from './types.js';

declare const approvalTokenBrand: unique symbol;

/**
 * Opaque single-use approval token minted by {@link ApprovalIssuer}.
 *
 * Tokens are frozen branded objects with no enumerable data; possession of the
 * object alone is not enough to forge a token accepted by {@link applyPatch}.
 */
export interface ApprovalToken {
  readonly [approvalTokenBrand]: true;
}

/** Options for {@link ApprovalIssuer}. */
export interface ApprovalIssuerOptions {
  /** Injectable millisecond clock; defaults to `Date.now`. */
  readonly nowMs?: () => number;
  /** Token lifetime in milliseconds; defaults to 10 minutes (`600_000`). */
  readonly ttlMs?: number;
}

/** Options for {@link applyPatch}. */
export interface ApplyPatchOptions {
  /** Timestamp or clock used for the history entry and document `updatedAt`. */
  readonly now?: PatchTimestamp;
}

/** Result of applying an approved patch through {@link applyPatch}. */
export type ApplyPatchResult = ExecuteResult;

interface IssuerConfig {
  readonly nowMs: () => number;
  readonly ttlMs: number;
}

interface TokenRecord {
  readonly patchId: string;
  readonly baseRevision: number;
  readonly expiresAtMs: number;
}

const DEFAULT_APPROVAL_TTL_MS = 600_000;

/** Module-private token registry; external code cannot add or inspect records. */
const issuerTokens = new WeakMap<ApprovalIssuer, Map<string, TokenRecord>>();
const issuerConfigs = new WeakMap<ApprovalIssuer, IssuerConfig>();
const tokenSecrets = new WeakMap<object, string>();

function approvalError(message: string, reason: string): AveError {
  return new AveError('E_INTERNAL', message, { reason });
}

function readNowMs(config: IssuerConfig): number {
  let value: unknown;
  try {
    value = config.nowMs();
  } catch (error) {
    throw new AveError('E_INTERNAL', 'The approval clock failed.', {
      reason: 'invalid approval clock',
      cause: error,
    });
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw approvalError('The approval clock is invalid.', 'invalid approval clock');
  }
  return value;
}

/**
 * Mints single-use approval tokens bound to one patch ID and base revision.
 *
 * Only an `ApprovalIssuer` instance can mint tokens; the active token registry
 * is module-private. Each minted token is valid for `ttlMs` (default 10
 * minutes) on the injectable clock and expires at `nowMs() >= expiresAtMs`.
 */
export class ApprovalIssuer {
  constructor(options: ApprovalIssuerOptions = {}) {
    if (typeof options !== 'object' || options === null || Array.isArray(options)) {
      throw approvalError('The approval issuer options are invalid.', 'invalid approval issuer');
    }
    const nowMs = options.nowMs ?? (() => Date.now());
    if (typeof nowMs !== 'function') {
      throw approvalError('The approval issuer clock is invalid.', 'invalid approval issuer');
    }
    const ttlMs = options.ttlMs ?? DEFAULT_APPROVAL_TTL_MS;
    if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw approvalError('The approval token lifetime is invalid.', 'invalid approval issuer');
    }
    issuerConfigs.set(this, { nowMs, ttlMs });
    issuerTokens.set(this, new Map<string, TokenRecord>());
  }

  /**
   * Mint a frozen opaque token bound to `(patchId, baseRevision)`.
   *
   * The token expires after the issuer's configured TTL on its injectable
   * clock and can be consumed at most once by {@link applyPatch}.
   */
  mint(patchId: string, baseRevision: number): ApprovalToken {
    const config = issuerConfigs.get(this);
    const tokens = issuerTokens.get(this);
    if (config === undefined || tokens === undefined) {
      throw approvalError('The approval issuer is invalid.', 'invalid approval issuer');
    }
    if (typeof patchId !== 'string' || patchId.trim() === '') {
      throw approvalError('The approval request is invalid.', 'invalid approval request');
    }
    if (!Number.isSafeInteger(baseRevision) || baseRevision < 0) {
      throw approvalError('The approval request is invalid.', 'invalid approval request');
    }
    const now = readNowMs(config);
    const expiresAtMs = now + config.ttlMs;
    if (!Number.isFinite(expiresAtMs)) {
      throw approvalError('The approval token lifetime is invalid.', 'invalid approval issuer');
    }
    let secret = randomBytes(32).toString('base64url');
    while (tokens.has(secret)) secret = randomBytes(32).toString('base64url');
    tokens.set(secret, { patchId, baseRevision, expiresAtMs });
    const token = Object.freeze({}) as unknown as ApprovalToken;
    tokenSecrets.set(token, secret);
    return token;
  }
}

function consumeApprovalToken(
  issuer: ApprovalIssuer,
  token: unknown,
  patchId: string,
  baseRevision: number,
): void {
  if (!(issuer instanceof ApprovalIssuer)) {
    throw approvalError('The approval issuer is invalid.', 'invalid approval issuer');
  }
  const config = issuerConfigs.get(issuer);
  const tokens = issuerTokens.get(issuer);
  if (config === undefined || tokens === undefined) {
    throw approvalError('The approval issuer is invalid.', 'invalid approval issuer');
  }
  if (typeof token !== 'object' || token === null) {
    throw approvalError('The approval token is missing or invalid.', 'missing approval token');
  }
  const secret = tokenSecrets.get(token);
  if (secret === undefined) {
    throw approvalError('The approval token is invalid.', 'invalid approval token');
  }
  const record = tokens.get(secret);
  if (record === undefined) {
    throw approvalError('The approval token is invalid.', 'invalid approval token');
  }
  const now = readNowMs(config);
  if (now >= record.expiresAtMs) {
    tokens.delete(secret);
    tokenSecrets.delete(token);
    throw approvalError('The approval token has expired.', 'expired approval token');
  }
  if (record.patchId !== patchId || record.baseRevision !== baseRevision) {
    throw approvalError('The approval token does not match this patch.', 'approval token mismatch');
  }
  tokens.delete(secret);
  tokenSecrets.delete(token);
}

/**
 * Validate and apply an approved {@link Patch} as ONE history entry.
 *
 * The patch is validated against the `Patch` schema and must contain at least
 * one operation. The supplied `token` must be a live token minted by `issuer`
 * for `(patch.id, patch.baseRevision)` and within its TTL; it is consumed
 * immediately on match, before stale-revision and batch execution checks, so
 * it can never be replayed even if either subsequent step fails. Missing,
 * forged, mismatched, expired or reused tokens throw `E_INTERNAL` without
 * writing to SQLite. If `store.readDoc().revision !== patch.baseRevision`,
 * throws `E_PATCH_STALE` without writing. Otherwise all operations execute
 * atomically through `executeBatch`, producing exactly one history row
 * (`revision + 1`) that a single `undo` reverts.
 */
export function applyPatch(
  store: ProjectStore,
  patch: Patch,
  token: ApprovalToken,
  issuer: ApprovalIssuer,
  options?: ApplyPatchOptions,
): ApplyPatchResult {
  const parsed = PatchSchema.safeParse(patch);
  if (!parsed.success) {
    throw approvalError('The patch is invalid.', 'invalid patch');
  }
  const validPatch = parsed.data;
  if (validPatch.ops.length === 0) {
    throw approvalError('The patch must contain at least one operation.', 'empty patch ops');
  }
  consumeApprovalToken(issuer, token as unknown, validPatch.id, validPatch.baseRevision);
  const current = store.readDoc();
  if (current.revision !== validPatch.baseRevision) {
    throw new AveError('E_PATCH_STALE', 'The timeline changed. Regenerate the suggestion.', {
      reason: 'stale base revision',
    });
  }
  const meta: HistoryMeta =
    options?.now === undefined
      ? { label: validPatch.label, source: validPatch.source }
      : { label: validPatch.label, source: validPatch.source, now: options.now };
  return executeBatch(store, validPatch.ops as unknown as readonly TimelineOpInput[], meta);
}
