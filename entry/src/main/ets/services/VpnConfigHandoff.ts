// The unexported VPN extension only accepts a recent configuration from this
// app's authenticated UI core. This is an optimization, never an auth token.
function isIPv4(text: string): boolean {
  const parts: string[] = text.split('.');
  return parts.length === 4 && parts.every((part: string): boolean =>
    /^(0|[1-9][0-9]{0,2})$/.test(part) && Number(part) <= 255);
}

function isIPv6(text: string): boolean {
  if (!/^[0-9a-f:]+$/.test(text)) {
    return false;
  }
  const halves: string[] = text.split('::');
  if (halves.length > 2 || halves.some((part: string): boolean => part.startsWith(':') || part.endsWith(':'))) {
    return false;
  }
  const groups: string[] = text.split(':').filter((part: string): boolean => part.length > 0);
  return groups.every((part: string): boolean => /^[0-9a-f]{1,4}$/.test(part)) &&
    (halves.length === 2 ? groups.length < 8 : groups.length === 8 && !text.startsWith(':') && !text.endsWith(':'));
}

export function isFreshVpnConfig(config: string, createdAtMs: number, nowMs: number): boolean {
  if (!Number.isSafeInteger(createdAtMs) || createdAtMs <= 0 || createdAtMs > nowMs ||
    nowMs - createdAtMs > 30000 || config.length > 65536) {
    return false;
  }
  const parts: string[] = config.split('|');
  if (parts.length !== 4 || !isIPv4(parts[0]) || !parts[0].startsWith('100.') ||
    Number(parts[0].split('.')[1]) < 64 || Number(parts[0].split('.')[1]) > 127 ||
    (parts[1] !== '' && (!isIPv6(parts[1]) || !parts[1].startsWith('fd7a:115c:a1e0:'))) ||
    (parts[3] !== 'true' && parts[3] !== 'false')) {
    return false;
  }
  if (parts[2] === '') {
    return true;
  }
  const routes: string[] = parts[2].split(',');
  return routes.length <= 512 && routes.every((route: string): boolean => {
    const fields: string[] = route.split('/');
    if (fields.length !== 2 || !/^(0|[1-9][0-9]{0,2})$/.test(fields[1])) {
      return false;
    }
    return isIPv4(fields[0]) ? Number(fields[1]) <= 32 :
      isIPv6(fields[0]) && Number(fields[1]) <= 128;
  });
}
