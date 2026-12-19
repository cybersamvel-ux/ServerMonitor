/** Names in national letters: «пример.рф» ⇄ "xn--e1afmkfd.xn--p1ai" (punycode, RFC 3492). */

const BASE = 36;

function adapt(delta: number, count: number, first: boolean) {
  let d = first ? Math.floor(delta / 700) : delta >> 1;
  d += Math.floor(d / count);
  let k = 0;
  for (; d > 455; k += BASE) d = Math.floor(d / 35);
  return k + Math.floor((36 * d) / (d + 38));
}

const threshold = (k: number, bias: number) => Math.min(26, Math.max(1, k - bias));
const digit = (d: number) => String.fromCharCode(d < 26 ? d + 97 : d + 22);

function encode(label: string) {
  const cps = [...label].map((c) => c.codePointAt(0)!);
  const basic = cps.filter((c) => c < 128);
  let out = basic.map((c) => String.fromCharCode(c)).join('');
  if (out) out += '-';
  let n = 128;
  let delta = 0;
  let bias = 72;
  let done = basic.length;
  while (done < cps.length) {
    const next = Math.min(...cps.filter((c) => c >= n));
    delta += (next - n) * (done + 1);
    n = next;
    for (const c of cps) {
      if (c < n) delta++;
      if (c !== n) continue;
      let q = delta;
      for (let k = BASE; ; k += BASE) {
        const t = threshold(k, bias);
        if (q < t) break;
        out += digit(t + ((q - t) % (BASE - t)));
        q = Math.floor((q - t) / (BASE - t));
      }
      out += digit(q);
      bias = adapt(delta, done + 1, done === basic.length);
      delta = 0;
      done++;
    }
    delta++;
    n++;
  }
  return out;
}

function decode(text: string): string | null {
  const cut = text.lastIndexOf('-');
  const out = cut > 0 ? [...text.slice(0, cut)].map((c) => c.charCodeAt(0)) : [];
  let i = 0;
  let n = 128;
  let bias = 72;
  for (let p = cut > 0 ? cut + 1 : 0; p < text.length;) {
    const before = i;
    for (let w = 1, k = BASE; ; k += BASE) {
      const c = text.charCodeAt(p++);
      const d = c >= 97 && c <= 122 ? c - 97 : c >= 48 && c <= 57 ? c - 22 : -1;
      if (d < 0) return null;
      i += d * w;
      const t = threshold(k, bias);
      if (d < t) break;
      w *= BASE - t;
    }
    bias = adapt(i - before, out.length + 1, before === 0);
    n += Math.floor(i / (out.length + 1));
    i %= out.length + 1;
    if (n > 0x10ffff) return null;
    out.splice(i++, 0, n);
  }
  return String.fromCodePoint(...out);
}

const isAscii = (s: string) => /^[\x00-\x7f]*$/.test(s);

/** For DNS, configs and certificates. */
export const toAscii = (host: string) =>
  host
    .toLowerCase()
    .normalize('NFC')
    .split('.')
    .map((l) => (isAscii(l) ? l : `xn--${encode(l)}`))
    .join('.');

/** For the screen. */
export const toUnicode = (host: string) =>
  host
    .split('.')
    .map((l) => (/^xn--/i.test(l) ? (decode(l.slice(4).toLowerCase()) ?? l) : l))
    .join('.');
