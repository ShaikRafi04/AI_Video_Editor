import { existsSync } from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from './exec.ts';

export type FontSource = 'env' | 'bundled' | 'windows' | 'linux';

export interface ResolvedFont {
  path: string;
  family: string;
  source: FontSource;
}

export interface FontResolutionDeps {
  platform: NodeJS.Platform;
  env: Readonly<Record<string, string | undefined>>;
  exists: (candidatePath: string) => boolean;
  repoRoot: string;
}

const BUNDLED_FONT_FILE = 'NotoSansDevanagari-Regular.ttf';

interface FontCandidate {
  path: string;
  family: string;
  source: FontSource;
}

function envValue(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
): string | undefined {
  const value = env[key];
  return value === undefined || value.trim() === '' ? undefined : value;
}

function assertFamily(family: string): void {
  if (family.trim() !== family || /[,\\/:\r\n]/.test(family)) {
    throw new Error('AVE_DEVANAGARI_FONT_FAMILY must be a font family name, not a file path');
  }
}

function firstExisting(
  candidates: readonly FontCandidate[],
  exists: (candidatePath: string) => boolean,
): ResolvedFont | null {
  for (const candidate of candidates) {
    if (exists(candidate.path)) {
      return { path: candidate.path, family: candidate.family, source: candidate.source };
    }
  }
  return null;
}

/**
 * Resolve a Devanagari font without touching the filesystem.
 * Order: explicit environment override, bundled Noto, then platform system fonts.
 */
export function resolveDevanagariFont(deps: FontResolutionDeps): ResolvedFont {
  const api = deps.platform === 'win32' ? path.win32 : path.posix;
  const envFont = envValue(deps.env, 'AVE_DEVANAGARI_FONT');
  const envFamily = envValue(deps.env, 'AVE_DEVANAGARI_FONT_FAMILY');

  if ((envFont === undefined) !== (envFamily === undefined)) {
    throw new Error('AVE_DEVANAGARI_FONT and AVE_DEVANAGARI_FONT_FAMILY must be set together.');
  }

  if (envFont !== undefined && envFamily !== undefined) {
    assertFamily(envFamily);
    const fontPath = api.isAbsolute(envFont) ? envFont : api.join(deps.repoRoot, envFont);
    if (!deps.exists(fontPath)) {
      throw new Error('AVE_DEVANAGARI_FONT does not point to an existing file.');
    }
    return { path: fontPath, family: envFamily, source: 'env' };
  }

  const bundled = firstExisting(
    [
      {
        path: api.join(deps.repoRoot, 'resources', 'fonts', BUNDLED_FONT_FILE),
        family: 'Noto Sans Devanagari',
        source: 'bundled',
      },
    ],
    deps.exists,
  );
  if (bundled !== null) return bundled;

  if (deps.platform === 'win32') {
    const windir = envValue(deps.env, 'WINDIR') ?? envValue(deps.env, 'windir');
    if (windir !== undefined) {
      const fontsDir = api.join(windir, 'Fonts');
      const systemFont = firstExisting(
        [
          { path: api.join(fontsDir, 'Nirmala.ttc'), family: 'Nirmala UI', source: 'windows' },
          { path: api.join(fontsDir, 'mangal.ttf'), family: 'Mangal', source: 'windows' },
        ],
        deps.exists,
      );
      if (systemFont !== null) return systemFont;
    }
  } else if (deps.platform === 'linux') {
    const systemFont = firstExisting(
      [
        {
          path: '/usr/share/fonts/truetype/noto/NotoSansDevanagari-Regular.ttf',
          family: 'Noto Sans Devanagari',
          source: 'linux',
        },
        {
          path: '/usr/share/fonts/truetype/lohit-devanagari/Lohit-Devanagari.ttf',
          family: 'Lohit Devanagari',
          source: 'linux',
        },
      ],
      deps.exists,
    );
    if (systemFont !== null) return systemFont;
  }

  throw new Error(
    'Devanagari font not found. Bundle resources/fonts/NotoSansDevanagari-Regular.ttf ' +
      'or set AVE_DEVANAGARI_FONT and AVE_DEVANAGARI_FONT_FAMILY.',
  );
}

/** Runtime wrapper that reads the real platform, environment and filesystem. */
export function resolveDevanagariFontRuntime(): ResolvedFont {
  return resolveDevanagariFont({
    platform: process.platform,
    env: process.env,
    exists: existsSync,
    repoRoot: REPO_ROOT,
  });
}
