import { parseDomainList, specFor, takenDomains, validDomain } from '@/lib/site-batch';
import { newSpec } from '@/lib/site-spec';

describe('parseDomainList', () => {
  it('cleans links, paths, ports, case and duplicates, keeps order', () => {
    const r = parseDomainList(
      'B.com\nhttps://c.com/shop?x=1, d.com:8080; b.com | e.org.\n\nmain.com',
      'main.com',
    );
    expect(r.domains).toEqual(['b.com', 'c.com', 'd.com', 'e.org']);
    expect(r.bad).toEqual([]);
  });

  it('flags what is not a domain', () => {
    expect(parseDomainList('localhost\n-x.com\nok.ru\n1.2.3.4').bad).toEqual([
      'localhost',
      '-x.com',
      '1.2.3.4',
    ]);
  });

  it('allows wildcards and IDN punycode', () => {
    expect(validDomain('*.app.example.com')).toBe(true);
    expect(validDomain('xn--d1acufc.xn--p1ai')).toBe(true);
    expect(validDomain('a..b.com')).toBe(false);
  });
});

describe('specFor', () => {
  it('moves a folder named after the main domain to the new one', () => {
    const base = {
      ...newSpec('a.com'),
      kind: 'static' as const,
      root: '/var/www/a.com/public',
      aliases: ['x.a.com'],
    };
    const s = specFor(base, 'b.com');
    expect(s.domain).toBe('b.com');
    expect(s.root).toBe('/var/www/b.com/public');
    expect(s.aliases).toEqual([]);
    expect(s.https).toBe(base.https);
  });
});

describe('takenDomains', () => {
  it('finds names an existing site serves, aliases too', () => {
    const sites = [{ domain: 'a.com', spec: { ...newSpec('a.com'), aliases: ['www2.a.com'] } }];
    expect(takenDomains(['a.com', 'www2.a.com', 'b.com'], sites)).toEqual(['a.com', 'www2.a.com']);
  });
});
