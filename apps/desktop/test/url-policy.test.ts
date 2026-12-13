import { describe, expect, it } from 'vitest';
import { isAllowedAppUrl } from '../src/main/url-policy';

const packagedUrl = 'file:///C:/Program%20Files/AVE/resources/app.asar/out/renderer/index.html';
const devUrl = 'http://localhost:5173/';

describe('isAllowedAppUrl', () => {
  it('allows the packaged app URL', () => {
    expect(isAllowedAppUrl(packagedUrl, packagedUrl)).toBe(true);
  });

  it('blocks another local file URL', () => {
    expect(
      isAllowedAppUrl(
        'file:///C:/Program%20Files/AVE/resources/app.asar/out/renderer/other.html',
        packagedUrl,
      ),
    ).toBe(false);
  });

  it('blocks an external HTTPS URL', () => {
    expect(isAllowedAppUrl('https://example.com/', packagedUrl)).toBe(false);
  });

  it('blocks a UNC file URL with the same pathname', () => {
    expect(
      isAllowedAppUrl(
        'file://evil.example/C:/Program%20Files/AVE/resources/app.asar/out/renderer/index.html',
        packagedUrl,
      ),
    ).toBe(false);
  });

  it('allows the development server origin', () => {
    expect(isAllowedAppUrl(`${devUrl}index.html`, devUrl)).toBe(true);
  });

  it('blocks a different development origin', () => {
    expect(isAllowedAppUrl('http://127.0.0.1:5173/', devUrl)).toBe(false);
  });

  it('blocks invalid URLs', () => {
    expect(isAllowedAppUrl('not a url', packagedUrl)).toBe(false);
  });
});
