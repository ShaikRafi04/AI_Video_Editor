import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveBinDirectory } from '../src/main/resource-paths';

describe('resolveBinDirectory', () => {
  it('resolves process.resourcesPath/bin for a packaged application', () => {
    const resourcesPath = path.join(path.parse(process.cwd()).root, 'AVE resources 应用');

    expect(
      resolveBinDirectory({
        isPackaged: true,
        resourcesPath,
        appPath: path.join(path.parse(process.cwd()).root, 'ignored 应用'),
      }),
    ).toBe(path.join(resourcesPath, 'bin'));
  });

  it('resolves the repository resources/bin directory in development', () => {
    const repositoryRoot = path.resolve('AVE repo 应用');
    const appPath = path.join(repositoryRoot, 'apps', 'desktop');

    expect(
      resolveBinDirectory({
        isPackaged: false,
        resourcesPath: path.join(repositoryRoot, 'ignored', 'resources'),
        appPath,
      }),
    ).toBe(path.join(repositoryRoot, 'resources', 'bin'));
  });
});
