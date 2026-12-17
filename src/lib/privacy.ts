import { serverAddress, type Server } from './servers';
import { useSettings } from './settings';

const DOT = '•••';
const IPV4 = /\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g;
// Wildcards and local addresses say nothing about the server: keep them readable.
const KEEP = new Set(['0.0.0.0', '127.0.0.1', '::', '::1', '*', 'demo', 'localhost']);

/** 64.91.224.87 → •••.•••.•••.87, 2a01:4f8::1 → ••••:…:1, web1.example.com → w•••.com */
export function maskHost(host: string): string {
  if (!host || KEEP.has(host) || host.startsWith('Anywhere')) return host;
  const [addr, suffix] = host.split(/(?=\/)/); // keep CIDR "/24"
  let masked: string;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(addr)) {
    masked = `${DOT}.${DOT}.${DOT}.${addr.split('.')[3]}`;
  } else if (addr.includes(':')) {
    const groups = addr.split(':').filter(Boolean);
    masked = `••••:…:${groups[groups.length - 1] ?? ''}`;
  } else {
    const labels = addr.split('.');
    masked = `${labels[0][0] ?? ''}${DOT}${labels.length > 1 ? `.${labels[labels.length - 1]}` : ''}`;
  }
  return masked + (suffix ?? '');
}

/** Masks every IPv4 address inside free text (errors, logs). */
export function maskText(text: string): string {
  return text.replace(IPV4, (ip, a, b, c, d) => (KEEP.has(ip) ? ip : `${DOT}.${DOT}.${DOT}.${d}`));
}

/** Address helpers that follow the "hide addresses" setting. */
export function usePrivacy() {
  const { hideAddresses } = useSettings();
  return {
    hidden: hideAddresses,
    host: (h: string) => (hideAddresses ? maskHost(h) : h),
    text: (t: string) => (hideAddresses ? maskText(t) : t),
    address: (s: Server) =>
      hideAddresses ? serverAddress({ ...s, host: maskHost(s.host) }) : serverAddress(s),
  };
}
