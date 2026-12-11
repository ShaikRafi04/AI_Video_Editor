'use strict';

const path = require('node:path');

const ELECTRON = ['^electron$', 'node_modules/electron', 'node_modules/\\.pnpm/electron@'];

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'schema-no-internal',
      severity: 'error',
      comment: 'PRD 7.5: packages/schema may import nothing internal.',
      from: { path: '^packages/schema/' },
      to: { path: '^(packages/(media|asr|ai|interchange|core)|apps)/' },
    },
    {
      name: 'media-schema-only',
      severity: 'error',
      comment: 'PRD 7.5: media may import schema only.',
      from: { path: '^packages/media/' },
      to: { path: '^(packages/(asr|ai|interchange|core)|apps)/' },
    },
    {
      name: 'asr-schema-only',
      severity: 'error',
      comment: 'PRD 7.5: asr may import schema only.',
      from: { path: '^packages/asr/' },
      to: { path: '^(packages/(media|ai|interchange|core)|apps)/' },
    },
    {
      name: 'interchange-schema-only',
      severity: 'error',
      comment: 'PRD 7.5: interchange may import schema only.',
      from: { path: '^packages/interchange/' },
      to: { path: '^(packages/(media|asr|ai|core)|apps)/' },
    },
    {
      name: 'ai-schema-and-asr-types-only',
      severity: 'error',
      comment: 'PRD 7.5: ai may import schema and only asr types.',
      from: { path: '^packages/ai/' },
      to: { path: '^(packages/(media|interchange|core)|apps)/' },
    },
    {
      name: 'ai-no-runtime-asr',
      severity: 'error',
      comment: 'PRD 7.5: ai may use asr types, never asr runtime code.',
      from: { path: '^packages/ai/' },
      to: { path: '^packages/asr/', dependencyTypesNot: ['type-only'] },
    },
    {
      name: 'core-no-apps',
      severity: 'error',
      comment: 'PRD 7.5: core must not import apps.',
      from: { path: '^packages/core/' },
      to: { path: '^apps/' },
    },
    {
      name: 'core-no-electron',
      severity: 'error',
      comment: 'PRD 7.5: core must not import electron.',
      from: { path: '^packages/core/' },
      to: { path: ELECTRON },
    },
    {
      name: 'desktop-main-no-renderer',
      severity: 'error',
      comment: 'PRD 7.5: desktop main and preload must not import renderer code.',
      from: { path: '^apps/desktop/src/(main|preload)/' },
      to: { path: '^apps/desktop/src/renderer/' },
    },
    {
      name: 'desktop-main-core-schema-only',
      severity: 'error',
      comment: 'PRD 7.5: desktop main and preload may import core and schema.',
      from: { path: '^apps/desktop/src/(main|preload)/' },
      to: { path: '^(packages/(media|asr|ai|interchange)|apps/cli)/' },
    },
    {
      name: 'desktop-renderer-schema-types-only',
      severity: 'error',
      comment: 'PRD 7.5: desktop renderer may import schema types only.',
      from: { path: '^apps/desktop/src/renderer/' },
      to: { path: '^packages/schema/', dependencyTypesNot: ['type-only'] },
    },
    {
      name: 'desktop-renderer-no-internal',
      severity: 'error',
      comment: 'PRD 7.5: renderer may not import core, other apps or main/preload.',
      from: { path: '^apps/desktop/src/renderer/' },
      to: {
        path: '^(packages/(media|asr|ai|interchange|core)|apps/(cli|desktop/src/(main|preload)))/',
      },
    },
    {
      name: 'desktop-renderer-no-electron',
      severity: 'error',
      comment: 'PRD 7.5: renderer has no Electron APIs.',
      from: { path: '^apps/desktop/src/renderer/' },
      to: { path: ELECTRON },
    },
    {
      name: 'desktop-renderer-no-node',
      severity: 'error',
      comment: 'PRD 7.5: renderer has no Node APIs.',
      from: { path: '^apps/desktop/src/renderer/' },
      to: { dependencyTypes: ['core'] },
    },
    {
      name: 'cli-core-schema-only',
      severity: 'error',
      comment: 'PRD 7.5: cli may import core and schema.',
      from: { path: '^apps/cli/' },
      to: { path: '^(packages/(media|asr|ai|interchange)|apps/desktop)/' },
    },
    {
      name: 'cli-no-electron',
      severity: 'error',
      comment: 'PRD 7.5: cli must not import electron.',
      from: { path: '^apps/cli/' },
      to: { path: ELECTRON },
    },
    {
      name: 'packages-no-electron',
      severity: 'error',
      comment: 'AGENTS.md: packages/* must not import electron.',
      from: { path: '^packages/' },
      to: { path: ELECTRON },
    },
  ],
  options: {
    doNotFollow: { path: '(^|/)node_modules/' },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: path.join(__dirname, 'tsconfig.json') },
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'require', 'node', 'default'],
      extensions: ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json'],
    },
  },
};
