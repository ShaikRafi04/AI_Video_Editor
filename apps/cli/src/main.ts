import { bindAbortSignals, runCli } from './index.js';

const controller = new AbortController();
const disposeSignals = bindAbortSignals(process, controller);
try {
  const exitCode = await runCli(process.argv.slice(2), { signal: controller.signal });
  process.exitCode = exitCode;
} finally {
  disposeSignals();
}
