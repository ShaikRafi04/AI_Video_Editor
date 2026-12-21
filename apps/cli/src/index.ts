export const PACKAGE_NAME = '@ave/cli';

export {
  parseCliArgs,
  usageText,
  type AnalyzeCommand,
  type CliCommand,
  type CliCommandName,
  type CliFillerLanguage,
  type CliFillerLevel,
  type ParsedCliArgs,
  type PrepareCommand,
  type ProbeCommand,
  type TranscribeCommand,
  type TranscribeEngine,
} from './args.js';
export {
  formatProgress,
  runCli,
  type CliCore,
  type CliRunOptions,
  type CreateEngineTranscriberFn,
} from './runner.js';
export { bindAbortSignals, type CliSignal, type SignalTarget } from './signals.js';
