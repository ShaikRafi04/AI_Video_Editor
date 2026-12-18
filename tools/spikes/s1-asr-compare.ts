import { tmpdir } from 'node:os';
import { parseS1Args } from './src/s1-config.ts';
import { runS1Harness, runS1Timing } from './src/s1-harness.ts';

function sanitizeCliMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : 'unknown error';
  return raw
    .replace(/\b[A-Za-z]:[\\/][^\s"',;)]*/g, '<path>')
    .replace(
      /(?:^|[^A-Za-z0-9._~-])\/(?:Users|home|tmp|var|etc|root|mnt|opt|private|Volumes|usr)\/[^\s"',;)]*/gi,
      ' <path>',
    )
    .replace(/\bsk-[A-Za-z0-9_-]+/gi, '<redacted>')
    .replace(/\bgsk_[A-Za-z0-9_-]+/gi, '<redacted>')
    .replace(/\bBearer\s+[^\s"']+/gi, '<redacted>')
    .replace(
      /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|authorization|password|secret)\b["']?\s*[:=]\s*["']?[^\s"',}]+/gi,
      '<redacted>',
    )
    .trim()
    .slice(0, 500);
}

async function main(): Promise<void> {
  const config = parseS1Args(process.argv.slice(2), process.env, {
    cwd: process.cwd(),
    osTmpDir: tmpdir(),
  });

  if (config.kind === 'help') {
    console.log(config.text);
    return;
  }

  if (config.kind === 'timing') {
    const result = await runS1Timing({ config });
    console.log(
      `Spike S1 timing: evaluated=${result.evaluatedCount} matched=${result.matchedCount} unmatched=${result.unmatchedCount}`,
    );
    return;
  }

  const result = await runS1Harness({ config });
  console.log(
    `Spike S1: clips=${result.clipCount} runs=${result.runCount} ok=${result.runCount - result.failedCount} failed=${result.failedCount} timing_rows=${result.timingRowCount}`,
  );
  for (const failure of result.failures) {
    console.log(
      `FAIL clip=${failure.clipId} engine=${failure.engine} code=${failure.code} reason=${failure.reason}`,
    );
  }
  if (result.failedCount > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(`Spike S1 failed: ${sanitizeCliMessage(error)}`);
  process.exitCode = 1;
});
