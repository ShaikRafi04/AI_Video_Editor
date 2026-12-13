export function isAllowedAppUrl(target: string, appUrl: string): boolean {
  try {
    const targetUrl = new URL(target);
    const allowedUrl = new URL(appUrl);

    if (allowedUrl.protocol === 'file:') {
      return (
        targetUrl.protocol === 'file:' &&
        targetUrl.host === allowedUrl.host &&
        targetUrl.pathname === allowedUrl.pathname
      );
    }

    return targetUrl.origin === allowedUrl.origin;
  } catch {
    return false;
  }
}
