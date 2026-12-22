import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Project } from '@ave/schema';

const PROJECT_ID = 'prj_01JH8Z3V6K9Q2M4N5P7R8S0T1W';
const SEQUENCE_ID = 'seq_01JH8Z3V6K9Q2M4N5P7R8S0T1X';
const STYLE_ID = 'sty_01JH8Z3V6K9Q2M4N5P7R8S0T1Y';

/** Build a minimal valid project document at an exact revision. */
export function makeProject(revision = 0): Project {
  return {
    schemaVersion: '1.0.0',
    id: PROJECT_ID,
    name: 'Store test project',
    createdAt: '2026-12-22T00:00:00.000Z',
    updatedAt: '2026-12-22T00:00:00.000Z',
    revision,
    activeSequenceId: SEQUENCE_ID,
    assets: [],
    sequences: [
      {
        id: SEQUENCE_ID,
        name: 'Main',
        width: 1920,
        height: 1080,
        fps: { num: 30000, den: 1001 },
        audioSampleRate: 48000,
        tracks: [],
        captions: [],
      },
    ],
    captionStyles: [
      {
        id: STYLE_ID,
        name: 'Default',
        fontFamily: 'Noto Sans',
        fontSizePct: 6,
        primaryColor: '#FFFFFF',
        secondaryColor: '#000000',
        outlineColor: '#000000',
        outlinePx: 2,
        position: 'bottom',
        marginVPct: 5,
        uppercase: false,
        maxLines: 2,
        maxCharsPerLine: 42,
        highlight: 'none',
      },
    ],
    transcriptOverrides: {},
  };
}

/** Create a temp directory whose name exercises spaces and non-ASCII paths. */
export async function makeTempDir(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), 'ave store test-नमस्ते '));
}

/** Remove a temp tree, retrying transient Windows EPERM/EBUSY failures. */
export async function removeWithRetry(target: string, attempts = 20): Promise<void> {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await rm(target, { recursive: true, force: true });
      return;
    } catch (error) {
      const code =
        typeof error === 'object' && error !== null && 'code' in error
          ? (error as { code?: unknown }).code
          : undefined;
      const transient = code === 'EPERM' || code === 'EBUSY' || code === 'ENOTEMPTY';
      if (!transient || attempt === attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

/** Resolve after a fixed delay. */
export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
