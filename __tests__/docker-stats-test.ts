import { parseSize } from '@/lib/docker-stats';

// Values from real `docker stats --no-stream --no-trunc --format '{{json .}}'` on Docker 29:
// {"BlockIO":"31.6MB / 0B","CPUPerc":"0.29%","MemUsage":"5.785MiB / 15.47GiB","NetIO":"1.82kB / 126B","PIDs":"6",...}
// {"BlockIO":"0B / 0B","MemUsage":"356KiB / 15.47GiB","NetIO":"3.13kB / 252B","PIDs":"1",...}
// The MemUsage / NetIO / BlockIO halves go through parseSize after splitting on "/".
describe('parseSize', () => {
  test('binary units (memory)', () => {
    expect(parseSize('5.785MiB ')).toBeCloseTo(5.785 * 1024 ** 2);
    expect(parseSize(' 15.47GiB')).toBeCloseTo(15.47 * 1024 ** 3);
    expect(parseSize('356KiB ')).toBe(356 * 1024);
    expect(parseSize('1.5TiB')).toBe(1.5 * 1024 ** 4);
  });

  test('decimal units (network, block IO)', () => {
    expect(parseSize('1.82kB ')).toBeCloseTo(1820);
    expect(parseSize(' 126B')).toBe(126);
    expect(parseSize('31.6MB ')).toBeCloseTo(31.6e6);
    expect(parseSize('0B')).toBe(0);
    expect(parseSize('2GB')).toBe(2e9);
    expect(parseSize('1TB')).toBe(1e12);
  });

  test('case-insensitive, space before the unit', () => {
    expect(parseSize('10 mib')).toBe(10 * 1024 ** 2);
    expect(parseSize('3 KB')).toBe(3000);
  });

  test('stopped container and missing values', () => {
    // `docker stats -a` shows "--" for a stopped container
    expect(parseSize('--')).toBe(0);
    expect(parseSize('')).toBe(0);
    expect(parseSize(undefined)).toBe(0);
  });

  test('unknown unit counts as bytes', () => {
    expect(parseSize('7PB')).toBe(7);
  });

  test('trailing \\r', () => {
    expect(parseSize('126B\r')).toBe(126);
  });
});
