import { describe, expect, it } from 'vitest';
import { resolveDevanagariFont, type FontResolutionDeps } from '../src/fonts.ts';

const BUNDLED_BASENAME = 'NotoSansDevanagari-Regular.ttf';

function deps(overrides: Partial<FontResolutionDeps> = {}): FontResolutionDeps {
  return {
    platform: 'win32',
    env: {},
    exists: () => false,
    repoRoot: 'C:\\repo',
    ...overrides,
  };
}

describe('Devanagari font resolver', () => {
  it('prefers the explicit environment override when both variables are set', () => {
    const fontPath = 'D:\\fonts\\Custom-Devanagari.ttf';
    const resolved = resolveDevanagariFont(
      deps({
        env: {
          AVE_DEVANAGARI_FONT: fontPath,
          AVE_DEVANAGARI_FONT_FAMILY: 'Custom Devanagari',
        },
        exists: (candidate) => candidate === fontPath || candidate.endsWith(BUNDLED_BASENAME),
      }),
    );

    expect(resolved).toEqual({
      path: fontPath,
      family: 'Custom Devanagari',
      source: 'env',
    });
  });

  it('resolves a relative environment override against the repository root', () => {
    const fontPath = 'C:\\repo\\assets\\Custom-Devanagari.ttf';
    const resolved = resolveDevanagariFont(
      deps({
        env: {
          AVE_DEVANAGARI_FONT: 'assets\\Custom-Devanagari.ttf',
          AVE_DEVANAGARI_FONT_FAMILY: 'Custom Devanagari',
        },
        exists: (candidate) => candidate === fontPath,
      }),
    );

    expect(resolved.path).toBe(fontPath);
    expect(resolved.source).toBe('env');
  });

  it('requires both environment variables together', () => {
    expect(() =>
      resolveDevanagariFont(deps({ env: { AVE_DEVANAGARI_FONT: 'D:\\fonts\\custom.ttf' } })),
    ).toThrow(/AVE_DEVANAGARI_FONT_FAMILY/);
    expect(() =>
      resolveDevanagariFont(deps({ env: { AVE_DEVANAGARI_FONT_FAMILY: 'Custom Devanagari' } })),
    ).toThrow(/AVE_DEVANAGARI_FONT/);
  });

  it('fails loudly when the environment font is missing', () => {
    expect(() =>
      resolveDevanagariFont(
        deps({
          env: {
            AVE_DEVANAGARI_FONT: 'D:\\fonts\\custom.ttf',
            AVE_DEVANAGARI_FONT_FAMILY: 'Custom Devanagari',
          },
        }),
      ),
    ).toThrow(/AVE_DEVANAGARI_FONT/);
  });

  it('resolves the bundled Noto font on Windows and Linux', () => {
    const windows = resolveDevanagariFont(
      deps({
        exists: (candidate) => candidate === `C:\\repo\\resources\\fonts\\${BUNDLED_BASENAME}`,
      }),
    );
    expect(windows).toEqual({
      path: `C:\\repo\\resources\\fonts\\${BUNDLED_BASENAME}`,
      family: 'Noto Sans Devanagari',
      source: 'bundled',
    });

    const linux = resolveDevanagariFont(
      deps({
        platform: 'linux',
        repoRoot: '/repo',
        exists: (candidate) => candidate === `/repo/resources/fonts/${BUNDLED_BASENAME}`,
      }),
    );
    expect(linux).toEqual({
      path: `/repo/resources/fonts/${BUNDLED_BASENAME}`,
      family: 'Noto Sans Devanagari',
      source: 'bundled',
    });
  });

  it('uses Windows Nirmala then Mangal fallbacks after the bundled font', () => {
    const nirmala = 'C:\\Windows\\Fonts\\Nirmala.ttc';
    const mangal = 'C:\\Windows\\Fonts\\mangal.ttf';

    expect(
      resolveDevanagariFont(
        deps({
          env: { WINDIR: 'C:\\Windows' },
          exists: (candidate) => candidate === nirmala,
        }),
      ),
    ).toEqual({ path: nirmala, family: 'Nirmala UI', source: 'windows' });

    expect(
      resolveDevanagariFont(
        deps({
          env: { WINDIR: 'C:\\Windows' },
          exists: (candidate) => candidate === mangal,
        }),
      ),
    ).toEqual({ path: mangal, family: 'Mangal', source: 'windows' });
  });

  it('does not check Windows fallbacks on Linux', () => {
    const checked: string[] = [];
    expect(() =>
      resolveDevanagariFont(
        deps({
          platform: 'linux',
          repoRoot: '/repo',
          env: { WINDIR: 'C:\\Windows' },
          exists: (candidate) => {
            checked.push(candidate);
            return false;
          },
        }),
      ),
    ).toThrow();

    expect(checked).toContain(`/repo/resources/fonts/${BUNDLED_BASENAME}`);
    expect(checked).toContain('/usr/share/fonts/truetype/noto/NotoSansDevanagari-Regular.ttf');
    expect(checked).toContain('/usr/share/fonts/truetype/lohit-devanagari/Lohit-Devanagari.ttf');
    expect(checked.some((candidate) => candidate.includes('Nirmala'))).toBe(false);
    expect(checked.some((candidate) => candidate.includes('mangal'))).toBe(false);
  });

  it('uses Linux Noto then Lohit fallbacks', () => {
    const noto = '/usr/share/fonts/truetype/noto/NotoSansDevanagari-Regular.ttf';
    const lohit = '/usr/share/fonts/truetype/lohit-devanagari/Lohit-Devanagari.ttf';

    expect(
      resolveDevanagariFont(
        deps({
          platform: 'linux',
          repoRoot: '/repo',
          exists: (candidate) => candidate === noto,
        }),
      ),
    ).toEqual({ path: noto, family: 'Noto Sans Devanagari', source: 'linux' });

    expect(
      resolveDevanagariFont(
        deps({
          platform: 'linux',
          repoRoot: '/repo',
          exists: (candidate) => candidate === lohit,
        }),
      ),
    ).toEqual({ path: lohit, family: 'Lohit Devanagari', source: 'linux' });
  });

  it('throws a remediation error instead of falling back to a Latin font', () => {
    expect(() => resolveDevanagariFont(deps({ platform: 'linux', repoRoot: '/repo' }))).toThrow(
      /resources\/fonts\/NotoSansDevanagari-Regular\.ttf/,
    );
    expect(() => resolveDevanagariFont(deps({ platform: 'linux', repoRoot: '/repo' }))).toThrow(
      /AVE_DEVANAGARI_FONT/,
    );
  });
});
