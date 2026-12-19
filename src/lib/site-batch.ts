import { toAscii } from './idn';
import type { SiteSpec } from './site-spec';

const DOMAIN =
  /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*\.[a-z][a-z0-9-]*$/;

export const validDomain = (d: string) => d.length <= 253 && DOMAIN.test(d);

/**
 * Domains pasted for "more sites like this one": any separator, links and paths
 * trimmed, duplicates and the main domain dropped, order kept.
 */
export function parseDomainList(text: string, main = ''): { domains: string[]; bad: string[] } {
  const own = main.trim().toLowerCase();
  const domains = [
    ...new Set(
      text
        .split(/[\s,;|]+/)
        .map((x) =>
          x
            .trim()
            .toLowerCase()
            .replace(/^[a-z]+:\/\//, '')
            .replace(/[/?#].*$/, '')
            .replace(/:\d+$/, '')
            .replace(/\.$/, ''),
        )
        .map(toAscii)
        .filter((x) => x && x !== own),
    ),
  ];
  return { domains, bad: domains.filter((d) => !validDomain(d)) };
}

/** The same site for another domain; a folder named after the main domain follows it. */
export function specFor(base: SiteSpec, domain: string): SiteSpec {
  return {
    ...base,
    domain,
    aliases: [],
    root: base.domain ? base.root.split(base.domain).join(domain) : base.root,
  };
}

/** Domains some existing site already serves. */
export function takenDomains(domains: string[], sites: { domain: string; spec: SiteSpec }[]) {
  const used = new Set(sites.flatMap((s) => [s.domain, ...s.spec.aliases]));
  return domains.filter((d) => used.has(d));
}
