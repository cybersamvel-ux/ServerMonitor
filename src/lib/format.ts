import { isEn, pl } from './i18n';

/** Russian plural: plural(2, 'ядро', 'ядра', 'ядер') → 'ядра'. */
export function plural(n: number, one: string, few: string, many: string) {
  const m10 = Math.abs(n) % 10;
  const m100 = Math.abs(n) % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

/** Number with a decimal comma: 0.09 → "0,09". */
export function formatNumber(n: number, digits = 0) {
  return isEn ? n.toFixed(digits) : n.toFixed(digits).replace('.', ',');
}

/** "2 ядра", "11 ядер". */
export function formatCores(n: number) {
  return `${n} ${pl(n, 'ядро', 'ядра', 'ядер', 'core', 'cores')}`;
}
