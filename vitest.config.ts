import { defineConfig } from 'vitest/config';

function resolveMaxWorkers(): number | undefined {
  const raw = process.env.VITEST_MAX_WORKERS?.trim();
  if (raw !== undefined && /^[1-9]\d*$/.test(raw)) {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return process.platform === 'win32' ? 3 : undefined;
}

const maxWorkers = resolveMaxWorkers();

export default defineConfig({
  test: {
    ...(maxWorkers === undefined ? {} : { maxWorkers }),
  },
});
