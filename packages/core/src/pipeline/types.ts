/** Version included in every derived pipeline params hash. */
export const PIPELINE_VERSION = 1;

/** All artifact kinds stored by the pipeline. */
export const ARTIFACT_KINDS = [
  'probe',
  'normalize',
  'proxy',
  'thumbnails',
  'waveform',
  'energy',
  'asr',
  'chunks',
  'transcript',
  'analysis',
] as const;

export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

/** Schema version written into every artifact manifest. */
export const ARTIFACT_FORMAT_VERSION = 1;

/** Name of the manifest written last inside each artifact directory. */
export const MANIFEST_FILE = 'manifest.json';

/** One payload file recorded in an artifact manifest. */
export interface ArtifactManifestFile {
  bytes: number;
  name: string;
}

/**
 * Canonical manifest for a derived artifact. Keys are emitted in sorted order:
 * `assetFingerprint`, `dependencies`, `files`, `formatVersion`, `kind`,
 * `paramsHash`. It deliberately contains no timestamps, paths, raw options,
 * transcript text or secrets.
 */
export interface ArtifactManifest {
  assetFingerprint: string;
  /** Sorted params hashes of artifacts this artifact was derived from. */
  dependencies: string[];
  /** Sorted payload entries with exact UTF-8 byte lengths. */
  files: ArtifactManifestFile[];
  formatVersion: typeof ARTIFACT_FORMAT_VERSION;
  kind: ArtifactKind;
  paramsHash: string;
}

/** Runtime guard for {@link ArtifactKind}. */
export function isArtifactKind(value: unknown): value is ArtifactKind {
  return typeof value === 'string' && (ARTIFACT_KINDS as readonly string[]).includes(value);
}
