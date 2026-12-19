/** IPv4 / IPv6 address arithmetic: whether an address is in a subnet. */

/** Address → its bits ("0101…"), null when it isn't an address. */
function bits(ip: string): string | null {
  const v4 = (s: string) => {
    const p = s.split('.').map(Number);
    return p.length === 4 && p.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
      ? p.map((n) => n.toString(2).padStart(8, '0')).join('')
      : null;
  };
  if (!ip.includes(':')) return v4(ip);
  const [head, tail, more] = ip.split('%')[0].split('::');
  if (more != null) return null;
  const groups = (s?: string) => (s ? s.split(':') : []);
  const a = groups(head);
  const b = groups(tail);
  const gap = tail == null ? 0 : 8 - a.length - b.length;
  const all = [...a, ...Array<string>(Math.max(0, gap)).fill('0'), ...b];
  if (all.length !== 8 || !all.every((g) => /^[0-9a-f]{1,4}$/i.test(g))) return null;
  return all.map((g) => parseInt(g, 16).toString(2).padStart(16, '0')).join('');
}

/** `net` is an address or "address/prefix". */
export function inSubnet(ip: string, net: string): boolean {
  const [base, prefix] = net.split('/');
  const a = bits(ip);
  const b = bits(base);
  if (!a || !b || a.length !== b.length) return false;
  const n = prefix == null ? a.length : Number(prefix);
  return a.slice(0, n) === b.slice(0, n);
}

export const inAnySubnet = (ip: string, nets: string[]) => nets.some((n) => inSubnet(ip, n));

/** "203.0.113.5", "203.0.113.0/24", "2001:db8::/32". */
export function isIpOrNet(s: string): boolean {
  const [base, prefix, more] = s.split('/');
  const b = bits(base);
  return (
    !!b &&
    more == null &&
    (prefix == null || (/^\d{1,3}$/.test(prefix) && Number(prefix) <= b.length))
  );
}
